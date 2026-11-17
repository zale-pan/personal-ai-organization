Retention clarification: checks are actions, not permanent artifacts. Closed round process records end as ONE short Markdown. Legacy event ledgers are transitional only: follow the five exit conditions in templates/docs/STEWARD_STORAGE_VALIDATION.zh-CN.md. This applies after explicit migration; it does not alter an active frozen contract. Legacy text below requiring perpetual originals or append-only history ceases to apply to retired objects; do not replace it with a permanent event database.

> 2026-11-12 默认路线：新项目采用 templates/docs/STEWARD_ORCHESTRATION_RULES.zh-CN.md 的轻量流程和 templates/docs/STEWARD_STORAGE_VALIDATION.zh-CN.md 的逐类清理条件。只检查当前任务、实际依赖与所需关闭摘要；不默认全历史原件验链、双副本或每项目重建P0治理平台。模板配置不等于宿主已实现。以下文件式协议属于 legacy 兼容说明，仅适用于明确仍使用该模式的项目；旧冻结合同必须经明确切换，不能自动跳过。实施权限、真实批准/dispatch和独立验收始终保留。

本页后续旧P0启用步骤为legacy参考，不是新项目默认前置任务。新项目不继承任何来源项目的验收结论。

# 双代理开发治理模板

> 本模板只规定一条新项目路线：不可变 round package、JSON 事实源派生审阅页、
> 精确路径授权和独立验收。模板中的工具与测试是可复用起点，不等于目标项目已
> exercised/verified。治理检查器及其正负向测试须在目标项目完成适配和独立验收；
> 在此之前仅允许检查器启用任务使用文档化的 P0 bootstrap 例外，业务任务不得下发。
> 既有项目的旧轮次属于各自项目的历史证据，不是本模板提供的另一条执行路线。

> 适用于“一个代理负责任务治理与验收，另一个代理负责编码”的软件项目。
> 本模板不依赖 AHE、Python、Codex 或 DeepSeek；角色名和命令均可替换。

## 快速入口

- Task Steward 新项目初始化：`TASK_STEWARD_BOOTSTRAP_PROMPT.zh-CN.md`
- Implementation Agent 初始英文 Prompt：`IMPLEMENTATION_AGENT_BOOTSTRAP_PROMPT.en.md`
- Implementation Agent 中文审阅版：`IMPLEMENTATION_AGENT_BOOTSTRAP_PROMPT.zh-CN.md`
- 每次唤起 Implementation Agent 的最短消息：`IMPLEMENTATION_AGENT_START_MESSAGE.txt`
- 新项目完整检查：`ACTIVATION_CHECKLIST.zh-CN.md`
- 每轮输入来源协议：复制后项目中的 `ROUND_PROVENANCE.md`
- 状态事件协议：复制后项目中的 `EVENT_LOG_PROTOCOL.md`
- 设计取舍说明：`V2_DECISION.zh-CN.md`（背景，不是另一套操作步骤）
- round package：复制后项目中的 `ROUND_PROVENANCE.md` 和 `task_interactions/_templates/round-manifest.template.json`
- 可复用实现与测试：`templates/governance/v2_package.py`、`v2_review.py` 及
  `templates/tests/governance/test_v2_*.py`；复制后仍须与目标项目的 project/scope
  检查器集成并完成正负向验收，不能因文件存在就激活。
- 自动审阅页：复制后项目中的 `REVIEW_VIEW_GENERATION.md` 和 `review-views.json`

## 1. 完整流程不是从双代理开始

双代理是“执行与验收层”，前面必须先完成项目定义和任务拆解。可复用的完整流程
应为：

```text
项目输入与现状盘点
  -> 使命、用户、交付物、非目标、受保护面
  -> 目标与可验证验收条件
  -> 架构边界和组件责任
  -> 阶段、依赖和退出门禁
  -> 全量任务清单
  -> Goal / AC / Phase / Task 追踪核对
  -> 第一项任务就绪审查
  -> 双代理实施、独立验收和状态推进
```

如果没有前六步，`CURRENT_TASK.md` 只是一个提示词入口，不是可靠的项目计划。
本模板把规划层和双代理执行层都纳入范围。

