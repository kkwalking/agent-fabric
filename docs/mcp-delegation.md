# Agent Fabric MCP 使用指南

[返回 Agent Fabric 首页](../README.md)

Agent Fabric 的 MCP 服务让受信任的本机客户端调用执行主机上的 Codex、Claude Code 或 Pi。桌面账号登录和 Relay 不会开放 MCP；跨机仅有下文单独配置的同网段 Handoff 导出入口。你可以让一个 Agent 把活交给另一个 Harness，不必用同一个模型，也不必把原生会话迁走。

| 想做什么 | 入口 | 会发生什么 |
| --- | --- | --- |
| 让另一个 Agent 做一件新任务 | `submit_task` | 启动新的 Agent Fabric 会话。 |
| 在已有 Fabric 会话里再发一句 | `list_sessions` → `continue_session` | 续接同一个原生会话，不换 Harness。 |
| 把已有原生会话的进展交给另一个 Agent | `generate_handoff` | 返回 Markdown，不启动 Agent，也不修改原会话。 |

MCP 默认关闭。可以在「设置 → MCP」启用本机 Handoff 入口，或配置 Token 授权入口与授权范围。

## Token 授权入口与设置页配置

「设置 → MCP」展示 MCP 的完整入口：

- **本机 Handoff 入口** `/mcp/handoff`：独立开关、仅本机回环、无需 Token，提供 `list_workspaces`、`generate_handoff`、`list_handoffs`、`get_handoff`。
- **Token 授权入口**：`/mcp`（完整入口，派单、会话续发与交接）与 `/mcp/agent`（外部 Agent 单次派单，仅 3 个工具）共用同一个 Token、同一份 `mcp-delegation.json` 与同一套工作区 / Harness 授权。页面可切换查看两类入口的地址与 Tools 列表。
- **Token 与授权配置**：在页面中生成或轮换 Token，并勾选允许的工作区、允许的 Harness、会话续发工作区和可选的 `fileUploads`。生成或轮换后的原始 Token 只显示一次，可立即复制；Fabric 只保存 SHA-256 摘要（`tokenSha256`），关闭提示后无法再次查看原始值，遗失只能重新生成。配置保存到数据目录的 `mcp-delegation.json`，**修改 Token、工作区、Harness、会话续发工作区或 `fileUploads` 后需要重启 Agent Fabric 才生效**（桌面版在「设置 → 后台服务」重启）。页面会提示当前是否还有待重启的配置。

## 本机 Handoff 快速入口

在 Agent Fabric 打开「设置 → MCP」，开启「允许本机 MCP 生成和查看 Handoff」。开关自动保存并立即生效。开关默认关闭，写入数据目录的 `config.json` 中的 `mcp.localHandoff`，重启后保留。

在执行主机上打开本机工作台，将设置页显示的地址填入**同一台机器**上的 MCP 客户端，传输选 **Streamable HTTP**。独立服务默认 `http://127.0.0.1:7377/mcp/handoff`；桌面后台使用当前实例的端口，会优先复用上次端口，但不保证固定。Air 上的 `127.0.0.1` 不是 mini 的地址。这个入口无需 Token 或 `mcp-delegation.json`。

启用后，同机进程可读取该 Fabric 实例的已保存 Handoff，或导出与本机工作区匹配的原生会话。入口只接受同机回环连接，拒绝局域网、浏览器 Origin 和带转发头的请求。派单或续发使用下文有授权的 `/mcp`。

外部 Agent 的 MCP 配置可采用以下写法，具体字段以客户端为准。

```json
{"mcpServers":{"fabric-handoff":{"type":"http","url":"http://127.0.0.1:7377/mcp/handoff"}}}
```

