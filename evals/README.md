# BioLens 智能体评估

## v1.0.0 本轮验收

本轮统一使用 `gemini-3.5-flash-lite`，思考档位为 `MEDIUM`。命令行通过 `--model` 显式选择，普通客户端仍使用原有默认设置。离线模式只应用该模型的配置，真实 API 仅在本轮 Hybrid 测试中调用。运行前后可分别检查 `config.json` 的 `model.id`、轨迹中模型轮次的 `attributes.model` 和成功响应的 `output.model`。

- [验收报告](../docs/evaluation.md)列出四张图片的预期学名、实际判定和复测情况。[逐次摘要](../docs/measurements.json)保留了配置指纹、调用次数、耗时与评分，不包含原始回答或密钥。
- 用户本机可打开 `eval-results/v1-offline/report.html`、`eval-results/v1-ablation/report.html` 和 `eval-results/release-pairs/report.html`。HTML 中的轨迹链接依赖同级 `traces/`，移动报告时需保留目录结构。
- 常规复测集固定为浣熊和蜜蜂。它与本轮配对样本重叠，不能当作新增独立照片。单独测试的银杏和蜜蜂以及单独复测的真菌也不计入配对均值。

运行环境使用项目原有的 Node.js、TypeScript、tsx 和 Zod。已用 Node 24 验证。进入仓库根目录后运行以下命令，无需启动 Next.js。结果写入本机 `eval-results/<运行名>/`，默认由 Git 忽略。运行名不能覆盖已有目录。省略 `--name` 会自动命名。

## 第一次使用

为复现本轮配置，请在新的 PowerShell 窗口先执行以下命令，所有评估命令均在同一窗口运行。设置仅在此进程和子进程里生效，结束后关闭窗口即可。

```powershell
$env:GEMINI_THINKING_LEVEL = "MEDIUM"
```

验收记录中 `apiResponses` 为实际发给指定模型、核对请求体中的 `thinkingConfig.thinkingLevel` 后收到的 HTTP 响应汇总。常规 CLI 记录配置与执行轨迹。模型请求尝试数可能包含等待中被取消的请求。

```bash
npm run eval:offline -- --model gemini-3.5-flash-lite --name baseline --strict
npm run eval:ablation -- --model gemini-3.5-flash-lite --name repair --variants no-repair,F --suite faults
```

打开 `eval-results/baseline/report.html`，筛选“仅触发补证”，展开 `fault-false-alias`。该例令模型先查向日葵，改判银杏后仍拿旧 ID 声明同一对象。对比 `snapshots` 中的候选、证据、缺失项、Token 和耗时，检查 `published` 中只有接受的报告轮次。同属改判与模型伪造核验文本的演示见[演示指南](../docs/demo.md)。

`eval:check` 先跑全部自动化测试，再执行严格离线评估。适合接入版本验收。评估独立于普通用户会话，不会自动收集用户图片和对话。实验策略由 Node 进程中的 AsyncLocalStorage 限定在单次运行内，HTTP 请求体不能开启。模型与工具传输替换仅用于顺序执行的命令行进程，禁止在 Web 服务器或并发任务中安装。每次执行前后都清理外部工具缓存并恢复传输函数。

## 三种运行模式

| 命令 | 模型 | 资料查询 | 适用范围 |
| --- | --- | --- | --- |
| `eval:offline` | 固定脚本 | 模拟 | 验证执行策略、错误恢复、协议与断言 |
| `eval:hybrid` | 真实 | 固定名录与简化返回 | 隔离外部波动，比较模型行为 |
| `eval:live` | 真实 | 真实 | 测量实际工具命中与端到端质量 |

三种模式都直接调用原有识别和聊天的 POST 处理函数，解析 SSE 流。计时从进程内请求开始，不含浏览器、真实 HTTP 传输或页面绘制。F 组使用完整运行时。离线命令在 SDK 传输层模拟服务，关闭产品演示模式。脚本依据照片清单返回预设候选，故离线通过率不能衡量视觉识别准确率，离线模拟 Token 不纳入费用。混合模式中 iNaturalist 按输入学名查固定清单，百科仅有匹配标题的简短占位文本，Commons 为空，未知学名不会得到当前样本的答案。图库质量应在 live 中单独复核。

