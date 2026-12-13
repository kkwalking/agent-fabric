# AgentFabric 多设备工作台方案

2026-12-12 · 设计提案，未实施。优先场景为 MacBook Air 操作 Mac mini，手机偶尔查看和审批。

**产品承诺**　同一账号下，所有获授权的设备都能看到每台主机的工作区和会话。在 Air 选择 mini 上的目录，mini 本机即使停在看板页，左栏也会自动出现这个空目录。发出第一条消息后，两端看到同一条会话、同一次运行。关掉 Air，mini 继续执行。回到 mini 能直接续聊。

把“同步”拆成三件可独立验证的事。

| 对象 | 谁保存 | 其他设备如何看到 |
| --- | --- | --- |
| 设备身份、在线状态、访问范围 | 账号设备目录与主机授权表 | 登录后发现，授权后自动订阅，设备改名不改 ID |
| 工作区、会话、运行状态 | 归属主机，例如 mini | 所有获授权设备订阅目录变更，当前会话按需订阅正文和运行事件 |
| 项目文件、原生会话、工具、模型凭据 | 归属主机 | 远程发命令，由该主机读写。文件不做跨机镜像，凭据不出主机 |

## 1. 为什么 mini 已执行，侧栏仍然空

前次双机核查中，mini 上有 code-insight 工作区、「介绍下当前项目」会话、Pi 原生记录和 125 条运行事件。Air 没有相同的本地运行记录。这说明该次执行落在 mini。下列路径解释了界面可能过期的原因，具体当时漏掉哪条通知没有抓包确认。以下 Fabric 引用基于当前工作区，含未提交改动。

