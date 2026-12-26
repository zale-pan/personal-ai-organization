# Atelier

**本地多智能体编程工作台。** 跨会话跟进同一项任务，让 AI 在项目副本中修改代码。你可以逐文件并排审阅，确认后再采纳。

![Atelier 深色桌面工作区，团队正在讨论「留白笔记」的草稿恢复功能](docs/images/workspace.png)

[快速开始](#快速开始) · [跟着示例走一遍](#从讨论到采纳) · [开发与测试](#开发与测试) · [MIT 许可](LICENSE)

## 快速开始

Atelier 的源码仓库名为 Personal AI Organization。准备好 Git 和 Node.js 24 或更高版本，在 Windows PowerShell 中运行以下命令。

```powershell
git clone https://github.com/zale-pan/personal-ai-organization.git
cd personal-ai-organization
npm ci
npm run build
```

构建完成后，运行以下命令启动**桌面版**。首次启动时，Electron 会按需下载运行时。

```powershell
$env:PA_NODE_RUNTIME_ROOT = Split-Path -Parent (Get-Command node.exe).Source
npx electron .
```

<details>
<summary>在浏览器中使用 Web 版</summary>

完成构建后，在仓库根目录启动本地服务。

```powershell
$env:PA_WEB_DIST = Join-Path $PWD 'dist'
$env:PA_SESSION_TOKEN = [Guid]::NewGuid().ToString('N')
Write-Host $env:PA_SESSION_TOKEN
node apps/local-server/main.ts
```

打开终端输出的 `url`，输入上面打印的会话令牌。保持终端运行，按 `Ctrl+C` 停止服务。

</details>

打开要修改的项目文件夹，在**成员设置**中为成员选择后端和模型，检查连接。使用 Codex CLI 时，请先在本机安装并登录。需要独立验收时，指定两位不同的成员分别担任实施人和审核人。

**DeepSeek Harness（DSH）是可选组件。** 桌面包不包含 DSH，也不会自动下载。普通 DeepSeek API、OpenAI API、Codex 和 AGY 都能独立使用。保存 DeepSeek API 密钥不会自动探测 DSH。

<details>
<summary>自行安装 DeepSeek Harness（Windows x64）</summary>

仅在需要为成员选择 DeepSeek Harness 时安装。已有兼容版本 `@deepseek-ai/dsh@0.2.2-rc.5` 的用户可以先在设置中探测。Atelier 优先使用本地锁文件对应的安装目录，再检查 `NPM_CONFIG_PREFIX` 和 `%APPDATA%\npm`，并校验版本、入口和原生依赖。

尚未安装或校验未通过时，请准备好 Node.js 24 和 npm，按当前使用方式选择一项。

- **从源码运行**，在仓库根目录运行 `npm run dsh:install`。
- **使用桌面包**，在包含应用程序的目录打开 PowerShell，按随附的锁文件安装。

```powershell
npm ci --prefix .\resources\server\packages\execution\dsh-runtime --omit=optional --ignore-scripts --no-fund --no-audit
```

在 **应用设置 → 成员与模型 → 管理模型连接** 中保存 DeepSeek 官方 API 密钥，再点击 **DeepSeek Harness** 旁的 **探测**。探测成功代表可以读取模型列表，实际生成还取决于账号权限和余额。

</details>

<details>
<summary>在外观设置中调整主题与密度</summary>

![Atelier 浅色主题下的外观设置，可选择紧凑或舒展的显示密度](docs/images/settings.png)

</details>

## 从讨论到采纳

本文截图均来自 Atelier 桌面版，对话、任务和代码使用演示数据。以「留白笔记」为例，在聊天中用 `@` 邀请成员讨论一个需求。

> 按会话分别保存未发送的草稿。切换会话时各自保留，重启后还能恢复。发送成功后，只清空当前会话的草稿。

### 1. 选择快速修改或按方案实施

**快速修改**适合先试一版。指定一位成员在项目副本中改代码，完成后直接由你审阅。「留白笔记」的演示走这条路线，因此审阅页标有「未经独立验收」。

**按方案实施**适合需要独立验收的任务。点击消息下方的**整理为方案**，填好目标、方案内容、要改的文件和验收条件。例如，给 A、B 两个会话各写一段草稿，重启后发送 A 的内容，再确认 B 的草稿仍在。

选择**保存并送审**。审核人检查方案后，点击**批准并开始实施**。实施人在副本中改代码，审核人对照验收条件独立检查。验收失败或结果不明时，流程会暂停。

<details>
<summary>查看独立审核流程中的「整理为方案」表单示例</summary>

![按方案实施时填写的「整理为方案」表单局部示例](docs/images/plan.png)

</details>

### 2. 换个会话继续跟进

想另开会话讨论重启后的恢复行为时，点击**会话流转**，选择已有任务。两个会话共享进度，流转本身不会启动实施。一个会话关联多项工作时，用输入框里的**当前任务**选择要继续的那一项。

打开**项目任务**，按状态查看分组列表。选中一项任务，就能展开详情、查看涉及的文件或跳回原对话。需要检查依赖关系时，再打开**任务图**。

![「留白笔记」的项目任务分组列表与所选任务详情](docs/images/tasks.png)

### 3. 逐文件审阅，再决定是否采纳

点击 **审查改动**，从变更文件列表中选择文件。**并排**视图会把可完整读取的源文件和修改版左右对照，保留改动上下文。也可以切到 **单栏** 或 **只看改动**。按 `Ctrl+F` 搜索当前视图中的代码。

完整对比支持每侧不超过 512 KiB、合计差异不超过 12,000 行的文本文件。超出限制时显示片段预览。

![快速修改的审阅页，左右并排显示修改前后的完整文件](docs/images/review.png)

- 有问题时，在相关代码行**添加批注**，选择**提交返修**，确认返修方案后再实施。
- 确认结果后，点击**采纳改动**将本次修改写入项目。对于尚未提交返修的快速修改，也可以选择**放弃本次修改**。
- 有原文件快照时，可以**回退本次采纳**。回退会恢复原内容并移除本次新增文件。如果文件已有后续修改，或快照无法核实，回退会停止。

> [!IMPORTANT]
> 聊天记录、附件和项目数据保存在本地。使用远程模型时，请确认可以向所选服务发送相关内容。自动化检查在项目副本中运行，仍使用本机进程权限，批准前请核对命令。仅做代码审查无法确认实际界面行为，请在采纳前亲自验证。

## 开发与测试

```powershell
npm test              # 工作区持久化、消息草稿和本地 HTTP 服务
npm run test:all      # 类型检查、产品测试、桌面测试和前端构建
```

浏览器测试和桌面启动测试需单独运行。参照 [Windows CI 配置](.github/workflows/ci.yml) 设置测试目录、构建目录和浏览器路径后，分别执行 `npm run test:browser` 和 `npm run test:desktop:smoke`。

- [Web 界面](apps/web/) · [Electron 桌面端](apps/desktop/) · [本地服务](apps/local-server/) · [核心模块](packages/) · [测试](tests/)
- [贡献指南](CONTRIBUTING.md) · [架构边界](docs/ARCHITECTURE_BOUNDARIES.md) · [路线图](ROADMAP.md)
- [协作说明](AGENTS.md) · [开源记录](OPEN_SOURCE_STATUS.md) · [历史开发资料](docs/archive/governance/)

[MIT](LICENSE) · Copyright (c) 2026 zale-pan