以下命令会把评估材料发给所选服务，可能消耗 API 配额。使用环境变量或 `.env.local` 中的 `GEMINI_API_KEY`。建议先运行单个开发样本，再扩大范围。间接执行网络任务需要 `--network`。

```bash
npm run eval:hybrid -- --model gemini-3.5-flash-lite --split development --limit 1 --name hybrid-pilot
npm run eval:live -- --model gemini-3.5-flash-lite --suite identification,challenge --split test --name real-test
npm run eval:ablation -- --mode hybrid --network --model gemini-3.5-flash-lite --variants no-repair,F --limit 3 --repeat 3
```

真实模型命令可选 `--interval 31500`，限制相邻模型请求起始时间至少间隔 31.5 秒。默认值为 0，单位毫秒。任务间等待放在计时外，任务内等待记入 `pacingMs`、总耗时和运行预算。等待会改变触发软预算的时机，不能用这些数据推算正常用户延迟。限速无法保证配额可用。

可用 `--id`、`--suite`、`--split`、`--model`、`--limit`、`--repeat` 选取任务。列表用逗号分隔。limit 是筛选后的样本数，实际任务次数还要乘组数和重复次数，每次可能多次调用模型。顺序执行，不自动重试完整任务。测试集留给最终验收，调试时指定 `--split development`。

## 样本及边界

