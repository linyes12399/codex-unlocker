// Codex 解锁启动器 —— 平台无关核心
// Windows / macOS 启动器共用这一份：补丁定义、补丁应用、asar 读取与重打包、模型目录生成。
// 平台差异（商店/MSIX、exe 内嵌哈希、Codex.app、重签名）全部留在各自的启动器脚本里。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const { execFileSync } = require('child_process');

// ---------- 子进程：输出走临时文件，不用管道 ----------
// 管道 stdio 在部分受限环境（沙箱 / 企业终端防护）会直接 EPERM 失败；
// 文件重定向没有这个限制，同样能拿到退出码与报错文本。
let runSeq = 0;
function runCaptured(file, args, opts = {}) {
  const outDir = os.tmpdir();
  try { fs.mkdirSync(outDir, { recursive: true }); } catch (e) {} // TEMP 目录被清掉/不存在时兜底（沙箱测试里会发生）
  const outFile = path.join(outDir, `codex-run-${process.pid}-${(runSeq++).toString(36)}.out`);
  const fd = fs.openSync(outFile, 'w');
  let status = 0, cause = null;
  try {
    execFileSync(file, args, Object.assign({ windowsHide: true }, opts, { stdio: ['ignore', fd, fd] }));
  } catch (e) {
    status = e.status ?? 1;
    cause = e;
  }
  fs.closeSync(fd);
  let out = '';
  try { out = fs.readFileSync(outFile, 'utf8'); } catch (_) {}
  fs.rmSync(outFile, { force: true });
  if (status !== 0) {
    const err = cause instanceof Error ? cause : new Error(`${file} 退出码 ${status}`);
    err.status = status;
    err.stdout = out;
    err.stderr = out;
    throw err;
  }
  return out;
}

// ---------- 补丁定义（针对商店原版 bundle）----------
// initial = 含 gate 536305374 的最大 bundle；shared = 含 show-ultra-in-model-picker-slider；
// primary = 含 FastModeToggle。按内容定位，不依赖文件名哈希。
const FLAT_BODY = 'for(let t of e){if(t.thinkingEffort==null)continue;let n=r.get(t.slug);if(n==null)r.set(t.slug,n={top:t,hasU:!1,hasM:!1});n.top=t;t.thinkingEffort===`ultra`&&(n.hasU=!0);t.thinkingEffort===`max`&&(n.hasM=!0)}for(let t of r.values()){t.hasU||e.push({...t.top,thinkingEffort:`ultra`,title:`Ultra`,selectedLabel:void 0});t.hasM||e.push({...t.top,thinkingEffort:`max`,title:`Max`,selectedLabel:void 0})}return e';
const FLAT_INJ_FN = '(e=>{let r=new Map;' + FLAT_BODY + '})';
const GROUP_INJ_FN = '(e=>{let r;for(let t of e){r=new Map;for(let n of t.options??[]){if(n.thinkingEffort==null)continue;let i=r.get(n.slug);if(i==null)r.set(n.slug,i={top:n,hasU:!1,hasM:!1});i.top=n;n.thinkingEffort===`ultra`&&(i.hasU=!0);n.thinkingEffort===`max`&&(i.hasM=!0)}if(r.size){t.options=t.options??[];for(let n of r.values()){n.hasU||t.options.push({...n.top,thinkingEffort:`ultra`,title:`Ultra`,selectedLabel:void 0});n.hasM||t.options.push({...n.top,thinkingEffort:`max`,title:`Max`,selectedLabel:void 0})}}}return e})';

