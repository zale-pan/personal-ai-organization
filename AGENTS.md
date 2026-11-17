# Personal AI Organization 协作与当前入口

2026-11-17：项目更名为 Personal AI Organization，定位为个人掌控的 AI 协作组织，首版仍为软件共创。本次仅更新名称与定位，现有 Goal/AC、任务编号、依赖、状态、实现范围和权限不变；不代表新增能力已实现或验证。项目目录、`.personal-agent` 数据目录、包名和运行标识保留，已冻结合同、历史记录及候选不改写。本次用户授权及精确差异见 `artifacts/events/baselines/project-positioning-20261117-001/change-record.json`。下一次获准准备按该记录定点同步必要元数据与事件增量，不将本次已授权差异判为实施越权，不自动下发新轮。

目标项目：D:/PythonProject/personal agent。先读 tasks/CURRENT_TASK.md、PROJECT_BRIEF.md、PROJECT_GOALS.json、DEVELOPMENT_STATUS.json、COLLABORATION_POLICY.json、COMPONENT_REGISTRY.json、当前consultation及真实事件尾部，不以本页历史摘要替代事实。

## 角色与授权

Codex审核会话是Task Steward；当前实施方为用户独立启动的Antigravity（自P1-T06/round-016起），讨论方可缺席。新会话按用户指定角色与当前manifest核对，不因工具名称推断角色。角色未明确时不得推断为实施方；不自动派生子代理。Steward可维护规划、精确授权、治理记录及独立证据，不修改治理实现、业务实现或实施测试。

实施默认零写权限。先核对CURRENT_TASK、明确task/round、当前真实dispatch及冻结manifest，draft或未下发时停止。manifest只能缩小全局策略；仅execution_root内精确文件与本轮报告可写，目录不是授权。读取包内最小agent_read_set，旧包、旧报告及历史证据不覆盖。

## 当前执行约束（2026-11-12 用户批准）

优先采用 docs/STEWARD_ORCHESTRATION_RULES.zh-CN.md 第0节的手工轻量编排。取消全量检查器的默认必跑地位；新任务只验证当前授权、实际输入/改动、必要独立测试及发布读回。默认不遍历、散列或重验关闭轮次原件，不因启动/换阶段/收尾再跑全历史。仅旧合同强制、本轮明确复用或具体异常涉及的历史对象可定点核对；全量退路不得自动触发。未运行如实记录，不冒充通过。

本次只改入口与规则，不改检查器/实施测试，不下发、不删除、不恢复P0-T06，不推进8条实现路径草案。自动化治理保留在产品规划，planned不代表已实现。当前操作规则已切换，旧存储/检查器兼容义务未自动退出。下文历史兼容表述不得解释为每轮强制全历史扫描；已冻结合同若需调整须明确补充。

## 适用流程

Steward启动入口：TASK_STEWARD_PROMPT.zh-CN.md。执行项目docs/STEWARD_ORCHESTRATION_RULES.zh-CN.md、docs/ACCEPTANCE_EXECUTION_RULES.zh-CN.md及docs/STEWARD_STORAGE_VALIDATION.zh-CN.md；原two-agent-development仅为只读来源及协议，不再用其新项目bootstrap提示启动本既有项目。

准备止于可审阅输入；下发止于定稿候选检查、发布与读回，不演练完整验收；验收按冻结计划执行、集中裁决、治理收尾。发布后核对实际字节、路径、新事件和绑定，不默认再次完整验链。复用必须证明本轮实际消费的相关输入、历史证据对象及路径语义；普通历史提及不触发原件校验；证据不足先记录具体缺口、调查过的工具、精确重跑范围和成本。复合检查已覆盖的叶检查不重复，治理收尾不重跑未变业务测试。

验收计划入口：tasks/acceptance-plans/README.md。已下发轮次的Steward编排变更使用绑定原包、原冻结计划、用户授权与新规则的版本化补充，并以不可变基线及append-only元数据事件发布；不改实施合同、覆盖或写权限。原命令未获等价覆盖证明时仍须按冻结合同执行。

## 事实与历史边界

当前轮次以CURRENT_TASK与真实事件为准；P0-T06保持13条精确路径与当前批准额度，round-001/002失败历史保留。P0-T05/round-004失败历史保留，P0-T02继续阻塞。P0-T03/round-002的正式发布和激活已经通过，policy_status=active；不据此宣称P0-T06已验证。P0-T01 configured、ACT-F1/ACT-F2及早期bootstrap例外是历史，不作为当前授权。查原包/事件获取原始记录，不删改历史。

