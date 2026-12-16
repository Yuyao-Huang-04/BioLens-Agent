# BioLens Agent v2.0 运行时架构

识别接口（`/api/identify`）与专家追问接口（`/api/chat`）共用 [Agent 运行时](../lib/harness/)，各自配置工具权限和轮次上限。

```text
Client (Typed SSE + 流式局部 JSON 渲染 + Waterfall Inspector + ContextWindowRing)
   │
   ▼
API Routes (/api/identify, /api/chat, /api/health)   [maxDuration = 120s]
   │
   ├─► Context Compaction (chat, 达窗口 70% 自动折叠早期对话，优先保留用户声明锚点、首轮关键上下文、标本档案与安全结论)
   │
   ▼
lib/harness/runner.ts :: runAgentLoop
   ├── Policy & Budgets (policy.ts)
   │     ├── Profile 作用域权限 (identify: 6 工具 / 5 轮; chat: 5 工具 / 4 轮)
   │     ├── 运行预算熔断 (累计 Token 上限 / 软耗时收口 / 硬耗时中止)
   │     └── 多模型规格与思考深度自动夹紧 (model-spec.ts)
   ├── Progressive Skill Disclosure (lib/skills.ts + skills/*/SKILL.md)
   │     └── 首轮仅披露 YAML frontmatter → 原生调用 read_skill 按需注入正文
   └── Tool Registry (tool-registry.ts + tools.ts + wiki-reader.ts)
         ├── 同步预检：权限校验 + Zod .strict() + doom_loop_guard 去重 + 配额预留
         └── Promise.allSettled 并发执行 + 单工具超时/异常隔离 + AbortSignal 级联取消
   ├── 文字分支：Wikipedia 摘要与按需章节阅读 + iNaturalist 分类核验（含跨源冲突与多候选告警）+ 国家保护初查
   │     └── 等文字结果及保护结论合并后，流式生成正文（摘要与章节仅供参考）
   └── 图片分支：Commons 候选 → 原图与候选形态一致性视觉审核（最低思考档 MINIMAL）→ 不足时补搜/审核一次
         └── 与文字查询及正文生成并行，最多展示三张通过审核的 Commons 照片
   │
   ▼
Deterministic Verifier & Evidence Reconciliation (safe-json.ts + reconcile.ts)
   ├── 3 层容错 JSON 解析 + 置信度门槛 (< 0.75 → needs_more_info 并清空残留物种绑定与图库) + 真菌安全红线兜底
   ├── 闭环证据复用（零冗余外部请求）与末轮改判物种后的确定性对账补全
   └── 本地官方保护名录 O(1) 快照核对 + 七级分类链归一化 + 参考图库去重组装
   │
   ▼
Observability (trace.ts + events.ts + sse.ts)
   └── OpenTelemetry 风格嵌套 Span（含错误收口）+ 实时瀑布图 + biolens.trace.v1 Replay JSON 导出
```

### 核心 Harness 模块一览

