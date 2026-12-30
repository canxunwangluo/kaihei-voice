#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
umask 077

fail() { printf '%s\n' "$*" >&2; exit 1; }

ipv4() {
  local value=$1 octet
  local -a octets
  [[ $value =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || return 1
  IFS=. read -r -a octets <<< "$value"
  for octet in "${octets[@]}"; do
    [[ $octet == 0 || $octet != 0* ]] && (( 10#$octet <= 255 )) || return 1
  done
}

[[ $(uname -s) == Linux ]] || fail '请在运行 Docker Engine 的 Linux 服务器上执行。'
docker compose version >/dev/null 2>&1 || fail '请先安装 Docker Engine 和 Docker Compose 插件。'
docker info >/dev/null 2>&1 || fail '无法连接 Docker。请启动 Docker，并确认当前用户有权限使用它。'

if [[ -e .env ]]; then
  [[ $# == 0 ]] || fail '已存在 .env。保留现有配置。请用 bash deploy/install.sh 重新启动，或先手动编辑 .env。'
else
  [[ $# == 2 || $# == 3 ]] || fail '首次安装：bash deploy/install.sh voice.example.com 公网IPv4 [网卡IPv4]'
  domain=$1
  public_ip=$2
  local_ip=${3:-$public_ip}
  label='[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?'
  [[ ${#domain} -le 253 && $domain =~ ^($label\.)+$label$ && $domain =~ [a-zA-Z] ]] ||
    fail '请输入域名，例如 voice.example.com。'
  ipv4 "$public_ip" && ipv4 "$local_ip" || fail '公网 IP 和网卡 IP 必须是有效的 IPv4 地址。'
  command -v openssl >/dev/null || fail '请先安装 openssl，用于生成初始密码和密钥。'

  admin_password=$(openssl rand -hex 16)
  room_password=$(openssl rand -hex 12)
  livekit_secret=$(openssl rand -hex 32)
  turn_secret=$(openssl rand -hex 32)
  env_file=$(mktemp .env.XXXXXXXX)
  trap 'rm -f -- "$env_file"' EXIT
  cat > "$env_file" <<EOF
APP_PORT=3010
ADMIN_USERNAME=admin
ADMIN_PASSWORD=$admin_password
ROOM_INITIAL_NAME=开黑小队
ROOM_INITIAL_PASSWORD=$room_password
APP_ORIGINS=https://$domain
PUBLIC_IP=$public_ip
TURN_LOCAL_IP=$local_ip
TURN_REALM=$domain
LIVEKIT_API_KEY=voice_server
LIVEKIT_API_SECRET=$livekit_secret
LIVEKIT_PUBLIC_URL=wss://$domain/lk
STUN_URLS=stun:$domain:3478
TURN_URLS=turn:$domain:3478?transport=udp,turn:$domain:3478?transport=tcp
TURN_SECRET=$turn_secret
EOF
  ln -- "$env_file" .env || fail '无法创建 .env，请检查是否已经存在。'
  rm -- "$env_file"
  trap - EXIT
  printf '%s\n' '已生成 .env。请在服务器上打开该文件查看初始管理员和房间密码。'
fi

docker compose up -d --build --wait --wait-timeout 120
docker compose ps
printf '%s\n' '接下来配置 HTTPS 和 Nginx。宝塔用户请查看 docs/baota.md。'
