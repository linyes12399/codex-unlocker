'use strict';
// 真实 Codex 26.1029+（分块布局）上的行为验证：把补丁后的**真实模块函数**放进 vm 里执行，
// 对比"原版"与"补丁后"的输出——补丁命中数不等于解锁有效（v15 就是命中了却没解锁），所以这里验证行为。
//   node test/chunked-real-test.js            # 自动找本机安装的 Codex（Get-AppxPackage），或用 CODEX_TEST_ASAR 指定 app.asar
// 本机没装分块布局的 Codex 时直接跳过（exit 0）。读取官方文件只在内存里进行，不写任何东西、不落盘官方代码。
// 运行方式：把分块文件当 rspack 模块表求值，自带一个最小 require（只真实加载被测模块与它依赖的纯函数模块，
// 其余依赖用桩：未列出的一律返回"万能代理"），不启动 Electron、不联网。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');
const core = require('../lib/launcher-core.js');

let checks = 0;
function check(value, message) { assert.ok(value, message); checks++; console.log('  OK   ' + message); }
function eq(actual, expected, message) {
  assert.deepStrictEqual(JSON.parse(JSON.stringify(actual === undefined ? null : actual)), JSON.parse(JSON.stringify(expected)),
    message + ' —— 实际 ' + JSON.stringify(actual) + '，期望 ' + JSON.stringify(expected));
  checks++; console.log('  OK   ' + message);
}

function findAsar() {
  if (process.env.CODEX_TEST_ASAR) return process.env.CODEX_TEST_ASAR;
  if (process.platform !== 'win32') return null;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); (Get-AppxPackage OpenAI.Codex | Select-Object -First 1).InstallLocation"],
  { encoding: 'utf8', timeout: 60000, windowsHide: true });
  const loc = (r.stdout || '').trim();
  const p = loc && path.join(loc, 'app', 'resources', 'app.asar');
  return p && fs.existsSync(p) ? p : null;
}
const asar = findAsar();
if (!asar) { console.log('跳过: 本机没有找到 Codex 安装（可用 CODEX_TEST_ASAR 指定 app.asar）'); process.exit(0); }
const loc = core.locateBundles(asar);
if (!core.isChunkedRole(loc.role)) { fs.closeSync(loc.fd); console.log('跳过: 该安装不是分块布局（' + asar + '）'); process.exit(0); }
console.log('asar: ' + asar + '\n分块文件: ' + Object.keys(loc.role).length + ' 个');

// 两个"世界"：orig = 官方原文；patched = 打补丁后（allowPartial 与启动器重建同一调用）
const orig = new Map(), patched = new Map();
for (const e of Object.values(loc.role)) { orig.set(e.rel, loc.text(e)); patched.set(e.rel, loc.text(e)); }
const applied = core.applyPatchSet(patched, loc.role, { allowPartial: true });
fs.closeSync(loc.fd);
const worlds = { orig, patched };

