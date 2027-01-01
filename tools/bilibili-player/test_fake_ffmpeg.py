#!/usr/bin/env python3
"""测试用假 ffmpeg：不访问网络，按 daemon 传来的 -vf 参数生成纯色 I420 帧或静音 PCM。

仅在电脑上的 test_bilibili.js 集成测试中使用，不会安装到车机（component.json 不列出它）。
"""
import os
import re
import sys

args = sys.argv[1:]


def value(flag):
    for i, a in enumerate(args):
        if a == flag and i + 1 < len(args):
            return args[i + 1]
    return ''


vf = value('-vf')
fmt = value('-f')
url = ''
for i, a in enumerate(args):
    if a == '-i' and i + 1 < len(args):
        url = args[i + 1]

if 'fail' in url:
    sys.stderr.write('fake ffmpeg: simulated failure for %s\n' % url)
    sys.exit(1)

if 'needproxy' in url and not os.environ.get('http_proxy'):
    sys.stderr.write('fake ffmpeg: http_proxy is required for %s\n' % url)
    sys.exit(3)

out = sys.stdout.buffer
if fmt == 'rawvideo':
    m = re.search(r'scale=(\d+):(\d+)', vf)
    if not m:
        sys.stderr.write('fake ffmpeg: no scale in %r\n' % vf)
        sys.exit(2)
    w, h = int(m.group(1)), int(m.group(2))
    n = int(os.environ.get('FAKE_FRAMES', '30'))
    ysize, csize = w * h, w * h // 4
    for k in range(n):
        y = bytes([((k * 13) % 200) + 16])
        frame = y * ysize + bytes([128]) * (csize * 2)
        try:
            out.write(frame)
            out.flush()
        except (BrokenPipeError, OSError):
            break
elif fmt == 's16le':
    n = int(os.environ.get('FAKE_AUDIO_CHUNKS', '6'))
    for _ in range(n):
        try:
            out.write(b'\x00\x00' * 4096)
            out.flush()
        except (BrokenPipeError, OSError):
            break
sys.exit(0)
