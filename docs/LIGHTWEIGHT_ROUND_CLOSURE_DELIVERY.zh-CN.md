# 轻量关轮与下一轮恢复：统一交付方案

日期：2026-11-28。状态：规划已更新、方案待冻结；非实施授权。归属现有 P4-T02 的集成交付，复用 P1-T02、P3-T02、P4-T01，不新增治理子任务或平行台账。

## 基线、来源与边界

目标项目 D:/PythonProject/personal agent；实现分析基于 D:/AgentGovernance/personal-agent-upgrade/candidate。正式根与候选不同，不以根目录旧源码覆盖候选。当前 P4-T02/round-002 已通过修复切片验收，事件719/720记录提交和验收，写权限及真实额度关闭。摘要 task_interactions/P4-T02/round-002/review.zh-CN.md 是本次已读证据；未重跑任何测试。

来源只读：D:/PythonProject/双代理模板/README.zh-CN.md、templates/docs/STRUCTURED_ROUND.zh-CN.md、templates/docs/STEWARD_ORCHESTRATION_RULES.zh-CN.md、templates/docs/lifecycle/存储与清理.md、旧项目切换与问题对照.md。本方案采用本次读取版本的行为要求；冻结前仅核对实际引用内容变化，不运行模板初始化或整库迁移。

API继续暂缓，不消耗真实推理，不改变旧合同、候选、旧发布和用户数据。本方案不恢复P0治理升级。模板Python命令和.dual-agent布局不是产品接口：保留TypeScript、SQLite和.personal-agent。

## 差异与证据映射

“已实现”表示定位到代码；“已验证”只指具名证据的原范围。本次静态核对不扩大验收结论。

|要求|实际入口及现有能力|分类与本次交付责任|
|---|---|---|
|一次批准、冻结、提交、独立裁决|packages/collaboration/development-loop.ts：freezeRound、提交、审核、applyRound；round-002摘要记录真实A/B链路及冲突后新确认回写通过|已实现且该切片已验证；复用。不同输入/源码变化仅重验受影响部分|
|提交关写权限、verified与applied分开|同模块提交即write_permission=0，显式回写独立处理|已实现且已有通过证据；关轮不得把verified自动写成applied|
|唯一摘要及幂等版本|packages/memory/round-summary.ts，tests/product/round-summary.test.ts；P1-T02-S02既有资产|已实现；完整开发关轮接入待验证，不重建摘要存储|
|摘要符合当前真实结果|development-loop.ts的writeRoundClosureSummary：已有摘要直接返回；limitations固定single Codex backend，写失败返回null|需要修改：当前参与者和真实限制生成摘要；裁决、回写、清理阶段版本更新有界幂等；失败可见可恢复，不假称关轮完成|
|释放真实消费者|development-loop.ts的releaseDevelopmentRoundConsumer按候选/临时资源释放；异常被吞掉|需要修改：保留失败原因与恢复入口；仅释放本轮消费者，未采纳候选和故障复现保留条件明确|
|空间清理及中断恢复|packages/memory/resource-store.ts、space-manager.ts；已有D02核心/HTTP/UI正式测试；清理会更新摘要并维护pending|已实现；与开发关轮的完整串联待验证。不得仅凭D02切片通过宣称LIFE全部通过|
|历史不用重放永久日志|packages/graph/projection.ts已有summary、retired、missing、tampered、identity_mismatch等投影|已实现部分；合法退休后查看、缺失与篡改区分、清理后新轮待验证|
|工作单默认轻量、工具可选|产品已有持久合同/状态，不要求用户手写模板|保留。产品用同一任务卡表达批准与状态，不新增第二份审批文书或永久报告平台|
|复用与成本|已有轻量操作规则和本轮复用记录|产品端跨阶段复用与实际成本待验证；不把跳过检查记作通过，不承诺提速比例|

既有真实A/B链路复用范围：agy/DSH讨论、Codex审核、DSH实施、失败修正、冲突及显式回写。两次Codex实际档位unknown、RELEASE-L01、REG-F07继续保留；不为本交付重做供应商接入或真实推理。

