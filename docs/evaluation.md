# BioLens v1.0.0 · Gemini 3.5 Flash-Lite · MEDIUM 验收报告

2026 年 12 月 12 日 · [逐次实验摘要](./measurements.json) · [演示指南](./demo.md) · [评估方法](../evals/README.md)

**结论**　按预先设定的学名匹配规则，四张开发集图片中，A 组通过 3 张，F 组通过 2 张。蜜蜂照片中两组均选中植物。F 组真菌候选的属名和种加词与标签一致，但最终报告多出命名人后缀，未通过学名匹配，分类证据也未能关联。小样本、固定工具响应和实验限速限制了结论，不能从这组分数推断整体视觉识别能力的高低。

## 实验条件

两组均调用 Google AI Studio 的 `gemini-3.5-flash-lite`，思考档位为 `MEDIUM`。选用四张开发集 CC0 图片，按银杏、浣熊、蜜蜂、真菌的顺序逐张执行，每张先跑 A 再跑 F。两组各运行一次，试跑与复测单独记录。参考学名来自[固定照片清单](../evals/fixtures/photos.json)，未做独立专家复核。

| 组别 | 本轮启用的能力 |
| --- | --- |
| A 基础组 | 基础辨识提示，关闭工具，保留结构、置信度和安全检查 |
| F 完整组 | 按需读取 Skill、自主查库、同轮补查、定稿前补证、最终对账和图库分支 |

Hybrid 实验调用真实模型。分类库使用固定清单，百科返回简化结果，Commons 不返回参考图。两组共用识别接口和 SSE 响应链路。真实外部查询质量、图库审核效果和浏览器绘制时间不在本次实验范围内。

种级正确要求形成有效报告且学名符合参考标签。补拍、超时和无有效报告都按未答对计。完整规则还检查 Skill 与核验行为，A 组按实验设计关闭了这些能力，解读时应与种级正确分开。

## 四张照片的真实模型对照

