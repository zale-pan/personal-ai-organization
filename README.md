# Personal AI Organization

**你的个人 AI 协作工作区。**

把想法交给 Agent，在同一个项目中讨论需求、整理方案、推进任务和审核结果。Personal AI Organization 以本地文件夹为工作区，让聊天、成员和项目进展保持在一起。

![Personal AI Organization 聊天工作区](docs/images/workspace.png)

## 从一句想法开始

在聊天中描述你要做的事，通过 **@ 成员** 邀请不同角色参与。讨论形成方向后，点击消息下方的 **整理为方案**，明确目标、文件范围和验收条件，再进入审核与执行。

任务入口集中展示项目进展；聊天记录、附件和项目数据保存在本地，重新打开项目后可以继续。

## 一个项目，一支 AI 团队

- **成员协作**：按讨论、开发和审核分配角色，配置各自的后端、模型与推理强度，支持在 UI 内配置 API Key 并实时探测后端可用性。
- **聊天到方案**：从消息创建方案，自动关联任务与轮次，保留原消息的可见范围，并支持代码块复制与折叠。
- **实时进展与审核**：通过认证 SSE 实时刷新运行状态与增量日志，提供候选改动的 Diff 预览以便审核与合入。
- **本地工作区**：打开或切换项目，保存聊天、附件与输入草稿。
- **数据管理**：在设置中管理备份、恢复、凭据与存储空间。

界面采用银灰与雾白配色。常用操作留在主界面，角色视角、诊断与技术详情放在高级设置中。

## 方案与设置

将讨论整理成可以检查、审核的方案。

![从聊天整理方案](docs/images/plan.png)

备份与恢复集中到应用设置，更多参数按需展开。

![应用设置与数据管理](docs/images/settings.png)

*截图来自当前产品界面，使用演示项目展示。*

## 本地运行

准备 Node.js 24.21.0，安装依赖并构建界面。以下命令适用于 PowerShell：

```powershell
git clone https://github.com/zale-pan/personal-ai-organization.git
cd personal-ai-organization
npm ci
npm run build

$env:PA_WEB_DIST = Join-Path $PWD 'dist'
$env:PA_SESSION_TOKEN = [Guid]::NewGuid().ToString('N')
Write-Host "本地会话令牌：$env:PA_SESSION_TOKEN"
node apps/local-server/main.ts
```

打开终端输出的本地地址，输入会话令牌，选择项目目录。在成员设置中配置 Agent 后端和模型，即可开始协作。Electron 桌面入口位于 [apps/desktop](apps/desktop)，支持原生目录选择和草稿保存。

## 开发

```powershell
npm run typecheck
npm test
npm run test:product
npm run test:desktop
npm run build
```

`npm test` 与 `npm run test:product` 默认在系统临时目录下的 `pao-tests` 目录中运行，无需手动预先创建 `PA_TEST_ROOT`；如需自定义临时测试目录，仍可通过设置 `PA_TEST_ROOT` 环境变量指定（不得指向仓库目录或其子目录）。也可使用 `npm run test:all` 一次性执行类型检查、全部产品与桌面测试及构建。

| 目录 | 内容 |
| --- | --- |
| `apps/web/` | React 界面 |
| `apps/desktop/` | Electron 桌面应用 |
| `apps/local-server/` | 本地服务与生命周期管理 |
| `packages/` | 工作区、Agent 执行、协作、存储与任务图 |
| `tests/` | 产品、桌面与浏览器测试 |
| `docs/` | 设计文档与开发资料 |

更多文档：
- 项目路线图见 [ROADMAP.md](ROADMAP.md)，贡献与本地验证指南见 [CONTRIBUTING.md](CONTRIBUTING.md)。
- 架构边界说明见 [docs/ARCHITECTURE_BOUNDARIES.md](docs/ARCHITECTURE_BOUNDARIES.md)，历史开发治理记录归档于 [docs/archive/governance/](docs/archive/governance/)。
- 协作说明见 [AGENTS.md](AGENTS.md)，源码整理与检查记录见 [OPEN_SOURCE_STATUS.md](OPEN_SOURCE_STATUS.md)。

## 许可证

[MIT](LICENSE) · Copyright (c) 2026 zale-pan
