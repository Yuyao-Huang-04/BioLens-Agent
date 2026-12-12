# BioLens Agent v1.0.0

BioLens 根据照片、拍摄地点和观察备注辨识植物、动物、昆虫及真菌。用户可以查看辨识报告和核验来源，补拍照片，或围绕同一份标本继续追问。

[快速开始](#快速开始) · [三分钟演示](./docs/demo.md) · [运行时架构](./docs/architecture.md) · [评估指南](./evals/README.md) · [验收报告](./docs/evaluation.md)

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
| [evals/](./evals/) | 评估程序、固定样本、消融实验与评分规则 |
| [scripts/](./scripts/) | 名录数据构建和局域网启动脚本 |
| [docs/](./docs/) | 架构说明、演示指南、验收报告与实验摘要 |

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

在单独的 PowerShell 窗口运行以下命令。思考档位只对该窗口生效，关闭窗口后恢复原配置。下列离线命令无需调用模型 API。

```powershell
$env:GEMINI_THINKING_LEVEL = "MEDIUM"
node --import tsx --test tests/*.test.ts
npm run lint
npx tsc --noEmit
npm run eval:offline -- --model gemini-3.5-flash-lite --strict
npm run eval:ablation -- --model gemini-3.5-flash-lite
```

## 评估记录

v1.0.0 的离线回归使用模拟响应验证执行逻辑。真实模型对照使用 Gemini 3.5 Flash-Lite（MEDIUM）、4 张开发集照片和固定工具响应，样本量不足以估计总体辨识准确率。实验条件和结果见[验收报告](./docs/evaluation.md)与[逐次实验摘要](./docs/measurements.json)。

本地生成的 HTML 报告与详细轨迹保存在 `eval-results/`，不随 Git 提交。
