#!/usr/bin/env python3
"""
为 kit/runtime/fonts 的字体补充德语变音字母、ß 和引号。
运行 python kit/tools/bake_german.py path/to/Ubuntu[wdth,wght].ttf，需要 Pillow，可从 fonts-ubuntu 获取字体。
保留原字形像素和位置，将新增字形放在 split 指定的行之后。GPU 渲染器复用原有纹理，为新增字形使用独立小纹理，见 fonts.js 的 pieces。生成结果随仓库提供，构建无需重新生成。
"""
import base64
import json
import os
import sys
import zlib

from PIL import Image, ImageDraw, ImageFont

FONTS = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'runtime', 'fonts')
NEW = 'ÄÖÜäöüß„“”‚‘’−à'
AXES = {'label': (85, 400), 'bold': (85, 700), 'num': (75, 500), 'light': (85, 300)}      # 字形宽度和字重与现有资源匹配。


def load(ttf, axes, size):
    f = ImageFont.truetype(ttf, size)
    f.set_variation_by_axes(list(axes))
    return f


def advance(ttf, axes, size, ch):
    # 没有 raqm 时 Pillow 会取整像素，因此按大字号测量。
    return load(ttf, axes, size * 32).getlength(ch) / 32.0


def glyph(font, ch):
    b = font.getbbox(ch, anchor='ls')
    w, h = b[2] - b[0], b[3] - b[1]
    im = Image.new('L', (w, h), 0)
    ImageDraw.Draw(im).text((-b[0], -b[1]), ch, font=font, fill=255, anchor='ls')
    return im, b


def main():
    ttf = sys.argv[1]
    for family, axes in AXES.items():
        p = os.path.join(FONTS, family + '.json')
        data = json.load(open(p, encoding='utf-8'))
        for s in data['sizes']:
            if str(ord('y')) not in s['glyphs']:
                continue                        # 该字库仅包含数字。
            size, W = s['size'], s['atlasW']
            H = s.get('split', s['atlasH'])
            alpha = zlib.decompress(base64.b64decode(s['alpha']))[:W * H]
            glyphs = {k: g for k, g in s['glyphs'].items() if g[1] < H}
            font = load(ttf, axes, size)
            old = Image.frombytes('L', (W, H), alpha)
            for ch in 'aAgW8':      # 检查字体和设置是否与现有资源匹配。
                x, y, w, h, ox, oy, adv = glyphs[str(ord(ch))]
                im, b = glyph(font, ch)
                same = im.size == (w, h) and (b[0], b[1]) == (ox, oy) and im.tobytes() == old.crop((x, y, x + w, y + h)).tobytes()
                off = abs(advance(ttf, axes, size, ch) - adv)
                if not same or off > 0.06:
                    print('  Achtung: %s %d %r weicht ab (Pixel gleich: %s, Breite %.3f)' % (family, size, ch, same, off))
            x, y, rowh, put = 0, H, 0, []
            for ch in NEW:
                im, b = glyph(font, ch)
                if x + im.width > W:
                    x, y, rowh = 0, y + rowh + 1, 0
                put.append((im, x, y))
                glyphs[str(ord(ch))] = [x, y, im.width, im.height, b[0], b[1], round(advance(ttf, axes, size, ch), 2)]
                x, rowh = x + im.width + 1, max(rowh, im.height)
            full = Image.new('L', (W, y + rowh + 1), 0)
            full.paste(old, (0, 0))
            for im, px, py in put:
                full.paste(im, (px, py))
            s.update({'split': H, 'atlasH': full.height, 'glyphs': glyphs, 'alpha': base64.b64encode(zlib.compress(full.tobytes(), 9)).decode()})
            print('%s %d: %d -> %d Zeilen' % (family, size, H, full.height))
        json.dump(data, open(p, 'w', encoding='utf-8', newline='\n'), separators=(',', ':'))


if __name__ == '__main__':
    main()
