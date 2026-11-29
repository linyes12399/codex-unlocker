'use strict';
// 分块布局引擎（Codex 26.1029 起）的单元测试：只用自己构造的合成 asar / 合成补丁，不含任何官方应用代码，可在 CI 运行。
// 覆盖：布局判定（平铺 / 分块 / 都不是 / 平铺只丢部分标记）、多文件合计 expect、minExpect、each、optional、
//       variants、按组原子应用（allowPartial）、默认路径、幂等、net 补丁新写法（Yoda + 双引号）。
// 真实 26.1029 官方文件上的命中与行为验证见 test/chunked-real-test.js（本机有安装才跑）。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const core = require('../lib/launcher-core.js');

let checks = 0;
function check(value, message) {
  assert.ok(value, message);
  checks++;
  console.log('  OK   ' + message);
}
function eq(actual, expected, message) {
  assert.deepStrictEqual(actual, expected, message + ' —— 实际 ' + JSON.stringify(actual) + '，期望 ' + JSON.stringify(expected));
  checks++;
  console.log('  OK   ' + message);
}

// 最小 asar：files = { 相对路径: latin1 文本 }（与 writeAsar / mac selftest 同一套 Pickle 头布局）
function buildAsar(file, files) {
  const tree = { files: {} };
  const bufs = [];
  let off = 0;
  for (const [rel, text] of Object.entries(files)) {
    const parts = rel.split('/');
    let node = tree;
    for (let i = 0; i < parts.length - 1; i++) {
      node.files[parts[i]] = node.files[parts[i]] || { files: {} };
      node = node.files[parts[i]];
    }
    const b = Buffer.from(text, 'latin1');
    node.files[parts[parts.length - 1]] = { size: b.length, offset: String(off) };
    bufs.push(b);
    off += b.length;
  }
  const json = Buffer.from(JSON.stringify(tree), 'utf8');
  const payloadLen = Math.ceil((4 + json.length) / 4) * 4;
  const headerSize = 4 + payloadLen;
  const head = Buffer.alloc(16);
  head.writeUInt32LE(4, 0); head.writeUInt32LE(headerSize, 4); head.writeUInt32LE(payloadLen, 8); head.writeUInt32LE(json.length, 12);
  fs.writeFileSync(file, Buffer.concat([head, json, Buffer.alloc(8 + headerSize - 16 - json.length), ...bufs]));
}

const TMP = fs.mkdtempSync(path.join(__dirname, '..', '.tmp-chunked-engine-'));
const P = core.PATCHES_CHUNKED;
const SAVED = P.slice();
// 用合成补丁替换真实补丁表（PATCHES_CHUNKED 是被 chunkedNeedles / applyChunkedPatchSet 直接引用的同一个数组）
function withPatches(list, fn) {
  P.splice(0, P.length, ...list);
  try { return fn(); } finally { P.splice(0, P.length, ...SAVED); }
}
function locate(files, name) {
  const f = path.join(TMP, name + '.asar');
  buildAsar(f, files);
  return core.locateBundles(f);
}
function contentOf(loc) {
  const m = new Map();
  for (const e of Object.values(loc.role)) m.set(e.rel, loc.text(e));
  return m;
}