// ---- 最小模块运行时 ----
const tableCache = new Map();
function tableOf(world, rel) {
  const key = world + '|' + rel;
  if (tableCache.has(key)) return tableCache.get(key);
  const text = worlds[world].get(rel);
  const m = /^(?:\/\*[\s\S]*?\*\/\s*)?export const __rspack_esm_id=[^;]*;export const __rspack_esm_ids=\[[^\]]*\];export const __webpack_modules__=/.exec(text);
  assert.ok(m, '不是预期的分块文件头: ' + rel);
  const ctx = vm.createContext({});
  vm.runInContext('__m=' + text.slice(m[0].length), ctx);
  tableCache.set(key, ctx.__m);
  return ctx.__m;
}
// 哪些分块文件定义了模块 id（先用正则筛文本，再求值）
function defsOf(world, id) {
  const re = new RegExp('[,{]' + id + '\\([a-z],[a-z](?:,[a-z])?\\)\\{');
  return [...worlds[world].keys()].filter(rel => re.test(worlds[world].get(rel)))
    .map(rel => ({ rel, fn: tableOf(world, rel)[id] })).filter(d => typeof d.fn === 'function');
}
function anyStub(name) {
  return new Proxy(function () {}, {
    get: (t, k) => (k === Symbol.toPrimitive ? () => name : k === 'then' ? undefined : anyStub(name + '.' + String(k))),
    apply: () => anyStub(name + '()'), construct: () => anyStub('new ' + name),
  });
}
// 加载一个模块：id 在 real 集合里才真实执行，在 stubs 里用桩，其余一律万能代理
function loadModule(world, rel, id, { stubs = {}, real = [] } = {}) {
  const realSet = new Set([id, ...real]);
  const cache = new Map();
  function req(mid) {
    if (Object.prototype.hasOwnProperty.call(stubs, mid)) return stubs[mid];
    if (!realSet.has(mid)) return anyStub(mid);
    if (cache.has(mid)) return cache.get(mid).exports;
    const def = (mid === id ? [{ rel, fn: tableOf(world, rel)[mid] }] : defsOf(world, mid))[0];
    assert.ok(def && typeof def.fn === 'function', '找不到模块 ' + mid + '（' + world + '）');
    const module = { exports: {} };
    cache.set(mid, module);
    const r = (x) => req(x);
    r.d = (exp, getters, values) => {
      for (const k of Object.keys(getters || {})) Object.defineProperty(exp, k, { enumerable: true, configurable: true, get: getters[k] });
      for (const k of Object.keys(values || {})) Object.defineProperty(exp, k, { enumerable: true, configurable: true, value: values[k] });
    };
    r.n = (m) => { const g = () => (m && m.__esModule ? m.default : m); g.a = g(); return g; };
    r.e = () => Promise.resolve();
    def.fn.call(null, module, module.exports, r);
    return module.exports;
  }
  return req(id);
}
// react-compiler 的记忆缓存桩：每次调用都是"首次渲染"（全部重算）
const SENTINEL = Symbol.for('react.memo_cache_sentinel');
const reactCache = { c: (n) => new Array(n).fill(SENTINEL) };

console.log('\n== 补丁应用结果（与启动器重建同一调用）==');
check(applied.failCount === 0 && !applied.partial && applied.results.length === core.PATCHES_CHUNKED.length,
  '全部 ' + applied.results.length + ' 条命中（failCount=0、无跳过组）');
console.log('\n== 速度权限产出点（ipV4；多份拷贝每一份都要放行）==');
const T_ALL = { fast: true, ultrafast: true };
const REQ_OFF = { requirements: { featureRequirements: { fast_mode: false, ultrafast_mode: false } } }; // 服务端要求关闭 Fast/Ultrafast
const accessOf = (world, rel, authMethod, data) => loadModule(world, rel, 'ipV4', {
  real: ['eWgO'],
  stubs: { QosV: reactCache, y5DF: { Ul: () => 'local', _U: () => ({ data, isPending: false }) }, EOo5: { tn: () => ({ authMethod, isLoading: false }) } },
}).U({ hostId: 'local' }).serviceTierAccess;
const copiesO = defsOf('orig', 'ipV4'), copiesP = defsOf('patched', 'ipV4');
check(copiesO.length >= 2 && copiesO.length === copiesP.length, 'ipV4 在 ' + copiesO.length + ' 个分块里各有一份拷贝（原版/补丁后份数一致）');
for (const { rel } of copiesP) {
  const o1 = accessOf('orig', rel, 'apikey', null), o2 = accessOf('orig', rel, 'chatgpt', REQ_OFF);
  const p1 = accessOf('patched', rel, 'apikey', null), p2 = accessOf('patched', rel, 'chatgpt', REQ_OFF);
  check(o1 === null && o2 && o2.fast === false && o2.ultrafast === false && JSON.stringify(p1) === JSON.stringify(T_ALL) && JSON.stringify(p2) === JSON.stringify(T_ALL),
    rel.replace('webview/assets/', '') + ': 原版 apikey->null、chatgpt(服务端关闭)->全 false；补丁后两种都是 {fast,ultrafast}');
}