| 模块 | 职责 |
| --- | --- |
| [`lib/harness/runner.ts`](../lib/harness/runner.ts) | 统一多轮工具循环、保留 `thoughtSignature` 与原生 `call.id`、Token/耗时双层运行预算熔断、成功与异常路径全量 Span 收口 |
| [`lib/harness/identify-finalization.ts`](../lib/harness/identify-finalization.ts) / [`evidence.ts`](../lib/harness/evidence.ts) | 定稿前检查当前候选的领域规范、分类与保护证据；遗漏时在原预算内补查并回流模型，复用查询失败结果与已完整的证据 |
| [`lib/harness/identify-answer-stream.ts`](../lib/harness/identify-answer-stream.ts) | 候选字段完整且通过现有定稿检查后放行流式正文；补证草稿留在内部，重试前清理未发布分片 |
| [`lib/harness/policy.ts`](../lib/harness/policy.ts) | `ToolProfile`（`identify` / `chat`）与 `ToolPermission`（`read_local` / `verification` / `external_network`）鉴权、单一事实源系统指令（含视觉不确定性门禁）与预算配置 |
| [`lib/harness/tool-registry.ts`](../lib/harness/tool-registry.ts) | 同步预检（防并发竞态突破配额）、参数规范化 `doom_loop_guard` 去重、`Promise.allSettled` 并发与独立超时/异常隔离 |
| [`lib/harness/tools.ts`](../lib/harness/tools.ts) | 原生工具定义与证据引导：`read_skill`、`verify_inaturalist`（含反确认偏误提示、多候选种告警及 Wikipedia/iNaturalist 跨源学名冲突检测）、`lookup_conservation`、`lookup_wikipedia`、`search_reference_images`（并导出 `read_wikipedia_sections`） |
| [`lib/harness/wiki-reader.ts`](../lib/harness/wiki-reader.ts) | 按需拉取并缓存同版本 Wikipedia 正文目录，实现 `read_wikipedia_sections` 章节选读、目录翻页、续读与字符预算控制（单节 2500 / 单次 6000 / 累计 10000 字符） |
| [`lib/harness/reference-lookups.ts`](../lib/harness/reference-lookups.ts) | 候选及查询词明确后，同批补齐 Wiki、iNaturalist、Commons 查询；遵守现有工具数量和预算，不从英文俗名猜学名 |
| [`lib/harness/gallery-prefetch.ts`](../lib/harness/gallery-prefetch.ts) / [`image-review.ts`](../lib/harness/image-review.ts) | 独立 Commons 检索、候选实际图片加载、原图与候选图核心形态一致性多模态审核（采用目标模型支持的最低思考档，如 `MINIMAL`，关闭思考流）、一次补搜；取消旧物种任务并只展示已审核照片，计入审核模型用量 |
| [`lib/harness/context-compaction.ts`](../lib/harness/context-compaction.ts) | Token 驱动的多轮上下文自动压缩（70% 触发 / 50% 目标），优先提取用户声明锚点（编号/日期/地点/海拔/约束/记忆请求）与安全/保护关键事实，紧预算下仍尽量保留首轮关键交互与最近轮次原文 |
| [`lib/harness/reconcile.ts`](../lib/harness/reconcile.ts) | 闭环证据对账：优先复用模型已查证据；处理并发查库时序差（补齐 IUCN）及末轮改判物种时的过期证据丢弃与补全；非 `identified` 或降级结果确定性清空残留 `taxon_id`、`wikipedia_url`、保护状态与参考图库 |
| [`lib/harness/trace.ts`](../lib/harness/trace.ts) | OpenTelemetry 风格 `TraceCollector`（`agent`/`llm`/`tool`/`verifier`/`repair`/`guardrail`）、Base64/长文本自动脱敏、`biolens.trace.v1` 回放包构建 |
| [`lib/harness/events.ts`](../lib/harness/events.ts) / [`sse.ts`](../lib/harness/sse.ts) | Typed SSE 协议与跨分片流式消费者（`run_start`、`thought_delta`、`answer_delta`、`tool_call`、`tool_result`、`verifier_check`、`self_repair`、`span`、`final_result`、`error`） |
| [`lib/harness/partial-identify.ts`](../lib/harness/partial-identify.ts) | 递归下降不完整 JSON 前缀解析器，使识别报告正文在流式阶段即可结构化渲染且不泄漏原始 JSON 语法 |
| [`lib/harness/model-client.ts`](../lib/harness/model-client.ts) / [`lib/model-spec.ts`](../lib/model-spec.ts) | 10 款多模态模型目录、上下文窗口（256K / 1M）、思考深度夹紧（防跨模型 HTTP 400）、有限重试与安全拦截不可绕过校验 |

---

## 关键工程设计

### 1. 多模型路由与思考深度管理
- 内置 10 款支持多模态输入、原生工具调用与 `thoughtSignature` 的模型（默认 `gemma-4-31b-it`）：
  - **Gemma 4**：`gemma-4-31b-it`、`gemma-4-26b-a4b-it`（256K 上下文，`MINIMAL` / `HIGH`）
  - **Gemini 3**：`gemini-3.1-flash-lite`、`gemini-3.5-flash-lite`、`gemini-3-flash-preview`、`gemini-3.6-flash`、`gemini-3.8-flash`（1M 上下文）
  - **Gemini 4**：`gemini-4-hydrogen`、`gemini-4-neon`、`gemini-4-carbon`（1M 上下文，Hydrogen / Neon 支持 `XHIGH`）
- 后端通过 `clampThinkingLevel` 自动把请求的思考深度夹紧到目标模型支持范围，防止不兼容参数触发上游 HTTP 400。
- 识别与专家追问主链路开启 `includeThoughts = true`（按配置思考档位运行）；Commons 参考照片视觉审核（`llm.commons_image_review`）按设计使用同一模型支持的最低思考档（如 `MINIMAL`）且 `includeThoughts = false`（单次 12 秒超时，无工具声明），仅作图文形态审核、不改写正文。不再在正文后发起额外的兜底 Wikipedia 模型决策。
- `MOCK_MODE=true` 完整模拟目录披露、工具流式事件与 OTel Span，不消耗真实 API 配额。

