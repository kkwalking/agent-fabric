# 用执行主机上的 Harness 开始任务

在当前工作台选工作区与 Harness。桌面远程窗口连接到哪台主机，检测和执行就发生在哪台主机。在任务输入框选择主机检测到的 Harness；受支持的登录状态也在这里提示。用 `npm run cli -- harnesses` 可查看执行主机的检测结果。找到 CLI 不等于账号可用，也不等于该 Harness 支持每一种入口；例如 DSH 的看板使用 ACP，普通任务使用 headless 配置。

如果自动检测找不到 CLI，可在执行主机的数据目录（默认 `~/.fabric`）下的 `config.json` 修改对应的 `bin` 路径，保存后应用并重启。支持的配置键是 `opencode`、`pi`、`codex`、`dsh` 和 `claudeCode`。已有路径覆盖继续生效。

只选择主机报告的模型，也可以让 Harness 自己选默认。Pi 使用自己的登录和模型配置，Fabric 不再为任务生成供应商配置。模型可以由云订阅或本地模型服务提供，不要求推理也在同一台主机。续跑没选模型时保留原生会话的选择；换 Harness 必须先明确交接，不能把原生会话交给另一种 Harness。Fabric 自己生成 Handoff 摘要用的模型仍可独立配置。


## 在同一对话里换 Harness 和模型

从已有任务的输入框打开「选择 Harness＋模型」，搜索模型或按 Harness 筛选，每条候选直接标出模型和能运行它的 Harness。只列执行主机提供的组合。选择本身不会启动 Agent，也不会暂停进行中的回复。待生效的选择和消息草稿一样留在当前工作台，可以改选或撤销。发送时，如果只是同 Harness 换模型，能续跑就续原生会话；如果换了 Harness，发送即明确授权这次交接。上下文能直接带过去时不需要单独配置摘要模型；长历史需要生成 checkpoint 时才调用该模型。交接生成失败会保留草稿，只有用户确认后才使用降级摘要。

切回曾在该任务工作且仍可续跑的 Harness，会用该 Harness 自己的原生会话，并只交接自那次已完成运行之后的内容。不具备恢复条件时会完整交接到新会话；也可在选组合时明确选新会话。原生 Harness 已不能读取旧会话时，执行失败会显示在对话，不会自动再跑一遍。可用对话里的交接操作明确开启新会话。对话不变，历史的 Harness、模型与执行详情仍可查。全局 Runs 不再出现在菜单，底层 Run 及旧详情链接继续保留。

## 从旧版升级

- Runtime 增删启停已退役。任务用 harness（codex、claude-code、pi、opencode、dsh）和可选 harnessModel（主机报告的精确 ID）。工作区可保存这两个默认值。CLI 用 af harnesses 查看执行主机，af harnesses pi 查模型，af run --harness pi --model 选择模型。
- 不迁移或删除已有数据库记录。旧任务和输出仍可查阅，但旧 Runtime ID 不再映射为执行权限，也不会触发原生续跑。需要继续的旧任务，请明确选择新 Harness 并发起 Handoff，或新开任务。原生 Harness 中仍可独立找到它自己保存的会话。
- 在升级启用了 MCP 或手机浏览器 Relay 的主机前，手动把各自的 runtimeIds 改成 harnesses，只填仍应授权的 Harness；workspaceIds 不变。派单客户端改传 harness，并可选传 harnessModel。浏览器 Relay 需重新构建新版镜像，更新浏览器页面。桌面配对文件不用改。旧版 `remote-access.json` 或 `mcp-delegation.json` 里的字段无效会阻止 Fabric 启动，不只是关闭对应入口。