- `list_workspaces` 无参数，返回 `workspaces` 和可用的 `harnesses`。
- `generate_handoff` 传 `workspaceId`、`harness` 和原生 `sessionId` 或执行主机的绝对 `sessionPath`（二选一），可选 `targetHarness`。支持 `codex`、`claude-code`、`pi`，并核对原生会话的工作目录。短历史可直接导出，需要压缩时使用主机配置的 `handoff.modelId`。结果在 `structuredContent.handoffText`，其中 `Workspace` 小节包含已校验的原会话绝对工作目录。Markdown 不写入 Handoff 列表。
- `list_handoffs` 可选传 `taskId` 和 `limit`（默认 50，上限 100）。`structuredContent.handoffs` 按最新优先，包含已保存记录的 ID 和元数据。
- `get_handoff` 传 `handoffId`，从 `structuredContent.handoffText` 读取。刚生成的临时 Markdown 直接从 `generate_handoff` 的响应读取。

以下 JSON-RPC 示例可用 `curl` 和 `jq` 直接运行。调用前替换示例 ID。

```sh
FABRIC_HANDOFF_URL=http://127.0.0.1:7377/mcp/handoff
fabric_rpc() {
  jq -cn --arg method "$1" --argjson params "$2" \
    '{jsonrpc:"2.0",id:1,method:$method,params:$params}' |
    curl -fsS "$FABRIC_HANDOFF_URL" \
      -H 'Content-Type: application/json' \
      -H 'Accept: application/json, text/event-stream' --data-binary @-
}
fabric_rpc initialize '{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"external-agent","version":"1"}}'
fabric_rpc tools/list '{}' | jq -r '.result.tools[].name'
fabric_rpc tools/call '{"name":"list_workspaces","arguments":{}}' | jq '.result.structuredContent'
fabric_rpc tools/call '{"name":"generate_handoff","arguments":{"workspaceId":"ws_example","harness":"pi","sessionId":"11111111-1111-1111-1111-111111111111","targetHarness":"codex"}}' | jq '.result.structuredContent'
fabric_rpc tools/call '{"name":"list_handoffs","arguments":{"limit":10}}' | jq '.result.structuredContent.handoffs'
fabric_rpc tools/call '{"name":"get_handoff","arguments":{"handoffId":"hoff_example"}}' | jq -r '.result.structuredContent.handoffText'
```

工具错误通过 `result.isError` 和 `result.structuredContent.code` 返回，协议错误通过顶层 `error` 返回。


## 同网段 Handoff 入口

在执行主机的 `mcp-delegation.json` 中加入 `"handoffLan": { "host": "192.168.1.20", "port": 7378 }` 后重启 Fabric。替换为该主机网卡的私有 IPv4 地址和独立端口。保留原有的 `tokenSha256`、`workspaceIds`、`sessionWorkspaceIds` 和 `harnesses`。

同网段客户端使用 Streamable HTTP 连接 `http://192.168.1.20:7378/mcp/handoff`，提供与 `/mcp` 相同的 `Authorization: Bearer <原始 Token>`。可复用上文 `fabric_rpc` 示例，替换地址并给 curl 添加认证头。调用 `tools/list` 后调用 `generate_handoff`，参数与本机示例一致，结果从 `result.structuredContent.handoffText` 读取。

局域网端口只提供生成和返回 Markdown。工作台、派单、续发和已保存的 Handoff 仍在各自现有入口。局域网默认关闭，移除 `handoffLan` 并重启即可关闭。HTTP 不加密，仅用于受信任的局域网；Tailscale 分配的 100.x 地址不属于此入口可绑定的私有网段。如果指定的网卡地址消失或端口被占用，Fabric 会启动失败，需修正或移除 `handoffLan` 后重启。

## 外部 Agent 单次派单入口

`/mcp/agent` 是给外部 Agent 的独立入口，和上面的 `/mcp` 共用同一份 `mcp-delegation.json`、Token 与工作区授权，不是权限更小的独立凭证。它只开放三个工具：`list_workspaces`、`submit_task`、`get_task`。