### 2. 渐进式 Skill 披露（Progressive Disclosure）
- 初始请求仅向模型披露 `skills/*/SKILL.md` 的 YAML frontmatter（`name`、`title`、`description`），不预分类、不按备注关键词硬路由，也不在首轮携带所有类群的长 JSON 模板。
- 模型调用原生工具 `read_skill({ skill_id, reason })` 后，后端校验目录边界（`realpathSync` 防路径穿越）、frontmatter 格式与 Zod `.strict()` 参数，再将 Markdown 正文作为原生 `functionResponse` 返回。
- 单轮最多加载 4 个不同 Skill（支持组合读取，如植物 + 昆虫），重复读取返回 `already_loaded` 而不重复注入正文；只有实际读取成功的 Skill 才记入 `active_skills`。
- 通用提示词只保留流程、状态判断、安全底线和最小通用 JSON 结构；`plant`、`animal`、`insect`、`fungi` 的图鉴规范和 JSON 扩展示例只在对应 Skill 中按需披露。

#### Skill 文件格式
每个 Skill 位于 `skills/<name>/SKILL.md`，新增有效目录即可自动发现，无需修改路由代码（`next.config.ts` 的 `outputFileTracingIncludes` 会自动将其打包进 API 部署依赖）：

```markdown
---
name: plant
title: 植物辨识与图鉴编写规范
description: >-
  用于植物形态鉴别、养护诊断及毒性风险，
  可与虫害相关 Skill 组合。
---

# 植物辨识与图鉴编写规范

这里编写完整的形态核对清单、领域方法和注意事项。
```

### 3. 运行预算熔断与 Token 驱动上下文压缩
- **工具轮次与单轮并发限制**：`identify` 最多 5 轮、单轮最多 6 次工具调用；`chat` 最多 4 轮、单轮最多 5 次工具调用；所有工具共享同一份策略预算（与 System Prompt 严格同步）。
- **单次运行预算熔断（`guardrail.run_budget`）**：
  - 累计消耗触达 `maxTotalTokens`（默认 160,000 tokens）或总耗时触达 `softWallTimeMs`（默认 85 秒）时，自动关闭后续工具调用（`FunctionCallingConfigMode.NONE`），引导模型基于已有证据立刻收口作答。
  - 识别和追问从 POST 入口起共用一个 110 秒截止时间，包含请求体读取、模型与工具调用。识别还计入最终证据对账和图库等待。到期后返回 `504 RUN_BUDGET_EXCEEDED`，已建立的 SSE 连接发送带 `http_status: 504` 的错误事件。用户取消单独记为 `REQUEST_ABORTED`。此预算不含浏览器上传前的图片处理与响应绘制。
- **专家对话自动上下文压缩（`guardrail.context_compaction`）**：
  - 当估算输入上下文（含系统指令、样本档案、原始图片与对话历史）达到模型窗口 **70%** 阈值时，后端自动将早期消息折叠为结构化摘要：优先通过 `extractUserAnchors` 提取用户声明的编号/记录号/档案号、拍摄日期与地点/海拔、过敏或宠物约束及明确记忆请求（同时覆盖助手已确认的结构化编号），并通过 `extractPriorityFacts` 保留毒性、安全红线、国家保护/IUCN 与改判结论；在紧凑摘要预算下仍优先保留首轮关键对话，再回填近期历史并完整保留原始样本影像与最近对话原文，目标将水位回落至 50% 以内；前端 `ContextWindowRing` 同步展示 70% 自动压缩提示。

