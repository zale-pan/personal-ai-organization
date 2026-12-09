# 路线图（Roadmap）

本文档概述 Personal AI Organization 当前已交付的核心能力以及下一阶段的重点演进方向。

## 已完成

- **本地工作区与隔离候选**：以本地目录作为项目工作区，支持聊天、附件、草稿与任务状态持久化，备份与恢复，以及基于独立候选工作区的改动隔离、审核与合并。
- **多后端协作**：支持按成员角色灵活配置执行后端、模型与推理强度，已接入 Codex、DSH、AGY 以及 OpenAI / DeepSeek API。
- **认证 SSE 实时刷新与增量日志**：通过带会话认证的 Server-Sent Events 推送运行状态、任务进展与增量执行日志，无需手动轮询即可同步界面。
- **代码块复制/折叠与候选 Diff 预览**：支持消息内代码块一键复制与长代码块折叠，并提供候选改动的文件级 Diff 预览以便审核。
- **UI 内安全凭据管理与 `safeStorage` 持久化**：可在设置界面直接配置 API Key 并探测各后端可用性；桌面端使用 Electron `safeStorage` 加密保存凭据，避免明文落盘。
- **GitHub Actions CI**：每次提交与 Pull Request 自动运行类型检查、产品测试、桌面端测试与前端构建。

## 下一阶段计划

- **项目上下文增量交付与会话重建**：优化长对话与多轮协作中的上下文传递，减少重复 Token 消耗，并支持成员会话中断后的可靠重建。
- **Windows 安装包与自动更新**：完善 Electron 桌面端安装器打包、签名与自动更新流程，降低本地安装与升级门槛。
- **跨平台兼容**：补齐 macOS 与 Linux 下的路径处理、后端进程启动与桌面原生能力适配。
- **数据库显式版本迁移**：为本地 SQLite 存储引入显式 schema 版本管理与顺序迁移机制，确保跨版本升级的数据安全。

## 历史研发记录

项目早期双 Agent 协作研发阶段的治理策略、任务目录、组件注册表与追踪矩阵已归档至 [docs/archive/governance/](docs/archive/governance/)，架构边界说明见 [docs/ARCHITECTURE_BOUNDARIES.md](docs/ARCHITECTURE_BOUNDARIES.md)。
