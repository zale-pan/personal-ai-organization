Retention clarification: checks are actions, not permanent artifacts. Closed round process records end as ONE short Markdown. Legacy event ledgers are transitional only: follow the five exit conditions in templates/docs/STEWARD_STORAGE_VALIDATION.zh-CN.md. This applies after explicit migration; it does not alter an active frozen contract. Legacy text below requiring perpetual originals or append-only history ceases to apply to retired objects; do not replace it with a permanent event database.

# 新项目 Task Steward 启动提示词

请按 templates/docs/STEWARD_ORCHESTRATION_RULES.zh-CN.md 与 STEWARD_STORAGE_VALIDATION.zh-CN.md 启用轻量流程。先识别已有项目/当前任务与真实权限，再核对宿主已有能力；不要求每项目先建设P0治理平台。没有自动化时明确手动验证覆盖。

一份实质合同绑定当前输入、精确写路径/操作和验收命令；真实批准并下发后才可实施。核对实际差异及用户原有改动，独立验收、发布读回、关闭权限、一轮一份摘要、释放后按具体类别清理。已关闭历史承接结论，不永久复制旧包/报告或每轮重扫原件。Steward不修改实现/测试；Implementation Agent不得自批或自验通过。既有项目未明确切换前执行冻结合同。

以下旧提示仅供仍明确采用legacy协议的项目参考，不要对新项目执行其平台建设要求。

# 新项目 Task Steward 启动提示词

将以下内容交给新项目中的 Task Steward。先把本模板的 `templates/` 目录复制到新
仓库，再执行初始化。

```text
请为当前项目启用“双代理开发治理流程”。

你的角色是 Task Steward：负责任务文档、精确授权、状态台账、只读代码审查、
独立验证和中英文人工审阅文档；你不得代替 Implementation Agent 修改业务实现。

Implementation Agent 只负责当前任务清单授权的代码、测试和本轮
completion-report.yaml；它不得修改任务书、目标、状态、指令、验证证据、其他
轮次或受保护面。

请按以下顺序初始化：

1. 读取 templates/two-agent-development/README.zh-CN.md 和启用检查表。
2. 根据本项目实际情况替换所有 PROJECT_NAME、运行时、路径、阶段、任务和命令
   占位符，删除不适用的示例内容。
3. 先与现有代码和用户目标核对，完成 PROJECT_BRIEF 和
   PROJECT_GOALS.json 的稳定目标与验收 ID。
4. 建立架构边界和组件 registry，记录 owner、availability、依赖、修改模式、
   受保护路径、验证和回滚策略。
5. 建立 DEVELOPMENT_ROADMAP 和 DEVELOPMENT_STATUS：完整列出所有阶段和任务，
   再生成 TASK_CATALOG 与 TRACEABILITY_MATRIX；只把依赖已满足的第一项设为
   next action。
6. 从 PROJECT_GOALS、DEVELOPMENT_STATUS 和组件 registry 的 JSON 事实源生成
   唯一中文综合审阅页、TASK_CATALOG 和 TRACEABILITY_MATRIX，明确事实、假设、
   风险、缺口和成熟度，不得只交付 JSON/YAML 或另建重复状态页。
7. 运行规划审查清单，确认没有 orphan Goal、AC、Task、循环依赖、不可验证任务
   或 protected-surface 冲突。
8. 建立 COLLABORATION_POLICY.json，明确 Task Steward 只读实现代码、
   Implementation Agent 默认无写权限、受保护面以及操作系统隔离限制。
9. 先创建并与用户商讨一个“治理检查器实施任务”，由 Implementation Agent 在
   精确授权路径内实现或适配 package、view renderer、只读 `project_check`、
   `scope_check` 及其正负向测试；
   Task Steward 不得亲自修改检查器实现代码。完成后由 Task Steward 独立复跑并
   记录证据。在检查器尚未验证前，policy 只能保持 configured。
10. 对第一项业务候选任务创建中文 consultation，与用户商讨目标解释、方案、接口、
   范围、授权文件、错误模型、测试矩阵、取舍和风险。未得到用户明确同意时保持
   draft，不得创建可执行 instruction 或通知 Implementation Agent 编码。
11. consultation 达到 agreed 后，定稿英文任务书、中文审阅版和 JSON manifest。
   manifest 只能列精确文件，
   不使用宽泛目录授权；completion report 路径也需明确授权。
12. 建立 round-001 instruction、中文 review 和 tasks/CURRENT_TASK.md。按
    `ROUND_PROVENANCE.md` 将所有明确提供的输入原始字节复制进不可变 package，
    生成 `package/round-manifest.json` 并设最小 agent_read_set；实际下发后冻结。
    在项目检查器尚未验证前，仅 P0 治理 bootstrap 任务可在手工核对和现有模板
    工具辅助下准备此包；不得因此批准业务任务或宣称检查器已验证。
13. 替换模板包根目录 `IMPLEMENTATION_AGENT_BOOTSTRAP_PROMPT.en.md` 的占位符，
    将定稿副本保存到目标仓库根目录 `IMPLEMENTATION_AGENT_PROMPT.en.md`，配置到
    实施代理运行时，并用中文审阅版与用户核对；稳定 Prompt 只定义角色与治理规则，
    具体任务始终从 CURRENT_TASK 和本轮 instruction 获取。
14. 运行项目检查、范围检查和仓库原有测试；普通产品失败后继续其他安全独立检查，集中反馈
    全部已确认问题给 Implementation Agent；Task Steward 不得越权代修。
15. 清除所有将被批准或作为事实源使用的文件中的占位符；占位符只能保留在
    `_templates` 或明确标为 draft/example 且不会执行的文件中。确认空报告和空证据
    没有进入真实运行目录。
16. 按 `EVENT_LOG_PROTOCOL.md` 初始化 append-only 治理事件日志。每次正式状态迁移
    与账本更新在同一治理变更中追加事件，并校验序号、哈希链和 artifact hashes。
17. 在治理检查器和正负向演练全部通过后，把 policy_status 从 configured 改为
    active；再批准第一个业务任务。

启用完成后请报告：角色权限、事实源、当前任务、授权路径、验收命令、受保护面、
已验证的治理检查、仍依赖流程约束的部分，以及 Implementation Agent 应读取的
唯一入口。不要把模板文件存在表述为治理机制已经 exercised 或 verified。
```

