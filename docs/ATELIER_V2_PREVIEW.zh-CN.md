# Atelier 第二版 Windows 试用指南

保留整个应用目录，双击 `Atelier Preview.exe`。第一次建议选择项目副本。**首次打开新目录会在其中创建 `.personal-agent`**，用于保存项目记录和候选副本。试用版的桌面资料、最近项目和草稿默认与正式版隔离。打开已有项目时，两版仍会共用该目录内的项目数据，请先关闭另一版。

## 首次打开旧项目

升级前请关闭正在使用该项目的旧版程序。首次以可写方式打开旧库时，Atelier 会在项目的 `.personal-agent/pre-migration-v1-<随机后缀>/` 中保存并校验升级前的 `state.sqlite`，同时保留原 `metadata.json`，再建立消息索引和变更记录。新项目无需备份，已升级的项目正常重开时也不会重复生成快照。

这份快照仅用于排查升级问题和恢复原项目中的数据库。附件、候选目录和项目文件仍在原处，若要迁移到其他电脑，请另做完整备份。遇到比当前程序更新的数据库版本时，程序拒绝写入。只读恢复副本不会自动升级。

## 从需求到采纳

1. 点击「打开项目目录」，添加成员并配置后端。先用「讨论」梳理需求。切换对话时各自保留草稿。未发送的附件只保存文件名等提示信息，重启后需点击「重新选择附件」才能发送原文件。
2. 选择「快速修改」，一位成员会在隔离副本中修改，结果未经独立验收。需要独立验收时，点击消息下方的「整理为方案」，也可以输入草稿后在「更多操作」中选择。送审前配置两位 AI 成员，一位负责实施，另一位独立审核。核对文件范围、验收条件及自动化命令后再批准实施。
3. 离开后从「待我处理」继续，或打开「项目任务」查看进度、排队和历史记录。同一项目仍串行执行。用 `Ctrl+K` 搜对话与任务，`Ctrl+F` 查找当前对话。
4. 在「审查改动」中选择文件，对照差异、检查结果和独立审查意见。点击行号可关联验收条件，在多个文件写完后一起提交返修。确认并保存新方案后，旧版转为只读，无法再采纳。下一轮可按上轮批注跳到本轮同名文件核对。旧行号只指向上轮，缺少对应文件也不代表问题已解决。
5. 验收通过后仍需确认「采纳改动」才会写入本地项目。采纳保留原文件快照，可从历史记录回看差异并发起回退。若目标文件与预期不符，先核对外部修改。采纳和回退都不会替你提交、推送或合并 Git 分支。

## 会话流转与右侧栏

点击当前对话标题旁的「会话流转」，编辑最近 6 条以内的消息，选择新建对话或已有对话。还没有消息时可以直接手写交接内容。只想传递一条消息时，点击那条消息下方的「流转」。选择关联任务后，两个对话共享同一个任务的进度。流转保留原对话，不会自动开始实施。

点击顶部工具栏的右侧栏图标可查看成员和会话详情。窗口较窄时侧栏会临时覆盖聊天区，按 Esc 或点击关闭按钮即可返回。

## 界面取舍

借鉴 [T3 Code 的线程侧栏](https://github.com/pingdotgg/t3code/blob/main/docs/user/thread-sidebar.md)，需要你决定的工作会重新出现在待办里，跨对话关联的同一事项只列一次。[Orca 的行级审查](https://orca.dev/docs/recipes/review-ai-diff)启发了跨文件汇总批注和下一轮逐条复核。Atelier 将批注保存在对应候选版本，保留原验收条件，方便核对后来修改的方案。

在「应用设置」→「外观」→「界面密度」选择「紧凑」或「舒展」，可调整对话字号、行距和输入框留白，侧栏、任务列表和设置面板的间距也会随之变化。控件设计参考了 [W3C 的点击目标与间距说明](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html)。

## 开发环境复测

在全新的 Windows 源码副本中安装 Node.js 24 和 Chrome，从仓库根目录使用 PowerShell。按实际安装位置调整 Chrome 路径。测试使用临时项目和模拟后端，本次未调用真实供应商。自行连接后端发送任务时可能产生费用。

`npm run dsh:install` 单独安装 DeepSeek Harness SDK 及其依赖，首次下载需要联网。若找不到 SDK 入口文件，`test:product` 会跳过使用本地模拟服务验证 SDK 流式响应和会话恢复的测试。生成试用包前必须完成安装。

```powershell
$scratch = Join-Path $env:TEMP ("atelier-preview-" + [guid]::NewGuid())
$env:PA_TEST_ROOT = Join-Path $scratch "tests"
$env:PA_BUILD_DIR = Join-Path $scratch "web"
$env:PA_CHROMIUM_EXECUTABLE = Join-Path $env:ProgramFiles "Google\Chrome\Application\chrome.exe"
New-Item -ItemType Directory -Path $env:PA_TEST_ROOT -Force
npm ci
npm run dsh:install
npm run typecheck
npm run build
npm run test:product
npm run test:desktop
npm run test:desktop:smoke
npm run test:browser
```

如需自行生成试用包，继续在同一终端执行。设置 `PA_ELECTRON_PATH` 后，桌面测试会启动打包程序，检查空白启动页退出、项目重开、草稿恢复和保存冲突保护。

```powershell
$env:PA_TRIAL_BUILD = "1"
$env:PA_WEB_DIST_ROOT = $env:PA_BUILD_DIR
$env:PA_DESKTOP_OUTPUT_ROOT = Join-Path $scratch "desktop"
npm run desktop:package
$env:PA_ELECTRON_PATH = Join-Path $env:PA_DESKTOP_OUTPUT_ROOT "win-unpacked\Atelier Preview.exe"
npm run test:desktop:smoke
```
