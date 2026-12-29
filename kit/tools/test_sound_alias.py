"""MGU Store may rename a second installation to iconix_sounds2."""
import json
from pathlib import Path
import shutil
import tempfile

import build


def test_alias():
    with tempfile.TemporaryDirectory(dir=build.ROOT) as tmp:
        alias = 'iconix_sounds2'
        folder = Path(tmp) / 'apps' / alias
        shutil.copytree(Path(build.APPS) / 'iconix_sounds', folder)
        manifest = folder / 'app.json'
        spec = json.loads(manifest.read_text(encoding='utf-8'))
        spec['id'] = alias
        manifest.write_text(json.dumps(spec), encoding='utf-8')
        old = build.APPS, build.DIST
        try:
            build.APPS, build.DIST = str(folder.parent), str(Path(tmp) / 'dist')
            build.build(alias, preview_only=True)
            kit = Path(build.DIST) / alias / 'source/javascript/kit'
            atlas = kit / 'fonts/cjk.json'
            assert atlas.is_file(), 'Chinese app alias falls back to Latin glyphs'
            glyphs = json.loads(atlas.read_text(encoding='utf-8'))['sizes'][0]['glyphs']
            for char in '动力四缸直六音量静音设置声浪':
                assert str(ord(char)) in glyphs, char
        finally:
            build.APPS, build.DIST = old


if __name__ == '__main__':
    test_alias()
