# 开黑语音

固定一个私人语音房间，管理员可管理多个频道。游客只需昵称和房间密码。Express 和 WebSocket 管理频道、用户及切换版本。P2P 使用 WebRTC Mesh，SFU 使用自建 LiveKit。两个模式共用麦克风和 coturn 临时凭证。

## 界面预览

![开黑语音大厅，左侧是语音频道，中间是成员列表，右侧是频道聊天](docs/images/room-preview.jpg)

## Docker 快速安装

在装好 Docker Engine 和 Compose 的 Linux 服务器上执行以下命令。用自己的域名、公网 IPv4 和网卡 IPv4 替换示例参数。公网 IPv4 直接绑定在网卡上时，可省略最后一个参数。

```bash
git clone https://github.com/canxunwangluo/kaihei-voice.git
cd kaihei-voice
bash deploy/install.sh voice.example.com 203.0.113.10 10.0.0.10
```

脚本生成 `.env` 和随机初始密码，再启动应用、LiveKit 和 coturn。用宝塔部署时，继续按 [宝塔安装及反代教程](docs/baota.md) 配置域名、HTTPS 和端口。自管 Nginx 可使用下方的 Linux 部署配置。

## 开发

需要 Node.js 24 和 pnpm。执行 `pnpm install`，设置下面的本地测试凭据，然后在两个终端分别运行 `pnpm dev:server` 和 `pnpm dev`。打开 `http://localhost:5173`，两个窗口即可测试 P2P。Vite 会代理 API 和 WebSocket。打开浏览器麦克风权限，两个窗口同用一台机器时建议戴耳机。

```dotenv
ADMIN_USERNAME=admin
ADMIN_PASSWORD=admin
ROOM_INITIAL_PASSWORD=local-guest-test-1234
```

干净安装默认管理员为 `admin / admin`。首次登录后必须设置至少 12 个字符的新密码，才能以管理员身份进入房间或管理频道。之后可在「管理 → 修改管理员密码」更新。

测试 SFU 可启动 LiveKit 开发实例。以下 Docker 命令将信令限制在本机，媒体端口供本机测试。Linux 可使用 host networking，Windows/macOS Docker Desktop 使用端口映射。

```sh
docker run --rm -p 127.0.0.1:7880:7880 -p 127.0.0.1:7881:7881 -p 127.0.0.1:7882:7882/udp livekit/livekit-server:v1.9.9 --dev --bind 0.0.0.0 --node-ip 127.0.0.1
```

开发时向 `.env` 追加以下配置并重启后端。若端口映射环境的 UDP 候选不可达，可在 Linux 主机用 Compose 测试。

```dotenv
APP_ORIGINS=http://localhost:5173,http://localhost:3000
LIVEKIT_INTERNAL_URL=http://127.0.0.1:7880
LIVEKIT_PUBLIC_URL=ws://localhost:7880
LIVEKIT_API_KEY=devkey
LIVEKIT_API_SECRET=secret
```

## 部署到 Linux

1. 在服务器安装 Docker Engine 和 Compose。上传项目后复制 `.env.example` 为 `.env`，替换域名、网卡 IP 和公网 IP。用两次 `openssl rand -hex 32` 分别生成 LiveKit 和 TURN 密钥，设置 `chmod 600 .env`。给管理员和访客分别设置唯一密码。生产配置默认监听应用 `3010`。
2. 运行 `docker compose up -d --build`。常驻服务包括静态站与 API 的 Node 容器、LiveKit 和 coturn。三个服务使用 Linux host networking。
3. 把 `deploy/kaihei-locations.conf` 安装成 `/etc/nginx/kaihei-locations.conf`。将 `deploy/nginx.conf` 放入 Nginx 的 HTTP 配置目录，换成自己的域名和证书路径。用 `nginx -t` 校验，再平滑重载。主站反代应用，`/lk/` 转发 LiveKit，`/signal` 转发业务 WebSocket。也可以给 LiveKit 使用单独子域名并更新 `LIVEKIT_PUBLIC_URL`。
4. 在云安全组和主机防火墙放行下表端口。确认 LiveKit 公网候选与公网 IP 一致，coturn relay 端口映射保持原端口。双重 NAT 环境需要从外部网络验收。
5. 用两个窗口加入同一房间，测试双向语音，再切到 SFU 并切回。跨不同网络重复测试，两个窗口的链接都使用 `?relay=1` 可强制 TURN 测试，参数放在 `#` 前。实测媒体状态可在 Chrome 的 `chrome://webrtc-internals` 查看。