## 2. 规划层必须形成的文档

| 文档 | 用途 | 权威性 |
|---|---|---|
| `PROJECT_BRIEF.md` | 原始需求、用户、现状、交付物、约束、未知项 | 需求基线，变更需记录 |
| `PROJECT_GOALS.json` | 稳定 Goal/AC ID、状态、实现/运行/验证证据 | 目标事实源 |
| `ARCHITECTURE_BOUNDARIES.md` | 数据流、责任、依赖、禁止耦合、外部系统 | 架构审阅基线 |
| `COMPONENT_REGISTRY.json` | 组件 owner、可用性、路径、修改模式、验证与回滚 | 组件边界事实源 |
| `DEVELOPMENT_ROADMAP.md` / `.en.md` | 阶段划分、依赖顺序、阶段成果和退出门禁 | 解释视图 |
| `DEVELOPMENT_STATUS.json` | 全量任务清单、状态、证据、阻塞和 next action | 状态事实源 |
| `docs/GOVERNANCE_REVIEW.zh-CN.md` | 目标、状态、组件和整体规划的中文综合审阅 | JSON 派生视图 |
| `TASK_CATALOG.md` | 按阶段展示所有任务及目标/验收映射 | JSON 派生视图 |
| `TRACEABILITY_MATRIX.md` | Goal → AC → Phase → Task → 验证方式 → 证据 | JSON 派生视图 |
| `PLANNING_REVIEW_CHECKLIST.zh-CN.md` | 进入实施前的规划门禁 | 人工签核清单 |
| `ROUND_PROVENANCE.md` | 规定每轮治理输入的字节哈希和冻结规则 | 执行审计协议 |
| `EVENT_LOG_PROTOCOL.md` | 规定 append-only 状态事件和哈希链 | 状态历史协议 |

任务总清单应由 `DEVELOPMENT_STATUS.json` 的所有 phase/pending/completed 项表达，
`TASK_CATALOG.md` 只是便于人读的生成视图。不要再建立另一个可独立修改的机器任务
数据库，否则会出现两个状态源。

所有机器规划文档都必须有可供人工审阅的对应视图，并明确映射关系：

| 机器事实源 | 人工审阅版 |
|---|---|
| `PROJECT_GOALS.json` | `docs/GOVERNANCE_REVIEW.zh-CN.md`、`TRACEABILITY_MATRIX.md` |
| `DEVELOPMENT_STATUS.json` | `docs/GOVERNANCE_REVIEW.zh-CN.md`、`TASK_CATALOG.md`、`TRACEABILITY_MATRIX.md` |
| `COMPONENT_REGISTRY.json` | `docs/GOVERNANCE_REVIEW.zh-CN.md`；架构决策仍独立编写 |
| Goal/AC/Task 交叉引用 | `TRACEABILITY_MATRIX.md` |
| 整体规划状态 | `docs/GOVERNANCE_REVIEW.zh-CN.md` |

项目说明、咨询、架构决策和验收叙述可另行人工编写，但不得另建重复状态页。

人工审阅版不能比机器事实源声称更强的状态，也不能成为另一套可独立更新的事实源。

## 3. 项目拆解和目标核对规则

### 3.1 从需求到目标

每个目标必须包含：稳定 ID、业务/工程结果、至少一个可观察验收条件、非目标、
计划组件、外部依赖、验证协议和当前限制。验收条件不能只写“实现某模块”，而应
描述可独立判断的行为、边界或指标。

### 3.2 从目标到阶段

阶段按依赖和可验证成果拆分，不按人员或文件夹拆分。每个阶段必须有：输入前提、
核心结果、完整任务列表、exit gate、blocker/readiness。后续阶段不能用“接口已存在”
假装前置能力已验证。

### 3.3 从阶段到任务

每个任务应满足：

- 一个主要结果，可在一次独立验收中判断；
- 明确 `goal_refs` 和 `acceptance_refs`；
- 明确依赖、输入数据、外部条件和测试 oracle；
- 明确 in scope、out of scope、错误模型和最低测试矩阵；
- 明确允许修改的文件面和受保护面；
- 能在失败时用新 round 修正，而不需要重写整个阶段；
- 不把“配置、Schema 或空接口存在”当作功能实现。

