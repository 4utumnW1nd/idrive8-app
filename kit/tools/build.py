#!/usr/bin/env python3
"""
读取 apps/<id>/app.json 和 main.js，构建可安装的 MGU App Kit 应用。
运行 python3 kit/tools/build.py 构建全部应用，可追加应用 ID 单独构建。
dist/ 下输出 <id>@<版本>.mgu 安装包、供平台预装的 npm 格式 .tgz、以及供检查的 <id>/ 构建目录。
根据 app.json 的 screens 和 settings 生成 RHMI 所需的 application.xml 和 uiDescription.json，使用 BMW 应用在当前固件上支持的控件模板。
"""
import gzip, json, os, re, shutil, sys, tarfile, tempfile, uuid
from xml.sax.saxutils import escape
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pack_data  # noqa: E402
from localize import unicode_resources, localize_spec, load_locale, languages, credit, credit_name, normalize_language

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
KIT = os.path.join(ROOT, 'kit')
APPS = os.path.join(ROOT, 'apps')
DIST = os.path.join(ROOT, 'dist')
SDK = os.path.join(ROOT, 'oap-sdk')
NS = uuid.UUID('6b1d3a52-8f0e-4c4b-9a77-0d0c4d4e5f10')

LANGS = ['ar_AE', 'cs_CZ', 'da_DK', 'de_DE', 'el_GR', 'en_GB', 'en_US', 'es_ES', 'fi_FI', 'fr_FR', 'he_IL',
         'hu_HU', 'id_ID', 'it_IT', 'ja_JP', 'ko_KR', 'nb_NO', 'nl_NL', 'no_NO', 'pl_PL', 'pt_BR', 'pt_PT',
         'ro_RO', 'ru_RU', 'sk_SK', 'sl_SI', 'sv_SE', 'th_TH', 'tr_TR', 'uk_UA', 'vi_VN', 'zh_CN', 'zh_TW']

NATIVE = ['certmgr', 'codings', 'ecu', 'nare_logging', 'necemapaths', 'personalization',
          'smrf-native-cpp', 'someip', 'wscpp-client']

# 所有 OAP 应用都需要声明的平台代理，采用 BMW 应用的配置。
PLATFORM_PROXIES = {
    "de.bmw.infotainment.hmi.entrypoint.EntryPoint": "*",
    "de.bmw.infotainment.hmi.entrypoint.EntryPointManager": "*",
    "de.bmw.infotainment.hmi.remote.RemoteHmi": "*",
    "de.bmw.infotainment.hmi.remote.RemoteHmiApplication": "*",
    "de.bmw.infotainment.hmi.resourcemanagement.ResourceBundle": "*",
    "de.bmw.infotainment.hmi.resourcemanagement.ResourceManager": "*",
    "de.bmw.infotainment.hmi.resourcemanagement.StringBundle": "*",
    "de.bmw.infotainment.hmi.usecasemanagement.UseCaseInstance": "*",
    "de.bmw.infotainment.hmi.usecasemanagement.UseCaseProvider": "*",
    "de.bmw.infotainment.hmi.usecasemanagement.UseCaseRegistry": {
        "attributes": {"useCaseIds": "r"}, "broadcasts": ["registryUpdate"], "instances": "*", "methods": ["getProvider"]},
    "de.bmw.infotainment.lifecycle.lifecycle.Lifecycle": {"attributes": {"powerStateDetailed": "rs"}, "instances": "Front"},
    "de.bmw.infotainment.personalization.SessionManager": "*",
    "de.bmw.infotainment.personalization.UserAccount": {
        "attributes": {"firstName": "rs", "gcid": "rs", "id": "r", "name": "rs", "type": "r"},
        "broadcasts": ["requestUpdateConnectedDriveCredentials"], "instances": "*"},
    "de.bmw.infotainment.dataprivacy.privacysettings.PrivacySettings": {
        "attributes": {"allSettings": "rs"}, "instances": "1",
        "methods": ["addOrUpdateSetting", "setDynamicAvailable", "setDynamicEnable"]},
    "de.bmw.infotainment.telematic.oap.AppBookmarks": {"instances": ["${userId}"], "methods": ["registerBookmark"]},
    "de.bmw.infotainment.telematic.oap.PrivateEntryPoint": {
        "instances": ["${userId}"], "methods": ["registerEntryPoint", "unregisterEntryPoint", "setSelected", "setAvailability"]},
    "de.bmw.infotainment.telematic.oap.WakeUpOnDemand": {"instances": ["${userId}"], "methods": ["registerParticipant", "unregisterParticipant"]},
    "de.bmw.infotainment.telematic.oap.WodControl": {"instances": "${userId}", "methods": ["offerService", "stopOfferingService"]},
    "de.bmw.infotainment.telematic.oapcontroller.OAPController": "*",
    # iDrive 8 的 MainApp-21 版 oap-sdk 使用这些接口创建 RHMI、资源和应用入口。若 someipInterfaces 缺配置就会停止（问题 #152）。两代车机的清单均有这些接口，MGU Store 也使用它们。
    "de.bmw.infotainment.hmi.entrypoint2.EntryPoint2": "*",
    "de.bmw.infotainment.hmi.entrypoint2.EntryPointManager2": "*",
    "de.bmw.infotainment.hmi.remote2.RemoteHmi2": "*",
    "de.bmw.infotainment.hmi.remote2.RemoteHmiApplication2": "*",
    "de.bmw.infotainment.hmi.resourcemanagement2.ResourceManager2": "*",
    "de.bmw.infotainment.hmi.resourcemanagement2.ResourceBundle2": "*",
    "de.bmw.infotainment.hmi.resourcemanagement2.StringBundle2": "*",
    "de.bmw.infotainment.hmi.usecasemanagement.UseCaseContext": "*",
    "de.bmw.infotainment.telematic.oap.PrivateEntryPoint2": {"instances": ["${userId}"], "methods": ["genericMethod"]},
    "de.bmw.infotainment.telematic.provisioning.Provisioning": {
        "broadcasts": ["provisioningDataJSON"], "instances": "1", "methods": ["getValueJSON", "setFilterForProvisioningData"]},
    "de.bmw.infotainment.vehicle.Vehicle": {"attributes": {"statusNewCurrentUnitsStatusExt": "rs"}, "instances": "1"},
    "de.bmw.infrastructure.EnvironmentalInformation": {"attributes": {"UnitBN2020": "rs"}, "instances": "1"},
    "org.genivi.nodestatemanager.Consumer": {
        "broadcasts": ["ShutdownEvents", "SessionStateChanged"], "instances": "NSMConsumer",
        "methods": ["LifecycleRequestComplete", "RegisterShutdownClient", "UnRegisterShutdownClient"]},
}
PLATFORM_SERVICES = {
    "de.bmw.infotainment.telematic.oap.AppStatus": {"instances": ["${userId}"]},
    "de.bmw.infotainment.telematic.oap.TriggersControl": {"instances": ["${userId}"]},
}