### 4. 权威查库、证据对账与确定性安全红线
- **闭环查库 + 确定性对账**：
  - 同属的两个物种不能仅凭模型声明共享证据。跨学名复用需要已核验的匹配名或目标查询得到相同 Taxon ID。目标查询失败或 ID 冲突时拒绝复用。异名下的本地保护记录需按定稿学名核对。
  - 可恢复的 JSON 围栏由解析器提取。无法解析的自由文本和缺少辨识对象的成功报告转为降级结果，客户端保留原照片供重试。避免将模型自行编写的“系统核验”当成报告。
  - 候选和查询词明确后，在现有 `runAgentLoop` / Registry 中同批安排 iNaturalist、Wikipedia、Commons 和国家保护名录初查。`verify_inaturalist` 可附带具体常用名、英文检索词及照片可见特征，避免具体品种退回宽泛基础物种。缺失的独立查询由运行时补齐，不伪造模型原生调用。
  - 对置信度不低于 0.75、已识别的植物/动物/昆虫/真菌，Loop 在定稿前检查适用 Skill、最终候选的 iNaturalist、Wikipedia 及保护查询。文字结果与保护结论合并后再写正文；图库审核不作为定稿依赖。遗漏或真正改判时，在原轮次、配额、Token 及耗时预算内补查并回流；未命中/超时也算已尝试，不反复重查。补证草稿不向前端展示，图片不足、失败或补搜均不触发正文重写。
  - [`conservation-companion.ts`](../lib/harness/conservation-companion.ts) 在本轮工具执行前，使用已校验的拉丁查询词及明确的 `category_hint`、唯一已加载或同批合法请求的领域 Skill，提前安排遗漏的保护查询。国家名录初查与 iNaturalist 同批执行，等分类结果回流后合并保护结论，再交给模型生成正文；类群只能在执行后确定时，保留原同轮补齐兜底。已有同对象的完整证据或模型已主动请求时不重复；自动查询遵守原单轮数量、工具配额和运行预算，以 `initiator=verification` 记录，并以数据回流，不伪造模型原生调用。
  - iNaturalist 只用 `scientific_name` 中可靠的拉丁种名或属名查询；工具参数与请求入口共同拒绝中文名、俗名及混入中文别名的名称，定稿补查和后端对账也不回退中文名。保护核对沿用名录适配器的学名规则，处理作者、杂交种、栽培品种及已确认的属级等名称，保留亚种/变种边界；先查 iNaturalist 后读 Skill 时会重查是否缺保护证据，证据尚未完整合并时在交回模型前刷新；失败或配额拒绝如实保留，不因同一失败再次重写报告。
  - 流式正文先等待完整候选字段通过同一套定稿检查，证据齐备后立即继续流式展示；需补查的草稿不发送给前端，接受的旧式正文优先 JSON 则在候选字段确认后放行。未发布分片在网络重试前清空，已发布正文后中途失败不再透明重启整篇生成；工具和思考事件保持原流程。
  - 名称变化先由模型结合照片和已查资料判断是否仍为同一对象；同义名、旧学名、译名或品种名称变化可在最终 `identification.evidence_reuse` 引用实际查询词、Taxon ID 和具体理由。Harness 验证最新真实查询、类群及查询范围后，复用分类、保护和图库证据，以 `guardrail.identity_reuse` 留下判断依据；该字段只用于内部对账，不进入产品报告，也不提升数据库实际核验层级。缺乏确认、引用无效、真正改判或从笼统查询细分到新品种时仍补查。已确认的杂交 `×` 写法变化直接适配，不依赖模型额外声明；保护结论先按数据库返回的杂交名称本地核对，不借用未带标记的普通物种名录。
  - 同批 iNaturalist、Wikipedia、Commons 等独立请求保持并发。保护工具分为同步本地 `prepare` 初查与最终合并：植物/真菌先取得国家名录结果，动物/昆虫先取得直接匹配及待分类链补判的明确全物种条目；初查不发布最终证据、不随机选标签。之后仅等待同学名 iNaturalist，再复用初查结果合并分类链与全球评级，一次写入证据。Trace 的 `tool.lookup_conservation.prepare` 标出真实初查时间；外层工具 Span 包含等待，合并执行的超时从依赖完成后计。同批完全相同的调用共享一次执行、一次配额，保留各自原生调用 ID；新分类结果使证据过期时允许刷新。
  - [`gallery-prefetch.ts`](../lib/harness/gallery-prefetch.ts) 在工具分派时启动独立 Commons 分支，即时返回“已安排”，不等文字查询或图片审核结束。每批最多取六张候选，先并发加载实际图片，再把用户原图、具体候选名称及可见特征交给多模态模型（最低思考档，如 `MINIMAL`）批量审核。审核除核对物种/具体品种匹配外，还要求候选图与用户原图核心形态特征基本吻合，形态明显冲突时拒收、不为凑三张放宽标准；仅 `suitable` 可展示。保留已通过图片，不足时按更精确同一对象的查询词补搜、审核一次，排除所有已尝试文件。每次识别最多两个候选任务、每任务最多两批审核，最长 30 秒并受剩余总耗时预算约束；取消/模型错误会中止。真正改判丢弃旧图，已验证的同义名称复用。Trace 的 `tool.commons_search`、`tool.commons_image_load`、`llm.commons_image_review` 保留实际时间与审核理由，可与正文 LLM Span 对照；审核用量计入累计 Token。
  - **视觉不确定性门禁与防错猜证据放大**：
    - `policy.ts` 与 `lib/genai.ts` 明确外部查库命中仅证明名称存在、不能替代照片可见鉴别特征；当照片缺失区分近缘种的关键形态部位（例如大型真菌仅见纵切面而缺完整菌盖与菌柄表皮、植物仅见残缺花叶）或跨源冲突无法确证种级身份时，要求下调置信度（`< 0.75`，`needs_more_info`）或仅给出可确证的属/科级判断与补拍建议。
    - `tools.ts` 在 `verify_inaturalist` 回包中附带反确认偏误提示；单轮核验 `>= 2` 个不同候选种时发出多候选告警；`detectCrossSourceSpeciesConflict` 自动比对 Wikipedia 拉丁二名法与 iNaturalist 核验种（兼容同义学名与同链接词条，避免误报），发现跨源冲突时提醒模型重新核对照片或保守降级。
    - `reconcile.ts` 在最终结果非 `identified` 或发生降级时，确定性清空残留的 `taxon_id`、`wikipedia_url`、`conservation_status`、`reference_images` 并将 `verification.source` 置为 `unverified`，防止未确证候选物种的资料与配图混入最终输出。
  - 闭环结束后由 [`reconcile.ts`](../lib/harness/reconcile.ts) 继续安全对账，优先复用一致证据，兜底处理预算耗尽或工具失败；百科与图库按最终候选校验并丢弃旧物种资料。自动补查在 Trace 中标记 `initiator=finalization`，与模型自主调用区分；不会伪造模型原生工具调用。