### 3.4 下发前必须核对

Task Steward 必须确认：

1. 每个 Goal 至少有一个 AC；
2. 每个 AC 至少映射到一个任务，或明确标记 deferred/non-goal；
3. 每个任务都能解析到现存 Goal 和 AC；
4. 没有孤立任务、重复任务或循环依赖；
5. phase exit gate 能由本阶段任务证据支持；
6. 任务不要求修改 protected/forbidden 组件；
7. 需要的数据、工具、版本和外部接口已具备，或任务可离线推进；
8. 验收方法能区分成功、失败和“尚未验证”；
9. `next_actions[0]` 确实是依赖已满足的第一项 pending；
10. `TRACEABILITY_MATRIX.md` 与两个 JSON 事实源一致。

### 3.5 每项任务实施前必须先商讨

任务出现在全量清单中不等于可以立即编码。对每个即将成为 next action 的任务，
Task Steward 必须先创建 `tasks/consultations/<task-id>.zh-CN.md`，并与用户讨论：

- 对 Goal/AC 的具体解释和“完成”的含义；
- 已确认事实、假设、缺失数据与外部依赖；
- 拟采用的接口、数据模型和兼容策略；
- 精确 in scope / out of scope；
- 拟授权文件及为何必须修改；
- 错误模型、失败关闭边界和敏感信息处理；
- 测试矩阵、独立验收方式和代表性数据；
- 可选方案、取舍、风险和需要用户决定的问题。

商讨状态使用 `not_started`、`awaiting_discussion`、`awaiting_decision`、
`ready_for_review`、`agreed`、`rejected`；任务替换另记执行域，不能把 `superseded`
混入商讨状态。首个商讨事件的前态必须按事件之前的最新不可变台账见证定位，
不同时点状态演进不是冲突，同一最新位置的不同见证才是冲突。
完整规则和强制验收矩阵见复制后的 `CONSULTATION_WITNESS_RULES.md`。
只有用户确认、关键问题关闭、商讨记录为 `agreed` 后，Task Steward 才能：

1. 把任务执行状态改为 `approved`；
2. 生成或定稿英文任务书、中文任务书和 manifest；
3. 创建 round instruction；
4. 将 `CURRENT_TASK.md` 指向该任务；
5. 通知 Implementation Agent 开始编码。

用户确认的是目标解释和实施边界，不是放弃后续独立验收。商讨后若出现重大范围
变化，必须重新进入商讨，不能由任一代理静默扩展。

## 4. 本次协作形成的双代理模式

本项目最终采用两个严格分离的角色：

| 角色 | 本项目实例 | 主要职责 | 明确禁止 |
|---|---|---|---|
| Task Steward（任务管理员） | Codex | 读取项目事实源、编写任务书、批准精确写入范围、只读审查代码、独立运行验收、写证据、更新状态和中文说明 | 代替实施代理修业务代码；根据代理自报直接标记 verified |
| Implementation Agent（实施代理） | DeepSeek | 读取当前任务入口，在清单授权路径内编写代码和测试，运行命令，写本轮结构化完成报告 | 修改目标/状态台账、任务书、验证证据、其他轮次、受保护目录或未授权文件 |

用户不需要在两个代理之间复制整份任务或 YAML。Task Steward 维护稳定入口
`tasks/CURRENT_TASK.md`；Implementation Agent 直接读取它，并把完成报告写到任务
清单指定的位置。用户只需通知 Task Steward“报告已写入”。

## 5. 六层记录必须分开

| 层 | 回答的问题 | 推荐位置 | 写入者 |
|---|---|---|---|
| 任务定义 | 应该做什么、允许写哪里、如何验收 | `tasks/active/**` | Task Steward |
| 输入来源 | 本轮实际依据了哪些文件字节 | `round-manifest.json` | Task Steward |
| 交互事实 | 本轮实际发了什么、代理声称做了什么 | `task_interactions/**` | 双方按窄权限分工 |
| 独立证据 | 实际代码、测试和门禁是否符合要求 | `artifacts/verification/**` | Task Steward |
| 正式状态 | 哪项被接受、下一项是什么 | `DEVELOPMENT_STATUS.json` | Task Steward |
| 迁移历史 | 谁在何时基于哪些 artifact 推进了什么状态 | `artifacts/events/governance-events.jsonl` | Task Steward，append-only |

