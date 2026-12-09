# 贡献指南（Contributing）

欢迎参与 Personal AI Organization 的开发与改进。以下说明涵盖本地环境、常用测试命令、分支协作与安全规范。

## 环境要求

- **Node.js >= 24**（推荐使用 Node.js 24.x LTS，参见 [package.json](package.json)）
- **Git**

## 本地初始化

```bash
git clone https://github.com/zale-pan/personal-ai-organization.git
cd personal-ai-organization
npm ci
```

> 在 Windows PowerShell 中如遇到脚本执行策略限制，可将 `npm` 替换为 `npm.cmd`。

## 常用检查与测试命令

```bash
npm run typecheck      # TypeScript 类型检查
npm test               # 快速核心回归测试
npm run test:product   # 全量产品与后端/HTTP 测试
npm run test:desktop   # Electron 桌面端生命周期与安全测试
npm run build          # 构建前端静态资源
npm run test:all       # 依次执行 typecheck、test:product、test:desktop 与 build
```

测试默认在系统临时目录下的 `pao-tests` 中运行，不会污染仓库目录；如需自定义临时目录，可设置 `PA_TEST_ROOT` 环境变量（不得指向仓库目录或其子目录）。

## 分支与 PR 流程

1. 从默认分支切出语义化的工作分支，例如 `feat/<topic>`、`fix/<topic>` 或 `docs/<topic>`。
2. 保持单次提交与 PR 改动聚焦，避免在同一 PR 中混入无关修改；架构边界参见 [docs/ARCHITECTURE_BOUNDARIES.md](docs/ARCHITECTURE_BOUNDARIES.md)。
3. 提交前在本地运行 `npm run test:all`（若只改文档，也请确认未破坏现有构建与测试）。
4. 发起 Pull Request，简要说明改动背景、实现方式与验证结果，等待 GitHub Actions CI 通过后合入。

## 安全与仓库规范

- **严禁提交凭据与密钥**：不要将任何 API Key、会话令牌、`.env`、`credentials.json`、`auth.json`、`*.pem`、`*.key` 等文件加入版本控制。
- **严禁提交个人工作区与运行数据**：不要提交本地项目数据库（`*.sqlite*`、`*.db`）、运行日志（`*.log`）或 `.personal-agent/`、`.agent-local/` 目录内容。
- **遵循白名单 `.gitignore`**：本仓库根目录采用 `/*` 白名单规则，仅允许显式列出的源码与文档进入跟踪；若新增根目录文件，请同步更新 `.gitignore` 并通过 `git status` 确认无多余文件。
- **安全漏洞反馈**：如发现凭据泄露、沙箱绕过等安全问题，请勿在公开 Issue 中直接披露细节，优先私下联系仓库维护者处理。
