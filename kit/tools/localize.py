"""构建固定语言版本。添加对应的 locales/<标签>.json 翻译表即可构建其他语言。"""
# 翻译署名：抖音 小白科技杂物社 / BiliBili 小白151 / GitHub JackieZ123430
import copy
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
LOCALES = ROOT / 'kit/runtime/locales'


def normalize_language(language):
    """接受韩语和西语的区域标签，同时使用同一个翻译表和包标识。"""
    tag = language.lower().replace('_', '-')
    return 'ko' if tag in ('ko', 'ko-kr') else 'es' if tag in ('es', 'es-es') else language


def credit(language):
    """
    译者署名可显示在角落、设置行和入口注释中。仅该语言的构建包含 kit/localization/credit.<语言>.json，没有署名文件时返回 None。
    """
    path = ROOT / 'kit/localization' / ('credit.%s.json' % language)
    return json.loads(path.read_text(encoding='utf-8')) if language != 'en' and path.exists() else None


def credit_name(language):
    """返回译者署名的设置行标题，中文保留原 CN_CREDITS。"""
    return 'CN_CREDITS' if language == 'zh-CN' else language.split('-')[0].upper() + '_CREDITS'


def zh_credit():
    return credit('zh-CN')


def languages():
    return ['en'] + sorted(p.stem for p in LOCALES.glob('*.json') if p.stem != 'en')


def load_locale(language):
    if language not in languages():
        raise ValueError('Unknown language: ' + language)
    return {} if language == 'en' else json.loads((LOCALES / (language + '.json')).read_text(encoding='utf-8'))


def text(value, words):
    s = str(value)
    return words.get(s, s).replace(' (default)', ' ' + words.get('(default)', '(default)'))


def package_version(version, language):
    revisions = json.loads((Path(__file__).parent / 'locale-revisions.json').read_text(encoding='utf-8'))
    return version if language == 'en' else version + '-' + language.lower().replace('-', '.') + '.' + str(revisions.get(language, 1))


def localize_spec(spec, language):
    language = normalize_language(language)
    words = load_locale(language)
    s = copy.deepcopy(spec)
    if s.get('storeLanguage') != language:
        s['version'] = package_version(s['version'], language)
    s['title'] = text(s['title'], words)
    if 'description' in s:
        s['description'] = text(s['description'], words)
    for screen in s.get('screens', []):
        if 'title' in screen:
            screen['title'] = text(screen['title'], words)
        for button in screen.get('buttons', []):
            button[1] = text(button[1], words)
        for item in screen.get('items', []):
            if len(item) > 2 and isinstance(item[2], str):
                item[2] = text(item[2], words)
    for setting in s.get('settings', []):
        if setting.get('group'):
            setting['group'] = text(setting['group'], words)
        setting['label'] = text(setting['label'], words)
        for option in setting.get('options', []):
            option[1] = text(option[1], words)
    return s


def unicode_resources(ui, strings, language='en', prefix='SID_CN_STATIC_'):
    """翻译静态资源，为 Text 初值分配稳定的 Unicode StringId，采用前缀加编号。"""
    words = load_locale(language)
    counter = [0]

    def visit(obj):
        if isinstance(obj, dict):
            value = obj.get('value')
            if obj.get('type') == 'Text' and isinstance(value, str) and value:
                sid = prefix + '%04d' % counter[0]
                counter[0] += 1
                strings[sid] = value
                obj.update(value=sid, type='StringId')
            else:
                for item in obj.values():
                    visit(item)
        elif isinstance(obj, list):
            for item in obj:
                visit(item)

    visit(ui)
    for key in strings:
        strings[key] = text(strings[key], words)
        if credit(language) and key.endswith('_' + credit_name(language) + '_TITLE'):
            strings[key] = credit(language)['settingsTitle']
    for n in range(256):
        strings['SID_CN_DYNAMIC_%04d' % n] = ''
    if len(strings) > 1024:
        raise ValueError('HMI string bundle exceeds the verified 1024-resource budget')