必须遵守以下语义：

- `instruction.md` 只证明“下发过什么”。
- `completion-report.yaml` 只证明“实施代理声称什么”。
- `round-manifest.json` 证明本轮输入身份，但不证明实现正确。
- event hash chain 能发现仓库记录被改写，但不是外部签名、时间戳或 OS 隔离。
- 文件存在只代表至多 `configured`。
- 代码存在且静态审查符合契约，才可称 `implemented`。
- 测试或真实路径实际运行过，才可称 `exercised`。
- 只有独立复跑、证据可解析且验收条件满足，才可称 `verified`。

## 6. 推荐目录结构

模板包根目录把两个角色入口并列展示：

```text
two-agent-development/
├─ TASK_STEWARD_BOOTSTRAP_PROMPT.zh-CN.md
├─ IMPLEMENTATION_AGENT_BOOTSTRAP_PROMPT.en.md
├─ IMPLEMENTATION_AGENT_BOOTSTRAP_PROMPT.zh-CN.md
├─ IMPLEMENTATION_AGENT_START_MESSAGE.txt
├─ ACTIVATION_CHECKLIST.zh-CN.md
├─ README.zh-CN.md
└─ templates/                         # 复制到目标仓库的项目骨架
```

目标项目中的推荐结构为：

```text
project-root/
├─ AGENTS.md
├─ COLLABORATION_POLICY.json
├─ IMPLEMENTATION_AGENT_PROMPT.en.md    # 已配置稳定 Prompt 的字节一致项目副本
├─ PROJECT_BRIEF.md
├─ PROJECT_GOALS.json
├─ DEVELOPMENT_ROADMAP.md
├─ DEVELOPMENT_ROADMAP.en.md
├─ DEVELOPMENT_STATUS.json
├─ TASK_CATALOG.md                     # renderer 生成，不预填
├─ TRACEABILITY_MATRIX.md              # renderer 生成，不预填
├─ ARCHITECTURE_BOUNDARIES.md
├─ ROUND_PROVENANCE.md
├─ EVENT_LOG_PROTOCOL.md
├─ review-views.json                    # 唯一派生页映射
├─ docs/
│  └─ GOVERNANCE_REVIEW.zh-CN.md        # 生成后唯一中文综合入口
├─ tasks/
│  ├─ CURRENT_TASK.md                  # 实施代理唯一稳定入口
│  ├─ TASK_TEMPLATE.en.md
│  ├─ consultations/
│  │  ├─ P0-T01.zh-CN.md               # 治理检查器先商讨
│  │  └─ P1-T01.zh-CN.md               # 后续业务任务商讨示例
│  └─ active/
│     ├─ P0-T01.en.md / .zh-CN.md      # 当前 draft 治理候选
│     ├─ P0-T01.task.json               # 待商讨的精确授权清单
│     └─ P1-T01.*                       # 后续业务任务结构示例
├─ task_interactions/
│  ├─ README.md
│  ├─ _templates/                       # 仅作格式模板，不是历史记录
│  └─ <task-id>/                        # 首次真实下发时才创建
│     ├─ review.zh-CN.md
│     ├─ round-001/
│     │  ├─ instruction.md
│     │  ├─ package/                    # 输入副本及 round-manifest.json
│     │  ├─ completion-report.yaml
│     │  └─ verification.md
│     └─ round-002/                    # 修正时新建，绝不覆盖上一轮
├─ artifacts/
│  ├─ _templates/                       # 空格式，绝不能作为证据引用
│  ├─ events/
│  │  └─ governance-events.jsonl        # 首个真实事件时才创建
│  ├─ handoffs/                         # 收到真实报告后才创建任务文件
│  └─ verification/                     # 独立验收后才创建任务文件
├─ src/
├─ tests/
└─ ...
```

## 7. 执行层文件职责

### `AGENTS.md`

