# 宝塔面板安装开黑语音

在同一台 Linux 服务器上运行宝塔 Nginx、开黑语音、LiveKit 和 coturn。示例域名是 `voice.example.com`，公网 IPv4 是 `203.0.113.10`，服务器网卡 IPv4 是 `10.0.0.10`。操作时换成你自己的值。

## 1. 准备域名和运行环境

1. 在 DNS 管理中添加一条 A 记录，将域名指向服务器公网 IPv4。如果域名接入 Cloudflare，给这条记录选 **仅 DNS**，让 TURN 客户端能直连服务器。
2. 在宝塔软件商店安装 Nginx，准备 Docker Engine、Docker Compose 插件、Git 和 OpenSSL。打开宝塔终端，确认 `docker compose version` 和 `docker info` 能正常执行。 [Docker Compose 插件安装](https://docs.docker.com/compose/install/linux/)
3. 不确定云主机的网卡 IPv4 时，在终端运行 `ip route get 1.1.1.1`，取输出中 `src` 后的 IPv4。公网 IPv4 直接绑定在网卡上时，可以省略安装命令的最后一个参数。

## 2. 启动 Docker 服务

在宝塔终端执行：

```bash
git clone https://github.com/canxunwangluo/kaihei-voice.git /opt/kaihei-voice
cd /opt/kaihei-voice
bash deploy/install.sh voice.example.com 203.0.113.10 10.0.0.10
```

脚本会生成 `.env`，自动创建独立的管理员密码、房间密码和服务密钥，再启动三个容器。在宝塔文件管理中打开 `/opt/kaihei-voice/.env`，查看 `ADMIN_USERNAME`、`ADMIN_PASSWORD` 和 `ROOM_INITIAL_PASSWORD`。把这两个密码分别用于管理员登录和访客进房。

也可以在 [GitHub 仓库](https://github.com/canxunwangluo/kaihei-voice) 点击 **Code → Download ZIP**，用宝塔解压到服务器，进入包含 `docker-compose.yml` 的目录后执行同一条安装命令。已有 `.env` 的安装直接执行 `bash deploy/install.sh`，脚本会读取现有配置。

```bash
curl -fsS http://127.0.0.1:3010/api/health
```

看到 `{"ok":true}` 就可以配置反代。

## 3. 在宝塔配置反代和 HTTPS

1. 新建时，在 **网站 → 反向代理 → 添加反代** 输入 `voice.example.com`，目标选 URL 地址 **`http://127.0.0.1:3010`**，发送域名保留 **`$http_host`**。域名已建成网站时，直接编辑现有站点的配置。 [宝塔反向代理文档](https://docs.bt.cn/user-guide/site/reverse-proxy)
2. 在站点的 **SSL** 页面部署自己已有的证书，或申请 Let’s Encrypt 证书。HTTPS 验证正常后开启 **强制 HTTPS**。保留宝塔的证书和 ACME 验证配置。 [宝塔网站 SSL 文档](https://docs.bt.cn/user-guide/site/php/site-config/ssl)
3. 打开站点的 **配置文件**，在接收 HTTPS 的 `server { ... }` 内配置下方三条路由。如果根代理由「URL 代理」或站点内的「反向代理」生成，先关闭或移除那条根代理，再添加下方配置。一个 `server` 里只保留一条根代理。使用旧版宝塔空站点时，也移除接管 `.js`、`.css` 等前端文件请求的默认静态缓存规则。

```nginx
location / {
    proxy_pass http://127.0.0.1:3010;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
}

location = /signal {
    proxy_pass http://127.0.0.1:3010;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 75s;
    proxy_buffering off;
}

location ^~ /lk/ {
    access_log off;
    error_log /dev/null emerg;
    proxy_pass http://127.0.0.1:7880/;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 75s;
    proxy_buffering off;
}
```

`/signal` 是房间 WebSocket，`/lk/` 转发 LiveKit。保留 `7880/` 末尾的斜杠，让 Nginx 转发时去掉 `/lk/` 前缀。如果在 `.env` 自定义了 `APP_PORT`，同步替换两处 `3010`。保存后在宝塔 Nginx 管理中检查配置并重载。 [Nginx WebSocket 转发](https://nginx.org/en/docs/http/websocket.html)、[Nginx proxy_pass](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_pass)

## 4. 放行端口并测试

在云控制台安全组和服务器防火墙都放行下列入站端口。

| 端口 | 协议 | 用途 |
|---|---|---|
| 80 | TCP | HTTP 跳转和证书验证 |
| 443 | TCP | 网页、业务 WebSocket 和 LiveKit 信令 |
| 7881 | TCP | LiveKit 媒体 TCP 回退 |
| 7882 | UDP | LiveKit 媒体 |
| 3478 | TCP、UDP | STUN/TURN |
| 49160–49259 | UDP | TURN 中继 |

`3010` 和 `7880` 只供本机 Nginx 访问。

```bash
curl -fsS https://voice.example.com/api/health
curl -fsS https://voice.example.com/lk/
```

第一条应返回 `{"ok":true}`，第二条应返回 `OK`。然后用两个浏览器窗口进同一个频道，检查双向语音。用不同网络再测试一次，并在管理员面板切换 SFU 和 P2P。

| 遇到的问题 | 检查方法 |
|---|---|
| 首页返回 502 | 检查 `docker compose ps` 和本机 `3010/api/health` |
| 构建时出现 `EAI_AGAIN registry.npmjs.org` | 检查 Docker 构建环境能否解析并访问 npm 仓库。浏览器侧的反代配置不会影响这一步。 |
| 页面能开却进不了房 | 检查 `.env` 的 `APP_ORIGINS` 是否等于实际 HTTPS 地址，浏览器开发者工具中 `/signal` 是否握手成功 |
| SFU 一直连接中 | 检查 `/lk/`、`LIVEKIT_PUBLIC_URL=wss://你的域名/lk`，以及 7881/TCP 和 7882/UDP |
| 跨网络 P2P 无声 | 检查 TURN 入口和 UDP 中继段，以及 `TURN_LOCAL_IP` 是否为网卡 IPv4 |
| 更新后仍是旧界面 | 先更新服务器上的源码，再执行下面的更新命令 |

## 5. 更新现有安装

Git 克隆的安装使用：

```bash
cd /opt/kaihei-voice
git pull --ff-only
bash deploy/install.sh
```

从压缩包安装时，将新版源码覆盖到原目录，保留原有 `.env`，然后执行 `bash deploy/install.sh`。房间设置、频道和已修改的密码哈希保存在 `room-data` 数据卷。日常更新保留该卷，避免执行 `docker compose down -v`。应用重启时，在线成员需要重新进房。