console.log('\n== 速度权限计算（W6）与档位解析（E_）：v15 的失败链 ==');
const eWgO = world => loadModule(world, defsOf(world, 'eWgO')[0].rel, 'eWgO');
const eO = eWgO('orig'), eP = eWgO('patched');
eq(eO.W6(REQ_OFF), { fast: false, ultrafast: false }, '原版 W6: 服务端要求关闭 -> 全 false');
eq(eP.W6(REQ_OFF), T_ALL, '补丁后 W6: 一律放行');
const MODEL = { model: 'gpt-x', serviceTiers: [{ id: 'priority', name: 'Fast' }, { id: 'ultrafast', name: 'Ultrafast' }], defaultServiceTier: null };
const aO = accessOf('orig', copiesO[0].rel, 'apikey', null), aP = accessOf('patched', copiesP[0].rel, 'apikey', null);
eq(eO.E_(MODEL, 'ultrafast', aO), null, 'v15 失败链: API Key 模式权限为 null -> 请求 ultrafast 被解析成 null（回落 Standard）');
eq(eP.E_(MODEL, 'ultrafast', aP), 'ultrafast', '补丁后: 权限放行 -> 请求 ultrafast 解析为 ultrafast');
eq(eP.E_(MODEL, 'fast', aP), 'fast', '补丁后: 请求 fast 解析为 fast');

console.log('\n== 速度档菜单（l2g8.Ej）==');
const menu = (world, tiers) => loadModule(world, defsOf(world, 'l2g8')[0].rel, 'l2g8', { real: ['eWgO'], stubs: { Qgfj: { YK: x => x } } })
  .Ej('gpt-x', tiers).map(o => o.value);
