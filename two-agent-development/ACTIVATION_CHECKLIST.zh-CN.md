# 新项目启用检查表

> 本表是新项目唯一启用路线。未通过全部门禁前，只能执行文档化的 P0 治理
> bootstrap 任务，不得批准业务任务；文件存在不等于 implemented、exercised 或 verified。

## 0. 项目定义与拆解

- [ ] 已完成 `PROJECT_BRIEF.md`，区分事实、假设和未知项。
- [ ] 已定义使命、初始交付物、非目标和 protected surfaces。
- [ ] 每个 Goal 至少有一个可观察 AC。
- [ ] 已建立组件责任、数据所有权、依赖和禁止耦合。
- [ ] 已按依赖形成阶段、exit gates 和全量任务清单。
- [ ] 每个任务有 goal_refs、acceptance_refs、dependencies 和验证方法。
- [ ] `TASK_CATALOG.md` 已列出所有阶段任务，不只有当前任务。
- [ ] `TRACEABILITY_MATRIX.md` 没有 orphan Goal、AC 或 Task。
- [ ] 第一项 next action 的前置条件均已满足。
- [ ] 已完成 `PLANNING_REVIEW_CHECKLIST.zh-CN.md`。

## A. 事实源

- [ ] 已创建 `PROJECT_GOALS.json`，每个验收条件有稳定 ID。
- [ ] 已创建 `DEVELOPMENT_STATUS.json`，当前阶段和 next action 唯一。
- [ ] 已创建 `COLLABORATION_POLICY.json`，角色和权限清楚。
- [ ] 已保存实际配置 Prompt 的字节一致项目副本，并记录运行时无法回读时的限制。
- [ ] 已采用 `ROUND_PROVENANCE.md` 和 `EVENT_LOG_PROTOCOL.md`，且没有把模板数据当成真实历史。
- [ ] `AGENTS.md` 只包含启动必需规则。
- [ ] Markdown 被明确标记为审阅视图，不作为实现证据。
- [ ] 正式审阅页只由 `review-views.json` 的三个输出生成，没有另建重复状态页。

## B. 角色边界

- [ ] 已把英文 Implementation Agent 初始 Prompt 配置到对应运行时。
- [ ] 用户已通过中文审阅版核对该 Prompt。
- [ ] 日常唤起只使用最短启动消息，让代理读取 CURRENT_TASK，不复制整份任务。
- [ ] Task Steward 可以写治理文档和证据，但对实现代码只读。
- [ ] Implementation Agent 默认没有写权限。
- [ ] 每项任务通过精确文件清单授予临时写权限。
- [ ] 凭据、生产端点、原始数据、评测器和参考代码已列为 protected。
- [ ] 已说明仓库检查与操作系统隔离的差别。

## C. 当前任务

- [ ] `next_actions[0]` 指向 pending task。
- [ ] task 的 goal/acceptance refs 均能解析。
- [ ] 已与用户商讨目标解释、方案、范围、文件、错误模型、测试和取舍。
- [ ] 商讨记录已归档且状态为 `agreed`。
- [ ] 英文任务书包含编号要求、错误模型和测试矩阵。
- [ ] 中文任务书已同步。
- [ ] task manifest 只列精确可写文件。
- [ ] `CURRENT_TASK.md` 与 ledger/manifest 完全一致。
- [ ] round-001 指令已归档。
- [ ] Task Steward 已冻结本轮 package，列出 Prompt、policy、账本、任务书、商讨和 instruction 的 raw-byte SHA-256。
- [ ] Implementation Agent 无权写 round-manifest。

## D. 验收能力

- [ ] project check 能发现队列、引用和证据漂移。
- [ ] scope check 能拒绝未授权路径和目录穿越。
- [ ] 有定向测试、全量测试、lint 和构建命令。
- [ ] Task Steward 能独立运行命令，而不是复用代理日志。
- [ ] 验证证据记录命令、结果、哈希、行为、限制和 decision。
- [ ] 状态迁移事件记录使用递增 sequence、完整 artifact hashes 和连续 hash chain。