# RhmiConstants 属性编号：Enabled=1、Visible=2、Focusable=3、ParentState=9。
WIDGETS = {
    'graphic':   ('label', 'LT_Label_1Graphic_Scalable', {2: 1, 3: 0}),
    # Focusable=3 让 HMI 上报焦点变化，Kit 用它高亮窄按钮栏中的项目。
    'barbutton': ('button', 'LT_Button_1Row_Laptimer', {3: 3}),
    'header':    ('label', 'LT_Label_Header_1Row', {2: 1, 3: 0}),
    'text':      ('label', 'LT_Label_1Row', {2: 1, 3: 0}),
    'text3':     ('label', 'LT_Label_3Row_1TextDyn', {2: 1, 3: 0}),
    # 菜单行跟随 BMW smartinterior 配置，Visible=1、Focusable=2。
    'button':    ('button', 'LT_Button_1Row', {2: 1, 3: 2}),
    'iconbutton': ('button', 'LT_Button_1Row_1IconLeft', {2: 1, 3: 2}),
    'twocol':    ('button', 'LT_Button_1Row_2Col7030_2Text', {2: 1, 3: 2}),
    # 设置信息分为全宽的两行，标签在上、值在下，参考 BMW 泊车应用的 LT_State_Wide，避免 70/30 单行两列截断文字。
    'tworow':    ('button', 'LT_Button_2Row_2Text', {2: 1, 3: 2}),
    'checkbox':  ('checkBox', 'LT_CheckBox_1Row', {2: 1, 3: 2}),
    'scroll':    ('label', 'LT_ScrollLabel_UnlimitedRow_TextDyn', {2: 1, 3: 1}),
    'laptimer':  ('label', 'LT_Label_Laptimer', {3: 0}),
}

# iDrive 8 采用 MGU Store 已验证的 Hmi8 控件。LT_State_Wide_List 为列表页，LT_Button_MediaEntry_1Row 为按钮，字段包括 PrimaryText 和 FrequencyText。LT_ScrollLabel 显示文本，图像用无 widget 的标签。每个按钮是列表行，页面无原生按钮栏。
STATE8 = 'LT_State_Wide_List'
BUTTON8 = ('button', 'LT_Button_MediaEntry_1Row', {2: 1, 3: 3})
LABEL8 = ('label', 'LT_ScrollLabel', {2: 1, 3: 0})
WIDGETS8 = dict({k: LABEL8 for k in ('header', 'text', 'text3', 'scroll', 'laptimer')},
                **{k: BUTTON8 for k in ('barbutton', 'button', 'iconbutton', 'twocol', 'tworow', 'checkbox')},
                graphic=('label', None, {2: 1, 3: 0}))
# iDrive 8 首个页面的隐藏标签供运行时识别，以选择正确的单元格名。
HMI8_MARK = 'KIT_HMI_ID8'
HMI8_MARK_ID = 990      # 标记编号在 build_ui 为状态、组和组件共用的编号范围之外。
# 将 iDrive 7 字段映射到 iDrive 8，kit/runtime/mgu.js 按同一规则处理运行时写入。
CELLS8 = {'Text': 'PrimaryText', 'Text1stRow': 'PrimaryText', 'Text1stCol': 'PrimaryText',
          'Text2ndRow': 'FrequencyText', 'Text2ndCol': 'FrequencyText'}


def row8(row, button):
    """将 iDrive 7 行转换成 iDrive 8 行。按钮使用 LT_Button_MediaEntry_1Row 的单元格，标签保留 Text。"""
    if not button:
        return {k: v for k, v in row.items() if k != 'Graphic'}
    out = {CELLS8.get(k, k): v for k, v in row.items()}
    out.setdefault('PrimaryText', {'value': '', 'type': 'Text'})
    second = 'FrequencyText' in out
    out.setdefault('FrequencyText', {'value': '', 'type': 'Text'})
    out.update({'FrequencyVisible': {'value': second, 'type': 'Bool'}, 'IconVisible': {'value': False, 'type': 'Bool'},
                'ProgressVisible': {'value': False, 'type': 'Bool'}, 'IsPlaying': {'value': False, 'type': 'Bool'}})
    return out


def u(app, what):
    return str(uuid.uuid5(NS, app + ':' + what))


class Ids:
    def __init__(self):
        self.n = 0

    def __call__(self):
        self.n += 1
        return self.n


def sid(app, key):
    return 'SID_' + re.sub(r'[^A-Z0-9]+', '_', (app + '_' + key).upper()).strip('_')


def hmi_text(s):
    """保留 Unicode，打包前由 unicode_resources 将这些单元格转成 StringId。"""
    return str(s)


def setting_options(s):
    """
    返回选择或数字设置的选项值与标签，顺序与下拉行一致。单独的数字按原值显示，不追加单位。
    """
    if s['type'] == 'choice':
        values, labels = [o[0] for o in s['options']], [o[1] for o in s['options']]
    else:
        steps = s.get('steps') or []
        unit = (' ' + s['unit']) if s.get('unit') else ''
        named = s.get('labels') or {}
        # unitBy 和 units 的行为见 kit/runtime/sheet.js。HMI 选项固定，在这里列出各单位的取值，例如 215 kW / 288 hp / 292 PS。
        alts = [u for u in (s.get('units') or {}).values()] if s.get('unitBy') else []
        def text(v):
            if alts and isinstance(v, (int, float)):
                return ' / '.join([('%g' % v) + unit] + ['%d %s' % (int(v * u.get('mul', 1) + u.get('add', 0) + 0.5), u['unit']) for u in alts])
            return ('%g' % v) + unit
        values, labels = list(steps), [named.get('%g' % v, text(v)) for v in steps]
    if s.get('markDefault'):
        labels = [lb + ' (default)' if v == s.get('default') else lb for v, lb in zip(values, labels)]
    return values, labels



def fetch_assets(adir, assets):
    """app.json 的 assets 指定不纳入 Git 的大文件。下载后按 SHA-256 校验并缓存。"""
    import hashlib, io, urllib.request, zipfile
    sha = lambda b: hashlib.sha256(b).hexdigest()
    for a in assets:
        dst = os.path.join(adir, a['file'])
        if os.path.exists(dst) and sha(open(dst, 'rb').read()) == a['sha256']:
            continue
        print('  fetching %s from %s' % (a['file'], a['url']))
        data = urllib.request.urlopen(a['url'], timeout=300).read()
        if a.get('zipSha256') and sha(data) != a['zipSha256']:
            sys.exit('%s: download does not match its SHA-256' % a['url'])
        if a.get('zipMember'):
            data = zipfile.ZipFile(io.BytesIO(data)).read(a['zipMember'])
        if sha(data) != a['sha256']:
            sys.exit('%s: file does not match its SHA-256' % a['file'])
        open(dst, 'wb').write(data)