机器启动契约。只写每次工作都必须遵守的短规则：启动读取顺序、事实源优先级、
受保护边界、状态含义、检查命令。不要把完整项目历史塞进去。

### `PROJECT_GOALS.json`

目标与验收条件的权威来源。每个任务必须引用已有 `goal_refs` 和
`acceptance_refs`。目标描述“为什么做”，验收条件描述“什么事实才算达成”。

### `DEVELOPMENT_STATUS.json`

阶段、已完成项、待办项、下一动作和阻塞的权威来源。进度由完成项数量计算，
不要手工维护百分比。`next_actions` 的第一项必须与 `CURRENT_TASK.md` 一致。

### `COLLABORATION_POLICY.json`

声明角色、运行时、默认写入范围、只读范围、禁止范围，以及谁有权验证和更新
状态。任务清单只能缩小全局权限，不能扩大它。

### 英文任务书

实施代理的完整执行契约。包含：目标、为什么现在做、已确认事实、最小阅读集、
精确写入路径、编号要求、错误模型、测试矩阵、禁止范围、命令、验收条件和报告
格式。避免“适当处理”“完善一下”等不可测试措辞。

### 中文任务书

供用户人工审阅。它解释相同范围和风险，但不是机器事实源。若中英文冲突，必须
预先声明以英文任务书、JSON 清单和项目账本为准。

### 任务清单 `*.task.json`

机器可读的最小授权令牌。至少包含任务 ID、状态、角色、任务书、目标引用、验收
引用、精确 `allowed_write_paths`、`round_manifest_path`、必须运行的命令和禁止扩展。
目录通配符应尽量避免；报告文件必须作为精确授权路径列出，但 round manifest
归 Task Steward 所有，不能加入 Implementation Agent 的 `allowed_write_paths`。

### `tasks/CURRENT_TASK.md`

实施代理唯一稳定入口。只指向当前 `next_actions[0]`，提供读取顺序和一句话边界。
只能由 Task Steward 修改。切换任务时，必须与状态台账在同一次变更中更新。

### `IMPLEMENTATION_AGENT_BOOTSTRAP_PROMPT.en.md`

模板包根目录中的 Implementation Agent 稳定 Prompt。首次接入项目时替换占位符并
配置到实施代理运行时；它只定义角色、启动顺序、权限、停止条件、实施流程和报告
语义，不包含某个任务的业务细节。它要求代理先读 `CURRENT_TASK.md`，再读
`AGENTS.md`。中文 companion 供用户审阅，最短启动消息用于日常唤起。

Prompt 分为三层：

1. 稳定角色 Prompt：很少变化，不能授权具体文件；
2. `CURRENT_TASK.md`：声明当前是否允许执行以及正式入口；
3. `round-NNN/instruction.md`：记录本轮首次实施或修正内容。

任意一层不一致都必须停止。低层 instruction 不能扩大 manifest 或全局 policy。

### `tasks/consultations/<task-id>.zh-CN.md`

编码前的人工作业单。它把机器任务条目展开成用户可判断的方案、边界和待决问题，
并记录最终决定。它不是实现证据，也不能自行把任务标记 verified。未达到
`agreed` 时不得发布 Implementation Agent 可执行的 approved task。

### `instruction.md`

保存实际下发内容和路由元数据。它可以比任务书短，只要求代理读取当前入口并
遵循任务书。修正任务必须新建 `round-NNN` 并清楚描述本轮增量。

### `package/round-manifest.json`

Task Steward 在下发前把所有明确提供的任务输入逐字节复制进 package；manifest
记录副本路径、原路径、SHA-256 和字节数。`task_dispatched` 后冻结，历史副本不再
与活动文件逐轮比较。实施代理用工具校验全部哈希，只按最小 `agent_read_set` 读取
正文。详见 `ROUND_PROVENANCE.md`。

### `completion-report.yaml`

实施代理唯一可写的治理文件。包含修改文件、要求映射、命令和退出码、限制、
范围例外，以及是否触碰 Task Steward 文件。Task Steward 把它当不可信声明：
不代改、不美化，YAML 错误也保留原样，并在旁路记录问题。

### `verification.md` 与 `artifacts/verification/*.json`