- **分类链规范**：优先采用 iNaturalist 分类链（合并祖先与当前节点，展示界/门/纲/目/科/属/种，缺失标“未提供”）。返回 `hybrid` 时独立保存在 `taxonomy.hybrid`，详情显示“杂交种”及实际名称，不再显示空的“种：未提供”；确有 species 祖先时同时保留。折叠摘要仍取“界—属”中最下层两级，收藏及响应 Schema 保留杂交信息。
- **本地官方保护名录快照（O(1) 核对，无运行期外网依赖）**：
  - **植物与大型真菌**：[`lib/data/plant-protection.json`](../lib/data/plant-protection.json)（2021 年国家重点保护野生植物名录，中科院植物所平台），可运行 `node scripts/build-plant-protection.mjs` 重建。
  - **动物与昆虫**：[`lib/data/animal-protection.json`](../lib/data/animal-protection.json)（2021 国家重点保护野生动物名录 + 2023 正式版“三有”名录，含来源与 SHA256），可运行 `python scripts/build-animal-protection.py` 重建（重建需 Poppler 的 `pdftotext`，运行应用无需该依赖）。
  - **全球 IUCN**：仅采信 iNaturalist 返回的全球范围（`place === null`）、权威机构为 IUCN 且附官方红色名录链接的六档评级（灭绝、野外灭绝、极危、濒危、易危、近危）。国家保护与全球 IUCN 独立核对；两类均命中时由后端随机单次选一并持久化保存（不重抽、不借用野生保护评级套用于家养品种、不以未命中断言不受保护）。
- **Wikipedia 与参考照片策略**：
  - `lookup_wikipedia` 同时提供 `preferred_language`、`query_zh`、`query_en`，先查优先语言站，仅确认未找到时切另一语言；超时、HTTP 429（记录 `Retry-After`）等服务错误不切换语言重试。
  - Wikipedia 保留 summary，后端通过 MediaWiki action=parse 获取并缓存同一版本正文，仅将结构目录交给模型。模型根据当前物种和信息缺口自主决定是否调用 read_wikipedia_sections。识别和追问各次运行最多调用两次，每次最多四节，单节 2500 字符，单次 6000 字符，累计 10000 字符。获取正文失败时保留摘要。iNaturalist 不再提供百科摘要。
  - 参考图目标 3 张，全部来自 Commons，按原文件名去重并保留来源/作者/许可。Wiki/iNaturalist 图片不进入新图库；候选须经实际视觉审核，不只看文件名。补搜后仍不足时保留较少照片，无合适照片显示“暂无合适参考图”，不凑相似种，不重写正文；旧收藏的来源信息仍可读取。
- **安全与报告不变量**：
  - 不展示通用安全等级徽章；仅在 `risk_notes` 中提供有依据的具体风险。
  - 置信度 `< 0.75` 强制转入 `needs_more_info` 并给出分大类补拍引导；真菌强制注入“图像识别无法作为可食用依据”警示，严禁在标签中输出可食性/毒性结论。
  - `plant` / `animal` / `insect` / `fungi` 识别完成后统一输出结构化图鉴（恰好 4 个标签 + 单个“——”连接的可见外观短句 + 3 个同级栏目 + 独立“小趣闻”卡片），共用 `geography_tags` 原产地/分布单次抽取规则，完整内容同步收藏、Markdown 导出与追问上下文。