def build_ui(spec, language='en', hmi='ID7'):
    """
    将 screens 和 settings 转换为指定 ID7 或 ID8 的 XML、界面描述、字符串、页面元数据，两种 HMI 使用相同 ID 和名称。
    """
    id8 = hmi == 'ID8'
    app = spec['id']
    nid = Ids()
    strings = {sid(app, 'TITLE'): spec['title']}
    xml = ['<?xml version="1.0" encoding="UTF-8"?>', '<application>']
    ui = {'schemaVersion': '1.3.0', 'containers': {}}
    screens = list(spec.get('screens', []))
    # menu 页如果设置 settings=true，则由它显示设置，不需要独立设置页。
    if spec.get('settings') and not any(sc.get('settings') is True for sc in screens):
        screens.append({'name': 'SETTINGS', 'kind': 'settings', 'title': 'Settings'})
    state_ids = {}
    for scr in screens:
        state_ids[scr['name']] = None
    main_id = None

    def comp(kind, name, rows=None, extra_props=None, cells=None):
        ctype, widget, props = (WIDGETS8 if id8 else WIDGETS)[kind]
        cid = nid()
        p = dict(props)
        p.update(extra_props or {})
        if id8 and rows is not None:
            rows = [row8(r, ctype == 'button') for r in rows]
        x = [f'            <component id="{cid}" type="{ctype}"' + (f' widget="{widget}">' if widget else '>')]
        x += [f'                <property id="{k}" value="{v}"/>' for k, v in p.items()]
        x.append('            </component>')
        c = {'type': ctype, 'name': name}
        pj = {}
        if 2 in p: pj['Visible'] = {'value': p[2], 'type': 'UInt'}
        if 3 in p: pj['Focusable'] = {'value': p[3], 'type': 'UInt'}
        if pj: c['properties'] = pj
        if rows is not None: c['rows'] = rows
        if cells is not None: c['cells'] = cells
        return cid, x, c

    def text_row(key, text, cell='Text'):
        s = sid(app, key)
        strings[s] = text
        return {cell: {'value': s, 'type': 'StringId'}}

    def settings_items(items):
        for s in spec['settings']:
            if s.get('hidden'):
                continue
            name = 'SET_' + s['key'].upper()
            if s['type'] == 'bool':
                row = text_row('SET_' + s['key'], s['label'])
                if id8:     # iDrive 8 用一行显示标题和开关状态，值由应用更新。
                    row = {'Text1stRow': row['Text'], 'Text2ndRow': {'value': '', 'type': 'Text'}}
                items.append(comp('checkbox', name, rows=[row]))
            elif s['type'] in ('choice', 'number'):
                # 按 BMW 泊车应用的设置使用下拉框。每个候选值为 ItemText，HeaderText 为设置名，SelectedItem 由 mgu.js 更新。
                values, labels = setting_options(s)
                if id8:
                    items.append(comp('tworow', name, rows=[{'Text1stRow': {'value': hmi_text(s['label']), 'type': 'Text'},
                                                            'Text2ndRow': {'value': '', 'type': 'Text'}}]))
                    continue
                did = nid()
                items.append((did, [f'            <component id="{did}" type="dropDownMenu"/>'], {
                    'type': 'dropDownMenu', 'name': name,
                    'rows': [{'ItemText': {'value': hmi_text(lb), 'type': 'Text'}} for lb in labels],
                    'cells': {'HeaderText': {'value': hmi_text(s['label']), 'type': 'Text'},
                              'SelectedItem': {'value': values.index(s['default']) if s['default'] in values else 0, 'type': 'UInt'}},
                }))
            else:
                strings[sid(app, 'SET_' + s['key'])] = s['label']
                items.append(comp('tworow', name, rows=[{'Text1stRow': {'value': s['label'], 'type': 'Text'},
                                                        'Text2ndRow': {'value': '', 'type': 'Text'}}]))
        # 仅在有署名文件的翻译包中显示译者署名，标题由 localize.py 保留。
        if credit(language):
            name = credit_name(language)
            credit_title, credit_link = sid(app, name + '_TITLE'), sid(app, name + '_LINK')
            strings[credit_title], strings[credit_link] = credit(language)['settingsTitle'], credit(language)['settingsLink']
            items.append(comp('tworow', name, rows=[{
                'Text1stRow': {'value': credit_title, 'type': 'StringId'},
                'Text2ndRow': {'value': credit_link, 'type': 'StringId'},
            }]))
        # 最后一行是项目署名。
        repo_title, repo_link = sid(app, 'REPO_CREDITS_TITLE'), sid(app, 'REPO_CREDITS_LINK')
        strings[repo_title] = 'iDrive 7 custom apps'
        strings[repo_link] = 'GitHub cauliflowermossgrape · github.com/cauliflowermossgrape/idrive7-apps'
        items.append(comp('tworow', 'REPO_CREDITS', rows=[{
            'Text1stRow': {'value': repo_title, 'type': 'StringId'},
            'Text2ndRow': {'value': repo_link, 'type': 'StringId'},
        }]))

    for scr in screens:
        cid = nid()
        state_ids[scr['name']] = cid
        kind = scr.get('kind', 'list')
        # canvas 使用 M Laptimer 的页面模板。菜单使用 BMW 可点击列表模板，普通 LT_State_Wide 只能显示一段文字。设置和带设置的应用菜单使用全宽状态。
        widget = 'LT_State_Laptimer' if kind == 'canvas' else 'LT_State_Wide' if kind in ('settings', 'menu') else 'LT_State_Regular_ContentHidden'
        if id8:
            widget = STATE8
        cont = {'type': 'state', 'name': scr['name'], 'components': {}}
        x = [f'    <container id="{cid}" type="state" widget="{widget}">']
        # iDrive 8 不设置 ParentState。Hmi8 拒绝父状态自己还有父状态的描述，BACK 也会同时关闭父子状态。
        if main_id is not None and scr.get('parent', True) and not id8:
            x.append(f'        <property id="9" value="{main_id}"/>')
            cont['properties'] = {'ParentState': {'value': main_id, 'type': 'UInt'}}
        groups = []
        if kind == 'canvas':
            items = []
            gid, gx, gc = comp('graphic', scr.get('graphic', scr['name'] + '_GFX'), rows=[{'Graphic': {'value': '', 'type': 'Text'}}])
            items.append((gid, gx, gc))
            groups.append(('List', items))
            bar = []
            for b in scr.get('buttons', []):
                bid, bx, bc = comp('barbutton', b[0], rows=[text_row(b[0], b[1])])
                bar.append((bid, bx, bc))
            if bar and id8:
                items += bar
                nid()           # 保留 iDrive 7 的按钮组编号，使后续控件编号在两代界面一致。
            elif bar:
                groups.append(('Bar', bar))
        elif kind == 'settings':
            items = []
            settings_items(items)
            groups.append(('List', items))
        else:   # 列表与菜单按 items 添加组件，菜单在组件之后添加设置。
            items = []
            for it in scr.get('items', []):
                kindi, name = it[0], it[1]
                label = it[2] if len(it) > 2 else ''
                if kindi == 'twocol':
                    rows = [{'Text1stCol': {'value': label, 'type': 'Text'}, 'Text2ndCol': {'value': '', 'type': 'Text'}}]
                elif kindi in ('graphic',):
                    rows = [{'Graphic': {'value': '', 'type': 'Text'}}]
                elif kindi == 'laptimer':
                    rows = [{}]
                else:
                    rows = [text_row(name, label)] if label else [{'Text': {'value': '', 'type': 'Text'}}]
                items.append(comp(kindi, name, rows=rows))
            if kind == 'menu' and scr.get('settings'):
                settings_items(items)
            groups.append(('List', items))
        if id8 and main_id is None:
            mid = HMI8_MARK_ID
            groups[0][1].append((mid, [f'            <component id="{mid}" type="label" widget="LT_ScrollLabel">',
                                       '                <property id="2" value="0"/>', '                <property id="3" value="0"/>',
                                       '            </component>'],
                                 {'type': 'label', 'name': HMI8_MARK, 'properties': {'Visible': {'value': 0, 'type': 'UInt'},
                                  'Focusable': {'value': 0, 'type': 'UInt'}}, 'rows': [{'Text': {'value': '', 'type': 'Text'}}]}))
        tid = nid()
        groups.append(('Titlebar', [(tid, [f'            <component id="{tid}" type="title"/>'],
                                     {'type': 'title', 'name': scr['name'] + '_TITLE', 'rows': [text_row(scr['name'] + '_TITLE', scr.get('title', spec['title']))]})]))
        for gname, items in groups:
            gid = nid()
            x.append(f'        <layoutGroup id="{gid}" name="{gname}">')
            if gname != 'Titlebar':
                x.append('            <property id="3" value="1"/>')
            for (ccid, cx, cc) in items:
                x += cx
                cont['components'][str(ccid)] = cc
            x.append('        </layoutGroup>')
        x.append('    </container>')
        xml += x
        ui['containers'][str(cid)] = cont
        if main_id is None:
            main_id = cid
    xml.append('</application>')
    return '\n'.join(xml) + '\n', ui, strings, state_ids