目标、状态、政策、组件以四个JSON为准。中文综合页和任务目录按review-views.json生成；实现报告只是声明，独立证据另存。configured、implemented、exercised、verified分别报告，不把文档更新称为功能实现或加速。

## 原始字节、协议与存储

按two-agent-development/templates/ROUND_PROVENANCE.md、EVENT_LOG_PROTOCOL.md、CONSULTATION_WITNESS_RULES.md核验原始字节、身份、精确路径、manifest绑定及历史因果。所有明确提供的实施参考纳入冻结输入。不得伪造同意、下发或验收；已有事件只追加，不重写。

遵循docs/STORAGE_POLICY.zh-CN.md及docs/WORKSPACE_LAYOUT.zh-CN.md。用户打开原项目，实施核验后进入manifest.execution_root。P0-T06复用D:/AgentGovernance/personal-agent-upgrade/candidate；audit、objects为持久审核存储，scratch只存可重建产物。旧.agent-local及迁移记录保留，不递归复制、不清理历史。审核目录禁止实施修改。完整基线与必要原字节须持久保存并校验副本，不能以当前盘点冒充遗失历史。

## 工具边界

已发布governance的只读检查器按实际覆盖使用；共享会话/编排迁移未通过独立验收前不得自证下发。没有hook或操作系统隔离保证。原始stdout/stderr及命令、时间、退出码、哈希先保存再断言；普通失败继续安全独立项，保留首败，只重验受影响步骤。

现有派生页入口（仅事实发生相应变化时使用）：
`python two-agent-development/templates/governance/v2_review.py --root . --write --json`
`python two-agent-development/templates/governance/v2_review.py --root . --check --json`

验收失败后保留证据；未经新增授权不自动下发下一轮。已获授权的原字节发布也不授予Steward修改实现逻辑的权限。

## 2026-11-09 当前流程与产品要求

后续准备采用 docs/STEWARD_ORCHESTRATION_RULES.zh-CN.md 第10节：一次上下文记录、按变化验证、按需一次主回归、增量收尾与真实成本记录。产品内置恢复与持久化统一见 docs/MVP_WORKFLOW_AND_PERSISTENCE.zh-CN.md；首次幂等初始化，重开恢复，正式数据不放 Temp。P0-T06/round-003 已失败，暂停追加治理修复；不追溯修改原包/计划，不解除 P0-T02 阻塞，不授予新实现权限。新规则是当前 Steward 约束，产品自动化能力仍待实现。

## 2026-11-11 存储方向与新轮入口

后续准备采用docs/STEWARD_STORAGE_VALIDATION.zh-CN.md第6节及STEWARD_ORCHESTRATION_RULES第11节：跨轮共享对象、候选不携带完整审核历史、迁移验证后按精确范围回收，并记录对象级新增/复制/扫描成本。当前实现能力尚未验证；不得默认继续每轮全历史对象采集和三处复制，也不得降低完整性门禁。产品方向及S01–S08见docs/MVP_WORKFLOW_AND_PERSISTENCE.zh-CN.md，现有P1-T02承接，未授予实现或删除权限。

本次为正式项目元数据更新，绑定artifacts/events/baselines/storage-directions-20261111-001/change-record.json；现有候选和已冻结包保持。下一轮先依据该记录定点同步必要治理元数据及事件增量，不复制历史对象，不能把这次已授权的元数据差异当成实施越权。P1-T06/round-006失败及P0既有阻塞保持，不自动下发。

## 2026-11-12 模板同步与运行材料生命周期

本次用户明确授权更新两边模板及本项目现行规则。后续准备采用docs/STEWARD_STORAGE_VALIDATION.zh-CN.md第1～6节和docs/STEWARD_ORCHESTRATION_RULES.zh-CN.md第12节；本项目跨轮对象复用要求保留在存储规则第7节。结束轮次以唯一简短MD承接历史结论，释放引用后精确清理运行材料；旧“不清理历史/永久保留”措辞仅保护仍有活跃用途及尚未通过退休适配的对象，不覆盖新生命周期规则。三项接入合同及LIFE-01～06尚待宿主编排实现、独立验收；本次仅文档同步，不授予实现或删除权限，不改变当前任务、候选、冻结包、报告或事件。来源模板只读限制对本次用户明确指定的文档同步例外，其他来源仍只读。
