# MVP 进展快照：M1 已发布，进入 M2 准备

核对点：正式事件头195，P1-T04/round-003 verified且产品已发布、演示完成；P0-T07/round-005治理兼容修复已发布激活。依据当前四个JSON、正式源码、产品验收及发布回执；本页不取代事实源，不将整个Goal或旧任务标为完成。

| 功能 | 当前已完成的部分 | 尚未完成／证据边界 |
| --- | --- | --- |
| 本地工作区 | loopback服务、会话令牌、指定路径首次初始化、中文空格目录、同项目重开保持project_id | 非操作系统隔离；完整单写入锁、候选源码工作区管理未形成产品能力 |
| 角色 | 实施/审核/可选讨论角色记录；同Agent配置不同角色ID；配置重开保留 | 提供商全部disconnected；没有真实Agent会话/线程与恢复游标 |
| 消息附件 | SQLite消息、内容对象附件、请求幂等、可见性过滤、公开/私有角色校验、重开恢复 | 没有Agent群聊路由、任务上下文装配、增量游标、摘要和项目长期知识 |
| 任务与图 | 人工草稿任务、round子节点、SVG图与列表、重开恢复 | 仍是draft/synthetic；没有正式合同/批准/派工/报告/验收状态机、依赖边和证据侧栏 |
| 运行 | 正式Node服务能启动、读取持久发布静态产物；本地演示及重开完成 | 没有产品Run/attempt、日志流、取消/超时、运行检查点、未知副作用恢复；不是Agent执行平台 |
| 数据持久化 | `.personal-agent`内metadata、SQLite及附件；已验证部分初始化/附件故障恢复 | 一致性备份导出与恢复、长期知识、所有初始化中断点未完成；两项文件symlink检查仍因EPERM阻塞 |
| 开发治理 | 正式治理工具及Node证据入账兼容已独立验证；本轮原字节发布与新事件读回有证据 | 不等于产品内置治理；读取会话/通用共享缓存迁移仍未通过，不能声称自动去重已实现 |
| 本地交付 | 20份产品原字节已发布，3份前端产物持久保存，有手动启动说明 | 尚非安装包/一键启动器；真实小项目实施→审核→修正→回写闭环未完成 |

## 关键证据

- `artifacts/verification/P1-T04/round-003/readjudication-001/verification.json`：沿用原产品执行证据重新裁决；旧失败保留。
- `artifacts/releases/P1-T04-round-003-release-001/publication-receipt.json`：20份原字节发布。
- `artifacts/releases/P1-T04-round-003-release-001/demo-001/demo-result.json`：真实页面、同项目恢复、数据保留；首次服务达到120秒上限被停止，第二次Ctrl+C正常退出，两端口关闭，不隐藏首次结果。
- `artifacts/activation/P0-T07-round-005-release-001/activation-record.json`：治理激活；不是产品Agent接入证明。

当前启动方法见 `tasks/releases/P1-T04.round-003.release-001/RUN_LOCAL.zh-CN.md`。演示数据保留在 `D:/PythonProject/personal agent/.agent-local/demo/P1-T04-release-001/示例项目/.personal-agent`，当前服务已停止。

## 下一项建议与顺序

建议P1-T05：可恢复Run与本地受控执行，具体合同见 `tasks/consultations/P1-T05.contract-draft.zh-CN.md`。它为M2补齐运行基础：用户能明确启动一次本地诊断、看日志、取消、知道重开后结果。诊断是真实子进程，仍不等同真实Agent，也不授予源码修改权限。

随后才做一家真实Agent的最小接入：按已有P0-T02材料收敛该家的入口/权限/取消和证据，不要求三家同时完成，也不把其原失败直接解除。具体供应商及推理预算另行准备确认；本次不调用CLI握手或模型。再做任务方案确认→受控实施→独立审核→失败round修正→可控回写。最后扩展其余Agent/API、上下文、备份导出及集成交付。保留M1→M2→M3原方向。

## 与原任务和事实源的关系

P1-T04完成了原P1-T01/T02、P3-T01、P4-T01的一部分；原任务仍draft，不能因切片完成而整体verified。P1-T05拟从P1-T03抽出受限Run能力，并依赖已发布P1-T04和已激活P0-T07；不继承“全部Agent先完成”的过粗技术依赖，也不解除P0-T02验证阻塞。P0-T04/05/06的失败历史与暂停修理决定保持。

四个事实源中的Goal/组件总体仍planned；这是总体目标未完成，不否认P1-T04切片证据。批准新切片时再以明确字段记录“部分实现/证据范围”，不覆盖原Goals/旧任务或追溯补通过。旧DEVELOPMENT_ROADMAP中的“0 verified/下一步P0-T01”是历史文字，本次判断以当前JSON、事件195和本快照为准。

本次仅准备：复用已有结果和20份源码的内容绑定，不运行旧测试、构建、服务或全历史检查，不更改当前route、政策、正式任务状态，不创建新dispatch。