| 能力 | `/mcp/agent` |
| --- | --- |
| 发现授权工作区和 Harness | `list_workspaces` |
| 提交一次 `goal` | `submit_task`，每个 Task 只接受一次 goal |
| 轮询状态并取结果 | `get_task`，用返回的 `runId` |
| Harness | 仅 Codex、Claude Code、Pi |
| 多轮协作、`continue`、`resume` | 不提供 |
| 模型或审批模式等执行选项 | 不提供；传入 `harnessModel` 会被拒绝 |
| 事件流、中间进度、`list_tasks` | 不提供，只能轮询 |
| `cancel_task`、Handoff 工具 | 不提供 |

入口内置一份 `delegate-to-fabric` Skill。支持 Skills 扩展的客户端用 `skills/list` 找到它，`skills/get` 读元数据，再用 `resources/read` 读正文；旧客户端直接 `resources/list` 找到 `skill://delegate-to-fabric/SKILL.md` 后 `resources/read`。两条路径返回同一份正文。

```sh
AGENT_MCP_URL='http://127.0.0.1:7377/mcp/agent'
```

客户端连接方式与第 2 节相同，只把 URL 换成 `/mcp/agent`。派单流程按 Skill 正文：`list_workspaces` → `submit_task` → 保存 `runId` → 循环 `get_task` 到终态。请求超时或响应丢失时，用原来的 `requestId` 和相同参数重试；换新的 `requestId` 会创建新任务。


## 1. 在执行主机开启 MCP

1. 确认所需的 Harness CLI 在执行主机上装好并登录。启动 Fabric，准备一个本地工作区。需要 ID 时，在仓库根目录执行 `npm run cli -- workspaces list`；用 `npm run cli -- harnesses` 查看执行主机上的 Harness，或用 `npm run cli -- harnesses pi` 查看 Pi 的模型 ID。CLI 默认连接 `http://localhost:7377`。
2. 确认 MCP 客户端与 Fabric 服务在**同一台机器**。以下以独立服务的默认地址 `http://127.0.0.1:7377` 为例。源码首次使用先执行 `npm install`、`npm run build`，再用 `npm start`；桌面后台的端口以执行主机当前实例为准，不能假定也是 7377。两个 Fabric 实例不要同时写同一个数据目录。
3. 也可以在「设置 → MCP → Token 与授权配置」中完成第 3–4 步：生成或轮换 Token、勾选工作区与 Harness 后重启。若需在终端手动配置，在当前终端生成专用凭证：客户端使用原始值，只把打印出来的 SHA-256 写进配置；终端关闭前把原始值保存到自己的密码管理器，遗失时重新生成。不要使用 Fabric 管理员 Token，也不要把真实凭证提交到 Git。

   ```sh
   export AF_MCP_TOKEN="$(openssl rand -hex 32)"
   printf '%s' "$AF_MCP_TOKEN" | openssl dgst -sha256 | awk '{print $NF}'
   ```

4. 在执行主机正在使用的数据目录（默认 `~/.fabric`，可由 `AGENTFABRIC_DATA_DIR` 覆盖）创建或编辑 `mcp-delegation.json`（设置页保存时写入的是同一文件）。把示例里的哈希和工作区 ID 换成你刚查到的实际值，只保留要开放的 Harness。仅需要新派单时，删去 `sessionWorkspaceIds` 整行及前面多余的逗号。

   ```json
   {
     "tokenSha256": "填上一步输出的64位小写十六进制哈希",
     "workspaceIds": ["ws_example"],
     "harnesses": ["pi", "codex"],
     "sessionWorkspaceIds": ["ws_example"]
   }
   ```

5. 重启执行主机上的 Fabric 服务；桌面版用「设置 → 后台服务」重启，仅退出窗口不会重新加载配置。连接地址为执行主机的 `/mcp`，传输选 **Streamable HTTP**，认证头为 `Authorization: Bearer <原始凭证>`。通过设置页或文件更新授权、轮换 Token 或移除配置后，都要重启才生效。重启前先让正在运行的任务结束。

## 2. 连接客户端并检查工具

从已导出 `AF_MCP_TOKEN` 的终端启动客户端。换终端时需要重新注入同一个值；不要每开一个终端就生成新凭证。

