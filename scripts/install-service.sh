#!/usr/bin/env sh
# 把 super-search 装成 systemd --user 常驻服务（Linux）。
# 用法：
#   sh scripts/install-service.sh          # 安装并启动
#   sh scripts/install-service.sh --remove # 停止并卸载
set -eu

# 不在 set -u 下直接引用 $USER：部分 CI / su / cron 环境没有它，会以
# unbound variable 中断在「其实已经装好了」之后
LINGER_USER=$(id -un)
REPO=$(cd "$(dirname "$0")/.." && pwd)
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT="$UNIT_DIR/super-search.service"

if [ "${1:-}" = "--remove" ]; then
  systemctl --user disable --now super-search.service 2>/dev/null || true
  rm -f "$UNIT"
  systemctl --user daemon-reload
  echo "removed: $UNIT"
  exit 0
fi

if [ ! -f "$REPO/dist/main.js" ]; then
  echo "dist/main.js 不存在，先跑 npm run build" >&2
  exit 1
fi

mkdir -p "$UNIT_DIR"
NODE_BIN=$(command -v node || true)
if [ -z "$NODE_BIN" ]; then
  echo "找不到 node，先安装 Node.js" >&2
  exit 1
fi
# 不用 sed 替换：路径里带 & 或 | 时 sed 的替换语义会把它吃掉，转义规则又随实现不同。
# 项目本来就要求有 node，直接用 split/join 做字面替换（@REPO@ 与 @NODE@ 两个占位）。
node -e 'const fs=require("fs");const [r,n,t,o]=process.argv.slice(1);fs.writeFileSync(o,fs.readFileSync(t,"utf8").split("@REPO@").join(r).split("@NODE@").join(n))' "$REPO" "$NODE_BIN" "$REPO/scripts/super-search.service" "$UNIT"

systemctl --user daemon-reload
systemctl --user enable super-search.service
# enable --now 对已在运行的 unit 是空操作：重装（换路径/换端口）后必须 restart
systemctl --user restart super-search.service

# Type=simple 下进程一 fork 出来 systemd 就认为 active；真正的失败（端口被占 /
# 配置非法）发生在 createApp 探活与 open-websearch waitReady 之后，最长要 30 秒。
# 所以按 /api/status 的 200/401 轮询，而不是 sleep 1 后看 is-active
CONFIG_PATH="${WEBSEARCH_CONFIG:-$HOME/.websearch/config.json}"
PORT=$(node -e 'const fs=require("fs");let port=8787;try{port=JSON.parse(fs.readFileSync(process.argv[1],"utf8")).server?.port||8787}catch{};process.stdout.write(String(port))' "$CONFIG_PATH")
probe_ok() {
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:$PORT/api/status" 2>/dev/null || true)
  [ "$code" = "200" ] || [ "$code" = "401" ]
}
ok=0
i=0
while [ "$i" -lt 30 ]; do
  if probe_ok; then ok=1; break; fi
  i=$((i + 1))
  sleep 1
done
if [ "$ok" -ne 1 ]; then
  echo "warn: 服务 30 秒内没有在端口 $PORT 上应答，看 journalctl --user -u super-search -n 50" >&2
  exit 1
fi

# user unit 在最后一个登录会话结束时会被停掉；enable-linger 才能做到真正的「常驻」
if ! loginctl enable-linger "$LINGER_USER" 2>/dev/null; then
  echo "warn: enable-linger 失败（可能需要管理员或 polkit 授权）；注销后服务可能停止" >&2
fi

echo "installed: $UNIT"
echo "status : systemctl --user status super-search"
echo "logs   : journalctl --user -u super-search -f"
echo "remove : sh scripts/install-service.sh --remove"
