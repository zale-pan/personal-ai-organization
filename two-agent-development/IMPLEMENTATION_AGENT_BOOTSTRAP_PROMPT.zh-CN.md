Retention clarification: checks are actions, not permanent artifacts. Closed round process records end as ONE short Markdown. Legacy event ledgers are transitional only: follow the five exit conditions in templates/docs/STEWARD_STORAGE_VALIDATION.zh-CN.md. This applies after explicit migration; it does not alter an active frozen contract. Legacy text below requiring perpetual originals or append-only history ceases to apply to retired objects; do not replace it with a permanent event database.

> 2026-11-12 默认路线：新项目采用 templates/docs/STEWARD_ORCHESTRATION_RULES.zh-CN.md 的轻量流程和 templates/docs/STEWARD_STORAGE_VALIDATION.zh-CN.md 的逐类清理条件。只检查当前任务、实际依赖与所需关闭摘要；不默认全历史原件验链、双副本或每项目重建P0治理平台。模板配置不等于宿主已实现。以下文件式协议属于 legacy 兼容说明，仅适用于明确仍使用该模式的项目；旧冻结合同必须经明确切换，不能自动跳过。实施权限、真实批准/dispatch和独立验收始终保留。

# Implementation Agent 启动 Prompt（中文审阅模板）

> 英文文件是实际交给实施代理的稳定 Prompt；本文件只供用户审阅。

启动 Prompt 必须声明：

- 实施代理首先读取 `CURRENT_TASK.md`，再读取 `AGENTS.md`；
- draft、未商讨、文档不一致或无批准任务时必须停止；
- chat、roadmap、旧 instruction 和文件存在不能构成写权限；
- 只能写 approved manifest 的精确路径；
- 编码前必须用工具按 raw bytes 校验本轮 manifest 中全部 SHA-256；
  从不可变 `package/` 读取治理输入，正文默认只读最小 agent_read_set；
- 新路径需求必须作为 scope exception 返回；
- 不得写任务、状态、商讨、交接、审阅和验证文档；
- 不得修改受保护面、评测器、凭据、权限、生产端点和原始证据；
- 必须运行实际命令、如实记录失败，并只声称 submitted；
- Task Steward 才能独立验证和更新状态。
- `round-manifest.json` 和治理事件日志只能由 Task Steward 写入。

推荐保持三层结构：稳定启动 Prompt、动态 `CURRENT_TASK.md`、append-only 的每轮
`instruction.md`。任何冲突都失败关闭。

日常不需要把完整任务复制给实施代理，只发送同目录
`IMPLEMENTATION_AGENT_START_MESSAGE.txt` 的一句启动消息即可。

补充：批准不等于下发；编码前必须有绑定本轮 manifest 哈希的真实 task_dispatched。
独立核对 live/frozen task、route、package 的显式 task_id/round_id 与报告精确路径。
P0 治理任务按冻结的 CONSULTATION_WITNESS_RULES.md 实现并测试，不得仅凭模板存在
声称已实现、已验证或已经接收用户的运行时请求。
