'use strict';
/**
 * 用车机固件中的 IFConfigGenerator.js 和 AclGenerator.js，为应用生成 someipInterfaces/ 与 acl.json，流程与 MainApp 安装器一致。
 * 运行 node gen.js <someip-interfaces.json> <manifest.json> <userId> <输出目录>。车机主目录在 /etc/oap/someip/someip-interfaces.json。安装时在 Node 8 上运行。
 */
const fs = require('fs');
const path = require('path');

// BMW 生成器位于车机的 MainApp AppManagement 包中。优先使用当前目录提供的本地模块，否则直接从车机固件加载。
const APPMGMT = process.env.OAP_APPMGMT || '/usr/lib/oap-mainapp/src/AppManagement/AppManagement.js';
let bundleReq = null, bundleText = null;
function fromFirmware(name) {
    if (!bundleText) bundleText = fs.readFileSync(APPMGMT, 'utf8');
    const m = new RegExp('"someip-interfaces-generator/' + name + '(?:\\.js)?":(\\d+)').exec(bundleText);
    if (!m) throw new Error(name + ' not found in ' + APPMGMT);
    if (!bundleReq) {
        const tail = /,\{\},\[\d+\]\)\s*;?\s*$/;
        if (!tail.test(bundleText)) throw new Error('unexpected AppManagement bundle format');
        // 移除原包入口，只加载请求的模块。
        bundleReq = new Function('require', 'return ' + bundleText.replace(tail, ',{},[])'))(require);
    }
    return bundleReq(m[1]);
}

function load(name) {
    const local = path.join(__dirname, name + '.js');
    if (!fs.existsSync(local)) return fromFirmware(name);
    const m = { exports: {} };
    const src = fs.readFileSync(local, 'utf8');
    new Function('require', 'module', 'exports', src)(require, m, m.exports);
    return m.exports;
}

function main(argv) {
    if (argv.length < 4) {
        console.error('usage: node gen.js <someip-interfaces.json> <manifest.json> <userId> <outDir>');
        process.exit(2);
    }
    const [dbPath, manifestPath, userId, outDir] = argv;
    const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/\${userId}/g, String(userId)));
    const ifs = load('IFConfigGenerator').generate(db, manifest);
    const acl = load('AclGenerator').generate(db, manifest);
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir);
    let n = 0;
    Object.keys(ifs).forEach((id) => {
        fs.writeFileSync(path.join(outDir, id.replace(/\./g, '_') + '.json'), JSON.stringify(ifs[id]));
        n++;
    });
    fs.writeFileSync(path.join(outDir, 'acl.json'), JSON.stringify(acl));
    console.log('generated ' + n + ' interface configs + acl.json (' + acl.offers.length + ' offers, ' + acl.requests.length + ' requests)');
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { main };
