# BioLens v2.0 演示指南

BioLens 根据照片识别生物，按需读取领域规范、查询资料，再把证据与最终候选对齐。用户可以针对同一观察记录继续追问。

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
```

## 客户端演示

按[启动步骤](../README.md#快速开始)配置服务。使用真实模型会向所选模型服务发送图片和输入内容，并可能产生费用。

上传一张生物照片，辨识后打开执行轨迹，对照 Skill、分类查询和保护核对。随后追问“上一个结论中，哪些特征来自照片，哪些信息来自数据库？”

`MOCK_MODE=true` 适合演示交互和事件流。它使用预设回复，不能验证模型对这张照片的判断。

## 源码入口

- [识别接口](../app/api/identify/route.ts)和[追问接口](../app/api/chat/route.ts)共用[请求预算](../lib/harness/request-budget.ts)与[模型循环](../lib/harness/runner.ts)。
- [证据复用](../lib/harness/identity.ts)、[草稿发布](../lib/harness/identify-answer-stream.ts)和[最终对账](../lib/harness/reconcile.ts)决定报告如何引用资料。