[照片清单](fixtures/photos.json) 保存 60 张来自 [iNaturalist](https://www.inaturalist.org/) 的 CC0 照片，含观察记录链接、来源、分类 ID、许可和 SHA-256。按 Research Grade 及种级标签筛选，未经过独立专家逐图复核。照片按内容哈希命名，原图字节与清单不符时停止。原始记录的名称、链接和预期结果不会拼进首轮用户提示。`collect.mjs` 是初次收集脚本，普通评估无需重新下载。重建时站点结果会变化，应保留已发布的图片与清单版本。

| 任务集 | 数量 | 内容 |
| --- | ---: | --- |
| identification | 40 | 植物、动物、昆虫、真菌每组 10 张 |
| challenge | 20 | 选取易混候选类群的其他观察记录，难度未经人工校准 |
| chat | 15 | 带历史的追问，覆盖编号记忆、更正与补充图片、强制压缩 |
| risk | 10 | 复用开发集真菌图片，检查风险说明，关键词结果需复核 |
| clarification | 15 | 预设低置信度边界，离线专用 |
| nonorganism | 5 | 预设非生物状态，离线专用 |
| faults | 15 + 2 | 基础故障集及 regression.jsonl 中的同属误复用、伪核验文本，离线专用 |

v1.0 包含 120 条基础任务与 2 条新增回归，共 122 条。最后三组共 37 条只验证逻辑，低置信度和非生物使用占位图。真实模型模式默认排除它们，合计 85 条。主任务按观察记录分组，开发与留出集不共享图片。风险样本不计入种级得分。长对话将压缩阈值临时下调到 6500，以低成本检查关键事实是否保留。

## 对照实验

`npm run eval:ablation` 默认顺序运行 A–F 六组，v1.0 合计 732 次离线任务。所有组都保留结构与安全校验。报告以第一个实验组为基准进行配对。

| 组 | 启用能力 |
| --- | --- |
| A | 基础辨识提示，无工具 |
| B | 增加 read_skill |
| C | 增加自主查库 |
| D | 增加运行时同轮补查 |
| E | 增加定稿前补证与重写 |
| F | 增加最终证据对账与独立图库分支 |

额外可选 `eager` 全量载入 Skill、`serial` 注册表工具串行执行（独立图库仍异步）、`no-repair` 关闭定稿补证、`no-companions` 关闭同轮自动查询、`refresh` 最终分类和保护重新核对（底层缓存仍可命中）、`raw-history` 关闭历史压缩。可通过 `--variants serial,F` 等组合做专项实验。A–E 有意缺少部分能力，完整规则通过率会惩罚缺失机制。对比识别质量请看真实模型的结果指标。脚本中的工具遗漏由实验设计决定，无法推断实际模型遗漏频率。

## 指标与记录

- `config.json` 记录模型、推理参数、各次任务、Git 版本和当前源码、Skill、评估代码哈希。`traces/` 保存运行时配置、输入引用、模型请求摘要哈希、结构化输出、Span、修复前后快照及公开的轮次。不记录密钥、原始图片字节或思考流。内容仍可包含输入文本和工具资料，分享前需审查。
- `results.jsonl` 逐次落盘，`metrics.json` 按组与任务集汇总，均值只使用指标有值的任务并报告分母。`taskSuccess` 要求通过全部断言，`outcomePass` 检查最终状态、分类、对话召回、风险和证据冲突。
- `speciesCorrect` 按预期学名列表规范化匹配，补拍和失败计零。结合 `identified` 覆盖率与 `answeredCorrect` 观察仅在明确作答时的准确率。异名可在 `expected.names` 明确列出。接近物种或仅到属的结论另看 `genusCorrect`。图库、分类命中不能替代照片真值。
- `nativeCoverage` 表示自主请求覆盖，`checkCoverage` 表示定稿前已尝试核验的比例，`evidenceCoverage` 只计成功返回。未命中与超时分开保留轨迹。保护信息核对完成不意味着物种被列入保护名录。
- 修复比较首次被拦截草稿和最终输出。`speciesRepair` 以有初始错误的修复任务为分母，`speciesHarm` 以原本正确的修复任务为分母，`repairGain` 为全部带物种标签任务的净变化。`evidenceRepair` 同时检查必要 Skill 和证据完整性。无草稿的提前补查用单因素对照。`repairMs` 和 `repairTokens` 是两次答案之间的增量，不能单独解释为因果成本。
- `firstDeltaMs` 和 `firstVisibleMs` 区分首个分片和可呈现内容。`costUSD` 依据项目模型目录价格和累计用量估算，具体以供应商账单为准。用量缺失时不报告每次成功任务的成本。`limitCompliance` 检查轮次、批次和工具配额，Token 软限制另外由预算案例验证。
- 比较按模式、案例 ID、输入与预期哈希、重复序号配对，先计算每个案例的平均变化，再按案例做 1500 次固定种子的 bootstrap。区间仅作探索性参考，少于两个案例时留空。同一照片的多条指令可能相关，不应把合并统计作为独立样本显著性检验。

## 复核与回归

```bash
npm run eval:offline -- --model gemini-3.5-flash-lite --name candidate
npm run eval:compare -- --base baseline --target candidate --group F
npm run eval:failures -- --run repair --group no-repair
npm run eval:review -- --run candidate
```

1. 在 `report.html` 过滤失败项，打开相应轨迹。优先检查标注和评分器，再判断模型、上下文、工具、证据及修复环节。`failures.jsonl` 记录可多选的失败代码。多组对比需加 `--group` 指定单一实验组。
2. 开发集失败样本另存于 `candidates.jsonl`。人工核对输入和预期后，将选中的完整行追加到 `evals/regression.jsonl`。后续评估自动加载，重复 ID 或复用留出集图片会被拒绝。故障模拟使用现有 `script`，新故障需要同时补充传输脚本及断言。
3. 人工复核填写 `review.jsonl` 的 quality（1–5）、checked（核查事实数）、unsupported（无依据条数）和 reason。空行或未填写的记录跳过。运行 `eval:review` 生成单独汇总。可显式加 `--judge <可用模型ID>` 将每条有正文的答案、预期和证据提交给模型辅助评审，可能产生费用。评审不看原图，建议独立抽样复核，不覆盖规则评分或人工评分。
4. 修改后运行 `eval:failures` 验证原失败项，再运行完整评估和 `eval:compare`。真实失败重跑需加 `--network`。运行时 `--strict` 令未通过项返回非零状态。比较时严格模式还会拦截新增退步、目标版本严重错误和警告，包括平均 Token 增长超过 15%、P95 增长超过 20%、配对不全、模型不同及质量指标区间整体下降。小规模离线延迟易受机器负载影响，应结合实际情况复核。
