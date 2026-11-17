# Personal AI Organization

**个人 AI 组织：由个人掌控，以可替换 AI Agent 分工协作，首版聚焦本地软件开发共创。**

项目围绕本地工作区组织讨论、实施与独立审核，并保存项目知识、任务进度和必要上下文。Agent 可以替换，项目职责与工作记录由工作区持续保存。

## 本仓库的范围

2026-11-17 首次上传：保存当前项目主目录的源码、测试、依赖锁、设计说明和现行元数据。主目录最近发布版本为 `P2-codex-release-001`；外部候选中的 P3 改动没有包含在本次上传中。P3-T01/round-002 的独立验收仍未通过，不能将此源码快照视为完整协作闭环已交付。

此仓库是源码快照，不是本地开发治理档案或工作区数据的完整备份。`artifacts/`、轮次包与报告、历史事件、候选工作区、聊天数据库、附件、凭据、依赖目录和构建产物不上传。文档中的本地绝对路径与证据引用保留原义，部分目标只存在于原开发环境。

`AGENTS.md`、当前任务路由和事实源用于说明现有开发约束；克隆仓库不继承实施权限，也不具备缺失的冻结包和真实下发材料。后续实施仍须在原项目中核对实际授权。本次上传不改变现有任务、实现范围或功能状态。

## 目录

- `apps/`：本地 HTTP 服务与 React Web 界面。
- `packages/`：工作区、执行后端、协作、记忆存储和流程投影。
- `tests/`：产品与治理测试、必要夹具。
- `governance/`：现有治理检查与视图生成源码。
- `two-agent-development/`：项目沿用的只读来源模板及说明。
- `docs/`：当前顶层设计与流程文档，不包含研究附件和运行证据。

## 本地开发

原环境使用 Node.js 24.21.0；依赖版本以 `package-lock.json` 为准。以下为 PowerShell 示例，在仓库根目录执行：

```powershell
npm ci
npm run typecheck
npm test
npm run build

$env:PA_WEB_DIST = Join-Path $PWD 'dist'
$env:PA_SESSION_TOKEN = [Guid]::NewGuid().ToString('N')
Write-Host "本地会话令牌：$env:PA_SESSION_TOKEN"
node apps/local-server/main.ts
```

打开服务输出的本地地址，并使用本次会话令牌连接。工作区和 Codex 后端还需按实际环境配置；真实模型调用与本地诊断属于不同能力。已有数据可能涉及迁移，使用独立工作区进行试用。

本次仅验证上传范围和远端内容一致性，没有重跑业务测试或验证全新机器安装。`npm test` 只运行 package.json 中列出的测试；部分其他测试依赖原 Windows 环境与专用夹具，不能将该命令等同于完整项目验收。

## 项目入口

- [项目定位与需求](PROJECT_BRIEF.md)
- [目标与验收定义](PROJECT_GOALS.json)
- [架构边界](ARCHITECTURE_BOUNDARIES.md)
- [阶段路线](DEVELOPMENT_ROADMAP.md)
- [开发流程与持久化](docs/MVP_WORKFLOW_AND_PERSISTENCE.zh-CN.md)

项目显示名称为 **Personal AI Organization**。现有 `personal-agent-workspace` 包名、`.personal-agent` 数据目录和代码内技术标识保持兼容，本次未做运行标识迁移。
