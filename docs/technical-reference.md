# Agent Fabric 开发与排障参考

[返回首页](../README.md) · [主机 Harness 与升级](host-harnesses.md) · [UI 设计系统](ui-design-system.md)

## 执行与会话

Agent Fabric 把 **工作区、任务和执行记录**放在同一个工作台。工作区是执行主机上的目录，不要求是 Git 仓库。普通任务在该目录运行；看板上的 Git 任务可选择独立 worktree。

- **Harness 决定如何执行。** 执行主机上的 CLI 管理登录、原生模型目录及会话。任务使用稳定的 Harness 键和可选的精确模型 ID；不再创建可配置的 Runtime 实体。
- **Task 是持续的工作，Run 是一次执行。** 在同一个任务里追问、重试或切换 Harness 会留下各自的执行记录。可在工作台查看任务中的执行详情，或使用管理 HTTP API。
- **同 Harness 用原生续跑，不同 Harness 用 Handoff。** 在任务输入框选择组合，下一条消息才切换。首次换到目标 Harness 会把上下文交给其新会话；切回兼容的原生会话时只交接中间的进展。每个 Harness 仍有自己的原生会话，不迁移引擎状态。Handoff 不等于 Harness 内部的上下文压缩；Fabric 用于写交接 checkpoint 的模型配置与任务模型分开。详见[主机 Harness 指南](host-harnesses.md#在同一对话里换-harness-和模型)。
- **执行主机不随界面移动。** [桌面远程工作台](desktop-remote.md) 使用远端主机的工作区、会话和凭据；[手机浏览器](remote-access.md) 只开放授权的任务操作；[MCP 派单](mcp-delegation.md) 是受信的本机客户端发起新任务的入口。

## 从源码运行和打包

使用 Node.js 24。安装需要的 Harness CLI，并在目标执行主机上确认 CLI 可运行；检测失败时见[主机 Harness 指南](host-harnesses.md)。

```sh
npm install
npm run build
npm start             # Web / API 默认监听 127.0.0.1:7377
npm run dev           # 开发模式，重建 Web 并监听服务端变更
```

数据目录默认 `~/.fabric`，可用 `AGENTFABRIC_DATA_DIR` 覆盖。开发、测试或另起服务时不要同时让两个实例写同一个目录。API 默认只监听本机；不要把普通工作台、管理 API 或 MCP 端点直接发布到公网。

macOS 上可从源码运行窗口，或打包桌面 App：

```sh
npm run desktop       # 从源码打开窗口
npm run desktop:app   # 生成 .app
npm run desktop:install
npm run desktop:dmg   # 需要分发镜像时使用
```

先确认构建完成，再安装；安装器会退出正在运行的 App，先等主机上的任务结束。默认安装源是 `packages/desktop/release/mac-<arch>/AgentFabric.app`；如需从已生成的镜像安装，用 `npm run desktop:install -- --dmg`。打包版内置 Web 产物，更新源码不等于更新 Applications 里的 App。启动失败看数据目录下的 `desktop-startup.log`。桌面服务使用随机 loopback 端口；CLI 或 MCP 若需要稳定地址，应明确启动单独的服务并避免共享正在使用的数据目录。

## CLI 和 HTTP API

在仓库根目录使用 `npm run cli --`；已单独安装 CLI 时可直接用 `af`。以下例子使用已创建的工作区，模型 ID 以目标主机的返回为准：

```sh
npm run cli -- harnesses
npm run cli -- harnesses pi
npm run cli -- workspaces list
npm run cli -- run "检查这个项目的测试" --workspace WORKSPACE_ID --harness pi --follow
npm run cli -- tasks options TASK_ID
npm run cli -- tasks detail TASK_ID
```

CLI 保留任务发起、续跑、重试和取消，以及工作区与主机管理；不再提供独立的 `runs`、`artifacts`、`handoffs`、`usage` 或 `runtime-sessions` 命令。历史执行、日志、产物、交接及用量可从工作台或管理 HTTP API 查看。

指定模型用 `--model`；不指定时由 Harness 选择。CLI 默认使用 `http://localhost:7377`，可用 `--api` 或 `AGENTFABRIC_API` 覆盖。令牌按 `--token`、`AGENTFABRIC_TOKEN`、数据目录中的 `token` 文件依次查找；不要把令牌写入文档或日志。

| 需求 | 路径 |
| --- | --- |
| 查看主机 Harness 和模型 | `GET /api/harnesses`、`GET /api/harnesses/:kind/models` |
| 查看工作区和任务 | `GET /api/workspaces`、`GET /api/tasks/:id` |
| 启动一个任务 | `POST /api/runs`，传 `workspaceId`、`prompt`、`harness`，可选 `harnessModel` |
| 查看或停止单次执行 | `GET /api/runs/:id`、`GET /api/runs/:id/events/stream`、`POST /api/runs/:id/cancel` |
| 查看任务的执行历史 | `GET /api/tasks/:id/runs` |

管理 API 需要 Fabric 令牌（`Authorization: Bearer …`；本机 Web UI 使用自己的 Cookie）。`GET /api/health` 是不含敏感数据的健康检查。完整路由以[服务端实现](../packages/server/src/app.ts)为准。

## 看板：交互终端与 DSH ACP

普通任务的 headless 执行和看板的交互会话是不同入口。看板内，Claude Code、Pi、OpenCode 使用终端；DSH 使用 `dsh --profile acp` 的结构化聊天，所以只安装 DSH 不够，还要确认 ACP profile 可用。看板的模型和推理强度由 ACP 会话报告，通过 `session/set_config_option` 应用，不作为普通 headless 模型参数传入。

DSH 的链路是 **看板聊天 → WebSocket → Fabric → ACP stdio → DSH**。服务端的[会话管理](../packages/server/src/kanban/sessions.ts)负责进程和卡片状态；[ACP 适配](../packages/server/src/kanban/acp.ts)负责协议，[聊天投影](../packages/server/src/kanban/acpChat.ts)与[转录存储](../packages/server/src/kanban/transcript.ts)负责呈现和保存。权限请求未处理时会在聊天中等用户。浏览器断开不等于停止 Agent；服务重启不会自动重放任务，能续跑时由 DSH 恢复原生会话。Fabric 的已保存转录负责显示历史，而不是替 DSH 恢复模型上下文。

## 验证

```sh
npm run typecheck
npm run build:web
npm test
npm run desktop:verify
npm run desktop:verify:empty
```

桌面验证需要先在 macOS 构建并安装 App，再按[仓库约定](../AGENTS.md#桌面端-ui-调试先-cdp-脚本再用-lcu-真机)验证真实窗口。交互链路脚本见 [Workspace → Board → Task](../scripts/e2e-workspace-board-task.mjs)；会话切换脚本见 [Harness switch](../scripts/e2e-harness-switch.mjs)，使用模拟 CLI、构建后的 Web 页面和 Chromium。
