# 个人账号服务与手机访问

账号服务面向单用户自托管，负责登录、设备目录、路由，并提供内置中继与手机网页。桌面直连也需要它来建立和验证设备信任，但直连时工作台流量不走中继。Mac mini 上的执行后台另行运行。使用 Node.js 24 或更新版本，在仓库根目录安装依赖。仅将可信 HTTPS 入口转发至服务的回环端口，包括 WebSocket 升级请求。反向代理应保留 Origin，禁止记录请求正文和认证头。首次登记只向自己的设备开放。服务运营者可以控制设备目录、分发手机网页和处理账号密码，请仅使用自己信任的部署。

0.2.0 不沿用旧的一次性配对、Tailscale 配对或旧账号文件。已有 Relay 域名可继续作为 HTTPS 入口，但要让反代指向配置了账号数据库的新服务，不能只照抄旧版中继的主机密钥部署步骤。本机工作区和会话不会移到账号服务上。

## macOS 常驻服务

```bash
npm run control:build
export FABRIC_ACCOUNT_EMAIL='owner@example.com'
export FABRIC_RELAY_ORIGIN='https://your-host.example.com'
export FABRIC_RELAY_PORT=18787
# 首次安装从标准输入读取密码，文件需仅本人可读
npm run control:install < /path/to/password-file
npm run control:status
curl -fsS http://127.0.0.1:18787/healthz
npm run control:backup
```

默认目录为 ~/Library/Application Support/AgentFabricControl，包含 control.db、logs 和 backups。LaunchAgent 名称为 com.agentfabric.control，用户登录后常驻，独立于桌面应用。更新时重新构建和安装，已有数据库自动备份。支持 control:start、control:stop、control:backup、control:restore 和 control:reset-password。

```bash
npm run control:restore -- /absolute/path/to/backup.db
npm run control:reset-password < /path/to/new-password-file
```

恢复和重置均会清空设备授权，需在受信任网络重新登记。不能恢复旧 JSON 账号文件。账号数据库包含密码校验值、设备公钥、设备类型（桌面或手机）、本机共享开关、路由和会话租约。妥善保管备份。切勿暴露本机工作台端口。

## Docker Compose

先执行 control:build，设置 FABRIC_RELAY_ORIGIN、FABRIC_ACCOUNT_EMAIL 和指向空目录的 FABRIC_CONTROL_DATA。设置 FABRIC_UID 和 FABRIC_GID，使容器可读构建产物、可写数据库目录。

```bash
docker compose -f deploy/compose/control.yaml run --rm -T -e FABRIC_ACCOUNT_EMAIL control node /app/provision.cjs < /path/to/password-file
docker compose -f deploy/compose/control.yaml up -d
```

只有首次初始化需要执行第一条命令。Compose 默认在宿主机绑定 `127.0.0.1:18787`（容器内为 8787），外部使用受信任的 HTTPS 反向代理。先检查 `curl -fsS http://127.0.0.1:18787/healthz`，再用部署的 HTTPS 地址登记桌面设备。

## 桌面与手机

[桌面登记与授权](desktop-remote.md)完成后，手机用浏览器打开同一 HTTPS 地址并登录同一账号。手机端与桌面端同等使用，不再区分只读、操作与停止或操作与审批等手机角色；可控制账号下所有开启了「允许同账号设备控制本机」的主机及其本地工作区。未开启该开关的设备显示为在线但不可执行任务。支持添加到主屏幕。手机页面需要支持 Ed25519 和 X25519 的安全上下文。设备私钥保存在当前浏览器的站点存储中，请勿使用公共设备。

手机 RPC 通过 X25519 派生密钥和 AES-GCM 加密。中继仍能看到连接时间、路由和流量大小。网页由服务提供，仍需要信任服务。Service Worker 只缓存应用静态文件。手机需联网读取正文及处理审批。浏览器另存按设备和主机隔离的加密索引，只含工作区名称、会话标题、状态和关联标识，离线最多展示 24 小时。密钥材料也位于同一浏览器，需保护设备和站点存储。退出、发现撤销或失去主机授权后清理对应索引。离线设备只有联网后才能收到撤销通知。

手机在前台通过同源 WebSocket 订阅目录变化。订阅使用 30 秒有效的一次性票据。只有已开启本机访问的主机变更会通知已登录手机，提示不含会话内容。手机合并短时间内的提示并重新请求主机。运行中仍会读取输出，回到前台和恢复连接时主动同步。

## 协议

桌面及手机用签名 POST 调用 /v1/auth/login、/v1/auth/refresh、/v1/auth/logout。账号更新使用 /v1/me、/v1/auth/password，设备操作使用 /v1/devices/revoke、/v1/devices/rename；登录同一账号的设备无需额外批准，修改密码会移除其他设备。刷新响应返回同一账号的已登录设备目录（含设备类型、共享开关、在线状态和地址等信息）。每次调用校验设备签名、时间窗口和唯一随机数。桌面和手机订阅 /v1/events 获取目录变更通知，重新获取签名快照。代理需允许 /host、/v1/events 和 /desktop/v1/ 下的 WebSocket 连接，以及 /rpc、/v1/ 下的 HTTPS 请求。