def manifest_for(spec):
    proxies = dict(PLATFORM_PROXIES)
    for iface, fields in spec.get('signals', {}).items():
        inst = fields.pop('_instances', '1') if isinstance(fields, dict) else '1'
        entry = {'instances': inst}
        if isinstance(fields, dict):
            attrs = {k: v for k, v in fields.items() if not k.startswith('_')}
            meths = fields.get('_methods')
            evts = fields.get('_broadcasts')
            if attrs: entry['attributes'] = attrs
            if meths: entry['methods'] = meths
            if evts: entry['broadcasts'] = evts
        else:
            entry = '*'
        proxies[iface] = entry
    return {'proxies': proxies, 'services': PLATFORM_SERVICES}


# BMW 安装器在 iDrive 7 用此接口清单验证应用的 SOME/IP 清单。商店在车机上构建时可读取，电脑构建时没有清单就保留原声明。
UNIT_CATALOG = os.environ.get('MGU_SOMEIP_CATALOG', '/etc/oap/someip/someip-interfaces.json')


def fit_to_unit(manifest, spec, catalog=None):
    """
    就地移除当前固件接口目录不包含的字段、方法、广播或实例，防止 BMW 生成器因单项不符拒绝整个应用，见问题 #145。
    对字段分别根据 getter、notifier、setter 保留 r、s、w，没有剩余权限则移除字段。接口完全缺失时，仅自动移除 app.json 标有 _optional 的接口，其余由商店或安装器处理。无成员或实例的接口也移除。
    返回缺失项及对应功能影响，写入 kit/missing-interfaces.json。无目录时返回空字典。
    """
    path = catalog or UNIT_CATALOG
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, encoding='utf-8') as f:
            db = json.load(f)
        have, instance_ids = db.get('interfaces'), db.get('instanceIDs')
    except (OSError, ValueError, AttributeError):
        return {}
    if not isinstance(have, dict) or not have:
        return {}
    if not isinstance(instance_ids, dict):
        instance_ids = None
    signals = spec.get('signals', {})
    reason = {i: f.get('_optional') for i, f in signals.items() if isinstance(f, dict) and f.get('_optional')}
    proxies = manifest['proxies']
    missing = {}

    def names(x):
        if isinstance(x, dict):
            return set(x)
        return {e.get('name') for e in (x or []) if isinstance(e, dict)}

    for iface in list(signals):
        entry = proxies.get(iface)
        if entry is None:
            continue
        unit = have.get(iface)
        if not isinstance(unit, dict):
            if iface in reason:
                del proxies[iface]
                missing[iface] = reason[iface]
            continue
        if not isinstance(entry, dict):
            continue
        gone = []
        # 以名称查找实例，跳过 * 与应用自身的 ${userId}。
        inst = entry.get('instances')
        if instance_ids is not None and inst not in (None, '*'):
            known_inst = instance_ids.get(iface)
            asked = inst if isinstance(inst, list) else [inst]
            lost = [n for n in asked if '${' not in str(n) and not (isinstance(known_inst, dict) and known_inst.get(str(n)))]
            if lost:
                gone += ['instance ' + str(n) for n in lost]
                keep = [n for n in asked if n not in lost]
                if not keep:
                    del proxies[iface]
                    missing[iface + ': ' + ', '.join(gone)] = reason.get(iface) or 'these signals'
                    continue
                entry['instances'] = keep if isinstance(inst, list) else keep[0]
        # r、s、w 分别要求字段有 getter、notifier、setter。
        attrs = entry.get('attributes')
        if isinstance(attrs, dict):
            fields = unit.get('fields') if isinstance(unit.get('fields'), dict) else {}
            for n, mode in list(attrs.items()):
                f = fields.get(n)
                if not isinstance(f, dict) or not isinstance(mode, str):
                    continue
                left = ''.join(c for c in mode if {'r': 'getter', 's': 'notifier', 'w': 'setter'}.get(c, '') in f or c not in 'rsw')
                if left != mode:
                    gone.append('%s (%s)' % (n, ''.join(c for c in mode if c not in left)))
                    if left:
                        attrs[n] = left
                    else:
                        del attrs[n]
            if not attrs:
                del entry['attributes']
        for key, part in (('attributes', 'fields'), ('methods', 'methods'), ('broadcasts', 'events')):
            asked = entry.get(key)
            if not asked:
                continue
            known = names(unit.get(part))
            lost = [n for n in asked if n not in known]
            if not lost:
                continue
            gone += lost
            if isinstance(asked, dict):
                entry[key] = {n: v for n, v in asked.items() if n in known}
            else:
                entry[key] = [n for n in asked if n in known]
            if not entry[key]:
                del entry[key]
        if gone:
            missing[iface + ': ' + ', '.join(gone)] = reason.get(iface) or 'these signals'
            if not any(entry.get(k) for k in ('attributes', 'methods', 'broadcasts')):
                del proxies[iface]
    return missing