## E. 失败与恢复

- [ ] 修正使用新 round，不覆盖历史。
- [ ] 无报告时记录 missing，不补造。
- [ ] 无法解析的代理报告原样保留。
- [ ] verification_failed 不增加阶段完成数。
- [ ] blocked 只用于真实外部依赖，不用于普通实现失败。

## F. 启用门槛

- [ ] 已记录一次性 P0 bootstrap 例外：自动检查器存在前由 Task Steward 手工核对引用、精确路径和保护面，且不得用于业务任务。
- [ ] 治理检查器由 Implementation Agent 在已商讨、精确授权的任务中实现或适配，Task Steward 未修改其实现代码。
- [ ] 用一个允许路径演练 scope pass。
- [ ] 用一个禁止路径演练 scope fail。
- [ ] 用一个不存在的 evidence 演练 project fail。
- [ ] 篡改一个 round 输入能被哈希检查拒绝。
- [ ] 断开、重排或修改一条治理事件能被 project check 拒绝。
- [ ] 修复后全部门禁通过。
- [ ] 所有 approved/active/事实源文件中的项目名、运行时、命令、日期、哈希等占位符已替换；占位符只保留在 `_templates` 或明确不执行的 draft/example 文件中。
- [ ] `task_interactions/` 与 `artifacts/` 的真实任务路径中不存在预填的报告、handoff 或 verification。

## G. 不可变输入与派生审阅页门禁

- [ ] 已由用户同意独立治理任务，精确授权 Implementation Agent 的实现与测试路径。
- [ ] 已实现 package 构建/只读校验；包含所有实际提供输入的字节快照、最小 agent_read_set、无自哈希循环。
- [ ] 已实现 JSON 事实源到 Markdown 的确定性生成及完全只读 `--check`。
- [ ] 组件事实源统一为 `COMPONENT_REGISTRY.json`；人工决策文档未被自动覆盖。
- [ ] 包缺件、额外件、篡改、路径逃逸和受保护面冲突的负向测试通过。
- [ ] 视图缺失、过期、手改、越界输出及 `--check` 无写入负向测试通过。
- [ ] Task Steward 已在隔离副本独立复跑全部门禁并写证据；此前 policy 不得称 active。
- [ ] 首个正式 package 的状态、入口和事件在同一治理变更中一致；没有把 P0 bootstrap 记录伪装成正式业务验证。
- [ ] P0 bootstrap 例外已关闭；后续任务只走已验证的 package 路线。
- [ ] 全部 F/G 门禁通过后，才把 policy 从 `configured` 改为 `active` 并批准第一项业务任务。

## H. 首个商讨时间见证与轮次生命周期

- [ ] 已统一六个商讨状态，not_started 列入规则，superseded 不混入商讨域。
- [ ] P0 冻结输入包含 CONSULTATION_WITNESS_RULES.md；对应检查器由实施代理实现。
- [ ] 不同事件位置的 not_started→awaiting_decision→agreed 演进通过。
- [ ] 同一最新位置多见证一致通过，矛盾见证在两种顺序下均拒绝。
- [ ] 旧声明、未来/同事件/错任务/缺失/篡改见证及重复同意、非法迁移拒绝。
- [ ] 较旧坏哈希不因较新好见证被隐藏；后来快照不重置已跟踪事件。
- [ ] live/frozen task、route、package、report 的显式 task_id/round_id 和报告路径一致。
- [ ] 当前轮下发单独对齐，历史所有事件继续验链；旧轮下发不能授权新轮。
- [ ] 失败纠正使用新轮并保留证据；未下发准备包可新轮替换但不能冒充已实施。
- [ ] 新项目完整初始化→商讨→批准→真实下发→报告→独立验收投影通过。
- [ ] 候选事件先仓库外预检，真实日志不含未接受候选；回执不冒称提供商接收。
- [ ] 全部 F/G/H 门禁通过且独立证据可解析后才允许 active 与业务下发。
