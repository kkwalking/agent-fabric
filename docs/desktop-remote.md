# 在 MacBook 上打开 Mac mini 的工作台

MacBook 上打开的是 Agent Fabric 的一个独立窗口，窗口标题会显示远端主机名。工作区、看板、任务、原生会话、Agent 登录和执行都在 Mac mini 上，不会同步到 MacBook。关掉远程窗口或失去网络只会断开连接，不会停止主机已接受的任务。断线后，网络恢复时可重新打开原卡片或重新载入原窗口，不要重新创建同一个任务。

这是给自己信任的设备使用的，默认关闭。**配对的桌面 App 拥有主机本地工作台的权限。** 它能使用主机配置的登录和凭据、修改设置，也可以通过 Agent 访问主机文件。不要把配对码给其他人，也不要把它发到群聊、Issue 或日志里。第一版每个 Relay 接入一台桌面主机，每个主机配置配对一个桌面 App；手机浏览器可以用单独的[受限控制台](remote-access.md)。

## 第一步：启动自建 Relay

[按远程访问文档的第 1 步](remote-access.md#1-start-a-relay-you-control)启动新版 Relay，可用 Node 或 Docker。公网域名提供 HTTPS，并允许 WebSocket Upgrade。反向代理保留请求头（含 `Authorization` 和 `X-Fabric-Route`），不要记录认证头。只发布 Relay 的端口，**不要**把 Mac mini 的 Fabric HTTP 端口转发到公网。两端只需要连到该域名，不需要 Tailscale、VPN 或家庭路由器端口映射。

## 第二步：在 Mac mini 生成配对码

用含本功能的源码，在主机上安装依赖并构建 Web 页面。使用 macOS 自带的 OpenSSL，或确认 `openssl` 已在 PATH。把 Relay 配好时使用的**原始注册密钥**输入到环境变量（不是 Relay 上保存的 SHA-256）。例如，在支持 `read -s` 的 shell 中：

```sh
read -rs FABRIC_RELAY_HOST_KEY
export FABRIC_RELAY_HOST_KEY
npm run remote:invite -- https://relay.example.com "Mac mini"
unset FABRIC_RELAY_HOST_KEY
```

复制输出里 `af1.` 开头的整行。配对码 15 分钟内可首次使用，且只能绑定一个客户端。主机默认使用 `~/.fabric`；如果平时用 `AGENTFABRIC_DATA_DIR`，生成配对码时也保持一致。生成后启动或重启 Agent Fabric，让主机连接 Relay。可用 macOS App，也可在主机运行 `npm start`，后者须使用默认的 `127.0.0.1` 监听。Mac mini 保持唤醒，这个 Fabric 进程要持续运行。不要为了重新连接 MacBook 而重启正在跑任务的 Mac mini。

## 第三步：在 MacBook 配对和切换

安装含此功能的 macOS App。把配对码复制到 MacBook 剪贴板，在菜单栏选 **设备 → 从剪贴板配对…**，看清主机名称和 Relay 域名后确认。成功后打开标有「远程」的主机工作台。之后用 **设备 → 打开已配对的主机…** 进入远程工作台，或用 **设备 → 本机工作台** 返回这台 Mac。新建任务前可看窗口标题确认执行主机。远程窗口不调用 MacBook 的原生文件选择器，选择或填写的工作区路径是 Mac mini 上的路径。

公网 HTTPS/WSS 保护到 Relay 的传输；桌面与主机之间另有一层 TLS，主机证书指纹随配对码安全传递，连接时在桌面端校验。Relay 不终止这层 TLS，不能解读工作台流量，但仍可观察连接信息和阻断连接。MacBook 的配对凭据由系统钥匙串保护。从菜单「忘记配对」只删除本机凭据。要在主机撤销旧设备，删除主机数据目录下的 `desktop-relay.json`，或重新生成配对码（现有远程连接也会断开）；生成新码后重启 Fabric 才能接受新配对。
