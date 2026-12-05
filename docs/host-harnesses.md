# 用执行主机上的 Harness 开始任务

在当前工作台选工作区与 Harness。桌面远程窗口连接到哪台主机，检测和执行就发生在哪台主机。用「设置 → Harness」检查 CLI 路径及已支持的登录探测。找到 CLI 不等于账号可用，也不等于该 Harness 支持每一种入口；例如 DSH 的看板使用 ACP，普通任务使用 headless 配置。

只选择主机报告的模型，也可以让 Harness 自己选默认。Pi 使用自己的登录和模型配置，Fabric 不再为任务生成供应商配置。模型可以由云订阅或本地模型服务提供，不要求推理也在同一台主机。续跑没选模型时保留原生会话的选择；换 Harness 必须先明确交接，不能把原生会话交给另一种 Harness。Fabric 自己生成 Handoff 摘要用的模型仍可独立配置。

## 从旧版升级

- Runtime 增删启停已退役。任务用 harness（codex、claude-code、pi、opencode、dsh）和可选 harnessModel（主机报告的精确 ID）。工作区可保存这两个默认值。CLI 用 af harnesses 查看执行主机，af harnesses pi 查模型，af run --harness pi --model 选择模型。
- 不迁移或删除已有数据库记录。旧任务和输出仍可查阅，但旧 Runtime ID 不再映射为执行权限，也不会触发原生续跑。需要继续的旧任务，请明确选择新 Harness 并发起 Handoff，或新开任务。原生 Harness 中仍可独立找到它自己保存的会话。
- 在升级启用了 MCP 或手机浏览器 Relay 的主机前，手动把各自的 runtimeIds 改成 harnesses，只填仍应授权的 Harness；workspaceIds 不变。派单客户端改传 harness，并可选传 harnessModel。浏览器 Relay 需重新构建新版镜像，更新浏览器页面。桌面配对文件不用改。
