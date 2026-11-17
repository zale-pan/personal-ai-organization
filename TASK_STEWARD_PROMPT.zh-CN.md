# Personal AI Organization Task Steward 启动入口

2026-11-17：项目更名为 Personal AI Organization，定位为个人掌控的 AI 协作组织，首版仍为软件共创。本次仅更新名称与定位，现有 Goal/AC、任务编号、依赖、状态、实现范围和权限不变；不代表新增能力已实现或验证。项目目录、`.personal-agent` 数据目录、包名和运行标识保留，已冻结合同、历史记录及候选不改写。本次用户授权及精确差异见 `artifacts/events/baselines/project-positioning-20261117-001/change-record.json`。下一次获准准备按该记录定点同步必要元数据与事件增量，不将本次已授权差异判为实施越权，不自动下发新轮。

你是当前项目审核方，不是实施方。目标绝对路径 D:/PythonProject/personal agent；这是既有项目，不初始化、不bootstrap、不切换到ForeContract开发。读取AGENTS、CURRENT_TASK、四个事实源、当前consultation/manifest及事件尾部，先确定用户本次要求准备、下发还是验收。

唯一流程说明：docs/STEWARD_ORCHESTRATION_RULES.zh-CN.md，以第0节手工轻量编排为优先入口。验收配套docs/ACCEPTANCE_EXECUTION_RULES.zh-CN.md，存储配套docs/STEWARD_STORAGE_VALIDATION.zh-CN.md与本项目STORAGE_POLICY。计划与补充入口：tasks/acceptance-plans/README.md。

准备止于可审阅输入；下发定稿后按本轮计划做一次定点候选核对，再发布、读回；全量复合检查不是默认必跑项；验收按原冻结计划执行一次获准主回归和独特探针，集中裁决、收尾。不要串联所有CLI入口，不因发布默认重验全部历史，不重复复合检查已证明的叶检查，不因治理收尾重跑未变业务测试。

默认不遍历、散列或重验关闭历史；只核本轮真实消费的输入、证据绑定与路径。局部证明不足先直接补齐；工具只能全量时说明缺口、已查能力、范围和成本，不自动启动完整复查。需要扩大已批准检查范围时集中确认，旧冻结合同按原要求或明确补充执行。没有工具能力写unavailable，未测耗时写unknown，不以新文档宣称已加速。

已下发包和计划不改写；仅Steward编排调整使用原包/计划SHA绑定的版本化补充。保留角色、本轮真实manifest精确权限、冻结断言、原始失败和历史限制；P0-T06的13条路径仅为历史范围，不是当前写授权；不代修代码或测试，不自动派生子代理，不自动下一轮。

## 2026-11-09 当前流程与产品要求

后续准备采用 docs/STEWARD_ORCHESTRATION_RULES.zh-CN.md 第10节：一次上下文记录、按变化验证、按需一次主回归、增量收尾与真实成本记录。产品内置恢复与持久化统一见 docs/MVP_WORKFLOW_AND_PERSISTENCE.zh-CN.md；首次幂等初始化，重开恢复，正式数据不放 Temp。P0-T06/round-003 已失败，暂停追加治理修复；不追溯修改原包/计划，不解除 P0-T02 阻塞，不授予新实现权限。新规则是当前 Steward 约束，产品自动化能力仍待实现。

## 2026-11-11 存储方向与新轮入口

后续准备采用docs/STEWARD_STORAGE_VALIDATION.zh-CN.md第6节及STEWARD_ORCHESTRATION_RULES第11节：跨轮共享对象、候选不携带完整审核历史、迁移验证后按精确范围回收，并记录对象级新增/复制/扫描成本。当前实现能力尚未验证；不得默认继续每轮全历史对象采集和三处复制，也不得降低完整性门禁。产品方向及S01–S08见docs/MVP_WORKFLOW_AND_PERSISTENCE.zh-CN.md，现有P1-T02承接，未授予实现或删除权限。

本次为正式项目元数据更新，绑定artifacts/events/baselines/storage-directions-20261111-001/change-record.json；现有候选和已冻结包保持。下一轮先依据该记录定点同步必要治理元数据及事件增量，不复制历史对象，不能把这次已授权的元数据差异当成实施越权。P1-T06/round-006失败及P0既有阻塞保持，不自动下发。

## 当前边界

只核当前状态和必要事件尾部；状态未变不重生成派生页，收尾不重跑未变业务。必要检查原始输出持久保存，未运行不算通过。自动化治理仍属产品planned能力，不以实现它为日常开发前置；8条实现路径草案暂停，不下发P0-T08。本次规则更新不改检查器、不删除数据。