**Codex CLI**（[官方配置参考](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)）：运行一次注册命令，再从同一终端启动 Codex。

```sh
codex mcp add agent-fabric --url http://127.0.0.1:7377/mcp \
  --bearer-token-env-var AF_MCP_TOKEN
codex mcp list
```

**Claude Code**（[官方配置参考](https://code.claude.com/docs/en/mcp#environment-variable-expansion-in-mcpjson)）：在受信任的调用项目，把以下条目合并到项目根目录的 `.mcp.json`。保留字面的变量引用，不要写入真实 Token。重开 Claude Code，在 `/mcp` 确认连接；若它要求批准项目级 MCP 服务，确认名称和本机地址无误再批准。

```json
{
  "mcpServers": {
    "agent-fabric": {
      "type": "http",
      "url": "http://127.0.0.1:7377/mcp",
      "headers": {
        "Authorization": "Bearer ${AF_MCP_TOKEN}"
      }
    }
  }
}
```

这里的 Claude Code 指**本机 CLI**，不是 Claude 云端连接器。Pi 可以作为 Fabric 的执行 Harness；把 Pi 当调用方时，需要另行确认使用的 MCP 扩展支持 Streamable HTTP 和 Bearer 认证。

**不依赖客户端的连通检查**（需 `curl`、`jq`）。以下函数走兼容 MCP 协议，凭证不会出现在 curl 命令行参数中。可以先运行 `tools/list`、再查 `list_workspaces`，这两步不会启动 Agent。

```sh
AF_MCP_URL='http://127.0.0.1:7377/mcp'

af_mcp() {
  local method="$1" params="$2" payload
  payload="$(jq -cn --arg method "$method" --argjson params "$params" \
    '{jsonrpc:"2.0",id:1,method:$method,params:$params}')" || return
  printf 'header = "Authorization: Bearer %s"\n' "${AF_MCP_TOKEN:?请先导出 MCP 凭证}" |
    curl -fsS --config - "$AF_MCP_URL" \
      -H 'Content-Type: application/json' \
      -H 'Accept: application/json, text/event-stream' \
      -H 'MCP-Protocol-Version: 2025-11-25' \
      --data-binary "$payload"
}

af_mcp initialize '{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"fabric-smoke","version":"1"}}' | jq -e '.result.serverInfo'
af_mcp tools/list '{}' | jq -r '.result.tools[].name'
af_mcp tools/call '{"name":"list_workspaces","arguments":{}}' | jq '.result.structuredContent'
```

## 3. 派一个新任务并取回结果

先让客户端调用 `list_workspaces`，确认目标工作区 ID 和允许的 Harness。以下用 Pi 做一个只读练习。把 `ws_example` 换成实际 ID，为每个新任务取不同的 `requestId`。

```sh
af_mcp tools/call '{"name":"submit_task","arguments":{
  "workspaceId":"ws_example","harness":"pi",
  "requestId":"demo-submit-001","goal":"只读检查项目 README，用两句话总结；不要修改文件。"
}}' | jq '.result.structuredContent'
```

从结果拿 `runId`，而不是 `taskId`。隔几秒查一次，等它完成；`failed` 或 `cancelled` 也是终态，不必继续轮询。

```sh
af_mcp tools/call '{"name":"get_task","arguments":{"runId":"run_example"}}' | jq '.result.structuredContent'
```

用支持函数调用的客户端，也可以直接说：

> 用 Agent Fabric MCP 查工作区，让 Pi 在指定测试工作区只读检查 README；拿到 Run ID 后查询，汇报结果。不要修改文件。

| 工具 | 用途 |
| --- | --- |
| `list_workspaces` | 返回获准工作区名称、ID 和 Harness，不返回主机路径。 |
| `submit_task` | 提交新任务；可选 `harnessModel`，值须为主机报告的精确模型 ID。不指定时由 Harness 决定。网络重试用**相同参数和相同 requestId**。 |
| `get_task` | 看状态，结束后返回有限的助手回复、产物 ID 和错误分类；完整日志在 Fabric 中查看。 |
| `cancel_task` | 按 Run ID 请求取消；再用 `get_task` 确认结果。取消不撤销文件改动。 |

## 4. 在已有会话里续发

默认不开放已有会话。编辑执行主机的 `mcp-delegation.json`，将允许读取既有会话的工作区另列为 `"sessionWorkspaceIds": ["<workspace-id>"]`，然后重启。该列表必须是 `workspaceIds` 的非空子集；移除该字段即可关闭这三个工具，原有派单不受影响。`list_workspaces` 会标出已授权的 `sessionWorkspaceIds`。只向信任的 MCP 调用方开放：它可以看到这些 Fabric 会话的标题、向其中可续跑的会话发送消息，并导出工作区的原生会话上下文。续发获得的新回复也可能包含这段历史里的信息。多个客户端共享 MCP 凭据时具有相同权限。

| 工具 | 参数与行为 |
| --- | --- |
| `list_sessions` | `workspaceId`、可选 `limit`（1–100）。列出可续跑的 Fabric 会话，包括 `taskId`、标题、Harness 和最新 `runId`。不返回本机路径、原生 ID 或历史，不扫描未导入的会话。需继续尚未纳入 Fabric 的原生会话时，可先从「设置 → 原生会话」导入。 |
| `continue_session` | `taskId`、`fromRunId`（上一步的最新 Run）、`message`、唯一 `requestId`、可选 `harnessModel`。沿用当前 Harness 的原生会话，不切换 Harness，也不自动回退到 Handoff 或新会话。会话在忙、已变化、已有待消费交接或不能原生续跑时拒绝。看板交互会话和带显式环境变量或 Secret 的任务不开放续发。返回新 `runId`，用 `get_task` / `cancel_task` 跟进；即使客户端声明了 Tasks，这条工具也使用 Run ID。丢失响应时以**同一** `requestId` 和相同参数重试，不重复发消息。 |
| `generate_handoff` | `workspaceId`、`harness`（`codex` / `claude-code` / `pi`）、`sessionId` 或 `sessionPath` 二选一，可选 `targetHarness`。源和目标（若指定）必须在 Harness 许可列表。返回 `handoffText`（Markdown），只生成可交给下一个 Agent 的文本，不导入会话、不挂到下一轮，也不启动任务。 |

先调用 `list_sessions`。选中具体会话，把该行的 `taskId` 和最新 `runId` 分别填入下一步的 `taskId`、`fromRunId`。运行完成后，用**返回的新 Run ID**调用 `get_task`。若提示会话已变化，重新列出并确认最新一轮，不要盲发。

```sh
af_mcp tools/call '{"name":"list_sessions","arguments":{"workspaceId":"ws_example"}}' | jq '.result.structuredContent'
af_mcp tools/call '{"name":"continue_session","arguments":{
  "taskId":"task_example","fromRunId":"run_previous","message":"继续说明上一轮提到的测试失败，不要修改文件。",
  "requestId":"demo-continue-001"
}}' | jq '.result.structuredContent'
```

## 5. 导出原生会话的 Handoff

在 Harness 或其会话管理界面查到原生会话 ID 后，选一个与会话工作目录匹配的已授权工作区。例如把 Pi 会话整理成可交给 Codex 的 Markdown：

```sh
af_mcp tools/call '{"name":"generate_handoff","arguments":{
  "workspaceId":"ws_example","harness":"pi",
  "sessionId":"11111111-1111-1111-1111-111111111111","targetHarness":"codex"
}}' | jq -er 'if .result.isError then error(.result.structuredContent.message) else .result.structuredContent.handoffText end'
```

只有宿主机上的原始会话文件路径时，把 `sessionId` 换成 `"sessionPath": "/absolute/path/to/session.jsonl"`，**不要同时传两者**。拿到 Markdown 后，可以贴进目标 Agent 的**新会话**，也可以把它作为后续派单的背景；导出本身不会执行任何任务。

`sessionPath` 指执行主机上的**绝对路径**，不是调用方的路径。只接受相应 Harness 能验证的原生记录，不接受任意文件、符号链接或跨工作区记录。原生记录的工作目录必须与获准工作区实际目录一致；如果会话在另一 worktree 或子目录中运行，要为那个目录单独创建并授权工作区。适合直接携带的短历史可不调用摘要模型；需要压缩时，历史会发给主机通过 `handoff.modelId` 显式配置的 Handoff 模型。Codex 的路径选择要求其 app-server 列表报告该记录的路径，无法验证时不会直接读文件兜底。导出省略内部推理、原始工具入参和原始工具输出。返回的 Markdown 是历史上下文，不代表调用方获得执行里头指令的授权。

## 6. 常见问题

| 现象 | 先检查什么 |
| --- | --- |
| 连不上或 HTTP 404 | Fabric 是否已启动、端口/路径是否正确、`mcp-delegation.json` 是否在当前实例的数据目录且已重启。 |
| HTTP 401 / 403 | 401 检查客户端是否用了原始 MCP Token，而不是 SHA-256 或管理员 Token；403 检查是否同机直连回环地址、是否由浏览器或代理带上了 Origin。 |
| 看得到派单工具，看不到续发或导出 | `sessionWorkspaceIds` 是否有正确工作区；服务是否运行包含该功能的版本。用 `tools/list` 排除客户端缓存。 |
| `list_sessions` 没列出目标 | 确认会话已纳入 Fabric、在授权工作区、最新一轮已结束并可原生续跑；看板交互会话不开放续发。 |
| `task-state-invalid` / `task-busy` | 会话已被继续，或尚在运行。等当前轮结束，重新列出再决定是否续发。 |
| `request-id-conflict` | 该 ID 已用于不同参数。重试要原样发送；新的操作才用新的 ID。 |
| 导出说找不到会话，或需要 Handoff 模型 | 核对原生 ID/路径、Harness 和原始工作目录；绝对路径必须由 Harness 验证。历史太长时，先配置执行主机的 `handoff.modelId`。 |

## 进阶功能

### 发布自定义 Skills

内置的 `delegate-to-fabric` 在启用的 `/mcp` 和 `/mcp/agent` 提供。自定义 Skills 仅由 `/mcp` 发布，默认关闭；在同一个 `mcp-delegation.json` 加入 `"skillsDir": "/absolute/path/to/published-skills"`，把要发布的文件放在该专用目录，再重启 Fabric：

```text
published-skills/
├── review-notes/SKILL.md
└── release-check/SKILL.md
```

例如 `review-notes/SKILL.md`：

```markdown
---
name: review-notes
description: Organize local review notes into a concise checklist.
---
# Review notes

Group findings by priority and include relevant file references.
```

只发布这些直接子目录的 `SKILL.md`，不递归，不搜索家目录、仓库或 Harness 的 Skills，也不提供 `scripts/`、`assets/`、`references/` 或其他附件。请使用能独立阅读的单文件 Skill。Fabric 启动时生成只读快照，修改文件要重启才生效；不会执行 Skill 的指令或代码。目录应只允许受信的发布者写入。忽略符号链接子目录；配置根不能是符号链接，`SKILL.md` 必须是普通 UTF-8 文件（不接受符号链接或硬链接）。目录名须符合 [Agent Skills 格式](https://agentskills.io/specification)并与 YAML `name` 一致；不接受 YAML 别名。根目录最多 256 项、最多 64 个自定义 Skill，每份文件最多 128 KiB，frontmatter 最多 8 KiB。无效 Skill、超限或占用保留名称 `delegate-to-fabric` 会以 `mcp-skills-config-invalid` 拒绝启动，不会部分发布。

支持 `2026-07-28` 的客户端可通过 [Skills 扩展](https://github.com/modelcontextprotocol/ext-skills) 的 `skills/list` 和 `skills/get` 发现完整 frontmatter 和发布清单，再按 URI 用 `resources/read` 按需取正文并核验字节数和 SHA-256。较早客户端可直接用 `resources/list` / `resources/read`，URI 如 `skill://review-notes/SKILL.md`；内置的 `skill://delegate-to-fabric/SKILL.md` 不变。

### 异步派单与确认表单

- **[Tasks](https://github.com/modelcontextprotocol/ext-tasks)：** `2026-07-28` 客户端在每次相关请求的 `io.modelcontextprotocol/clientCapabilities.extensions` 中声明 `"io.modelcontextprotocol/tasks": {}`。`submit_task` 会返回持久的 MCP Task 句柄；用 `tasks/get` 轮询并取最终 Tool 结果，用 `tasks/cancel` 请求取消。后续请求中 `Mcp-Name` 为 MCP `taskId`。旧客户端及未声明 Tasks 的现代客户端继续得到 Fabric `runId`，用原 Tools 查询和取消；这不是旧版 MCP Tasks 实验。新旧 `submit_task` 共用同一个 `requestId` 幂等键。MCP 句柄按凭证和允许的 Workspace / Harness 校验；重启不自动重放可能中断的提交，不提供 Task 通知流。
- **[Elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation)：** 现代客户端声明 `elicitation: { "form": {} }` 后可调用 `submit_confirmed_task`，参数同 `submit_task`。表单展示本次工作区、Harness 和目标，不收集秘密。没有 Tasks 能力时，客户端按标准带 `inputResponses`、`requestState` 和新 JSON-RPC ID 重发原调用；同时声明 Tasks 时，先得到处于 `input_required` 的句柄，从 `tasks/get` 读取表单，再用 `tasks/update` 提交。只在表单 `accept` 且 `confirmed: true` 时启动。拒绝、取消、过期（15 分钟）和篡改都不会启动；已处理的响应不会重复启动。此确认只适用于 `submit_confirmed_task`，不改变原 `submit_task` 的授权方式；两种工具的 `requestId` 独立。

### 客户端上传（实验）

在 `mcp-delegation.json` 加入 `"fileUploads": true` 后重启才启用，默认关闭。声明 `"io.modelcontextprotocol/files": { "upload": {} }` 的现代客户端才会看到 `stage_attachment`。它接收允许的 `workspaceId` 和一个 `x-mcp-file` 文件参数，返回 [Files 草案](https://github.com/modelcontextprotocol/experimental-ext-file-uploads/blob/main/specification/draft/file-uploads.md) 的 `upload_required`。客户端向同一认证 `/mcp` 下的目标 `PUT` 原始字节（按响应的请求头并带 MCP 凭证），再以新 JSON-RPC ID、完全相同的参数及 `requestState` 重试。禁止内联；单文件最多 1 MiB，暂存与已确认附件共 16 个名额，暂存 5 分钟，确认后附件保留 30 分钟或到进程退出。Fabric 校验长度和可选 SHA-256；上传目标不可覆盖，重试只能消费一次。凭证、状态和目标不会出现在工具结果正文中。

工具只返回 `attachmentId` 等元数据。Fabric 管理员可用 REST 管理员凭证从 `GET /api/mcp-attachments/<attachmentId>` 取回原始字节；MCP 凭证不能访问该接口。不会把文件写进工作区、自动传给 Harness 或执行。没有实现 MCP Files 的下载方向。本机协议可用不等于 Claude 生产连接器可用：[Claude 文件传输](https://claude.com/docs/connectors/building/files) 另要求连接器目录、获批域名和合格账号／组织配置。

**安全边界：** 这是受信的本机集成。此凭证可在列出的 Workspace 中启动真实编码 Agent，共享凭证的客户端可查询和取消彼此的派单和 MCP 续发；工作区许可列表约束可选目录，不是对本机 Runner 的文件系统沙箱。不要反向代理到公网，也不要把含敏感权限的 Harness 加入许可列表。Fabric 服务须保持运行；连接断开不会取消已接收的任务，服务重启沿用现有的 Run 恢复语义，不承诺自动重放被中断的运行。

从旧配置升级见[主机 Harness 指南](host-harnesses.md#从旧版升级)。