def make_icon(spec, out):
    src = os.path.join(APPS, spec['id'], 'icon.png')
    if os.path.exists(src):
        shutil.copy(src, out)
        return
    # 用 Kit 的 Node 画布渲染图标，无需其他工具。
    os.system(f'node "{os.path.join(HERE, "make_icon.js")}" "{spec.get("iconGlyph", spec["title"][:2])}" "{out}"')


WIDGET_COMPONENT_ID = 501


def build_start_widget(spec, app_id, icon_src, out, pkg_out=None):
    """
    将 app.json 的 startWidget 构建为已安装格式的 rhmiDataStartWidget/。
    若传 pkg_out，则同时在 source/ 中构建包内的 application.json、uiDescriptions 和 variantGroups。MainApp AppManagement 通过 rhmiDataStartWidget 配置与 mergeVariants 安装，允许 MGU Store 从 .tgz 安装组件。2026-11-03 在 G05 上验证组件出现在主页列表。deploy/mgu-app-install.sh 仍可从 .mgu 复制安装格式。
    布局参考当前固件的 BMW 行车记录仪、天气和新闻。容器中的 startWidget 通过 Widget 字段指定 HMI 布局。MainApp 自动读取，应用在运行时给各个 spawn 写入内容，见 kit/runtime/mgu.js。
    """
    sw = spec['startWidget']
    name = sw.get('name', spec['title'])
    comp = app_id.upper() + '_WIDGET'
    sid_name = sid(app_id, 'WIDGET_NAME')
    icon = app_id + '_widget_icon.png'
    wuuid = u(app_id, 'start-widget')
    shutil.rmtree(out, ignore_errors=True)
    for d in ('uiDescription', 'strings', 'resources'):
        os.makedirs(os.path.join(out, d))
    app_json = {'schemaVersion': '1.3.0', 'application': {
        'uuid': wuuid, 'type': 'StartWidget', 'name': app_id + '_widget', 'vendor': spec.get('vendor', 'custom'),
        'version': '1.0', 'defaultLanguage': 'en_GB',
        'stringBundleUuid': u(app_id, 'sw-strings'), 'resourceBundleUuid': u(app_id, 'sw-resources'), 'entryPoints': [],
        'entryPointsStringBundleUuid': u(app_id, 'sw-ep-strings'), 'entryPointsResourceBundleUuid': u(app_id, 'sw-ep-resources'),
        'externalDialogStringBundleUuid': u(app_id, 'sw-ed-strings'),
        'bookmarkUuidPool': [u(app_id, 'sw-bookmarks'), 1, 2, 3, 4, 5, 6, 7]}}
    json.dump(app_json, open(os.path.join(out, 'application.json'), 'w', encoding='utf-8', newline='\n'), separators=(',', ':'))
    xml = ('<?xml version="1.0" encoding="UTF-8"?>\n<application>\n'
           '    <container id="500" type="logical">\n        <layoutGroup id="502">\n'
           f'            <component id="{WIDGET_COMPONENT_ID}" type="startWidget">\n'
           f'                <property id="7" value="{wuuid}"/>\n'
           '            </component>\n        </layoutGroup>\n    </container>\n</application>\n')
    open(os.path.join(out, 'uiDescription', 'application.xml'), 'w', encoding='utf-8', newline='\n').write(xml)
    ui = {'schemaVersion': '1.3.0', 'containers': {'500': {'type': 'logical', 'name': 'startWidgetLogical', 'components': {
        str(WIDGET_COMPONENT_ID): {'type': 'startWidget', 'name': comp,
                                   'properties': {'UUID': {'value': wuuid, 'type': 'Text'}},
                                   'cells': {'Widget': {'value': sw.get('layout', 'LT_Table_OnlineApps_DriveRecorderWidget'), 'type': 'Text'},
                                             'SelectionName': {'value': sid_name, 'type': 'StringId'},
                                             'SelectionIcon': {'value': icon, 'type': 'ResourceId'}}}}}}}
    json.dump(ui, open(os.path.join(out, 'uiDescription', 'uiDescription.json'), 'w', encoding='utf-8', newline='\n'), indent=1)
    for lang in LANGS:
        json.dump({sid_name: name}, open(os.path.join(out, 'strings', lang + '.json'), 'w', encoding='utf-8', newline='\n'), ensure_ascii=False)
    shutil.copy(icon_src, os.path.join(out, 'resources', icon))
    if pkg_out:
        shutil.rmtree(pkg_out, ignore_errors=True)
        os.makedirs(os.path.join(pkg_out, 'uiDescriptions', 'ID7'))
        os.makedirs(os.path.join(pkg_out, 'variantGroups', 'Common', 'texts'))
        os.makedirs(os.path.join(pkg_out, 'variantGroups', 'Common', 'images'))
        a = app_json['application']
        pj = {'schemaVersion': app_json['schemaVersion'], 'application': {k: a[k] for k in (
            'uuid', 'type', 'name', 'vendor', 'version', 'defaultLanguage', 'stringBundleUuid', 'resourceBundleUuid', 'entryPoints')}}
        pj['application']['uiDescriptions'] = [{'applicationFilePath': './uiDescriptions/ID7/application.xml',
                                                'uiDescriptionFilePath': './uiDescriptions/ID7/uiDescription.json', 'hmi': ['ID7']}]
        pj['application']['variantGroups'] = [{'stringsPath': './variantGroups/Common/texts',
                                               'resourcesPath': './variantGroups/Common/images', 'hmi': ['ID7'], 'brands': ['BMW']}]
        json.dump(pj, open(os.path.join(pkg_out, 'application.json'), 'w', encoding='utf-8', newline='\n'), indent=2)
        open(os.path.join(pkg_out, 'uiDescriptions', 'ID7', 'application.xml'), 'w', encoding='utf-8', newline='\n').write(xml)
        json.dump(ui, open(os.path.join(pkg_out, 'uiDescriptions', 'ID7', 'uiDescription.json'), 'w', encoding='utf-8', newline='\n'), indent=1)
        for lang in LANGS:
            json.dump({sid_name: name}, open(os.path.join(pkg_out, 'variantGroups', 'Common', 'texts', lang + '.json'), 'w', encoding='utf-8', newline='\n'), ensure_ascii=False)
        shutil.copy(icon_src, os.path.join(pkg_out, 'variantGroups', 'Common', 'images', icon))
    return {'component': comp, 'layout': ui['containers']['500']['components'][str(WIDGET_COMPONENT_ID)]['cells']['Widget']['value']}


