#!/usr/bin/env python3
"""为 apps/bilibili 烘焙中文界面与标题字库。

项目的 kit/runtime/fonts/cjk.json 只有 429 个字，B 站视频标题里的常用字覆盖不到。
本脚本用 Noto Sans SC 把《现代汉语常用字表》常用字（2500 字）、ASCII、标点、日文假名、
西里尔字母和本应用源码/预览数据里出现的中文烘焙成单个 40px 图集，输出到
apps/bilibili/bilibili-cjk.json。
为什么是 40px：iDrive 8 全屏布局把 1600×520 逻辑页放大约 1.319 倍（(764-80-48)/482）。
原厂 cjk 图集是 44px，模拟声浪因此清晰；初版用 32px，24 逻辑像素以上的中文都会被放大发虚。
40px 配合界面中文逻辑字号不超过 30（30×1.319≈39.6）全部是缩小采样；字数从 3500 减到
2500 + 界面所需字符，避免较大的图集挤占 mgu-render 的全局共享字形纹理。
build.py 只在构建 bilibili 应用时用它替换车机上的 cjk.json，其他应用继续使用原来的小字库。

依赖：Pillow；字体：work/NotoSansSC.ttf（可用 BILI_FONT 指定其他 Noto Sans SC 字体文件）。
用法：python kit/tools/bake_bilibili_fonts.py
"""
import base64
import hashlib
import json
import os
import sys
import zlib

from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
FONT = os.environ.get('BILI_FONT', os.path.join(ROOT, 'work', 'NotoSansSC.ttf'))
OUT = os.path.join(ROOT, 'apps', 'bilibili', 'bilibili-cjk.json')
CHARSET = os.path.join(ROOT, 'apps', 'bilibili', 'common2500.txt')
APPDIR = os.path.join(ROOT, 'apps', 'bilibili')
SIZE = 40
ATLAS_W = 1024
PUNCT = '·…—–“”‘’《》【】「」『』、。，！？：；（）～＋－％★☆♪▶◀→←↑↓•℃'


def collect():
    seen = set()

    def add(text):
        for ch in text:
            if ch in '\r\n\t':
                continue
            if ord(ch) >= 32:
                seen.add(ch)

    add(''.join(chr(c) for c in range(32, 127)))
    add(PUNCT)
    add(''.join(chr(c) for c in range(0x3040, 0x3100)))                      # 日文假名与日文标点。
    add('АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдеёжзийклмнопрстуфхцчшщъыьэюя')  # 西里尔字母（部分排行标题）。
    with open(CHARSET, encoding='utf-8') as f:
        add(f.read())
    for name in sorted(os.listdir(APPDIR)):
        if name in ('jpeg.js', 'bilibili-cjk.json'):
            continue      # 第三方解码器与生成的字库本身不是界面文案。
        if name.endswith(('.js', '.json')):
            with open(os.path.join(APPDIR, name), encoding='utf-8') as f:
                add(f.read())
    fixture = os.path.join(ROOT, 'kit', 'tools', 'bilibili-fixtures.json')
    if os.path.isfile(fixture):
        with open(fixture, encoding='utf-8') as f:
            add(f.read())
    return seen


def render(font, ch):
    try:
        bbox = font.getbbox(ch, anchor='ls')
        w, h = max(0, bbox[2] - bbox[0]), max(0, bbox[3] - bbox[1])
        adv = font.getlength(ch)
    except Exception:
        return None
    im = None
    data = b''
    if w and h:
        im = Image.new('L', (w, h), 0)
        ImageDraw.Draw(im).text((-bbox[0], -bbox[1]), ch, font=font, fill=255, anchor='ls')
        data = im.tobytes()
    return {'bbox': bbox, 'adv': adv, 'w': w, 'h': h, 'im': im, 'data': data}


def main():
    if not os.path.isfile(FONT):
        raise SystemExit('找不到字体文件: ' + FONT)
    font = ImageFont.truetype(FONT, SIZE)
    notdef = render(font, '\u0378')          # Noto Sans SC 未分配的码位，用来识别缺字。
    chars = sorted(collect())
    items, missing = [], []
    for ch in chars:
        g = render(font, ch)
        if g is None or (g['data'] and g['data'] == notdef['data'] and g['w'] == notdef['w'] and g['h'] == notdef['h']):
            missing.append(ch)
            continue
        items.append((ch, g))

    # 货架式排布：宽度固定 1024；每行高度为该行最高字形。
    x = y = row_h = 0
    placed = []
    for ch, g in items:
        if g['w'] and x + g['w'] > ATLAS_W:
            x, y, row_h = 0, y + row_h + 1, 0
        placed.append((ch, g, x, y))
        if g['w']:
            x += g['w'] + 1
            row_h = max(row_h, g['h'])
    atlas_h = y + row_h + 1
    atlas = Image.new('L', (ATLAS_W, atlas_h), 0)
    glyphs = {}
    for ch, g, px, py in placed:
        if g['im'] is not None:
            atlas.paste(g['im'], (px, py))
        glyphs[str(ord(ch))] = [px, py, g['w'], g['h'], int(g['bbox'][0]), int(g['bbox'][1]), round(g['adv'], 2)]

    ascent, descent = font.getmetrics()
    cache_key = hashlib.md5(('bilibili-cjk|%d|' % SIZE + ''.join(sorted(glyphs))).encode('utf-8')).hexdigest()[:16]
    data = {
        'family': 'cjk',
        'source': 'Noto Sans SC (OFL-1.1)',
        'cacheKey': cache_key,
        'sizes': [{
            'size': SIZE, 'ascent': ascent, 'descent': descent, 'atlasW': ATLAS_W, 'atlasH': atlas_h,
            'alpha': base64.b64encode(zlib.compress(atlas.tobytes(), 9)).decode('ascii'),
            'glyphs': glyphs,
        }],
    }
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(data, f, ensure_ascii=False, separators=(',', ':'))
    print('glyphs=%d atlas=%dx%d height=%d json=%.1f KiB missing=%d' % (
        len(glyphs), ATLAS_W, atlas_h, atlas_h, os.path.getsize(OUT) / 1024.0, len(missing)))
    if missing:
        # Windows 控制台可能是 GBK；用转义形式输出，避免不可编码字符让脚本以非零状态退出。
        print('missing from font: ' + ''.join(missing[:80]).encode('unicode_escape').decode('ascii'))


if __name__ == '__main__':
    main()