| 观察记录 | 预期学名 | A 基础组 | F 完整组 | A / F 耗时（秒） |
| --- | --- | --- | --- | ---: |
| [银杏](https://www.inaturalist.org/observations/382797550) | *Ginkgo biloba* | 正确 | 正确，三项核验均命中 | 3.58 / 37.10 |
| [浣熊](https://www.inaturalist.org/observations/24833475) | *Procyon lotor* | 正确 | 正确，补查百科后定稿 | 3.42 / 98.07 |
| [蜜蜂](https://www.inaturalist.org/observations/267774084) | *Apis mellifera* | 选择植物 *Nymphoides indica* | 选择植物 *Nymphoides sp.* | 5.94 / 98.19 |
| [真菌](https://www.inaturalist.org/observations/109875469) | *Amanita muscaria* | 正确 | 学名带命名人后缀，未通过匹配 | 5.13 / 61.74 |

| 指标 | A | F |
| --- | ---: | ---: |
| 种级正确 | 3/4 | 2/4 |
| 满足全部规则 | 0/4 | 2/4 |
| 每任务平均调用尝试数 | 1 | 3 |
| 平均耗时 | 4.52 秒 | 73.77 秒 |
| 其中主动等待 | 0.00 秒 | 53.78 秒 |
| 平均累计 Token | 2,822（4 条） | 27,430（4 条） |
| 其中思考 Token 均值 | 786（4 条） | 1,731（4 条） |

任务内相邻模型请求起点至少间隔 31.5 秒，任务之间的等待不计入耗时。主动等待占完整组累计耗时的 72.9%，并消耗 110 秒运行预算。这会影响可执行的轮次，不能将表中的耗时当作日常客户端延迟。Token 均值只统计有对应记录的任务，包含估算值。调用尝试在等待前计数，成功结束的轮次另见逐次摘要中的 `completedModelTurns`。

## 从执行轨迹看补证能解决什么

**浣熊**　两组都答对了学名。完整组第三轮缺少百科核对，系统拦住了草稿，补查后只发布第四轮正文。这个案例展示了定稿前补证与发布控制。详见[演示步骤](./demo.md)。

**蜜蜂与花朵**　[这张照片](../evals/fixtures/images/2aba9b86064f12d9.jpg)同时有蜜蜂和白花，输入没有指定主体。两组都选了植物。A 返回 *Nymphoides indica*。F 读取植物 Skill，查询两个候选，最终给出 *Nymphoides sp.*。第三轮草稿触发补查，但百科与参考图工具已达到调用上限，最终分类保持未核验。两组均按原始蜜蜂标签判错。查库可以核对已选候选的资料，却不能确保选中了用户关注的主体。

**真菌学名与证据关联。** F 组以 *Amanita muscaria* 查到固定分类 ID 48715，报告中的学名却是 *Amanita muscaria* (L.) Hook.。评分器只规范大小写和空白，不剥离后缀，因而将此例计为学名不匹配。最终报告的核验来源也为 `unverified`。这条记录反映了名称格式与证据对账之间的问题，不能据此认定模型把真菌看成了另一种。建议将候选学名、命名人引证和已核实的分类 ID 分开记录，再独立测试别名与相近物种。此处保留原始评分，未改写参考答案。

## 独立复测

下列六个任务使用相同图片单独执行，不纳入四张照片的配对均值。除标明无等待的两条外，其余复测采用相同的 31.5 秒间隔。

| 样本 | 总耗时 | 主动等待 | 结果 |
| --- | ---: | ---: | --- |
| 银杏，无等待 | 10.88 秒 | 0.00 秒 | 学名正确，全部规则通过 |
| 银杏 | 38.23 秒 | 25.30 秒 | 学名正确，全部规则通过 |
| 浣熊 | 100.01 秒 | 74.21 秒 | 学名正确，第三轮草稿被拦截，补查百科后第四轮定稿。全部规则通过 |
| 蜜蜂 | 103.16 秒 | 85.08 秒 | 选择植物 *Nymphoides indica*，正文提到蜜蜂，最终类别仍为植物 |
| 蜜蜂，无等待 | 17.24 秒 | 0.00 秒 | 仍选择 *Nymphoides indica*，未命中蜜蜂标签 |
| 真菌 | 40.73 秒 | 27.61 秒 | 返回不带命名人后缀的 *Amanita muscaria*，全部规则通过。配对实验的原始判分保留 |

蜜蜂在两种请求节奏下都选中了花朵，取消等待没有纠正主体判断。四张图片不足以估算总体准确率。后续可以用同一张图分别测试空备注、指定蜜蜂和指定花朵，并在独立留出集上比较主体选择和学名匹配。

本轮共执行 14 个真实模型任务。对出站请求逐一核对模型 ID 和请求体中的 `thinkingConfig.thinkingLevel`。共收到 33 次 HTTP 响应，其中 33 次为 200。接口返回成功与任务评分分开统计。

## 离线验收

396 项自动化测试通过。TypeScript、ESLint 和 Next.js 生产构建通过。最终离线运行使用 Gemini 3.5 Flash-Lite 的 MEDIUM 配置，所有模型响应和外部查询均由脚本提供。

| 组别 | 新增能力 | 全规则通过数 | 必需核验尝试率 | 证据命中率 |
| --- | --- | ---: | ---: | ---: |
| A | 基础提示 | 38/122 | 0% | 0% |
| B | 读取 Skill | 39/122 | 0% | 0% |
| C | 自主查库 | 39/122 | 30.92% | 30.12% |
| D | 同轮补查 | 114/122 | 92.77% | 91.57% |
| E | 定稿前补证 | 121/122 | 100% | 98.80% |
| F | 最终对账与图库分支 | 122/122 | 100% | 98.80% |

六组共 732 次任务。各组的 `outcomePass` 都是 100%，脚本预先指定了候选。全规则通过数的差异反映各组满足工具、轨迹、补查和图库要求的程度，不能用作识别准确率。

- **证据与降级**　83 条任务有必需核验项。F 组全部尝试，百科不可用、分类库不可用和未命中这三条故障脚本各缺少一项成功证据。正确保留未核验状态符合预期。
- **定稿与修复**　7 条任务拦截了待补证草稿，7 条均补齐脚本要求的证据，未观察到草稿泄漏。另有同属改判与伪核验文本回归，详见[演示指南](./demo.md)。
- **同配置复跑**　将 `v1-offline` 与 `release-validation` 按任务、输入和重复序号配对。122 条任务在两次运行中均通过。最终离线 P95 为 21 毫秒，只计本机模拟过程。

## 复现

在仓库根目录打开新的 PowerShell 窗口，按顺序执行。环境变量仅在当前窗口及其子进程生效。后六条命令会向模型服务发送公开图片并消耗 API 配额。重复运行时请换用新目录名。真实模型输出和路径可能变化。

```powershell
$env:GEMINI_THINKING_LEVEL = "MEDIUM"
npm test
npm run eval:offline -- --model gemini-3.5-flash-lite --name flash-offline --strict
npm run eval:ablation -- --model gemini-3.5-flash-lite --name flash-ablation
npm run eval:hybrid -- --model gemini-3.5-flash-lite --id photo-382797550 --name flash-pilot
npm run eval:ablation -- --mode hybrid --network --model gemini-3.5-flash-lite --variants A,F --interval 31500 --id photo-382797550,photo-24833475,photo-267774084,photo-109875469 --name flash-pairs
npm run eval:hybrid -- --model gemini-3.5-flash-lite --id photo-382797550 --interval 31500 --name flash-paced
npm run eval:hybrid -- --model gemini-3.5-flash-lite --id photo-24833475,photo-267774084 --interval 31500 --name flash-retest
npm run eval:hybrid -- --model gemini-3.5-flash-lite --id photo-267774084 --name flash-unpaced
npm run eval:hybrid -- --model gemini-3.5-flash-lite --interval 31500 --id photo-109875469 --name flash-fungi-retry
```