- [普通侧栏](../packages/web/src/views/WorkspaceTaskList.tsx#L210) 同时读取任务和工作区，依赖 activeTaskId、模式变化和当前 window 的事件。第 244 行只对 inbox 订阅全局 SSE。[标题订阅](../packages/web/src/App.tsx) 无法覆盖空目录、删除、状态变化。Air 的 window 事件传不到 mini。
- [桌面连接](../packages/desktop/src/remote-window.js#L66) 探测摘要并另开远程窗口。[服务端摘要](../packages/server/src/app.ts#L1962) 最多 80 条且按任务组织，不能完整表示空工作区和历史会话。不能把探测频率调高当作目录同步。
- [看板](../packages/core/src/kanban.ts#L576) 只列启用了 board 的本地目录。普通会话出现后，看板仍可能为空。保留此边界，空态提供「从已有工作区启用看板」，不重复创建目录。

## 2. 目标交互

沿用 Fabric 的白底、紧凑树和原有输入框。参考截图中的设备分页、会话预览和输入区控件。截图二左栏选中 mini，输入区仍显示本机，这说明界面需要明确区分浏览范围和实际发送目标。

```text
新会话   看板                    介绍下当前项目     Mac mini · 运行中
工作区                    ＋     在 Mac mini 的 code-insight 中运行
[全部] [本机 Air] [mini ●]       …消息和工具步骤…
⌄ code-insight     mini
  ● 介绍下当前项目   刚刚         [Mac mini 🔒] [code-insight] [Pi · magpie/group/flash]
    正在读取项目结构              [继续这个会话…                           ↑]
› agent-fabric     Air           [权限] [推理强度（支持时）]      [停止]
```

1. 默认显示上次浏览范围。全部按主机分组，本机永远相对于当前设备。切换标签只过滤左栏，保留正在看的会话和草稿。新消息更新预览、时间、未读和审批角标，不抢焦点、不自动跳页。
2. mini 标签下点「＋」直接打开 mini 的目录选择器，显示主机名和绝对路径。全部下先选主机。只浏览主机允许的根目录，在主机解析真实路径、检查权限并去重。选好后立即保存，零会话也展示。手机默认仅选择已授权目录。
3. 在目录行点「新会话」继承主机和目录。全局新建在单机标签下继承该主机，全部下显式选目标。未发送草稿改主机要重新确认目录、附件和组合。已有会话锁定主机，切换侧栏不会把消息发去另一台电脑。
4. 显示「发送中 → mini 已接收 → 运行中 → 完成 / 待审批 / 失败」。断线时区分「确认中」和「已失败」。在 mini 本机看到「来自 Air」，可继续、停止或批准同一运行。手机显示同一状态，操作按权限裁剪。

## 3. 第一阶段 · 先让两个窗口看见同一次写入

**不依赖账号服务。** Air 已配对的远程窗口和 mini 本机窗口都读 mini 的服务。先用这两个客户端做验收，保留现有独立窗口。

1. 写入端统一通知。在 workspace、task、run 的持久化成功点发布目录变更，覆盖本地、远程、自动化和后台完成路径。创建、导入、改名、归档、恢复、删除、首条消息、标题生成、审批和运行终态都要覆盖。只在写成功后通知，失败不制造假记录。暂不按每个 token 发目录事件。
2. 给 [app.ts](../packages/server/src/app.ts#L1349) 增加独立轻量 SSE（提议 GET /api/catalog/stream），避免每个后台设备都收到工具正文。首帧 ready 携带 hostId、启动代次 epoch 和本进程递增 revision。后续 changed 仅含版本、对象类别和 ID，按访问范围过滤。首版不保存增量日志。
3. [Web](../packages/web/src/views/WorkspaceTaskList.tsx#L210) 在应用层每个主机共享一个订阅。先接流，再强制并行读工作区及任务列表，绕过 GET 缓存。合并约 150 ms 内的通知。请求在途时发生新变更就标脏并再取一次，旧响应不得覆盖新结果。两份数据一起替换，空目录独立保留。详情页同步失效 task、runs 和审批数据，发现新 run 后接入现有单次运行流。
4. 首次打开、重连、服务重启、电脑唤醒、权限变化都自动重取授权范围内的完整列表。心跳超时显示「连接中」，不把最后一次成功结果清空。重取失败可见并退避重试。目录 revision 只用于判断是否需要重取，不能当作运行流的 Last-Event-ID。
5. 规模增大后再按主机加分页快照与持久变化日志。写记录与变更序号需原子提交，删除携带删除事件，游标过期要求重新拉快照。新预览只在写入时生成，历史缺预览就仅显示标题。无历史回填、读取修复或全库复制。

## 4. Cindy 源码对照

浅克隆位置 [../cindy](../../cindy)，[研究快照 1710043](https://github.com/makecindy/cindy/tree/1710043abe1d5100a80b52ef52391a3c7a6db8a7/)，深度 1。以下为静态阅读，未运行 Cindy。截图显示 0.1.174，未核实与该提交完全一致。链接固定到所读版本。

| 环节 | Cindy 中能确认的行为 | Fabric 的取舍 |
| --- | --- | --- |
| 设备发现 | [readCurrentDeviceDirectory](https://github.com/makecindy/cindy/blob/1710043abe1d5100a80b52ef52391a3c7a6db8a7/apps/desktop/src/main/device-link/agentNetDeviceDirectory.ts#L168) 在异步读取前后校验 owner、路由及 AgentNet 选择，按策略读取设备目录，过滤拒绝的设备 | 学习账号隔离与过期响应处理，保留一套身份和授权模型 |
| 侧栏 | [selectedMachineStore](https://github.com/makecindy/cindy/blob/1710043abe1d5100a80b52ef52391a3c7a6db8a7/apps/desktop/src/renderer/features/device-link/selectedMachineStore.ts#L7) 有全部、本机和设备集合，选择按 owner 管理。[deviceChips](https://github.com/makecindy/cindy/blob/1710043abe1d5100a80b52ef52391a3c7a6db8a7/apps/desktop/src/renderer/features/cc-agent/sidebar/deviceChips.ts#L14) 限制内联数量并聚合会话状态 | 首版只做全部和单台，超出宽度折叠。离线、运行中、待审批用文字和图标区分 |
| 项目与会话 | [useDeviceLinkRemoteProjects](https://github.com/makecindy/cindy/blob/1710043abe1d5100a80b52ef52391a3c7a6db8a7/apps/desktop/src/renderer/features/device-link/useDeviceLinkRemoteProjects.ts#L568) 先订阅 sessions，再拉会话和最近目录，另有重订阅和周期核对。[列表读取](https://github.com/makecindy/cindy/blob/1710043abe1d5100a80b52ef52391a3c7a6db8a7/apps/desktop/src/renderer/features/device-link/refreshRemoteSessions.ts#L610) 按 deviceId 调用 sessions:list。[项目分组来源](https://github.com/makecindy/cindy/blob/1710043abe1d5100a80b52ef52391a3c7a6db8a7/apps/desktop/src/renderer/features/cc-agent/hooks/usePersistentRemoteProjects.ts#L6) 还读取每台设备的 recentWorkdirs，排除隐藏及不存在项 | 保留 Fabric 显式 Workspace 记录，单独同步空目录。目录暂时不可访问时标明原因，避免误判已删除 |
| 变更通知 | [远程会话创建](https://github.com/makecindy/cindy/blob/1710043abe1d5100a80b52ef52391a3c7a6db8a7/apps/desktop/src/main/maker-ipc/remoteSessionCreation.ts#L280) 有 broadcastCreated。[广播筛选](https://github.com/makecindy/cindy/blob/1710043abe1d5100a80b52ef52391a3c7a6db8a7/apps/desktop/src/main/device-link/broadcastTapCore.ts#L76) 只转发[允许的频道](https://github.com/makecindy/cindy/blob/1710043abe1d5100a80b52ef52391a3c7a6db8a7/packages/device-link/src/allowlist.ts#L468)，附带数据归属信息。[接收端](https://github.com/makecindy/cindy/blob/1710043abe1d5100a80b52ef52391a3c7a6db8a7/apps/desktop/src/renderer/features/device-link/useDeviceLinkRemoteProjects.ts#L1134) 收到目录变更后按设备重读 | 主机写入成功后同时通知本机窗口和获授权远端。用同一个列表更新流程，避免创建方独占刷新 |
| 历史与实时输出 | [historyViewDelta](https://github.com/makecindy/cindy/blob/1710043abe1d5100a80b52ef52391a3c7a6db8a7/apps/desktop/src/main/device-link/historyViewDelta.ts#L38) 按控制端及会话保存页面基线，以指纹复用未变部分，运行中项排除在稳定指纹之外 | 先用现有运行 SSE 和按需读取正文。大历史有实测瓶颈后再引入页面差量 |
| 新任务 | [handleRemoteProjectAdded](https://github.com/makecindy/cindy/blob/1710043abe1d5100a80b52ef52391a3c7a6db8a7/apps/desktop/src/renderer/features/cc-agent/NewMakerDraftRoute.tsx#L4056) 选设备目录后读取该机 capabilities、providers 和 defaults，将设备、路径和能力放进草稿 | 选择设备即更新可用组合。该函数只能证明草稿目标改变，无法证明空目录已在对端落库，Fabric 明确分开「选择路径」和「添加工作区」 |
| 模型组合 | [harnessChoicesOf](https://github.com/makecindy/cindy/blob/1710043abe1d5100a80b52ef52391a3c7a6db8a7/apps/desktop/src/renderer/components/new-chat/ModelHarnessPicker.tsx#L20) 锁定时只返回当前引擎，否则按推荐、协议匹配、其余候选排序 | 模型优先，Harness 可展开，展示可用理由，禁止静默切换 |
| 远程执行 | [startRemote](https://github.com/makecindy/cindy/blob/1710043abe1d5100a80b52ef52391a3c7a6db8a7/apps/desktop/src/main/remote-agent/controller/startRemote.ts#L824) 组织 RunClient 和 Poller，[重连](https://github.com/makecindy/cindy/blob/1710043abe1d5100a80b52ef52391a3c7a6db8a7/apps/desktop/src/main/remote-agent/controller/startRemote.ts#L1458) 有单独逻辑。[RemoteExecutor](https://github.com/makecindy/cindy/blob/1710043abe1d5100a80b52ef52391a3c7a6db8a7/apps/desktop/src/main/remote-agent/executor/executor.ts#L121) 持有工作区、权限门和 ShellSession | 借鉴命令、回执、重连和权限分层。首版坚持整个 Agent 归属 mini，不拆成 Air 运行 Harness、mini 只执行工具 |

**结论边界**　Cindy 的设备链接路径足以说明如何在一个窗口聚合多台设备的数据。它不能证明同账号会把全部数据库复制到云端，也不能据此断言每种远程 Agent 的状态都在执行工具的机器上。Fabric 的数据归属按本方案第一节明确约定。

## 5. 后续实施顺序

### P1 · 单窗口多主机

- 在 [桌面主进程](../packages/desktop/src/remote-window.js) 管理每台主机的连接、认证和订阅。复用现有直连与 Relay 通道，向本地可信 Web 界面提供有类型的列表、详情、命令和事件接口。只传数据，不把远程 HTML 加载进有本机 IPC 权限的页面。禁止任意 URL 代理、任意 IPC 和把配对密钥交给页面。
- 把 [api.ts](../packages/web/src/api.ts) 的请求、缓存、取消和事件源绑定到明确的 hostId。本机也有稳定 ID。路由、列表键、选中项、未读、草稿、附件、回执、游标统一使用 (accountId, hostId, entityId)，设备显示名和相同绝对路径均不能作为身份。账号、授权或主机变化时丢弃旧请求。后台只订阅索引，详情流只跟随打开的会话。
- 远程目录、会话、看板、运行和审批逐项接入。尚未接入的操作禁用并说明原因。全局设置标记「本机设置」，远程配置不可意外写到 Air。主机切换不再要求「返回本机」或弹出独立窗口。
- 已配对用户先获得单窗口体验。当前 [Tailscale 配对](desktop-remote.md) 只证明特定设备被授权访问某台主机。Air 能控制 mini 并不表示 mini 能浏览 Air，更不会自动让手机获得访问权。

### P2 · 真正的同账号设备目录

1. 增加可自托管的账号服务，使用 OIDC 登录，以 issuer + subject 确定账号。每台设备生成独立密钥，对设备注册挑战签名，私钥存系统安全存储。目录只保存账号、设备公钥、稳定 ID、名称、在线租约、协议能力和路由信息。Relay 负责转发，目录服务不接收项目路径、消息或模型密钥。
2. 首台可信设备建立账号设备组。新增设备登录后由已信任设备核对并批准一次。每台电脑可勾选「向我的可信设备共享工作区和会话」，只需开启一次，后续新目录和会话自动可见。主机验证签名、设备组成员资格和共享范围，默认查看与执行分权，手机单独授予查看、回复、审批。两台电脑互相浏览需要两端都开启共享。
3. 各端自动发现并并行订阅已授权主机。直连和中继使用相同的设备身份、端到端认证和访问规则。只有已开启且获授权的路由可用，显示当前连接方式。对手机扩展 [现有网关](../packages/server/src/remote/gateway.ts) 的受限目录与会话接口，不直接开放桌面全部 API。
4. 离线时已访问设备可读加密缓存的目录、标题和最近同步时间，默认不落盘正文。新设备从未连上离线主机时显示「等待首次同步」，不能发起执行。若要求新手机在 mini 关机时也读历史，另立端到端加密历史副本项目，明确密钥恢复、删除和保留期。首版不承诺这一能力。
5. 撤销设备后终止订阅、拒绝新命令、轮换授权并清除可达客户端缓存。离线客户端无法保证即时擦除，缓存密钥设置离线有效期。退出或切账号立即隔离缓存与在途回调。保留纯本机使用，无须为单机引入登录门槛。

### P3 · 模型、Harness 与远程运行

**最小安全约束随 P1 上线**，目标主机校验、发送去重、断线核对不能等到组合选择器完成。

- 由目标主机基于 [Harness 与模型接口](../packages/server/src/app.ts#L831) 生成可选组合。返回版本、providerId、modelId、harnessId、协议匹配情况、可用状态、不可用原因、推理档位、权限、附件和原生续聊能力。只返回展示所需信息。主机在提交前再次校验版本、目录授权和可执行性。
- [新会话](../packages/web/src/views/NewTask.tsx) 和 [续聊](../packages/web/src/views/TaskThread.tsx) 共用选择器。先选模型，再展开兼容 Harness。可用的工作区偏好优先，其次主机推荐和协议匹配。相同模型名按供应商区分。比如 mini 的 magpie/group/flash 可由 Pi 执行时显示「Pi · magpie/group/flash」。若 Air 装了另一引擎但 mini 没装，不将其列为可用项。组合失效返回 COMBINATION_UNAVAILABLE，保留草稿并提示重新选择。
- 遵循 [原生续聊边界](../packages/core/src/orchestrator.ts#L112)。已有原生会话绑定主机、工作区和 Harness。只有引擎明确支持时允许原会话切模型。跨 Harness 走显式 Handoff，预览传递内容后创建新会话。跨主机首版只允许在目标机另建会话。上下文压缩继续由 Harness 管理。
- 在 [现有发送确认](../packages/web/src/remote.tsx#L307) 上扩展。发送前持久保存最小待确认凭据，按账号、主机、来源设备和 requestId 查询。主机原子保存请求摘要、任务和运行标识，再由调度器领取。相同请求返回原回执，同键不同内容报 REQUEST_CONFLICT。断线先查回执，禁止自动换机或以新 ID 重发。主机意外退出且无法判定执行结果时标为待核实。
- 续聊附上 fromRunId，主机串行校验最新轮次。两端同时发送时只接受一个，另一端收到 STALE_RUN 后展示最新消息并保留草稿。停止和审批绑定 runId、具体审批 ID 和权限，重复操作返回当前结果。Air 退出只解除订阅，停止必须收到 mini 确认。

## 6. 验收与交付

以下指标是目标值，尚未实测。用两个客户端、隔离数据目录和可计数的测试 Harness 做自动化验证，最后只做一次 Air 与 mini 真机主流程。

| 阶段 | 操作 | 通过条件 |
| --- | --- | --- |
| P0 | mini 停在看板，Air 添加 mini 的空目录，然后发消息 | 正常局域网下从主机写成功到两端侧栏可见，目标 P95 ≤ 1 秒。无需聚焦、切页或刷新，看板不自动开通 |
| P0 | mini 本机回复、改名、删除，Air 断流后重连 | 两端最终一致，不复活删除项，旧请求无法覆盖新数据。第 81 条会话和空目录仍可查 |
| P1 | 两机同名目录，切标签时发送或延迟返回 | 不串草稿、不串列表，mini 仅一次执行，Air 无对应本地运行记录。关闭 Air 后 mini 继续 |
| P2 | 同账号第三台设备获准，随后撤销或切账号 | 在线主机目录自动出现，无需逐项添加。未授权设备收不到标题，撤销后旧连接无法继续读写 |
| P3 | 禁用 mini 上的 Pi、丢失回执、双端续聊、重复审批 | 无静默换机换模型、重复运行或重复审批。错误可见、草稿保留、回执可追踪 |

**建议首个交付只做 P0**，先用「mini 不操作也能看到 Air 新建的空目录和会话」确认根因已消除。P1 解决窗口切换，P2 才是同账号自动覆盖所有授权设备的完成点，P3 完善选择与控制。每阶段上线同步更新 README 和远程使用文档。