def build(app_id, language=None, preview_only=False):
    if not preview_only and not all(os.path.isfile(os.path.join(SDK, name)) for name in ('index.js', 'package.json')):
        raise SystemExit('BMW oap-sdk is missing. Extract it from your own head unit with kit/tools/extract_sdk.js, '
                         'or use --preview-only for an offline preview (no installable package).')
    adir = os.path.join(APPS, app_id)
    spec = json.load(open(os.path.join(adir, 'app.json'), encoding='utf-8'))
    language = normalize_language(language or spec.get('storeLanguage', 'en'))
    spec = localize_spec(spec, language)
    spec.setdefault('id', app_id)
    ver = spec['version']
    stage = os.path.join(DIST, app_id)
    # 源目录可用展示用大小写，安装标识保持稳定。
    app_id = spec['id']
    shutil.rmtree(stage, ignore_errors=True)
    src = os.path.join(stage, 'source')
    os.makedirs(os.path.join(src, 'javascript', 'kit'))
    os.makedirs(os.path.join(src, 'config'))
    os.makedirs(os.path.join(src, 'node_modules', 'oap-sdk'))

    manifest = manifest_for(json.loads(json.dumps(spec)))
    missing = fit_to_unit(manifest, spec)
    for what, loses in missing.items():
        print('  this unit has no %s - built without it: %s' % (what, loses))
    xml, uidesc, strings, state_ids = build_ui(spec, language)
    unicode_resources(uidesc, strings, language)
    xml8, uidesc8, strings8, state_ids8 = build_ui(spec, language, 'ID8')
    # iDrive 7 的下拉行占用更多文字字段，各描述使用独立的动态槽编号。
    unicode_resources(uidesc8, strings8, language, 'SID_CN_STATIC8_')
    assert state_ids8 == state_ids, 'iDrive 8 description must keep the iDrive 7 state ids'
    strings.update(strings8)
    if len(strings) > 1024:
        raise ValueError('HMI string bundle exceeds the verified 1024-resource budget (iDrive 7 + 8)')
    for lang, tbl in spec.get('strings', {}).items():
        strings.update(tbl)

    # source/ 下的 npm 包。
    pkg = {
        'name': app_id, 'version': ver, 'description': spec.get('description', spec['title']),
        'main': 'javascript/app.js', 'private': False, 'author': spec.get('vendor', 'custom'), 'license': 'UNLICENSED',
        'engines': {'node': '>=8.7.0'},
        'oapAppSettings': {
            'maxDiskUsage': spec.get('maxDiskUsage', 20971520), 'cpuLimit': spec.get('cpuLimit', 60),
            'memoryThresholdKB': spec.get('memoryKB', 196608), 'priority': 'PRIO_LOW',
            'visibility': 'FOREGROUND', 'latencyClass': 'FOREGROUND', 'loggingId': spec['loggingId'],
            'userLoginRequired': False, 'backgroundPriority': 200, 'someipManifest': 'manifest.json',
        },
    }
    # 通过 MGU Store 的 mgu-uplink 联网；商店构建脚本（oap_link.js）读取同一字段时也会写入。
    if spec.get('internet'):
        pkg['mguInternet'] = True
    # autostart=true 时商店部署工具登记为平台自动启动，由 impl.background 在无界面时执行。
    if spec.get('autostart'):
        pkg['mguAppStartType'] = 'autostart'
    json.dump(pkg, open(os.path.join(src, 'package.json'), 'w', encoding='utf-8', newline='\n'), indent=2)
    json.dump(manifest, open(os.path.join(src, 'manifest.json'), 'w', encoding='utf-8', newline='\n'), indent=2)
    shutil.copy(os.path.join(KIT, 'platform', 'permissions.json'), os.path.join(src, 'permissions.json'))
    json.dump({'name': app_id, 'version': ver, 'lockfileVersion': 1}, open(os.path.join(src, 'npm-shrinkwrap.json'), 'w', encoding='utf-8', newline='\n'))
    # SDK 将此配置合并到自身配置。较新的 27.x SDK 需要开启这些字段才生成页面和入口。某些来源关闭了它们，导致缺少页面并崩溃，见问题 #39。旧版 24.x 忽略这些字段。
    json.dump({'rhmiLoadingEnabled': True, 'entryPointLoadingEnabled': True, 'settings': {app_id: spec.get('config', {})}},
              open(os.path.join(src, 'config', 'base.json'), 'w', encoding='utf-8', newline='\n'), indent=2)
    # 应用源码。
    fetch_assets(adir, spec.get('assets', []))
    for f in os.listdir(adir):
        if f.endswith('.js'):
            shutil.copy(os.path.join(adir, f), os.path.join(src, 'javascript', 'app.js' if f == 'main.js' else f))
        elif f.endswith(('.wasm', '.wad')) or f in ('LICENSE', 'NOTICE') or (f.endswith('.png') and f != 'icon.png'):
            # 保留应用直接读取的文件，例如 Doom 的 WebAssembly、数据和许可，或仪表盘图标。icon.png 作为资源另行处理。
            shutil.copy(os.path.join(adir, f), os.path.join(src, 'javascript', f))
        elif os.path.isdir(os.path.join(adir, f)):
            # 数据目录压成一个文件，由 kit/runtime/pack.js 读取，例如将 dtc_scanner/dtc_db 构建为 dtc_db.pack。
            raw, size, _ = pack_data.pack(os.path.join(adir, f), os.path.join(src, 'javascript', f + '.pack'))
            print('  %s/: %.1f MB packed to %.2f MB' % (f, raw / 1e6, size / 1e6))
        elif f.endswith('.pack') and not os.path.isdir(os.path.join(adir, f[:-5])):
            # 本地同名目录可替换已入库的数据压缩包。
            shutil.copy(os.path.join(adir, f), os.path.join(src, 'javascript', f))
            print('  %s (committed)' % f)
    # Kit 运行时。
    if app_id == 'dtc_scanner' and language in ('zh-CN', 'ru'):
        module = 'build_diagnostic_zh' if language == 'zh-CN' else 'build_diagnostic_ru'
        catalog = __import__(module).catalog
        with tempfile.TemporaryDirectory(prefix='mgu-diagnostic-') as temporary:
            data = os.path.join(temporary, language + '.json')
            with open(data, 'w', encoding='utf-8', newline='\n') as file:
                json.dump(catalog(), file, ensure_ascii=False, separators=(',', ':'))
            pack_data.pack(temporary, os.path.join(src, 'javascript', 'diagnostic_i18n.pack'))
    kr = os.path.join(KIT, 'runtime')
    for f in os.listdir(kr):
        if f == 'locales' and language == 'en':
            continue
        p = os.path.join(kr, f)
        if os.path.isdir(p):
            shutil.copytree(p, os.path.join(src, 'javascript', 'kit', f))
        else:
            shutil.copy(p, os.path.join(src, 'javascript', 'kit', f))
    if missing:
        # 记录 fit_to_unit 移除的接口，用于应用启动日志。
        json.dump(missing, open(os.path.join(src, 'javascript', 'kit', 'missing-interfaces.json'), 'w', encoding='utf-8', newline='\n'), indent=1)
    if app_id != 'redline':
        # Barlow 仅用于 Redline 抬头显示的挡位，其余应用不带这套字形。
        for name in ('gear_barlow.json', 'OFL-Barlow.txt'):
            p = os.path.join(src, 'javascript', 'kit', 'fonts', name)
            if os.path.exists(p):
                os.remove(p)
    if language != 'ru':
        for name in ('ru.json', 'ru.tsv'):
            p = os.path.join(src, 'javascript', 'kit', 'locales', name)
            if os.path.exists(p):
                os.remove(p)
    if language != 'es':
        # 仅西语构建包含西语翻译表，其他版本保留主分支的打包文件集。
        for name in ('es.json', 'es.tsv'):
            p = os.path.join(src, 'javascript', 'kit', 'locales', name)
            if os.path.exists(p):
                os.remove(p)
    if language != 'zh-TW':
        for name in ('zh-TW.json', 'zh-TW.tsv'):
            p = os.path.join(src, 'javascript', 'kit', 'locales', name)
            if os.path.exists(p):
                os.remove(p)
    if language == 'ru':
        shutil.copy(os.path.join(KIT, 'localization', 'fonts', 'cyrillic-ru.json'),
                    os.path.join(src, 'javascript', 'kit', 'fonts', 'cyrillic.json'))
    if language == 'es':
        # 扩展的拉丁字形包含西语字母，由 kit/tools/bake_spanish.py 生成。独立 cacheKey 让共享渲染器与英文图集区分。
        for name in ('label.json', 'bold.json', 'light.json', 'num.json'):
            shutil.copy(os.path.join(KIT, 'localization', 'fonts', 'es', name),
                        os.path.join(src, 'javascript', 'kit', 'fonts', name))
    if language == 'ko':
        # 韩语和中文使用固定语言包。同时加载两套大型图集可能让渲染器两个 1024 × 4096 字形区产生碎片。
        os.remove(os.path.join(src, 'javascript', 'kit', 'fonts', 'cjk.json'))
        for name in ('korean.json', 'OFL-NotoSansKR.txt'):
            shutil.copy(os.path.join(KIT, 'localization', 'fonts', name),
                        os.path.join(src, 'javascript', 'kit', 'fonts', name))
    if language == 'zh-TW':
        fonts = os.path.join(src, 'javascript', 'kit', 'fonts')
        # 保留 cjk 字体家族名，以便运行时对较高图集进行切块上传。
        for name, target in (('cjk-zh-TW.json', 'cjk.json'), ('OFL-NotoSansTC.txt', 'OFL-NotoSansTC.txt')):
            shutil.copy(os.path.join(KIT, 'localization', 'fonts', name), os.path.join(fonts, target))
    if language == 'zh-CN':
        # 商店别名可以更改 app_id，因此随运行时字体一起打包 CJK。
        if not os.path.isfile(os.path.join(src, 'javascript', 'kit', 'fonts', 'cjk.json')):
            raise RuntimeError('Missing Simplified Chinese font atlas')
        # 动态中文标题需要覆盖常用字；应用自带字库时只替换本应用的 cjk.json，避免撑大其他应用的包和渲染器图集。
        app_atlas = os.path.join(adir, app_id + '-cjk.json')
        if os.path.isfile(app_atlas):
            shutil.copy(app_atlas, os.path.join(src, 'javascript', 'kit', 'fonts', 'cjk.json'))
        # 诊断的扩展字形仅用于中文版，保留英文运行时的原始图集。
        if app_id == 'dtc_scanner':
            shutil.copy(os.path.join(KIT, 'localization', 'fonts', 'diagnostic-zh-CN.json'),
                        os.path.join(src, 'javascript', 'kit', 'fonts', 'cjk.json'))
    if credit(language):
        # 将译者署名作为纯注释写入安装入口。
        entry = os.path.join(src, 'javascript', 'app.js')
        comment = ''.join('// %s\n' % line for line in credit(language)['comment'])
        with open(entry, 'rb') as file:
            body = file.read()
        with open(entry, 'wb') as file:
            file.write(comment.encode('utf-8') + body)
    rt_spec = {k: spec.get(k) for k in ('id', 'title', 'version', 'screens', 'settings', 'config', 'startWidget')}
    rt_spec['stateIds'] = state_ids
    json.dump(rt_spec, open(os.path.join(src, 'javascript', 'kit', 'app-spec.json'), 'w', encoding='utf-8', newline='\n'), indent=1)
    locale = {'language': language, 'strings': load_locale(language)}
    if credit(language):
        locale['credit'] = credit(language)['corner']
    json.dump(locale, open(os.path.join(src, 'javascript', 'kit', 'locale.json'), 'w', encoding='utf-8', newline='\n'), ensure_ascii=False)
    if preview_only:
        print('%s %s: offline preview in %s (NO SDK, NOT INSTALLABLE)' % (app_id, ver, stage))
        return
    shutil.copy(os.path.join(SDK, 'index.js'), os.path.join(src, 'node_modules', 'oap-sdk', 'index.js'))
    shutil.copy(os.path.join(SDK, 'package.json'), os.path.join(src, 'node_modules', 'oap-sdk', 'package.json'))

    # 构建包内 source/ 和已安装结构的 rhmiData。
    icon = spec['id'] + '_icon.png'
    app_json = {
        'schemaVersion': '1.3.0',
        'application': {
            'uuid': u(app_id, 'app'), 'type': 'OnlineApp', 'name': app_id, 'vendor': spec.get('vendor', 'custom'),
            'version': ver, 'defaultLanguage': 'en_GB',
            'stringBundleUuid': u(app_id, 'strings'), 'resourceBundleUuid': u(app_id, 'resources'),
            'entryPoints': [{
                'name': app_id.upper() + '_ENTRY', 'uuid': u(app_id, 'entry'), 'textId': sid(app_id, 'TITLE'),
                'icon': icon, 'insertionStateId': 20974, 'insertionFocusId': 2, 'insertionMode': 'INSERT_BELOW',
                'insertionOrder': 0, 'insertionPriority': 0, 'previewType': 'NONE', 'bookmarkable': True,
                'private': False, 'appearance': 'DEFAULT', 'isGroupHeader': False, 'insertionGroup': 0,
            }],
        },
    }
    pr = os.path.join(src, 'rhmiData')
    os.makedirs(os.path.join(pr, 'variantGroups', 'Common', 'texts'))
    os.makedirs(os.path.join(pr, 'variantGroups', 'Common', 'images'))
    pj = json.loads(json.dumps(app_json))
    # MainApp 按车机上报的 ID7 或 ID8 安装对应的 uiDescription 和 variantGroups。
    pj['application']['uiDescriptions'] = [{'applicationFilePath': './uiDescriptions/%s/application.xml' % h,
                                            'uiDescriptionFilePath': './uiDescriptions/%s/uiDescription.json' % h, 'hmi': [h]}
                                           for h in ('ID7', 'ID8')]
    pj['application']['variantGroups'] = [{'stringsPath': './variantGroups/Common/texts',
                                           'resourcesPath': './variantGroups/Common/images', 'hmi': ['ID7', 'ID8'], 'brands': ['BMW']}]
    json.dump(pj, open(os.path.join(pr, 'application.json'), 'w', encoding='utf-8', newline='\n'), indent=2)
    for h, x, d in (('ID7', xml, uidesc), ('ID8', xml8, uidesc8)):
        os.makedirs(os.path.join(pr, 'uiDescriptions', h))
        open(os.path.join(pr, 'uiDescriptions', h, 'application.xml'), 'w', encoding='utf-8', newline='\n').write(x)
        json.dump(d, open(os.path.join(pr, 'uiDescriptions', h, 'uiDescription.json'), 'w', encoding='utf-8', newline='\n'), indent=1)
    for lang in LANGS:
        json.dump(strings, open(os.path.join(pr, 'variantGroups', 'Common', 'texts', lang + '.json'), 'w', encoding='utf-8', newline='\n'), ensure_ascii=False)
    make_icon(spec, os.path.join(pr, 'variantGroups', 'Common', 'images', icon))

    ir = os.path.join(stage, 'rhmiData')
    os.makedirs(os.path.join(ir, 'uiDescription'))
    os.makedirs(os.path.join(ir, 'strings'))
    os.makedirs(os.path.join(ir, 'resources'))
    ij = json.loads(json.dumps(app_json))
    ij['application'].update({
        'entryPointsStringBundleUuid': u(app_id, 'ep-strings'), 'entryPointsResourceBundleUuid': u(app_id, 'ep-resources'),
        'externalDialogStringBundleUuid': u(app_id, 'ed-strings'),
        'bookmarkUuidPool': [u(app_id, 'bookmarks'), 1, 2, 3, 4, 5, 6, 7],
    })
    json.dump(ij, open(os.path.join(ir, 'application.json'), 'w', encoding='utf-8', newline='\n'), separators=(',', ':'))
    open(os.path.join(ir, 'uiDescription', 'application.xml'), 'w', encoding='utf-8', newline='\n').write(xml)
    json.dump(uidesc, open(os.path.join(ir, 'uiDescription', 'uiDescription.json'), 'w', encoding='utf-8', newline='\n'), indent=1)
    for lang in LANGS:
        json.dump(strings, open(os.path.join(ir, 'strings', lang + '.json'), 'w', encoding='utf-8', newline='\n'), ensure_ascii=False)
    shutil.copy(os.path.join(pr, 'variantGroups', 'Common', 'images', icon), os.path.join(ir, 'resources', icon))
    if spec.get('startWidget'):
        info = build_start_widget(spec, app_id, os.path.join(ir, 'resources', icon), os.path.join(stage, 'rhmiDataStartWidget'),
                                  os.path.join(src, 'rhmiDataStartWidget'))
        print('  home-screen widget: %s (%s)' % (info['component'], info['layout']))

    # 安装辅助文件及元数据。
    shutil.copytree(os.path.join(KIT, 'tools', 'oapgen'), os.path.join(stage, 'oapgen'))
    meta = {'id': app_id, 'version': ver, 'title': spec['title'], 'native': NATIVE, 'kit': 1}
    # 若 app.json 将信号标为 _optional 并注明功能影响，缺少相应接口的车机仍能安装。deploy/mgu-app-install.sh 会报告缺失项。
    optional = {i: f['_optional'] for i, f in spec.get('signals', {}).items() if isinstance(f, dict) and f.get('_optional')}
    if optional:
        meta['optional'] = optional
    json.dump(meta, open(os.path.join(stage, 'meta.json'), 'w', encoding='utf-8', newline='\n'), indent=1)

    # 生成归档。
    os.makedirs(DIST, exist_ok=True)
    bundle = os.path.join(DIST, f'{app_id}@{ver}.mgu')
    with gz_header_free(bundle) as gz, tarfile.open(fileobj=gz, mode='w') as tf:
        for n in ('meta.json', 'source', 'rhmiData', 'rhmiDataStartWidget', 'oapgen'):
            if os.path.exists(os.path.join(stage, n)):
                tf.add(os.path.join(stage, n), arcname=n)
    npm = os.path.join(DIST, f'{app_id}@{ver}.tgz')
    with gz_header_free(npm) as gz, tarfile.open(fileobj=gz, mode='w') as tf:
        tf.add(src, arcname='package')
    print(f'{app_id} {ver}: {os.path.relpath(bundle, ROOT)} ({os.path.getsize(bundle) // 1024} KiB), '
          f'{len(uidesc["containers"])} screens, states {state_ids}')


def gz_header_free(path):
    """
    使用 mtime=0 的 gzip 流。标头时间只有 32 位，车机时间超过 2106 年时会导致构建失败，实测有车机显示 2179 年。
    与 tarfile.open(fileobj=gz, mode='w') 一同使用。
    """
    return gzip.GzipFile(path, 'wb', mtime=0)


def main():
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--language', type=normalize_language, choices=languages(),
                        help='UI language; Korean also accepts ko-KR, ko-kr and ko_KR, Spanish es-ES and es_ES')
    parser.add_argument('--preview-only', action='store_true', help='stage an offline preview without BMW SDK or installable archives')
    parser.add_argument('apps', nargs='*')
    args = parser.parse_args()
    ids = args.apps or sorted(d for d in os.listdir(APPS) if os.path.exists(os.path.join(APPS, d, 'app.json')))
    for i in ids:
        build(i, args.language, preview_only=args.preview_only)


if __name__ == '__main__':
    main()
