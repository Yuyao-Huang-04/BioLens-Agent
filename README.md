# BioLens Agent v2.0

BioLens 是一个面向自然博物观察的**多模态生物辨识 Agent**，基于 Next.js 与 TypeScript 构建，围绕多模态深度思考模型（支持 Gemma 4、Gemini 3 与 Gemini 4 共 10 款模型）设计了完整的 **Agent Harness** 工程运行时。

用户上传植物、动物、昆虫或真菌照片（可附带拍摄地点与观察备注）后，Agent 会按需读取领域规范、并发查验权威生物数据库与本地保护名录、视觉审核参考照片，最终生成附带核验依据与安全提示的结构化图鉴报告；同时支持低置信度补拍引导、标本收藏与 Markdown 导出，以及围绕同一份标本开展多轮专家追问。

[核心特性](#核心特性) · [快速开始](#快速开始) · [三分钟演示](./docs/demo.md) · [运行时架构](./docs/architecture.md) · [评测报告](./docs/evaluation.md)

## 核心特性

- **渐进式领域 Skill 披露**：内置 `plant`、`animal`、`insect`、`fungi` 四类领域规范。首轮仅向模型披露目录摘要，由模型调用原生工具 `read_skill` 按需加载鉴别清单与报告格式，兼顾 Token 效率与多类群组合场景（如植物与寄生昆虫同框）。
- **多源权威核验与独立视觉审图**：在统一权限、去重与预算约束下并发调用 iNaturalist（七级分类链与全球 IUCN 评级）、本地官方保护名录快照（国家重点保护野生动植物名录与“三有”名录，无外网依赖）、Wikipedia 摘要与按需章节阅读；参考照片由独立分支检索 Wikimedia Commons 并经多模态模型核对原图与候选图形态一致性后才展示。
- **视觉不确定性门禁与安全底线**：明确区分“数据库存在该学名”与“照片足以确证该物种”，内置多候选告警及 Wikipedia / iNaturalist 跨源学名冲突检测。置信度低于 `0.75` 时强制转入 `needs_more_info`、清空未确证物种绑定与配图并给出分大类补拍建议；真菌结果强制注入不可作为可食用依据的安全提示。
- **多轮专家追问与上下文自动压缩**：围绕当前标本档案与原图继续深入提问；当上下文水位接近模型窗口 70% 时自动折叠早期历史，优先保留用户声明锚点（观察编号、日期、地点、约束）及保护与安全结论，兼顾长对话记忆与响应速度。
- **流式交互与全链路可观测性**：支持流式结构化图鉴渲染、模型思考过程与工具执行瀑布图、上下文占用指示以及 OpenTelemetry 风格执行轨迹导出，方便调试与复现。
- **实证评测验证**：配套独立的 [Evaluation Harness v2.0](./evaluation/README.md)（Offline / Hybrid / Live 三模式与匿名双向盲评）。在 Live 端到端测试中，完整 Agent Harness 在双向匿名盲评中以 **22 : 5（有效胜率 81.5%）** 优于同模型基础基线，6 类受控外部 API 故障恢复率达 **100%**，详见 [评测报告](./docs/evaluation.md)。

## 辨识流程

1. **选择领域规范**。模型根据照片和观察信息按需读取 Skill，提出候选物种。
2. **核对候选**。运行时管理工具权限和调用预算，收集分类、保护名录和百科证据，并行检索和审核参考图片。
3. **定稿与补拍**。发布前检查证据是否对应最终候选，在预算内补查缺失信息。置信度低于 0.75 时引导用户补拍。

分类库可以核实学名和分类记录，照片中个体的身份仍需结合图像判断。

## 项目目录

| 路径 | 内容 |
| --- | --- |
| [app/](./app/) · [components/](./components/) | Next.js 页面、API 路由与界面组件 |
| [lib/harness/](./lib/harness/) | Agent 循环、工具注册、预算、证据核验与执行轨迹 |
| [lib/](./lib/) · [lib/data/](./lib/data/) | 模型适配、物种资料服务、报告处理与保护名录快照 |
| [skills/](./skills/) | 植物、动物、昆虫和真菌的领域规范 |
| [tests/](./tests/) | 自动化测试与回归用例 |
| [evaluation/](./evaluation/README.md) | Evaluation Harness v2.0 设计、材料模板、评估与复核入口 |
| [scripts/](./scripts/) | 名录数据构建和局域网启动脚本 |
| [docs/](./docs/) | 架构说明、演示指南与 v2.0 正式评测报告 |

## 快速开始

### 1. 配置环境变量

首次运行时，将 [.env.example](./.env.example) 复制为 `.env.local`，填入 `GEMINI_API_KEY`。已有本地配置时请保留原文件。默认模型为 `gemma-4-31b-it`，其他选项见环境变量模板。

### 2. 启动开发与构建

开发与生产构建统一使用 Webpack，Tailwind CSS 通过 `postcss.config.mjs` 编译：

```bash
npm ci
npm run dev       # 本地开发：http://localhost:3000
npm run build     # 生产构建
npm run start     # 生产启动
npm run start:lan # 局域网启动（方便手机真机拍照测试）
```

### 3. 运行验证（测试、Lint、类型检查）

以下命令在项目根目录运行，无需调用模型 API。

```powershell
node --import tsx --test tests/*.test.ts
npm run lint
npx tsc --noEmit
```