eq(menu('orig', undefined), [null], '原版: 模型没有档位 -> 菜单只有 Standard');
eq(menu('orig', [{ id: 'priority', name: 'Fast' }]), [null, 'priority'], '原版: 只有服务端给的 Fast，没有 Ultrafast');
eq(menu('patched', undefined), [null, 'fast', 'ultrafast'], '补丁后: 模型没有档位 -> Standard + Fast + Ultrafast');
eq(menu('patched', [{ id: 'priority', name: 'Fast' }]), [null, 'priority', 'ultrafast'], '补丁后: 服务端只给 Fast -> 补上 Ultrafast');
eq(menu('patched', [{ id: 'fast', name: 'Fast' }, { id: 'ultrafast', name: 'Ultrafast' }]), [null, 'fast', 'ultrafast'], '补丁后: 服务端已给全 -> 不重复注入');
console.log('\n== 模型目录函数（Xvtr）：Max / Ultra 强度档 + Fast / Ultrafast 档位 ==');
const catRel = w => defsOf(w, 'Xvtr')[0].rel;
const catalog = (world, models) => loadModule(world, catRel(world), 'Xvtr', { real: ['FQih'] }).a({
  additionalAvailableModels: new Set(), apiKeyDaybreakSupported: false, authMethod: 'apikey', availableModels: new Set(), defaultModel: null,
  enabledReasoningEfforts: new Set(['low', 'medium', 'high', 'xhigh', 'ultra', 'persistent']), // 无 max：与 26.1029 的默认集合一致
  hasConfiguredModelCatalog: true, includeUltraReasoningEffort: false, isCustomModelProvider: true, models, useHiddenModels: false,
});
const effs = ['low', 'medium', 'high'].map(reasoningEffort => ({ reasoningEffort, description: '' }));
const mdl = (extra) => Object.assign({ model: 'gpt-x', hidden: false, isDefault: true, supportedReasoningEfforts: effs, defaultReasoningEffort: 'medium', serviceTiers: [{ id: 'priority', name: 'Fast', description: '' }] }, extra);
const ids = r => r.models[0].supportedReasoningEfforts.map(x => x.reasoningEffort);
const tiers = r => r.models[0].serviceTiers.map(x => x.id);
{
  const o = catalog('orig', [mdl()]), p = catalog('patched', [mdl()]);
  eq([ids(o), o.hasModelSupportingMaxReasoningEffort, o.hasModelSupportingUltraReasoningEffort], [['low', 'medium', 'high'], false, false], '原版: 只有服务端给的 low/medium/high，没有 Max/Ultra');
  eq([ids(p), p.hasModelSupportingMaxReasoningEffort, p.hasModelSupportingUltraReasoningEffort], [['low', 'medium', 'high', 'max', 'ultra'], true, true], '补丁后: 补齐 max/ultra，且"是否支持 Max/Ultra"为真');
  eq(tiers(o), ['priority'], '原版: serviceTiers 只有服务端给的 Fast(priority)');
  eq(tiers(p), ['priority', 'ultrafast'], '补丁后: 补上 ultrafast（所选档位必须出现在该模型的 serviceTiers 里，否则选中态回读成 Standard）');
  eq(tiers(catalog('patched', [mdl({ serviceTiers: undefined })])), ['fast', 'ultrafast'], '补丁后: 模型完全没有档位 -> 补 fast + ultrafast');
  eq(tiers(catalog('patched', [mdl({ serviceTiers: [{ id: 'fast', name: 'Fast' }, { id: 'ultrafast', name: 'Ultrafast' }] })])), ['fast', 'ultrafast'], '补丁后: 档位已齐全 -> 不重复补');
  const withMax = mdl({ supportedReasoningEfforts: ['low', 'medium', 'max'].map(reasoningEffort => ({ reasoningEffort, description: '' })) });
  eq(ids(catalog('orig', [withMax])), ['low', 'medium'], '原版: 服务端给了 max，但默认启用集合没有 max -> 被过滤掉（这就是 Max 不出现的原因之一）');
  eq(ids(catalog('patched', [withMax])), ['low', 'medium', 'max', 'ultra'], '补丁后: 服务端已有的 max 保留且不重复，再补 ultra');
}

