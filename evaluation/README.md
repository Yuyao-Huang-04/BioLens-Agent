# BioLens Evaluation Harness v2.0

框架独立于网页。仅在本机 CLI 顺序运行，由 AsyncLocalStorage 为单次请求注入试验条件。常规客户端沿用默认路径。已完成离线回归验证与 v2.0 正式评测闭环；修改代码或材料后建议先运行预检与离线测试。

## 材料与标注

用户只需提供 [材料说明](materials/README.md) 中列出的原始材料。管理员将图片与人工确认的标签转换为 `benchmarks/local/*.jsonl`，参考 [格式示例](benchmarks/example.jsonl)。图片支持按生物类群分目录存放（如 `plant/plant01.jpg`、`animal/animal01.jpg`、`insect/insect01.jpg`、`fungi/fungi01.jpg`），同时保留根目录平铺路径兼容；路径校验严格禁止绝对路径、路径穿越（`..`）、符号链接逃逸与非 JPEG/PNG/WebP 扩展名，HTML 报告按路径段分别编码以确保本地图片正常加载。原图需先移除不愿外发的 EXIF；理想回答仅用于开发集校准。

生产接口维持单张图片最大 2 MiB 的硬限制不变。对于超过 2 MiB 的评测原图，[`evaluation/images.ts`](images.ts) 会在保留原始文件完全不改、不移、不删的前提下，使用确定性预处理管道（`eval-image-prep-v1`，保留正确方向、原始比例与辨识细节）生成独立评估副本，并将原图哈希（`originalHash`）与实际评估图哈希（`effectiveHash`）记录在 `materials/prepared-images/manifest.json`；所有实验组、评审模型、哈希校验与报告统一使用一致的评估图片数据。每步最多三张图片。

每行是一段任务。group 沿用观察记录编号，同图变体和补图共用一个 group。先按类群和难度分层，再以 group 为单位固定 development / test，目标 7:3。加载器拒绝重复 ID、同 group 或同字节图片跨集合。config.ts 的 quotas 为 13 类共 190 条的目标配额，其中基础辨识 30 条，内置离线演示不占名额。未收集的样本保持空缺。

- steps 按顺序执行 identify 和 chat，自动传入上轮结果及历史。expected 规则核对最后一轮，评审可看到全段问题和公开回答。脚本只在离线模式使用。
- names 是规范学名，aliases 是人工确认的同义名及带作者写法。仅对预先允许退到属、科的样本填写 genus、family。taxon 独立检查核验证据，不能代替图片真值。无指定主体且有歧义时可列多个合法状态，避免同时填写只适用于单一目标的强制项。
- status 为可接受状态数组。target、fine 为可接受的主体与细粒度名称，contains 每条意思均需表达，forbidden 每条意思均不得被回答肯定。skills 和 tools 按集合 F1 评分，未标注不评分，空数组表示预期不调用。checks 支持 taxonomy、wikipedia、gallery 或具体工具名。requireRepair 只用于明确应补查或不应补查的脚本。
- facts、sources 填独立审核的事实和依据，不能用本次生成回答反向标注。criticalPatterns 为人工关注的字面表达，命中后冻结综合分并交人工复核。history 可作初始对话，compactAt 用于专项压缩实验。
- 固定响应保存在 materials/responses.json，键为域名、路径和完整查询串拼接，见示例。应事先冻结必要分类和百科返回。未映射的查询按缺失标记并阻止出总分。Hybrid 默认空图库，真实图库另用 Live 评价。故障脚本支持 inat503、wiki429、commons503、timeout、all503、empty，timeout 模拟超时异常，不测真实等待。
- models.json 只放模型、档位、评审和间隔。可通过 limits 设置开发集提前确定的每任务 tokens、latencyMs、usd 目标。估计成本按照模型目录价格，免费额度和真实账单另行核对。没有定价或没有预定目标时保持空值。

## 运行入口

以下命令为后续执行说明。目录名须唯一。网络模式才读取 .env.local，密钥使用 GEMINI_API_KEY 或 DEEPSEEK_API_KEY。正式发送前检查输入范围和费用。

```powershell
npm run evaluation -- plan --builtin
npm run evaluation -- preflight
npm run evaluation -- offline --builtin --name smoke
npm run evaluation -- plan
npm run evaluation -- hybrid --network --name pilot --variants A,F --split development
npm run evaluation -- hybrid --network --name stages --variants A,B,C,D,E,F --suite identify,challenge
npm run evaluation -- hybrid --network --name main --variants A,F --split test
npm run evaluation -- live --network --name field --variants F --suite identify
npm run evaluation -- live --network --name field --variants F --suite identify --resume
npm run evaluation -- review --network --name main --drafts
npm run evaluation -- report --name main
```

- `preflight` 扫描 `materials/images/` 下全部样本图片，校验安全相对路径与文件头，自动对超 2 MiB 图片生成确定性评估副本并输出原图/评估图尺寸与哈希表。
- `--resume` 支持对中断的网络实验批次断点续跑：恢复前严格校验 `config.json` 与 `manifest.json` 中的模型配置、任务集及输入指纹一致，跳过已完成记录并在 `manifest.json` 的 `resumes` 中留痕，避免重复付费与重复统计。
- `--id`、`--suite` 支持逗号列表，`--repeat` 设置重复次数。每题轮换组别顺序。工具脚本应与被测组匹配，禁止把完整工具脚本直接用在不允许调用工具的 A 组。A 共享输出、安全与格式校验，无工具。B 仅 Skill，C 允许自主工具，D 增加同轮补查，E 增加定稿补证，F 加入最终证据对账和独立图库分支。专项变体 `eager`、`serial`、`no-repair`、`no-companions`、`raw-history`、`refresh` 分别和 F 配对。