前者是本轮简短结论和正式证据索引；后者是独立验证事实源，应记录命令、结果、
文件哈希、验证到的行为、限制和最终决策。失败轮同样保留证据，不能只记录成功。

### `review.zh-CN.md`

按轮次解释“代理声称什么”和“管理员实际验证到什么”，保留失败原因、限制和
下一轮要求。它服务人工阅读，不替代原始 YAML/JSON。

### `artifacts/events/governance-events.jsonl`

Task Steward 独占写入的 append-only 状态迁移历史。每行是一个带递增序号、artifact
hashes、前序事件哈希和自身哈希的 JSON 事件。当前状态仍以
`DEVELOPMENT_STATUS.json` 为准；事件日志用于追踪和发现历史改写。详见
`EVENT_LOG_PROTOCOL.md`。

## 8. 标准任务生命周期

### 阶段 A：准备任务

1. Task Steward 按规定顺序读取 `AGENTS.md`、目标、状态和相关实现。
2. 运行项目一致性检查；失败时先报告状态漂移，不能开始新任务。
3. 从依赖已满足的 pending 列表提出下一项候选任务。
4. 解析目标和验收引用，创建中文任务商讨稿。
5. 与用户讨论细节、选项和风险，记录决定；未达成一致不得下发。
6. 商讨状态达到 `agreed` 后，编写英/中文任务书和机器清单，更新 ledger 与
   `CURRENT_TASK.md` 为 approved，并追加 `task_approved` 事件。
7. 创建 `round-001/instruction.md` 和中文交互回顾。
8. 将精确清单中的全部治理输入复制进不可变 package，生成其中的 round manifest；
   此后运行范围、包内输入哈希、事件链和项目一致性检查。
9. 校验 live/frozen task、route、package 的 task_id、round_id、报告精确路径；
   候选事件先在仓库外投影验证，不能先污染真实 append-only 日志再修正。
10. 实际下发后追加绑定该 manifest 哈希的 `task_dispatched` 并冻结该 round。
    共享工作区发布需保存 route/hash、manifest/hash、发布时间和渠道回执；
    这不证明提供商读取或启动。历史轮完整验链，当前下发状态仅对齐当前轮。

### 阶段 B：实施

1. Implementation Agent 读取 `CURRENT_TASK.md`。
2. 校验本轮 manifest 中每个输入的 raw-byte SHA-256；不一致则停止。
3. 只读取任务要求的最小文件集。
4. 只修改清单列出的实现、测试和当前报告文件。
5. 完成功能、错误模型和测试。
6. 运行任务书规定的全部命令。
7. 写 `completion-report.yaml`，记录 round-manifest hash，状态只能为 `submitted`。
8. 不更新项目进度，不创建 provenance、事件或自己的验证证据。

### 阶段 C：独立验收

1. Task Steward 原样解析 YAML，并校验声明路径和 round-manifest hash。
2. 对实现代码只读审查，逐条对照 REQ 和验收条件。
3. 独立运行定向测试、全量测试、lint、构建和项目检查。
4. 针对边界条件补充反例或 canary 探针，而不是只相信代理测试。
5. 记录文件哈希和已知限制。
6. 通过则写最终证据，更新 ledger，并追加 `task_verified` 事件。
7. 失败则写失败证据，更新 ledger，追加 `verification_failed` 事件并新建下一轮。

### 阶段 D：推进

验收通过后在同一次 Task Steward 变更中：

1. 把任务从 `pending_items` 移到 `completed_details`；
2. 更新证据引用和成熟度；
3. 更新阶段完成计数；
4. 把 `next_actions` 指向下一项；
5. 为下一项生成任务包；
6. 切换 `CURRENT_TASK.md`；
7. 由 JSON 再生成受影响的 Markdown 事实视图并只读检查；人工决策文档仍单独维护；
8. 最后再次运行全部治理和项目门禁。

## 9. 修正轮次规则

- round-001 失败后创建 round-002，不能覆盖原报告或原验证。
- 新一轮任务书只增加明确、可复现的反例与修正边界，不趁机扩大任务。
- 每轮 completion report 路径必须同步更新到 task manifest。
- 历史缺失报告只能记录为“缺失”，不得凭回忆补造。
- 旧轮通过的测试不是新轮自动 verified 的证据；新轮需复跑完整门禁。
- 如果实现代理请求扩大权限，先判断是否确属任务必要路径；临时文件清理、环境
  权限和业务实现授权应分开处理，不能把一次权限请求视为永久授权。

