# pi 1.5.2 升级与实验室同步

日期：2026-12-04。初始升级基线：`5a4c620`；发布分支：`codex/pi-mcp-upgrade`。随后合入实验室已使用的 `98441d5`，保留对焦接受条件与运动重试预算修复。

合入后的本地验证：类型检查、107 项 Python 测试、158 项 Vitest 测试，以及 Windows 工作区和原生 MCP 工具发现冒烟测试全部通过。

实验室从 `98441d5` 更新时，驱动源文件与该提交一致。未提交的 `docs/design-ideas/README.md` 和新增 YBCO、诊断、论文资料不在此次升级修改范围内，可保留在工作树；切换前备份修改文档。若 Git 提示未跟踪文件或本地修改将被覆盖，应停止检查，不强制切换。

## 本次变更

- pi 从精确版本 0.80.3 升到 1.5.2，并更新 npm 锁文件。1.5.2 是本次选择的验证版本，不表示当前最新版本。
- 工具测试使用新版 `ExtensionToolContext`。现有 extension、kernel 和 Python runtime 控制链继续使用。
- PowerShell 工具纳入原有 shell 路径检查；MCP 工具及资源入口默认阻止，必须在工作区 policy 的 `mcpAllowedTools` 数组列出完整工具名才允许。嵌套调用使用相同决策。
- 工作区冒烟测试支持 Windows；新增 `npm run smoke:mcp`，在临时隔离配置中检查原生 MCP 握手和工具发现，不读取个人 MCP 配置、不连接仪器或模型服务。
- 本次没有将 Raman daemon 改造成 MCP server，也没有提供真实仪器的 MCP 调用验证。MCP server 仍须单独开发/配置，并保留实验批准与 runtime 硬限制。

## 实验室电脑：更新前

仓库：`D:\RamanLab\LabAgents\labagent`。
实验工作区：`D:\RamanLab\LabAgents\RamanLabWorkspace`。

结束当前实验运行并退出旧 LabAgent 会话。请在 PowerShell 中逐段执行，任何命令报错就停止。

```powershell
Set-Location 'D:\RamanLab\LabAgents\labagent'
git status --short --branch
git rev-parse HEAD
node --version
npm --version
python --version
```

记录旧提交作为回退点。若有本地改动，先保留并核对；不要执行 reset --hard 或覆盖驱动。Node 最低要求为 22.19.0，本地验证使用 Node 24.15.0、npm 9.6.4、Python 3.12。
Python 测试需要可导入驱动依赖的环境；可以激活实验室现有 conda 环境。不要为这次 pi 更新盲目替换仪器 Python 环境。

备份工作区配置（包含部署驱动），不会更改原目录：

```powershell
$labWorkspace = 'D:\RamanLab\LabAgents\RamanLabWorkspace'
$backupDir = Join-Path (Split-Path $labWorkspace -Parent) ('pi-upgrade-backup-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory -Path $backupDir | Out-Null
Copy-Item -LiteralPath (Join-Path $labWorkspace '.pi') -Destination $backupDir -Recurse
Copy-Item -LiteralPath (Join-Path $labWorkspace 'lab-config') -Destination $backupDir -Recurse
git rev-parse HEAD | Set-Content (Join-Path $backupDir 'previous-commit.txt')
```

## 从 GitHub 获取同一版本

仅在升级分支已推送后执行：

```powershell
git fetch origin
if ($LASTEXITCODE -ne 0) { throw 'git fetch failed' }
git switch codex/pi-mcp-upgrade
if ($LASTEXITCODE -ne 0) { throw 'git switch failed; stop and inspect local branches' }
git pull --ff-only origin codex/pi-mcp-upgrade
if ($LASTEXITCODE -ne 0) { throw 'git pull failed; do not force reset' }
git rev-parse HEAD
Get-FileHash package-lock.json -Algorithm SHA256
npm ci --ignore-scripts
if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
& .\node_modules\.bin\pi.cmd --version
```

将 HEAD、锁文件 SHA256 与本地交付结果比较，pi 应为 `1.5.2`。同步源代码及锁文件，在实验室重新安装依赖；不要复制另一台电脑的 node_modules，也不需要更新全局 pi。

## 无硬件验证

```powershell
npm run check
if ($LASTEXITCODE -ne 0) { throw 'type check failed' }
$gitBin = (Get-Command git.exe).Source
$bashBin = Join-Path (Split-Path (Split-Path $gitBin -Parent) -Parent) 'bin\bash.exe'
if (-not (Test-Path $bashBin)) { throw 'Locate Git for Windows bash.exe and set $bashBin' }
& $bashBin ./test.sh
if ($LASTEXITCODE -ne 0) { throw 'test suite failed' }
npm run smoke:mac
if ($LASTEXITCODE -ne 0) { throw 'workspace smoke failed' }
npm run smoke:mcp
if ($LASTEXITCODE -ne 0) { throw 'MCP smoke failed' }
```

`smoke:mac` 保留旧命令名但现在也支持 Windows，仅初始化临时工作区；Node 会提示类型转换为实验性功能。默认测试使用 fake runtime/daemon，名称中的 live 不表示会连接真实硬件。

不要在现有工作区运行 `setup-workspace.ps1` 或 `sync-driver.ps1`：前者会重写配置，两者都会替换部署驱动。相对于实验室的 `98441d5`，此次升级没有修改 Python 驱动源文件；部署副本是否已包含该提交的修复仍需另行核对。

验证已有 `.pi/settings.json` 仍指向实验室本机的两个 extension，随后启动：

```powershell
.\deploy\run-labagents.ps1 -WorkspacePath 'D:\RamanLab\LabAgents\RamanLabWorkspace'
```

首次启动新版可能要求项目信任。核对路径后在实验室本机完成信任操作。先确认 extension 加载和配置，再在现场监督下单独进行硬件验收；本地无硬件测试不能代替实际仪器验收。开始 mapping 前应验证既有状态读取、批准流程及小范围实验。

## 后续配置 MCP

项目配置位置是 `D:\RamanLab\LabAgents\RamanLabWorkspace\.pi\mcp.json`，不是仓库目录。用户级配置仍属于实验室本机账号。凭证不提交 Git。

选择并审查服务器后，在 `mcpServers` 中配置其 command/args 或 Streamable HTTP url，初期建议 `exposure: "direct"`。然后在已有 `.pi/labagents-policy.json` 中添加（保留其他字段）：

```json
"mcpAllowedTools": ["mcp__your_server__reviewed_status_tool"]
```

数组中的名称是示意，需替换为实际审查过的完整工具名。不支持通配符。未添加时原有 LabAgent 工具照常使用，MCP 调用被阻止。资源工具的允许是整个入口级别，不是逐服务器授权。读取性 annotation 不是安全保证。

工作区中运行仓库本地 `pi.cmd mcp list` 可检查连接；它会启动已配置的服务器且不加载 extension，因此不验证 guardrail。会话中用 `/mcp` 检查服务器，配置改变后 `/reload`。连接成功不意味着拥有硬件调用许可。

## 回退

结束新版会话并确保没有正在运行的实验。使用备份记录的旧提交：

```powershell
git switch --detach <previous-commit>
npm ci --ignore-scripts
```

回退也应先核对本地改动，不能强制覆盖。此次升级不改工作区配置，通常无需恢复备份；若手工添加了 MCP 配置，则逐项撤回对应改动。回退后重启原入口，不跨版本恢复未完成的真实实验。