| 端口 | 协议 | 作用 |
|---|---|---|
| 443 | TCP | HTTPS、业务和 LiveKit WebSocket |
| 80 | TCP | 可选的 HTTPS 跳转和 ACME |
| 7882 | UDP | 默认 LiveKit ICE/UDP Mux |
| 7881 | TCP | LiveKit ICE/TCP 回退 |
| 3478 | UDP、TCP | coturn STUN 和 TURN 客户端入口 |
| 49160–49259 | UDP | coturn relay 端口段 |
| 3010、7880 | TCP | 本机回环上的应用和 LiveKit 信令，交给 Nginx |

如果想使用 LiveKit UDP 端口段，可将 Compose 中的 `udp_port: 7882` 替换为 `port_range_start: 50000` 和 `port_range_end: 60000`，安全组相应开启 `50000–60000/UDP`。基础配置提供 TURN/UDP 和 TURN/TCP。只开放 HTTPS 的网络可能需要额外部署 TURN/TLS 并配置专用入口。云主机的公网 IP 如果经过 NAT，且实例无法回环访问该地址，需要在实际网络中确认同机 TURN 到 SFU 的候选连通性。

### 有公网 IP 证书的独立网关

若服务器已经有覆盖公网 IP 的可信证书，可用独立的 HTTPS `8443` 端口。设置 `APP_ORIGINS=https://公网IP:8443`、`LIVEKIT_PUBLIC_URL=wss://公网IP:8443/lk`，将 STUN/TURN 地址改为公网 IP，并在 `.env` 里设置 `LETSENCRYPT_DIR` 为现有证书目录。网关挂载该目录并使用 `live/公网IP/fullchain.pem` 和 `privkey.pem`。运行 `docker compose -f docker-compose.yml -f deploy/docker-compose.ip.yml up -d --build`，开放 `8443/TCP` 及表中的媒体端口。更新证书后重载网关。

## 行为和安全边界

