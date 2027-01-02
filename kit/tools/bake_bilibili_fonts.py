#!/usr/bin/env python3
"""为 apps/bilibili 烘焙中文界面与标题字库。

项目的 kit/runtime/fonts/cjk.json 只有 429 个字，B 站视频标题里的常用字覆盖不到。
本脚本用 Noto Sans SC 把《现代汉语常用字表》常用字（2500 字）、ASCII、标点、日文假名、
西里尔字母和本应用源码/预览数据里出现的中文烘焙成单个 40px 图集，输出到
apps/bilibili/bilibili-cjk.json。
为什么是 40px：0.4 起界面内容区为 1600×380，通过 screens[].fullSrc 在 ID8 上按 1.8 倍映射到
2880×684（(764-80)/380），界面中文逻辑字号不超过 22（22×1.8≈39.6），与 40px 图集基本 1:1。
为什么是 Medium 500：Noto Sans SC 是可变字体，不设置字形轴时 Pillow 会用默认的 Thin(100)；
小字号的细笔画经过抗锯齿会变得发灰、发虚。Kit 默认 cjk 图集（模拟声浪等应用使用）是 Medium 500，
本脚本也固定 500，让哔哩哔哩与其它应用的笔画粗细和清晰度一致。字重也写进 cacheKey，
升级后车机会重新上传图集，不会继续使用旧的 Thin 图集。
字数从 3500 减到 2500 + 界面所需字符，避免较大的图集挤占 mgu-render 的全局共享字形纹理。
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
WEIGHT = 500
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
    try:
        font.set_variation_by_axes([WEIGHT])   # Noto Sans SC 可变字体：Thin(100) 是默认值，必须显式选 Medium。
    except Exception:
        pass                                    # 静态字体没有可变轴，沿用字体自带字重。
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
    cache_key = hashlib.md5(('bilibili-cjk|%d|w%d|' % (SIZE, WEIGHT) + ''.join(sorted(glyphs))).encode('utf-8')).hexdigest()[:16]
    data = {
        'family': 'cjk',
        'source': 'Noto Sans SC Medium 500 (OFL-1.1)',
        'weight': WEIGHT,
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
    print('glyphs=%d weight=%d atlas=%dx%d height=%d json=%.1f KiB missing=%d' % (
        len(glyphs), WEIGHT, ATLAS_W, atlas_h, atlas_h, os.path.getsize(OUT) / 1024.0, len(missing)))
    if missing:
        # Windows 控制台可能是 GBK；用转义形式输出，避免不可编码字符让脚本以非零状态退出。
        print('missing from font: ' + ''.join(missing[:80]).encode('unicode_escape').decode('ascii'))


if __name__ == '__main__':
    main()
