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

桌面版按项目记住你上次打开的对话，切换项目或重启后可以接着写。最近项目同名时，用下方路径区分。目录已移动时，请恢复原路径，或用 **从最近移除** 清掉失效记录。移除记录会保留项目和草稿。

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

讨论和快速修改优先保留本轮完整指令，再带上能容纳的近期消息。指令本身过长时会提示拆分，避免只发送一部分。

成员讨论中，如果 Codex 在本轮开始前明确拒绝了旧会话，可以点 **换新会话继续**。执行结果不明时请先核对中断状态，系统不会自动重发。

如果发送后没收到确认，可以从 **未确认的消息** 中复制正文，或点 **重试** 按原请求发送，保留原成员和附件，不覆盖正在编辑的草稿。**移除** 只清除本地记录，无法撤回可能已送达的消息。重试后请查看任务状态，确认成员是否收到任务。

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

打开 **项目任务**，按状态查看分组列表。选中任务可查看涉及的文件，在 **任务图** 中检查依赖关系。从列表进入原对话或关联对话后，点对话标题旁的 **返回任务** 或 **返回待办**，可回到之前的筛选结果和选中位置。

按 `Ctrl+K` 可按文件路径、任务状态或关联对话搜索任务。例如，输入 `src/reader.css`，选择匹配该路径且可审阅的任务，就能直接查看这个文件的改动。

回到对话时，点击 **N 条新消息** 可定位到首条未读消息。点击流转消息上的 **会话流转 · 来自「…」** 可以回看来源对话。选过多条原文时，用上下箭头逐条核对，再点 **返回流转消息**。当前身份无权查看的来源对话会隐藏标题和原文。

![「留白笔记」的项目任务分组列表与所选任务详情](docs/images/tasks.png)

### 3. 逐文件审阅，再决定是否采纳

点击 **审查改动**，从变更文件列表中选择文件。**并排**视图会把可完整读取的源文件和修改版左右对照，保留改动上下文。也可以切到 **单栏** 或 **只看改动**。按 `Ctrl+F` 搜索当前视图中的代码。

完整对比支持每侧不超过 512 KiB、合计差异不超过 12,000 行的文本文件。超出限制时显示片段预览。

看完一个文件可点击 **标为已看**，再跳到 **下一未看**。在可写项目中，桌面版会为项目拥有者在本机加密保存当前文件路径、滚动位置、已看标记和未提交批注。重新打开同一版待审改动时可接着看。换版后不会沿用旧草稿。系统加密不可用时无法跨重启保存。网页版仅在当前标签页记录文件选择和已看标记。

![快速修改的审阅页，左右并排显示修改前后的完整文件](docs/images/review.png)

- 有问题时，在相关代码行**添加批注**，选择**提交返修**，确认返修方案后再实施。
- 返修后，在 **上轮批注** 中点击 **对比返修前后**，查看上次提交的修改版和本轮修改版。**查看本轮差异** 仍会对照项目原文件。上轮行号只用于回看，文件没出现在本轮变更里也不代表问题已解决。
- 确认结果后，点击**采纳改动**将本次修改写入项目。对于尚未提交返修的快速修改，也可以选择**放弃本次修改**。
- 有原文件快照时，可以**回退本次采纳**。回退会恢复原内容并移除本次新增文件。如果文件已有后续修改，或快照无法核实，回退会停止。

返修对比仅限项目拥有者按需查看关联批次中批注过、两轮均包含且版本可核实的文件。不会为对比另存代码副本。文件已清理、版本变化、文件过大或属于二进制时，界面会说明无法对比的原因。

### 4. 检查存储空间

在 **应用设置 → 数据与备份** 查看已登记文件的占用、预计可清理项、暂保留项和缺失项。**一键清理缓存** 每次最多处理 100 项。完成后查看实际清理数量和剩余项，有未完成的操作时可点 **继续清理**。

> [!IMPORTANT]
> 聊天记录、附件和项目数据保存在本地。使用远程模型时，请确认可以向所选服务发送相关内容。自动化检查在项目副本中运行，仍使用本机进程权限，批准前请核对命令。仅做代码审查无法确认实际界面行为，请在采纳前亲自验证。

## 开发与测试

```powershell
npm test              # 工作区持久化、消息草稿和本地 HTTP 服务
npm run test:all      # 类型检查、产品测试、桌面测试和前端构建
```

浏览器测试和桌面启动测试需单独运行。参照 [Windows CI 配置](.github/workflows/ci.yml) 设置测试目录、构建目录和浏览器路径后，分别执行 `npm run test:browser` 和 `npm run test:desktop:smoke`。

<details>
<summary>在本机打包 Windows x64 试用版</summary>

完成上面的源码构建后，在仓库根目录新开 PowerShell 窗口运行以下命令。

```powershell
node node_modules/electron/install.js
$env:PA_TRIAL_BUILD = '1'
$env:PA_DAILY_PREVIEW = '1'
npm run desktop:package
```

两个开关同时启用时生成 **Atelier Daily**，仅启用 `PA_TRIAL_BUILD` 时生成 **Atelier Preview**。默认输出到 `.agent-local\desktop-dist`，包含 `win-unpacked` 目录和 ZIP 压缩包。打包不会发布到 GitHub，也不捆绑 DSH。试用版默认使用独立的应用设置目录，打开的项目仍指向原路径。试用时建议先选项目副本。

</details>

- [Web 界面](apps/web/) · [Electron 桌面端](apps/desktop/) · [本地服务](apps/local-server/) · [核心模块](packages/) · [测试](tests/)
- [贡献指南](CONTRIBUTING.md) · [架构边界](docs/ARCHITECTURE_BOUNDARIES.md) · [路线图](ROADMAP.md)
- [协作说明](AGENTS.md) · [开源记录](OPEN_SOURCE_STATUS.md) · [历史开发资料](docs/archive/governance/)

[MIT](LICENSE) · Copyright (c) 2026 zale-pan
