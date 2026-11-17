# 治理候选发布与激活检查

2026-11-03。本次用户明确要求候选发布、激活检查及准备 P0-T02。

15 份 round-006 已验收源码/测试已按原字节发布到项目 governance/ 和 tests/governance/。发布前目标文件均不存在，候选与独立归档、接受的提交清单三方哈希一致；没有覆盖用户文件。发布计划、前态及回执保存于 artifacts/activation/P0-T01-release-001/，原字节在正式对象库和审核对象库双份校验。

## 激活未通过：ACT-F1

governance/project_check.py:338 的 _check_roles 无条件要求 policy_status == configured。隔离策略副本的实测：configured 通过，active 被 ROLE_DENIED/policy_status 拒绝。这使正式 execution 无法接受 active 状态；同时当前检查并未用 active 状态建立正式执行门禁。证据为 activation-policy-probes.json，真实策略未被改成 active。

已发布的 event_check、view check 通过。round-006 的 124 通过、2 跳过和 33 项独立正反例仍有效，但没有覆盖 configured→active 的正向生命周期。这是本次激活阶段新发现的缺口，不能用上一轮通过结果覆盖它。两个符号链接权限跳过项继续标明未覆盖。

建议新设一轮极小修正：仅 project_check.py 及相应 project/lifecycle/fixture 测试，明确模式与策略状态的合法组合，并验证激活证据、未验收不得激活、configured 不得派业务、active 正常生命周期和历史冻结合同不被回溯改写。该建议尚未批准，不开 round-007，不由审核方代改实现。

策略保持 configured；P0-T02 只准备草案，不生成已批准冻结包、不下发、不启动真实 Agent 推理。历史包、报告、事件和 round-006 验收原字节均保留。

## 元数据预检补充：ACT-F2

准备将 P0-T02 标为 awaiting_decision 的外部投影被 event_check.py:1913 的 ledger_consultation 拒绝：它要求存在 agreement event，无法表达尚未同意的当前商讨阶段。失败输出和未接受的 event-026 提案已保留，正式链没有写入该提案。

本次实际只做了材料准备，因此改为如实保留 not_started；不得伪造 agreed。建议修正范围同时纳入 event_check.py、相关事件测试，验证 not_started→awaiting_discussion/awaiting_decision→agreed 的真实分步状态及门禁。此举不构成代码修复授权，两个缺口应在同一窄范围方案中集中处理。