// 条目字段：file = 作用角色；note = 中文说明；group = effort/speed（见 applyPatchSet 上方说明）；
// expect = 期望命中数；regex+rep/repFn 或 old+rep = 主定义；
// variants = 旧版本变体写法（可选）：先试主定义，再按声明顺序试变体，第一个"命中数 === expect"的生效。
// minExpect（可选）：只用于 gate 这类"调用点数量会随手新增而语义不变"的补丁——命中数 ≥ minExpect 即算生效。
const PATCHES = [
  {
    file: 'initial',
    // gate 536305374：调用形态 X.get(Y,`ID`) / X(Y,`ID`)，压缩器改名不影响
    regex: /\b\w+(?:\.\w+)?\(\s*\w+\s*,\s*`536305374`\s*\)/g,
    rep: '!0', expect: 5, minExpect: 5,
    note: 'gate 536305374（ultra 保存/使用开关）-> 永远开启',
    group: 'effort',
  },
  {
    file: 'initial',
    old: '!t&&a.includes(i)&&(o=a.filter(e=>e!==i))',
    rep: '!t&&a.includes(i)&&(o=a)', expect: 1,
    note: 'a8r: 不再把 max/ultra 剔出 enabled 列表',
    group: 'effort',
  },
  {
    file: 'initial',
    // 自动降级调用，函数名每版会变，锚定前后稳定字面量
    regex: /(i===`ultra`\)&&await )\w+\(e,n,r,i\)/,
    repFn: (m, g1) => g1 + '0', expect: 1,
    note: 'o8r 自动降级调用 -> 空操作',
    group: 'effort',
  },
  {
    file: 'initial',
    old: 'let u=[],d=null,f=c.some(e=>e.supportedReasoningEfforts.some(({reasoningEffort:e})=>e===`max`)),p=o&&c.some(e=>e.supportedReasoningEfforts.some(({reasoningEffort:e})=>e===`ultra`));return c.forEach(',
    rep: 'let u=[],d=null,f=!0,p=!0;c=c.map(e=>{let t=e.supportedReasoningEfforts??[],n=t.some(t=>t.reasoningEffort===`max`),r=t.some(t=>t.reasoningEffort===`ultra`),i=e.serviceTiers??[],a=i.some(t=>t?.id===`fast`||t?.id===`priority`),s=i.some(t=>t?.id===`ultrafast`);return{...e,supportedReasoningEfforts:[...t,...n?[]:[{reasoningEffort:`max`,description:`max effort`}],...r?[]:[{reasoningEffort:`ultra`,description:`Maximum reasoning with automatic task delegation`}]],serviceTiers:[...i,...a?[]:[{id:`fast`,name:`Fast`,description:`1.5x speed, increased usage`}],...s?[]:[{id:`ultrafast`,name:`Ultrafast`,description:`2x speed, increased usage`}]]}});return c.forEach(',
    expect: 1,
    note: 'K6r: 每个模型目录条目补齐 max/ultra 强度档 + serviceTiers 补齐 fast/ultrafast(修复选中态回读)',
    // 这条同时含 effort（max/ultra 档）与 speed（serviceTiers）内容，按约定归 effort 组：
    // 其 serviceTiers 段为纯内联数组合并、不引用任何其它补丁产物，speed 组被跳过时只是多出一段档位数据。
    group: 'effort',
    // 26.1013 起函数被重写成 lvo(...)：入参从 (c...) 变成解构对象，且 max/ultra 判定内联在 let 里。
    // 变体只替换"判定 + 返回"这一段，保留原函数其余逻辑（含 uvo 可见性判断）。
    variants: [{
      old: 'let d=[],f=null,p=l.some(e=>e.supportedReasoningEfforts.some(({reasoningEffort:e})=>e===`max`)),m=s&&l.some(e=>e.supportedReasoningEfforts.some(({reasoningEffort:e})=>e===`ultra`));return l.forEach(',
      rep: 'let d=[],f=null,p=!0,m=!0;l=l.map(e=>{let t=e.supportedReasoningEfforts??[],n=t.some(t=>t.reasoningEffort===`max`),r=t.some(t=>t.reasoningEffort===`ultra`),i=e.serviceTiers??[],a=i.some(t=>t?.id===`fast`||t?.id===`priority`),s=i.some(t=>t?.id===`ultrafast`);return{...e,supportedReasoningEfforts:[...t,...n?[]:[{reasoningEffort:`max`,description:`max effort`}],...r?[]:[{reasoningEffort:`ultra`,description:`Maximum reasoning with automatic task delegation`}]],serviceTiers:[...i,...a?[]:[{id:`fast`,name:`Fast`,description:`1.5x speed, increased usage`}],...s?[]:[{id:`ultrafast`,name:`Ultrafast`,description:`2x speed, increased usage`}]]}});return l.forEach(',
      expect: 1,
    }],
  },
  {
    file: 'initial',
    // K6r 内层三重过滤（校验函数名每版会变，用 \w+）
    regex: /let e=o\?r\.supportedReasoningEfforts:r\.supportedReasoningEfforts\.filter\(\(\{reasoningEffort:e\}\)=>e!==`ultra`\),n=\(t===`copilot`\?\[e\.find\(e=>e\.reasoningEffort===`medium`\)\?\?\{reasoningEffort:`medium`,description:`medium effort`\}\]:e\)\.filter\(\(\{reasoningEffort:e\}\)=>\w+\(e\)&&i\.has\(e\)\),a=\{\.\.\.r,supportedReasoningEfforts:n\};/,
    rep: 'let n=r.supportedReasoningEfforts,a={...r,supportedReasoningEfforts:n};',
    expect: 1,
    note: 'K6r: 去掉 includeUltra/U_e/enabled 三重过滤',
    group: 'effort',
    // 26.1013：变量名全部改变（o/s -> s、i/a -> a、n/t、r/i），且 copilot 分支与 KNt 校验内联。
    // 替换成"直接用完整档位列表"，等价于同时去掉 includeUltra 过滤、copilot 特判和 enabled 白名单。
    variants: [{
      old: 'let e=s?i.supportedReasoningEfforts:i.supportedReasoningEfforts.filter(({reasoningEffort:e})=>e!==`ultra`),t=(n===`copilot`?[e.find(e=>e.reasoningEffort===`medium`)??{reasoningEffort:`medium`,description:`medium effort`}]:e).filter(({reasoningEffort:e})=>KNt(e)&&a.has(e)),r={...i,supportedReasoningEfforts:t};',
      rep: 'let t=i.supportedReasoningEfforts,r={...i,supportedReasoningEfforts:t};',
      expect: 1,
    }],
  },
  {
    file: 'initial',
    old: 'm=e?.includeUltraReasoningEffort!==!1',
    rep: 'm=!0', expect: 1,
    note: 'd8r: includeUltraReasoningEffort 强制 true',
    group: 'effort',
    // 26.1013：变量名 m -> h（同一 React 组件里的缓存槽序号也变了），表达式本身未变。
    variants: [{ old: 'h=e?.includeUltraReasoningEffort!==!1', rep: 'h=!0', expect: 1 }],
  },
  { // 原 Fast 解锁补丁 #1
    file: 'initial',
    old: 'd=a&&!u&&c!=null&&c?.requirements?.featureRequirements?.fast_mode!==!1',
    rep: 'd=!0', expect: 1,
    note: 'Fast: isServiceTierAllowed 强制 true',
    group: 'speed',
    // 旧版（26.928.x）此处本身就恒为 d=!0（门槛表达式是后来的版本才引入的，实测旧写法命中 0）；
    // identity 变体只用于确认"该条在旧版已等效生效"，不改变内容。
    variants: [
      { old: 'u=!!i?.isLoading||a&&l,d=!0,f;', rep: 'u=!!i?.isLoading||a&&l,d=!0,f;', expect: 1 },
      { old: 'd=a&&!u&&c!=null?Tr(c):null', rep: 'd={fast:!0,ultrafast:!0}', expect: 1 },
    ],
    // 26.1013 返回两个速度权限；旧版返回布尔值，分别保留各自的数据形状。
    optional: true,
  },
  { // 原 isServiceTierAllowed 在新版被内联进 shared 的 Uat()（file=shared，独立成条以便按组应用）
    file: 'shared',
    // 26.1013：模型要求检查与登录方式检查分别控制速度权限。
    // 此处只放行模型要求；上一个条目放行 API Key 模式的登录方式检查。
    regex: /function ([\w$]+)\(e\)\{let t=e\.requirements\?\.featureRequirements,n=t\?\.fast_mode!==!1;return\{fast:n,ultrafast:\(`supportsIndependentSpeedModes`in e&&e\.supportsIndependentSpeedModes===!0\|\|n\)&&t\?\.ultrafast_mode!==!1\}\}/,
    repFn: (m, fn) => 'function ' + fn + '(e){return{fast:!0,ultrafast:!0}}',
    expect: 1,
    note: 'Fast/Ultrafast: 新版 Uat() 放行（等价 isServiceTierAllowed 恒 true）',
    group: 'speed',
    // 只在 26.1013 起才有这个结构；旧版不存在时视为"不适用"，不参与失配统计，也不改内容。
    optional: true,
  },
  // ---- app-shared ----
  { // 函数名每版会变（pgn / Ygn ...），锚定 X(c.length>0?c:l.length>0?l:u) 的形态
    file: 'shared',
    regex: /(?<![\w$])([\w$]+)=([\w$]+\(([\w$]+)\.length>0\?\3:([\w$]+)\.length>0\?\4:[\w$]+\)),/,
    repFn: (m, v, call) => v + '=' + FLAT_INJ_FN + '(' + call + '),',
    expect: 1,
    note: '滑块解析器: options 补 max/ultra 档',
    group: 'effort',
  },
  { // 紧跟在 slider_settings.flatMap 之前的 f=X(s,o,n),p=a,
    file: 'shared',
    regex: /(?<![\w$])([\w$]+)=([\w$]+\([\w$]+,[\w$]+,[\w$]+\)),([\w$]+)=([\w$]+),(?=[\w$]+=t\.slider_settings\.flatMap)/,
    repFn: (m, f, call, p, a) => f + '=' + GROUP_INJ_FN + '(' + call + '),' + p + '=' + FLAT_INJ_FN + '(' + a + '),',
    expect: 1,
    note: '滑块解析器: versionOptions + internalOptions 补 max/ultra 档',
    group: 'effort',
  },
  {
    file: 'shared',
    old: 'return{serviceTiersByModelSlug:_,alphaModelSlugs:',
    rep: '_=((e,r)=>{for(let[t]of r){let i=e[t]??(e[t]=[]);for(const o of [`fast`,`ultrafast`]){i.some(e=>e.id===o)||i.push({id:o,name:o===`fast`?`Fast`:`Ultrafast`,description:``})}}return e})(_,n);return{serviceTiersByModelSlug:_,alphaModelSlugs:',
    expect: 1,
    note: '滑块解析器: 每个模型 speed 档补齐 Fast/Ultrafast（校验+持久化用）',
    group: 'speed',
    // 26.1013：serviceTiersByModelSlug 的构造整体重写（按 service_tier_options + 全局 id 集合过滤），
    // 且旧的 `n` 变量已不存在。锚点改为构造结尾 `return{serviceTiersByModelSlug:_,`，
    // 在 return 之前用"模型 slug 顺序"（t.models）给每个 slug 补齐 fast/ultrafast。
    variants: [{
      old: 'return{serviceTiersByModelSlug:_,alphaModelSlugs:t.internal_groups',
      rep: '_=((e,r)=>{for(const X of r){let i=e[X.slug]??(e[X.slug]=[]);for(const o of [`fast`,`ultrafast`]){i.some(e=>e.id===o)||i.push({id:o,name:o===`fast`?`Fast`:`Ultrafast`,description:``})}}return e})(_,t.models);return{serviceTiersByModelSlug:_,alphaModelSlugs:t.internal_groups',
      expect: 1,
    }],
  },
  { // 原 Fast 解锁补丁 #3 + Ultrafast 档合并（composer ⚡ 菜单的真正数据源）
    // 26.930 及以前：函数名 / 标准档常量 / 档位归一化函数每版会变，全部捕获。
    file: 'shared',
    regex: /function ([\w$]+)\(e,t\)\{return\[([\w$]+),\.\.\.\(t\?\?\[\]\)\.map\(t=>\{let n=([\w$]+)\(t\.id,t\.name\)/,
    repFn: (m, fn, std, norm) => 'function ' + fn + '(e,t){let _t=(t&&t.length>0?t:[{id:"fast",name:"Fast"}]).concat((t??[]).some(t=>' + norm +
      '(t?.id,t?.name)===`ultrafast`)?[]:[{id:`ultrafast`,name:`Ultrafast`}]);return[' + std + ',..._t.map(t=>{let n=' + norm + '(t.id,t.name)',
    expect: 1,
    note: '速度档菜单: 注入 Ultrafast（保留原 Fast 假档兜底）',
    group: 'speed',
    // 旧版形态是 `let _t=t&&t.length>0?t:[{id:"fast",name:"Fast"}];return[sqr,..._t.map(`（没有主定义里直接 concat 的形态），
    // 变体针对旧形态做等价的 Ultrafast 注入。
    // 注意：正则的 4 个捕获组顺序是 fn、prm、std、norm，repFn 必须严格对应；
    // 若给 (t&&t.length>0?...) 再包一层捕获括号会使 std/norm 错位（产物仍能通过 node --check，但注入的调用是错的）。
    variants: [{
      regex: /function ([\w$]+)\(e,t\)\{let ([\w$]+)=t&&t\.length>0\?t:\[\{id:"fast",name:"Fast"\}\];return\[([\w$]+),\.\.\.\2\.map\(t=>\{let n=([\w$]+)\(t\.id,t\.name\)/,
      repFn: (m, fn, prm, std, norm) => 'function ' + fn + '(e,t){let ' + prm + '=(t&&t.length>0?t:[{id:"fast",name:"Fast"}]).concat((t??[]).some(t=>' + norm +
        '(t?.id,t?.name)===`ultrafast`)?[]:[{id:`ultrafast`,name:`Ultrafast`}]);return[' + std + ',...' + prm + '.map(t=>{let n=' + norm + '(t.id,t.name)',
      expect: 1,
    },
    // 26.1013：数据源函数搬到了 initial，且函数名改为 _ir（gir 只是薄包装），形态是
    // `return[Tir,...(t??[]).map(...)]`。这里在 t 里补一个 ultrafast 档位（已有则不动），
    // 并保留标准档常量 Tir 在最前（与旧版语义一致：standard 在前，其余按服务端顺序）。
    {
      regex: /function ([\w$]+)\(e,t\)\{return\[([\w$]+),\.\.\.\(t\?\?\[\]\)\.map\(t=>\{let n=([\w$]+)\(t\.id,t\.name\)/,
      repFn: (m, fn, std, norm) => 'function ' + fn + '(e,t){t=(t&&t.length>0?t:[{id:"fast",name:"Fast"}]).concat((t??[]).some(t=>' + norm +
        '(t?.id,t?.name)===`ultrafast`)?[]:[{id:`ultrafast`,name:`Ultrafast`}]);return[' + std + ',...t.map(t=>{let n=' + norm + '(t.id,t.name)',
      expect: 1,
      file: 'initial',
    }],
  },
  // ---- app-primary ----
  {
    file: 'primary',
    old: '(t==null||r==null||r.includes(I3[t]))',
    rep: '(t==null||r==null||r.includes(I3[t])||t===`max`||t===`ultra`)',
    expect: 1,
    note: 'Xyt: 强度滑块过滤放行 max/ultra',
    group: 'effort',
    // 26.1013：强度过滤改写成 supportedReasoningEfforts.filter(e=>ug(e.reasoningEffort)&&e.reasoningEffort!==`persistent`)。
    // ug 是"已知档位"白名单（不含 max/ultra），等价于旧版 I3 查表；把 ug(...) 条件去掉即放行全部档位。
    variants: [{
      old: 'n.supportedReasoningEfforts.filter(e=>ug(e.reasoningEffort)&&e.reasoningEffort!==`persistent`)',
      rep: 'n.supportedReasoningEfforts.filter(e=>e.reasoningEffort!==`persistent`)',
      expect: 1,
      file: 'primary',
    }],
  },
  { // 原 Fast 解锁补丁 #2a：Mt=!Le&&!fe&&jt!=null&&wd(it,Et)，紧跟 #2b 那一项（变量名每版会变）
    file: 'primary',
    regex: /(?<![\w$])([\w$]+)=![\w$]+&&!([\w$]+)&&([\w$]+)!=null&&[\w$]+\([\w$]+,[\w$]+\),(?=[\w$]+=!\2&&![\w$]+&&[\w$]+&&[\w$]+\.availableOptions\.length>1)/,
    repFn: (m, v, fe, icon) => v + '=!' + fe + '&&' + icon + '!=null,',
    expect: 1,
    note: 'Fast: 档位图标显示条件放宽',
    group: 'speed',
    // 旧版没有 !Le / wd(it,Et) 门槛，形态即主定义替换后的结果；identity 变体确认已等效生效。
    // 26.1013：条件改写成 Qt=!Ge&&et==null&&!q&&Zt!=null&&Bc(St,Gt)。
    // Bc 是"该档位是否可用"的判定（对应旧版 isServiceTierAllowed），Ultrafast 被它挡掉，
    // 所以这里同时去掉 Bc(...) 门槛与 !q（实验标记）。
    variants: [
      { old: 'Mt=!fe&&jt!=null,', rep: 'Mt=!fe&&jt!=null,', expect: 1 },
      {
        regex: /(?<![\w$])([\w$]+)=![\w$]+&&([\w$]+)==null&&![\w$]+&&([\w$]+)!=null&&[\w$]+\([\w$]+,[\w$]+\)(?=,[\w$]+=!)/,
        repFn: (m, v, et, icon) => v + '=' + et + '==null&&' + icon + '!=null',
        expect: 1,
      },
    ],
  },
  { // 原 Fast 解锁补丁 #2b：Nt=!fe&&!ce&&Ve&&Re.availableOptions.length>1
    file: 'primary',
    // 26.1013：$t=!q&&!ge&&at!=null&&nt.availableOptions.length>1（两个 !x，且中间有 !=null）
    regex: /(?<![\w$])([\w$]+)=![\w$]+&&![\w$]+&&[\w$]+!=null&&[\w$]+\.availableOptions\.length>1(?![\w$])/,
    repFn: (m, v) => v + '=!0',
    expect: 1,
    note: 'Fast: 模型选择器显示条件放宽',
    group: 'speed',
    // 26.930：Nt=!fe&&!ce&&Ve&&Re.availableOptions.length>1（没有 !=null）
    // 26.928：没有 availableOptions.length>1 门槛（identity 确认已等效生效）。
    variants: [
      {
        regex: /(?<![\w$])([\w$]+)=![\w$]+&&![\w$]+&&[\w$]+&&[\w$]+\.availableOptions\.length>1(?![\w$])/,
        repFn: (m, v) => v + '=!0',
        expect: 1,
      },
      { old: 'Nt=!fe&&!ce,', rep: 'Nt=!fe&&!ce,', expect: 1 },
    ],
  },
  { // 强制请求体包含 service_tier（变量名每版会变）
    file: 'initial',
    regex: /service_tier:([\w$]+)\?\?void 0,(?=system_hints:)/,
    repFn: (m, v) => 'service_tier:' + v + '||"ultrafast",',
    expect: 1,
    note: '强制请求体包含 service_tier（默认 ultrafast）',
    group: 'speed',
  },
];

// ---------- 分块布局的补丁集（Codex 26.1029 起）----------
// 26.1029 把前端从 3 个平铺大 bundle（app-initial/shared/primary）改成 rspack 异步分块：
//   webview/assets/async/<模块序号>.<哈希>.js（ESM，开头是 `export const __rspack_esm_id=...`），
//   同一份源码可能在多个分块里各有一份拷贝；字符串由反引号改成双引号，比较改成 Yoda 形式（"ultra"===e）。
// 因此不能再按"角色 -> 单个文件"定位，改为按内容：
//   needle = 目标文件里必然出现的稳定字面量（先筛文件，只读这些文件）；
//   expect / minExpect 是**所有目标文件合计**的命中数；补丁会作用到每一个命中的文件；
//   each:true = 额外要求"每个含 needle 的文件都至少命中一次"（多份拷贝的模块用它防止漏改某一份——
//     拷贝数会随分块策略变化，所以这类补丁用 minExpect:1 而不是写死拷贝数）。
// 其余字段（regex/old、rep/repFn、group、optional、variants）与 PATCHES 完全一致；
// 全部正则带 g 标志，命中数与替换数一致。锚点只用稳定字面量，混淆名一律用捕获组带进替换串。
// 分组沿用 effort / speed 两组，且两组互不引用对方的产物（同一处锚点上的两条补丁各自只插自己的语句），
// 任一组整体失配时另一组仍可独立应用。

// 模型目录条目：补齐 max / ultra 强度档（effort 组）
const CHUNK_EFFORT_MAP_FN = 'e=>{let t=e.supportedReasoningEfforts??[],n=t.some(t=>t.reasoningEffort==="max"),r=t.some(t=>t.reasoningEffort==="ultra");return{...e,supportedReasoningEfforts:[...t,...n?[]:[{reasoningEffort:"max",description:"max effort"}],...r?[]:[{reasoningEffort:"ultra",description:"Maximum reasoning with automatic task delegation"}]]}}';
// 模型目录条目：补齐 fast / ultrafast 速度档（speed 组；修复选中态回读——所选档位必须在该模型的 serviceTiers 里）
const CHUNK_TIER_MAP_FN = 'e=>{let i=e.serviceTiers??[],a=i.some(t=>t?.id==="fast"||t?.id==="priority"),s=i.some(t=>t?.id==="ultrafast");return{...e,serviceTiers:[...i,...a?[]:[{id:"fast",name:"Fast",description:"1.5x speed, increased usage"}],...s?[]:[{id:"ultrafast",name:"Ultrafast",description:"2x speed, increased usage"}]]}}';
// 速度权限：永远放行 Fast / Ultrafast（API Key / 自定义供应商登录方式下原版返回 null，会把非 Standard 档全部过滤掉）
const CHUNK_SPEED_ACCESS = '{fast:!0,ultrafast:!0}';
// 网页配置的模型档位表：原表上补齐缺失档位，跳过 null 模型
const CHUNK_TIERS_BY_SLUG_FN = '((e,r)=>{for(const m of r){if(m==null)continue;let i=e[m.slug]??(e[m.slug]=[]);for(const o of ["fast","ultrafast"]){i.some(e=>e.id===o)||i.push({id:o,name:o==="fast"?"Fast":"Ultrafast",description:""})}}return e})';
// 目录函数（Xvtr）内部的 max/ultra 判定与返回语句，各条补丁共用的稳定字面量
const CHUNK_CATALOG_NEEDLE = 'hasModelSupportingMaxReasoningEffort:';
const CHUNK_CATALOG_RETURN = /return ([\w$]+)\.forEach\(([\w$]+)=>\{if\(function\(\{additionalAvailableModels:/g;
const CHUNK_SPEED_MENU_RULE = {
  regex: /function ([\w$]+)\(e,t\)\{return\[([\w$]+),\.\.\.\(t\?\?\[\]\)\.map\(e=>\{let t=\(0,([\w$]+)\.([\w$]+)\)\(e\.id,e\.name\)/g,
  repFn: (match, name, standard, namespace, normalize) => 'function ' + name + '(e,t){t=(t&&t.length>0?t:[{id:"fast",name:"Fast"}]).concat((t??[]).some(e=>(0,' + namespace + '.' + normalize + ')(e?.id,e?.name)==="ultrafast")?[]:[{id:"ultrafast",name:"Ultrafast"}]);return[' + standard + ',...t.map(e=>{let t=(0,' + namespace + '.' + normalize + ')(e.id,e.name)',
  expect: 1,
};
const CHUNK_SPEED_ICON_RULE = {
  regex: /([\w$]+)=![\w$]+&&null==([\w$]+)&&![\w$]+&&null!=([\w$]+)&&\(0,[\w$]+\.[\w$]+\)\([\w$]+,[\w$]+\)(?=[,;])/g,
  repFn: (match, visible, request, icon) => visible + '=null==' + request + '&&null!=' + icon,
  expect: 1,
};

const PATCHES_CHUNKED = [
  // ================= effort 组 =================
  {
    needle: '536305374',
    // gate 536305374：调用形态 X.get(Y.JW,"ID") / X(Y.JW,"ID") / (0,a.b)(X,"ID")，全部替换成 !0；
    // 负向后行断言防止从 a.b.get(...) 链的中间开始匹配（会留下悬空的 a.）
    regex: /(?<![\w$.])(?:\(0,[\w$]+\.[\w$]+\)|[\w$]+(?:\.[\w$]+)*)\(\s*[\w$]+(?:\.[\w$]+)*\s*,\s*"536305374"\s*\)/g,
    rep: '!0', expect: 5, minExpect: 5, each: true,
    note: 'gate 536305374（ultra 保存/使用开关）-> 永远开启',
    group: 'effort',
  },
  {
    needle: CHUNK_CATALOG_NEEDLE,
    // 目录函数里"是否有模型支持 max / ultra"两个布尔量 -> 恒为真（也让设置页的 Max/Ultra 开关可见）
    regex: /(let [\w$]+=\[\],[\w$]+=null,)([\w$]+)=([\w$]+)\.some\(e=>e\.supportedReasoningEfforts\.some\(\(\{reasoningEffort:e\}\)=>"max"===e\)\),([\w$]+)=[\w$]+&&\3\.some\(e=>e\.supportedReasoningEfforts\.some\(\(\{reasoningEffort:e\}\)=>"ultra"===e\)\);(?=return \3\.forEach\()/g,
    repFn: (m, head, mx, c, ul) => head + mx + '=!0,' + ul + '=!0;',
    expect: 1,
    note: '目录函数: hasMax / hasUltra 判定 -> 恒为真',
    group: 'effort',
  },
  {
    needle: CHUNK_CATALOG_NEEDLE,
    regex: CHUNK_CATALOG_RETURN,
    repFn: (m, c, i) => c + '=' + c + '.map(' + CHUNK_EFFORT_MAP_FN + ');return ' + c + '.forEach(' + i + '=>{if(function({additionalAvailableModels:',
    expect: 1,
    note: '目录函数: 每个模型条目补齐 max / ultra 强度档',
    group: 'effort',
  },
  {
    needle: CHUNK_CATALOG_NEEDLE,
    // 目录函数内层三重过滤（includeUltra / copilot 特判 / enabled 白名单）-> 直接用完整档位列表
    regex: /let e=([\w$]+)\?([\w$]+)\.supportedReasoningEfforts:\2\.supportedReasoningEfforts\.filter\(\(\{reasoningEffort:e\}\)=>"ultra"!==e\),t=\("copilot"===([\w$]+)\?\[e\.find\(e=>"medium"===e\.reasoningEffort\)\?\?\{reasoningEffort:"medium",description:"medium effort"\}\]:e\)\.filter\(\(\{reasoningEffort:e\}\)=>\(0,[\w$]+\.[\w$]+\)\(e\)&&[\w$]+\.has\(e\)\),([\w$]+)=\{\.\.\.\2,supportedReasoningEfforts:t\};/g,
    repFn: (m, flag, model, auth, out) => 'let t=' + model + '.supportedReasoningEfforts,' + out + '={...' + model + ',supportedReasoningEfforts:t};',
    expect: 1,
    note: '目录函数: 去掉 includeUltra / copilot / enabled 三重过滤',
    group: 'effort',
  },
  {
    needle: 'Reasoning effort preferences are unavailable',
    // "已启用的强度档"集合（composer 与目录函数都用它过滤）：两个来源分支都补上 max / ultra
    // （第二分支的读取可能返回 null，先兜底成空数组再展开）
    regex: /new Set\(([\w$]+)\(([\w$]+)\)\?\?([\w$]+)\):new Set\(\(0,([\w$]+)\.([\w$]+)\)\(([\w$]+),([\w$]+\.[\w$]+\.enabledReasoningEfforts)\)\)/g,
    repFn: (m, get, vis, def, ns, fn, e, key) => 'new Set([...(' + get + '(' + vis + ')??' + def + '),"max","ultra"]):new Set([...((0,' + ns + '.' + fn + ')(' + e + ',' + key + ')??[]),"max","ultra"])',
    expect: 1,
    note: '已启用强度档集合: 补上 max / ultra',
    group: 'effort',
  },
  { // ChatGPT 网页配置的滑块解析结果：options 补 max / ultra（ChatGPT 登录的 Work 模式用）
    needle: 'internalOptions:',
    regex: /\.\.\.([\w$]+)\.length>0\?\{internalOptions:\1\}:\{\},options:([\w$]+),/g,
    repFn: (m, d, c) => '...(' + d + '=' + FLAT_INJ_FN + '(' + d + ')).length>0?{internalOptions:' + d + '}:{},options:' + c + '=' + FLAT_INJ_FN + '(' + c + '),',
    expect: 1,
    note: '滑块解析器: options + internalOptions 补 max/ultra 档',
    group: 'effort',
    optional: true,
  },
  {
    needle: 'versionOptions:',
    regex: /\.\.\.([\w$]+)\.length>0\?\{versionOptions:\1\}:\{\}/g,
    repFn: (m, o) => '...(' + o + '=' + GROUP_INJ_FN + '(' + o + ')).length>0?{versionOptions:' + o + '}:{}',
    expect: 1,
    note: '滑块解析器: versionOptions 补 max/ultra 档',
    group: 'effort',
    optional: true,
  },
  // ================= speed 组 =================
  {
    needle: CHUNK_CATALOG_NEEDLE,
    regex: CHUNK_CATALOG_RETURN,
    repFn: (m, c, i) => c + '=' + c + '.map(' + CHUNK_TIER_MAP_FN + ');return ' + c + '.forEach(' + i + '=>{if(function({additionalAvailableModels:',
    expect: 1,
    note: '目录函数: serviceTiers 补齐 fast/ultrafast（修复选中态回读）',
    group: 'speed',
  },
  { // 速度权限的产出点：原版只有 ChatGPT 登录等方式才非 null，API Key / 自定义供应商为 null -> 菜单被过滤成只剩 Standard
    // 这个模块在多个分块里各有一份拷贝，必须每份都改（each:true）
    needle: '={serviceTierAccess:',
    regex: /([\w$]+)=[\w$]+&&![\w$]+&&null!=[\w$]+\?\(0,[\w$]+\.[\w$]+\)\([\w$]+\):null(?=,[\w$]+\[\d+\]=[\w$]+,[\w$]+\[\d+\]=[\w$]+,[\w$]+\[\d+\]=[\w$]+,[\w$]+\[\d+\]=\1\):\1=)/g,
    repFn: (m, v) => v + '=' + CHUNK_SPEED_ACCESS,
    expect: 1, minExpect: 1, each: true,
    note: 'Fast/Ultrafast: 速度权限恒为 {fast,ultrafast}',
    group: 'speed',
  },
  { // 速度权限的计算函数（W6）：其它页面（设置/自动化等）直接调用它，一并放行
    // 26.1029 是独立 function 声明；26.1106 起收进导出对象（W6:function(e){…}），两种形态都要覆盖
    needle: 'supportsIndependentSpeedModes',
    regex: /((?:function [\w$]+\([\w$]+\)|[\w$]+:function\([\w$]+\))\{)let [\w$]+=[\w$]+\.requirements\?\.featureRequirements,[\w$]+=[\w$]+\?\.fast_mode!==!1;return\{fast:[\w$]+,ultrafast:"supportsIndependentSpeedModes"in [\w$]+&&!0===[\w$]+\.supportsIndependentSpeedModes\?[\w$]+\?\.ultrafast_mode!==!1:[\w$]+&&[\w$]+\?\.ultrafast_mode!==!1\}\}/g,
    repFn: (m, head) => head + 'return' + CHUNK_SPEED_ACCESS + '}',
    expect: 1,
    note: 'Fast/Ultrafast: 速度权限计算函数放行',
    group: 'speed',
    optional: true,
  },
  { // 速度档菜单的数据源：保证至少有 Fast 与 Ultrafast（Standard 在前，其余按服务端顺序）
    needle: 'Label for the Fast service tier',
    ...CHUNK_SPEED_MENU_RULE,
    variants: [{ ...CHUNK_SPEED_MENU_RULE, needle: 'id:"serviceTier.fast.label"' }],
    note: '速度档菜单: 注入 Ultrafast（保留 Fast 兜底）',
    group: 'speed',
  },
  { // composer 的档位图标：去掉"该模型是否支持当前档位"的校验与实验/模式标记，只留"没有进行中的预热请求且档位有图标"
    // 结尾只要求"这条声明到此为止"（后面是 , 或 ;）：26.1029 后面紧跟 ",X=!…"，26.1106 起紧跟 ",X=(0,…)(…)"，不能绑定下一条声明的形状
    needle: 'Tooltip for the intelligence selector in the composer',
    ...CHUNK_SPEED_ICON_RULE,
    variants: [{ ...CHUNK_SPEED_ICON_RULE, needle: 'id:"composer.intelligenceDropdown.tooltip"' }],
    note: 'Fast: 档位图标显示条件放宽',
    group: 'speed',
  },
  { // 强制请求体包含 service_tier（变量名每版会变）
    needle: '??void 0,system_hints:',
    regex: /service_tier:([\w$]+)\?\?void 0,(?=system_hints:)/g,
    repFn: (m, v) => 'service_tier:' + v + '||"ultrafast",',
    expect: 1,
    note: '强制请求体包含 service_tier（默认 ultrafast）',
    group: 'speed',
  },
  { // ChatGPT 网页配置里每个模型的档位表：补齐 fast/ultrafast（Work 模式校验/持久化档位用；models 里可能有 null 项）
    needle: 'serviceTiersByModelSlug:',
    regex: /return\{serviceTiersByModelSlug:([\w$]+),alphaModelSlugs:([\w$]+)\.internal_groups/g,
    repFn: (m, x, o) => 'return{serviceTiersByModelSlug:' + CHUNK_TIERS_BY_SLUG_FN + '(' + x + ',' + o + '.models),alphaModelSlugs:' + o + '.internal_groups',
    variants: [{
      // 26.1106 把 alphaModelSlugs 提前算成局部变量；从同一返回对象的 modelConfigBySlug 取配置变量
      // 只跨过普通字段与单层对象，不能越过 return 对象的结束括号去匹配别的函数
      regex: /(return\{serviceTiersByModelSlug:)([\w$]+)(,alphaModelSlugs:[\w$]+,(?:[^{};]|\{[^{};]*\})*?modelConfigBySlug:Object\.fromEntries\()([\w$]+)\.models/g,
      repFn: (m, head, x, tail, o) => head + CHUNK_TIERS_BY_SLUG_FN + '(' + x + ',' + o + '.models)' + tail + o + '.models',
      expect: 1,
    }],
    expect: 1,
    note: '滑块解析器: 每个模型 speed 档补齐 Fast/Ultrafast',
    group: 'speed',
    optional: true,
  },
];

// bundle 定位标记（按内容定位，不依赖文件名哈希）
const BUNDLE_MARKERS = {
  initial: '536305374',
  shared: 'show-ultra-in-model-picker-slider',
  primary: 'FastModeToggle',
};
// webview bundle 在 asar 内的路径形态：webview/assets/<name>.js
const BUNDLE_RE = /^webview\/assets\/[^/]+\.js$/;
const BUNDLE_MAX_SIZE = 30 * 1024 * 1024;
// 分块布局（26.1029 起）：webview/assets 下任意深度的 .js（async/ 子目录里有上万个，含各语言包）
const CHUNK_RE = /^webview\/assets\/(?:[^/]+\/)*[^/]+\.js$/;
// role 对象上的布局标记：用 Symbol 键，Object.keys/entries/values 与 JSON.stringify 都看不到它，
// 旧调用方（遍历 role 的启动器、mac 版）因此不会被一个多出来的 "layout" 键干扰
const LAYOUT = Symbol('codex-bundle-layout');
function isChunkedRole(role) {
  return !!role && role[LAYOUT] === 'chunked';
}
// 分块补丁集用到的全部 needle（含变体里单独声明的），去重
function chunkedNeedles() {
  const set = new Set();
  for (const p of PATCHES_CHUNKED) for (const c of candidatesOf(p)) {
    const n = c.needle || p.needle;
    if (n) set.add(n);
  }
  return [...set];
}

// ---------- 通用工具 ----------
function sha256File(p) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(p, 'r');
  const buf = Buffer.alloc(8 * 1024 * 1024);
  let n;
  while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  fs.closeSync(fd);
  return h.digest('hex');
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// ---------- asar ----------
// asar 头是两个 Chromium Pickle：[4][headerSize] + [payloadLen][jsonLen][json][补齐到 4 字节]
// 数据区从 8 + headerSize 开始；json 长度不是 4 的倍数时，16 + jsonLen 会偏几个字节
function readAsar(p) {
  const fd = fs.openSync(p, 'r');
  const b = Buffer.alloc(16);
  fs.readSync(fd, b, 0, 16, 0);
  const headerSize = b.readUInt32LE(4);
  const jsonLen = b.readUInt32LE(12);
  const jsonBuf = Buffer.alloc(jsonLen);
  fs.readSync(fd, jsonBuf, 0, jsonLen, 16);
  fs.closeSync(fd);
  return { header: JSON.parse(jsonBuf.toString('utf8')), jsonLen, jsonBuf, dataBase: 8 + headerSize };
}

// 展平 header 里的文件表（跳过 unpacked 条目）
function listAsarEntries(header) {
  const entries = [];
  (function collect(node, p) {
    if (node.files) { for (const k of Object.keys(node.files)) collect(node.files[k], p + '/' + k); return; }
    if (node.size === undefined || node.unpacked) return;
    entries.push({ node, rel: p.slice(1), offset: Number(node.offset), size: node.size });
  })(header, '');
  return entries;
}

function integrityOf(buf) {
  const blocks = [];
  for (let i = 0; i < buf.length; i += 4194304) blocks.push(sha256Hex(buf.subarray(i, Math.min(buf.length, i + 4194304))));
  return { algorithm: 'SHA256', hash: sha256Hex(buf), blockSize: 4194304, blocks };
}

function readAsarEntry(fd, dataBase, e) {
  const b = Buffer.alloc(e.size);
  fs.readSync(fd, b, 0, e.size, dataBase + e.offset);
  return b;
}

// 按内容标记定位 bundle；只读候选文件。
//   平铺布局（26.1013 及以前）：role = { initial, shared, primary }，每项是 asar 条目（最大命中项）或 null。
//   分块布局（26.1029 起）：三个标记在 webview/assets 的直接子文件里一个都找不到 -> 退到 locateChunked，
//     role = { <相对路径>: asar 条目 }（只含"含任一补丁 needle"的文件），并带 LAYOUT 标记（isChunkedRole）。
//   只在"三个角色全缺"时才尝试分块：平铺布局里个别标记丢了仍按平铺报错（"无法定位 bundle: xxx"），诊断信息不变。
function locateBundles(asarPath) {
  const { header, dataBase } = readAsar(asarPath);
  const fd = fs.openSync(asarPath, 'r');
  try {
    const files = listAsarEntries(header).filter(e => BUNDLE_RE.test(e.rel) && e.size < BUNDLE_MAX_SIZE);
    const cache = new Map();
    const text = e => {
      let s = cache.get(e.rel);
      if (s === undefined) { s = readAsarEntry(fd, dataBase, e).toString('latin1'); cache.set(e.rel, s); }
      return s;
    };
    const role = {};
    for (const [name, marker] of Object.entries(BUNDLE_MARKERS)) {
      let best = null;
      for (const e of files) {
        if (!text(e).includes(marker)) continue;
        if (!best || e.size > best.size) best = e;
      }
      role[name] = best || null;
    }
    if (Object.values(role).every(v => !v)) {
      const chunked = locateChunked(header, dataBase, fd, cache);
      if (chunked) return { header, dataBase, fd, files: chunked.files, text, role: chunked.role, layout: 'chunked' };
    }
    return { header, dataBase, fd, files, text, role, layout: 'flat' };
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
}

// 分块布局的定位：扫 webview/assets 下所有 .js（实测 26.1029 约 9000 个、460MB，Buffer.includes 全扫约 1~2 秒），
// 把含任一补丁 needle 的文件记进 role，文本（latin1）顺手放进 cache 供 text() 复用；一个都没有返回 null。
function locateChunked(header, dataBase, fd, cache) {
  const needles = chunkedNeedles().map(n => Buffer.from(n, 'latin1'));
  const files = listAsarEntries(header).filter(e => CHUNK_RE.test(e.rel) && e.size < BUNDLE_MAX_SIZE);
  const role = {};
  for (const e of files) {
    const buf = readAsarEntry(fd, dataBase, e);
    if (!needles.some(n => buf.includes(n))) continue;
    role[e.rel] = e;
    cache.set(e.rel, buf.toString('latin1'));
  }
  if (!Object.keys(role).length) return null;
  Object.defineProperty(role, LAYOUT, { value: 'chunked' }); // 不可枚举：Object.keys/entries 看不到
  return { files, role };
}

// ---------- 补丁应用 ----------
// 分组（group）：effort = Max/Ultra 思考强度相关（9 条）；speed = Fast/Ultrafast 速度档 / service_tier 相关（6 条）。
// 两组之间**不存在代码耦合**，依据（逐条核对 15 条补丁的替换产物，实测）：
//   - 15 条替换产物全部是自包含的（内联 IIFE 或只引用当前作用域已有的局部变量），
//     没有任何"一组注入的标识符被另一组引用"的形态，因此任一组被整体跳过时另一组仍可独立应用；
//   - 唯一横跨两组内容的是 K6r 条目（同一处替换里既补 max/ultra 强度档、又补 serviceTiers 的 fast/ultrafast），
//     归 effort 组：其 serviceTiers 段是纯内联数组合并、不引用任何其他补丁产物，
//     speed 组被跳过时只是保留了一段多出的档位数据，不影响 effort 组自身；
//   - 独立验证：旧版样本上单独应用 effort 组（9/9）、单独应用 speed 组（6/6），两者都通过 node --check。
// 各补丁作用区域互不重叠：原文上的命中数与顺序应用后的命中数一致（新旧样本 15/15 实测，
// 且 patch-test 断言"按组应用"与"逐条默认应用"的产物逐字节相同）。

// 试一条"候选写法"在文本上的命中数
function countCand(cand, s) {
  return cand.regex ? (s.match(new RegExp(cand.regex.source, 'g')) || []).length
                    : s.split(cand.old).length - 1;
}
// 执行一条"候选写法"的替换（只在命中数 === expect 后调用）
function runCand(cand, s) {
  if (cand.regex) {
    return cand.repFn ? s.replace(new RegExp(cand.regex.source, cand.regex.flags), cand.repFn)
                      : s.replace(new RegExp(cand.regex.source, cand.regex.flags), cand.rep);
  }
  return s.split(cand.old).join(cand.rep);
}
// 主定义在前、变体按声明顺序在后
function candidatesOf(p) {
  return [p].concat(p.variants || []);
}
// 某个候选作用在哪个角色上：候选自己声明了 file 就用它（跨 bundle 的新版写法），否则跟随补丁
function candFile(p, cand) {
  return cand.file || p.file;
}

// 应用整份补丁集；content: Map<rel, latin1 字符串>；role: {initial|shared|primary -> {rel}}
// opts.allowPartial === true 时按 group 原子应用：
//   某组有任何一条（主定义与全部变体都）找不到 -> 整组跳过，被跳过组的改动不留在 content 里；
//   至少一组完整命中 -> 只应用完整命中的组，failCount 只统计已应用组内的未命中（此时应为 0），partial=true；
//   所有组都被跳过 -> 不进入 partial 成功路径（content 不改动），failCount=未命中总数，partial=false。
// 不传 opts 时与旧版行为完全一致（macOS 版按 2 参调用依赖这条路径）。
// 返回 { failCount, results, skippedGroups, partial }；
// results 每项固定 { note, ok, expect, actual, group, variant }（variant: 0=主定义，1..n=变体序号，-1=未命中）。
// ok 表示该条是否解析出可生效的写法（不是"是否已写入 content"）：被跳过组里已解析的条目仍为 ok:true，
// 其改动不落 content；组级是否应用由 skippedGroups / partial 表达（§10.2 的冻结语义，消费方据此换算报告）。
// 该条候选写法是否成立：expect 精确相等；minExpect 是"至少这么多"（用于调用点会随手新增的 gate）
function candHit(cand, n) {
  return cand.minExpect != null ? n >= cand.minExpect : n === cand.expect;
}function applyPatchSet(content, role, opts = {}) {
  // 分块布局（26.1029 起）走独立实现：补丁作用于多个文件，命中数是合计值。平铺布局的下面整段保持原样。
  if (isChunkedRole(role)) return applyChunkedPatchSet(content, role, opts);
  const allowPartial = opts.allowPartial === true;

  if (!allowPartial) {
    // ---- 默认路径：逐条独立应用（旧行为）----
    const results = [];
    let failCount = 0;
    for (const p of PATCHES) {
      const cands = candidatesOf(p);
      let variant = -1, actual = 0;
      for (let i = 0; i < cands.length; i++) {
        const fileRole = candFile(p, cands[i]);
        const rel = role[fileRole] && role[fileRole].rel;
        if (!rel) { if (i === 0) actual = 0; continue; } // 该 bundle 没定位到：候选不成立
        const cur = content.get(rel);
        const n = countCand(cands[i], cur);
        if (i === 0) actual = n; // 未命中时报"主定义命中数"（与旧版对外语义一致）
        if (candHit(cands[i], n)) {
          variant = i; actual = n;
          content.set(rel, runCand(cands[i], cur));
          break;
        }
      }
      if (variant >= 0) results.push({ note: p.note, ok: true, expect: p.expect, actual, group: p.group, variant });
      else if (p.optional) {
        // 该结构在本版本不存在（例如 26.1013 才引入的 Uat）：视为不适用，记 ok 且不改内容。
        // 仍然只返回固定的六个键（对外契约不变）：ok=true / variant=0 / actual=0 即"不适用"。
        results.push({ note: p.note, ok: true, expect: p.expect, actual: 0, group: p.group, variant: 0 });
      }
      else { failCount++; results.push({ note: p.note, ok: false, expect: p.expect, actual, group: p.group, variant: -1 }); }
    }
    return { failCount, results, skippedGroups: [], partial: false };
  }

  // ---- allowPartial：按 group 原子应用 ----
  // 第一轮（只读）：在原文上解析每条补丁能生效的写法（主定义 -> 变体）
  const resolved = PATCHES.map(p => {
    const cands = candidatesOf(p);
    const textOf = i => {
      const fileRole = candFile(p, cands[i]);
      const rel = role[fileRole] && role[fileRole].rel;
      return rel ? content.get(rel) : null;
    };
    const mainCount = textOf(0) == null ? 0 : countCand(cands[0], textOf(0));
    for (let i = 0; i < cands.length; i++) {
      const t = i === 0 ? textOf(0) : textOf(i);
      if (t == null) continue;
      const n = i === 0 ? mainCount : countCand(cands[i], t);
      if (candHit(cands[i], n)) return { p, cand: cands[i], variant: i, actual: n, rel: role[candFile(p, cands[i])].rel };
    }
    // optional：这条补丁只对"新版本才有该结构"的情况有意义（例如 26.1013 才出现的 Uat）。
    // 结构不存在 = 该版本本来就没有这个问题，按"已生效"记 ok，但不改动内容。
    if (p.optional && mainCount === 0) return { p, cand: null, variant: 0, actual: 0, rel: null };
    return { p, cand: null, variant: -1, actual: mainCount }; // 未命中：variant=-1、actual=主定义命中数
  });

  // 组完整性：组内每条都能解析出写法才算完整；组名固定 effort/speed，输出顺序固定
  const GROUP_NAMES = ['effort', 'speed'];
  const complete = { effort: true, speed: true };
  for (const r of resolved) if (r.variant < 0) complete[r.p.group] = false;
  const skippedGroups = GROUP_NAMES.filter(g => !complete[g]);
  const appliedGroups = GROUP_NAMES.filter(g => complete[g]);

  // 第二轮：只把完整命中的组的改动写回 content（顺序与 PATCHES 一致）；
  // 所有组都被跳过时这里有一步都不执行，content 保持原文。
  for (const r of resolved) {
    if (r.variant < 0 || !complete[r.p.group] || !r.rel) continue;
    content.set(r.rel, runCand(r.cand, content.get(r.rel)));
  }

  const results = resolved.map(r => ({
    note: r.p.note, ok: r.variant >= 0, expect: r.p.expect, actual: r.actual, group: r.p.group, variant: r.variant,
  }));
  // failCount：至少一组完整命中时只统计"已应用组内"的未命中（按构造为 0）；
  // 所有组都被跳过时=未命中总数（照旧整体失败）。
  const failCount = appliedGroups.length
    ? resolved.filter(r => r.variant < 0 && complete[r.p.group]).length
    : resolved.filter(r => r.variant < 0).length;
  // partial 仅在"有组被跳过、且有组被应用"时为 true
  const partial = skippedGroups.length > 0 && appliedGroups.length > 0;
  return { failCount, results, skippedGroups, partial };
}

// ---------- 分块布局的补丁应用（Codex 26.1029 起）----------
// 对外语义与 applyPatchSet 一致：返回 { failCount, results, skippedGroups, partial }，
// results 每项 { note, ok, expect, actual, group, variant }；allowPartial 时按 group 原子应用。
// 差别只在"一条补丁作用于多个文件"：先用 needle 筛出文件，actual = 各文件命中数之和；
// each:true 时还要求每个含 needle 的文件都至少命中一次，否则这条候选不成立（防止多份拷贝漏改其中一份）。
// content: Map<rel, latin1 字符串>，只处理 role（locateChunked 的结果）里列出的文件。

// 一条候选写法在 rels 内所有文件上的命中情况：{ total, rels（有命中的文件）, uncovered（含 needle 却没命中的文件数）}
function probeChunked(cand, p, content, rels) {
  const needle = cand.needle || p.needle;
  const hit = [];
  let total = 0, uncovered = 0;
  for (const rel of rels) {
    const s = content.get(rel);
    if (s == null || (needle && !s.includes(needle))) continue;
    const n = countCand(cand, s);
    if (n > 0) { hit.push(rel); total += n; } else uncovered++;
  }
  return { total, rels: hit, uncovered };
}
// 解析一条补丁能生效的写法（主定义 -> 变体）；optional 且主定义一处都没命中 = 该版本没有这个结构，记 ok 且不改内容
function resolveChunked(p, content, rels) {
  const cands = candidatesOf(p);
  let mainTotal = 0;
  for (let i = 0; i < cands.length; i++) {
    const c = cands[i];
    const pr = probeChunked(c, p, content, rels);
    if (i === 0) mainTotal = pr.total;
    const each = c.each !== undefined ? c.each : p.each;
    if (pr.total > 0 && candHit(c, pr.total) && !(each && pr.uncovered > 0)) {
      return { p, cand: c, variant: i, actual: pr.total, rels: pr.rels };
    }
  }
  if (p.optional && mainTotal === 0) return { p, cand: null, variant: 0, actual: 0, rels: [] };
  return { p, cand: null, variant: -1, actual: mainTotal, rels: [] };
}
function applyResolved(r, content) {
  for (const rel of r.rels) content.set(rel, runCand(r.cand, content.get(rel)));
}
const chunkedResult = r => ({ note: r.p.note, ok: r.variant >= 0, expect: r.p.expect, actual: r.actual, group: r.p.group, variant: r.variant });

function applyChunkedPatchSet(content, role, opts = {}) {
  const rels = Object.keys(role);
  if (opts.allowPartial !== true) {
    // 默认路径：逐条应用（后一条在前一条的产物上匹配，与平铺布局的默认路径同构）
    const results = [];
    let failCount = 0;
    for (const p of PATCHES_CHUNKED) {
      const r = resolveChunked(p, content, rels);
      if (r.cand) applyResolved(r, content);
      if (r.variant < 0) failCount++;
      results.push(chunkedResult(r));
    }
    return { failCount, results, skippedGroups: [], partial: false };
  }
  // allowPartial：先在原文上只读地解析每条补丁，再按 group 原子应用
  // （同一锚点上的补丁在 PATCHES_CHUNKED 里的顺序保证后一条仍能匹配前一条的产物，见各条的注释）
  const resolved = PATCHES_CHUNKED.map(p => resolveChunked(p, content, rels));
  const complete = { effort: true, speed: true };
  for (const r of resolved) if (r.variant < 0) complete[r.p.group] = false;
  const GROUP_NAMES = ['effort', 'speed'];
  const skippedGroups = GROUP_NAMES.filter(g => !complete[g]);
  const appliedGroups = GROUP_NAMES.filter(g => complete[g]);
  for (const r of resolved) if (r.cand && complete[r.p.group]) applyResolved(r, content);
  const failCount = appliedGroups.length
    ? resolved.filter(r => r.variant < 0 && complete[r.p.group]).length
    : resolved.filter(r => r.variant < 0).length;
  return { failCount, results: resolved.map(chunkedResult), skippedGroups, partial: skippedGroups.length > 0 && appliedGroups.length > 0 };
}

// 语法校验要用的 node 可执行文件。不能直接用 process.execPath：
// 打包成单文件 exe（Node SEA）后 process.execPath 是启动器自己（Codex解锁版.exe），
// 拿它去跑 `--check` 会被当成未知参数拒绝 —— 实测报 "未知参数: --check"，导致重建被判失败
// （v15 初版就是这个 bug：用户在 26.1013 上重建失败、一直停在旧镜像）。
// 判定方式：当前进程真是 node 时（进程名 node/node.exe）直接用；exe 模式依次找
//   opts.nodeBin（调用方显式指定）-> 环境变量 CODEX_NODE -> 镜像/安装目录自带的 cua_node -> PATH 上的 node。
// 镜像里一定有 node（resources/cua_node/bin/node.exe），这是 exe 用户最可靠的来源。
let cachedNodeBin;
function resolveNodeBin(explicit) {
  const isNode = b => /^node(\.exe)?$/i.test(path.basename(String(b || '')));
  if (explicit) return explicit;
  if (process.env.CODEX_NODE) return process.env.CODEX_NODE;
  if (isNode(process.execPath)) return process.execPath;
  if (cachedNodeBin) return cachedNodeBin;
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const cands = [];
  // 重建时的 staging 里就有 node（最贴近"即将运行的环境"）
  const stage = home ? path.join(home, 'ChatGPT-Patched', 'app.staging') : '';
  const mirror = home ? path.join(home, 'ChatGPT-Patched', 'app') : '';
  for (const root of [stage, mirror]) {
    if (!root) continue;
    cands.push(path.join(root, 'resources', 'cua_node', 'bin', 'node.exe'));
    cands.push(path.join(root, 'resources', 'cua_node', 'bin', 'node'));
  }
  if (home) {
    cands.push(path.join(home, 'AppData', 'Local', 'OpenAI', 'Codex', 'runtimes', 'cua_node', 'bin', 'node.exe'));
  }
  for (const c of cands) { try { if (fs.statSync(c).isFile()) return (cachedNodeBin = c); } catch (e) {} }
  // PATH 上找 node（exe 用户机器上未必装 node，所以放在最后兜底）
  const exts = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE').split(';') : [''];
  for (const d of String(process.env.PATH || '').split(path.delimiter)) {
    if (!d) continue;
    for (const ext of exts) {
      const c = path.join(d, 'node' + ext.toLowerCase());
      try { if (fs.statSync(c).isFile()) return (cachedNodeBin = c); } catch (e) {}
      if (process.platform === 'win32') {
        const c2 = path.join(d, 'node' + ext);
        try { if (fs.statSync(c2).isFile()) return (cachedNodeBin = c2); } catch (e) {}
      }
    }
  }
  return null;
}

// 语法校验：把改过的 bundle 写到 dir，逐个 `node --check`。
// 用真正的 node 而不是进程内解析：webview bundle 含 ESM 语法，vm.Script 会误判
// （实测 "Cannot use import statement outside a module"）。
// 为什么同一个文件要按 .mjs 再校验一次（实测踩过）：对 .js 文件，node 会先按 ESM 解析、
// 失败后回落到 CJS/脚本解析，两步都失败才报错；而 `export const = 1;` 这类"ESM 语法错、
// 但去掉 export 后仍能当脚本读"的文本会让 .js 校验 exit 0 —— 等于语法错误没被检出。
// 用 .mjs 强制 ESM 解析能抓住这类错误。两者"任一通过"才算通过：CJS bundle 在 .mjs 下会失败，
// ESM bundle 在 .js 下可能假通过，所以只按 .js 结论不可靠、只按 .mjs 结论又会误杀 CJS。
// 找不到任何 node 时报失败并给出可执行的解决办法（设 CODEX_NODE），不静默放过没校验过的产物。
// 失败时保留 dir 里的文件便于排查（与原实现一致），成功由调用方删除。
// 临时文件名由 rel 整体转换而来（不是 basename）：镜像 asar 里 basename 目前恰好不重复，
// 但那是巧合（webview/assets 上万条），去撞名是结构性的——不同 rel 必须落到不同临时文件，
// 否则后写的覆盖先写的，校验就成了"只校验了最后一个"。mac 侧只是临时文件名变化，返回结构不变。
function syntaxCheckBundles(content, dir, opts = {}) {
  const nodeBin = resolveNodeBin(opts.nodeBin);
  if (!nodeBin) {
    throw new Error('语法校验失败: 找不到可用的 node 可执行文件'
      + '（单文件 exe 用户请确认镜像里的 resources/cua_node/bin/node.exe 存在，'
      + '或设置环境变量 CODEX_NODE 指向任意 node.exe）');
  }
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, s] of content) {
    // 判定策略（实测依据）：
    //   - 对 .js 文件，node 会先试 ESM、失败后回落成 CJS/脚本解析，两步都失败才 exit 非 0。
    //     所以 `export const = 1;` 这种"ESM 语法错、但去掉 export 后还能当脚本读"的文本，
    //     `node --check x.js` 会 exit 0 —— 语法错误被漏检（v15 初版就有这个盲区）。
    //   - .mjs 强制 ESM 解析，能抓住这类错误；但纯 CJS bundle 在 .mjs 下会误报。
    //   - 因此：文本声明了 ESM 语法（顶层 import/export）就以 .mjs 为准，否则以 .js 为准。
    const isEsm = /(^|[\n;])\s*(import\s+[\s\S]*?from\s*["']|import\s*["']|export\s+(default|const|let|var|function|class|\{|\*))/m.test(s);
    // 临时文件名由 rel 整体转换而来（保留原扩展名，避免 y.js.js）；ESM 要 .mjs 才强制按模块解析，
    // 所以把 .js 换成 .mjs，其他扩展名直接追加
    const flat = rel.replace(/[\\/]/g, '__');
    const fileName = isEsm ? flat.replace(/\.js$/i, '') + '.mjs' : flat;
    const target = path.join(dir, fileName);
    fs.writeFileSync(target, Buffer.from(s, 'latin1'));
    const out = tryCheck(nodeBin, target);
    if (out === null) continue;
    const msg = out.split('\n').slice(0, 3).join(' | ');
    throw new Error('语法校验失败: ' + rel + (msg ? ' —— ' + msg : '')
      + '（用 ' + nodeBin + ' 按 ' + (isEsm ? 'ESM' : 'CJS') + ' 校验）');
  }
  return true;
}
// 跑一次 node --check；通过返回 null，失败返回输出文本
function tryCheck(nodeBin, file) {
  try {
    runCaptured(nodeBin, ['--check', file]);
    return null;
  } catch (e) {
    return String(e.stderr || e.stdout || e.message || '').trim();
  }
}

// 重打包 asar：重算 offset/size，被改过的条目重算 integrity，未改动的按字节流式搬运
// opts: { srcPath, dstPath, header, entries, patched, srcDataBase }
// 返回 { jsonBuf, dataBase, bytes }
function writeAsar({ srcPath, dstPath, header, entries, patched, srcDataBase }) {
  for (const e of entries) {
    const b = patched.get(e.rel);
    if (b) { e.newSize = b.length; e.patchedBuf = b; } else { e.newSize = e.size; }
  }
  let cursor = 0;
  for (const e of entries) {
    cursor = Math.ceil(cursor / 8) * 8;
    e.newOffset = cursor;
    e.node.offset = String(e.newOffset);
    e.node.size = e.newSize;
    if (e.patchedBuf) e.node.integrity = integrityOf(e.patchedBuf);
    cursor += e.newSize;
  }
  const jsonBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const payloadLen = Math.ceil((4 + jsonBuf.length) / 4) * 4;
  const headerSize = 4 + payloadLen;
  const dataBase = 8 + headerSize;
  const srcFd = fs.openSync(srcPath, 'r');
  let outFd;
  try {
    outFd = fs.openSync(dstPath, 'w');
  } catch (e) {
    fs.closeSync(srcFd); // 目标打不开时别把源句柄漏掉（ENOSPC/EACCES）
    throw e;
  }
  try {
    const prefix = Buffer.alloc(16);
    prefix.writeUInt32LE(4, 0);
    prefix.writeUInt32LE(headerSize, 4);
    prefix.writeUInt32LE(payloadLen, 8);
    prefix.writeUInt32LE(jsonBuf.length, 12);
    fs.writeSync(outFd, prefix);
    fs.writeSync(outFd, jsonBuf);
    const pad = dataBase - 16 - jsonBuf.length;
    if (pad) fs.writeSync(outFd, Buffer.alloc(pad));
    let written = dataBase;
    const CHUNK = 8 * 1024 * 1024, zero = Buffer.alloc(8);
    for (const e of entries) {
      while (written < dataBase + e.newOffset) { const n = Math.min(8, dataBase + e.newOffset - written); fs.writeSync(outFd, zero, 0, n); written += n; }
      if (e.patchedBuf) { fs.writeSync(outFd, e.patchedBuf); written += e.patchedBuf.length; }
      else {
        let pos = 0;
        while (pos < e.size) {
          const n = Math.min(CHUNK, e.size - pos);
          const b = Buffer.alloc(n);
          fs.readSync(srcFd, b, 0, n, srcDataBase + e.offset + pos);
          fs.writeSync(outFd, b); written += n; pos += n;
        }
      }
    }
    return { jsonBuf, dataBase, bytes: written };
  } finally {
    try { fs.closeSync(srcFd); } catch (e) {}
    try { fs.closeSync(outFd); } catch (e) {}
  }
}

// ================= 主进程补丁（net）：app-server 启动参数注入 =================
// 背景（规格 §1）：桌面端通过 app-server 的 turn/start 参数 serviceTier 传档位，而 codex 只在
// "当前模型的目录条目里确实有这个档位"时才把 service_tier 写进请求（内置目录只有 priority，没有 ultrafast）；
// cc-switch 每次切换供应商/路由都会重写 config.toml，v13 往里写的 model_catalog_json 因此被抹掉 → Ultrafast 失效。
// 直连（requires_openai_auth = false、表里没有 bearer）时请求不发 Authorization 头 → 401 API_KEY_REQUIRED。
// 解决办法：在拉起 app-server 的那一刻（ec() 拼接参数时）读镜像根目录下的覆盖文件，动态追加两条 -c 覆盖：
//   model_catalog_json=<合并目录>                    -> 补上 Ultrafast 档位，且不信 config.toml（cc-switch 改不掉）
//   model_providers.<id>.requires_openai_auth=true   -> 强制使用 auth.json 里的 API Key（路由模式下带 bearer 也无害）
// 覆盖文件里不含任何 key/token；注入的函数每次拉起 app-server 都会重读一遍，任何异常都只是"少推参数"。

// 镜像根目录（ChatGPT.exe 所在 app 目录的上一级）下的覆盖文件名
const NET_OVERRIDES_FILE = 'codex-launcher-overrides.json';
// 主进程 bundle 的定位标记（按内容定位，不依赖文件名哈希：实测 26.930 / 26.928 两版各命中 1 个 bundle）
const NET_MARKER = 'CODEX_APP_SERVER_OPENAI_BASE_URL';
// net bundle 在 asar 内的路径形态；实测命中文件为 .vite/build/application-network-startup-<hash>.js（~289KB）
const NET_BUNDLE_RE = /^\.vite\/build\/[^/]+\.js$/;
const NET_BUNDLE_MAX_SIZE = 30 * 1024 * 1024;
// 注入点：ec() 的三元表达式。捕获 1 = Es.flatMap 的结果变量名（如 e），2 = 三元表达式剩余部分（原样保留）
const NET_RE = /return ([\w$]+)\.length===0\?(\[\.\.\.[\w$]+,`app-server`,`--analytics-default-enabled`\]:\[`app-server`,\.\.\.[\w$]+,\.\.\.\1,`--analytics-default-enabled`\])/;
// 26.1029 起的写法：Yoda 比较 + 双引号字符串（`return 0===e.length?[...A,"app-server",...]:[...]`），其余结构不变
const NET_RE_V2 = /return 0===([\w$]+)\.length\?(\[\.\.\.[\w$]+,"app-server","--analytics-default-enabled"\]:\["app-server",\.\.\.[\w$]+,\.\.\.\1,"--analytics-default-enabled"\])/;

// 注入到 bundle 里的函数（规格 §4.3 逐字采用 + §10.1 / §10.2 的实测修订）。
// 硬约束：函数体只能是 ASCII、不引用任何外部变量、不能依赖闭包——它会被 toString() 原样写进 bundle，
// 在 Electron 主进程里独立执行；中文说明一律写在本函数外面（写进去会让产物不是 ASCII，bundle 直接语法错误）。
// 逻辑要点：版本不对/文件缺失/解析失败/条件不满足，一律只是"少推参数"，绝不抛异常（最坏等于没打补丁）。
// 与 §4.3 原文的差异只在这几处（都是 §10 的实测修订）：
//   1) `o.auth.requiresOpenaiAuth === true` 成为必要条件（§10.2 的假阳性防线：launcher 已确认表存在才写它）；
//   2) 内置 provider id 白名单挡板（§10.1 的运行时第二道防线：会话中途切成内置 id 时不推致命 -c）；
//   3) 表头判定改用 §10.2 的统一规则（正则抓表头、先砍 # 注释）与首行去 BOM；
//   4) 表头名里的引号一律剥离后再比较——这样 [model_providers."custom"]（存在）与
//      [model_providers."custom".http_headers]（子表，bad）两边都覆盖到，与 §4.3 原文的两种判定等价；
//   5) TOML 解析加**多行字符串感知**（口径与 launcher 的 forEachStructuralLine/structuralFlags 同源）：
//      落在 """ / ''' 内部的行整行跳过，不再参与表判定。不加这层会产生**致命**假阳性（实测：
//      只出现在多行字符串里的假表头被当真表 -> 推出 -c model_providers.<id>.requires_openai_auth=true ->
//      而 config 里其实没有那张表 -> codex app-server 50~61ms 后以退出码 1 退出，报
//      `model_providers.custom: provider name must not be empty`，用户整块功能不可用）。
//      同时修掉反向的假阴性：真表存在、但多行字符串里出现子表名或 env_key 行时，过去会被误判成 bad
//      而**不推** -c（用户仍 401、但启动器日志说"已修"）。两端同源后这两个方向都消失。
//   6) 多行字符串的**转义语义**也要同源（函数体内 endAt 那段，等价于 launcher 的 findMultiEnd）：
//      `"""` 是基本字符串，"\"\"\"" 里的引号被反斜杠转义、**不算收尾**（数前面连续反斜杠的个数，
//      奇数=转义）；`'''` 是字面量字符串、没有转义，直接找。不看转义会把这一行当成收尾、
//      字符串提前结束，导致后面一张真表被当成"在字符串里"而漏掉（实测分歧：launcher 判
//      direct-no-credential 会写覆盖，我却不推 -c —— 危害是"少推参数"、用户仍 401 但日志说已修）。
function launcherOverrides() {
  var fs = require("fs"), path = require("path"), os = require("os"), out = [];
  var o;
  try { o = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(process.execPath)), "codex-launcher-overrides.json"), "utf8")); } catch (e) { return out; }
  if (!o || o.version !== 1) return out;
  try {
    var c = o.catalog;
    if (typeof c === "string" && path.isAbsolute(c) && fs.statSync(c).isFile()) out.push("-c", "model_catalog_json=" + JSON.stringify(c));
  } catch (e) {}
  try {
    var p = o.auth && o.auth.requiresOpenaiAuth === true ? o.auth.provider : null;
    if (typeof p !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(p)) return out;
    if (['openai', 'ollama', 'lmstudio', 'amazon-bedrock'].indexOf(p) >= 0) return out;
    var h = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
    var a = JSON.parse(fs.readFileSync(path.join(h, "auth.json"), "utf8"));
    var k = a && a.OPENAI_API_KEY;
    if (typeof k !== "string" || !k.trim() || a.tokens) return out;
    var raw = fs.readFileSync(path.join(h, "config.toml"), "utf8").replace(/^\uFEFF/, "").split(/\r?\n/);
    var structural = (function () {
      var flags = [], delim = null;
      function endAt(body, from) {
        var i = from;
        for (;;) {
          var at = body.indexOf(delim, i);
          if (at < 0) return -1;
          if (delim === '"""') {
            var bs = 0, bsk = at - 1;
            while (bsk >= 0 && body.charAt(bsk) === "\\") { bs++; bsk--; }
            if (bs % 2 === 1) { i = at + 1; continue; }
          }
          return at;
        }
      }
      for (var i = 0; i < raw.length; i++) {
        var line = String(raw[i]);
        if (delim !== null) {
          flags.push(false);
          if (endAt(line, 0) >= 0) delim = null;
          continue;
        }
        flags.push(true);
        var hashAt = -1, q = null;
        for (var j = 0; j < line.length; j++) {
          var c = line.charAt(j);
          if (q) { if (q === '"' && c === "\\") { j++; continue; } if (c === q) q = null; continue; }
          if (c === '"' || c === "'") { q = c; continue; }
          if (c === "#") { hashAt = j; break; }
        }
        var body = hashAt >= 0 ? line.slice(0, hashAt) : line;
        var d3 = body.indexOf('"""'), q3 = body.indexOf("'''");
        var at = d3 < 0 ? q3 : (q3 < 0 ? d3 : Math.min(d3, q3));
        if (at >= 0) {
          delim = body.substr(at, 3);
          if (endAt(body, at + 3) >= 0) delim = null;
        }
      }
      return flags;
    })();
    var inT = false, found = false, bad = false;
    for (var i = 0; i < raw.length; i++) {
      if (!structural[i]) continue;
      var t = raw[i].split("#")[0].trim();
      if (!t) continue;
      if (t.charAt(0) === "[") {
        var n = "", mm = /^\[\s*model_providers\s*\.\s*(.*?)\s*\]$/.exec(t);
        if (mm) n = mm[1];
        n = n.split("\"").join("").split("'").join("");
        inT = n === p;
        if (inT) found = true;
        else if (n.indexOf(p + ".") === 0) bad = true;
        continue;
      }
      if (inT && /^(env_key|auth|aws|http_headers|env_http_headers|query_params)\s*=/.test(t)) bad = true;
    }
    if (found && !bad) out.push("-c", "model_providers." + p + ".requires_openai_auth=true");
  } catch (e) {}
  return out;
}
// 注入源码：整体包一层括号再立即调用（ECMAScript 逗号表达式里不能直接出现 function 声明）
const NET_INJECT_SRC = '(' + launcherOverrides.toString() + ')()';

// 在 asar 里找含 NET_MARKER 的主进程 bundle；返回 { rel, offset, size, node, text }（text 为 latin1 原文），
// 找不到返回 null；只读，不写。命中多个时取最大的那个（与 locateBundles 同一取舍：最大 = 主进程主 bundle）
function locateNetBundle(header, dataBase, fd) {
  const files = listAsarEntries(header).filter(e => NET_BUNDLE_RE.test(e.rel) && e.size < NET_BUNDLE_MAX_SIZE);
  let best = null, bestText = null;
  for (const e of files) {
    const s = readAsarEntry(fd, dataBase, e).toString('latin1');
    if (!s.includes(NET_MARKER)) continue;
    if (!best || e.size > best.size) { best = e; bestText = s; }
  }
  if (!best) return null;
  return { rel: best.rel, offset: best.offset, size: best.size, node: best.node, text: bestText };
}

// 对 bundle 文本（latin1 字符串）应用 net 补丁。返回 { ok, actual, text }：
// actual = 各写法（NET_RE 旧版 / NET_RE_V2 新版）命中数之和；只有 actual === 1 时 ok=true 且 text 为注入后的文本，
// 否则 ok=false、text=原文。
// 替换必须用函数式 replace：替换串里含 $（注入的代码里有正则字面量）会被当成替换模式。
// 幂等：注入后的文本不再含原文三元形态（中间插了 push），二次调用 actual=0 -> ok=false、text=原文（不重复注入）。
const NET_FORMS = [
  { re: NET_RE, build: (v, rest) => 'return ' + v + '.push(...' + NET_INJECT_SRC + '),' + v + '.length===0?' + rest },
  { re: NET_RE_V2, build: (v, rest) => 'return ' + v + '.push(...' + NET_INJECT_SRC + '),0===' + v + '.length?' + rest },
];
function applyNetPatch(s) {
  let actual = 0, form = null;
  for (const f of NET_FORMS) {
    const n = (s.match(new RegExp(f.re.source, 'g')) || []).length;
    actual += n;
    if (n === 1 && !form) form = f;
  }
  if (actual !== 1 || !form) return { ok: false, actual, text: s };
  const text = s.replace(form.re, (m, v, rest) => form.build(v, rest));
  return { ok: true, actual, text };
}

// 已打过 net 补丁的判断（自检/报告用）。标记串是一个左括号的形态：NET_INJECT_SRC 自带一层括号，
// 规格早期写的两个左括号形态永远匹配不上（实测产物是 .push(...(function launcherOverrides()）。
function hasNetPatch(s) {
  return s.includes('function launcherOverrides') && s.includes(NET_OVERRIDES_FILE);
}

// 测试 / probe 辅助：从（已打补丁的）bundle 文本里抽出 ec() 函数体与它引用的 Ts、Es 常量，
// 在 vm 里用给定的假 process（execPath / env）执行，返回 app-server 参数数组。
// 抽取方式按结构定位（"含 flatMap 的 ec 函数 + Ts/Es 常量"），不写死变量名（实测两版变量名不同：
// ec/e/Es/Ts 与 $s/e/Ts/ws）；找不到或结果不是数组时 throw Error（中文）。
function evalNetArgs(patchedText, fakeProcess) {
  if (typeof patchedText !== 'string' || !patchedText.length) throw new Error('evalNetArgs: bundle 文本为空');
  // 先收集所有 function X(){ 声明起点（两版实测变量名不同，不能写死；\s* 容忍 `function ec() {` 的写法）。
  const starts = [];
  {
    const fnStartRe = new RegExp('function ([\\w$]+)\\(\\s*\\)\\s*\\{', 'g');
    let m;
    while ((m = fnStartRe.exec(patchedText))) starts.push({ name: m[1], at: m.index });
  }
  // 候选 = 每个"以 `--analytics-default-enabled`]} 结尾"的位置，向前找最近的、其函数体含 .flatMap( 的 function 声明。
  // 从近到远逐个试（而不是"取最后一个"或"取最近一个"）：补丁后的文本里，ec 内部还嵌着注入的
  // function launcherOverrides()，它比 ec 更靠近尾部，但体内没有 .flatMap(，会被跳过——ec 才是候选。
  // 只接受含 .flatMap( 的候选（ec 独有的结构特征）。
  // 注意：两个 while 用的正则必须带 g，否则 exec 的 lastIndex 不前进会死循环。
  const candidates = [];
  {
    const tailRe = new RegExp('[`"]--analytics-default-enabled[`"]\\]\\}', 'g');
    let m;
    while ((m = tailRe.exec(patchedText))) {
      const end = m.index + m[0].length;
      for (let i = starts.length - 1; i >= 0; i--) {
        const st = starts[i];
        if (st.at >= m.index) continue;
        const src = patchedText.slice(st.at, end);
        if (!src.includes('.flatMap(')) continue;   // 注入的 launcherOverrides 在这里被排除
        candidates.push({ name: st.name, src });
        break;
      }
    }
  }
  const ec = candidates[0];
  if (!ec) throw new Error('evalNetArgs: 找不到含 flatMap 的 app-server 参数函数（ec）');
  const ecName = ec.name, ecSrc = ec.src;
  // 原版形态：let V=Ts.flatMap(...)；补丁后：let V=Es.flatMap(...)（逗号表达式里插了 push）——只找"名字 + ="
  const baseRe = new RegExp('([\\w$]+)\\s*=\\s*([\\w$]+)\\.flatMap\\(');
  const base = baseRe.exec(ecSrc);
  if (!base) throw new Error('evalNetArgs: ec() 里找不到 <变量>=<常量>.flatMap( 形态');
  const constName = base[2];
  // 常量的引号随版本变（26.1013 及以前是反引号，26.1029 起是双引号），两种都认，并把命中的原文原样带进执行代码
  const ts = /([\w$]+)\s*=\s*(\[[`"]-c[`"],[`"]features\.code_mode_host=true[`"]\])/.exec(patchedText);
  if (!ts) throw new Error('evalNetArgs: 找不到 Ts 形态常量（["-c","features.code_mode_host=true"]）');
  let es = null;
  const esRe = new RegExp('([\\w$]+)\\s*=\\s*(\\[\\{configKey:[`"]chatgpt_base_url[`"][\\s\\S]*?\\}\\])', 'g');
  let em;
  while ((em = esRe.exec(patchedText))) if (em[1] === constName) es = em;
  if (!es) throw new Error('evalNetArgs: 找不到 ' + constName + ' 常量（[{configKey:"chatgpt_base_url"...}]）');
  const code = 'var ' + ts[1] + '=' + ts[2] + ',' + es[1] + '=' + es[2] + ';'
    + ecSrc + '; ' + ecName + '()';
  const sandbox = {
    process: fakeProcess || { execPath: process.execPath, env: {} },
    require: require,
    console: { log: () => {}, warn: () => {}, error: () => {} },
  };
  let out;
  try {
    out = vm.runInNewContext(code, sandbox);
  } catch (e) {
    throw new Error('evalNetArgs: 执行 ec() 失败 —— ' + (e && e.message ? e.message : String(e)));
  }
  if (!Array.isArray(out)) throw new Error('evalNetArgs: 执行 ec() 的结果不是数组（实际 ' + typeof out + '）');
  return out;
}

module.exports = {
  PATCHES, BUNDLE_MARKERS, BUNDLE_RE, BUNDLE_MAX_SIZE,
  // 分块布局（26.1029 起）：补丁集、定位与应用；isChunkedRole(loc.role) 判断 locateBundles 的结果是哪种布局
  PATCHES_CHUNKED, CHUNK_RE, LAYOUT, isChunkedRole, chunkedNeedles, locateChunked, applyChunkedPatchSet,
  FLAT_INJ_FN, GROUP_INJ_FN,
  runCaptured, sha256File, sha256Hex,
  readAsar, listAsarEntries, integrityOf, readAsarEntry, locateBundles,
  applyPatchSet, syntaxCheckBundles, resolveNodeBin, writeAsar,
  // net 补丁（主进程 app-server 参数注入）：名字与签名冻结，launcher / probe / patch-test 按此使用
  NET_OVERRIDES_FILE, NET_MARKER, NET_BUNDLE_RE, NET_RE, NET_RE_V2, NET_INJECT_SRC,
  launcherOverrides, locateNetBundle, applyNetPatch, hasNetPatch, evalNetArgs,
};