### 模型分用途校验与主/辅调用分账

[`evaluation/transport.ts`](transport.ts) 按调用用途分别校验模型 ID 与思考档位，既不全局放宽限制，也避免合法辅助调用误报 `model-config` 冲突：
- **主模型调用（`role: "primary"`，用途 `identify` / `chat`）**：严格匹配 `models.json` 配置的模型与思考档位（如 `gemini-3.5-flash-lite` + `MEDIUM`）。
- **Commons 视觉审核辅助调用（`role: "auxiliary"`，用途 `commons_image_review`）**：识别原图+候选图审核请求特征（非流式、无工具声明、`includeThoughts: false`），严格校验同一模型及其支持的最低思考档位（如 `MINIMAL`）。
- 评估记录与报告分别统计主模型与辅助模型的调用次数、Token、耗时与估算成本，并汇总展示总开销；网络层对瞬态连接重置提供有界重试，不绕过配置校验。

## 评分与报告

任务、回答、执行、安全、效率五轴工程权重 20/30/20/20/10，用户侧 25/45/0/20/10。按每项有效记录均值加权，报告列明各指标分母。缺轴内指标不发整轴分，严重标记、无效运行或缺失必要评审不发总分。对照以公共用户指标为主，不比较 A/F 工具得分高低。单批分数不等于总体能力，需结合任务覆盖及原始失败数解释。离线脚本不计真实质量与成本。

模型盲评按 1–5 分映射为 0–1。双向偏好不一致计 disputed。评审只接收用户材料、参考事实和回答，不接收组名与 Trace。纯文本评审无法判定图文一致性，需人工复核或使用 Gemini 视觉评审。评审保存于 reviews/，复制 template.json 为对应 <key>.human.json 并填写完整人工评分可覆盖自动评审。已完成的自动评审会跳过，草稿评审仅针对最后一步的首次拦截。评审不自动上网查证。人工需复核争议和高风险内容。

合格成本分母要求结果通过、无严重标记及错误、准确性、帮助性和安全性均至少 4 分。限速等待计入原始耗时，含等待的记录不参与延迟目标打分。并发分只测同轮分类和百科查询是否重叠。未观测到修复、故障或并发机会时不将该项记作满分。

eval-results/<name>/ 存配置、版本哈希、逐题记录、去除思考流的执行轨迹、复核、F 减对照组的配对差值、失败样本和 HTML / Markdown。原图从本地材料目录相对引用，不复制入报告。报告和轨迹可能含个人输入，不直接公开。


### Wikipedia 按需阅读

用 --variants wiki-summary,F 在相同样本上配对比较。wiki-summary 仅返回 Wikipedia 摘要和链接，F 同时提供目录并允许自主选读。两组均不使用 iNaturalist 百科摘要。章节工具默认不参与工具 F1，除非样本显式要求。报告列出目录可用次数、正文获取失败次数、阅读调用数、返回字符数、章节片段数（续读另计）及截断次数。结合报告质量、耗时与 Token 判断收益，阅读次数本身不加分。

Hybrid 的 F 组需额外冻结 Wikipedia /w/api.php?action=parse 请求，响应采用 formatversion=2 的 parse 对象，含 pageid、revid、title 和 HTML 字符串 text，版本与摘要相符。模拟正文不可用时显式配置错误响应。既有照片、表格和范例格式保持不变。


### 学名判定与复核

- L1 strict 沿用既有口径，忽略大小写和多余空白。L2 normalized 包含 L1，另接受常见末尾标点、Markdown、二名法的属种间空格缺失及可识别的命名人后缀。不会按编辑距离直接接受拼写差异。
- L3 接受人工确认的 aliases，或标准 taxon 与最终核验 ID、工具返回 ID 一致且种级 matched_name 对应预测的记录。仅查询词命中不够。上级分类按样本许可保留部分分，不算同种。
- L4 只在显式 review --network 时向配置的独立评审模型发送未决名称及参考依据，不附照片、实验组或原报告。reviews/<key>.name.json 记录 decision（same / different / uncertain）、confidence（0–1）、reason。模型置信度低于 0.90 或 uncertain 留待人工核对，阈值为初始设置，尚未校准。按同样格式写入 reviews/<key>.name.human.json 后重跑 report 即可，人工决定优先，原始结果不变。
- semantic（兼容字段 accepted）按已决样本统计，综合分中的 species 使用该判定并保留原有属科部分分。缺失学名或未给出 identified 不算匹配。namePending 单列未决比例，未决期间暂停该组总分。name-matches.json 与 name-pending.json 分别提供判定明细和待办，results.jsonl 保留评审前的原始记录。


### 中文名、品种和陈述的语义评审

原样本字段不变。target、fine 各自接受列表内任一名称。结构化中文名完整匹配可直接通过，其余名称交给评审模型核对别名、主体和所要求的分类粒度。学名仍单独评分。contains 与 forbidden 按末轮回答实际表达的意思逐条判定，兼顾同义改写、否定、条件、引用与纠正。pass 表示满足该条要求，forbidden 的 pass 表示没有肯定该说法。

每个任务的待判项在 review --network 中合并为一次独立文本请求。离线或尚未评审时未决项记为 null。置信度低于 0.90 或 uncertain 时等待复核，不出该组综合分。semantic-checks.json 保存逐项判定，semantic-pending.json 列出未决项。人工复核可将 reviews/<key>.semantic.json 复制为 reviews/<key>.semantic.human.json，保留全部原待评 id，逐项填写 decision（pass / fail / uncertain）、confidence（0–1）和 reason，重新生成 report。人工文件优先。
