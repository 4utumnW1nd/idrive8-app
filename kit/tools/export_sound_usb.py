"""Export only Sound Drive and its service as an offline MGU Store source."""
import json
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parents[2]
APP = 'apps/iconix_sounds'
SERVICE = 'tools/iconix-audiod'
PREFIX = 'mgu-repo/sound-drive-zh/'


def read(name):
    return json.loads((ROOT / name).read_text(encoding='utf-8'))


def export():
    repo = read('mgu-repo.json')
    repo['tools'] = [item for item in repo['tools'] if item['id'] == 'iconix-audiod']
    repo['tools'][0]['description'] = '模拟声浪所需的音频服务'
    build = repo['apps']['build']
    build['args'] = ['--language', 'zh-CN', '{id}']
    overrides = {'mgu-repo.json': repo}
    target = ROOT / 'dist/SoundDrive-ID8-zh-CN-USB.zip'
    target.parent.mkdir(exist_ok=True)
    with ZipFile(target, 'w', ZIP_DEFLATED) as out:
        for name, data in overrides.items():
            out.writestr(PREFIX + name, json.dumps(data, indent=2, ensure_ascii=False))
        for name in [APP, SERVICE, 'LICENSE'] + build['shared']:
            if name == build['sdk']:
                continue
            path = ROOT / name
            for src in sorted(path.rglob('*')) if path.is_dir() else [path]:
                rel = src.relative_to(ROOT).as_posix()
                if src.is_dir() or rel in overrides or '__pycache__' in src.parts:
                    continue
                data = src.read_bytes()
                if src.suffix in ('.py', '.js', '.sh', '.service'):
                    data = data.replace(b'\r\n', b'\n')
                out.writestr(PREFIX + rel, data)
    print(target)


if __name__ == '__main__':
    export()