## 10. 测试文件与测试矩阵

实施代理编写覆盖完整测试矩阵的测试文件是合法且必要的，前提是：

- 测试路径在任务清单中精确授权；
- 测试验证当前任务，不提前实现后续阶段；
- 不修改既有评测器或固定基线以让结果通过；
- 不用 mock 掩盖必须验证的真实行为；
- Task Steward 会独立增加边界反例并复跑全量套件。

“测试数量多”不是越权；越权取决于修改路径和行为范围，而不是测试个数。

## 11. 中英文文档规则

- 英文任务书和 JSON/YAML 是机器事实源。
- JSON 派生页由生成器更新并只读校验；人工商讨和验收文档仍按事件编写。
- 中文报告必须区分“实施代理声称”和“Task Steward 独立确认”。
- 不翻译路径、ID、错误码和命令；避免产生无法对应的第二套术语。
- 机器状态只更新一次，不从中文 Markdown 反向推导状态。

## 12. 最低自动检查

每个项目至少应有两个只读入口，并接入包与派生页校验：

1. `project_check`：验证 JSON/schema、任务队列、当前入口、引用路径、完成证据、
   package 输入哈希、派生页、治理事件序号/哈希链/最终状态、角色边界和受保护面的一致性。
2. `scope_check`：输入角色、任务清单和实际 changed paths，验证所有路径均被精确
   授权，且未命中全局禁止范围。

检查器只提供仓库级预防/侦测控制，不等于操作系统沙箱。真正隔离还需要受限工具
权限、独立账号、容器或工作树。模板启用时必须明确当前是哪一级控制。

检查器尚不存在时会出现一次启动依赖：不能先运行尚未实现的检查器。此时只能对
专门的 P0 治理启用任务使用一次性 bootstrap 例外，由 Task Steward 手工核对所有
引用、精确授权路径和保护面，用户同意后交给 Implementation Agent 实现检查器。
该例外不能用于业务代码；P0 独立验证通过后必须关闭例外并激活 policy。

## 13. 新项目启用步骤

1. 复制本目录下 `templates/` 的内容到新仓库相应位置；由 renderer 首次生成
   `docs/GOVERNANCE_REVIEW.zh-CN.md`、`TASK_CATALOG.md` 和 `TRACEABILITY_MATRIX.md`。
2. 完成 `PROJECT_BRIEF.md` 的需求、现状、约束和未知项盘点。
3. 定义 goals/acceptance、非目标和保护边界，再定义组件与架构责任。
4. 按依赖建立 roadmap、完整 phase/task 清单和 exit gates。
5. 生成 Task Catalog 与 Traceability Matrix，完成规划审查清单。
6. 替换 `PROJECT_NAME`、角色运行时、阶段 ID、任务 ID 和命令占位符。
7. 将定稿 Implementation Agent Prompt 的字节一致副本保存为
   `IMPLEMENTATION_AGENT_PROMPT.en.md`，并明确实际运行时无法回读 Prompt 时的限制。
8. 明确 Task Steward 是否只读代码；若是，写入 policy 并实际限制工具权限。
9. 由 Task Steward 先定义并与用户商讨治理检查器任务，再由 Implementation Agent
   在精确授权范围内实现或接入 package 工具、view renderer、`project_check`、
   `scope_check` 及正负向测试；Task
   Steward 只读验收，不能亲自修改实现。
10. 用 JSON 事实源生成三份审阅页，完成包、派生页、项目与范围检查的正负向演练
    并保留独立证据；此时才能激活 collaboration policy。
11. 为第一项依赖已满足的业务任务创建中文 consultation，与用户商讨并取得明确确认。
12. 只为 consultation=`agreed` 的当前任务创建不可变 package、round-001 和 CURRENT_TASK。
13. 在任何业务编码前先运行项目检查。
14. 做一次演练：未授权路径应失败、伪造完成报告不能直接推进状态、失败轮必须能
   新建下一轮。
