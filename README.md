# Personal AI Organization

个人 AI 组织：以本地工作区为基础，让不同 AI Agent 分担讨论、实施和审核，并保存聊天、任务、项目知识与上下文。

**项目已于 2026-11-30 停止主动推进，现按 MIT 许可证公开源码，供学习、研究和自行继续开发。当前是实验性源码快照，不是经过完整验收的稳定发行版。**

## 公开范围与状态

包含截至整理时的主目录源码及候选区最新实现：React Web UI、Electron 桌面壳、本地 HTTP 服务、工作区与候选回写、协作流程、Codex/DSH/Antigravity 适配、模型 API 相关实现、上下文与存储、备份/恢复、空间管理、任务图、测试、设计原型及治理工具/模板。

代码存在不代表对应能力已在真实环境验证。原开发记录仍有未完成验收、未知原因的失败和暂缓接入项；这些限制没有因开源而解除。完整多 Agent 闭环、真实供应商接入和恢复/回写等能力，请在独立测试工作区自行评估。

不包含凭据、用户聊天数据库、附件、私有运行记录、历史冻结包/验收工件、依赖目录或编译产物。供应商客户端、模型服务与第三方依赖须自行安装并遵循各自条款。

## 目录

- `apps/web/`：React Web 界面。
- `apps/local-server/`：本地 HTTP 服务与生命周期管理。
- `apps/desktop/`：Electron 桌面壳与打包工具。
- `packages/`：工作区、执行、协作、记忆/存储及图投影。
- `tests/`：产品、桌面、浏览器和治理测试，以及合成夹具。
- `design-prototype/`：静态界面原型。
- `governance/`、`two-agent-development/`：原开发治理工具和可复用模板。
- `docs/` 与根目录规划文件：历史设计和开发背景，部分引用的私有证据未公开。

`tasks/CURRENT_TASK.md`、事实源 JSON 和旧流程提示词保留为历史背景，不表示开源项目仍有正在派发的任务，也不要求贡献者取得原开发流程的 manifest 或 dispatch。源码修改以当前用户授权为准，见 [AGENTS.md](AGENTS.md)。

## 本地开发

原开发环境为 Windows 与 Node.js 24.21.0；依赖版本以锁文件为准。代码使用 Node 原生 TypeScript 与 SQLite 能力。以下为 PowerShell 示例：

```powershell
npm ci
npm run typecheck
$env:PA_TEST_ROOT = Join-Path ([IO.Path]::GetTempPath()) ('pao-tests-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $env:PA_TEST_ROOT | Out-Null
npm test
npm run build

$env:PA_WEB_DIST = Join-Path $PWD 'dist'
$env:PA_SESSION_TOKEN = [Guid]::NewGuid().ToString('N')
Write-Host "本地会话令牌：$env:PA_SESSION_TOKEN"
node apps/local-server/main.ts
```

打开服务输出的本地地址，用本次令牌连接并选择独立工作区。后端客户端及模型认证需自行配置；不要把令牌或工作区数据提交到 Git。

`npm test` 仅运行 package.json 中列出的三份基础测试，不等同于全项目验收。`npm run test:browser` 仅运行 workspace-flow 规格，其他浏览器规格需显式选择。桌面测试入口为 `npm run test:desktop`，桌面资源准备入口为 `npm run desktop:package`；部分测试/工具依赖原 Windows 环境及专用夹具。

开源整理时的检查结果见 [OPEN_SOURCE_STATUS.md](OPEN_SOURCE_STATUS.md)。未验证全新机器安装、全部浏览器场景或真实模型调用。

## 继续开发

欢迎 fork 后自行维护。原作者不再承诺后续开发、修复或版本发布。规划文件中的 planned、implemented、exercised、verified 需区分；不要把历史设计目标当作现成功能。

项目显示名为 Personal AI Organization；包名 `personal-agent-workspace`、数据目录 `.personal-agent` 和运行标识保持兼容。

## 许可证

[MIT License](LICENSE)，Copyright (c) 2026 zale-pan。第三方依赖保留各自许可证。
