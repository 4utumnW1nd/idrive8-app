#!/usr/bin/env node
'use strict';
/**
 * 从自己车机上的 BMW 应用中提取 oap-sdk。SDK 随各应用用 Browserify 打包在 javascript/app.js 中。
 * 输出 index.js 和 package.json，提供 OnlineApp、someipBuilders、RhmiApplication 等公开接口。source/ 按原目录存放可查阅的模块文件。
 * 运行 node kit/tools/extract_sdk.js <app.js 路径> [输出目录，默认 oap-sdk]。可从车机的 /var/opt/public/oap/oap_12204/source/javascript/app.js 或 /usr/lib/oap-mainapp/preinstalled_apps/x_call@*.tgz 内取得 x_call 的 app.js。
 * 提取时只构建模块表，不执行模块内容。
 */
const fs = require('fs');
const path = require('path');

const [src, outDir = path.join(__dirname, '..', '..', 'oap-sdk')] = process.argv.slice(2);
if (!src) { console.error('usage: extract_sdk.js <app.js> [out_dir]'); process.exit(2); }
const text = fs.readFileSync(src, 'utf8');

// SDK 公开接口映射到文件路径。
const API = {
    OnlineApp: 'src/core/OnlineApp.js',
    NsmProxy: 'src/core/NsmProxy.js',
    config: 'src/config/config.js',
    logging: 'src/logging/logging.js',
    loggingLevel: 'src/logging/loggingLevel.js',
    SDKError: 'src/errors/SDKError.js',
    someipBuilders: 'src/someip/someipBuilders.js',
    RhmiApplication: 'src/rhmi/RhmiApplication.js',
    RhmiResourcesLocator: 'src/rhmi/RhmiResourcesLocator.js',
    telephony: 'src/telephony/telephony.js',
    getVin: 'src/utils/getVin.js',
    runtimeVariant: 'src/utils/runtimeVariant.js',
    appstart: 'src-gen/joynr-includes/telematics/appstart.js',
    guidance: 'src/navigation/guiding/guidance.js',
    map: 'src/navigation/map/map.js',
    MapKmlContentTypeConverters: 'src/navigation/map/MapKmlContentTypeConverters.js',
    poi: 'src/navigation/poi/poi.js',
};

// Browserify 打包格式示例：(function(){function r(e,n,t){...}return r})()({modules},{},[entry])。
const prelude = '(function(){function r(e,n,t){';
const tail = /,\{\},\[[\d,]*\]\)\s*;?\s*$/;
if (!text.startsWith(prelude) || !tail.test(text)) { console.error('not a browserify bundle'); process.exit(1); }
const body = text.replace(tail, ',{},[])');          // 移除入口以避免执行应用自身逻辑。

// 模块表以 id 映射到工厂函数和依赖名到 id 的字典。
let mods;
// eslint-disable-next-line no-new-func
new Function('__cap', prelude + '__cap(e);' + body.slice(prelude.length))((e) => { mods = e; });

// 从 oap-sdk/ 导入项开始跟踪相对导入，解析各 SDK 模块路径。
const norm = (p) => path.posix.normalize(p).replace(/\.js$/, '') + '.js';
const name = {};
const queue = [];
for (const entry of Object.values(mods)) {
    for (const [k, v] of Object.entries(entry[1])) {
        if (k.startsWith('oap-sdk/') && typeof v === 'number' && !name[v]) { name[v] = norm(k.slice(8)); queue.push(v); }
    }
}
while (queue.length) {
    const id = queue.shift();
    const here = path.posix.dirname(name[id]);
    for (const [k, v] of Object.entries(mods[id][1])) {
        if (!k.startsWith('.') || typeof v !== 'number' || name[v]) continue;
        const p = norm(path.posix.join(here, k));
        if (p.startsWith('..')) continue;                   // 已离开 SDK，进入应用或 joynr 模块。
        name[v] = p;
        queue.push(v);
    }
}
const byPath = {};
for (const [id, p] of Object.entries(name)) byPath[p] = Number(id);
const ids = {};
for (const [api, p] of Object.entries(API)) if (byPath[p] !== undefined) ids[api] = byPath[p];
if (ids.OnlineApp === undefined || ids.someipBuilders === undefined) {
    console.error('this bundle does not contain the oap-sdk core (OnlineApp/someipBuilders) - try another app');
    process.exit(1);
}

// 从 javascript/ 旁的 package.json 获取应用使用的 oap-sdk 版本。
const appDir = path.dirname(path.dirname(path.resolve(src)));
let version = '0.0.0-extracted';
try {
    const pkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
    const v = (pkg.dependencies || {})['oap-sdk'];
    if (v) version = v.replace(/^[^\d]*/, '');
} catch (e) { /* 打包脚本旁没有 package.json。 */ }

// 保留 SDK 公开 API 所需的模块和 lodash、joynr 等依赖。
const keep = new Set();
const todo = Object.keys(name).map(Number);           // 导出所有 SDK 模块，包括无法从公开接口到达的文件。
while (todo.length) {
    const id = todo.pop();
    if (keep.has(id) || !mods[id]) continue;
    keep.add(id);
    for (const v of Object.values(mods[id][1])) if (typeof v === 'number') todo.push(v);
}
const table = [...keep].sort((a, b) => a - b)
    .map((id) => `${id}:[${mods[id][0].toString()},${JSON.stringify(mods[id][1])}]`).join(',\n');

const out = `/* oap-sdk ${version} - extracted by extract_sdk.js from ${path.basename(appDir)} (${path.basename(src)}).
   Generated locally from the user's own firmware; not for redistribution.
   Readable source of every module: ./source/ */
var __r = ${text.slice(0, text.indexOf(')()(') + 4)}{
${table}
},{},[]);
var __ids = ${JSON.stringify(ids)};
Object.keys(__ids).forEach(function (name) {
    Object.defineProperty(module.exports, name, { enumerable: true, configurable: true,
        get: function () { var m = __r(__ids[name]); return (m && m[name]) ? m[name] : m; } });
});
`;
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'index.js'), out);
fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify({
    name: 'oap-sdk', version, main: 'index.js',
    description: 'Extracted locally from an OAP app bundle by extract_sdk.js',
}, null, 2) + '\n');

// 生成供阅读的源码目录。
const srcDir = path.join(outDir, 'source');
fs.rmSync(srcDir, { recursive: true, force: true });
for (const [id, p] of Object.entries(name)) {
    const fn = mods[id][0].toString();
    const code = fn.slice(fn.indexOf('{') + 1, fn.lastIndexOf('}')).replace(/^\n/, '');
    const reqs = Object.keys(mods[id][1]);
    const head = `/* oap-sdk/${p}\n * requires: ${reqs.join(', ') || '-'} */\n`;
    fs.mkdirSync(path.join(srcDir, path.dirname(p)), { recursive: true });
    fs.writeFileSync(path.join(srcDir, p), head + code + (code.endsWith('\n') ? '' : '\n'));
}

console.log(`oap-sdk ${version} written to ${outDir}`);
console.log(`  API (${Object.keys(ids).length}): ${Object.keys(ids).join(', ')}`);
console.log(`  readable source: ${Object.keys(name).length} modules in ${srcDir}`);
const missing = Object.keys(API).filter((k) => ids[k] === undefined);
if (missing.length) console.log('  not in this bundle (only matters if your app uses them): ' + missing.join(', '));