15. 扫描并清除所有将被批准或作为事实源使用的文件中的占位符；占位符只能保留在
    `_templates` 或明确不执行的 draft/example 文件。确认 `_templates` 之外没有
    预填 completion report、handoff 或 verification 文件。

## 14. 不应复制的 AHE 特定内容

迁移到其他项目时不要照搬：AHE 的阶段编号、组件名称、LangGraph 边界、OpenCode
格式、MCP 事件类型、测试数量和 Python 命令。应该复用的是职责分离、精确授权、
append-only 轮次、独立证据和状态推进机制。

## 15. 本次实践得到的关键经验

- 稳定的 `CURRENT_TASK.md` 比人工复制长提示可靠。
- 实施代理写 YAML 可以消除复制粘贴，但该路径必须精确授权。
- YAML 自报、代码存在、测试通过、最终 verified 是四个不同事实。
- 全量测试通过仍可能遗漏协议边界；Task Steward 必须设计独立反例。
- 失败轮有价值，应保留而不是覆盖，它解释了最终设计为何如此。
- 中文审阅视图显著降低人工检查成本，但不能成为第二个状态源。
- 仓库范围检查不是系统级隔离，权限边界必须如实描述。

## 首个商讨与轮次回归门禁

模板提供 package/view 工具，但不内置 project_check/scope_check。新项目必须在 P0
实现 `CONSULTATION_WITNESS_RULES.md`，独立验证完整时间演进与同位冲突矩阵，
不能仅跑单个 not_started→agreed 例子后称为 active。模板规则更新不等于检查器
已实现。修复失败轮须新 round；历史包/原报告/事件保留，不能用修正事件掩盖无效历史。
已明确记录的用户同意在范围不变时继续有效，不因重启、投影失败或治理修复反复索取。

## 独立审核执行规则

默认采用完整核查、集中反馈、一次全量去重。普通产品失败后继续其他安全独立检查；只有来源/授权不可信、实际安全风险或客观依赖阻塞才停止受影响项。规则见 templates/docs/ACCEPTANCE_EXECUTION_RULES.zh-CN.md；计划起点见 templates/tasks/_templates/acceptance-plan.template.json。项目任务书、policy、AGENTS及验收模板均引用此流程。模板配置不等于目标项目已经激活、执行或验证；不得复制项目历史证据来冒充本项目验收。

## 下发与验收编排去重

执行规则见 [Steward 编排规则](templates/docs/STEWARD_ORCHESTRATION_RULES.zh-CN.md)，已接入 Steward 启动提示、AGENTS、验收计划及包/事件协议。关键约束是：一次盘点复用清单、一个外部候选、廉价格式检查先行、相同输入/环境/状态的结果有据复用、失败从受影响步骤恢复；下发不默认跑业务测试，治理收尾不重跑不变的业务结果。一次获准主回归保留，独特语义/源码安装/不同环境断言不能被当成重复删掉；明确批准的 affected-only 覆盖优先。权威门禁、历史保护和实际发布核对仍须完成。模板只配置流程，检查器优化另行精确授权；旧项目及既有轮次不因模板更新自动改变合同或覆盖。

存储与恢复遵循 [Steward 存储验证规则](templates/docs/STEWARD_STORAGE_VALIDATION.zh-CN.md)：实施前完整范围清单持久保存并绑定哈希，跨轮证据不能仅存 Temp；验证持久副本后按引用关系清理临时环境，按内容哈希复用历史对象。丢失后区分可重建工作区与不可反推的过去，局部化阻塞，保留未证实项而非自动豁免。

编排规则第8节补充：优先复用有版本/哈希的审计与收尾程序，只补缺失断言；按实际清单区分实施改动与报告，预检允许/拒绝路径无交集；原始结果一次保存并引用，交互进程及时完成真实中断与原生退出核查。计划和验收模板增加程序复用、计数及耗时字段，区分测试、探针、检查、盘点/发布/清理、Steward整理、闲置和返工，并标记并行重叠与unknown。此更新只配置流程和文档结构，不新增执行器/计时器/缓存实现，不承诺具体提速比例，不减少必要验收覆盖。