console.log('\n== 已启用强度档集合（Q3tq.pN）==');
const enabledSet = (world, { account, uid, vis, stored }) => {
  const rel = defsOf(world, 'Q3tq')[0].rel;
  const get = (atom) => atom === 'SK' ? account : atom === 'UID' ? uid : atom === 'S6' ? { data: { reasoningEffortVisibility: vis ? { enabled: vis } : undefined } }
    : typeof atom === 'function' ? atom({ get }) : undefined;
  const m = loadModule(world, rel, 'Q3tq', { stubs: {
    y5DF: { un: (scope, fn) => fn }, OWtl: { u: 'SCOPE' }, g2p6: { s6: 'S6', Sk: 'SK' }, SPnB: { chatGptAuthenticatedUserId$: 'UID' },
    DBCl: { KYW: { enabledReasoningEfforts: 'KEY' } }, RxZZ: { CN: () => stored },
  } });
  return [...m.pN({ get })].sort();
};
const setCase = (name, input, origExpect, patchedExpect) => {
  eq(enabledSet('orig', input), origExpect, '原版 ' + name);
  eq(enabledSet('patched', input), patchedExpect, '补丁后 ' + name);
};
setCase('(ChatGPT 登录，服务端未下发可见性)', { account: 'a', uid: 'u' }, ['high', 'low', 'medium', 'xhigh'], ['high', 'low', 'max', 'medium', 'ultra', 'xhigh']);
setCase('(ChatGPT 登录，服务端只开 low/high)', { account: 'a', uid: 'u', vis: ['low', 'high'] }, ['high', 'low'], ['high', 'low', 'max', 'ultra']);
setCase('(API Key，本地已保存默认列表，无 max)', { account: null, uid: null, stored: ['low', 'medium', 'high', 'xhigh', 'ultra', 'persistent'] }, ['high', 'low', 'medium', 'persistent', 'ultra', 'xhigh'], ['high', 'low', 'max', 'medium', 'persistent', 'ultra', 'xhigh']);
setCase('(API Key，本地设置读不到 -> null)', { account: null, uid: null, stored: null }, [], ['max', 'ultra']);
console.log('\n== 文本级补丁（无法单独执行的 React 组件内表达式）==');
const allText = w => [...worlds[w].values()].join('\n');
const cnt = (s, re) => (s.match(re) || []).length;
{
  const O = allText('orig'), P = allText('patched');
  check(cnt(O, /536305374/g) >= 5 && cnt(P, /536305374/g) === 0, 'gate 536305374: 原版 ' + cnt(O, /536305374/g) + ' 处调用，补丁后一处不剩（全部换成 !0）');
  // composer 的档位图标条件：原版带 "模型是否支持当前档位" 的函数调用与实验/模式标记，补丁后只剩两个空值判断
  const iconOrig = /[\w$]+=![\w$]+&&null==[\w$]+&&![\w$]+&&null!=[\w$]+&&\(0,[\w$]+\.[\w$]+\)\([\w$]+,[\w$]+\),[\w$]+=![\w$]+&&null!=[\w$]+&&[\w$]+\.availableOptions\.length>1/g;
  const iconPatched = /[\w$]+=null==[\w$]+&&null!=[\w$]+,[\w$]+=![\w$]+&&null!=[\w$]+&&[\w$]+\.availableOptions\.length>1/g;
  eq([cnt(O, iconOrig), cnt(P, iconOrig)], [1, 0], 'composer 档位图标: 原版有 1 处完整条件，补丁后原条件消失');
  eq([cnt(O, iconPatched), cnt(P, iconPatched)], [0, 1], 'composer 档位图标: 补丁后变成只判断"无预热请求且档位有图标"，下一行"选择器可见"条件保持原样');
  eq([cnt(O, /service_tier:[\w$]+\?\?void 0,system_hints:/g), cnt(P, /service_tier:[\w$]+\?\?void 0,system_hints:/g), cnt(P, /service_tier:[\w$]+\|\|"ultrafast",system_hints:/g)], [1, 0, 1], '请求体 service_tier: 原版缺省 undefined，补丁后缺省 "ultrafast"');
}

console.log('\n== 产物完整性 ==');
{
  const changed = [...patched].filter(([rel, s]) => s !== orig.get(rel));
  check(changed.length >= 10 && changed.length <= 16, '被改动的文件 ' + changed.length + ' 个（其余含 needle 的邻居文件原样不动）');
  let nonAsciiDelta = 0;
  for (const [rel, s] of changed) { const nonAscii = t => { let n = 0; for (let i = 0; i < t.length; i++) if (t.charCodeAt(i) > 127) n++; return n; }; nonAsciiDelta += nonAscii(s) - nonAscii(orig.get(rel)); }
  eq(nonAsciiDelta, 0, '补丁新增内容全是 ASCII（bundle 以 latin1 读写，非 ASCII 会被截断成乱字节）');
  const dir = fs.mkdtempSync(path.join(__dirname, '..', '.tmp-chunked-real-'));
  try {
    check(core.syntaxCheckBundles(new Map(changed), dir) === true, '全部 ' + changed.length + ' 个被改动的文件通过 node --check（ESM 按 .mjs 强制模块解析）');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const again = new Map(patched);
  const r2 = core.applyPatchSet(again, loc.role, { allowPartial: true });
  check(r2.failCount > 0 && [...again].every(([rel, s]) => s === patched.get(rel)), '幂等: 对已打补丁的内容再应用一次 -> 报失配且内容不变（不会重复注入）');
}
console.log('\n全部通过，共 ' + checks + ' 项检查');
