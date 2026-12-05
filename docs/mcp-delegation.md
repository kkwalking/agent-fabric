# 通过 MCP 派单

[返回 Agent Fabric 首页](../README.md)

> 实验功能，默认关闭。

外部 Agent 可以把**新的编码任务**交给正在运行的 Agent Fabric，由已配置的 **Codex、Claude Code 或 Pi** Runtime 执行。外部 Agent 不必与执行 Runtime 相同。派单和普通 UI 任务共用 Workspace、Task / Run、取消和恢复机制，不导入调用方会话，也不触发 Handoff。

默认关闭，仅允许同一台机器上的 CLI 访问。开启步骤：

1. 在 Fabric 创建允许派单的 Workspace，使用执行主机自身配置的 Codex、Claude Code 或 Pi。管理员可通过 GET /api/harnesses 查询 Harness。
2. 在使用的 Fabric 数据目录（默认 `~/.fabric`）创建 `mcp-delegation.json`。生成独立的 32 字节随机凭证（`openssl rand -hex 32`），只把该 **64 字符文本**的 SHA-256 写入 `tokenSha256`（可用 `printf %s "$AF_MCP_TOKEN" | openssl dgst -sha256`，不含换行）。凭证仅交给受信的调用方，不用 Fabric 的管理员 Token。

   ```json
   {
     "tokenSha256": "<64 位小写十六进制 SHA-256>",
     "workspaceIds": ["<workspace-id>"],
     "harnesses": ["codex", "claude-code", "pi"]
   }
   ```

3. 重启 Fabric。将外部 MCP 客户端配置为 Streamable HTTP，URL 为 `http://127.0.0.1:7377/mcp`（端口以实际监听地址为准），请求头为 `Authorization: Bearer <第 2 步生成的凭证>`。桌面 App 使用随机监听端口；需要稳定地址时，用独立的 Fabric 服务进程启动，不要同时让两个服务进程读写同一个数据目录。删除配置文件并重启即可关闭入口。

| 工具 | 用途 |
| --- | --- |
| `list_workspaces` | 返回此凭证允许的工作区名称、ID 和可用于派单的 Runtime，不返回宿主机路径。 |
| `submit_task` | 传入 `workspaceId`、`harness`、`goal` 和唯一 `requestId`，立即返回 Fabric 的 `taskId` / `runId`，后台执行。重试同一提交时复用原 `requestId` 和参数；不同的任务用新 ID。任务记录仍保留时，同键不会重复启动。 |
| `get_task` | 按 `runId` 查状态和结果；结束时返回最后一条助手消息（有长度上限）、产物 ID 和可用的错误分类。完整日志在 Fabric 中查看。 |
| `cancel_task` | 按 `runId` 请求取消；用 `get_task` 确认最终状态，取消不会撤销已经写入工作区的改动。 |

### 发布自定义 Skills

内置的 `delegate-to-fabric` 始终随 MCP 入口发布。自定义 Skills 默认关闭；在同一个 `mcp-delegation.json` 加入 `"skillsDir": "/absolute/path/to/published-skills"`，把要发布的文件放在该专用目录，再重启 Fabric：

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

- **[Tasks](https://github.com/modelcontextprotocol/ext-tasks)：** `2026-07-28` 客户端在每次相关请求的 `io.modelcontextprotocol/clientCapabilities.extensions` 中声明 `"io.modelcontextprotocol/tasks": {}`。`submit_task` 会返回持久的 MCP Task 句柄；用 `tasks/get` 轮询并取最终 Tool 结果，用 `tasks/cancel` 请求取消。后续请求中 `Mcp-Name` 为 MCP `taskId`。旧客户端及未声明 Tasks 的现代客户端继续得到 Fabric `runId`，用原 Tools 查询和取消；这不是旧版 MCP Tasks 实验。新旧 `submit_task` 共用同一个 `requestId` 幂等键。MCP 句柄按凭证和允许的 Workspace / Runtime 校验；重启不自动重放可能中断的提交，不提供 Task 通知流。
- **[Elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation)：** 现代客户端声明 `elicitation: { "form": {} }` 后可调用 `submit_confirmed_task`，参数同 `submit_task`。表单展示本次工作区、Runtime 和目标，不收集秘密。没有 Tasks 能力时，客户端按标准带 `inputResponses`、`requestState` 和新 JSON-RPC ID 重发原调用；同时声明 Tasks 时，先得到处于 `input_required` 的句柄，从 `tasks/get` 读取表单，再用 `tasks/update` 提交。只在表单 `accept` 且 `confirmed: true` 时启动。拒绝、取消、过期（15 分钟）和篡改都不会启动；已处理的响应不会重复启动。此确认只适用于 `submit_confirmed_task`，不改变原 `submit_task` 的授权方式；两种工具的 `requestId` 独立。

### 客户端上传（实验）

在 `mcp-delegation.json` 加入 `"fileUploads": true` 后重启才启用，默认关闭。声明 `"io.modelcontextprotocol/files": { "upload": {} }` 的现代客户端才会看到 `stage_attachment`。它接收允许的 `workspaceId` 和一个 `x-mcp-file` 文件参数，返回 [Files 草案](https://github.com/modelcontextprotocol/experimental-ext-file-uploads/blob/main/specification/draft/file-uploads.md) 的 `upload_required`。客户端向同一认证 `/mcp` 下的目标 `PUT` 原始字节（按响应的请求头并带 MCP 凭证），再以新 JSON-RPC ID、完全相同的参数及 `requestState` 重试。禁止内联；单文件最多 1 MiB，暂存与已确认附件共 16 个名额，暂存 5 分钟，确认后附件保留 30 分钟或到进程退出。Fabric 校验长度和可选 SHA-256；上传目标不可覆盖，重试只能消费一次。凭证、状态和目标不会出现在工具结果正文中。

工具只返回 `attachmentId` 等元数据。Fabric 管理员可用 REST 管理员凭证从 `GET /api/mcp-attachments/<attachmentId>` 取回原始字节；MCP 凭证不能访问该接口。不会把文件写进工作区、自动传给 Harness 或执行。没有实现 MCP Files 的下载方向。本机协议可用不等于 Claude 生产连接器可用：[Claude 文件传输](https://claude.com/docs/connectors/building/files) 另要求连接器目录、获批域名和合格账号／组织配置。

**安全边界：** 这是受信的本机集成。此凭证可在列出的 Workspace 中启动真实编码 Agent，共享凭证的客户端可查询和取消彼此的派单；工作区许可列表约束可选目录，不是对本机 Runner 的文件系统沙箱。不要反向代理到公网，也不要把含敏感权限的 Runtime 加入许可列表。Fabric 服务须保持运行；连接断开不会取消已接收的任务，服务重启沿用现有的 Run 恢复语义，不承诺自动重放被中断的运行。

旧版的 runtimeIds 改为 harnesses，只保留原本应授权的 Harness，不扩大权限。submit_task 可选 harnessModel（精确模型 ID）；不传则由 Harness 决定。
