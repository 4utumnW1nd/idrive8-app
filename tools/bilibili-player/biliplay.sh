#!/bin/sh
# 用 mgu-python 启动 bilibili-player。兼容 BusyBox sh，文件必须使用 LF 换行。
DIR="$(cd "$(dirname "$0")" && pwd)"

PY=""
for c in /var/opt/mgu-python/current/bin/python3 /var/opt/mgu-python/current/bin/python3.12 /usr/bin/python3 /usr/bin/python3.12; do
  if [ -x "$c" ]; then PY="$c"; break; fi
done
if [ -z "$PY" ]; then
  PY="$(command -v python3 2>/dev/null)"
fi
if [ -z "$PY" ]; then
  echo "bilibili-player: python3 not found (install mgu-python)" >&2
  exit 1
fi

FFMPEG="${BILIPLAY_FFMPEG:-$DIR/ffmpeg}"
if [ ! -x "$FFMPEG" ] && command -v ffmpeg >/dev/null 2>&1; then
  FFMPEG="$(command -v ffmpeg)"
fi

exec "$PY" "$DIR/biliplay.py" \
  --socket "${BILIPLAY_SOCKET:-/run/bilibili-player/ctl.sock}" \
  --frame "${BILIPLAY_FRAME:-/dev/shm/mgu-video-bili}" \
  --ffmpeg "$FFMPEG" \
  --alsa "$DIR/alsa_play.py" \
  --status "${BILIPLAY_STATUS:-/tmp/bilibili-player.json}"