## 一次完整交付的用户流程

1. 用户在群聊确认同一版本的方案与范围，系统冻结并派工；讨论方仍可缺席。
2. 实施提交后停止写入；审核独立裁决。失败/unknown保留，不自动授权修正。
3. 通过后等待用户显式采纳；冲突停留并显示原因。未采纳候选不能按“审核通过”提前删除。
4. 关轮先确认权限关闭，再写唯一摘要、释放确实结束的消费者。任何步骤失败只标记收尾待恢复，不改变原裁决。
5. 群设置同时显示业务裁决与材料状态。用户看见精确清理范围、共享引用、阻塞原因后另行确认；TTL只触发复查。
6. 清理仅处理获准对象，逐项读回；部分失败可恢复。摘要保留真实修改、验证、首败、限制与清理结论。
7. 重新打开同一项目并恢复状态时，只恢复必要当前状态和摘要；下一轮用新授权和当前源码开始，不依赖已合法退休的报告或旧事件全集。

执行责任：产品自动做已授权的状态持久化、幂等和范围检查；用户决定范围、采纳、修正及精确删除；独立审核角色负责真实验收裁决。自动化不冒充用户批准。

## 文件生命周期合同

|类别|创建/消费者|保留与解除条件|
|---|---|---|
|源码、正式测试/夹具、正式工具、依赖锁|实施/构建、测试、发布|持续保留；不属于轮次清理|
|用户聊天、附件、工作区数据库、旧发布|产品/用户及恢复|持续保留；本交付排除删除|
|活动合同、冻结输入、报告、原始stdout/stderr、索引|编排/实施、独立验收、复核|使用时持久保存；裁决和摘要完成且最后消费者释放后才可列入另行批准清单|
|失败复现及unknown取证|验收/具名排查者|记录精确路径、原因、解除事件；问题修复或接受限制后复查，不永久锁住所有失败材料|
|候选、临时库、截图、构建中间件|执行器/回写、测试或发布|保护唯一未发布改动、未采纳候选、活动共享引用；消费者结束再批准清理|
|唯一轮次MD与小型当前状态|关轮/历史界面、下一轮恢复|持续保留真实裁决与限制，不另存整套永久过程档案；清理更新同一摘要的版本|
|清理pending及剩余清单|空间管理/恢复|批次读回前保留；仅重试剩余且身份一致对象；完成后摘要承接，不保留永久删除流水平台|

当前生产暂留对象：D:/AgentGovernance/personal-agent-upgrade/audit/P4-T02/round-002/acceptance-001，消费者为候选发布核对及Codex档位unknown定位；释放条件为对应消费结束/限制决定、引用解除、精确删除获准。本次不登记或删除其他历史对象，也不全盘盘点。新测试对象须在创建前填写精确绝对路径、消费者、原因和释放条件。

## 拟定实现范围（非写授权）

优先修改以下现有文件；冻结前以实际接口和最小差异定稿，不能以本表扩大实施权限：

- packages/collaboration/development-loop.ts：关轮协调、摘要真实内容、引用释放失败与重入。
- packages/memory/round-summary.ts：仅在现有版本接口不足时适配，不重做存储。
- packages/memory/resource-store.ts、packages/memory/space-manager.ts：仅补关轮引用交接和合法退休缺口。
- packages/graph/projection.ts：裁决/清理两轴及退休后摘要读取。
- apps/local-server/http.ts：复用现有接口；必要时增加收尾恢复的有界操作。
- apps/web/src/components/DevelopmentRound.tsx、apps/web/src/components/GroupSettings.tsx：同一任务卡及群设置展示阻塞/恢复。
- tests/product/development-loop.test.ts、round-summary.test.ts、space-management.test.ts、space-management-http.test.ts、space-management-flow.spec.ts：在现有正式测试内覆盖接缝；后三个文件路径均位于tests/product/。

数据库schema、公共契约、图测试若确需变更，准备冻结合同前集中补入精确路径及兼容方案；不在实施中默默扩大。无删除路径，无新通用执行器，不复制模板工具。

