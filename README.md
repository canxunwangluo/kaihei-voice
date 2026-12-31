# 开黑语音

用浏览器开一个私人语音房。管理员可以创建多个频道，好友输入昵称和房间密码就能加入。

## 1. 界面截图

![开黑语音的频道列表、通话成员和聊天界面](docs/images/room-preview.jpg)

## 2. 功能

| 功能 | 说明 |
|---|---|
| 语音通话 | WebRTC + Opus。默认部署使用 LiveKit SFU，管理员可手动切换为最多 6 人的 P2P Mesh。切换时成员自动重连。 |
| 私人房间 | 房间长期保留。管理员可改房间名、管理频道、移出成员，以及分别修改管理员密码和房间密码。 |
| 邀请链接 | 点击「邀请」查看链接，再点「复制」。好友打开链接只需填写昵称。修改房间密码后，带旧密码的链接失效。 |
| 频道与聊天 | 左侧频道默认收起，点箭头查看在线成员。各频道独立聊天，支持加入及离开提示和提示音。 |
| 昵称与头像 | 点击自己的头像可修改昵称、随机换头像。当前浏览器会记住上次的选择。 |
| 语音设置 | 选择麦克风和扬声器、调节输入和输出音量、单独调节队友音量。支持电平测试、本地回听，以及关闭、标准和强力 RNNoise 降噪。 |
| 通话状态 | 说话时头像高亮。P2P 显示你到队友的往返延迟，SFU 显示成员到语音服务器的往返延迟。 |
| 连接与加密 | coturn 提供 STUN/TURN，WebRTC 使用 DTLS-SRTP 传输加密。SFU 采用逐段传输加密。 |

SFU 的实际通话人数取决于服务器公网出口和同时发言人数。多个频道共用服务器的出口带宽。

## 3. 安装方式

准备一台 Linux 服务器、一个指向服务器公网 IPv4 的域名，以及 Docker Engine 和 Docker Compose 插件。用 Git 获取项目，也可以在 GitHub 点击 **Code → Download ZIP**，把源码解压到服务器。

```bash
git clone https://github.com/canxunwangluo/kaihei-voice.git
cd kaihei-voice
```

### 方式 A：运行一键安装脚本

```bash
bash deploy/install.sh voice.example.com 203.0.113.10 10.0.0.10
```

按顺序替换域名、公网 IPv4 和网卡 IPv4。在云服务器上，可执行 `ip route get 1.1.1.1`，查看输出中 `src` 后的网卡 IPv4。公网 IP 直接绑定在网卡上时，可以省略最后一个参数。

脚本需要 OpenSSL，会自动生成 `.env`、管理员密码、房间密码和服务密钥，再通过 Docker Compose 启动应用、LiveKit 和 coturn。完成后，在服务器的 `.env` 中查看 `ADMIN_USERNAME`、`ADMIN_PASSWORD` 和 `ROOM_INITIAL_PASSWORD`。已有 `.env` 的安装直接执行 `bash deploy/install.sh` 会沿用现有配置。

### 方式 B：手动配置 Docker Compose

```bash
umask 077
test -e .env || cp .env.example .env
```

打开 `.env` 并替换下列配置。可以多次执行 `openssl rand -hex 32` 生成独立的密码和密钥。

| 配置 | 填写方法 |
|---|---|
| `APP_ORIGINS` | 网页的完整 HTTPS 地址，例如 `https://voice.example.com` |
| `LIVEKIT_PUBLIC_URL` | LiveKit 的公开 WebSocket 地址，例如 `wss://voice.example.com/lk` |
| `PUBLIC_IP` / `TURN_LOCAL_IP` | 服务器公网 IPv4 / 网卡 IPv4 |
| `TURN_REALM`、`STUN_URLS`、`TURN_URLS` | 把示例中的 `voice.example.com` 换成实际域名 |
| `ADMIN_PASSWORD` / `ROOM_INITIAL_PASSWORD` | 管理员登录密码 / 访客进房密码，分别设置 |
| `LIVEKIT_API_SECRET` / `TURN_SECRET` | 分别生成独立密钥 |

```bash
docker compose up -d --build
docker compose ps
curl -fsS http://127.0.0.1:3010/api/health
```

看到 `{"ok":true}` 后继续配置 HTTPS 和反代。如果把 `APP_PORT` 改成了其他端口，健康检查和反代目标也要一起修改。

## 4. HTTPS 与反向代理

宝塔用户可以照着 [宝塔安装与反向代理教程](docs/baota.md) 操作。自管 Nginx 或 OpenResty 时，可以使用 [站点模板](deploy/nginx.conf) 和 [代理规则](deploy/kaihei-locations.conf)，替换域名和证书路径，检查配置后重载。三个入口使用同一个域名。

| 请求路径 | 反代目标 | 说明 |
|---|---|---|
| `/` | `http://127.0.0.1:3010` | 网页和 API，传递原始 Host 和 HTTPS 协议头 |
| `/signal` | `http://127.0.0.1:3010` | 房间信令，启用 WebSocket 升级头 |
| `/lk/` | `http://127.0.0.1:7880/` | LiveKit 信令，启用 WebSocket 升级头。保留目标末尾的斜杠，使 Nginx 去掉 `/lk/` 前缀。 |

### 放行端口

在云安全组和服务器防火墙放行下列端口。`3010/TCP` 和 `7880/TCP` 留在本机，由 Nginx 访问。

| 端口 | 协议 | 用途 |
|---|---|---|
| 80、443 | TCP | HTTP 跳转、证书验证和 HTTPS |
| 7881 | TCP | LiveKit 媒体 TCP 回退 |
| 7882 | UDP | LiveKit 媒体 |
| 3478 | TCP、UDP | STUN/TURN |
| 49160–49259 | UDP | TURN 中继 |

### 验证和升级

```bash
curl -fsS https://voice.example.com/api/health
curl -fsS https://voice.example.com/lk/
```

依次返回 `{"ok":true}` 和 `OK` 后，用两个浏览器窗口进同一个频道测试双向语音。再用不同网络测试，确认公网媒体端口和 TURN 可用。

更新 Git 安装时，在服务器项目目录执行 `git pull --ff-only`，然后执行 `docker compose up -d --build`。从压缩包安装时，先把新版源码更新到原目录。保留 `.env` 和 `room-data` 数据卷，后者存放房间、频道和密码哈希。日常升级避免执行 `docker compose down -v`。

源码采用 [MIT 许可证](LICENSE)。头像及音频处理组件的署名和许可证见 [第三方声明](public/third-party-notices.txt)。
