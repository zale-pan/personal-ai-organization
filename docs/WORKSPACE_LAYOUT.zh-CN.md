# 工作区位置调整（2026-11-03）

用户明确只要求收拢 D:\PythonProject 下额外的同级目录；项目原有 tasks/docs/artifacts 等布局保持不变。

用户始终打开 `D:/PythonProject/personal agent`。实施会话先读取根入口，再将命令工作目录切换到 manifest.execution_root。当前候选为 `.agent-local/workspaces/P0-T01/round-002`，审核副本为 `.agent-local/audit`。候选与原源码仍分离，不新增同级项目目录。

`.agent-local` 不参与候选复制或源码递归扫描，禁止复制项目到自身造成递归。它的 audit/objects、正式回执、迁移证据按明确路径及哈希校验，不能当作缓存删除。只有指定 scratch 可作为可重建夹具存储。审核方保留根目录单写入权；实施写权限仍仅限候选内 manifest 的精确路径。

round-001 已发布但未观察到启动，候选与归档逐文件一致，无报告。此次按用户要求调整位置：通过 round replacement 事件撤销旧轮入口，保留旧包和字节，发布 round-002；没有实施失败，不计一次修正尝试。新旧轮不得同时执行。实施代码/测试清单与 Goal/AC 不变，仅本轮报告及工作路径变更。

历史绝对路径通过 `artifacts/storage/migrations/layout-001.json` 映射到新位置，先校验迁移索引，再按旧哈希校验原字节；不改写旧包、回执或事件。此实际用户要求优先于模板仅描述的“未下发替换”例子，checker 应接受有明确 replacement、用户决定和迁移证据的已发布但无实施改动的替换，不能将旧 dispatch 授权给新轮。

两份持久材料现在都位于项目内部，能防 Temp 清理误删，但不能防整个项目目录被删除。不会把这种布局称为独立备份。


P0-T06批准补充：本轮唯一外部候选D:/AgentGovernance/personal-agent-upgrade/candidate；audit为持久证据，objects为校验第二副本，scratch为可重建夹具。旧.agent-local及历史证据保持原位，无清理授权。

## 后续候选与证据布局（2026-11-11）

以上绝对位置与迁移记录是既有历史。后续产品候选只物化本任务所需源码、冻结输入、最小兼容元数据及获准产物；历史审核对象由持久对象库和只读索引解析，不递归复制入候选。新旧根路径/映射兼容先验后迁；不修改旧回执、不重定位现有候选或用户数据。具体约束见STEWARD_STORAGE_VALIDATION.zh-CN.md第6节。