## 统一验收方案（待编写/运行，不是通过记录）

全部用一个隔离工作区及合法测试数据，禁止真实用户库和旧发布作为删除夹具。复用现有数据库/角色/候选工厂；供应商响应使用明确标记的合成夹具，历史真实接入结论单独引用。

|编号|输入与动作|必须观察的结果|
|---|---|---|
|LC01 / LIFE01|合法提交、审核通过、显式采纳、关轮；清理获准报告后重开|源码/测试/用户哨兵不变；写权限为0；唯一MD可读；业务裁决与清理状态各自准确|
|LC02 / LIFE02|同一对象两个跨轮消费者；先释放一个，再最后一个|前次不可删；最后释放且批准后可删；不释放他轮消费者|
|LC03 / LIFE03|未采纳候选、活动输入、仍排查的失败复现|逐项阻塞并显示精确原因/消费者；普通历史文字不构成永久pin|
|LC04 / LIFE04|合法退休报告、未登记丢失输入、篡改摘要、伪造批准分别注入|合法退休仍读历史；其余分别拒绝或unknown，不能全局ignore-missing|
|LC05 / LIFE05|摘要写后未提交、权限关闭后未写摘要、释放失败、清理部分完成时中断|相同操作恢复不重写业务、不重复释放/删除；同名重建对象不误删；失败可见|
|LC06 / LIFE06|正常与失败轮关轮；隔离样本退休旧过程材料后创建下一轮|失败仍失败；新轮需新授权；无旧日志重放、无永久替代事件档案；下一轮可独立完成|
|LC07|共享子路径、父目录删除、路径别名、占用和重解析点|复用D02已证明控制；新接缝不绕过保护，部分结果可恢复|
|LC08|任务图/群设置查看已关轮、unknown、pending/blocked/partial状态|业务与清理状态分开；仅按需读摘要，正文缺失不显示假通过|
|LC09|固定规模运行完整链路并记录动作|每阶段耗时、命令数、扫描/散列/复制及新增字节有记录；未测unknown；相同有效证据不重复执行|

冻结前需把上表落为独立断言源码与合法夹具，明确命令和预期结果；当前仅方案，不声称已有新增可执行断言。拟运行入口：候选根使用已验证Node执行 node --test tests/product/development-loop.test.ts tests/product/round-summary.test.ts tests/product/space-management.test.ts tests/product/space-management-http.test.ts；浏览器沿现有Playwright配置执行space-management-flow.spec.ts；精确解释器、依赖入口、去重集合和独立驱动在冻结前核定。不默认npm test全量，也不将这些拟定命令列为已执行。

## 实施顺序、恢复和发布边界

一个统一合同、一次完整交付：先完成接缝断言与合法夹具预检，再集中批准最小路径；实施同时修正核心/HTTP/UI；独立运行新增闭环和实际受影响回归。普通失败集中反馈，Steward探针错误只修探针及受影响步骤，不自动追加小任务。既有源码变化才使相应证据失效。

本次不执行以上预检/测试、不冻结、不下发。后续测试中的删除也仅限明确授权的新隔离样本；生产清理另批。发布计划必须明确本交付是否纳入；未完成时只能发布带限制的既有能力，不能标完整生命周期通过。API暂缓不因旧路线图文字恢复，旧发布保留。

规划文件随项目维护；本方案为唯一实质方案，后续合同引用并收敛，不复制多份长文。冻结/实施材料在消费者释放后按生命周期退役，最终简短MD承接结论。本次未测性能及空间收益。

## 2026-11-28 正式准备入口

正式合同：tasks/consultations/P4-T02-lightweight-closure.contract.zh-CN.md；精确范围：tasks/acceptance-plans/P4-T02.lightweight-closure/scope.json。17条现有文件修改及1条报告新增待批准，未下发。独立断言和合法夹具预检已准备，产品完整关轮现场验收尚未运行。上文“待编写/本次不执行预检”描述初版方案时点，现由本节及正式合同的实际准备结果承接，不改变历史验收结论。