- 永久房间的名称、bcrypt 密码哈希和频道列表写入 `room-data` Docker volume。备份时保留该卷。首次初始化后可以清除 `ROOM_INITIAL_PASSWORD`；后续在管理页面更新密码。不要使用 `docker compose down -v` 做日常更新。
- 管理员通过账号密码登录。公网发布前，在私有网络完成首次改密，或用 `ADMIN_PASSWORD` / 单引号包裹的 `ADMIN_PASSWORD_HASH` 配置强初始密码。网页修改后的密码哈希保存在数据卷中，优先于首次部署配置。改密码会撤销其他管理员登录，房间密码保持不变。
- 进房后点击「邀请」会显示形如 `https://voice.example.com/#p=房间密码` 的链接，点击「复制」可将链接写入剪贴板。好友打开后只填昵称即可加入。管理员保存或验证访客密码后，当前浏览器会记住密码，刷新后也能直接打开链接弹窗。其他浏览器首次分享需输入一次当前访客密码。链接本身包含访客密码，浏览器读取后会清理地址栏。更改房间密码会让旧密码和带旧密码的链接失效。已在线的成员可以继续当前会话。
- 邀请链接使用当前页面的域名、协议和端口。用自定义域名部署时，请配置 HTTPS、Nginx 的 `server_name` 以及 `APP_ORIGINS`。如果同时保留两个访问地址，`APP_ORIGINS` 中用逗号分隔。设置完用域名打开页面，再点「邀请」，就会复制域名链接。
- 加入接口验证密码并颁发随机房间会话。会话需要先通过 HTTPS 登录，随后通过 WSS 首条消息认证。信令发送者由后端会话绑定，客户端提交的目标只能是当前房间成员。
- 每个频道有自己的模式和聊天记录。配置 LiveKit 后，首次初始化的大厅和新建频道默认使用 SFU。未配置 LiveKit 的本地实例默认使用 P2P。已保存的频道模式在重启后保留。模式切换增加 epoch，浏览器丢弃旧版本信令，关闭旧连接并重用麦克风。P2P 满额为 6，SFU 上限为 64。SFU 踢人会换到新 epoch，原有 LiveKit token 无法访问新频道实例。知道共享密码的人仍可用新会话加入。
- 信令中断时会指数退避，并在两分钟内恢复身份。离线席位在窗口内保留。会话、在线成员和聊天历史保存在单进程内存中，服务重启会清除这些数据。房间和频道配置永久保存。
- 两种模式都使用 WebRTC DTLS-SRTP 传输加密。SFU 是逐跳传输加密，服务端终止媒体加密。业务信令和 LiveKit API 使用 TLS。
- 音量和说话提示使用 Web Audio。iOS 首次进入和恢复音频时需要用户手势。房间内的「语音设置」可换麦克风和扬声器、查看麦克风电平、本地回听或播放测试音。测试麦克风期间暂停对房间发声。若浏览器没有输出设备选择接口，请用操作系统设置切换扬声器。回听时请佩戴耳机。
- 麦克风输入增益作用于发送语音和本地测试。扬声器总音量作用于混合后的播放，单独成员的滑块设置独立保留。音量和提示音偏好保存在当前浏览器。
- 文字聊天走频道信令，每个频道保留最近 50 条，包含带秒数的进出记录。加入和离开默认播放不同的提示音，可在语音设置关闭。短暂重连不会重复提示。消息上限 500 字符，每个成员 10 秒最多发 5 条。
- 访客和管理员加入时获得随机头像，点击左下角自己的头像即可打开重换弹窗。头像使用自定义暖色肤色的 [DiceBear Adventurer](https://www.dicebear.com/styles/adventurer/)，原作者 Lisa Wischofsky，[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)。
- 成员列表把自己排在第一位，有人说话时头像会亮起绿色光圈。P2P 每秒读取你到每位队友的 WebRTC 往返延时，自己的行留空。SFU 每个成员的浏览器读取自己的 LiveKit 往返延时，由信令服务每秒同步。低于 80 ms 为绿色，80 到 150 ms 为黄色，高于 150 ms 为红色。连接建立前显示「连接中」，使用 TURN 时显示「中继」。网络 RTT 不包含编码、播放与抖动缓冲的时间。

## 验收命令

`pnpm check` 做 TypeScript 检查，`pnpm build` 生成生产产物，`pnpm start` 启动生产产物。以 localhost 生产构建为例，运行 `node tests/smoke.mjs`。需要本机 Chrome，或者用 `CHROME_PATH` 指定可执行文件。用 `SMOKE_ORIGIN` 指定地址，通过 `SMOKE_ADMIN_USERNAME`、`SMOKE_ADMIN_PASSWORD` 和 `SMOKE_ROOM_PASSWORD` 提供验收凭据。用 `SMOKE_SFU=1` 开启双向切换测试、`SMOKE_RELAY=1` 校验 TURN 候选。脚本使用两个隔离浏览器会话和模拟麦克风，检查双向 Opus 接收字节。

参考 [LiveKit 防火墙](https://docs.livekit.io/transport/self-hosting/ports-firewall/)、[LiveKit 传输加密与 E2EE](https://docs.livekit.io/transport/encryption/)、[coturn 配置](https://github.com/coturn/coturn/blob/master/docker/coturn/turnserver.conf)。

## 许可证

项目源码使用 [MIT 许可证](LICENSE)。第三方头像及依赖按各自的许可证提供，头像署名见 [第三方声明](public/third-party-notices.txt)。
