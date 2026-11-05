'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const core = require('../lib/launcher-core.js');

let checks = 0;
function check(value, message) {
  assert.ok(value, message);
  checks++;
  console.log('  OK   ' + message);
}

function functionSource(text, name, next) {
  const start = text.indexOf('function ' + name + '(');
  const end = text.indexOf(next, start);
  assert.ok(start >= 0 && end > start, '找不到函数 ' + name);
  return text.slice(start, end);
}

function evaluateAccess(source, authMethod, pending, requirements) {
  const cache = Array(10).fill(Symbol.for('react.memo_cache_sentinel'));
  return vm.runInNewContext(source + ';Mxo({hostId:"local"})', {
    Nxo: { c: () => cache },
    gk: {},
    q: () => 'local',
    OT: () => ({ authMethod, isLoading: false }),
    Eu: () => ({ data: requirements, isPending: pending }),
    nC: {},
    Tr: value => ({
      fast: value?.requirements?.featureRequirements?.fast_mode !== false,
      ultrafast: value?.requirements?.featureRequirements?.ultrafast_mode !== false,
    }),
  });
}

function patchInitial(text) {
  const rel = 'webview/assets/app-initial.js';
  const content = new Map([[rel, text]]);
  const result = core.applyPatchSet(content, { initial: { rel } });
  const gate = result.results.find(r => r.note === 'Fast: isServiceTierAllowed 强制 true');
  check(gate && gate.ok && gate.actual === 1, '新版登录方式检查必须实际改写一处，不能按不适用跳过');
  return content.get(rel);
}

const fixture = 'function Mxo(e){let t=(0,Nxo.c)(10),n=q(gk),r=e?.hostId??n,i=OT(r),a=i?.authMethod===`chatgpt`||i?.authMethod===`personalAccessToken`,o=i?.authMethod??null,s={authMethod:o,hostId:r},{data:c,isPending:l}=Eu(nC,s),u=!!i?.isLoading||a&&l,d;d=a&&!u&&c!=null?Tr(c):null;return{serviceTierAccess:d,isLoading:u}}';
const blocked = { requirements: { featureRequirements: { fast_mode: false, ultrafast_mode: false } } };
check(evaluateAccess(fixture, 'apikey', false, blocked).serviceTierAccess === null,
  '原版逻辑可复现：API Key 模式的 serviceTierAccess 是空值');
const fixedFixture = patchInitial(fixture);
for (const auth of ['apikey', 'chatgpt', 'personalAccessToken']) {
  const result = evaluateAccess(fixedFixture, auth, false, blocked);
  check(result.serviceTierAccess.fast === true && result.serviceTierAccess.ultrafast === true,
    auth + ' 模式的两个速度档都被保留');
}
const pending = evaluateAccess(fixedFixture, 'chatgpt', true, undefined);
check(pending.isLoading === true, '保留原有加载状态，等待期间不误报为加载完成');

const sampleDir = path.join(__dirname, '..', 'newest-bundles');
const initialPath = path.join(sampleDir, 'app-initial.js');
const sharedPath = path.join(sampleDir, 'app-shared.js');
if (fs.existsSync(initialPath) && fs.existsSync(sharedPath)) {
  const initial = fs.readFileSync(initialPath, 'latin1');
  const shared = fs.readFileSync(sharedPath, 'latin1');
  const originalAccess = functionSource(initial, 'Mxo', 'var Nxo;');
  check(evaluateAccess(originalAccess, 'apikey', false, blocked).serviceTierAccess === null,
    '真实 26.1013 函数复现 API Key 模式权限为空');
  const patched = patchInitial(initial);
  const access = evaluateAccess(functionSource(patched, 'Mxo', 'var Nxo;'), 'apikey', false, blocked);
  check(access.serviceTierAccess.fast && access.serviceTierAccess.ultrafast,
    '真实 26.1013 函数在补丁后返回两个速度权限');

  const menu = functionSource(patched, '_ir', 'function vir(');
  const allowed = functionSource(shared, 'Wat', 'function Gat(');
  const kind = functionSource(shared, 'Gat', 'function Kat(');
  const normalize = 'const Yue=Gat;';
  const options = vm.runInNewContext(normalize + menu + allowed + kind
    + ';_ir("probe-model",[]).filter(e=>Wat(e.value,access))', {
    GO: {}, Tir: { value: null, iconKind: null }, eot: 'default', $at: 'ultrafast',
    access: access.serviceTierAccess,
    vir: () => 1.5,
    hir: () => '',
    mir: tier => tier.name,
  });
  check(options.length === 3 && options.some(e => e.value === null)
    && options.some(e => e.iconKind === 'fast') && options.some(e => e.iconKind === 'ultrafast'),
  '执行真实菜单映射与权限过滤：无原生速度档的模型仍保留 Standard/Fast/Ultrafast');
  const originalOptions = vm.runInNewContext(normalize + menu + allowed + kind
    + ';_ir("probe-model",[]).filter(e=>Wat(e.value,null))', {
    GO: {}, Tir: { value: null, iconKind: null }, eot: 'default', $at: 'ultrafast',
    vir: () => 1.5, hir: () => '', mir: tier => tier.name,
  });
  check(originalOptions.length === 1, '旧 v15 权限为空时，即使菜单已补齐，仍只剩 Standard');
} else {
  console.log('  SKIP 本机没有 26.1013 样本，真实函数用例跳过');
}
console.log('\n检查 ' + checks + ' 项，all passed');
