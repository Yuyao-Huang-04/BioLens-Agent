# BioLens v1.0.0 演示指南

本轮演示使用 Gemini 3.5 Flash-Lite，思考档位为 `MEDIUM`。先用固定脚本查看每一步如何执行，再结合真实模型对照，判断这些步骤对辨识结果和耗时有哪些影响。

BioLens 根据照片识别生物，按需读取领域规范、查询资料，再把证据与最终候选对齐。用户可以针对同一观察记录继续追问。下图中，实线表示实际请求路径，虚线表示独立评估。

```mermaid
flowchart TB
  UI["客户端 · 照片与追问"] --> API["识别或对话接口 · 共用请求截止时间"]
  API --> Loop["Agent 循环 · 模型与上下文"]
  Loop --> Registry["工具注册表 · 权限、去重、并发、配额"]
  Registry --> Skills["按需读取四类 Skill"]
  Registry --> Lookup["iNaturalist、百科、保护名录"]
  Registry --> Gallery["独立图库分支"]
  Skills --> Loop
  Lookup --> Loop
  Loop --> Gate{"识别定稿检查"}
  Gate -->|缺证据且预算允许| Registry
  Gate -->|接受| Verify["格式与置信度检查 · 证据对账"]
  Gallery --> Verify
  Verify --> Result["SSE 或 JSON 响应"]
  Loop -->|专家追问| Result
  Result --> UI
  Cases["固定样本与故障脚本"] -.-> Eval["独立 Eval Runner"]
  Eval -.-> API
  Result -.-> Grade["评分 · 输出、轨迹、用量"]
  Grade -.-> Review["人工复核与版本对比"]
  Review -.-> Cases
```

## 三分钟离线演示

在仓库根目录新开 PowerShell 窗口，执行以下命令。演示结束后关闭该窗口即可恢复原环境。无需启动网页或提供模型密钥。运行名必须唯一，重复演示时可省略 `--name demo` 让命令自动命名。

```powershell
$env:GEMINI_THINKING_LEVEL = "MEDIUM"
npm run eval:offline -- --model gemini-3.5-flash-lite --name demo --strict --id fault-same-genus,fault-unverified-prose,fault-false-alias
```

打开 `eval-results/demo/report.html`。以下观察点也能在同目录 `traces/` 的 JSON 文件中直接复核。

1. **改判后有没有沿用旧证据？** 打开 `fault-same-genus`。模拟模型先查 *Acer rubrum*，随后改判 *Acer saccharum*，并声称可以沿用旧 ID。第 2 轮的 `snapshots` 标记为草稿，缺少新候选的分类、保护和百科核对。执行轨迹中出现两次不同学名的查询，最终 Taxon ID 为 52543，`published` 只有第 3 轮。再用 `fault-false-alias` 对照跨属改判。
2. **如果模型自己写了一份“系统核验结果”呢？** 打开 `fault-unverified-prose`。这是模拟模型自行编写核验结论的故障脚本。内部快照保留问题原文，`published` 为空。最终返回 `degraded: true` 和重试提示。客户端保留照片，避免展示无结构的核验声明。
3. **这些保护措施有什么成本？** 打开本地 `eval-results/release-pairs/report.html`，按同一个照片编号对照 A、F 两组。先看最终学名和报告是否有效，再看查库结果、模型请求数、Token 与限速等待。换一台电脑时可直接查看仓库中的[实测记录](./evaluation.md)和[逐次摘要](./measurements.json)。

### 在真实模型结果中查看一次补证

打开 `eval-results/release-pairs/report.html`，筛选“仅触发补证”，找到 F 组的 `photo-24833475`。打开执行轨迹后查看三个字段。

| 字段 | 本轮记录 | 含义 |
| --- | --- | --- |
| `snapshots[0]` | 第 3 轮，`draft: true`，缺少 `lookup_wikipedia` | 系统暂缓发布，补查百科 |
| `snapshots[1]` | 第 4 轮，`draft: false`，缺失项为空 | 模型整合补充证据后定稿 |
| `published` | `[4]` | 只有第 4 轮发出了正文事件 |

两组都认出了浣熊。这条轨迹说明系统能补齐缺失的查询，不能据此把答对物种归功于补证。完整组用时 98.07 秒，其中 78.45 秒是实验设置的主动等待。重跑时工具路径可能变化。

### 本地验收报告

| 想查看的内容 | 打开的文件 |
| --- | --- |
| 122 条离线回归 | `eval-results/v1-offline/report.html` |
| 六组离线消融 | `eval-results/v1-ablation/report.html` |
| 同配置离线复跑对比 | `eval-results/v1-diff/report.html` |
| 真实模型配对 | `eval-results/release-pairs/report.html` |
| 重点样本复测 | `eval-results/release-retest/report.html` |
| 蜜蜂样本取消限速等待 | `eval-results/release-unpaced/report.html` |
| 真菌固定样本复测 | `eval-results/release-fungi-retry/report.html` |

## 客户端演示

按[启动步骤](../README.md#快速开始)配置服务。在模型菜单里选择 **Gemini 3.5 Flash-Lite**，思考档位选 `MEDIUM`。客户端使用真实资料服务，结果可能与固定工具响应的验收实验不同。使用真实模型会向所选模型服务发送图片和输入内容，并可能产生费用。

演示可以使用[公开银杏照片](../evals/fixtures/images/dd4dc50f5efe54d3.jpg)。上传前无需填写物种名，辨识后打开执行轨迹，对照 Skill、分类查询和保护核对。随后追问“上一个结论中，哪些特征来自照片，哪些信息来自数据库？”

`MOCK_MODE=true` 适合演示交互和事件流。它使用预设回复，不能验证模型对这张照片的判断。普通用户会话不会启动批量评估，也不会自动将照片写入回归集。

## 源码入口

- [识别接口](../app/api/identify/route.ts)和[追问接口](../app/api/chat/route.ts)共用[请求预算](../lib/harness/request-budget.ts)与[模型循环](../lib/harness/runner.ts)。
- [证据复用](../lib/harness/identity.ts)、[草稿发布](../lib/harness/identify-answer-stream.ts)和[最终对账](../lib/harness/reconcile.ts)决定报告如何引用资料。
- [评估指南](../evals/README.md)说明如何复跑失败样本、添加回归及对比版本。
