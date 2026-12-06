# Agent Fabric

**在一个工作台里，用不同的 Coding Agent 完成同一个项目。**

把本机目录加到 Agent Fabric，就能在一个工作台里安排任务，从执行主机上选 Codex、Claude Code、Pi 等 Harness 和它提供的模型来执行，在看板或任务页跟进进度。想让同一个 Agent 接着做，可以续跑原来的会话；需要换一个 Agent 时，在原对话里选好下一轮的 Harness 和模型，发下一条消息时再交接。

## 你可以用它做什么

| 功能 | 使用场景 |
| --- | --- |
| **把项目放进工作区** | 直接添加本机目录，不要求是 Git 仓库。看板和任务都围绕同一个工作区组织。侧栏会话的时间以「2天前」等方式简短显示，悬停在标题上可查看完整日期和时间。 |
| **用看板安排 Agent 工作** | 把需求拆成卡片，按待办、进行中、待审和完成查看。可以在卡片里打开终端或聊天；Git 项目也可以给卡片单独开工作树，避免并行任务改同一份文件。 |
| **按任务选 Agent 和模型** | 在同一个工作区里，不同任务可以用不同的 Agent；模型候选来自执行主机上的 Harness，也可以跟随它的默认模型。不用在 Fabric 里再建运行时。 |
| **继续做，不必从头解释** | 同一 Agent 在支持时可以续跑原会话。换 Agent 时，选好下一轮的 Harness 和模型再发消息。Fabric 交接进展并保留原对话；切回支持恢复的旧 Harness 时，可以沿用原生会话，只交接离开期间的进展。 |
| **接管已在终端开始的工作** | 从受支持的本地 Agent 中发现并导入已有会话，在 Fabric 里接着查看或继续。 |
| **查看进度、结果和用量** | 查阅任务的历史运行、输出、日志与可用产物，也可以停止或重试。用量和估算费用取决于 Harness 提供的数据。 |
| **在桌面端操作另一台电脑** | 配对后，在 MacBook 的 Agent Fabric 里打开 Mac mini 的工作台，照常选工作区、发任务、用看板终端或聊天。Agent、代码和会话都留在主机。不需要 Tailscale。 |
| **离开电脑也能跟进** | 配好自建 Relay 后，可以在手机浏览器里启动、查看和停止主机上的 Codex、Claude Code 或 Pi 任务；支持时也可继续原会话。代码与执行留在主机上。 |
| **让其他 Agent 帮你派单** | 外部 Agent 可以通过 MCP 交给 Fabric 一个新任务，再回来查询结果。也可以发布自定义 Skills，供支持的客户端按需读取。 |

例如，你可以先用 Claude Code 从现有目录修一个问题，在任务页跟进；如果额度用完，再选择 Codex 并交接进度。出门后，也可以从手机查看那台电脑上任务的结果。

## 支持哪些 Agent？

| 使用方式 | 已接入的 Agent |
| --- | --- |
| 一般任务 | Codex、Claude Code、Pi、OpenCode、DeepSeek Harness（DSH） |
| 交互看板 | Claude Code、Pi、OpenCode、DeepSeek Harness（DSH） |
| 手机浏览器控制台 / MCP 派单 | Codex、Claude Code、Pi |

桌面远程工作台使用主机已配置的 Agent，和主机打开本地工作台时可用的能力一致。Agent 在你的机器上运行，登录和额度仍由各自的工具管理。不同 Agent 支持的模型、原生续跑和会话导入能力不完全相同。

## 快速开始

建议使用 **Node.js 24**。先安装你想用的 Agent CLI，并确认它在终端中能正常运行。下载仓库后，在仓库目录中运行：

```bash
npm install
npm run build
npm start
```

打开 [http://localhost:7377](http://localhost:7377)，添加一个本机目录作为工作区。在「新会话」的居中输入框里写下任务，选好工作区和 Agent 后发送。macOS 用户也可以在构建后用 `npm run desktop` 打开桌面版。

## 使用指南

- [用执行主机上的 Harness，及旧版升级说明](docs/host-harnesses.md)。
- [桌面远程工作台：配对另一台电脑](docs/desktop-remote.md)。使用自建 Relay，无需 VPN。
- [远程访问：部署自建 Relay 并配对手机浏览器](docs/remote-access.md)。默认关闭，只连接你信任的自建中继。
- [MCP 派单：让外部 Agent 提交新任务](docs/mcp-delegation.md)。实验功能，默认关闭，仅供受信任的本机客户端使用。
- [开发与排障：运行、CLI、API 与验证](docs/technical-reference.md)。