try {
  console.log('== 真实补丁表的结构自检 ==');
  check(SAVED.length === 14, 'PATCHES_CHUNKED 共 14 条（实际 ' + SAVED.length + '）');
  eq(SAVED.filter(p => p.group === 'effort').length, 7, 'effort 组 7 条');
  eq(SAVED.filter(p => p.group === 'speed').length, 7, 'speed 组 7 条');
  check(SAVED.every(p => typeof p.needle === 'string' && p.needle.length > 0), '每条都有 needle（先筛文件用）');
  check(SAVED.every(p => (p.regex && p.regex.global) || p.old), '每条正则都带 g 标志（命中数与替换数一致）');
  check(new Set(SAVED.map(p => p.note)).size === SAVED.length, '说明（note）互不重复');
  check(SAVED.every(p => typeof p.rep !== 'string' || /^[\x00-\x7f]*$/.test(p.rep)), '字符串型替换全是 ASCII');
  check(/^[\x00-\x7f]*$/.test(core.FLAT_INJ_FN) && /^[\x00-\x7f]*$/.test(core.GROUP_INJ_FN), '注入函数 FLAT/GROUP 全是 ASCII');
  const needles = core.chunkedNeedles();
  check(needles.length === new Set(needles).size && SAVED.every(p => needles.includes(p.needle)), 'chunkedNeedles 去重且覆盖全部 needle');

  console.log('== 布局判定 ==');
  {
    const loc = locate({
      'webview/assets/a.js': 'x=1;f(g,`536305374`);',
      'webview/assets/b.js': 'y="show-ultra-in-model-picker-slider";',
      'webview/assets/c.js': 'z="FastModeToggle";',
      'webview/assets/async/9.deadbeef.js': 'export const w=0;',
    }, 'flat');
    try {
      eq(loc.layout, 'flat', '三个标记都在直接子文件里 -> 平铺布局');
      check(!core.isChunkedRole(loc.role), 'isChunkedRole(平铺) === false');
      eq(Object.keys(loc.role).sort(), ['initial', 'primary', 'shared'], '平铺 role 的键仍是 initial/shared/primary');
      check(Object.values(loc.role).every(Boolean), '平铺三个角色都定位到');
    } finally { fs.closeSync(loc.fd); }
  }
  withPatches([
    { needle: 'NEEDLE_ONE', regex: /NEEDLE_ONE/g, rep: 'x', expect: 1, note: 'n1', group: 'effort' },
    { needle: 'NEEDLE_TWO', regex: /NEEDLE_TWO/g, rep: 'x', expect: 1, note: 'n2', group: 'speed' },
  ], () => {
    {
      const loc = locate({
        'webview/assets/index.js': 'export const a=1;',
        'webview/assets/async/1.aaa.js': 'export const b="NEEDLE_ONE";',
        'webview/assets/async/sub/2.bbb.js': 'export const c="NEEDLE_TWO";',
        'webview/assets/async/3.ccc.js': 'export const d=1;',
        'webview/assets/async/4.ddd.js.map': 'NEEDLE_ONE',
      }, 'chunked');
      try {
        eq(loc.layout, 'chunked', '平铺标记一个都没有、分块文件含 needle -> 分块布局');
        check(core.isChunkedRole(loc.role), 'isChunkedRole(分块) === true');
        eq(Object.keys(loc.role).sort(), ['webview/assets/async/1.aaa.js', 'webview/assets/async/sub/2.bbb.js'], 'role 只含含 needle 的 .js（子目录也扫，.map 与无关文件不进）');
        eq(Object.getOwnPropertySymbols(loc.role).length, 1, '布局标记是 Symbol 键');
        check(!Object.keys(loc.role).some(k => k === 'layout'), 'Object.keys 看不到布局标记（旧调用方遍历 role 不受影响）');
        eq(loc.text(loc.role['webview/assets/async/1.aaa.js']), 'export const b="NEEDLE_ONE";', 'text() 能读到分块文件原文');
      } finally { fs.closeSync(loc.fd); }
    }
    {
      const loc = locate({ 'webview/assets/index.js': 'export const a=1;', 'webview/assets/async/3.ccc.js': 'export const d=1;' }, 'none');
      try {
        eq(loc.layout, 'flat', '两种标记都没有 -> 按平铺返回');
        check(!core.isChunkedRole(loc.role) && Object.values(loc.role).every(v => v === null), '三个角色都是 null（启动器据此报"无法定位 bundle"）');
      } finally { fs.closeSync(loc.fd); }
    }
    {
      const loc = locate({
        'webview/assets/c.js': 'z="FastModeToggle";',
        'webview/assets/async/1.aaa.js': 'export const b="NEEDLE_ONE";',
      }, 'halfflat');
      try {
        eq(loc.layout, 'flat', '平铺只找到部分标记 -> 仍按平铺（不静默切到分块，诊断信息不变）');
        check(loc.role.primary && !loc.role.initial && !loc.role.shared, '只有 primary 定位到，initial/shared 为 null');
      } finally { fs.closeSync(loc.fd); }
    }
  });
  console.log('== 多文件合计 / minExpect / each / optional / variants ==');
  const base = () => new Map([
    ['A', 'FOO(1);FOO(2);'],       // 2 处
    ['B', 'FOO(3);'],               // 1 处
    ['C', 'a FOO b;'],              // 含 needle 但正则（FOO\(\d\)）不命中
    ['D', 'unrelated();'],          // 不含 needle
  ]);
  const roleOf = m => { const r = {}; for (const k of m.keys()) r[k] = { rel: k }; Object.defineProperty(r, core.LAYOUT, { value: 'chunked' }); return r; };
  const apply = (list, m, opts) => withPatches(list, () => core.applyPatchSet(m, roleOf(m), opts));
  const mk = (extra) => Object.assign({ needle: 'FOO', regex: /FOO\((\d)\)/g, rep: 'BAR[$1]', expect: 3, note: 't', group: 'effort' }, extra);
  {
    const m = base();
    const r = apply([mk()], m);
    eq(r.results, [{ note: 't', ok: true, expect: 3, actual: 3, group: 'effort', variant: 0 }], 'actual 是各文件命中数之和（2+1=3），results 六键固定');
    eq([m.get('A'), m.get('B'), m.get('C'), m.get('D')], ['BAR[1];BAR[2];', 'BAR[3];', 'a FOO b;', 'unrelated();'], '每个命中的文件都被改写；含 needle 但无命中、不含 needle 的文件原样不动');
    eq([r.failCount, r.partial, r.skippedGroups], [0, false, []], '默认路径：failCount=0、partial=false');
  }
  {
    const m = base(); const r = apply([mk({ expect: 2 })], m);
    check(r.failCount === 1 && !r.results[0].ok && r.results[0].actual === 3, 'expect 精确相等：3 处 != 2 -> 失配（actual 报实际 3）');
    eq(m.get('A'), 'FOO(1);FOO(2);', '失配时不改内容');
  }
  {
    const r1 = apply([mk({ expect: undefined, minExpect: 3 })], base());
    const r2 = apply([mk({ expect: undefined, minExpect: 4 })], base());
    check(r1.failCount === 0 && r2.failCount === 1, 'minExpect 是"至少"：3>=3 通过，3>=4 失配');
  }
  {
    // each:true：文件 C 含 needle 却没有命中 -> 这条候选不成立（防多份拷贝漏改其中一份）
    const m = base(); const r = apply([mk({ each: true })], m);
    check(r.failCount === 1 && !r.results[0].ok, 'each:true 且有"含 needle 却未命中"的文件 -> 失配');
    eq(m.get('A'), 'FOO(1);FOO(2);', 'each 失配时同样不改内容');
    const m2 = base(); m2.set('C', 'FOO(9);'); m2.set('E', 'FOO(8);');
    const r2 = apply([mk({ each: true, expect: 5 })], m2);
    check(r2.failCount === 0 && r2.results[0].actual === 5, 'each:true 且每个含 needle 的文件都命中 -> 通过（2+1+1+1=5）');
  }
  {
    const r = apply([mk({ needle: 'NOPE', optional: true, expect: 1 })], base());
    eq(r.results[0], { note: 't', ok: true, expect: 1, actual: 0, group: 'effort', variant: 0 }, 'optional 且一处都没命中 = 不适用：ok、actual=0、variant=0');
    const r2 = apply([mk({ needle: 'NOPE', expect: 1 })], base());
    check(r2.failCount === 1, '同样的补丁不是 optional -> 失配');
    const r3 = apply([mk({ optional: true, expect: 1 })], base());
    check(r3.failCount === 1, 'optional 只豁免"零命中"：有命中但数量不符仍然失配');
  }
  {
    // variants：主定义零命中 -> 试变体；变体继承 needle，可自带 regex / expect
    const v = { regex: /BAZ\((\d)\)/g, repFn: (m, d) => 'Q' + d, expect: 1 };
    const m = base(); m.set('B', 'FOO(3);BAZ(7);');
    const r = apply([mk({ regex: /NOMATCH\((\d)\)/g, variants: [v] })], m);
    eq([r.failCount, r.results[0].variant, r.results[0].actual, m.get('B')], [0, 1, 1, 'FOO(3);Q7;'], '主定义未命中 -> 变体 1 生效（继承父 needle，用自己的 expect）');
  }
  console.log('== 按组原子应用 / 默认路径 / 同锚点叠加 / 幂等 / 分发 ==');
  const gp = (group, needle, rep) => ({ needle, regex: new RegExp(needle, 'g'), rep, expect: 1, note: group + ':' + needle, group });
  const mapOf = () => new Map([['X', 'EFF_ONE;SPD_ONE;']]);
  {
    const m = mapOf();
    const r = apply([gp('effort', 'EFF_ONE', 'e1'), gp('effort', 'NOPE_EFF', 'e2'), gp('speed', 'SPD_ONE', 's1')], m, { allowPartial: true });
    eq([r.partial, r.skippedGroups, r.failCount, m.get('X')], [true, ['effort'], 0, 'EFF_ONE;s1;'], 'effort 组有一条失配 -> 整组跳过（含已解析的那条），speed 组照常应用');
    eq(r.results.map(x => x.ok), [true, false, true], 'results 如实反映每条能否解析（被跳过组里已解析的条目仍 ok:true）');
  }
  {
    const m = mapOf();
    const r = apply([gp('effort', 'EFF_ONE', 'e1'), gp('effort', 'NOPE_EFF', 'e2'), gp('speed', 'SPD_ONE', 's1'), gp('speed', 'NOPE_SPD', 's2')], m, { allowPartial: true });
    eq([r.partial, r.skippedGroups, r.failCount, m.get('X')], [false, ['effort', 'speed'], 2, 'EFF_ONE;SPD_ONE;'], '两组都失配 -> 全部跳过、内容原样、failCount=未命中总数、不算 partial');
  }
  {
    const m = mapOf();
    const r = apply([gp('effort', 'EFF_ONE', 'e1'), gp('speed', 'SPD_ONE', 's1')], m, { allowPartial: true });
    eq([r.partial, r.skippedGroups, r.failCount, m.get('X')], [false, [], 0, 'e1;s1;'], '两组都命中 -> 全部应用');
  }
  {
    const m = mapOf();
    const r = apply([gp('effort', 'EFF_ONE', 'e1'), gp('effort', 'NOPE_EFF', 'e2'), gp('speed', 'SPD_ONE', 's1')], m);
    eq([r.failCount, r.partial, m.get('X')], [1, false, 'e1;s1;'], '默认路径（不传 allowPartial）：逐条独立应用，失配只计数不拦其它条');
  }
  {
    // 同一锚点上叠加两条补丁（目录函数里 effort / speed 各插一句 c=c.map(...)）：顺序固定，任一组被跳过另一组仍可独立应用
    const stack = (g, tag) => ({ needle: 'forEach', regex: /return ([\w$]+)\.forEach\(/g, repFn: (m, c) => c + '=' + tag + ';return ' + c + '.forEach(', expect: 1, note: tag, group: g });
    const mk2 = () => new Map([['Y', 'pre;return c.forEach(x);post']]);
    const m = mk2(); apply([stack('effort', 'A'), stack('speed', 'B')], m, { allowPartial: true });
    eq(m.get('Y'), 'pre;c=A;c=B;return c.forEach(x);post', '同锚点两条补丁按表内顺序叠加（后一条匹配前一条的产物）');
    const m2 = mk2(); const r2 = apply([stack('effort', 'A'), stack('speed', 'B'), gp('effort', 'NOPE', 'z')], m2, { allowPartial: true });
    eq([r2.skippedGroups, m2.get('Y')], [['effort'], 'pre;c=B;return c.forEach(x);post'], 'effort 组被跳过 -> speed 的叠加产物不依赖它，仍独立成立');
  }
  {
    const m = base(); const list = [mk()];
    apply(list, m);
    const again = apply(list, m);
    eq([again.failCount, again.results[0].actual, m.get('A')], [1, 0, 'BAR[1];BAR[2];'], '幂等：再应用一次命中 0 处（报失配），不重复注入');
  }
  {
    const m1 = base(), m2 = base(); const list = [mk()];
    const viaDispatch = withPatches(list, () => core.applyPatchSet(m1, roleOf(m1), { allowPartial: true }));
    const direct = withPatches(list, () => core.applyChunkedPatchSet(m2, roleOf(m2), { allowPartial: true }));
    eq(viaDispatch, direct, 'applyPatchSet 遇到分块 role 就是 applyChunkedPatchSet（结果一致）');
    const flat = core.applyPatchSet(new Map(), { initial: null, shared: null, primary: null }, { allowPartial: true });
    check(flat.results.length === core.PATCHES.length, '普通 role（无分块标记）仍走平铺引擎：results 条数 === PATCHES.length');
    eq(flat.failCount, core.PATCHES.filter(p => !p.optional).length, '平铺引擎：定位不到 bundle 时，非 optional 的补丁全部失配');
  }
  console.log('== 26.1106 结构变化：图标条件 / 速度权限 / 网页档位表 ==');
  const iconPatch = SAVED.find(p => p.note === 'Fast: 档位图标显示条件放宽');
  for (const [name, following] of [
    ['后接可见性判断', ',next=!disabled&&null!=icon&&options.availableOptions.length>1'],
    ['后接 hook 调用', ',next=(0,hooks.value)(scope,key)'],
    ['后接新声明', ';let next=(0,hooks.value)(scope,key)'],
  ]) {
    const src = 'const hint="Tooltip for the intelligence selector in the composer",model={accepts:()=>false},hooks={value:()=>37},scope="local",key="picker",options={availableOptions:[1,2]};'
      + 'function draw(busy,request,disabled,icon){let show=!busy&&null==request&&!disabled&&null!=icon&&(0,model.accepts)(scope,key)'
      + following + ';return[show,next]}';
    const m = new Map([['icon', src]]), r = apply([iconPatch], m, { allowPartial: true });
    eq([r.failCount, r.results[0].actual], [0, 1], name + '：图标条件命中一次');
    const before = vm.runInNewContext(src + ';draw'), after = vm.runInNewContext(m.get('icon') + ';draw');
    eq([before(true, null, true, 'bolt')[0], after(true, null, true, 'bolt')[0]], [false, true], name + '：有图标且无预热请求时显示图标');
    eq([after(false, {}, false, 'bolt')[0], after(false, null, false, null)[0]], [false, false], name + '：有预热请求或无图标时仍隐藏');
    eq(after(false, null, false, 'bolt')[1], before(false, null, false, 'bolt')[1], name + '：后继声明行为保持不变');
  }
  {
    const menuPatch = SAVED.find(patch => patch.note === '速度档菜单: 注入 Ultrafast（保留 Fast 兜底）');
    const menuSource = 'const caption={id:"serviceTier.fast.label",defaultMessage:"Fast"},standard={value:null},tiers={normalize:(id,name)=>id==="priority"?"fast":id};'
      + 'function menu(e,t){return[standard,...(t??[]).map(e=>{let t=(0,tiers.normalize)(e.id,e.name);return{value:e.id,icon:t}})]}';
    const iconSource = 'const label={id:"composer.intelligenceDropdown.tooltip",defaultMessage:"Select model"},model={accepts:()=>false},picker={open:()=>23};'
      + 'function draw(busy,request,disabled,icon){let show=!busy&&null==request&&!disabled&&null!=icon&&(0,model.accepts)(null,null),next=(0,picker.open)();return[show,next]}';
    const neighborSource = 'const help={id:"composer.intelligenceDropdown.tooltip",defaultMessage:"Select model"};';
    const menuFile = 'webview/assets/async/speed-menu.js', iconFile = 'webview/assets/async/speed-icon.js', neighborFile = 'webview/assets/async/other-picker.js';
    withPatches([menuPatch, iconPatch], () => {
      const loc = locate({ [menuFile]: menuSource, [iconFile]: iconSource, [neighborFile]: neighborSource }, 'speed-message-ids');
      try {
        eq(loc.layout, 'chunked', '无说明文字时，仍能通过消息 ID 找到速度菜单和图标');
        const content = contentOf(loc);
        const result = core.applyPatchSet(content, loc.role, { allowPartial: true });
        eq(result.skippedGroups, [], '26.1120：速度菜单和图标都命中，速度组不回退');
        const menu = vm.runInNewContext(content.get(menuFile) + ';menu');
        eq(Array.from(menu('test'), option => option.value), [null, 'fast', 'ultrafast'], '无来源档位时显示 Standard / Fast / Ultrafast');
        eq(Array.from(menu('test', [{ id: 'priority', name: 'Fast' }, { id: 'ultrafast', name: 'Ultrafast' }]), option => option.value),
          [null, 'priority', 'ultrafast'], '保留来源档位及标识，Ultrafast 不重复');
        const draw = vm.runInNewContext(content.get(iconFile) + ';draw');
        eq(Array.from(draw(true, null, true, 'bolt')), [true, 23], '已选速度档显示闪电且后继声明保持原行为');
        eq([draw(false, {}, false, 'bolt')[0], draw(false, null, false, null)[0]], [false, false], '有预热请求或无图标时仍隐藏');
        eq(content.get(neighborFile), neighborSource, '只含相同消息 ID 的邻近模块保持原样');
      } finally { fs.closeSync(loc.fd); }
    });
  }
  const accessPatch = SAVED.find(p => p.note === 'Fast/Ultrafast: 速度权限计算函数放行');
  const accessBody = 'let requirements=config.requirements?.featureRequirements,fast=requirements?.fast_mode!==!1;return{fast:fast,ultrafast:"supportsIndependentSpeedModes"in config&&!0===config.supportsIndependentSpeedModes?requirements?.ultrafast_mode!==!1:fast&&requirements?.ultrafast_mode!==!1}';
  for (const [name, src, expr] of [
    ['独立函数', 'function access(config){' + accessBody + '}', 'access'],
    ['导出对象函数', 'const api={W6:function(config){' + accessBody + '}};', 'api.W6'],
  ]) {
    const m = new Map([['access', src]]), r = apply([accessPatch], m, { allowPartial: true });
    eq([r.failCount, r.results[0].actual], [0, 1], name + '：速度权限函数命中一次');
    const before = vm.runInNewContext(src + ';' + expr), after = vm.runInNewContext(m.get('access') + ';' + expr);
    const input = { requirements: { featureRequirements: { fast_mode: false, ultrafast_mode: false } }, supportsIndependentSpeedModes: true };
    eq(JSON.parse(JSON.stringify(before(input))), { fast: false, ultrafast: false }, name + '：原版服从关闭条件');
    eq(JSON.parse(JSON.stringify(after(input))), { fast: true, ultrafast: true }, name + '：补丁后两档都可用');
  }
  const tablePatch = SAVED.find(p => p.note === '滑块解析器: 每个模型 speed 档补齐 Fast/Ultrafast');
  const tableHead = 'function parse(config){let table=config.tiers,alpha=config.internal_groups,extras=["chat"],categories=["a","b"],hidden=[];';
  for (const [name, result, variant] of [
    ['直接返回 alpha 配置', 'return{serviceTiersByModelSlug:table,alphaModelSlugs:config.internal_groups,marker:"keep"}', 0],
    ['返回局部 alpha 变量', 'return{serviceTiersByModelSlug:table,alphaModelSlugs:alpha,...extras.length>0?{chatAlphaOptions:extras}:{},categories:categories.concat().reverse(),...hidden.length>0?{disabledVersionSlugs:hidden}:{},modelConfigBySlug:Object.fromEntries(config.models.flatMap(model=>model==null?[]:[[model.slug,{title:model.title}]])),marker:"keep"}', 1],
  ]) {
    const src = tableHead + result + '}', m = new Map([['table', src]]);
    const r = apply([tablePatch], m, { allowPartial: true });
    eq([r.failCount, r.results[0].actual, r.results[0].variant], [0, 1, variant], name + '：档位表命中一次，optional 不得静默跳过');
    const input = {
      internal_groups: ['alpha'], models: [null, { slug: 'legacy' }, { slug: 'fresh' }, { slug: 'ready' }, { slug: 'empty' }],
      tiers: { legacy: [{ id: 'priority', name: 'Server Fast', description: 'keep' }], ready: [{ id: 'fast', name: 'Fast' }, { id: 'ultrafast', name: 'Ultrafast' }], empty: [] },
    };
    const before = vm.runInNewContext(src + ';parse')(JSON.parse(JSON.stringify(input)));
    const after = vm.runInNewContext(m.get('table') + ';parse')(JSON.parse(JSON.stringify(input)));
    const output = JSON.parse(JSON.stringify(after));
    eq(Object.fromEntries(Object.entries(output.serviceTiersByModelSlug).map(([slug, tiers]) => [slug, tiers.map(t => t.id)])),
      { legacy: ['priority', 'fast', 'ultrafast'], ready: ['fast', 'ultrafast'], empty: ['fast', 'ultrafast'], fresh: ['fast', 'ultrafast'] }, name + '：跳过 null 模型、补齐缺失档位且不重复');
    eq(output.serviceTiersByModelSlug.legacy[0], input.tiers.legacy[0], name + '：服务端原档位内容保留');
    const { serviceTiersByModelSlug: ignoredBefore, ...restBefore } = JSON.parse(JSON.stringify(before));
    const { serviceTiersByModelSlug: ignoredAfter, ...restAfter } = output;
    eq(restAfter, restBefore, name + '：alpha、分类与模型配置保持不变');
    check(/^[\x00-\x7f]*$/.test(m.get('table')), name + '：注入内容全部为 ASCII');
    const once = m.get('table'), again = apply([tablePatch], m, { allowPartial: true });
    eq(JSON.parse(JSON.stringify(vm.runInNewContext(m.get('table') + ';parse')(JSON.parse(JSON.stringify(input))))), output, name + '：二次应用不重复档位');
    eq([again.results[0].actual, m.get('table')], [0, once], name + '：二次应用不重复注入');
  }
  {
    const src = tableHead + 'return{serviceTiersByModelSlug:table,alphaModelSlugs:alpha}}'
      + 'function other(config){return{modelConfigBySlug:Object.fromEntries(config.models.flatMap(model=>[[model.slug,model]]))}}';
    const m = new Map([['table', src]]), r = apply([tablePatch], m, { allowPartial: true });
    eq([r.results[0].actual, m.get('table')], [0, src], '档位表变体不得跨越返回对象去借用另一个函数的 models');
  }
  console.log('== net 补丁：旧写法（反引号）与新写法（Yoda + 双引号）==');
  // 合成的主进程片段（只保留结构，不含官方代码）：参数常量 + 由环境变量生成 -c 覆盖 + app-server 参数函数
  const NET_OLD = 'const Ts=[`-c`,`features.code_mode_host=true`],Es=[{configKey:`chatgpt_base_url`,envVar:`CODEX_APP_SERVER_CHATGPT_BASE_URL`},{configKey:`openai_base_url`,envVar:`CODEX_APP_SERVER_OPENAI_BASE_URL`}];'
    + 'function ec(){let e=Es.flatMap(({configKey:e,envVar:t})=>{let n=process.env[t]?.trim();return n==null||n===``?[]:[`-c`,`${e}=${JSON.stringify(n)}`]});'
    + 'return e.length===0?[...Ts,`app-server`,`--analytics-default-enabled`]:[`app-server`,...Ts,...e,`--analytics-default-enabled`]}';
  const NET_NEW = 'const A=["-c","features.code_mode_host=true"],R=[{configKey:"chatgpt_base_url",envVar:"CODEX_APP_SERVER_CHATGPT_BASE_URL"},{configKey:"openai_base_url",envVar:"CODEX_APP_SERVER_OPENAI_BASE_URL"}];'
    + 'function Q(){let e=R.flatMap(({configKey:e,envVar:t})=>{let r=process.env[t]?.trim();return null==r||""===r?[]:["-c",`${e}=${JSON.stringify(r)}`]});'
    + 'return 0===e.length?[...A,"app-server","--analytics-default-enabled"]:["app-server",...A,...e,"--analytics-default-enabled"]}';
  check(/^[\x00-\x7f]*$/.test(core.NET_INJECT_SRC), '注入函数 NET_INJECT_SRC 全是 ASCII（latin1 读写 bundle 的硬约束）');
  // evalNetArgs 在 vm 上下文里执行，返回的数组属于另一个 realm；deepStrictEqual 会比较原型，所以先拷成本 realm 的数组
  const evalArgs = (t, p) => Array.from(core.evalNetArgs(t, p));
  for (const [name, src, yoda] of [['旧写法', NET_OLD, false], ['新写法', NET_NEW, true]]) {
    const r = core.applyNetPatch(src);
    check(r.ok && r.actual === 1 && core.hasNetPatch(r.text), name + '：命中 1 处，注入成功');
    check(r.text.includes(yoda ? '0===e.length?' : 'e.length===0?') && r.text.includes('.push(...(function launcherOverrides()'), name + '：保留原比较形态并在其前插入 push');
    const r2 = core.applyNetPatch(r.text);
    check(!r2.ok && r2.actual === 0 && r2.text === r.text, name + '：幂等（二次应用命中 0 处、文本不变）');
    // 行为：镜像根目录有覆盖文件 -> 参数里多出 model_catalog_json；没有 -> 与原版一致
    const mirror = path.join(TMP, 'mirror-' + (yoda ? 'new' : 'old'));
    fs.mkdirSync(path.join(mirror, 'app'), { recursive: true });
    const cat = path.join(mirror, 'cat.json');
    fs.writeFileSync(cat, '{}');
    const fake = { execPath: path.join(mirror, 'app', 'ChatGPT.exe'), env: {} };
    const orig = evalArgs(src, fake);
    eq(orig, ['-c', 'features.code_mode_host=true', 'app-server', '--analytics-default-enabled'], name + '：原版参数（无环境变量覆盖）');
    eq(evalArgs(r.text, fake), orig, name + '：补丁后、无覆盖文件 -> 参数与原版完全一致（最坏等于没打补丁）');
    fs.writeFileSync(path.join(mirror, core.NET_OVERRIDES_FILE), JSON.stringify({ version: 1, catalog: cat }));
    const args = evalArgs(r.text, fake);
    eq([args[0], args.includes('model_catalog_json=' + JSON.stringify(cat)), args[args.length - 1]], ['app-server', true, '--analytics-default-enabled'], name + '：有覆盖文件 -> 追加 -c model_catalog_json=…，app-server 子命令与分析开关位置正确');
    const withEnv = evalArgs(r.text, { execPath: fake.execPath, env: { CODEX_APP_SERVER_OPENAI_BASE_URL: 'http://x.test/v1' } });
    check(withEnv.includes('openai_base_url="http://x.test/v1"') && withEnv.includes('model_catalog_json=' + JSON.stringify(cat)), name + '：原有的环境变量覆盖与新增的目录覆盖并存');
  }
  {
    const both = core.applyNetPatch(NET_OLD + ';' + NET_NEW);
    check(!both.ok && both.actual === 2 && both.text === NET_OLD + ';' + NET_NEW, '两种写法同时出现（命中 2 处）-> 拒绝注入、文本不变');
    const none = core.applyNetPatch('function ec(){return 1}');
    check(!none.ok && none.actual === 0, '找不到参数构造代码 -> 命中 0 处、不注入');
    assert.throws(() => core.evalNetArgs('var x=1', { execPath: 'x', env: {} }), /evalNetArgs/);
    checks++; console.log('  OK   evalNetArgs 在没有目标函数时抛出带前缀的中文错误');
  }
} finally {
  P.splice(0, P.length, ...SAVED);
  fs.rmSync(TMP, { recursive: true, force: true });
}
console.log('\n全部通过，共 ' + checks + ' 项检查');
