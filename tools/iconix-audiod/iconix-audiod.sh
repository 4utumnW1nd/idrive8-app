#!/bin/sh
# 使用车机自带的 Node 启动模拟声浪音频服务。
# 兼容 BusyBox sh，文件须使用 LF 换行。
DIR="$(cd "$(dirname "$0")" && pwd)"

NODE="$(command -v node 2>/dev/null)"
if [ -z "$NODE" ]; then
  for c in /usr/bin/node /bin/node /usr/local/bin/node /opt/node/bin/node /opt/*/bin/node /var/opt/*/current/node; do
    if [ -x "$c" ]; then NODE="$c"; break; fi
  done
fi
if [ -z "$NODE" ]; then
  echo "iconix-audiod: kein node gefunden" >&2
  exit 1
fi

exec "$NODE" "$DIR/iconix-audiod.js" "$@"