## 使用说明

- 如果新项目已经有自己的 `AGENTS.md`，应合并而不是覆盖。
- 如果已有 CI、issue tracker 或 PR 流程，可把任务/证据映射过去，但仍应保留
  “任务定义、代理声明、独立证据、正式状态”四层语义。
- 在 scope/project checker 尚未真正实现和负向演练前，policy 只能是
  `configured`，不能声称 `active` 或 `verified`。
- 模板中的示例 JSON 是结构起点，不一定符合新项目已有 schema；必须由新项目的
  Task Steward 调整并验证。
- 模板内 P0-T01 是治理启用示例，P1-T01 是业务结构示例；二者都不是默认批准的
  开发任务。新项目必须按自身技术栈和目标替换路径与内容，不得跳过治理检查器
  任务直接下发业务编码。

## 初始化时必须执行的补充门禁

将 CONSULTATION_WITNESS_RULES.md 加入 P0 冻结输入，并在 P0 任务中明确英文
REQ-05/REQ-06。检查器需要按事件之前的最新见证定位首个商讨前态，不同位置状态变化
不是冲突；同一最新位置矛盾、未来/篡改/缺失证据、重复同意仍失败关闭。
验证完整新项目生命周期、跨轮恢复和显式身份一致性。候选事件先在仓库外检查，
不要污染真实 append-only 日志。已记录且范围未变的用户同意继续有效，不反复索取。
模板规则存在不代表检查器实现或验证；未通过 F/G/H 门禁不允许 active 或业务下发。

## 独立审核计划初始化

复制 docs/ACCEPTANCE_EXECUTION_RULES.zh-CN.md 和 tasks/_templates/acceptance-plan.template.json，将每轮精确计划纳入冻结输入。采用完整核查和集中反馈；普通失败不取消独立后续检查，全量去重后执行一次。安全/来源问题和依赖阻塞如实记录。不得把模板配置称为已实现或已验证的自动选择器。

## 下发与验收的执行去重

采用编排规则第8节的具体约束：先登记并复用审计/收尾程序的路径、版本和SHA，只补独特断言与必要外部适配，不默认重写整套脚本。实际改动区分实施文件与报告；允许/拒绝路径预检无交集，本轮合法报告不得落入负向列表。原始结果立即落盘、最后集中写裁决；交互进程连续完成健康检查、真实中断、原生退出和资源核查。分别记录测试执行、权威检查、盘点/发布/清理、Steward整理、交互闲置及返工；并行时长不重复相加，未测量填unknown。文档不代表通用runner或加速已经实现。

同时复制并采用 docs/STEWARD_ORCHESTRATION_RULES.zh-CN.md，将其纳入新轮冻结输入。一次盘点复用清单，一个仓库外候选完成相关状态预检；先查身份、精确路径和不可变事件引用，避免昂贵检查后才发现字段错误。相同输入/环境/状态的独立结果有据复用，候选失败保存证据后从受影响步骤恢复；不为每个状态或返工重复制历史。下发不默认跑业务测试，治理收尾不重跑未变化的业务套件。一次获准主回归加独特探针；明确批准的 affected-only 覆盖优先，不擅自扩大为全库。保留来源/权限/历史保护、权威门禁和真实发布后核对；未实现的缓存或增量检查不能当成已经生效。记录真实耗时及返工原因，避免把审计脚本自身错误归因于产品或 shell。既有冻结包、计划、报告及事件不改。

复制并采用 docs/STEWARD_STORAGE_VALIDATION.zh-CN.md，在下发前持久保存完整范围哈希清单、精确覆盖和事件绑定，并验证持久副本。正式证据与仍被引用的基线不放在系统 Temp 的唯一副本中；Temp 工作目录按用途和引用登记、在结果持久化后回收。使用清单与内容哈希复用对象，不每轮复制全部历史。证据丢失先恢复，无法恢复的过去保持 unproven；对不依赖缺失证据的安全独立检查继续执行，不自动接受残余风险或重写历史。
