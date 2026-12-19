'use strict';
// Termux 文件桥功能测试：mock vscode API，真跑 extension.js 逻辑。
// 运行：node test_extension.js
const Module = require('module');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const assert = require('assert');
const { execSync } = require('child_process');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-test-'));
process.env.HOME = ROOT; // os.homedir() 在 POSIX 优先读 $HOME
const HOME = ROOT;
const SHARED = path.join(HOME, 'storage', 'shared');
fs.mkdirSync(SHARED, { recursive: true });
const HOMER = fs.realpathSync(HOME); // 真实路径（realResolve 口径）

// ---------- mock vscode ----------
const configStore = {};
const calls = { info: [], warn: [], error: [], quick: [], exec: [], execArgs: [], clipboard: null, statusTexts: [], opened: [], panels: [], webviewPosts: [], webviewMsgCb: null, statusItems: [], reveals: 0, progressCalls: [], progressReports: [] };
const lastConfirm = () => calls.webviewPosts.filter(p => p.type === 'confirm').pop();
const responses = { info: undefined, warn: undefined, pick: null, input: undefined, inputs: null };
const registered = new Map();
let saveCb = null;
const watcherCbs = { create: [], delete: [], change: [] };
const cfgCbs = [];
const disposable = { dispose() {} };

const mock = {
  StatusBarAlignment: { Left: 1, Right: 2 },
  ViewColumn: { One: 1 },
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  ProgressLocation: { Notification: 15, Window: 10 },
  Uri: { file: p => ({ fsPath: p }) },
  env: { clipboard: { writeText: async t => { calls.clipboard = t; } } },
  workspace: {
    workspaceFolders: null,
    getConfiguration: () => ({
      get: (k, d) => (configStore[k] !== undefined ? configStore[k] : d),
      update: async (k, v, target) => { configStore[k] = v; }
    }),
    onDidSaveTextDocument: cb => { saveCb = cb; return disposable; },
    onDidChangeConfiguration: cb => { cfgCbs.push(cb); return disposable; },
    openTextDocument: async uri => ({ uri }),
    createFileSystemWatcher: () => ({
      onDidCreate: cb => { watcherCbs.create.push(cb); return disposable; },
      onDidDelete: cb => { watcherCbs.delete.push(cb); return disposable; },
      onDidChange: cb => { watcherCbs.change.push(cb); return disposable; },
      dispose() {}
    })
  },
  window: {
    createOutputChannel: () => ({ appendLine(l) { if (process.env.BRIDGE_DEBUG) console.log('[ext]', l); }, dispose() {} }),
    createStatusBarItem: (align, prio) => {
      const item = {
        prio,
        set text(v) { calls.statusTexts.push(v); this._t = v; },
        get text() { return this._t; },
        tooltip: '', command: '', show() {}, dispose() {}
      };
      calls.statusItems.push(item);
      return item;
    },
    createWebviewPanel: (id, title, col, opts) => {
      const panel = {
        id, title, _msgCb: null, _disposeCbs: [],
        webview: {
          html: '',
          cspSource: 'vscode-webview://test',
          postMessage: o => { calls.webviewPosts.push(o); },
          onDidReceiveMessage: cb => { calls.webviewMsgCb = cb; panel._msgCb = cb; }
        },
        reveal: () => { calls.reveals++; },
        onDidDispose: cb => { panel._disposeCbs.push(cb); },
        dispose: () => { panel._disposeCbs.forEach(cb => cb()); }
      };
      calls.panels.push(panel);
      return panel;
    },
    showTextDocument: async doc => { calls.opened.push(doc.uri.fsPath); },
    showInputBox: async opts => (responses.inputs && responses.inputs.length ? responses.inputs.shift() : responses.input),
    showInformationMessage: async (m, ...rest) => { calls.info.push(m); return responses.info; },
    showWarningMessage: async (m, ...rest) => { calls.warn.push(m); return responses.warn; },
    showErrorMessage: async (m, ...rest) => { calls.error.push(m); return undefined; },
    showQuickPick: async (items, opts) => { calls.quick.push(items); return responses.pick ? responses.pick(items) : undefined; },
    withProgress: async (opts, task) => { calls.progressCalls.push(opts); return task({ report: r => { calls.progressReports.push(r || {}); } }, { isCancellationRequested: false }); }
  },
  commands: {
    registerCommand: (id, fn) => { registered.set(id, fn); return disposable; },
    executeCommand: async (id, ...args) => { calls.exec.push(id); calls.execArgs.push({ id, args }); }
  }
};
const origLoad = Module._load;
Module._load = function (req, parent, isMain) {
  if (req === 'vscode') return mock;
  return origLoad.apply(this, arguments);
};
const ext = require('./extension.js');

function newContext() {
  const state = new Map();
  const gstate = new Map();
  return {
    subscriptions: [],
    workspaceState: {
      get: (k, d) => (state.has(k) ? state.get(k) : d),
      update: async (k, v) => { state.set(k, v); }
    },
    globalState: {
      get: (k, d) => (gstate.has(k) ? gstate.get(k) : d),
      update: async (k, v) => { gstate.set(k, v); }
    },
    globalStorageUri: { fsPath: path.join(HOME, 'user-data-test', 'User', 'globalStorage', 'guzifeng.termux-file-bridge') }
  };
}
function setWs(p) { mock.workspace.workspaceFolders = p ? [{ uri: { fsPath: p } }] : null; }
const cmd = id => registered.get(id)();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const read = p => fs.readFileSync(p, 'utf8');
const write = (p, c) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c); };
let passed = 0;
function ok(name, cond) { assert.ok(cond, name); passed++; console.log('PASS ' + name); }

(async () => {
  // S1 默认镜像推送 + 排除目录
  const proj = path.join(HOME, 'projects', 'demo');
  write(path.join(proj, 'a.txt'), 'v1');
  write(path.join(proj, 'sub', 'b.txt'), 'b1');
  write(path.join(proj, 'node_modules', 'x.js'), 'x');
  write(path.join(proj, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n');
  setWs(proj);
  configStore['twoWay'] = false; // v0.10.1：旧 S1–S33 单向断言在 twoWay=false 下保留；默认 true 的双向测试见 S106+
  configStore['autoSync'] = true; // v0.10.1：autoSync 默认已改为 false；旧 S5/S28 等自动同步断言在显式 autoSync=true 下保留，默认手动断言见 S113+
  ext.activate(newContext());
  await cmd('termuxFileBridge.syncNow');
  const mir = path.join(SHARED, 'CodeMirror', 'demo');
  ok('S1 镜像文件到位', read(path.join(mir, 'a.txt')) === 'v1' && read(path.join(mir, 'sub', 'b.txt')) === 'b1');
  ok('S1 排除 .git/node_modules', !fs.existsSync(path.join(mir, '.git')) && !fs.existsSync(path.join(mir, 'node_modules')));

  // S2 单向：手机侧改动/新建不回灌，且下次更新被覆盖/清除
  write(path.join(mir, 'a.txt'), 'PHONE-EDIT');
  write(path.join(mir, 'phone-only.txt'), 'p');
  write(path.join(proj, 'a.txt'), 'v2');
  await cmd('termuxFileBridge.syncNow');
  ok('S2 手机侧编辑被工作区覆盖', read(path.join(mir, 'a.txt')) === 'v2');
  ok('S2 手机侧新建被清除', !fs.existsSync(path.join(mir, 'phone-only.txt')));
  ok('S2 工作区未被回灌', read(path.join(proj, 'a.txt')) === 'v2' && !fs.existsSync(path.join(proj, 'phone-only.txt')));

  // S3 工作区删除传播到镜像
  fs.unlinkSync(path.join(proj, 'sub', 'b.txt'));
  await cmd('termuxFileBridge.syncNow');
  ok('S3 删除传播', !fs.existsSync(path.join(mir, 'sub', 'b.txt')));

  // S4 自定义 mirrorRoot + 不套项目名
  configStore['mirrorRoot'] = '~/storage/shared/Documents/代码镜像';
  configStore['appendProjectName'] = false;
  if (process.env.BRIDGE_DEBUG) console.log('[t] S4 before cmd', Date.now());
  await cmd('termuxFileBridge.syncNow');
  if (process.env.BRIDGE_DEBUG) console.log('[t] S4 after cmd', Date.now());
  const mir2 = path.join(SHARED, 'Documents', '代码镜像');
  ok('S4 自定义位置且无子文件夹', read(path.join(mir2, 'a.txt')) === 'v2');
  configStore['mirrorRoot'] = '~/storage/shared/CodeMirror';
  configStore['appendProjectName'] = true;

  // S5 保存自动更新 开/关
  write(path.join(proj, 'a.txt'), 'v3');
  if (process.env.BRIDGE_DEBUG) console.log('[t] v3 written', Date.now(), 'mtime=', fs.statSync(path.join(proj, 'a.txt')).mtimeMs);
  saveCb();
  await sleep(2600);
  ok('S5 自动更新生效', read(path.join(mir, 'a.txt')) === 'v3');
  await cmd('termuxFileBridge.toggleAutoSync'); // off
  write(path.join(proj, 'a.txt'), 'v4');
  saveCb();
  await sleep(2600);
  ok('S5 关闭后不自动更新', read(path.join(mir, 'a.txt')) === 'v3');
  await cmd('termuxFileBridge.toggleAutoSync'); // on
  await cmd('termuxFileBridge.syncNow');

  // S6 直连迁移（含 .git）+ git 兼容参数 + 打开新位置
  const hasGit = (() => { try { execSync('git --version', { stdio: 'ignore' }); return true; } catch { return false; } })();
  if (hasGit) execSync('git init -q', { cwd: proj });
  responses.info = '打开新位置';
  await cmd('termuxFileBridge.migrateToShared');
  responses.info = undefined;
  const dest = path.join(SHARED, 'Code', 'demo');
  ok('S6 迁移含 .git', fs.existsSync(path.join(dest, 'a.txt')) && (!hasGit || fs.existsSync(path.join(dest, '.git'))));
  ok('S6 触发打开新位置', calls.exec.includes('vscode.openFolder'));
  if (hasGit) {
    ok('S6 git 兼容参数', execSync(`git -C "${dest}" config core.fileMode`, { encoding: 'utf8' }).trim() === 'false'
      && execSync(`git -C "${dest}" config core.symlinks`, { encoding: 'utf8' }).trim() === 'false');
  }

  // S7 直连工作区激活自动 gitCompat
  if (hasGit) {
    setWs(dest);
    ext.activate(newContext());
    await sleep(500);
    ok('S7 直连激活配好 safe.directory', execSync('git config --global --get-all safe.directory', { encoding: 'utf8' }).includes(dest));
    ok('S7 状态栏直连标识', calls.statusItems.some(s => String(s.tooltip).includes('直连')) && calls.statusTexts.includes('$(folder-active)'));
  }

  // S8 复制手机侧路径 + 菜单导航
  setWs(proj);
  await cmd('termuxFileBridge.copyPhonePath');
  ok('S8 复制路径正确', calls.clipboard === mir);
  await cmd('termuxFileBridge.menu');
  const sp8 = calls.panels.filter(p => p.id === 'termuxFileBridgeSettings').pop();
  ok('S8 快捷菜单改为打开独立设置页面（不再 QuickPick 导航）', !!sp8 && sp8.webview.html.includes('文件桥·设置') && sp8.webview.html.includes('bSetSyncNow'));

  // S9 缺共享存储报错不崩溃
  fs.renameSync(SHARED, SHARED + '.bak');
  await cmd('termuxFileBridge.syncNow');
  ok('S9 缺存储提示', calls.error.some(m => m.includes('termux-setup-storage')));
  fs.renameSync(SHARED + '.bak', SHARED);

  // S10 无工作区不崩溃
  setWs(null);
  await cmd('termuxFileBridge.syncNow');
  ok('S10 无工作区提示', calls.warn.some(m => m.includes('请先打开一个文件夹')));

  // S11 命令注册与 package.json 声明一致
  const pkg = JSON.parse(read(path.join(__dirname, 'package.json')));
  const declared = pkg.contributes.commands.map(c => c.command).sort();
  const regs = [...registered.keys()].sort();
  ok('S11 命令声明与注册一致', JSON.stringify(declared) === JSON.stringify(regs));
  ok('S11 无回灌命令残留', !regs.some(r => /pull/i.test(r)));

  // S12 管理面板可创建，ready 后返回共享存储根目录条目
  setWs(proj);
  await cmd('termuxFileBridge.openManager');
  ok('S12 面板创建且含标题', !!calls.panels.filter(p => p.id === 'termuxFileBridgeManager').pop() && calls.panels.filter(p => p.id === 'termuxFileBridgeManager').pop().webview.html.includes('手机文件管理'));
  await calls.webviewMsgCb({ type: 'ready' });
  const initPost = calls.webviewPosts.find(p => p.type === 'init');
  const entriesPost = calls.webviewPosts.find(p => p.type === 'entries');
  ok('S12 初始化含镜像/模式/工作区', !!initPost && initPost.mirror.includes('CodeMirror') && initPost.mode === 'mirror');
  ok('S12 根目录条目可见（不止沙箱）', !!entriesPost && entriesPost.cwd === SHARED && entriesPost.items.some(i => i.name === 'CodeMirror' && i.isDir));

  // S13 路径越界防护
  await calls.webviewMsgCb({ type: 'list', path: '/etc' });
  ok('S13 越界被拒', calls.webviewPosts.some(p => p.type === 'error' && p.msg.includes('越界')));

  // S14 手机文件拷入工作区
  write(path.join(SHARED, 'phone-doc.txt'), 'hello');
  await calls.webviewMsgCb({ type: 'copyIn', path: path.join(SHARED, 'phone-doc.txt') });
  ok('S14 拷入工作区成功', read(path.join(proj, 'phone-doc.txt')) === 'hello');

  // S15 删除需确认；存储根不可删
  const n15 = calls.webviewPosts.length;
  await calls.webviewMsgCb({ type: 'del', path: path.join(SHARED, 'phone-doc.txt') });
  ok('S15 删除先弹面板内确认弹层（不再用原生对话框）', lastConfirm() && lastConfirm().confirmType === 'del' && fs.existsSync(path.join(SHARED, 'phone-doc.txt')) && calls.webviewPosts.slice(n15).every(p => p.type !== 'ovClose'));
  await calls.webviewMsgCb({ type: 'del', path: path.join(SHARED, 'phone-doc.txt'), confirmed: true });
  ok('S15 确认后删除生效', !fs.existsSync(path.join(SHARED, 'phone-doc.txt')));
  await calls.webviewMsgCb({ type: 'del', path: SHARED });
  ok('S15 存储根拒删', fs.existsSync(SHARED) && calls.webviewPosts.some(p => p.type === 'error' && p.msg.includes('存储根')));
  responses.warn = undefined;

  // S16 菜单与状态栏管理入口
  const rev16 = calls.reveals;
  await cmd('termuxFileBridge.menu');
  const sp16 = calls.panels.filter(p => p.id === 'termuxFileBridgeSettings').pop();
  ok('S16 设置页面含手机文件管理/Git/工作区管理入口按钮', !!sp16 && ['bOpenManager','bOpenGit','bOpenFolderMgr'].every(x => sp16.webview.html.includes(x)) && calls.reveals > rev16);
  ok('S16 状态栏设置按钮绑定', calls.statusItems.some(s => s.command === 'termuxFileBridge.openSettings' && String(s.text).includes('设置')));

  // S17 面板内新建文件夹
  await calls.webviewMsgCb({ type: 'mkdir', path: SHARED, name: '新目录' });
  ok('S17 新建文件夹生效（消息带 name）', fs.existsSync(path.join(SHARED, '新目录')));

  // S18 设置页面改镜像目录：独立设置面板 → 弹层输入/校验 → 保存
  await cmd('termuxFileBridge.openSettings');
  const sp18 = calls.panels.filter(p => p.id === 'termuxFileBridgeSettings').pop();
  ok('S18 设置按钮打开独立设置面板（含镜像目录修改按钮与工作区入口，不再是 QuickPick）', !!sp18 && sp18.webview.html.includes('bModMirror') && sp18.webview.html.includes('镜像目录') && sp18.webview.html.includes('bOpenFolderMgr'));
  await sp18._msgCb({ type: 'ready' });
  ok('S18 设置面板 ready 回传 settingsState', calls.webviewPosts.some(p => p.type === 'settingsState'));
  let n18 = calls.webviewPosts.length;
  await sp18._msgCb({ type: 'setPath', kind: 'mirror', value: '~/storage/shared/NewMirror' });
  ok('S18 设置面板弹层消息改 mirrorRoot 生效并回 ovClose+toast+刷新状态', configStore['mirrorRoot'] === '~/storage/shared/NewMirror' && calls.webviewPosts.slice(n18).some(p => p.type === 'ovClose') && calls.webviewPosts.slice(n18).some(p => p.type === 'toast' && String(p.msg).includes('镜像目录已改为')) && calls.webviewPosts.slice(n18).some(p => p.type === 'settingsState'));
  configStore['mirrorRoot'] = '~/storage/shared/CodeMirror';

  // S19 紧凑双按钮：主按钮纯图标、邻按钮设置、优先级相邻
  const barA = calls.statusItems.find(s => s.command === 'termuxFileBridge.syncNow');
  const barB = calls.statusItems.find(s => s.command === 'termuxFileBridge.openSettings');
  ok('S19 主按钮纯图标无文字', !!barA && !/[一-鿿]/.test(barA.text) && barA.text.includes('$('));
  ok('S19 邻按钮为设置', !!barB && barB.text.includes('设置'));
  ok('S19 两按钮并排（优先级相邻）', !!barA && !!barB && Math.abs(barA.prio - barB.prio) === 1);

  // S20 镜像在工作区内部：v0.9.2 起直接拒绝（会自我复制并污染工作区）
  configStore['mirrorRoot'] = '~/projects/demo/MirrorInside';
  configStore['appendProjectName'] = false;
  const e20 = calls.error.length;
  await cmd('termuxFileBridge.syncNow');
  ok('S20 工作区内部镜像被拒', calls.error.slice(e20).some(m => m.includes('不能在工作区内部')) && !fs.existsSync(path.join(proj, 'MirrorInside', 'a.txt')));
  configStore['mirrorRoot'] = '~/storage/shared/CodeMirror';
  configStore['appendProjectName'] = true;

  // S21 镜像==工作区：拒绝（防同路径复制毁文件）
  configStore['mirrorRoot'] = '~/projects/demo';
  configStore['appendProjectName'] = false;
  await cmd('termuxFileBridge.syncNow');
  ok('S21 同路径拒绝', calls.error.some(m => m.includes('不能与工作区相同')));
  configStore['mirrorRoot'] = '~/storage/shared/CodeMirror';
  configStore['appendProjectName'] = true;

  // S22 镜像在共享存储外：警告
  configStore['mirrorRoot'] = '~/outside-mirror';
  configStore['appendProjectName'] = false;
  await cmd('termuxFileBridge.syncNow');
  ok('S22 存储外警告', calls.warn.some(m => m.includes('共享存储')));
  configStore['mirrorRoot'] = '~/storage/shared/CodeMirror';
  configStore['appendProjectName'] = true;

  // S23 Webview CSP 样式放行、脚本锁 nonce
  const html = calls.panels[0].webview.html;
  ok('S23 CSP 样式与脚本策略', html.includes("style-src 'unsafe-inline'") && html.includes("'nonce-") && html.includes('vscode-webview://test'));
  const mCsp = html.match(/'nonce-([a-z0-9]+)'/);
  const mScript = html.match(/<script nonce="([a-z0-9]+)">/);
  ok('S23 meta 与 script nonce 一致', !!mCsp && !!mScript && mCsp[1] === mScript[1]);

  // S24 列表回包带序号（防乱序）
  await calls.webviewMsgCb({ type: 'list', path: path.join(SHARED, 'Code') });
  await calls.webviewMsgCb({ type: 'list', path: SHARED });
  const ent = calls.webviewPosts.filter(p => p.type === 'entries');
  ok('S24 序号递增', ent.length >= 2 && ent[ent.length - 1].seq > ent[ent.length - 2].seq);

  // S25 符号链接别名路径可浏览（realpath 解析）
  fs.symlinkSync(SHARED, path.join(HOME, 'alias-shared'));
  await calls.webviewMsgCb({ type: 'list', path: path.join(HOME, 'alias-shared') });
  ok('S25 别名路径放行', calls.webviewPosts[calls.webviewPosts.length - 1].cwd === SHARED);

  // S26 面包屑扩展侧生成：各级绝对路径、逐级可点回跳
  await calls.webviewMsgCb({ type: 'list', path: path.join(SHARED, 'Code') });
  let e26 = calls.webviewPosts[calls.webviewPosts.length - 1];
  ok('S26 面包屑根为存储根', !!e26.crumbs && e26.crumbs[0].path === SHARED);
  ok('S26 面包屑末级为当前目录', e26.crumbs[e26.crumbs.length - 1].path === path.join(SHARED, 'Code'));
  const errBefore26 = calls.webviewPosts.filter(x => x.type === 'error').length;
  for (const c of e26.crumbs) await calls.webviewMsgCb({ type: 'list', path: c.path });
  ok('S26 逐级点面包屑不越界', calls.webviewPosts.filter(x => x.type === 'error').length === errBefore26);
  // 设备形态复现：cwd 为 /storage/emulated/0 realpath 形态（本机无 /storage 时才构造，测毕清理）
  let made26 = false;
  try { if (!fs.existsSync('/storage')) { fs.mkdirSync('/storage/emulated/0/大一资料库/先不用', { recursive: true }); made26 = true; } } catch (e) {}
  if (made26) {
    await calls.webviewMsgCb({ type: 'list', path: '/storage/emulated/0/大一资料库/先不用' });
    e26 = calls.webviewPosts[calls.webviewPosts.length - 1];
    ok('S26 realpath 形态面包屑根正确', e26.type === 'entries' && e26.crumbs[0].path === '/storage/emulated/0' && e26.crumbs.length === 3);
    const eb26 = calls.webviewPosts.filter(x => x.type === 'error').length;
    for (const c of e26.crumbs) await calls.webviewMsgCb({ type: 'list', path: c.path });
    ok('S26 realpath 形态逐级回点不越界', calls.webviewPosts.filter(x => x.type === 'error').length === eb26);
    try { fs.rmSync('/storage', { recursive: true, force: true }); } catch (e) {}
  }
  // S26b 设备形态单测：直接求值 crumbsFor 源码，注入设备根集合（不依赖本机 /storage）
  const src26 = fs.readFileSync(path.join(__dirname, 'extension.js'), 'utf8');
  const fnSrc26 = src26.slice(src26.indexOf('function crumbsFor'), src26.indexOf('async function listDir'));
  const crumbsFor26 = new Function('path', 'sharedRoots', fnSrc26 + '; return crumbsFor;')(path, () => ['/data/data/com.termux/files/home/storage/shared', '/storage/emulated/0', '/sdcard']);
  const cb26 = crumbsFor26('/storage/emulated/0/大一资料库/先不用');
  ok('S26 设备形态面包屑根正确', cb26[0].path === '/storage/emulated/0' && cb26.length === 3);
  ok('S26 设备形态各级绝对路径', cb26[1].path === '/storage/emulated/0/大一资料库' && cb26[2].path === '/storage/emulated/0/大一资料库/先不用');

  // S27 同尺寸短间隔改动：内容比对兜底
  const f27 = path.join(proj, 'same.txt');
  write(f27, 'aaaa');
  await cmd('termuxFileBridge.syncNow');
  write(f27, 'bbbb'); // 同尺寸、间隔远小于 TOL
  await cmd('termuxFileBridge.syncNow');
  ok('S27 内容兜底生效', read(path.join(mir, 'same.txt')) === 'bbbb');

  // S28 文件监视器触发自动更新
  write(path.join(proj, 'watched.txt'), 'w1');
  watcherCbs.create.forEach(cb => cb({ fsPath: path.join(proj, 'watched.txt') }));
  await sleep(2600);
  ok('S28 监视器新建触发更新', read(path.join(mir, 'watched.txt')) === 'w1');

  // S29 模式切换与直连复制路径
  ok('S29 同步中有旋转标识', calls.statusTexts.includes('$(sync~spin)'));
  responses.pick = items => items.find(i => i.label === 'direct');
  await cmd('termuxFileBridge.switchMode');
  ok('S29 直连切换提示迁移', calls.info.some(m => m.includes('已切直连')));
  await cmd('termuxFileBridge.copyPhonePath');
  ok('S29 直连复制工作区路径', calls.clipboard === proj);
  responses.pick = items => items.find(i => i.label === 'auto');
  await cmd('termuxFileBridge.switchMode');
  responses.pick = null;
  await cmd('termuxFileBridge.copyPhonePath');
  ok('S29 恢复 auto 后复制镜像路径', calls.clipboard === mir);

  // S30 设置面板其余分支（appendProjectName 勾选保存、直连落点弹层校验、设置页入口、面板按钮）
  const sp30 = calls.panels.filter(p => p.id === 'termuxFileBridgeSettings').pop();
  await sp30._msgCb({ type: 'setConfig', key: 'appendProjectName', value: false });
  ok('S30 appendProjectName 开关保存为 false', configStore['appendProjectName'] === false);
  await sp30._msgCb({ type: 'setConfig', key: 'appendProjectName', value: true });
  ok('S30 appendProjectName 开关翻回 true', configStore['appendProjectName'] === true);
  let e30 = calls.webviewPosts.filter(p => p.type === 'error').length;
  await sp30._msgCb({ type: 'setPath', kind: 'direct', value: '~/outside-direct' });
  let err30 = calls.webviewPosts.filter(p => p.type === 'error').pop();
  ok('S30 设置面板直连落点非共享存储被拒、不写且不关弹层', calls.webviewPosts.filter(p => p.type === 'error').length === e30 + 1 && String(err30.msg).includes('必须位于手机共享存储') && configStore['directRoot'] === undefined && calls.webviewPosts[calls.webviewPosts.length - 1].type === 'error');
  let n30 = calls.webviewPosts.length;
  await sp30._msgCb({ type: 'setPath', kind: 'direct', value: '~/storage/shared/Code2' });
  ok('S30 设置面板直连落点可改并回 ovClose+toast', configStore['directRoot'] === '~/storage/shared/Code2' && calls.webviewPosts.slice(n30).some(p => p.type === 'ovClose') && calls.webviewPosts.slice(n30).some(p => p.type === 'toast'));
  configStore['directRoot'] = '~/storage/shared/Code';
  await sp30._msgCb({ type: 'openSettingsUi' });
  ok('S30 设置页入口（面板按钮消息触发 openSettings）', calls.exec.includes('workbench.action.openSettings'));
  const rev30 = calls.reveals;
  await sp30._msgCb({ type: 'openManager' });
  ok('S30 设置面板开手机文件管理复用 reveal', calls.reveals > rev30);
  responses.pick = null; responses.input = undefined;

  // S31 面板其余操作：打开/覆盖确认/取消删除/更新镜像/复制路径
  await calls.webviewMsgCb({ type: 'open', path: path.join(mir, 'a.txt') });
  ok('S31 打开文件进编辑器', calls.opened.includes(path.join(mir, 'a.txt')));
  write(path.join(SHARED, 'dup.txt'), 'phone-version');
  write(path.join(proj, 'dup.txt'), 'ws-version');
  await calls.webviewMsgCb({ type: 'copyIn', path: path.join(SHARED, 'dup.txt') });
  ok('S31 拷入覆盖先弹面板内确认弹层（不覆盖）', lastConfirm() && lastConfirm().confirmType === 'copyIn' && read(path.join(proj, 'dup.txt')) === 'ws-version');
  await calls.webviewMsgCb({ type: 'copyIn', path: path.join(SHARED, 'dup.txt'), confirmed: true });
  ok('S31 拷入覆盖确认生效', read(path.join(proj, 'dup.txt')) === 'phone-version');
  write(path.join(SHARED, 'dup.txt'), 'phone-2');
  await calls.webviewMsgCb({ type: 'copyIn', path: path.join(SHARED, 'dup.txt') });
  ok('S31 取消覆盖保持原文件', read(path.join(proj, 'dup.txt')) === 'phone-version' && lastConfirm().confirmType === 'copyIn');
  await calls.webviewMsgCb({ type: 'del', path: path.join(SHARED, 'dup.txt') });
  ok('S31 取消删除保留文件', fs.existsSync(path.join(SHARED, 'dup.txt')) && lastConfirm().confirmType === 'del');
  await calls.webviewMsgCb({ type: 'sync' });
  ok('S31 面板更新镜像按钮', calls.webviewPosts.some(p => p.type === 'toast' && p.msg === '镜像已更新'));
  await calls.webviewMsgCb({ type: 'copypath', path: SHARED });
  ok('S31 复制当前路径', calls.clipboard === SHARED);

  // S32 新建文件夹名防穿越
  await calls.webviewMsgCb({ type: 'mkdir', path: SHARED, name: '../evil' });
  ok('S32 穿越名被拒', !fs.existsSync(path.join(HOME, 'storage', 'evil')) && calls.webviewPosts.some(p => p.type === 'error' && p.msg.includes('文件夹名')));
  await calls.webviewMsgCb({ type: 'mkdir', path: SHARED, name: 'ok-dir' });
  ok('S32 正常名仍可建', fs.existsSync(path.join(SHARED, 'ok-dir')));

  // S33 自定义排除与列表排序
  configStore['exclude'] = ['.git', 'node_modules', 'skipme'];
  write(path.join(proj, 'skipme', 's.txt'), 's');
  await cmd('termuxFileBridge.syncNow');
  ok('S33 自定义排除生效', !fs.existsSync(path.join(mir, 'skipme')));
  configStore['exclude'] = ['.git', 'node_modules'];
  const ent33 = calls.webviewPosts.filter(p => p.type === 'entries').pop();
  ok('S33 目录优先排序', ent33.items.every((it, i) => i === 0 || !it.isDir || ent33.items[i - 1].isDir));

  // S34-S42 Git 仓库可视化面板（本地 bare 仓库充当远程，真跑网络操作逻辑）
  const hasGit34 = (() => { try { execSync('git --version', { stdio: 'ignore' }); return true; } catch { return false; } })();
  if (hasGit34) {
    execSync(`git -C "${proj}" config user.email t@t.local`);
    execSync(`git -C "${proj}" config user.name Tester`);
    const bare = path.join(HOME, 'remote.git');
    execSync(`git init --bare -q "${bare}"`);
    execSync(`git -C "${proj}" remote add origin "${bare}"`);
    setWs(proj);
    await cmd('termuxFileBridge.openGitPanel');
    ok('S34 Git 面板创建', calls.panels.some(p => p.id === 'termuxFileBridgeGit'));
    await calls.webviewMsgCb({ type: 'ready' });
    await sleep(500); // 等自动连通测试回包
    let gs = calls.webviewPosts.filter(p => p.type === 'gitState').pop();
    ok('S34 状态含远程与仓库名', gs.isRepo === true && gs.remote && gs.remote.url === bare && gs.repoName === 'remote');
    ok('S34 分支与无上游状态', typeof gs.branch === 'string' && gs.branch.length > 0 && gs.ahead === null);
    const conn34 = calls.webviewPosts.filter(p => p.type === 'conn').pop();
    ok('S34 连通测试通过', !!conn34 && conn34.ok === true);

    // S35 暂存+提交反映到 HEAD 与 log
    write(path.join(proj, 'g.txt'), 'g1');
    await calls.webviewMsgCb({ type: 'op', op: 'add' });
    await calls.webviewMsgCb({ type: 'op', op: 'commit', message: 'first commit' });
    gs = calls.webviewPosts.filter(p => p.type === 'gitState').pop();
    ok('S35 提交反映到 HEAD 与 log', gs.head && gs.head.subject === 'first commit' && gs.log.length === 1);

    // S36 push 设上游 + pull 快进
    await calls.webviewMsgCb({ type: 'op', op: 'push' });
    gs = calls.webviewPosts.filter(p => p.type === 'gitState').pop();
    ok('S36 push 后领先落后归零', gs.ahead === 0 && gs.behind === 0);
    await calls.webviewMsgCb({ type: 'op', op: 'pull' });
    ok('S36 pull 快进成功', calls.webviewPosts.some(p => p.type === 'toast' && String(p.msg).includes('pull 完成')));

    // S37 新分支与点击切换
    await calls.webviewMsgCb({ type: 'op', op: 'branchNew', name: 'dev' });
    gs = calls.webviewPosts.filter(p => p.type === 'gitState').pop();
    ok('S37 新分支创建并切换', gs.branch === 'dev' && gs.branches.includes('dev'));
    await calls.webviewMsgCb({ type: 'op', op: 'checkout', name: gs.branches.find(b => b !== 'dev') });
    gs = calls.webviewPosts.filter(p => p.type === 'gitState').pop();
    ok('S37 分支芯片点击切回', gs.branch !== 'dev');

    // S38 远程 URL 可改
    const bare2 = path.join(HOME, 'remote2.git');
    execSync(`git init --bare -q "${bare2}"`);
    await calls.webviewMsgCb({ type: 'op', op: 'remoteSet', url: bare2 });
    gs = calls.webviewPosts.filter(p => p.type === 'gitState').pop();
    ok('S38 远程改后仓库名跟随', gs.remote.url === bare2 && gs.repoName === 'remote2');

    // S39 改动列表与 diff 视图
    write(path.join(proj, 'g.txt'), 'g2-changed');
    await calls.webviewMsgCb({ type: 'refresh' });
    gs = calls.webviewPosts.filter(p => p.type === 'gitState').pop();
    ok('S39 改动列表含 g.txt 且未暂存位保留', gs.status.some(f => f.path === 'g.txt' && f.xy === ' M'));
    await calls.webviewMsgCb({ type: 'op', op: 'diff', path: 'g.txt' });
    const dv39 = calls.webviewPosts.filter(p => p.type === 'diffView').pop();
    ok('S39 diff 视图含改动内容', !!dv39 && dv39.text.includes('g2-changed'));

    // S40 stash 与恢复
    await calls.webviewMsgCb({ type: 'op', op: 'stash' });
    gs = calls.webviewPosts.filter(p => p.type === 'gitState').pop();
    ok('S40 stash 后工作区干净', gs.status.length === 0 && gs.stash.length === 1);
    await calls.webviewMsgCb({ type: 'op', op: 'stashPop' });
    gs = calls.webviewPosts.filter(p => p.type === 'gitState').pop();
    ok('S40 stash pop 恢复改动', gs.status.some(f => f.path === 'g.txt'));

    // S41 克隆落盘并提示打开
    responses.info = '打开';
    await calls.webviewMsgCb({ type: 'op', op: 'clone', url: bare, dest: path.join(HOME, 'cloned') });
    responses.info = undefined;
    ok('S41 克隆落盘并提示打开', fs.existsSync(path.join(HOME, 'cloned', '.git')) && calls.exec.includes('vscode.openFolder'));

    // S42 状态栏第三按钮纯图标且相邻
    const barG = calls.statusItems.find(s => s.command === 'termuxFileBridge.openGitPanel');
    ok('S42 Git 按钮纯图标相邻', !!barG && barG.text === '$(git-branch)' && Math.abs(barG.prio - 99) === 1);
  }

  // S43-S50 AI 模型切换面板（cc-switch 机制：改写 ~/.claude/settings.json env）
  await cmd('termuxFileBridge.openAiPanel');
  ok('S43 AI 面板创建', calls.panels.some(p => p.id === 'termuxFileBridgeAi'));
  await calls.webviewMsgCb({ type: 'ready' });
  let as = calls.webviewPosts.filter(p => p.type === 'aiState').pop();
  ok('S43 预置供应商齐全', as.providers.some(p => p.id === 'deepseek') && as.providers.some(p => p.id === 'kimi') && as.active === null);
  await calls.webviewMsgCb({ type: 'op', op: 'apply', id: 'kimi', model: 'kimi-k3[1m]' });
  ok('S44 无密钥_apply 被拒', calls.webviewPosts.some(p => p.type === 'error' && String(p.msg).includes('请先为')));
  await calls.webviewMsgCb({ type: 'op', op: 'setKey', id: 'deepseek', key: 'sk-test-deepseek-123456' });
  await calls.webviewMsgCb({ type: 'op', op: 'apply', id: 'deepseek', model: 'deepseek-v4-pro' });
  const sf = path.join(HOME, '.claude', 'settings.json');
  let sj = JSON.parse(read(sf));
  ok('S44 env 写入正确', sj.env.ANTHROPIC_BASE_URL === 'https://api.deepseek.com/anthropic' && sj.env.ANTHROPIC_MODEL === 'deepseek-v4-pro' && sj.env.ANTHROPIC_AUTH_TOKEN === 'sk-test-deepseek-123456');
  as = calls.webviewPosts.filter(p => p.type === 'aiState').pop();
  ok('S44 激活态跟随', as.active && as.active.base === 'https://api.deepseek.com/anthropic' && as.active.model === 'deepseek-v4-pro');
  await calls.webviewMsgCb({ type: 'op', op: 'apply', id: 'deepseek', model: 'deepseek-flash' });
  sj = JSON.parse(read(sf));
  ok('S45 模型芯片一键换', sj.env.ANTHROPIC_MODEL === 'deepseek-flash' && sj.env.ANTHROPIC_SMALL_FAST_MODEL === 'deepseek-flash');
  await calls.webviewMsgCb({ type: 'op', op: 'setKey', id: 'kimi', key: 'sk-test-kimi-abcdef' });
  await calls.webviewMsgCb({ type: 'op', op: 'apply', id: 'kimi', model: 'kimi-k3[1m]' });
  sj = JSON.parse(read(sf));
  ok('S46 供应商一键换', sj.env.ANTHROPIC_BASE_URL === 'https://api.moonshot.cn/anthropic' && sj.env.ANTHROPIC_MODEL === 'kimi-k3[1m]');
  await calls.webviewMsgCb({ type: 'op', op: 'addCustom', fields: { name: 'MyVendor', base: 'https://vendor.example.com/anthropic', models: 'p-pro,p-flash' } });
  as = calls.webviewPosts.filter(p => p.type === 'aiState').pop();
  const cust = as.providers.find(p => p.custom);
  ok('S47 自定义供应商可加', !!cust && cust.name === 'MyVendor' && cust.models.length === 2);
  sj = JSON.parse(read(sf)); sj.foo = 1; sj.env.OTHER = 'x';
  fs.writeFileSync(sf, JSON.stringify(sj));
  await calls.webviewMsgCb({ type: 'op', op: 'apply', id: 'deepseek', model: 'deepseek-v4-pro' });
  sj = JSON.parse(read(sf));
  ok('S48 合并不毁无关字段', sj.foo === 1 && sj.env.OTHER === 'x' && sj.env.ANTHROPIC_MODEL === 'deepseek-v4-pro');
  await calls.webviewMsgCb({ type: 'op', op: 'test', id: 'deepseek' });
  const conn49 = calls.webviewPosts.filter(p => p.type === 'conn' && p.id === 'deepseek').pop();
  ok('S49 假密钥连通判失败', !!conn49 && conn49.ok === false);
  ok('S50 v0.12.3 移除状态栏 AI ⚡ 图标（无 $(zap) / openAiPanel 状态栏项），AI 命令仍注册', !calls.statusItems.some(s => s.command === 'termuxFileBridge.openAiPanel' || String(s.text || '').includes('$(zap)')) && typeof registered.get('termuxFileBridge.openAiPanel') === 'function' && typeof registered.get('termuxFileBridge.openAiClaude') === 'function');

  // S51-S58 预设参数（上下文k/思考/输出/超时）与全自定义
  as = calls.webviewPosts.filter(p => p.type === 'aiState').pop();
  ok('S51 预设分类与参数齐全', as.providers.length >= 8 && as.providers.every(p => p.category && p.models.every(m => m.contextK > 0 && m.thinking && m.maxOutput > 0)));
  await calls.webviewMsgCb({ type: 'op', op: 'apply', id: 'deepseek', model: 'deepseek-v4-pro' });
  sj = JSON.parse(read(sf));
  ok('S52 上下文/思考/输出/超时写入JSON', sj.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS === '262144' && sj.env.MAX_THINKING_TOKENS === '31999' && sj.env.CLAUDE_CODE_EFFORT_LEVEL === 'high' && sj.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS === '64000' && sj.env.API_TIMEOUT_MS === '600000');
  await calls.webviewMsgCb({ type: 'op', op: 'apply', id: 'deepseek', model: 'deepseek-flash' });
  sj = JSON.parse(read(sf));
  ok('S53 思考off写0并清effort', sj.env.MAX_THINKING_TOKENS === '0' && sj.env.CLAUDE_CODE_EFFORT_LEVEL === undefined);
  await calls.webviewMsgCb({ type: 'op', op: 'apply', id: 'kimi', model: 'kimi-k3[1m]' });
  sj = JSON.parse(read(sf));
  ok('S54 1M上下文档位', sj.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS === '1024000');
  await calls.webviewMsgCb({ type: 'op', op: 'edit', id: 'deepseek', fields: { name: 'MyDS', base: 'https://ds.example.com/anthropic', models: 'm1:64:low:8000', timeoutMs: '300000' } });
  as = calls.webviewPosts.filter(p => p.type === 'aiState').pop();
  const eds = as.providers.find(p => p.id === 'deepseek');
  ok('S55 预设可编辑', eds.name === 'MyDS' && eds.base === 'https://ds.example.com/anthropic' && eds.models[0].contextK === 64);
  await calls.webviewMsgCb({ type: 'op', op: 'apply', id: 'deepseek', model: 'm1' });
  sj = JSON.parse(read(sf));
  ok('S55 编辑后apply用新参数', sj.env.ANTHROPIC_BASE_URL === 'https://ds.example.com/anthropic' && sj.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS === '65536' && sj.env.API_TIMEOUT_MS === '300000');
  await calls.webviewMsgCb({ type: 'op', op: 'remove', id: 'glm' });
  as = calls.webviewPosts.filter(p => p.type === 'aiState').pop();
  ok('S56 预设可删除', !as.providers.some(p => p.id === 'glm'));
  await calls.webviewMsgCb({ type: 'op', op: 'restore' });
  as = calls.webviewPosts.filter(p => p.type === 'aiState').pop();
  ok('S56 可恢复且编辑清空', as.providers.some(p => p.id === 'glm') && as.providers.find(p => p.id === 'deepseek').name === 'DeepSeek');
  const qBefore57 = calls.quick.length;
  await calls.webviewMsgCb({ type: 'op', op: 'think', id: 'deepseek', value: 'low' });
  ok('S57 v0.12.3 思考强度改用自绘 op:think（不经原生 showQuickPick）', calls.quick.length === qBefore57);
  await calls.webviewMsgCb({ type: 'op', op: 'apply', id: 'deepseek', model: 'deepseek-v4-pro' });
  sj = JSON.parse(read(sf));
  ok('S57 思考强度覆盖生效', sj.env.MAX_THINKING_TOKENS === '4096' && sj.env.CLAUDE_CODE_EFFORT_LEVEL === 'low');
  await calls.webviewMsgCb({ type: 'op', op: 'addCustom', fields: { name: 'SpecCo', base: 'https://spec.example.com/anthropic', models: 'a:512:high:64000,b:32:off:4000' } });
  as = calls.webviewPosts.filter(p => p.type === 'aiState').pop();
  const sc = as.providers.find(p => p.name === 'SpecCo');
  ok('S58 自定义模型参数解析', !!sc && sc.models[0].contextK === 512 && sc.models[1].thinking === 'off' && sc.models[1].maxOutput === 4000);

// S59-S64 工作区管理面板（原可视化选文件夹升级）+ 输入防失焦取消
  await cmd('termuxFileBridge.openFolderPicker');
  ok('S59 工作区管理面板创建', calls.panels.some(p => p.id === 'termuxFileBridgeFolder') && calls.panels.filter(p => p.id === 'termuxFileBridgeFolder').pop().webview.html.includes('工作区管理'));
  await calls.webviewMsgCb({ type: 'ready' });
  let ps = calls.webviewPosts.filter(p => p.type === 'pickState').pop();
  ok('S59 默认工作区目录与简洁面包屑', ps.view === 'workspace' && ps.cwd === path.join(HOMER, 'projects') && ps.crumbs[0].label === '工作区' && ps.dirs.includes('demo'));
  await calls.webviewMsgCb({ type: 'list', view: 'browse', path: SHARED });
  ps = calls.webviewPosts.filter(p => p.type === 'pickState').pop();
  ok('S60 可浏览手机存储且短标签', ps.view === 'browse' && ps.dirs.includes('CodeMirror') && ps.crumbs[0].label === '内部存储' && ps.crumbs.every(c => !c.label.includes('/data/')));
  await calls.webviewMsgCb({ type: 'open', view: 'workspace', path: path.join(HOME, 'projects', 'demo') });
  const oa = calls.execArgs.filter(x => x.id === 'vscode.openFolder').pop();
  ok('S61 一键打开为工作区', !!oa && oa.args[0].fsPath === path.join(HOMER, 'projects', 'demo'));
  const errN62 = calls.webviewPosts.filter(p => p.type === 'error').length;
  await calls.webviewMsgCb({ type: 'list', view: 'workspace', path: '/etc' });
  ok('S62 越界被拒', calls.webviewPosts.filter(p => p.type === 'error').length === errN62 + 1 && String(calls.webviewPosts.filter(p => p.type === 'error').pop().msg).includes('越界'));
  await calls.webviewMsgCb({ type: 'up', view: 'browse', path: path.join(SHARED, 'CodeMirror') });
  ps = calls.webviewPosts.filter(p => p.type === 'pickState').pop();
  ok('S63 浏览模式上级回存储根', ps.view === 'browse' && ps.cwd === SHARED);
  const src64 = fs.readFileSync(path.join(__dirname, 'extension.js'), 'utf8');
  ok('S64 剩余所有 QuickPick 均防失焦取消且无 showInputBox（设置 QuickPick 已废弃）', (() => { const qp = (src64.match(/showQuickPick\(/g) || []).length; return qp >= 4 && (src64.match(/ignoreFocusOut: true/g) || []).length >= qp && !/showInputBox/.test(src64); })());
  const barF = calls.statusItems.find(s => s.command === 'termuxFileBridge.openFolderPicker');
  ok('S64 选文件夹按钮纯图标相邻', !!barF && barF.text === '$(folder-opened)' && Math.abs(barF.prio - 97) === 1);


// ================================================================
  // v0.8.0：三应用模型切换（Claude Code / Codex / Gemini CLI）+ 审计修复回归
  // ================================================================
  const panelOf = id => calls.panels.filter(p => p.id === id).pop();
  const sendTo = async (id, msg) => { const p = panelOf(id); assert.ok(p && p._msgCb, 'panel missing: ' + id); await p._msgCb(msg); };
  const lastPost = (type, pred) => calls.webviewPosts.filter(p => p.type === type && (!pred || pred(p))).pop();
  const errPosts = () => calls.webviewPosts.filter(p => p.type === 'error');

  // S65 三应用 Tab：切到 Codex / Gemini，各自预设与参数
  await sendTo('termuxFileBridgeAi', { type: 'app', app: 'codex' });
  let cs = lastPost('aiState');
  ok('S65 三应用 Tab 存在', cs.app === 'codex' && cs.apps.map(a => a.id).join(',') === 'claude,codex,gemini');
  ok('S65 Codex 预设齐全', cs.providers.some(p => p.id === 'deepseek') && cs.providers.some(p => p.id === 'kimi') && cs.providers.some(p => p.id === 'openai' && p.official) && cs.active === null);
  ok('S65 Codex 模型参数齐全', cs.providers.every(p => p.models.length > 0 && p.models.every(m => m.contextK > 0 && m.thinking)));
  await sendTo('termuxFileBridgeAi', { type: 'app', app: 'gemini' });
  cs = lastPost('aiState');
  ok('S65 Gemini 预设齐全', cs.app === 'gemini' && cs.providers.some(p => p.id === 'google' && p.official) && cs.providers.some(p => p.id === 'aistudio') && cs.providers.some(p => p.id === 'openrouter'));

  // S66 Codex 一键切换：只改关键字段，保留注释 / MCP / 自建表 / auth.json
  const codexDir = path.join(HOME, '.codex');
  const codexCfg = path.join(codexDir, 'config.toml');
  const codexAuth = path.join(codexDir, 'auth.json');
  const origToml = [
    '# Codex 配置（用户注释）',
    'model = "old-model"',
    'model_reasoning_effort = "low"',
    '',
    '# MCP 服务',
    '[mcp_servers.fetch]',
    'command = "uvx"',
    'args = ["mcp-server-fetch"]',
    '',
    '# 用户自建供应商',
    '[model_providers.myown]',
    'name = "MyOwn"',
    'base_url = "https://myown.example.com/v1"',
    'wire_api = "responses"',
    ''
  ].join('\n');
  write(codexCfg, origToml);
  write(codexAuth, '{"OPENAI_API_KEY":"chatgpt-login-token-keep"}');
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'apply', app: 'codex', id: 'deepseek', model: 'deepseek-flash' });
  let ct = read(codexCfg);
  ok('S66 Codex 关键字段写入', /^model_provider = "custom"$/m.test(ct) && /^model = "deepseek-flash"$/m.test(ct) && /^model_reasoning_effort = "high"$/m.test(ct) && /^model_context_window = 1048576$/m.test(ct));
  ok('S66 Codex custom 表含端点/协议/密钥', ct.includes('[model_providers.custom]') && ct.includes('base_url = "https://api.deepseek.com"') && ct.includes('wire_api = "responses"') && ct.includes('experimental_bearer_token = "sk-test-deepseek-123456"'));
  ok('S66 Codex 保留注释/MCP/自建表', ct.includes('# Codex 配置（用户注释）') && ct.includes('# MCP 服务') && ct.includes('[mcp_servers.fetch]') && ct.includes('command = "uvx"') && ct.includes('[model_providers.myown]') && ct.includes('https://myown.example.com/v1'));
  ok('S66 Codex 不碰 auth.json', read(codexAuth) === '{"OPENAI_API_KEY":"chatgpt-login-token-keep"}');
  cs = lastPost('aiState');
  ok('S66 Codex 激活态从配置反推', cs.app === 'codex' && cs.active && cs.active.base === 'https://api.deepseek.com' && cs.active.model === 'deepseek-flash' && cs.activeId === 'deepseek');

  // S67 Codex 换供应商：custom 表覆盖不重复、旧密钥消失
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'setKey', app: 'codex', id: 'kimi', key: 'sk-test-kimi-codex-9999' });
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'apply', app: 'codex', id: 'kimi', model: 'kimi-for-coding' });
  ct = read(codexCfg);
  ok('S67 Codex 覆盖 custom 表', (ct.match(/\[model_providers\.custom\]/g) || []).length === 1 && ct.includes('base_url = "https://api.moonshot.cn/v1"') && ct.includes('experimental_bearer_token = "sk-test-kimi-codex-9999"') && !ct.includes('sk-test-deepseek-123456'));
  ok('S67 Codex 切后其它表仍在', ct.includes('[mcp_servers.fetch]') && ct.includes('[model_providers.myown]') && /^model = "kimi-for-coding"$/m.test(ct) && /^model_context_window = 262144$/m.test(ct));

  // S68 Codex 切官方登录态：移除路由与密钥行，不动 auth.json
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'apply', app: 'codex', id: 'openai', model: 'gpt-5.6-sol' });
  ct = read(codexCfg);
  ok('S68 Codex 官方登录态', !/^\s*model_provider\s*=/m.test(ct) && /^model = "gpt-5\.6-sol"$/m.test(ct) && !ct.includes('experimental_bearer_token') && ct.includes('[model_providers.custom]'));
  ok('S68 Codex 官方不改 auth.json', read(codexAuth).includes('chatgpt-login-token-keep'));
  cs = lastPost('aiState');
  ok('S68 Codex 官方激活态', cs.active && cs.active.official === true && cs.activeId === 'openai');

  // S69 Codex 坏 TOML 拒写；修复后可写
  const badToml = 'model = "oops"\n[broken\n';
  write(codexCfg, badToml);
  const errN69 = errPosts().length;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'apply', app: 'codex', id: 'deepseek', model: 'deepseek-flash' });
  ok('S69 Codex 坏 TOML 拒写', read(codexCfg) === badToml && errPosts().length === errN69 + 1 && String(lastPost('error').msg).includes('TOML'));
  // S69b 非法键值行（非 key = value）同样拒写
  const badToml2 = 'THIS IS NOT = = TOML [[[\nmodel = "x"\n';
  write(codexCfg, badToml2);
  const errN69b = errPosts().length;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'apply', app: 'codex', id: 'deepseek', model: 'deepseek-flash' });
  ok('S69b Codex 非法键值行拒写', read(codexCfg) === badToml2 && errPosts().length === errN69b + 1 && String(lastPost('error').msg).includes('TOML'));
  write(codexCfg, origToml);
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'apply', app: 'codex', id: 'deepseek', model: 'deepseek-flash' });
  ok('S69 Codex 恢复后可写', read(codexCfg).includes('experimental_bearer_token = "sk-test-deepseek-123456"') && /^model_reasoning_effort = "high"$/m.test(read(codexCfg)));

  // S70 Codex 自定义供应商（wire_api=chat）增 / 设密钥 / 应用 / 删
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'addCustom', app: 'codex', fields: { name: 'MyCodex', base: 'https://codex.example.com/v1', wireApi: 'chat', models: 'm-a:128:medium:32000,m-b:64:low:32000', timeoutMs: '450000' } });
  cs = lastPost('aiState');
  const cc70 = cs.providers.find(p => p.name === 'MyCodex');
  ok('S70 Codex 自定义供应商可加', !!cc70 && cc70.custom && cc70.wireApi === 'chat' && cc70.models.length === 2 && cc70.models[0].contextK === 128 && cc70.timeoutMs === 450000);
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'setKey', app: 'codex', id: cc70.id, key: 'sk-codex-custom-key' });
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'apply', app: 'codex', id: cc70.id, model: 'm-a' });
  ct = read(codexCfg);
  ok('S70 Codex 自定义 apply 生效', ct.includes('base_url = "https://codex.example.com/v1"') && ct.includes('wire_api = "chat"') && /^model_reasoning_effort = "medium"$/m.test(ct) && /^model_context_window = 131072$/m.test(ct) && ct.includes('experimental_bearer_token = "sk-codex-custom-key"'));
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'remove', app: 'codex', id: cc70.id });
  cs = lastPost('aiState');
  ok('S70 Codex 自定义可删', !cs.providers.some(p => p.name === 'MyCodex'));

  // S71 Gemini 一键切换：.env 行级 merge（保留注释/用户变量）+ settings.json 只改关键字段
  const gemDir = path.join(HOME, '.gemini');
  const gemEnv = path.join(gemDir, '.env'), gemSet = path.join(gemDir, 'settings.json');
  write(gemEnv, ['# 我的 Gemini 配置', 'GEMINI_SANDBOX=docker', 'DEBUG=1', 'GEMINI_API_KEY=old-key', 'GOOGLE_GEMINI_BASE_URL=https://old.example.com', ''].join('\n'));
  write(gemSet, JSON.stringify({ mcpServers: { fetch: { command: 'uvx', args: ['mcp-server-fetch'] } }, model: { compressionThreshold: 0.7, name: 'old-model' }, security: { auth: { selectedType: 'oauth-personal', useExternal: true } }, ui: { theme: 'Default' } }, null, 2));
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'setKey', app: 'gemini', id: 'openrouter', key: 'sk-or-test-12345678' });
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'apply', app: 'gemini', id: 'openrouter', model: 'gemini-3.8-flash' });
  let ge = read(gemEnv);
  ok('S71 Gemini .env 清旧写新', ge.includes('GEMINI_API_KEY=sk-or-test-12345678') && ge.includes('GEMINI_MODEL=gemini-3.8-flash') && ge.includes('GOOGLE_GEMINI_BASE_URL=https://openrouter.ai/api') && !ge.includes('old-key') && !ge.includes('old.example.com'));
  ok('S71 Gemini .env 保留注释与用户变量', ge.includes('# 我的 Gemini 配置') && ge.includes('GEMINI_SANDBOX=docker') && ge.includes('DEBUG=1'));
  let gs = JSON.parse(read(gemSet));
  ok('S71 Gemini settings.json 只改关键字段', gs.security.auth.selectedType === 'gemini-api-key' && gs.security.auth.useExternal === true && gs.model.name === 'gemini-3.8-flash' && gs.model.compressionThreshold === 0.7 && gs.mcpServers.fetch.command === 'uvx' && gs.ui.theme === 'Default');
  cs = lastPost('aiState');
  ok('S71 Gemini 激活态', cs.active && cs.active.base === 'https://openrouter.ai/api' && cs.activeId === 'openrouter');

  // S72 Gemini 切官方 OAuth：清托管行、selectedType=oauth-personal
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'apply', app: 'gemini', id: 'google', model: 'gemini-3.8-flash' });
  ge = read(gemEnv);
  ok('S72 Gemini 官方清托管行', !/^GEMINI_API_KEY=/m.test(ge) && !/^GOOGLE_GEMINI_BASE_URL=/m.test(ge) && !/^GEMINI_MODEL=/m.test(ge) && ge.includes('DEBUG=1') && ge.includes('# 我的 Gemini 配置'));
  gs = JSON.parse(read(gemSet));
  ok('S72 Gemini 官方 selectedType', gs.security.auth.selectedType === 'oauth-personal' && gs.model.name === 'gemini-3.8-flash' && gs.mcpServers && gs.ui.theme === 'Default');
  cs = lastPost('aiState');
  ok('S72 Gemini 官方激活态', cs.activeId === 'google' && cs.active.auth === 'oauth-personal');

  // S73 Gemini AI Studio（无 base = Google 官方端点）+ 坏 JSON 拒写
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'setKey', app: 'gemini', id: 'aistudio', key: 'sk-aistudio-key-1234' });
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'apply', app: 'gemini', id: 'aistudio', model: 'gemini-4-carbon' });
  ge = read(gemEnv);
  ok('S73 Gemini AI Studio 无 base 行', ge.includes('GEMINI_API_KEY=sk-aistudio-key-1234') && ge.includes('GEMINI_MODEL=gemini-4-carbon') && !/^GOOGLE_GEMINI_BASE_URL=/m.test(ge));
  const goodSet = read(gemSet);
  write(gemSet, '{oops');
  const errN73 = errPosts().length;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'apply', app: 'gemini', id: 'openrouter', model: 'gemini-3.8-flash' });
  ok('S73 Gemini 坏 JSON 拒写', read(gemSet) === '{oops' && read(gemEnv) === ge && errPosts().length === errN73 + 1 && String(lastPost('error').msg).includes('JSON'));
  write(gemSet, goodSet);

  // S74 入口：三个直达命令 + 设置菜单 + 快捷菜单 + quickSwitchAi 三步切换
  await cmd('termuxFileBridge.openAiCodex'); await sleep(40);
  cs = lastPost('aiState');
  ok('S74 openAiCodex 直达 Codex Tab', cs.app === 'codex');
  await cmd('termuxFileBridge.openAiClaude'); await sleep(40);
  cs = lastPost('aiState');
  ok('S74 openAiClaude 直达 Claude Tab', cs.app === 'claude');
  await cmd('termuxFileBridge.openAiGemini'); await sleep(40);
  cs = lastPost('aiState');
  ok('S74 openAiGemini 直达 Gemini Tab', cs.app === 'gemini');
  let qsteps = [];
  qsteps = [items => items.find(i => i.id === 'codex'), items => items.find(i => i.id === 'kimi'), items => items.find(i => i.model === 'kimi-for-coding')];
  responses.pick = items => { const f = qsteps.shift(); return f ? f(items) : undefined; };
  await cmd('termuxFileBridge.quickSwitchAi');
  responses.pick = null;
  ct = read(codexCfg);
  ok('S74 quickSwitchAi 三步切换', ct.includes('base_url = "https://api.moonshot.cn/v1"') && /^model = "kimi-for-coding"$/m.test(ct) && calls.info.some(m => String(m).includes('已切换') && String(m).includes('Kimi')));
  await cmd('termuxFileBridge.openSettings');
  const sp74 = calls.panels.filter(p => p.id === 'termuxFileBridgeSettings').pop();
  ok('S74 设置页面加回 AI 模型切换区块（4 个页面跳转按钮），AI 命令仍保留在命令面板', !!sp74 && ['bAiClaude','bAiCodex','bAiGemini','bAiQuick','AI 模型切换','Claude Code','Codex','Gemini CLI','一键切换'].every(x => sp74.webview.html.includes(x)) && ['termuxFileBridge.openAiPanel','termuxFileBridge.openAiClaude','termuxFileBridge.openAiCodex','termuxFileBridge.openAiGemini','termuxFileBridge.quickSwitchAi'].every(c => typeof registered.get(c) === 'function'));
  await cmd('termuxFileBridge.openAiPanel'); await sleep(40);
  cs = lastPost('aiState');
  ok('S74 打开 AI 模型切换面板命令仍可用', !!cs && ['claude','codex','gemini'].includes(cs.app));
  const rev74 = calls.reveals;
  await cmd('termuxFileBridge.menu');
  ok('S74 快捷菜单改为打开设置页面且含 AI 跳转区块', calls.reveals > rev74 && sp74.webview.html.includes('文件桥·设置') && sp74.webview.html.includes('bAiClaude'));
  // 原设置菜单 quickSwitch 功能改由命令面板 quickSwitchAi 保持：Codex 切到 deepseek
  let qsteps2 = [items => items.find(i => i.id === 'codex'), items => items.find(i => i.id === 'deepseek'), items => items.find(i => i.model === 'deepseek-v4-pro')];
  responses.pick = items => { const f = qsteps2.shift(); return f ? f(items) : undefined; };
  await cmd('termuxFileBridge.quickSwitchAi');
  responses.pick = null;
  sj = JSON.parse(read(sf));
  ok('S74 quickSwitchAi 仍可切 Codex → deepseek（原设置菜单能力保留在命令面板）', sj.env.ANTHROPIC_BASE_URL === 'https://api.deepseek.com/anthropic' && sj.env.ANTHROPIC_MODEL === 'deepseek-v4-pro');
  await cmd('termuxFileBridge.openAiCodex'); await sleep(30);

  // S75 首写备份 + 密钥不回显明文
  const bdir = path.join(HOME, '.termux-file-bridge', 'backups', 'ai-first-write');
  const bfiles = fs.existsSync(bdir) ? fs.readdirSync(bdir) : [];
  const baks = bfiles.filter(f => f.endsWith('.bak'));
  ok('S75 已存在配置首写前已备份', baks.length >= 3 && bfiles.some(f => f.endsWith('.source')));
  const codexBak = baks.find(f => f.startsWith('config.toml.'));
  ok('S75 备份为最早原件', !!codexBak && read(path.join(bdir, codexBak)) === origToml);
  cs = lastPost('aiState');
  ok('S75 密钥不回显明文', !JSON.stringify(calls.webviewPosts.filter(p => p.type === 'aiState')).includes('sk-test-deepseek-123456') && cs.providers.find(p => p.id === 'deepseek').keyMask.includes('…'));

  // S76 连通测试（Codex 端点）与无密钥拒绝
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'test', app: 'codex', id: 'deepseek' });
  const cc76 = lastPost('conn', p => p.app === 'codex');
  ok('S76 Codex 假密钥连通判失败', !!cc76 && cc76.ok === false);
  const errN76 = errPosts().length;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'apply', app: 'codex', id: 'glm', model: 'glm-5.3' });
  ok('S76 Codex 无密钥 apply 被拒', errPosts().length === errN76 + 1 && String(lastPost('error').msg).includes('请先为'));

  // S77 文件管理修复：别名存储根不可删 / 逃逸 symlink 下新建路径被拒
  const errN77 = errPosts().length;
  await sendTo('termuxFileBridgeManager', { type: 'del', path: path.join(HOME, 'alias-shared') });
  ok('S77 别名存储根拒删', fs.existsSync(SHARED) && errPosts().length === errN77 + 1 && String(lastPost('error').msg).includes('存储根'));
  let madeEsc = false;
  try { fs.symlinkSync(HOME, path.join(SHARED, 'esc-home'), 'dir'); madeEsc = true; } catch (e) {}
  if (madeEsc) {
    const errN77b = errPosts().length;
    await sendTo('termuxFileBridgeManager', { type: 'list', path: path.join(SHARED, 'esc-home', 'nonexistent') });
    ok('S77 逃逸 symlink 下路径被拒', errPosts().length === errN77b + 1 && String(lastPost('error').msg).includes('越界'));
    const errN77c = errPosts().length;
    await sendTo('termuxFileBridgeManager', { type: 'mkdir', path: path.join(SHARED, 'esc-home', 'not-there') });
    ok('S77 逃逸 symlink 下 mkdir 被拒', errPosts().length === errN77c + 1 && !fs.existsSync(path.join(HOME, 'not-there')));
    fs.unlinkSync(path.join(SHARED, 'esc-home'));
  }

  // S78 镜像不能是工作区上级目录（防误删兄弟项目）
  const sib = path.join(HOME, 'projects', 'sibling');
  write(path.join(sib, 's.txt'), 'keep');
  configStore['mirrorRoot'] = '~/projects';
  configStore['appendProjectName'] = false;
  const errN78 = calls.error.length;
  await cmd('termuxFileBridge.syncNow');
  ok('S78 镜像为上级目录被拒', calls.error.slice(errN78).some(m => m.includes('上级目录')) && read(path.join(sib, 's.txt')) === 'keep' && fs.existsSync(path.join(proj, 'a.txt')));
  configStore['mirrorRoot'] = '~/storage/shared/CodeMirror';
  configStore['appendProjectName'] = true;

  // S79 空目录双向同步 + 源删后镜像空目录清除
  fs.mkdirSync(path.join(proj, 'emptydir', 'subempty'), { recursive: true });
  await cmd('termuxFileBridge.syncNow');
  ok('S79 空目录镜像到位', fs.existsSync(path.join(mir, 'emptydir', 'subempty')) && fs.statSync(path.join(mir, 'emptydir', 'subempty')).isDirectory());
  fs.rmSync(path.join(proj, 'emptydir'), { recursive: true, force: true });
  await cmd('termuxFileBridge.syncNow');
  ok('S79 源删后镜像空目录清除', !fs.existsSync(path.join(mir, 'emptydir')));

  // S80 回拨 mtime 的同尺寸改动：内容比对兜底
  const f80 = path.join(proj, 'roll.txt');
  write(f80, 'aaaa');
  await cmd('termuxFileBridge.syncNow');
  write(f80, 'bbbb');
  const old80 = new Date(Date.now() - 60000);
  fs.utimesSync(f80, old80, old80);
  const m80 = path.join(mir, 'roll.txt');
  fs.utimesSync(m80, new Date(old80.getTime() + 500), new Date(old80.getTime() + 500));
  await cmd('termuxFileBridge.syncNow');
  ok('S80 回拨时间戳仍靠内容兜底', read(m80) === 'bbbb');

  // S81 拷入工作区支持文件夹 + 同名类型冲突保护
  write(path.join(SHARED, 'phonefolder', 'inner.txt'), 'in1');
  await sendTo('termuxFileBridgeManager', { type: 'copyIn', path: path.join(SHARED, 'phonefolder') });
  ok('S81 文件夹拷入工作区', read(path.join(proj, 'phonefolder', 'inner.txt')) === 'in1');
  write(path.join(SHARED, 'phonefolder2', 'inner.txt'), 'in2');
  write(path.join(proj, 'phonefolder2'), 'i-am-file');
  const errN81 = errPosts().length;
  await sendTo('termuxFileBridgeManager', { type: 'copyIn', path: path.join(SHARED, 'phonefolder2') });
  ok('S81 同名类型冲突被拒', errPosts().length === errN81 + 1 && String(lastPost('error').msg).includes('同名文件') && read(path.join(proj, 'phonefolder2')) === 'i-am-file');

  // S82 二进制/目录拒开、文件名校验、重命名
  write(path.join(SHARED, 'bin.dat'), Buffer.from([0, 1, 2, 3, 0]));
  const op82 = calls.opened.length;
  await sendTo('termuxFileBridgeManager', { type: 'open', path: path.join(SHARED, 'bin.dat') });
  ok('S82 二进制拒开', calls.opened.length === op82 && String(lastPost('error').msg).includes('二进制'));
  await sendTo('termuxFileBridgeManager', { type: 'open', path: SHARED });
  ok('S82 目录提示进入', String(lastPost('error').msg).includes('文件夹'));
  await sendTo('termuxFileBridgeManager', { type: 'mkdir', path: SHARED, name: 'bad.' });
  ok('S82 非法文件夹名被拒', String(lastPost('error').msg).includes('文件夹名') && !fs.existsSync(path.join(SHARED, 'bad.')));
  await sendTo('termuxFileBridgeManager', { type: 'mkdir', path: SHARED, name: 'ok-dir' });
  ok('S82 重名新建被拒', String(lastPost('error').msg).includes('同名项已存在'));
  await sendTo('termuxFileBridgeManager', { type: 'rename', path: path.join(SHARED, 'ok-dir'), name: 'ok-dir-2' });
  ok('S82 重命名生效（消息带 name）', fs.existsSync(path.join(SHARED, 'ok-dir-2')) && !fs.existsSync(path.join(SHARED, 'ok-dir')));

  // S83 界面精简：› 分隔符 + 初始化短路径（少斜杠）
  const mgrHtml83 = panelOf('termuxFileBridgeManager').webview.html;
  const fldHtml83 = panelOf('termuxFileBridgeFolder').webview.html;
  ok('S83 面包屑无斜杠分隔', !mgrHtml83.includes("' / '") && !fldHtml83.includes("' / '") && mgrHtml83.includes('›') && fldHtml83.includes('›'));
  await sendTo('termuxFileBridgeManager', { type: 'ready' });
  const init83 = lastPost('init');
  ok('S83 初始化短路径', init83.mirror === '内部存储/CodeMirror/demo' && init83.ws === '~/projects/demo');

  // S84 Git：copyUrl 入口补齐、未知操作有反馈、克隆落点已存在有前置提示
  if (hasGit34) {
    const pG = panelOf('termuxFileBridgeGit');
    ok('S84 Git 复制URL 按钮存在', !!pG && pG.webview.html.includes('bGCopyUrl') && pG.webview.html.includes("op: 'copyUrl'"));
    await sendTo('termuxFileBridgeGit', { type: 'op', op: 'copyUrl' });
    ok('S84 copyUrl 可触发', String(calls.clipboard).endsWith('remote2.git'));
    await sendTo('termuxFileBridgeGit', { type: 'op', op: 'nope' });
    ok('S84 未知 git 操作有提示', String(lastPost('error').msg).includes('未知操作'));
    const errN84 = errPosts().length;
    await sendTo('termuxFileBridgeGit', { type: 'op', op: 'clone', url: path.join(HOME, 'remote.git'), dest: path.join(HOME, 'cloned') });
    ok('S84 克隆目标已存在有前置提示', errPosts().length === errN84 + 1 && String(lastPost('error').msg).includes('已存在'));
  }

  // S85 直连迁移「覆盖合并」清理陈旧文件
  const stale85 = path.join(dest, 'stale-old.txt');
  write(stale85, 'old');
  responses.warn = '覆盖合并';
  responses.info = '打开新位置';
  await cmd('termuxFileBridge.migrateToShared');
  responses.warn = undefined;
  responses.info = undefined;
  ok('S85 覆盖合并清理陈旧文件', !fs.existsSync(stale85) && fs.existsSync(path.join(dest, 'a.txt')) && fs.existsSync(path.join(dest, 'roll.txt')));

// ================================================================
  // v0.9.0：工作区目录 workspaceRoot + 自动打开干净工作区 + 工作区管理面板（选/建/改名/删项目）
  // ================================================================
  const fldSend = m => sendTo('termuxFileBridgeFolder', m);
  const lastPick = () => lastPost('pickState');

  // S86 工作区根解析：默认 ~/projects、~ 展开、非法设置回退默认、自动建目录 + 引导 README
  delete configStore['workspaceRoot'];
  await fldSend({ type: 'ready' });
  let ws86 = lastPick();
  ok('S86 默认工作区根 ~/projects', ws86.view === 'workspace' && ws86.cwd === path.join(HOMER, 'projects') && ws86.rootShort === '~/projects' && ws86.crumbs[0].label === '工作区' && ws86.crumbs.length === 1 && ws86.roots[0].label === '工作区');
  ok('S86 初次建库放引导 README', fs.existsSync(path.join(HOME, 'projects', 'README.md')) && read(path.join(HOME, 'projects', 'README.md')).includes('工作区'));
  let e86 = errPosts().length;
  configStore['workspaceRoot'] = '~/storage/shared/proj';
  await fldSend({ type: 'ready' });
  ok('S86 共享存储被拒并回退默认', lastPick().cwd === path.join(HOMER, 'projects') && lastPick().rootShort === '~/projects' && errPosts().length === e86 + 1 && String(lastPost('error').msg).includes('共享存储') && !fs.existsSync(path.join(SHARED, 'proj')));
  e86 = errPosts().length;
  configStore['workspaceRoot'] = '~';
  await fldSend({ type: 'ready' });
  ok('S86 家目录本身被拒并回退默认', lastPick().cwd === path.join(HOMER, 'projects') && errPosts().length === e86 + 1 && String(lastPost('error').msg).includes('家目录本身'));
  e86 = errPosts().length;
  configStore['workspaceRoot'] = '/tmp/outside-ws-v09';
  await fldSend({ type: 'ready' });
  ok('S86 家目录之外被拒并回退默认', lastPick().cwd === path.join(HOMER, 'projects') && errPosts().length === e86 + 1 && String(lastPost('error').msg).includes('家目录') && !fs.existsSync('/tmp/outside-ws-v09'));
  configStore['workspaceRoot'] = '~/work-nested/deep';
  await fldSend({ type: 'ready' });
  ok('S86 ~ 展开并 mkdir -p', lastPick().cwd === path.join(HOMER, 'work-nested', 'deep') && lastPick().rootShort === '~/work-nested/deep' && fs.existsSync(path.join(HOME, 'work-nested', 'deep', 'README.md')));
  configStore['workspaceRoot'] = '~/projects';
  await fldSend({ type: 'ready' });
  const P = path.join(HOME, 'projects'); const PR = path.join(HOMER, 'projects');

  // S87 名称校验 / 越界 / 逃逸 symlink 拦截
  let e87 = errPosts().length;
  await fldSend({ type: 'list', view: 'workspace', path: SHARED });
  ok('S87 工作区视图拒绝共享存储路径', errPosts().length === e87 + 1 && String(lastPost('error').msg).includes('越界'));
  let made87 = false; try { fs.symlinkSync(SHARED, path.join(P, 'esc-link'), 'dir'); made87 = true; } catch (e) {}
  if (made87) {
    e87 = errPosts().length;
    await fldSend({ type: 'create', isProject: false, name: 'escapee', view: 'workspace', path: path.join(P, 'esc-link') });
    ok('S87 逃逸 symlink 下新建被拒', errPosts().length === e87 + 1 && String(lastPost('error').msg).includes('越界') && !fs.existsSync(path.join(SHARED, 'escapee')));
    e87 = errPosts().length;
    await fldSend({ type: 'create', isProject: true, name: 'nope', view: 'workspace', path: path.join(P, 'esc-link', 'nope') });
    ok('S87 逃逸 symlink 下不存在子路径被拒', errPosts().length === e87 + 1 && !fs.existsSync(path.join(SHARED, 'nope')));
    e87 = errPosts().length; responses.warn = '删除';
    await fldSend({ type: 'del', path: path.join(P, 'esc-link') });
    responses.warn = undefined;
    ok('S87 指向工作区外的链接不可删', errPosts().length === e87 + 1 && fs.existsSync(path.join(SHARED, 'CodeMirror')));
    fs.unlinkSync(path.join(P, 'esc-link'));
  }
  let badOk = true;
  for (const nm of ['bad.', 'a/b', '..', '.', 'a*b', 'x\\y', 'q?z']) {
    const before = errPosts().length;
    await fldSend({ type: 'create', isProject: false, name: nm, view: 'workspace', path: P });
    if (!(errPosts().length === before + 1 && String(lastPost('error').msg).includes('名称不合法'))) badOk = false;
  }
  ok('S87 非法名称被拒（点结尾/斜杠/.. /通配符/反斜杠）', badOk && !fs.existsSync(path.join(P, 'bad.')) && !fs.existsSync(path.join(HOME, 'out')));
  e87 = errPosts().length;
  await fldSend({ type: 'create', isProject: false, name: 'demo', view: 'workspace', path: P });
  ok('S87 重名新建被拒', errPosts().length === e87 + 1 && String(lastPost('error').msg).includes('同名'));
  const e87c = errPosts().length; const posts87 = calls.webviewPosts.length;
  await fldSend({ type: 'create', isProject: false, name: '   ', view: 'workspace', path: P });
  ok('S87 空名称被拒且不回 ovClose（弹层不关）', errPosts().length === e87c + 1 && calls.webviewPosts.length === posts87 + 1 && !calls.webviewPosts.slice(posts87).some(p => p.type === 'ovClose'));

  // S88 面板 CRUD：新建文件夹 / 嵌套新建 / 重命名 / 新建项目自动打开 / 删除二次确认
  await fldSend({ type: 'create', isProject: false, name: 'projA', view: 'workspace', path: P });
  ok('S88 新建文件夹生效并回传新列表', fs.existsSync(path.join(P, 'projA')) && lastPick().cwd === PR && lastPick().view === 'workspace' && lastPick().dirs.includes('projA'));
  await fldSend({ type: 'create', isProject: false, name: 'sub', view: 'workspace', path: path.join(PR, 'projA') });
  ok('S88 进入子目录后新建', fs.existsSync(path.join(P, 'projA', 'sub')) && lastPick().cwd === path.join(PR, 'projA') && lastPick().crumbs.map(c => c.label).join('/') === '工作区/projA');
  await fldSend({ type: 'rename', view: 'workspace', path: path.join(PR, 'projA'), name: 'projB' });
  ok('S88 重命名生效', fs.existsSync(path.join(P, 'projB')) && !fs.existsSync(path.join(P, 'projA')) && lastPick().cwd === PR);
  let e88 = errPosts().length;
  await fldSend({ type: 'rename', view: 'workspace', path: path.join(PR, 'projB'), name: 'sibling' });
  ok('S88 重命名撞名被拒', errPosts().length === e88 + 1 && String(lastPost('error').msg).includes('同名') && fs.existsSync(path.join(P, 'projB')));
  e88 = errPosts().length;
  await fldSend({ type: 'rename', path: PR });
  ok('S88 工作区根不可重命名', errPosts().length === e88 + 1 && String(lastPost('error').msg).includes('根目录'));
  e88 = errPosts().length;
  await fldSend({ type: 'del', path: PR });
  ok('S88 工作区根不可删除', errPosts().length === e88 + 1 && String(lastPost('error').msg).includes('根目录') && fs.existsSync(path.join(P, 'README.md')));
  const before88 = calls.execArgs.length;
  await fldSend({ type: 'create', isProject: true, name: 'projC', view: 'workspace', path: PR });
  const oa88 = calls.execArgs.filter(x => x.id === 'vscode.openFolder').pop();
  ok('S88 新建项目创建并自动打开', fs.existsSync(path.join(P, 'projC')) && calls.execArgs.length === before88 + 1 && oa88.args[0].fsPath === path.join(PR, 'projC'));
  const n88c = calls.webviewPosts.length;
  await fldSend({ type: 'del', path: path.join(PR, 'projC') });
  ok('S88 删除未确认不删且先弹面板内确认弹层', fs.existsSync(path.join(PR, 'projC')) && lastPost('confirm') && lastPost('confirm').confirmType === 'del' && String(lastPost('confirm').msg).includes('projC') && !calls.webviewPosts.slice(n88c).some(p => p.type === 'ovClose'));
  await fldSend({ type: 'del', path: path.join(PR, 'projC'), confirmed: true });
  ok('S88 确认后删除生效', !fs.existsSync(path.join(PR, 'projC')) && lastPick().cwd === PR && !lastPick().dirs.includes('projC'));
  await fldSend({ type: 'del', path: path.join(PR, 'projB'), confirmed: true });
  ok('S88 非空项目目录递归删除', !fs.existsSync(path.join(P, 'projB')) && !fs.existsSync(path.join(P, 'projB', 'sub')));

  // S89 浏览模式只读 + 修改工作区目录 + 设置/菜单入口 + 版本/命令/配置
  await fldSend({ type: 'browse' });
  ok('S89 进入浏览模式默认家目录', lastPick().view === 'browse' && lastPick().cwd === HOMER && lastPick().crumbs[0].label === '家目录' && lastPick().roots.map(r => r.label).join(',') === '家目录,内部存储');
  let e89 = errPosts().length;
  await fldSend({ type: 'create', isProject: false, name: 'x1', view: 'browse', path: PR });
  ok('S89 浏览模式拒绝新建', errPosts().length === e89 + 1 && String(lastPost('error').msg).includes('只读') && !fs.existsSync(path.join(P, 'x1')));
  e89 = errPosts().length;
  await fldSend({ type: 'rename', view: 'browse', path: path.join(PR, 'sibling'), name: 'y1' });
  ok('S89 浏览模式拒绝改名', errPosts().length === e89 + 1 && String(lastPost('error').msg).includes('只读') && fs.existsSync(path.join(P, 'sibling')));
  e89 = errPosts().length;
  await fldSend({ type: 'del', view: 'browse', path: path.join(PR, 'sibling') });
  ok('S89 浏览模式拒绝删除', errPosts().length === e89 + 1 && String(lastPost('error').msg).includes('只读') && fs.existsSync(path.join(P, 'sibling')));
  await fldSend({ type: 'setRoot', value: '~/work2-v09' });
  ok('S89 面板修改工作区目录', configStore['workspaceRoot'] === '~/work2-v09' && lastPick().cwd === path.join(HOMER, 'work2-v09') && lastPick().rootShort === '~/work2-v09' && lastPick().view === 'workspace' && fs.existsSync(path.join(HOME, 'work2-v09', 'README.md')));
  e89 = errPosts().length;
  await fldSend({ type: 'setRoot', value: '~/storage/shared/badroot' });
  ok('S89 修改为共享存储被拒且设置不变', errPosts().length === e89 + 1 && String(lastPost('error').msg).includes('工作区目录无效') && configStore['workspaceRoot'] === '~/work2-v09' && !fs.existsSync(path.join(SHARED, 'badroot')));
  e89 = errPosts().length;
  await fldSend({ type: 'setRoot', value: '~' });
  ok('S89 修改为家目录被拒', errPosts().length === e89 + 1 && configStore['workspaceRoot'] === '~/work2-v09');
  e89 = errPosts().length;
  await fldSend({ type: 'setRoot', value: '/tmp/elsewhere-v09' });
  ok('S89 修改到家目录外被拒', errPosts().length === e89 + 1 && configStore['workspaceRoot'] === '~/work2-v09' && !fs.existsSync('/tmp/elsewhere-v09'));
  e89 = errPosts().length;
  await fldSend({ type: 'list', view: 'workspace', path: PR });
  ok('S89 切换根后旧目录不可再访问', errPosts().length === e89 + 1 && String(lastPost('error').msg).includes('越界'));
  const n89a = calls.webviewPosts.length;
  await cmd('termuxFileBridge.openSettings');
  const sp89 = calls.panels.filter(p => p.id === 'termuxFileBridgeSettings').pop();
  ok('S89 设置页面含工作区管理入口/修改工作区目录按钮/自动打开工作区开关与说明', !!sp89 && ['bOpenFolderMgr','bModWs','tAutoOpenWorkspace','自动打开工作区','无文件夹时自动打开工作区'].every(x => sp89.webview.html.includes(x)));
  const n89s = calls.webviewPosts.length;
  await sp89._msgCb({ type: 'setPath', kind: 'workspace', value: '~/work3-v09' });
  ok('S89 设置页面改工作区目录（弹层消息）提交后生效并回 ovClose+toast+settingsState', configStore['workspaceRoot'] === '~/work3-v09' && fs.existsSync(path.join(HOME, 'work3-v09', 'README.md')) && calls.webviewPosts.slice(n89s).some(p => p.type === 'ovClose') && calls.webviewPosts.slice(n89s).some(p => p.type === 'toast') && calls.webviewPosts.slice(n89s).some(p => p.type === 'settingsState'));
  const rev89 = calls.reveals;
  await cmd('termuxFileBridge.menu');
  ok('S89 快捷菜单改为打开设置页面（不再 QuickPick，AI 为页面跳转按钮）', calls.reveals > rev89 && sp89.webview.html.includes('文件桥·设置') && sp89.webview.html.includes('bAiQuick'));
  const n89b = calls.webviewPosts.length;
  await cmd('termuxFileBridge.setWorkspaceRoot');
  ok('S89 修改工作区目录命令 → 复用工作区管理面板并弹 root 弹层（不再用原生输入框）', calls.webviewPosts.slice(n89b).some(p => p.type === 'openRoot') && configStore['workspaceRoot'] === '~/work3-v09');
  await fldSend({ type: 'setRoot', value: '~/work4-v09' });
  ok('S89 修改工作区目录命令弹层提交后生效', configStore['workspaceRoot'] === '~/work4-v09' && fs.existsSync(path.join(HOME, 'work4-v09', 'README.md')));
  ok('S89 openWorkspaceManager 别名与 openFolderPicker 同一实现', registered.get('termuxFileBridge.openWorkspaceManager') === registered.get('termuxFileBridge.openFolderPicker'));
  const pkg89 = JSON.parse(read(path.join(__dirname, 'package.json')));
  const cmds89 = pkg89.contributes.commands.map(c => c.command);
  const props89 = pkg89.contributes.configuration.properties;
  ok('S89 package.json 0.12.3 命令/配置齐全', pkg89.version === '0.12.3' && cmds89.includes('termuxFileBridge.openWorkspaceManager') && cmds89.includes('termuxFileBridge.setWorkspaceRoot') && cmds89.length === 19 && cmds89.includes('termuxFileBridge.setMirrorRoot') && props89['termuxFileBridge.workspaceRoot'].default === '~/projects' && props89['termuxFileBridge.autoOpenWorkspace'].default === true && pkg89.contributes.menus.commandPalette.some(x => x.command === 'termuxFileBridge.openWorkspaceManager' && x.when === 'false') && pkg89.contributes.commands.find(c => c.command === 'termuxFileBridge.openFolderPicker').title.includes('打开工作区管理'));
  const fldHtml89 = panelOf('termuxFileBridgeFolder').webview.html;
  ok('S89 面板标题与操作按钮', fldHtml89.includes('工作区管理') && fldHtml89.includes('bNewProject') && fldHtml89.includes('bNewFolder') && fldHtml89.includes('bSetRoot') && fldHtml89.includes('bBrowse') && fldHtml89.includes('bBackWs') && !fldHtml89.includes('选择文件夹'));

  // S90 自动打开干净工作区：各分支（放在最后，会重新 activate）
  configStore['workspaceRoot'] = '~/projects';
  delete configStore['autoOpenWorkspace'];
  const openCount = () => calls.execArgs.filter(x => x.id === 'vscode.openFolder').length;
  const clearOpens = () => { calls.execArgs.length = 0; };
  const boot = async ctx2 => { ext.activate(ctx2); await sleep(150); };
  setWs(null); clearOpens(); const ctxA90 = newContext(); await boot(ctxA90);
  let oa90 = calls.execArgs.filter(x => x.id === 'vscode.openFolder').pop();
  ok('S90 无文件夹时自动打开 workspaceRoot', !!oa90 && oa90.args[0].fsPath === path.join(HOMER, 'projects') && ctxA90.workspaceState.get('autoOpenTried', false) === true);
  setWs(HOME); clearOpens(); const ctxB90 = newContext(); await boot(ctxB90);
  oa90 = calls.execArgs.filter(x => x.id === 'vscode.openFolder').pop();
  ok('S90 打开家目录时自动切到 workspaceRoot', !!oa90 && oa90.args[0].fsPath === path.join(HOMER, 'projects'));
  setWs(path.join(HOME, 'projects', 'demo')); clearOpens(); const ctxC90 = newContext(); await boot(ctxC90);
  ok('S90 已打开工作区内项目不抢', openCount() === 0 && ctxC90.workspaceState.get('autoOpenTried', false) === false);
  setWs(path.join(HOME, 'projects')); clearOpens(); const ctxD90 = newContext(); await boot(ctxD90);
  ok('S90 已在 workspaceRoot 不重复打开', openCount() === 0);
  const realProj90 = path.join(HOME, 'work4-v09', 'myapp'); fs.mkdirSync(realProj90, { recursive: true });
  setWs(realProj90); clearOpens(); const ctxE90 = newContext(); await boot(ctxE90);
  ok('S90 打开别处真实项目不抢', openCount() === 0);
  setWs(null); clearOpens(); const ctxF90 = newContext(); await boot(ctxF90);
  ok('S90 首次无文件夹会打开', openCount() === 1);
  clearOpens(); await boot(ctxF90);
  ok('S90 同一会话已尝试过不再重试（防循环）', openCount() === 0 && ctxF90.workspaceState.get('autoOpenTried', false) === true);
  configStore['autoOpenWorkspace'] = false; setWs(null); clearOpens(); const ctxG90 = newContext(); await boot(ctxG90);
  ok('S90 关闭自动打开后不打开但仍确保目录存在', openCount() === 0 && fs.existsSync(path.join(HOME, 'projects', 'README.md')));
  delete configStore['autoOpenWorkspace'];
  configStore['workspaceRoot'] = '~/storage/shared/badroot2'; setWs(null); clearOpens(); const ctxH90 = newContext(); await boot(ctxH90);
  oa90 = calls.execArgs.filter(x => x.id === 'vscode.openFolder').pop();
  ok('S90 无效根设置回退默认后自动打开', !!oa90 && oa90.args[0].fsPath === path.join(HOMER, 'projects') && !fs.existsSync(path.join(SHARED, 'badroot2')));
  configStore['workspaceRoot'] = '~/projects';

  // ================================================================
  // v0.9.1：面板内自绘输入弹层（修安卓软键盘「确定」= IME 229 无法提交原生 showInputBox）
  // ================================================================
  const extSrc91 = read(path.join(__dirname, 'extension.js'));
  const htmlMgr91 = panelOf('termuxFileBridgeManager').webview.html;
  const htmlFld91 = panelOf('termuxFileBridgeFolder').webview.html;
  const htmlAi91 = panelOf('termuxFileBridgeAi').webview.html;
  const ovMarks = h => ['<form', 'id="ovForm"', 'enterkeyhint', 'autocomplete="off"', 'autocorrect="off"', 'autocapitalize="off"', 'spellcheck="false"', 'autofocus', 'id="ovOk"', 'id="ovCancel"', '确定', '取消', 'compositionend', 'isComposing', 'keyCode === 229', 'novalidate'].every(x => h.includes(x));
  ok('S91 三面板 HTML 均含自绘输入弹层（form/enterkeyhint/确定/取消/IME229）', ovMarks(htmlMgr91) && ovMarks(htmlFld91) && ovMarks(htmlAi91));
  ok('S91 弹层固定在顶部、输入框 16px 防缩放', ['#ov{', 'position:fixed', 'z-index:99', '#ov.show{display:flex}', 'font-size:16px'].every(x => htmlFld91.includes(x)) && htmlMgr91.includes('position:fixed') && htmlAi91.includes('position:fixed'));
  ok('S91 三面板 JS 均绑定 form submit + 组合态回车顺延 + 错误回弹层', ["$('ovForm').addEventListener('submit'", "compositionend", "ovPendingEnter", "ovErr("].every(x => htmlMgr91.includes(x) && htmlFld91.includes(x) && htmlAi91.includes(x)) && htmlAi91.includes("$('ovForm').addEventListener('keydown'"));
  ok('S91 弹层提示统一「输入后点确定或按回车」', htmlMgr91.includes('输入后点确定或按回车') && htmlFld91.includes('输入后点确定或按回车') && htmlAi91.includes('输入后点确定或按回车'));
  const pickerBody91 = extSrc91.slice(extSrc91.indexOf('function openFolderPicker('), extSrc91.indexOf('async function openSettings('));
  const mgrBody91 = extSrc91.slice(extSrc91.indexOf('function openManager('), extSrc91.indexOf('// ---------- Git 仓库可视化面板'));
  const aiOpBody91 = extSrc91.slice(extSrc91.indexOf('async function aiOp('), extSrc91.indexOf('function aiHtml('));
  const codeOnly91 = t => t.split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
  ok('S91 面板路径不再调用 showInputBox（工作区管理/手机文件/AI op）', !codeOnly91(pickerBody91).includes('showInputBox') && !codeOnly91(mgrBody91).includes('showInputBox') && !codeOnly91(aiOpBody91).includes('showInputBox') && !extSrc91.includes('aiAskFields'));
  ok('S91 全扩展 showInputBox 0 处（命令面板改工作区目录也走面板弹层）', (extSrc91.match(/showInputBox/g) || []).length === 0 && pickerBody91.includes("type: 'ovClose'") && mgrBody91.includes("type: 'ovClose'") && aiOpBody91.includes("type: 'ovClose'"));

  // S92 手机文件管理面板：mkdir / rename 走弹层消息带 name
  let n92 = calls.webviewPosts.length;
  await sendTo('termuxFileBridgeManager', { type: 'mkdir', path: SHARED, name: 'v91dir' });
  ok('S92 手机面板新建文件夹（带 name）回 ovClose+refresh', fs.existsSync(path.join(SHARED, 'v91dir')) && calls.webviewPosts.slice(n92).some(p => p.type === 'ovClose') && calls.webviewPosts.slice(n92).some(p => p.type === 'refresh'));
  n92 = calls.webviewPosts.length; let e92 = errPosts().length;
  await sendTo('termuxFileBridgeManager', { type: 'mkdir', path: SHARED, name: 'v91dir' });
  ok('S92 手机面板重名新建被拒：报错且不关弹层', errPosts().length === e92 + 1 && String(lastPost('error').msg).includes('同名项已存在') && !calls.webviewPosts.slice(n92).some(p => p.type === 'ovClose'));
  n92 = calls.webviewPosts.length; e92 = errPosts().length;
  await sendTo('termuxFileBridgeManager', { type: 'mkdir', path: SHARED, name: '../v91evil' });
  ok('S92 手机面板非法名被拒：报错且不关弹层', errPosts().length === e92 + 1 && String(lastPost('error').msg).includes('文件夹名') && !fs.existsSync(path.join(HOME, 'storage', 'v91evil')) && !calls.webviewPosts.slice(n92).some(p => p.type === 'ovClose'));
  n92 = calls.webviewPosts.length; e92 = errPosts().length;
  await sendTo('termuxFileBridgeManager', { type: 'mkdir', path: SHARED });
  ok('S92 手机面板缺少 name 报错且不关弹层', errPosts().length === e92 + 1 && String(lastPost('error').msg).includes('缺少文件夹名') && !calls.webviewPosts.slice(n92).some(p => p.type === 'ovClose'));
  n92 = calls.webviewPosts.length;
  await sendTo('termuxFileBridgeManager', { type: 'rename', path: path.join(SHARED, 'v91dir'), name: 'v91dir2' });
  ok('S92 手机面板重命名（带 name）回 ovClose+refresh', fs.existsSync(path.join(SHARED, 'v91dir2')) && !fs.existsSync(path.join(SHARED, 'v91dir')) && calls.webviewPosts.slice(n92).some(p => p.type === 'ovClose') && calls.webviewPosts.slice(n92).some(p => p.type === 'refresh'));
  const conflict91 = fs.readdirSync(SHARED).find(n => n !== 'v91dir2' && fs.statSync(path.join(SHARED, n)).isDirectory());
  n92 = calls.webviewPosts.length; e92 = errPosts().length;
  await sendTo('termuxFileBridgeManager', { type: 'rename', path: path.join(SHARED, 'v91dir2'), name: conflict91 });
  ok('S92 手机面板重命名撞名被拒且不关弹层', errPosts().length === e92 + 1 && String(lastPost('error').msg).includes('同名项已存在') && fs.existsSync(path.join(SHARED, 'v91dir2')) && !calls.webviewPosts.slice(n92).some(p => p.type === 'ovClose'));
  n92 = calls.webviewPosts.length; e92 = errPosts().length;
  await sendTo('termuxFileBridgeManager', { type: 'rename', path: path.join(SHARED, 'v91dir2') });
  ok('S92 手机面板重命名缺少 name 报错', errPosts().length === e92 + 1 && String(lastPost('error').msg).includes('缺少新名称'));
  n92 = calls.webviewPosts.length;
  await sendTo('termuxFileBridgeManager', { type: 'rename', path: path.join(SHARED, 'v91dir2'), name: 'v91dir2' });
  ok('S92 手机面板重命名为原名直接关弹层', calls.webviewPosts.slice(n92).some(p => p.type === 'ovClose') && fs.existsSync(path.join(SHARED, 'v91dir2')));
  await sendTo('termuxFileBridgeManager', { type: 'del', path: path.join(SHARED, 'v91dir2') });
  ok('S92 手机面板删除先弹面板内确认弹层', lastPost('confirm') && lastPost('confirm').confirmType === 'del' && fs.existsSync(path.join(SHARED, 'v91dir2')));
  await sendTo('termuxFileBridgeManager', { type: 'del', path: path.join(SHARED, 'v91dir2'), confirmed: true });
  ok('S92 清理测试目录', !fs.existsSync(path.join(SHARED, 'v91dir2')));

  // S93 工作区管理面板：弹层消息带 name/value 直接执行；失败不关弹层
  await fldSend({ type: 'ready' });
  let n93 = calls.webviewPosts.length;
  await fldSend({ type: 'create', isProject: false, name: 'v91a', view: 'workspace', path: PR });
  ok('S93 新建文件夹（带 name）成功回 ovClose+新列表', fs.existsSync(path.join(P, 'v91a')) && calls.webviewPosts.slice(n93).some(p => p.type === 'ovClose') && lastPick().dirs.includes('v91a') && lastPick().cwd === PR);
  n93 = calls.webviewPosts.length; let e93 = errPosts().length;
  await fldSend({ type: 'create', isProject: false, name: 'v91a', view: 'workspace', path: PR });
  ok('S93 工作区重名被拒：弹层不关（无 ovClose）', errPosts().length === e93 + 1 && String(lastPost('error').msg).includes('同名项已存在') && !calls.webviewPosts.slice(n93).some(p => p.type === 'ovClose'));
  n93 = calls.webviewPosts.length; e93 = errPosts().length;
  await fldSend({ type: 'create', isProject: false, name: '../v91evil2', view: 'workspace', path: PR });
  ok('S93 工作区非法名/穿越被拒且不关弹层', errPosts().length === e93 + 1 && String(lastPost('error').msg).includes('名称不合法') && !fs.existsSync(path.join(HOME, 'v91evil2')) && !calls.webviewPosts.slice(n93).some(p => p.type === 'ovClose'));
  n93 = calls.webviewPosts.length; e93 = errPosts().length;
  await fldSend({ type: 'create', isProject: false, view: 'workspace', path: PR });
  ok('S93 缺少 name 报「名称不合法」且不关弹层', errPosts().length === e93 + 1 && String(lastPost('error').msg).includes('名称不合法') && !calls.webviewPosts.slice(n93).some(p => p.type === 'ovClose'));
  n93 = calls.webviewPosts.length;
  await fldSend({ type: 'rename', view: 'workspace', path: path.join(PR, 'v91a'), name: 'v91b' });
  ok('S93 重命名（带 name）成功回 ovClose', fs.existsSync(path.join(P, 'v91b')) && !fs.existsSync(path.join(P, 'v91a')) && calls.webviewPosts.slice(n93).some(p => p.type === 'ovClose') && lastPick().dirs.includes('v91b'));
  n93 = calls.webviewPosts.length; e93 = errPosts().length;
  await fldSend({ type: 'rename', view: 'workspace', path: path.join(PR, 'v91b'), name: 'demo' });
  ok('S93 重命名撞名被拒：弹层不关', errPosts().length === e93 + 1 && String(lastPost('error').msg).includes('同名项已存在') && fs.existsSync(path.join(P, 'v91b')) && !calls.webviewPosts.slice(n93).some(p => p.type === 'ovClose'));
  n93 = calls.webviewPosts.length; e93 = errPosts().length;
  await fldSend({ type: 'rename', view: 'workspace', path: path.join(PR, 'v91b'), name: '../esc' });
  ok('S93 重命名非法名被拒且不关弹层', errPosts().length === e93 + 1 && String(lastPost('error').msg).includes('名称不合法') && fs.existsSync(path.join(P, 'v91b')) && !calls.webviewPosts.slice(n93).some(p => p.type === 'ovClose'));
  n93 = calls.webviewPosts.length;
  await fldSend({ type: 'rename', view: 'workspace', path: path.join(PR, 'v91b'), name: 'v91b' });
  ok('S93 重命名为原名直接关弹层且不报错', calls.webviewPosts.slice(n93).some(p => p.type === 'ovClose') && !calls.webviewPosts.slice(n93).some(p => p.type === 'error'));
  n93 = calls.webviewPosts.length; const before93 = calls.execArgs.length;
  await fldSend({ type: 'create', isProject: true, name: 'v91proj', view: 'workspace', path: PR });
  const oa93 = calls.execArgs.filter(x => x.id === 'vscode.openFolder').pop();
  ok('S93 新建项目（带 name）成功：ovClose + 自动打开', fs.existsSync(path.join(P, 'v91proj')) && calls.execArgs.length === before93 + 1 && oa93.args[0].fsPath === path.join(PR, 'v91proj') && calls.webviewPosts.slice(n93).some(p => p.type === 'ovClose'));
  n93 = calls.webviewPosts.length; e93 = errPosts().length;
  await fldSend({ type: 'setRoot', value: '~/storage/shared/v91root' });
  ok('S93 修改工作区目录为共享存储被拒：弹层不关、设置不变', errPosts().length === e93 + 1 && String(lastPost('error').msg).includes('工作区目录无效') && configStore['workspaceRoot'] === '~/projects' && !calls.webviewPosts.slice(n93).some(p => p.type === 'ovClose') && !fs.existsSync(path.join(SHARED, 'v91root')));
  n93 = calls.webviewPosts.length; e93 = errPosts().length;
  await fldSend({ type: 'setRoot', value: '   ' });
  ok('S93 修改工作区目录为空被拒且不关弹层', errPosts().length === e93 + 1 && String(lastPost('error').msg).includes('路径不能为空') && configStore['workspaceRoot'] === '~/projects' && !calls.webviewPosts.slice(n93).some(p => p.type === 'ovClose'));
  n93 = calls.webviewPosts.length; e93 = errPosts().length;
  await fldSend({ type: 'setRoot', value: '~' });
  ok('S93 修改工作区目录为家目录被拒且不关弹层', errPosts().length === e93 + 1 && String(lastPost('error').msg).includes('家目录本身') && configStore['workspaceRoot'] === '~/projects' && !calls.webviewPosts.slice(n93).some(p => p.type === 'ovClose'));
  n93 = calls.webviewPosts.length;
  await fldSend({ type: 'setRoot', value: '~/v91work' });
  ok('S93 修改工作区目录（带 value）生效并回 ovClose', configStore['workspaceRoot'] === '~/v91work' && lastPick().cwd === path.join(HOMER, 'v91work') && lastPick().rootRaw === '~/v91work' && lastPick().view === 'workspace' && calls.webviewPosts.slice(n93).some(p => p.type === 'ovClose') && fs.existsSync(path.join(HOME, 'v91work', 'README.md')));
  n93 = calls.webviewPosts.length;
  await fldSend({ type: 'setRoot', value: '~/projects' });
  ok('S93 工作区目录恢复 ~/projects', configStore['workspaceRoot'] === '~/projects' && lastPick().cwd === PR && calls.webviewPosts.slice(n93).some(p => p.type === 'ovClose'));
  await fldSend({ type: 'del', path: path.join(PR, 'v91proj') });
  await fldSend({ type: 'del', path: path.join(PR, 'v91b') });
  ok('S93 删除需 confirmed:true 才执行', fs.existsSync(path.join(P, 'v91b')) && lastPost('confirm').confirmType === 'del');
  await fldSend({ type: 'del', path: path.join(PR, 'v91b'), confirmed: true });
  ok('S93 清理测试目录', !fs.existsSync(path.join(P, 'v91b')) && fs.existsSync(path.join(P, 'demo')));

  // S94 AI 面板：设密钥 / 编辑 / 添加自定义 走弹层，消息带 key / fields
  ok('S94 AI 面板 HTML 含多字段弹层与密钥 password 输入', htmlAi91.includes('function aiFields(') && htmlAi91.includes('function ovOpen(') && htmlAi91.includes("ctl.type = f.type === 'password' ? 'password' : 'text'") && htmlAi91.includes('key: vals.key') && htmlAi91.includes('fields: vals') && htmlAi91.includes('ovClose') && htmlAi91.includes('ovErr'));
  let n94 = calls.webviewPosts.length; let e94 = errPosts().length;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'setKey', app: 'claude', id: 'deepseek', key: '   ' });
  ok('S94 设密钥为空被拒且不关弹层', errPosts().length === e94 + 1 && String(lastPost('error').msg).includes('API 密钥不能为空') && !calls.webviewPosts.slice(n94).some(p => p.type === 'ovClose'));
  n94 = calls.webviewPosts.length;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'setKey', app: 'claude', id: 'deepseek', key: 'sk-v091-deepseek-key' });
  ok('S94 设密钥（带 key）成功回 ovClose+toast', calls.webviewPosts.slice(n94).some(p => p.type === 'ovClose') && calls.webviewPosts.slice(n94).some(p => p.type === 'toast' && String(p.msg).includes('密钥已保存')));
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'apply', app: 'claude', id: 'deepseek', model: 'deepseek-v4-pro' });
  ok('S94 弹层提交的密钥被 apply 写入配置', JSON.parse(read(path.join(HOME, '.claude', 'settings.json'))).env.ANTHROPIC_AUTH_TOKEN === 'sk-v091-deepseek-key');
  e94 = errPosts().length; n94 = calls.webviewPosts.length;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'addCustom', app: 'claude', fields: { name: 'BadCo', base: 'https://bad.example.com/anthropic', models: 'm1:abc:low' } });
  ok('S94 自定义供应商坏模型列表：报错且不关弹层、不新增', errPosts().length === e94 + 1 && String(lastPost('error').msg).includes('模型列表') && !calls.webviewPosts.slice(n94).some(p => p.type === 'ovClose') && !lastPost('aiState').providers.some(p => p.name === 'BadCo'));
  e94 = errPosts().length;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'addCustom', app: 'claude', fields: { name: '', base: 'https://bad.example.com/anthropic', models: 'm1:64:low:8000' } });
  ok('S94 自定义供应商空名被拒', errPosts().length === e94 + 1 && String(lastPost('error').msg).includes('名称不能为空'));
  e94 = errPosts().length;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'addCustom', app: 'claude', fields: { name: 'NoBase', base: '', models: 'm1:64:low:8000' } });
  ok('S94 Claude 自定义供应商 base 必填', errPosts().length === e94 + 1 && String(lastPost('error').msg).includes('base URL 不能为空'));
  e94 = errPosts().length;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'addCustom', app: 'claude', fields: { name: 'FtpCo', base: 'ftp://x.example.com', models: 'm1:64:low:8000' } });
  ok('S94 自定义供应商 base 协议校验', errPosts().length === e94 + 1 && String(lastPost('error').msg).includes('http:// 或 https://'));
  e94 = errPosts().length;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'addCustom', app: 'codex', fields: { name: 'WCo', base: 'https://w.example.com/v1', wireApi: 'websocket', models: 'm1:64:low:8000' } });
  ok('S94 Codex wire_api 非法值被拒', errPosts().length === e94 + 1 && String(lastPost('error').msg).includes('wire_api'));
  n94 = calls.webviewPosts.length;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'addCustom', app: 'claude', fields: { name: 'GoodCo', base: 'https://good.example.com/anthropic/', models: [{ name: 'g1', contextK: 128, thinking: 'high', maxOutput: 16000 }, { name: 'g2', contextK: 64, thinking: 'off', maxOutput: 8000 }], timeoutMs: '120000' } });
  const gc94 = lastPost('aiState').providers.find(p => p.name === 'GoodCo');
  ok('S94 添加自定义供应商（fields 提交）成功：ovClose+落库+去尾斜杠', calls.webviewPosts.slice(n94).some(p => p.type === 'ovClose') && !!gc94 && gc94.base === 'https://good.example.com/anthropic' && gc94.models.length === 2 && gc94.timeoutMs === 120000);
  e94 = errPosts().length; n94 = calls.webviewPosts.length;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'edit', app: 'claude', id: gc94.id, fields: { name: 'GoodCo', base: 'https://good.example.com/anthropic', models: 'g1:128:high:16000', timeoutMs: 'abc' } });
  ok('S94 编辑供应商超时非数字被拒且不关弹层', errPosts().length === e94 + 1 && String(lastPost('error').msg).includes('超时') && !calls.webviewPosts.slice(n94).some(p => p.type === 'ovClose'));
  e94 = errPosts().length;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'edit', app: 'claude', id: gc94.id, fields: { name: 'GoodCo', base: 'https://good.example.com/anthropic', models: '', timeoutMs: '180000' } });
  ok('S94 编辑供应商空模型列表被拒', errPosts().length === e94 + 1 && String(lastPost('error').msg).includes('模型列表'));
  n94 = calls.webviewPosts.length;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'edit', app: 'claude', id: gc94.id, fields: { name: 'GoodCo2', base: 'https://good.example.com/anthropic', models: 'g1:256:high:32000', timeoutMs: '180000' } });
  const ed94 = lastPost('aiState').providers.find(p => p.id === gc94.id);
  ok('S94 编辑供应商（fields 提交）成功回 ovClose 并更新', calls.webviewPosts.slice(n94).some(p => p.type === 'ovClose') && !!ed94 && ed94.name === 'GoodCo2' && ed94.models[0].contextK === 256 && ed94.timeoutMs === 180000);

  // S95 版本 / 文档 / 打包脚本同步
  const pkg95 = JSON.parse(read(path.join(__dirname, 'package.json')));
  const rd95 = read(path.join(__dirname, 'README.md'));
  const bv95 = read(path.join(__dirname, 'build_vsix.py'));
  ok('S95 版本 0.12.3 与 README/build_vsix.py 同步', pkg95.version === '0.12.3' && rd95.includes('v0.12.3') && rd95.includes('termux-file-bridge-0.12.3.vsix') && bv95.includes('termux-file-bridge-0.12.3.vsix') && bv95.includes('Version="0.12.3"') && pkg95.description.includes('v0.12.3') && rd95.includes('Git 面板') && rd95.includes('镜像目录'));
  ok('S95 README 写明面板不再用原生框、键盘确定可提交', rd95.includes('enterkeyhint="done"') && rd95.includes('手机软键盘「确定」') && rd95.includes('弹层不关、已输入内容保留'));

  // ================================================================
  // v0.9.2：Git 面板自绘弹层 + 连通测试健壮化 + 镜像目录可在工作区管理面板修改
  // ================================================================
  const extSrc92 = read(path.join(__dirname, 'extension.js'));
  const gitHtml92 = panelOf('termuxFileBridgeGit').webview.html;
  const T92 = ext._test || {};

  // S96 Git 面板 HTML / 静态
  ok('S96 Git 面板 HTML 含自绘弹层（form/enterkeyhint/确定/取消/IME229）', ovMarks(gitHtml92) && gitHtml92.includes('#ov.show{display:flex}') && gitHtml92.includes('font-size:16px'));
  ok('S96 Git 面板弹层绑定 submit+组合态+ovErr+多字段 ovOpenF', ["$('ovForm').addEventListener('submit'", "compositionend", "ovPendingEnter", "ovErr(", 'function ovOpenF(', 'function ovOpen('].every(x => gitHtml92.includes(x)));
  ok('S96 Git 原 6 个原生输入入口全改弹层消息带参', ["op:'commit',message:v", "op:'commitPush',message:v", "op:'branchNew',name:v", "op: 'remoteSet', url: vals.url, proto: vals.proto", "op: 'clone', url: vals.url, dest: vals.dest, proto: vals.proto"].every(x => gitHtml92.includes(x)) && gitHtml92.includes("ovOpen('提交'") && gitHtml92.includes("ovOpen('提交并 push'") && gitHtml92.includes("ovOpen('新建分支'") && gitHtml92.includes("ovOpenF('改远程（origin）'") && gitHtml92.includes("ovOpenF('克隆仓库'"));
  ok('S96 Git 改远程预填当前 URL、克隆多字段且默认落点说明 ~/projects/<仓库名>', gitHtml92.includes("(gsCur && gsCur.remote) ? gsCur.remote.url : ''") && gitHtml92.includes("key: 'url'") && gitHtml92.includes("key: 'dest'") && gitHtml92.includes("key: 'proto'") && gitHtml92.includes('~/projects/<仓库名>'));
  ok('S96 Git 测连通按钮：点击置灰并显示「测试中…」、回包恢复、成功显示耗时', gitHtml92.includes("tb.disabled = true; tb.textContent = '测试中…'") && gitHtml92.includes("tb.disabled = false; tb.textContent = '测连通'") && gitHtml92.includes("m.ok ? ('✔ 连通正常 ' + m.ms + 'ms')") && gitHtml92.includes("if (tb.disabled) return;"));
  const gitOpBody92 = extSrc92.slice(extSrc92.indexOf('async function gitOp('), extSrc92.indexOf('function gitHtml('));
  const gitTestBody92 = extSrc92.slice(extSrc92.indexOf('async function gitTest('), extSrc92.indexOf('async function gitOp('));
  ok('S96 gitOp/gitTest 不再调用 showInputBox；全文件 0 处', !codeOnly91(gitOpBody92).includes('showInputBox') && !codeOnly91(gitTestBody92).includes('showInputBox') && (extSrc92.match(/showInputBox/g) || []).length === 0);
  ok('S96 gitTest 超时 28s、忙锁防重入、ssh 非交互 env', gitTestBody92.includes('28000') && gitTestBody92.includes('gitTesting') && extSrc92.includes("ssh -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new") && extSrc92.includes("GIT_TERMINAL_PROMPT: '0'") && extSrc92.includes('if (!env.HOME) env.HOME = os.homedir()'));

  // S97 git 纯函数：env / 参数校验 / 失败提示映射
  ok('S97 gitEnv 注入 GIT_SSH_COMMAND 非交互三参数并保证 HOME', /BatchMode=yes/.test(T92.gitEnv().GIT_SSH_COMMAND) && /ConnectTimeout=10/.test(T92.gitEnv().GIT_SSH_COMMAND) && /StrictHostKeyChecking=accept-new/.test(T92.gitEnv().GIT_SSH_COMMAND) && !!T92.gitEnv().HOME && T92.gitEnv().GIT_TERMINAL_PROMPT === '0');
  ok('S97 分支名校验', T92.gitValidBranchName('dev') && T92.gitValidBranchName('feature/x-1') && !T92.gitValidBranchName('') && !T92.gitValidBranchName('-x') && !T92.gitValidBranchName('a b') && !T92.gitValidBranchName('a..b') && !T92.gitValidBranchName('x~y') && !T92.gitValidBranchName('/lead'));
  ok('S97 远程 URL 校验', T92.gitValidRemoteUrl('git@github.com:u/r.git') && T92.gitValidRemoteUrl('https://github.com/u/r.git') && T92.gitValidRemoteUrl('ssh://git@host/u/r.git') && T92.gitValidRemoteUrl('/tmp/remote.git') && !T92.gitValidRemoteUrl('not a url') && !T92.gitValidRemoteUrl('ftp://x'));
  ok('S97 提示映射：HTTPS → 换 SSH 地址', T92.gitTestHint('https://github.com/u/r.git', { err: { message: 'Command failed' }, errText: 'fatal: Authentication failed for https://github.com/u/r.git' }).includes('HTTPS 需要账号令牌，建议点「改远程」换成 SSH 地址 git@github.com:用户名/仓库.git'));
  ok('S97 提示映射：timeout → 校园 Wi-Fi 可能拦 22 / 切 5G', T92.gitTestHint('git@github.com:u/r.git', { err: { killed: true, message: 'Command failed' }, errText: '' }).includes('连接超时：检查网络，校园 Wi-Fi 可能拦截 22 端口，可切 5G 再试'));
  ok('S97 提示映射：SSH key / host key / DNS / 仓库不存在', T92.gitTestHint('git@github.com:u/r.git', { err: { message: 'x' }, errText: 'git@github.com: Permission denied (publickey).' }).includes('ssh-keygen -t ed25519') && T92.gitTestHint('git@github.com:u/r.git', { err: { message: 'x' }, errText: 'Host key verification failed.' }).includes('ssh-keygen -R') && T92.gitTestHint('git@github.com:u/r.git', { err: { message: 'x' }, errText: 'ssh: Could not resolve hostname github.com' }).includes('网络/DNS 解析失败') && T92.gitTestHint('git@github.com:u/r.git', { err: { message: 'x' }, errText: 'ERROR: Repository not found.' }).includes('仓库不存在或无权限'));
  ok('S97 stderr 关键行提取（最多 2 行、240 字）', T92.gitStderrKeyLine('warning: x\nfatal: Could not read from remote repository.\nmore').includes('fatal:') && T92.gitStderrKeyLine('fatal: a\nfatal: b\nfatal: c').split(' / ').length === 2 && T92.gitStderrKeyLine('x'.repeat(500)).length <= 240);

  // S98 Git 行为：带参 op、错误不关弹层、失败提示、默认落点克隆
  setWs(proj);
  let n98 = calls.webviewPosts.length; let e98 = errPosts().length;
  await sendTo('termuxFileBridgeGit', { type: 'op', op: 'commit', message: '   ' });
  ok('S98 空提交信息被拒且不关弹层', errPosts().length === e98 + 1 && String(lastPost('error').msg).includes('提交信息不能为空') && !calls.webviewPosts.slice(n98).some(p => p.type === 'ovClose'));
  e98 = errPosts().length; n98 = calls.webviewPosts.length;
  await sendTo('termuxFileBridgeGit', { type: 'op', op: 'commitPush', message: '' });
  ok('S98 提交并 push 空信息被拒且不关弹层', errPosts().length === e98 + 1 && String(lastPost('error').msg).includes('提交信息不能为空') && !calls.webviewPosts.slice(n98).some(p => p.type === 'ovClose'));
  e98 = errPosts().length;
  await sendTo('termuxFileBridgeGit', { type: 'op', op: 'branchNew', name: 'bad name' });
  ok('S98 非法分支名被拒', errPosts().length === e98 + 1 && String(lastPost('error').msg).includes('分支名不合法'));
  e98 = errPosts().length;
  await sendTo('termuxFileBridgeGit', { type: 'op', op: 'remoteSet', url: 'ftp://x' });
  ok('S98 非法远程 URL 被拒', errPosts().length === e98 + 1 && String(lastPost('error').msg).includes('URL 格式不对'));
  e98 = errPosts().length; n98 = calls.webviewPosts.length;
  await sendTo('termuxFileBridgeGit', { type: 'op', op: 'clone', url: '', dest: '' });
  ok('S98 克隆缺 URL 被拒且不关弹层', errPosts().length === e98 + 1 && String(lastPost('error').msg).includes('仓库 URL 不能为空') && !calls.webviewPosts.slice(n98).some(p => p.type === 'ovClose'));
  write(path.join(proj, 'v092.txt'), 'v92');
  await sendTo('termuxFileBridgeGit', { type: 'op', op: 'add' });
  n98 = calls.webviewPosts.length;
  await sendTo('termuxFileBridgeGit', { type: 'op', op: 'commit', message: 'v092 commit' });
  await sendTo('termuxFileBridgeGit', { type: 'refresh' });
  let gs98 = lastPost('gitState');
  ok('S98 提交（带 message）成功并回 ovClose', gs98.head && gs98.head.subject === 'v092 commit' && calls.webviewPosts.slice(n98).some(p => p.type === 'ovClose'));
  n98 = calls.webviewPosts.length;
  await sendTo('termuxFileBridgeGit', { type: 'op', op: 'branchNew', name: 'v092branch' });
  await sendTo('termuxFileBridgeGit', { type: 'refresh' });
  gs98 = lastPost('gitState');
  ok('S98 新分支（带 name）成功并回 ovClose', gs98.branch === 'v092branch' && calls.webviewPosts.slice(n98).some(p => p.type === 'ovClose'));
  e98 = errPosts().length; n98 = calls.webviewPosts.length;
  await sendTo('termuxFileBridgeGit', { type: 'op', op: 'remoteSet', url: '/nonexistent-v092/repo.git' });
  gs98 = lastPost('gitState');
  ok('S98 改远程（带 url）成功并回 ovClose', gs98.remote && gs98.remote.url === '/nonexistent-v092/repo.git' && calls.webviewPosts.slice(n98).some(p => p.type === 'ovClose') && errPosts().length === e98);
  n98 = calls.webviewPosts.length;
  await sendTo('termuxFileBridgeGit', { type: 'test' });
  await sleep(400);
  const conn98 = lastPost('conn');
  ok('S98 连通失败：中文可操作提示 + stderr 关键行', !!conn98 && conn98.ok === false && String(conn98.msg).includes('仓库不存在或无权限') && /fatal:|does not appear|Could not read from remote repository/i.test(String(conn98.msg)) && calls.webviewPosts.slice(n98).some(p => p.type === 'conn'));
  if (hasGit34) {
    const bare92 = path.join(HOME, 'v092-bare.git');
    execSync(`git init --bare -q "${bare92}"`);
    const defTarget = path.join(HOME, 'projects', 'v092-bare');
    n98 = calls.webviewPosts.length; responses.info = undefined;
    await sendTo('termuxFileBridgeGit', { type: 'op', op: 'clone', url: bare92, dest: '' });
    ok('S98 克隆（dest 留空）落默认工作区目录/<仓库名> 并回 ovClose', fs.existsSync(path.join(defTarget, '.git')) && calls.webviewPosts.slice(n98).some(p => p.type === 'ovClose'));
    // 恢复远程为存在的本地 bare，避免影响后续
    await sendTo('termuxFileBridgeGit', { type: 'op', op: 'remoteSet', url: path.join(HOME, 'remote2.git') });
  }

  // S99 镜像目录：mirrorDir 健壮化 + 校验 + 面板弹层保存生效 + 显示当前镜像路径 + 菜单/命令文案
  delete configStore['mirrorRoot']; setWs(null);
  ok('S99 mirrorRoot 缺失/空/空白回退默认 ~/storage/shared/CodeMirror', path.resolve(T92.mirrorRootAbs()) === path.join(HOME, 'storage', 'shared', 'CodeMirror') && path.resolve(T92.mirrorDir()) === path.join(HOME, 'storage', 'shared', 'CodeMirror') && (() => { configStore['mirrorRoot'] = ''; return path.resolve(T92.mirrorRootAbs()) === path.join(HOME, 'storage', 'shared', 'CodeMirror'); })() && (() => { configStore['mirrorRoot'] = '   '; return path.resolve(T92.mirrorRootAbs()) === path.join(HOME, 'storage', 'shared', 'CodeMirror'); })());
  configStore['mirrorRoot'] = 'relative-mirror';
  ok('S99 mirrorRoot 相对路径按家目录展开（不落到进程 cwd）', path.resolve(T92.mirrorRootAbs()) === path.join(HOME, 'relative-mirror'));
  configStore['mirrorRoot'] = '~/storage/shared/CodeMirror'; setWs(proj);
  ok('S99 默认镜像实际路径带项目名子目录', path.resolve(T92.mirrorDir()) === path.join(HOME, 'storage', 'shared', 'CodeMirror', 'demo'));
  ok('S99 校验：空 → 恢复默认', (() => { const v = T92.validateMirrorRoot('   '); return v.ok && v.txt === '~/storage/shared/CodeMirror' && path.resolve(v.abs) === path.join(HOME, 'storage', 'shared', 'CodeMirror'); })());
  ok('S99 校验：非共享存储被拒', (() => { const v = T92.validateMirrorRoot('~/outside-mirror'); return !v.ok && v.msg.includes('必须位于手机共享存储下'); })());
  ok('S99 校验：相对路径被拒并提示按家目录展开', (() => { const v = T92.validateMirrorRoot('MyMirror'); return !v.ok && v.msg.includes('相对路径') && v.msg.includes('手机共享存储'); })());
  ok('S99 校验：工作区内部 / 相同 / 上级均被拒', T92.validateMirrorRoot('~/projects/demo/Inside').msg.includes('工作区内部') && T92.validateMirrorRoot('~/projects/demo').msg.includes('不能与工作区相同') && T92.validateMirrorRoot('~/projects').msg.includes('工作区的上级'));
  const htmlFld92 = panelOf('termuxFileBridgeFolder').webview.html;
  ok('S99 工作区管理面板顶部有「镜像目录」按钮并显示当前镜像目录', htmlFld92.includes('id="bMirror"') && htmlFld92.includes('>镜像目录</button>') && htmlFld92.includes("$('bMirror').onclick = openMirrorModal") && htmlFld92.includes('当前镜像目录：') && htmlFld92.includes('手机文件管理器') && htmlFld92.includes('openMirror') && htmlFld92.includes('openDirect') && htmlFld92.includes('shortMirrorInput') && htmlFld92.includes('inp.oninput'));
  await fldSend({ type: 'ready' });
  let ps99 = lastPick();
  ok('S99 面板状态带 mirrorRaw / mirrorNow 短路径', ps99.mirrorRaw === '~/storage/shared/CodeMirror' && ps99.mirrorNow === '内部存储/CodeMirror/demo' && ps99.appendProjectName === true && ps99.projName === 'demo' && ps99.directRaw === '~/storage/shared/Code');
  let n99 = calls.webviewPosts.length; let e99 = errPosts().length;
  await fldSend({ type: 'setMirror', value: '~/outside-mirror', path: PR });
  ok('S99 面板保存：非共享存储被拒且不关弹层、设置不变', errPosts().length === e99 + 1 && String(lastPost('error').msg).includes('必须位于手机共享存储下') && !calls.webviewPosts.slice(n99).some(p => p.type === 'ovClose') && configStore['mirrorRoot'] === '~/storage/shared/CodeMirror');
  e99 = errPosts().length; n99 = calls.webviewPosts.length;
  await fldSend({ type: 'setMirror', value: 'MyMirror', path: PR });
  ok('S99 面板保存：相对路径被拒且不关弹层', errPosts().length === e99 + 1 && String(lastPost('error').msg).includes('相对路径') && !calls.webviewPosts.slice(n99).some(p => p.type === 'ovClose'));
  e99 = errPosts().length;
  await fldSend({ type: 'setMirror', value: '~/projects/demo/MirrorIn', path: PR });
  ok('S99 面板保存：工作区内部被拒', errPosts().length === e99 + 1 && String(lastPost('error').msg).includes('工作区内部') && configStore['mirrorRoot'] === '~/storage/shared/CodeMirror');
  n99 = calls.webviewPosts.length;
  await fldSend({ type: 'setMirror', value: '~/storage/shared/MyMirror', path: PR });
  ok('S99 面板保存：改到 ~/storage/shared/MyMirror 生效 + ovClose + toast + 新状态', configStore['mirrorRoot'] === '~/storage/shared/MyMirror' && calls.webviewPosts.slice(n99).some(p => p.type === 'ovClose') && calls.webviewPosts.slice(n99).some(p => p.type === 'toast' && String(p.msg).includes('内部存储/MyMirror')) && lastPick().mirrorRaw === '~/storage/shared/MyMirror' && lastPick().mirrorNow === '内部存储/MyMirror/demo');
  write(path.join(proj, 'mirror-v92.txt'), 'm92');
  await cmd('termuxFileBridge.syncNow');
  ok('S99 改镜像目录后实际 push 落到新位置', read(path.join(SHARED, 'MyMirror', 'demo', 'mirror-v92.txt')) === 'm92' && !fs.existsSync(path.join(SHARED, 'CodeMirror', 'demo', 'mirror-v92.txt')));
  n99 = calls.webviewPosts.length;
  await fldSend({ type: 'setMirror', value: '   ', path: PR });
  ok('S99 面板保存：清空输入 → 恢复默认 ~/storage/shared/CodeMirror', configStore['mirrorRoot'] === '~/storage/shared/CodeMirror' && calls.webviewPosts.slice(n99).some(p => p.type === 'ovClose') && lastPick().mirrorNow === '内部存储/CodeMirror/demo');
  await cmd('termuxFileBridge.syncNow');
  ok('S99 恢复默认后 push 回默认位置', read(path.join(SHARED, 'CodeMirror', 'demo', 'mirror-v92.txt')) === 'm92');
  n99 = calls.webviewPosts.length; e99 = errPosts().length;
  await fldSend({ type: 'setDirect', value: '~/outside-direct', path: PR });
  ok('S99 面板直连落点非共享存储被拒且不关弹层', errPosts().length === e99 + 1 && String(lastPost('error').msg).includes('必须位于手机共享存储') && !calls.webviewPosts.slice(n99).some(p => p.type === 'ovClose'));
  n99 = calls.webviewPosts.length;
  await fldSend({ type: 'setDirect', value: '~/storage/shared/Code9', path: PR });
  ok('S99 面板直连落点可改并回 ovClose', configStore['directRoot'] === '~/storage/shared/Code9' && calls.webviewPosts.slice(n99).some(p => p.type === 'ovClose'));
  configStore['directRoot'] = '~/storage/shared/Code';
  let nCmd99 = calls.webviewPosts.length;
  await cmd('termuxFileBridge.setMirrorRoot');
  ok('S99 setMirrorRoot 命令 → 打开/复用工作区管理面板并弹镜像目录弹层', calls.webviewPosts.slice(nCmd99).some(p => p.type === 'openMirror'));
  await cmd('termuxFileBridge.openSettings');
  const sp99 = calls.panels.filter(p => p.id === 'termuxFileBridgeSettings').pop();
  ok('S99 设置页面提供镜像目录/直连落点修改按钮与说明（不再是设置菜单）', !!sp99 && ['bModMirror','bModDirect','镜像目录','直连目录','修改'].every(x => sp99.webview.html.includes(x)));
  const rev99 = calls.reveals;
  await cmd('termuxFileBridge.menu');
  ok('S99 快捷菜单改为打开设置页面（无 QuickPick 镜像目录入口）', calls.reveals > rev99 && sp99.webview.html.includes('文件桥·设置') && sp99.webview.html.includes('bAiQuick'));
  const pkg99 = JSON.parse(read(path.join(__dirname, 'package.json')));
  ok('S99 package.json 声明 setMirrorRoot 命令（19 条）', pkg99.contributes.commands.some(c => c.command === 'termuxFileBridge.setMirrorRoot' && c.title.includes('镜像目录')) && pkg99.contributes.commands.length === 19);


  // ================================================================
  // v0.10.1：全图形化（0 处原生输入框）+ 版本可见 + 远程 / SSH / GitHub 图形化管理
  // ================================================================
  const extSrc03 = read(path.join(__dirname, 'extension.js'));
  const T03 = ext._test || {};
  const pkg03 = JSON.parse(read(path.join(__dirname, 'package.json')));
  const rd03 = read(path.join(__dirname, 'README.md'));
  const bv03 = read(path.join(__dirname, 'build_vsix.py'));

  // S100 原生输入框清零 + 版本号可见
  ok('S100 extension.js 全文 showInputBox 0 处（注释也清零）', (extSrc03.match(/showInputBox/g) || []).length === 0 && !extSrc03.includes('askWorkspaceRoot'));
  ok('S100 修改工作区目录命令走 openFolderModalInPanel(root) 面板弹层', extSrc03.includes("async function setWorkspaceRootCommand() {\n  return openFolderModalInPanel('root');") && extSrc03.includes("msgType = kind === 'root' ? 'openRoot'"));
  ok('S100 EXT_VERSION / package.json 版本 0.12.3', T03.EXT_VERSION === '0.12.3' && pkg03.version === '0.12.3');
  const lastPanel03 = id => calls.panels.filter(p => p.id === id).pop();
  const htmlMgr03 = lastPanel03('termuxFileBridgeManager').webview.html;
  const htmlFld03 = lastPanel03('termuxFileBridgeFolder').webview.html;
  const htmlGit03 = lastPanel03('termuxFileBridgeGit').webview.html;
  const htmlAi03 = lastPanel03('termuxFileBridgeAi').webview.html;
  ok('S100 四个面板页头均显示当前版本 v0.12.3', htmlMgr03.includes('📱 手机文件管理 · v0.12.3') && htmlFld03.includes('📂 工作区管理 · v0.12.3') && htmlGit03.includes('🌿 Git 仓库 · v0.12.3') && htmlAi03.includes('⚡ AI 模型切换 · v0.12.3'));
  ok('S100 四个面板标签标题含 v0.12.3', ['termuxFileBridgeManager','termuxFileBridgeFolder','termuxFileBridgeGit','termuxFileBridgeAi'].every(id => lastPanel03(id).title.includes('v0.12.3')) && extSrc03.includes("文件桥·Git 仓库可视化 · v' + EXT_VERSION") && extSrc03.includes("文件桥·手机文件管理 · v' + EXT_VERSION") && extSrc03.includes("文件桥·工作区管理 · v' + EXT_VERSION") && extSrc03.includes("文件桥·AI 模型切换 · v' + EXT_VERSION"));
  ok('S100 Git 面板 render 保留版本号（EXT_VER 追加）', htmlGit03.includes("const EXT_VER = '0.12.3'") && htmlGit03.includes("' · v' + EXT_VER") && htmlGit03.includes("'🌿 ' + (s.repoName || '（未打开工作区）') + ' · v' + EXT_VER"));

  // S101 统一弹层交互：Esc 取消 + 确认弹层（删除/覆盖/删除远程/克隆完成）
  ok('S101 四个面板自绘弹层均支持 Esc 取消', [htmlMgr03, htmlFld03, htmlGit03, htmlAi03].every(h => h.includes("e.key === 'Escape'") && h.includes("$('ov').classList.contains('show')") && h.includes('ovClose()')));
  ok('S101 管理/工作区/Git 面板含自绘确认弹层函数与确定/取消按钮', htmlMgr03.includes('function ovConfirm(') && htmlFld03.includes('function ovConfirm(') && htmlGit03.includes('function ovConfirm(') && htmlGit03.includes('function ovOpenF(') && htmlGit03.includes("$('ovOk')") === false && htmlGit03.includes('ovOk') === false ? false : true);
  ok('S101 原 OV_HTML 确定/取消按钮贯穿所有面板', [htmlMgr03, htmlFld03, htmlGit03, htmlAi03].every(h => h.includes('id="ovOk">确定</button>') && h.includes('id="ovCancel">取消</button>') && h.includes('type="submit"')));
  ok('S101 手机文件面板删除/覆盖确认走 confirm 消息（扩展不再弹原生模态框）', htmlMgr03.includes("m.type === 'confirm'") && htmlMgr03.includes("confirmType === 'copyIn' ? 'copyIn' : 'del'") && htmlMgr03.includes('confirmed: true') && extSrc03.includes("post({ type: 'confirm', confirmType: 'copyIn'") && extSrc03.includes("post({ type: 'confirm', confirmType: 'del'") && !extSrc03.includes("showWarningMessage(`删除 "));
  ok('S101 工作区管理删除确认走面板 confirm 弹层', htmlFld03.includes("m.type === 'confirm'") && htmlFld03.includes("confirmed: true") && extSrc03.includes("postFolder({ type: 'confirm', confirmType: 'del'"));
  ok('S101 Git 删除远程/克隆完成走面板确认弹层', htmlGit03.includes("ovConfirm('删除远程'") && htmlGit03.includes("op: 'remoteRemove'") && htmlGit03.includes("ovConfirm('克隆完成'") && htmlGit03.includes("type: 'openFolder'") && extSrc03.includes("postGit({ type: 'cloneDone'") && !extSrc03.includes("showInformationMessage('文件桥：克隆完成，打开新仓库？'"));
  // 无 folderPanel 时命令会新开面板并在 ready 后补发 openRoot
  if (lastPanel03('termuxFileBridgeFolder')) lastPanel03('termuxFileBridgeFolder').dispose();
  const n101p = calls.panels.length;
  await cmd('termuxFileBridge.setWorkspaceRoot');
  const nf101 = lastPanel03('termuxFileBridgeFolder');
  ok('S101 folderPanel 不存在时 setWorkspaceRoot 命令新建面板', calls.panels.length === n101p + 1 && !!nf101);
  const n101post = calls.webviewPosts.length;
  await fldSend({ type: 'ready' });
  ok('S101 新面板 ready 后补发 openRoot（pending=root）', calls.webviewPosts.slice(n101post).some(p => p.type === 'openRoot') && extSrc03.includes("folderPendingModal = kind === 'root' ? 'root'"));
  ok('S101 工作区管理面板含 openRoot 弹层与按钮绑定', nf101.webview.html.includes('function openRootModal(') && nf101.webview.html.includes("m.type === 'openRoot'") && nf101.webview.html.includes("$('bSetRoot').onclick = openRootModal"));

  // S102 纯函数：协议判定 / GitHub 地址互转 / 归一化
  ok('S102 remoteProtocol / label 判定', T03.remoteProtocol('git@github.com:u/r.git') === 'ssh' && T03.remoteProtocol('ssh://git@host/u/r.git') === 'ssh' && T03.remoteProtocol('https://github.com/u/r.git') === 'https' && T03.remoteProtocol('http://x/y.git') === 'https' && T03.remoteProtocol('/tmp/remote.git') === 'local' && T03.remoteProtocol('file:///tmp/x.git') === 'local' && T03.remoteProtocol('') === '' && T03.remoteProtocol('ftp://x') === 'other' && T03.remoteProtocolLabel('ssh') === 'SSH' && T03.remoteProtocolLabel('https') === 'HTTPS' && T03.remoteProtocolLabel('local') === '本地路径' && T03.remoteProtocolLabel('other') === '其他');
  ok('S102 githubHttpsToSsh 识别 GitHub HTTPS 并转 SSH', T03.githubHttpsToSsh('https://github.com/Guzifeng0613/EditHere.git') === 'git@github.com:Guzifeng0613/EditHere.git' && T03.githubHttpsToSsh('https://github.com/Guzifeng0613/EditHere') === 'git@github.com:Guzifeng0613/EditHere.git' && T03.githubHttpsToSsh('http://www.github.com/a/b.git/') === 'git@github.com:a/b.git' && T03.githubHttpsToSsh('https://gitlab.com/a/b.git') === '' && T03.githubHttpsToSsh('git@github.com:a/b.git') === '' && T03.githubHttpsToSsh('') === '');
  ok('S102 GitHub 地址识别 / SSH→HTTPS', T03.isGithubHttpsUrl('https://github.com/a/b.git') && !T03.isGithubHttpsUrl('git@github.com:a/b.git') && T03.isGithubSshUrl('git@github.com:a/b.git') && T03.isGithubSshUrl('ssh://git@github.com/a/b.git') && !T03.isGithubSshUrl('https://github.com/a/b.git') && T03.githubSshToHttps('git@github.com:Guzifeng0613/EditHere.git') === 'https://github.com/Guzifeng0613/EditHere.git' && T03.githubSshToHttps('https://github.com/a/b.git') === '');
  ok('S102 extractGithubRepo 支持简写/HTTPS/SSH/ssh://，拒绝普通路径', JSON.stringify(T03.extractGithubRepo('Guzifeng0613/EditHere')) === JSON.stringify({owner:'Guzifeng0613',repo:'EditHere'}) && T03.extractGithubRepo('Guzifeng0613/EditHere.git').repo === 'EditHere' && T03.extractGithubRepo('https://github.com/a/b.git').owner === 'a' && T03.extractGithubRepo('git@github.com:a/b.git').repo === 'b' && T03.extractGithubRepo('ssh://git@github.com/a/b.git').repo === 'b' && T03.extractGithubRepo('/tmp/x.git') === null && T03.extractGithubRepo('https://gitlab.com/a/b.git') === null);
  ok('S102 normalizeGitUrl：简写按协议拼地址、HTTPS↔SSH 互转、本地/非 GitHub 原样', T03.normalizeGitUrl('Guzifeng0613/EditHere', 'ssh') === 'git@github.com:Guzifeng0613/EditHere.git' && T03.normalizeGitUrl('Guzifeng0613/EditHere', 'https') === 'https://github.com/Guzifeng0613/EditHere.git' && T03.normalizeGitUrl('https://github.com/a/b.git', 'ssh') === 'git@github.com:a/b.git' && T03.normalizeGitUrl('git@github.com:a/b.git', 'https') === 'https://github.com/a/b.git' && T03.normalizeGitUrl('/tmp/remote.git', 'ssh') === '/tmp/remote.git' && T03.normalizeGitUrl('https://gitlab.com/a/b.git', 'ssh') === 'https://gitlab.com/a/b.git' && T03.normalizeGitUrl('Guzifeng0613/EditHere', '') === 'Guzifeng0613/EditHere');

  // S104 SSH 输出解析 / 密钥检测（只 existsSync，不读私钥）/ 公钥摘要 / 443 配置 / 身份配置
  ok('S104 parseSshAuth / sshAuthUser / sshTestText', JSON.stringify(T03.parseSshAuth("Hi Guzifeng0613! You've successfully authenticated, but GitHub does not provide shell access.\n")) === JSON.stringify({ok:true,greeting:'Hi Guzifeng0613!'}) && T03.parseSshAuth('successfully authenticated').ok === true && T03.parseSshAuth('git@github.com: Permission denied (publickey).').ok === false && T03.sshAuthUser('Hi Guzifeng0613!') === 'Guzifeng0613' && T03.sshTestText({ok:true,greeting:'Hi Guzifeng0613!'}) === '✔ 已认证为 Guzifeng0613（GitHub SSH 连接正常）' && T03.sshTestText({ok:false,msg:'连接超时',detail:'timed out'}).includes('443 端口'));
  const oldHome103 = process.env.HOME;
  try {
    const tmpH = fs.mkdtempSync(path.join(ROOT, 'h103-'));
    process.env.HOME = tmpH;
    const k0 = T03.sshKeyStatus();
    ok('S104 无密钥：hasKey=false，状态含生成引导', !k0.hasKey && !k0.ed25519 && !k0.ed25519Pub && k0.summary.includes('未找到 ~/.ssh/id_ed25519') && k0.pub.exists === false && k0.ssh443.enabled === false);
    fs.mkdirSync(path.join(tmpH, '.ssh'), { recursive: true });
    write(path.join(tmpH, '.ssh', 'id_ed25519'), 'SECRET-PRIVATE-KEY-DO-NOT-LEAK\n');
    write(path.join(tmpH, '.ssh', 'id_ed25519.pub'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITESTKEY test@phone\n');
    const k1 = T03.sshKeyStatus();
    ok('S104 检测 ed25519/.pub 存在 + 公钥摘要；状态绝不泄露私钥内容', k1.hasKey && k1.ed25519 && k1.ed25519Pub && k1.summary.includes('id_ed25519 已存在') && !JSON.stringify(k1).includes('SECRET-PRIVATE') && k1.pub.exists && k1.pub.fingerprint.startsWith('ssh-ed25519 ') && k1.pub.pubText.includes('AAAAC3Nza') && !JSON.stringify(k1.pub).includes('SECRET-PRIVATE'));
    const g0 = await T03.sshGenerateKey();
    ok('S104 已有密钥时「生成 SSH 密钥」拒覆盖', !g0.ok && g0.msg.includes('已存在，不覆盖') && read(path.join(tmpH, '.ssh', 'id_ed25519')) === 'SECRET-PRIVATE-KEY-DO-NOT-LEAK\n');
    write(path.join(tmpH, '.ssh', 'config'), 'Host other\n    HostName example.com\n');
    const e443 = T03.sshSet443(true);
    const cfg1 = read(path.join(tmpH, '.ssh', 'config'));
    ok('S104 GitHub 443 开关：写标记块且保留原配置', e443.ok && e443.enabled && T03.sshConfig443State().enabled && cfg1.includes('termux-file-bridge github-443') && /Host github\.com/.test(cfg1) && /HostName ssh\.github\.com/.test(cfg1) && /Port 443/.test(cfg1) && cfg1.includes('Host other'));
    const d443 = T03.sshSet443(false);
    const cfg2 = read(path.join(tmpH, '.ssh', 'config'));
    ok('S104 GitHub 443 开关：撤销只删标记块', d443.ok && !d443.enabled && !T03.sshConfig443State().enabled && !cfg2.includes('termux-file-bridge github-443') && !cfg2.includes('ssh.github.com') && cfg2.includes('Host other'));
    const gi1 = await T03.gitSetIdentity('Alice', 'alice@example.com');
    const gi2 = await T03.gitSetIdentity('   ', 'x@y.z');
    const gi3 = await T03.gitSetIdentity('Bob', 'not-an-email');
    const gc = read(path.join(tmpH, '.gitconfig'));
    ok('S104 gitSetIdentity 写 git config --global + 空名/坏邮箱被拒', gi1.ok && gc.includes('Alice') && gc.includes('alice@example.com') && !gi2.ok && gi2.msg.includes('user.name 不能为空') && !gi3.ok && gi3.msg.includes('user.email'));

    const tmpH2 = fs.mkdtempSync(path.join(ROOT, 'h103-rsa-'));
    process.env.HOME = tmpH2;
    fs.mkdirSync(path.join(tmpH2, '.ssh'), { recursive: true });
    write(path.join(tmpH2, '.ssh', 'id_rsa'), 'RSA-SECRET-NO-LEAK\n');
    const k2 = T03.sshKeyStatus();
    ok('S104 仅有 id_rsa：hasKey=true 且提示改用 ed25519，不泄露私钥', k2.hasKey && !k2.ed25519 && k2.rsa && k2.summary.includes('id_rsa') && k2.summary.includes('ed25519') && !JSON.stringify(k2).includes('RSA-SECRET'));

    const tmpH3 = fs.mkdtempSync(path.join(ROOT, 'h103-gen-'));
    process.env.HOME = tmpH3;
    const gen1 = await T03.sshGenerateKey();
    const k3 = T03.sshKeyStatus();
    ok('S104 无密钥时「生成 SSH 密钥」实际生成 ed25519 + .pub 并展示摘要', gen1.ok && k3.ed25519 && k3.ed25519Pub && k3.pub.exists && k3.pub.fingerprint.startsWith('ssh-ed25519 ') && k3.summary.includes('id_ed25519 已存在'));
    const gen2 = await T03.sshGenerateKey();
    ok('S104 生成后再次点生成不覆盖', !gen2.ok && gen2.msg.includes('已存在，不覆盖'));
  } finally { process.env.HOME = oldHome103; }

  // S103 Git 面板 HTML 与 gitState 扩展 / 远程块 / 协议切换 / 删除远程 / 身份图形化设置
  ok('S103 Git 面板含远程块与协议徽章标记', ['id="gconn"','id="gRemoteRow"','id="gNoRemote"','id="gRemoteBtns"','id="gHostRow"','badge','SSH','HTTPS','本地路径','id="bGrEdit"','id="bGrClone"','id="bGrCopy"','id="bGrDel"','复制 URL','删除远程'].every(x => htmlGit03.includes(x)));
  ok('S103 Git 面板含 SSH 与 GitHub / Gitee 图形化管理块（3 个主按钮）', ['<h3>SSH 与 GitHub / Gitee</h3>','id="gSshBox"','id="gSshKey"','id="gSshPub"','id="bSshGen"','id="bSshTest"','id="bIdSet"','id="gSshConn"','id="gIdentRow"','id="gIdentLocal"','id="bSsh443Undo"','生成密钥并复制','复制公钥','测试连通','设置账户','已认证为','正在测试 GitHub 与 Gitee','GitHub / Gitee 的 SSH 公钥设置页'].every(x => htmlGit03.includes(x)) && (htmlGit03.match(/class="sshMain"/g) || []).length === 3 && !htmlGit03.includes('id="bSshCopy"') && !htmlGit03.includes('id="bSsh443"') && !htmlGit03.includes('测试 GitHub SSH') && !htmlGit03.includes('设置 Git 身份') && !htmlGit03.includes('GitHub 走 443 端口'));
  ok('S103 Git 面板含 GitHub/Gitee HTTPS 提示、平台单选、协议选择/一键换 SSH 逻辑', ['GitHub HTTPS 需用户名+个人令牌 PAT','Gitee HTTPS 需用户名+密码/私人令牌','换成 SSH 地址','bGToSsh','id="ovTip"','repoExtract','repoBuild','repoAutoConvert','key: \'platform\'','type: \'radio\'','GitHub (github.com)','Gitee (gitee.com)','type: \'proto\'','SSH（推荐）','HTTPS（需令牌 PAT）','owner/repo 简写','默认走 SSH','默认 HTTPS','openRemoteOv','openCloneOv','updateGhTip'].every(x => htmlGit03.includes(x)));
  ok('S103 Git 面板消息：sshText/SSH 身份/cloneDone/sshGenCopy/双平台 sshTest/gitIdentitySet', ['m.sshText','SSH 身份','cloneDone','openFolder','sshGenCopy','sshTest','sshToggle443','gitIdentitySet','m.type === \'sshTest\'','m.okAny'].every(x => htmlGit03.includes(x)));
  const gitOpBody03 = extSrc03.slice(extSrc03.indexOf('async function gitOp('), extSrc03.indexOf('function gitHtml('));
  const gitTestBody03 = extSrc03.slice(extSrc03.indexOf('async function gitTest('), extSrc03.indexOf('async function gitOp('));
  ok('S103 gitOp 归一化远程/克隆（平台+协议）并按 GitHub/Gitee HTTPS 提醒；含 remoteRemove', gitOpBody03.includes('normalizeGitUrl') && gitOpBody03.includes('m.proto') && gitOpBody03.includes("m.platform || 'github'") && gitOpBody03.includes("case 'remoteRemove'") && gitOpBody03.includes('httpsToSshFor(url)') && gitOpBody03.includes("plName === 'Gitee'") && gitOpBody03.includes("postGit({ type: 'cloneDone'"));
  ok('S103 gitTest 遇 GitHub/Gitee SSH 远程均探测对应平台并回 sshText', gitTestBody03.includes('isGithubSshUrl(s.remote.url)') && gitTestBody03.includes('isGiteeSshUrl(s.remote.url)') && gitTestBody03.includes('sshProbePlatform(sshPlat)') && gitTestBody03.includes('Promise.all') && gitTestBody03.includes('sshText') && gitTestBody03.includes('SSH 身份（'));
  // gitState 行为：本地协议 → SSH 协议（简写）→ HTTPS 协议提醒 → 删除远程 → 恢复 + 身份图形化设置
  setWs(proj);
  await sendTo('termuxFileBridgeGit', { type: 'op', op: 'remoteSet', url: path.join(HOME, 'remote2.git') });
  let gs103 = lastPost('gitState');
  ok('S103 gitState 返回协议/双作用域身份/SSH 密钥/平台/版本（本地路径）', gs103.remote && gs103.remoteProto === 'local' && gs103.remoteProtoLabel === '本地路径' && gs103.remoteIsGithub === false && gs103.remoteIsGitee === false && gs103.remotePlatform === '' && gs103.version === '0.12.3' && gs103.sshKeys && typeof gs103.sshKeys.hasKey === 'boolean' && gs103.sshKeys.pub && gs103.identity && gs103.identityGlobal && gs103.identityLocal && typeof gs103.sshSuggested === 'string');
  await sendTo('termuxFileBridgeGit', { type: 'op', op: 'remoteSet', url: 'Guzifeng0613/EditHere', proto: 'ssh' });
  gs103 = lastPost('gitState');
  ok('S103 改远程：owner/repo 简写 + SSH 协议 → git@github.com 地址', gs103.remote && gs103.remote.url === 'git@github.com:Guzifeng0613/EditHere.git' && gs103.remoteProto === 'ssh' && gs103.remoteProtoLabel === 'SSH' && gs103.remoteIsGithub === true && gs103.githubSshSuggested === '');
  await sendTo('termuxFileBridgeGit', { type: 'op', op: 'remoteSet', url: 'https://github.com/Guzifeng0613/EditHere.git', proto: 'https' });
  gs103 = lastPost('gitState');
  ok('S103 改远程：GitHub HTTPS → 徽章 HTTPS + 给 SSH 建议 + toast 提醒令牌', gs103.remoteProto === 'https' && gs103.remoteProtoLabel === 'HTTPS' && gs103.remoteIsGithub === true && gs103.githubSshSuggested === 'git@github.com:Guzifeng0613/EditHere.git' && String(lastPost('toast').msg).includes('个人令牌'));
  await sendTo('termuxFileBridgeGit', { type: 'op', op: 'remoteSet', url: 'https://github.com/Guzifeng0613/EditHere.git', proto: 'ssh' });
  gs103 = lastPost('gitState');
  ok('S103 改远程：粘贴 GitHub HTTPS + 选 SSH 协议 → 转成 SSH 地址', gs103.remote && gs103.remote.url === 'git@github.com:Guzifeng0613/EditHere.git' && gs103.remoteProto === 'ssh');
  await sendTo('termuxFileBridgeGit', { type: 'op', op: 'remoteRemove' });
  gs103 = lastPost('gitState');
  ok('S103 删除远程（确认后 remoteRemove）→ 无 remote 且回 ovClose', !gs103.remote && gs103.isRepo === true && calls.webviewPosts.some(p => p.type === 'ovClose'));
  await sendTo('termuxFileBridgeGit', { type: 'op', op: 'remoteSet', url: path.join(HOME, 'remote2.git') });
  let e103 = errPosts().length; let n103 = calls.webviewPosts.length;
  await sendTo('termuxFileBridgeGit', { type: 'gitIdentitySet', name: 'Tester', email: 'tester@example.com' });
  gs103 = lastPost('gitState');
  ok('S103 设置账户（全局 scope）：写 git config --global，identityGlobal 更新、回 ovClose/toast，本项目 identityLocal 来自仓库 local 配置', gs103.identityGlobal && gs103.identityGlobal.ok && gs103.identityGlobal.name === 'Tester' && gs103.identityGlobal.email === 'tester@example.com' && gs103.identityLocal && gs103.identityLocal.name === 'Tester' && gs103.identityLocal.email === 't@t.local' && gs103.identity && gs103.identity.email === 't@t.local' && calls.webviewPosts.slice(n103).some(p => p.type === 'ovClose') && errPosts().length === e103);
  n103 = calls.webviewPosts.length; e103 = errPosts().length;
  await sendTo('termuxFileBridgeGit', { type: 'gitIdentitySet', name: 'LocalDev', email: 'local@example.com', scope: 'local' });
  gs103 = lastPost('gitState');
  ok('S103 设置账户（本项目 scope）：写 git config --local，identityLocal 与生效身份更新、全局不变、toast 含「本项目」并回 ovClose', gs103.identityLocal && gs103.identityLocal.ok && gs103.identityLocal.name === 'LocalDev' && gs103.identityLocal.email === 'local@example.com' && gs103.identityGlobal && gs103.identityGlobal.name === 'Tester' && gs103.identityGlobal.email === 'tester@example.com' && gs103.identity && gs103.identity.name === 'LocalDev' && gs103.identity.email === 'local@example.com' && calls.webviewPosts.slice(n103).some(p => p.type === 'ovClose') && calls.webviewPosts.slice(n103).some(p => p.type === 'toast' && String(p.msg).includes('本项目')) && errPosts().length === e103);
  e103 = errPosts().length; n103 = calls.webviewPosts.length;
  await sendTo('termuxFileBridgeGit', { type: 'gitIdentitySet', name: 'Tester', email: 'bad-email' });
  ok('S103 身份邮箱非法被拒且不关弹层', errPosts().length === e103 + 1 && String(lastPost('error').msg).includes('user.email') && !calls.webviewPosts.slice(n103).some(p => p.type === 'ovClose'));

  // S105 Git 测连通（本地 bare 仓库）+ 克隆协议字段 + 升级/文档同步
  n103 = calls.webviewPosts.length;
  await sendTo('termuxFileBridgeGit', { type: 'test' });
  let conn105 = null;
  for (let i = 0; i < 60; i++) { await sleep(100); conn105 = calls.webviewPosts.slice(n103).filter(p => p.type === 'conn').pop(); if (conn105) break; }
  ok('S105 测连通本地 bare 仓库成功并显示耗时、无 sshText（非 GitHub SSH 不跑 ssh）', !!conn105 && conn105.ok === true && typeof conn105.ms === 'number' && conn105.msg === '远程可达' && !conn105.sshText && extSrc03.includes("if (!r.err) { postGit({ type: 'conn', ok: true, ms, msg: '远程可达', ssh: sshInfo, sshText }); return; }"));
  ok('S105 Git 面板探测 SSH 身份提示（超时建议 443 / ssh 密钥生成建议）', T03.gitTestHint('git@github.com:u/r.git', { err: { killed: true, message: 'x' }, errText: '' }).includes('ssh.github.com:443') && T03.gitTestHint('git@github.com:u/r.git', { err: { message: 'x' }, errText: 'Permission denied (publickey)' }).includes('ssh-keygen'));
  ok('S105 版本/文档/打包脚本同步 v0.12.3', pkg03.version === '0.12.3' && rd03.includes('v0.12.3') && rd03.includes('termux-file-bridge-0.12.3.vsix') && bv03.includes('termux-file-bridge-0.12.3.vsix') && bv03.includes('Version="0.12.3"'));
  ok('S105 README 写明 SSH 与 GitHub / Gitee 三按钮、生成并复制、双平台测试连通、设置账户与已知局限', ['SSH 与 GitHub / Gitee','生成密钥并复制','复制公钥','测试连通','设置账户','GitHub 与 Gitee','经 443 端口','owner/repo','默认走 SSH','已知局限（v0.12.3）','覆盖'].every(x => rd03.includes(x)) && rd03.includes('GitHub HTTPS 需用户名+个人令牌 PAT'));
  ok('S105 showQuickPick 仅纯点选列表（无输入框；全文件 0 处 showInputBox）', (extSrc03.match(/showQuickPick/g) || []).length >= 5 && !extSrc03.includes('showInputBox'));


  // ============ v0.10.1 双向同步（twoway 默认 true）+ 启动自动校验进度条 ============
  const TX = ext._test;
  const tenth = path.join(HOME, 'projects', 'tenth');
  const tenthMir = path.join(SHARED, 'CodeMirror', 'tenth');
  const pkg10 = JSON.parse(read(path.join(__dirname, 'package.json')));
  const rd10 = read(path.join(__dirname, 'README.md'));
  const bv10 = read(path.join(__dirname, 'build_vsix.py'));
  const extSrc10 = read(path.join(__dirname, 'extension.js'));

  // S106 默认设置 + 基线读写 + 首次内容握手（不把单边文件当删除）
  delete configStore['twoWay']; delete configStore['pollMs']; delete configStore['conflictPolicy']; delete configStore['mirrorRoot']; delete configStore['appendProjectName'];
  ok('S106 twoWay 默认 true + pollMs 默认 2500 + conflictPolicy 默认 newer', TX.twoWayOn() === true && TX.pollMs() === 2500 && TX.conflictPolicy() === 'newer');
  ok('S106 package.json 声明 twoWay 默认 true / pollMs / conflictPolicy / showSyncProgress 命令', pkg10.version === '0.12.3' && pkg10.contributes.configuration.properties['termuxFileBridge.twoWay'].default === true && pkg10.contributes.configuration.properties['termuxFileBridge.pollMs'].default === 2500 && pkg10.contributes.configuration.properties['termuxFileBridge.conflictPolicy'].enum.join(',') === 'newer,workspace,mirror' && pkg10.contributes.commands.some(c => c.command === 'termuxFileBridge.showSyncProgress' && c.title.includes('同步记录')) && pkg10.contributes.commands.find(c => c.command === 'termuxFileBridge.syncNow').title.includes('双向'));
  fs.rmSync(tenth, { recursive: true, force: true }); fs.rmSync(tenthMir, { recursive: true, force: true });
  fs.rmSync(path.join(HOME, '.termux-file-bridge', 'sync-state'), { recursive: true, force: true });
  write(path.join(tenth, 'keep.txt'), 'same');
  write(path.join(tenth, 'ws_only.txt'), 'w1');
  write(path.join(tenthMir, 'keep.txt'), 'same');
  write(path.join(tenthMir, 'mir_only.txt'), 'm1');
  setWs(tenth); configStore['twoWay'] = true;
  const stPath10 = TX.syncStatePath(tenth);
  TX.saveBaseline(tenth, { mirror: tenthMir, files: { 'keep.txt': { size: 4, mtimeMs: 111, sha256: 'abc', wsMtimeMs: 111, mirMtimeMs: 111 } }, dirs: [] });
  const lb10 = TX.loadBaseline(tenth, tenthMir);
  ok('S106 基线读写：路径在 ~/.termux-file-bridge/sync-state/<hash>.json 且可读回', stPath10.includes(path.join('.termux-file-bridge', 'sync-state')) && stPath10.endsWith('.json') && lb10 && lb10.files['keep.txt'].sha256 === 'abc' && TX.loadBaseline(tenth, tenthMir + '-other') === null);
  fs.unlinkSync(stPath10);
  // 旧基线缺失 → 首次握手；顺带让 mock 有 withProgress 可用但不走 withProgress（手动）
  await cmd('termuxFileBridge.syncNow');
  let r106 = TX.getLastResult(); let pr106 = TX.getSyncProgress();
  ok('S106 首次握手：仅工作区文件复制到镜像、仅镜像文件回传到工作区、相同内容记基线（不当删除）', r106 && r106.firstHandshake === true && read(path.join(tenthMir, 'ws_only.txt')) === 'w1' && read(path.join(tenth, 'mir_only.txt')) === 'm1' && read(path.join(tenthMir, 'keep.txt')) === 'same' && read(path.join(tenth, 'keep.txt')) === 'same' && r106.deleted === 0 && r106.conflicts === 0 && r106.pulled === 1 && r106.updated === 1);
  const state106 = JSON.parse(read(stPath10));
  ok('S106 握手后写下基线：含每个文件的 size/mtimeMs/sha256', ['keep.txt', 'ws_only.txt', 'mir_only.txt'].every(k => state106.files[k] && typeof state106.files[k].size === 'number' && typeof state106.files[k].mtimeMs === 'number' && /^[0-9a-f]{64}$/.test(state106.files[k].sha256)) && state106.mirror === path.resolve(tenthMir));
  ok('S106 同步进度面板自动打开：标题 v0.12.3 + 大进度条 + 完成汇总 + 历史', calls.panels.some(p => p.id === 'termuxFileBridgeSync' && p.title.includes('文件桥·同步进度') && p.title.includes('v0.12.3') && p.webview.html.includes('id="fill"') && p.webview.html.includes('阶段') === false && p.webview.html.includes('最近同步记录') && p.webview.html.includes('扫描') && p.webview.html.includes('已是最新')) && pr106.phase === 'done' && pr106.summary && pr106.summary.scanned === 3 && pr106.summary.updated === 1 && pr106.summary.pulled === 1 && TX.getHistory().length >= 1);
  const sp10 = calls.panels.filter(p => p.id === 'termuxFileBridgeSync').pop();
  await sp10._msgCb({ type: 'ready' });
  const readyPost10 = calls.webviewPosts.filter(p => p.type === 'syncProgress').pop();
  ok('S106 进度面板 ready 后回传当前状态（含 summary 与历史）', readyPost10 && readyPost10.state && readyPost10.state.phase === 'done' && readyPost10.state.summary && calls.webviewPosts.some(p => p.type === 'syncHistory' && Array.isArray(p.history) && p.history.length >= 1));

  // S107 三方对比：仅工作区改 / 仅镜像改 / 两边同改 / 删除传播 / 新增
  write(path.join(tenth, 'keep.txt'), 'ws-edit-1');
  await cmd('termuxFileBridge.syncNow');
  let r107 = TX.getLastResult();
  ok('S107 仅工作区改：同步到镜像（更新计数）', read(path.join(tenthMir, 'keep.txt')) === 'ws-edit-1' && r107.updated >= 1 && r107.pulled === 0 && r107.conflicts === 0);
  write(path.join(tenthMir, 'keep.txt'), 'mirror-edit-2');
  await cmd('termuxFileBridge.syncNow');
  r107 = TX.getLastResult();
  ok('S107 仅镜像改（手机侧保存）：写回工作区（回传计数）', read(path.join(tenth, 'keep.txt')) === 'mirror-edit-2' && r107.pulled >= 1 && r107.updated === 0 && r107.conflicts === 0);
  write(path.join(tenth, 'keep.txt'), 'both-same'); write(path.join(tenthMir, 'keep.txt'), 'both-same');
  await cmd('termuxFileBridge.syncNow');
  r107 = TX.getLastResult();
  const st107 = JSON.parse(read(stPath10));
  ok('S107 两边改成相同内容：不写任何一边，只更新基线', r107.updated === 0 && r107.pulled === 0 && r107.conflicts === 0 && st107.files['keep.txt'].sha256 === require('crypto').createHash('sha256').update('both-same').digest('hex'));
  write(path.join(tenth, 'add-ws.txt'), 'a1');
  await cmd('termuxFileBridge.syncNow');
  ok('S107 工作区新增文件同步到镜像', read(path.join(tenthMir, 'add-ws.txt')) === 'a1');
  write(path.join(tenthMir, 'add-mir.txt'), 'b1');
  await cmd('termuxFileBridge.syncNow');
  ok('S107 镜像新增文件（手机侧新建）回传工作区', read(path.join(tenth, 'add-mir.txt')) === 'b1');
  fs.unlinkSync(path.join(tenth, 'add-ws.txt'));
  await cmd('termuxFileBridge.syncNow');
  r107 = TX.getLastResult();
  ok('S107 工作区删除 → 镜像也删除（删除计数）', !fs.existsSync(path.join(tenthMir, 'add-ws.txt')) && r107.deleted >= 1);
  fs.unlinkSync(path.join(tenthMir, 'add-mir.txt'));
  await cmd('termuxFileBridge.syncNow');
  r107 = TX.getLastResult();
  ok('S107 镜像删除（手机侧删文件）→ 工作区也删除', !fs.existsSync(path.join(tenth, 'add-mir.txt')) && r107.deleted >= 1);

  // S108 冲突：newer 胜出 + 备份败方；workspace/mirror 策略；一边删一边改
  const c1 = path.join(tenth, 'conflict.txt'), c1m = path.join(tenthMir, 'conflict.txt');
  write(c1, 'base'); await cmd('termuxFileBridge.syncNow');
  const tOld = new Date(Date.now() - 8000), tNew = new Date(Date.now() - 1000);
  write(c1, 'ws-older'); fs.utimesSync(c1, tOld, tOld);
  write(c1m, 'mirror-newer'); fs.utimesSync(c1m, tNew, tNew);
  await cmd('termuxFileBridge.syncNow');
  let r108 = TX.getLastResult();
  const confBase108 = path.join(HOME, '.termux-file-bridge', 'conflicts');
  const listConf = () => { const out = []; const rec = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const fp = path.join(d, e.name); if (e.isDirectory()) rec(fp); else out.push(fp); } }; if (fs.existsSync(confBase108)) rec(confBase108); return out; };
  const backups108 = listConf();
  ok('S108 冲突默认 newer：镜像修改时间较新胜出，工作区更新为镜像内容', read(c1) === 'mirror-newer' && read(c1m) === 'mirror-newer' && r108.conflicts === 1 && r108.pulled >= 1);
  ok('S108 冲突败方原文件备份到 ~/.termux-file-bridge/conflicts/<时间戳>/<相对路径>', backups108.length >= 1 && backups108.some(p => p.endsWith(path.join('conflict.txt')) && read(p) === 'ws-older') && r108.backedUp.length >= 1 && r108.backedUp[0].includes(path.join('.termux-file-bridge', 'conflicts')));
  // workspace 策略：工作区较旧也胜出
  configStore['conflictPolicy'] = 'workspace';
  write(c1, 'ws-policy-win'); fs.utimesSync(c1, tOld, tOld);
  write(c1m, 'mirror-policy-lose'); fs.utimesSync(c1m, tNew, tNew);
  await cmd('termuxFileBridge.syncNow');
  r108 = TX.getLastResult();
  ok('S108 conflictPolicy=workspace：工作区胜出并备份镜像旧内容', read(c1) === 'ws-policy-win' && read(c1m) === 'ws-policy-win' && r108.conflicts === 1 && listConf().some(p => p.endsWith('conflict.txt') && read(p) === 'mirror-policy-lose'));
  // mirror 策略：镜像较旧也胜出
  configStore['conflictPolicy'] = 'mirror';
  write(c1, 'ws-lose-2'); fs.utimesSync(c1, tNew, tNew);
  write(c1m, 'mirror-win-2'); fs.utimesSync(c1m, tOld, tOld);
  await cmd('termuxFileBridge.syncNow');
  r108 = TX.getLastResult();
  ok('S108 conflictPolicy=mirror：镜像胜出并备份工作区旧内容', read(c1) === 'mirror-win-2' && read(c1m) === 'mirror-win-2' && r108.conflicts === 1 && listConf().some(p => p.endsWith('conflict.txt') && read(p) === 'ws-lose-2'));
  delete configStore['conflictPolicy']; // 回到 newer
  // 一边删一边改：默认 newer 保留仍存在（被修改）的一方
  fs.unlinkSync(c1); write(c1m, 'mirror-modified');
  await cmd('termuxFileBridge.syncNow');
  r108 = TX.getLastResult();
  ok('S108 冲突：工作区删 / 镜像改 → 默认保留仍存在的镜像修改并写回工作区', read(c1) === 'mirror-modified' && read(c1m) === 'mirror-modified' && r108.conflicts === 1 && r108.pulled >= 1);
  fs.unlinkSync(c1m); write(c1, 'ws-modified');
  await cmd('termuxFileBridge.syncNow');
  r108 = TX.getLastResult();
  ok('S108 冲突：镜像删 / 工作区改 → 默认保留仍存在的工作区修改并写回镜像', read(c1) === 'ws-modified' && read(c1m) === 'ws-modified' && r108.conflicts === 1 && r108.updated >= 1);
  // 显式 workspace 策略下 工作区删 / 镜像改 → 删除胜出，镜像文件先备份
  configStore['conflictPolicy'] = 'workspace';
  fs.unlinkSync(c1); write(c1m, 'mirror-to-be-backed');
  await cmd('termuxFileBridge.syncNow');
  r108 = TX.getLastResult();
  ok('S108 冲突：workspace 策略下工作区删除胜出，先备份镜像修改再删除两侧', !fs.existsSync(c1) && !fs.existsSync(c1m) && r108.conflicts === 1 && listConf().some(p => p.endsWith('conflict.txt') && read(p) === 'mirror-to-be-backed'));
  delete configStore['conflictPolicy'];

  // S109 排除 / 空目录 / 重命名 / 防循环（无改动二次同步不写文件）
  write(path.join(tenth, 'node_modules', 'ws-only.js'), 'nm');
  write(path.join(tenth, '.git', 'config'), 'git');
  write(path.join(tenthMir, 'node_modules', 'mir-only.js'), 'nm2');
  write(path.join(tenthMir, '.git', 'evil'), 'git2');
  await cmd('termuxFileBridge.syncNow');
  ok('S109 exclude 两侧都排除（.git / node_modules 不传播、原有保留）', !fs.existsSync(path.join(tenthMir, 'node_modules', 'ws-only.js')) && !fs.existsSync(path.join(tenthMir, '.git', 'config')) && !fs.existsSync(path.join(tenth, 'node_modules', 'mir-only.js')) && !fs.existsSync(path.join(tenth, '.git', 'evil')) && read(path.join(tenth, 'node_modules', 'ws-only.js')) === 'nm' && read(path.join(tenth, '.git', 'config')) === 'git' && read(path.join(tenthMir, 'node_modules', 'mir-only.js')) === 'nm2' && read(path.join(tenthMir, '.git', 'evil')) === 'git2');
  fs.mkdirSync(path.join(tenth, 'emptyA', 'sub'), { recursive: true });
  await cmd('termuxFileBridge.syncNow');
  ok('S109 工作区空目录同步到镜像', fs.existsSync(path.join(tenthMir, 'emptyA', 'sub')) && fs.statSync(path.join(tenthMir, 'emptyA', 'sub')).isDirectory());
  fs.rmSync(path.join(tenth, 'emptyA'), { recursive: true, force: true });
  await cmd('termuxFileBridge.syncNow');
  ok('S109 工作区删空目录 → 镜像空目录清理', !fs.existsSync(path.join(tenthMir, 'emptyA')));
  fs.mkdirSync(path.join(tenthMir, 'mirrorEmpty', 'inner'), { recursive: true });
  await cmd('termuxFileBridge.syncNow');
  ok('S109 镜像空目录同步到工作区', fs.existsSync(path.join(tenth, 'mirrorEmpty', 'inner')) && fs.statSync(path.join(tenth, 'mirrorEmpty', 'inner')).isDirectory());
  fs.rmSync(path.join(tenthMir, 'mirrorEmpty'), { recursive: true, force: true });
  await cmd('termuxFileBridge.syncNow');
  ok('S109 镜像删空目录 → 工作区空目录清理', !fs.existsSync(path.join(tenth, 'mirrorEmpty')));
  write(path.join(tenth, 'rename-me.txt'), 'r1'); await cmd('termuxFileBridge.syncNow');
  fs.renameSync(path.join(tenth, 'rename-me.txt'), path.join(tenth, 'renamed.txt'));
  await cmd('termuxFileBridge.syncNow');
  ok('S109 重命名=删+增：旧名镜像删除、新名镜像出现', !fs.existsSync(path.join(tenthMir, 'rename-me.txt')) && read(path.join(tenthMir, 'renamed.txt')) === 'r1');
  const rA = await cmd('termuxFileBridge.syncNow');
  const rB = await cmd('termuxFileBridge.syncNow');
  const r109 = TX.getLastResult();
  ok('S109 防循环：同步写入后再同步无任何改动（更新/回传/删除/冲突=0）且基线稳定', r109.updated === 0 && r109.pulled === 0 && r109.deleted === 0 && r109.conflicts === 0 && r109.ok === true);
  // 镜像路径的内建 watcher 回调不触发（由 schedule 忽略镜像内路径）
  const beforeW = TX.getHistory().length;
  watcherCbs.change.forEach(cb => cb({ fsPath: path.join(tenthMir, 'renamed.txt') }));
  await sleep(1200);
  ok('S109 镜像内路径被工作区 watcher 忽略（防自触发）', TX.getHistory().length === beforeW);

  // S110 启动自动校验：withProgress 通知进度条 + 状态栏进度 + 进度事件序列 + 进度面板 + 设置开关
  write(path.join(tenth, 'startup-new.txt'), 'startup');
  write(path.join(tenthMir, 'startup-mir.txt'), 'startup-m');
  calls.progressCalls.length = 0; calls.progressReports.length = 0;
  configStore['twoWay'] = true; configStore['pollMs'] = 2500;
  ext.deactivate();
  ext.activate(newContext());
  let waited110 = 0;
  while (waited110 < 6000 && !(TX.getSyncProgress().phase === 'done' && TX.getLastResult() && TX.getLastResult().trigger === 'startup')) { await sleep(150); waited110 += 150; }
  const r110 = TX.getLastResult();
  const pr110 = TX.getSyncProgress();
  const ev110 = TX.getSyncEvents();
  ok('S110 激活后自动跑全量校验（trigger=startup，双向内容到位）', !!r110 && r110.trigger === 'startup' && read(path.join(tenthMir, 'startup-new.txt')) === 'startup' && read(path.join(tenth, 'startup-mir.txt')) === 'startup-m');
  ok('S110 启动校验调用 vscode.window.withProgress（Notification，messages 带 increment）', calls.progressCalls.length >= 1 && calls.progressCalls.some(o => o.location === 15 && String(o.title).includes('启动校验')) && calls.progressReports.length >= 2 && calls.progressReports.some(r => typeof r.message === 'string' && r.message.includes('校验')) && calls.progressReports.some(r => typeof r.message === 'string' && r.message.includes('同步') && typeof r.increment === 'number'));
  const phases110 = ev110.map(e => e.phase);
  ok('S110 进度事件序列：scan → sync → done', phases110.indexOf('scan') >= 0 && phases110.indexOf('sync') > phases110.indexOf('scan') && phases110.lastIndexOf('done') > phases110.indexOf('sync') && ev110.some(e => e.phase === 'scan' && e.message.includes('校验')) && ev110.some(e => e.phase === 'sync' && /\d+\/\d+/.test(e.message)) && pr110.phase === 'done' && pr110.running === false && pr110.summary && typeof pr110.summary.durationMs === 'number');
  ok('S110 状态栏同步中显示旋转 + 校验/同步进度，空闲回云图标', calls.statusTexts.some(t => String(t).startsWith('$(sync~spin) 校验')) && calls.statusTexts.some(t => String(t).startsWith('$(sync~spin) 同步')) && calls.statusTexts.includes('$(cloud)'));
  const bar110 = calls.statusItems.filter(s => s.command === 'termuxFileBridge.syncNow').pop();
  ok('S110 状态栏 tooltip 显示双向同步上次时间与结果', !!bar110 && String(bar110.tooltip).includes('双向同步') && String(bar110.tooltip).includes('上次结果') && String(bar110.tooltip).includes('更新') && String(bar110.tooltip).includes('冲突'));
  const sp110 = calls.panels.filter(p => p.id === 'termuxFileBridgeSync').pop();
  await sp110._msgCb({ type: 'ready' });
  ok('S110 启动自动打开同步进度面板并显示完成汇总（扫描/更新/回传/删除/冲突/耗时）', !!sp110 && sp110.title.includes('v0.12.3') && calls.webviewPosts.filter(p => p.type === 'syncProgress').some(p => p.state && p.state.phase === 'done' && p.state.summary && p.state.summary.scanned >= 3 && typeof p.state.summary.updated === 'number' && typeof p.state.summary.pulled === 'number'));
  await cmd('termuxFileBridge.showSyncProgress');
  ok('S110 命令「查看同步记录/进度」可复用/打开同步进度面板（reveal）', calls.reveals >= 1);
  // 设置页面开关 twoWay（独立面板 + 确认弹层由前端控制，服务端消息直写配置）
  await cmd('termuxFileBridge.openSettings');
  const sp110s = calls.panels.filter(p => p.id === 'termuxFileBridgeSettings').pop();
  let n110t = calls.webviewPosts.length;
  await sp110s._msgCb({ type: 'setConfig', key: 'twoWay', value: false });
  ok('S110 设置页面可切换 twoWay=false（退回单向），toast 明示已关闭', configStore['twoWay'] === false && calls.webviewPosts.slice(n110t).some(p => p.type === 'toast' && String(p.msg).includes('已关闭') && String(p.msg).includes('双向同步')));
  n110t = calls.webviewPosts.length;
  await sp110s._msgCb({ type: 'setConfig', key: 'twoWay', value: true });
  ok('S110 设置页面再切回 twoWay=true，toast 明示已开启', configStore['twoWay'] === true && calls.webviewPosts.slice(n110t).some(p => p.type === 'toast' && String(p.msg).includes('已开启') && String(p.msg).includes('双向同步')));
  ok('S110 设置页面含冲突策略三分支单选与说明', sp110s.webview.html.includes('name="conflictPolicy"') && ['newer','workspace','mirror','修改时间较新者胜出','工作区胜出','镜像胜出'].every(x => sp110s.webview.html.includes(x)));

  // S111 镜像侧轮询触发：模拟手机侧新建/改/删，≤~3s 同步回工作区
  configStore['pollMs'] = 500; configStore['twoWay'] = true; configStore['autoSync'] = true;
  ext.deactivate();
  const h111Before = TX.getHistory().length;
  ext.activate(newContext());
  let w111 = 0; while (w111 < 7000 && !(TX.getHistory().length > h111Before && TX.getLastResult() && TX.getLastResult().trigger === 'startup' && TX.getSyncProgress().phase === 'done')) { await sleep(100); w111 += 100; }
  await sleep(1200); // 等启动校验完成、忽略窗口过去与首轮轮询快照
  const pollAdd = path.join(tenthMir, 'poll-phone-new.txt');
  write(pollAdd, 'from-phone-poll');
  let pollOk = false;
  for (let i = 0; i < 30; i++) { await sleep(200); if (fs.existsSync(path.join(tenth, 'poll-phone-new.txt')) && read(path.join(tenth, 'poll-phone-new.txt')) === 'from-phone-poll') { pollOk = true; break; } }
  ok('S111 镜像侧轮询感知手机新建文件并回传工作区（≤~4s，pollMs=500）', pollOk && TX.getLastResult() && TX.getLastResult().trigger === 'auto');
  const pollEdit = path.join(tenthMir, 'poll-phone-new.txt'); write(pollEdit, 'phone-edited');
  let pollEditOk = false;
  for (let i = 0; i < 30; i++) { await sleep(200); if (read(path.join(tenth, 'poll-phone-new.txt')) === 'phone-edited') { pollEditOk = true; break; } }
  ok('S111 镜像侧轮询感知手机改内容并写回工作区', pollEditOk);
  fs.unlinkSync(pollEdit);
  let pollDelOk = false;
  for (let i = 0; i < 30; i++) { await sleep(200); if (!fs.existsSync(path.join(tenth, 'poll-phone-new.txt'))) { pollDelOk = true; break; } }
  ok('S111 镜像侧轮询感知手机删除并删除工作区文件', pollDelOk);
  // 工作区改 → 镜像：watcher 自动防抖（twoWay 900ms）或手动同步
  write(path.join(tenth, 'ws-auto.txt'), 'auto-w');
  saveCb(); // 触发 onDidSaveTextDocument → schedule（2s 内）
  let autoOk = false;
  for (let i = 0; i < 25; i++) { await sleep(150); if (fs.existsSync(path.join(tenthMir, 'ws-auto.txt')) && read(path.join(tenthMir, 'ws-auto.txt')) === 'auto-w') { autoOk = true; break; } }
  ok('S111 工作区保存触发短防抖自动双向同步（≤~3s 写到镜像）', autoOk);
  // 快照 helper
  const sn1 = await TX.mirrorSnapshot(tenthMir, ['node_modules', '.git']);
  ok('S111 轮询快照对比：无变化相等，新增/修改/删除可感知', TX.snapDiff(sn1, sn1) === false && (() => { const sn2 = new Map(sn1); sn2.set('f:extra.txt', '1:1'); return TX.snapDiff(sn1, sn2); })() && TX.snapDiff(new Map(), sn1) === true);

  // ============ v0.10.1：默认手动同步（仅启动自动一次；之后点状态栏/面板按钮/命令才同步） ============
  // S113 autoSync 默认 false：启动仍自动校验+双向同步一次；之后镜像/工作区改动静置都不自动同步；手动入口才同步
  delete configStore['autoSync']; configStore['twoWay'] = true; configStore['pollMs'] = 500;
  const manual = path.join(HOME, 'projects', 'manual');
  const manualMir = path.join(SHARED, 'CodeMirror', 'manual');
  write(path.join(manual, 'a.txt'), 'base');
  write(path.join(manual, 'm.txt'), 'm-base');
  write(path.join(manual, 'w.txt'), 'w-base');
  write(path.join(manual, 'pdel.txt'), 'pdel');
  write(path.join(manualMir, 'mir-b.txt'), 'mirror-base');
  setWs(manual);
  ext.deactivate();
  const prevLast113 = TX.getLastResult();
  ext.activate(newContext());
  ok('S113 package.json autoSync 默认 false + 描述为变更后自动（默认关）', pkg10.contributes.configuration.properties['termuxFileBridge.autoSync'].default === false && /默认关/.test(pkg10.contributes.configuration.properties['termuxFileBridge.autoSync'].description));
  ok('S113 默认 autoSync()=false 且不启动镜像轮询定时器', TX.autoSync() === false && TX.isMirrorPolling() === false);
  let w113 = 0;
  while (w113 < 7000 && !(TX.getLastResult() && TX.getLastResult() !== prevLast113 && TX.getLastResult().trigger === 'startup' && TX.getSyncProgress().phase === 'done')) { await sleep(100); w113 += 100; }
  const r113start = TX.getLastResult();
  ok('S113 启动自动校验+双向同步一次保留（自动握手：ws→mirror、mirror→ws）', !!r113start && r113start.trigger === 'startup' && r113start.firstHandshake === true && read(path.join(manualMir, 'a.txt')) === 'base' && read(path.join(manualMir, 'mir-b.txt')) === 'mirror-base' && read(path.join(manual, 'mir-b.txt')) === 'mirror-base' && read(path.join(manual, 'pdel.txt')) === 'pdel');
  ok('S113 启动校验进度条/面板照旧，面板页头 v0.12.3 且有明显「立即同步」按钮（#bSyncNow）', calls.progressCalls.some(o => o.location === 15 && String(o.title).includes('启动校验')) && TX.getSyncProgress().phase === 'done' && (() => { const sp = calls.panels.filter(p => p.id === 'termuxFileBridgeSync').pop(); return !!sp && sp.title.includes('v0.12.3') && sp.webview.html.includes('id="bSyncNow"') && sp.webview.html.includes('立即同步') && sp.webview.html.includes("type: 'syncNow'") && sp.webview.html.includes('同步中…'); })());
  const bar113 = calls.statusItems.filter(s => s.command === 'termuxFileBridge.syncNow').pop();
  ok('S113 状态栏 tooltip 明示「保存自动更新：关（手动点此同步）」', !!bar113 && String(bar113.tooltip).includes('双向同步') && String(bar113.tooltip).includes('保存自动更新：关（手动点此同步）') && String(bar113.tooltip).includes('点击 = 立即双向同步一次'));
  // 镜像侧改动（改/增/删）在 autoSync=false 下静置不自动同步（即使 pollMs=500 也没有轮询定时器）
  write(path.join(manualMir, 'm.txt'), 'm-phone');
  write(path.join(manualMir, 'pnew.txt'), 'from-phone');
  fs.unlinkSync(path.join(manualMir, 'pdel.txt'));
  await sleep(1700);
  ok('S113 镜像侧改/增/删静置 >1.5s（pollMs=500）不自动同步到工作区', read(path.join(manual, 'm.txt')) === 'm-base' && !fs.existsSync(path.join(manual, 'pnew.txt')) && fs.existsSync(path.join(manual, 'pdel.txt')) && TX.getLastResult() === r113start && TX.isMirrorPolling() === false);
  // 工作区侧改/增 + saveCb 触发防抖路径也不自动同步
  write(path.join(manual, 'w.txt'), 'w-ws');
  write(path.join(manual, 'wnew.txt'), 'from-ws');
  if (saveCb) saveCb({ fileName: path.join(manual, 'w.txt') });
  watcherCbs.change.forEach(cb => cb({ fsPath: path.join(manual, 'w.txt') }));
  await sleep(1600);
  ok('S113 工作区侧改/增 + 保存/监视器事件静置 >1.5s 不自动同步到镜像', read(path.join(manualMir, 'w.txt')) === 'w-base' && !fs.existsSync(path.join(manualMir, 'wnew.txt')) && TX.getLastResult() === r113start);
  // 手动入口 1：状态栏主按钮对应的命令 termuxFileBridge.syncNow（命令面板/设置菜单同效）
  await cmd('termuxFileBridge.syncNow');
  const r113manual = TX.getLastResult();
  ok('S113 点状态栏=执行 syncNow 命令后双向同步一次（镜像改/增/删回工作区 + 工作区改/增写镜像）', r113manual && r113manual.trigger === 'manual' && r113manual.conflicts === 0 && read(path.join(manual, 'm.txt')) === 'm-phone' && read(path.join(manual, 'pnew.txt')) === 'from-phone' && !fs.existsSync(path.join(manual, 'pdel.txt')) && read(path.join(manualMir, 'w.txt')) === 'w-ws' && read(path.join(manualMir, 'wnew.txt')) === 'from-ws');
  ok('S113 手动同步后仍不启动轮询/没有再自动触发（结果仍是本次 manual）', TX.isMirrorPolling() === false && TX.getLastResult() === r113manual && r113manual.trigger === 'manual');
  // 手动入口 2：同步进度面板里的「立即同步」按钮（webview postMessage {type:'syncNow'}）
  write(path.join(manualMir, 'm.txt'), 'm-phone-2');
  await sleep(1200);
  const r113beforeBtn = TX.getLastResult();
  ok('S113 手动同步完成后镜像再次修改不会自动回传', read(path.join(manual, 'm.txt')) === 'm-phone' && r113beforeBtn === r113manual);
  const sp113 = calls.panels.filter(p => p.id === 'termuxFileBridgeSync').pop();
  sp113._msgCb({ type: 'syncNow' });
  let w113btn = 0; while (w113btn < 3500 && read(path.join(manual, 'm.txt')) !== 'm-phone-2') { await sleep(100); w113btn += 100; }
  ok('S113 点同步面板「立即同步」按钮（syncNow 消息）触发一次手动双向同步', read(path.join(manual, 'm.txt')) === 'm-phone-2' && TX.getLastResult() !== r113beforeBtn && TX.getLastResult().trigger === 'manual' && TX.isMirrorPolling() === false);
  // 手动入口 3：「文件桥·同步进度」命令仍可打开面板
  const rev113Before = calls.reveals;
  await cmd('termuxFileBridge.showSyncProgress');
  ok('S113 命令面板「查看同步记录/进度」仍打开/复用面板', calls.reveals > rev113Before);
  // S113b 设置页直接改 autoSync=true/false（不重载）：监听 onDidChangeConfiguration 即时启停轮询并刷新 tooltip
  configStore['autoSync'] = true;
  cfgCbs.slice(-1).forEach(cb => cb({ affectsConfiguration: k => k === 'termuxFileBridge.autoSync' }));
  await sleep(50);
  const bar113b = calls.statusItems.filter(s => s.command === 'termuxFileBridge.syncNow').pop();
  ok('S113b 设置项直接改为 autoSync=true 即时启动轮询并刷新 tooltip（无需重载）', TX.autoSync() === true && TX.isMirrorPolling() === true && String(bar113b.tooltip).includes('保存自动更新：开（保存/镜像变动自动同步）'));
  configStore['autoSync'] = false;
  cfgCbs.slice(-1).forEach(cb => cb({ affectsConfiguration: k => k === 'termuxFileBridge.autoSync' }));
  await sleep(50);
  const bar113b2 = calls.statusItems.filter(s => s.command === 'termuxFileBridge.syncNow').pop();
  ok('S113b 设置项改回 autoSync=false 即时停止轮询并刷新 tooltip', TX.autoSync() === false && TX.isMirrorPolling() === false && String(bar113b2.tooltip).includes('保存自动更新：关（手动点此同步）'));

  // S114 重新开启 autoSync=true：恢复旧的自动同步（轮询 + 保存防抖）；再关掉立即停止轮询、回到手动
  await cmd('termuxFileBridge.toggleAutoSync');
  const bar114 = calls.statusItems.filter(s => s.command === 'termuxFileBridge.syncNow').pop();
  ok('S114 开关 autoSync=true 后启动镜像轮询定时器，tooltip 变为「保存自动更新：开」', TX.autoSync() === true && TX.isMirrorPolling() === true && String(bar114.tooltip).includes('保存自动更新：开（保存/镜像变动自动同步）'));
  write(path.join(manualMir, 'auto-m.txt'), 'auto-from-phone');
  let w114m = 0; while (w114m < 4000 && !(fs.existsSync(path.join(manual, 'auto-m.txt')) && read(path.join(manual, 'auto-m.txt')) === 'auto-from-phone')) { await sleep(150); w114m += 150; }
  ok('S114 开启 autoSync 后镜像侧轮询自动回传（≤~4s，pollMs=500，trigger=auto）', read(path.join(manual, 'auto-m.txt')) === 'auto-from-phone' && TX.getLastResult().trigger === 'auto');
  let w114idle = 0; while (w114idle < 3000 && TX.getSyncProgress().running) { await sleep(100); w114idle += 100; }
  write(path.join(manual, 'auto-w.txt'), 'auto-from-ws');
  if (saveCb) saveCb({ fileName: path.join(manual, 'auto-w.txt') });
  let w114w = 0; while (w114w < 4000 && !(fs.existsSync(path.join(manualMir, 'auto-w.txt')) && read(path.join(manualMir, 'auto-w.txt')) === 'auto-from-ws')) { await sleep(150); w114w += 150; }
  ok('S114 开启 autoSync 后工作区保存防抖自动同步到镜像（≤~4s）', read(path.join(manualMir, 'auto-w.txt')) === 'auto-from-ws');
  let w114idle2 = 0; while (w114idle2 < 3000 && TX.getSyncProgress().running) { await sleep(100); w114idle2 += 100; }
  await sleep(1300); // 等轮询把自触发写入吸收进快照（ignoringUntil 1000ms + pollMs 500），避免关闭瞬间恰有补跑
  await cmd('termuxFileBridge.toggleAutoSync');
  const bar114b = calls.statusItems.filter(s => s.command === 'termuxFileBridge.syncNow').pop();
  ok('S114 再关闭 autoSync=false：轮询定时器停止，tooltip 回到「保存自动更新：关（手动点此同步）」', TX.autoSync() === false && TX.isMirrorPolling() === false && String(bar114b.tooltip).includes('保存自动更新：关（手动点此同步）'));
  const r114off = TX.getLastResult();
  write(path.join(manualMir, 'auto-m.txt'), 'after-off');
  await sleep(1600);
  ok('S114 关闭后镜像再改不自动回传（静置 >1.5s）', read(path.join(manual, 'auto-m.txt')) === 'auto-from-phone' && TX.getLastResult() === r114off && TX.isMirrorPolling() === false);

  // S112 文档/打包/状态版本与升级说明
  ok('S112 版本 0.12.3：README/build_vsix.py/package.json 同步', pkg10.version === '0.12.3' && rd10.startsWith('# Termux 文件桥（termux-file-bridge）v0.12.3') && rd10.includes('termux-file-bridge-0.12.3.vsix') && bv10.includes('termux-file-bridge-0.12.3.vsix') && bv10.includes('Version="0.12.3"') && pkg10.description.includes('v0.12.3'));
  ok('S112 README 写明双向同步契约、启动校验进度条/面板、twoWay=false 退回与已知局限', ['双向同步','twoWay','sync-state','conflicts','启动自动校验','withProgress','文件桥·同步进度','查看同步记录/进度','twoWay=false','已知局限（v0.12.3）','首次升级握手','pollMs','conflictPolicy'].every(k => rd10.includes(k)) && !rd10.includes('只出不进。**') );
  ok('S112 代码含进度面板/轮询/基线纯函数与 twoWay 判定（静态）', extSrc10.includes('function runTwoWaySync') && extSrc10.includes('syncPanelHtml') && extSrc10.includes('mirrorPollTick') && extSrc10.includes('startupAutoValidate') && extSrc10.includes('withProgress') && extSrc10.includes("trigger: 'startup'") && extSrc10.includes('saveBaseline') && extSrc10.includes('backupConflict') && extSrc10.includes("cfg().get('twoWay', true)") && !extSrc10.includes('showInputBox'));
  // S115 v0.10.1 文档/静态：默认手动同步说明、面板按钮、轮询只在 autoSync 开启时运行
  ok('S115 README 写明 v0.10.1 默认手动同步：仅启动一次、按钮/命令手动、tooltip 文案与 autoSync=false', ['零点零零一、v0.10.1','默认手动同步优先','仅启动时自动一次','立即同步','保存自动更新：关（手动点此同步）','#bSyncNow','`termuxFileBridge.autoSync` 默认改为 `false`','不启动轮询定时器','想恢复自动同步'].every(k => rd10.includes(k)));
  ok('S115 代码静态：autoSync 默认 false / 轮询门控 / 面板立即同步按钮与消息 / tooltip / 开关启停轮询', extSrc10.includes("cfg().get('autoSync', false)") && extSrc10.includes("if (!autoSync() || !twoWayOn()) { stopMirrorPolling(); return; }") && extSrc10.includes('id="bSyncNow"') && extSrc10.includes("m.type === 'syncNow'") && extSrc10.includes('保存自动更新：${autoSync() ?') && extSrc10.includes('if (autoSync()) startMirrorPolling(); else stopMirrorPolling();') && !extSrc10.includes('showInputBox'));
  ok('S115 build_vsix.py 0.12.3 描述写明默认手动同步/结构化模型编辑器 + README 文档与断言计数同步', bv10.includes('v0.10.1 起默认手动同步') && bv10.includes('v0.10.2 AI 自定义供应商弹层结构化模型编辑器') && bv10.includes('Version="0.12.3"') && rd10.includes('当前 629 项断言') && ['零点零零二、v0.10.2','结构化模型编辑器','32k / 64k / 128k / 200k / 256k / 512k / 1000k / 2000k','关(off) / 低(low) / 中(medium) / 高(high)','1 分钟（60000 ms）','自定义…'].every(k => rd10.includes(k)));

  // ============ v0.10.2：AI 自定义供应商弹层结构化模型编辑器（点选，不再手输 spec） ============
  // S116 弹层 HTML/前端纯函数：模型行模板、上下文 select/自定义、思考 radio、最大输出 select、超时 select、增删按钮
  const htmlAi102 = panelOf('termuxFileBridgeAi').webview.html;
  ok('S116 AI 弹层 HTML 含结构化模型编辑器（卡片/名称/上下文下拉+自定义/思考单选/最大输出下拉+自定义/超时下拉/添加删除模型）',
    htmlAi102.includes("const AI_CTX_OPTS = [32, 64, 128, 200, 256, 512, 1000, 2000]")
    && htmlAi102.includes('ctxSel') && htmlAi102.includes('ctxCustom') && htmlAi102.includes("'__custom__'")
    && htmlAi102.includes('thinkRow') && htmlAi102.includes('thinkOpt') && htmlAi102.includes("type = 'radio'")
    && htmlAi102.includes("const AI_THINK_OPTS = [{ v: 'off', t: '关' }, { v: 'low', t: '低' }, { v: 'medium', t: '中' }, { v: 'high', t: '高' }]")
    && htmlAi102.includes('maxSel') && htmlAi102.includes('maxCustom')
    && ['4000', '8000', '16000', '32000', '64000', '128000'].every(v => htmlAi102.includes('v: ' + v))
    && ['60000', '300000', '600000', '1200000'].every(v => htmlAi102.includes("v: '" + v + "'"))
    && htmlAi102.includes("key: 'timeoutMs', type: 'select'")
    && htmlAi102.includes('function addModelCard(') && htmlAi102.includes('function collectModels()') && htmlAi102.includes("id = 'bAddModel'")
    && htmlAi102.includes('＋ 添加模型') && htmlAi102.includes('删除该模型') && htmlAi102.includes('mdlCard') && htmlAi102.includes('mdlDel')
    && !htmlAi102.includes('模型列表：名称:上下文k'));
  ok('S116 弹层可滚动且确定/取消按钮始终可点（max-height + 内部 overflow-y:auto + 按钮 sticky/不收缩）',
    htmlAi102.includes('max-height:calc(100vh - 16px)') && htmlAi102.includes('max-height:calc(100dvh - 16px)')
    && htmlAi102.includes('overflow-y:auto') && htmlAi102.includes('-webkit-overflow-scrolling:touch')
    && htmlAi102.includes('position:sticky') && htmlAi102.includes('#ovBtns{') && htmlAi102.includes('flex:0 0 auto'));
  const fldSrc102 = htmlAi102.slice(htmlAi102.indexOf('const AI_CTX_OPTS'), htmlAi102.indexOf('function renumberModels('));
  const AIF102 = new Function(fldSrc102 + '; return { aiFields: aiFields, aiDefaultModel: aiDefaultModel, AI_CTX_OPTS: AI_CTX_OPTS, AI_OUT_OPTS: AI_OUT_OPTS, AI_THINK_OPTS: AI_THINK_OPTS, AI_TIMEOUT_OPTS: AI_TIMEOUT_OPTS };')();
  const dm102 = AIF102.aiDefaultModel();
  const fsNewC = AIF102.aiFields('claude', null);
  const fmNew = fsNewC.find(f => f.key === 'models'); const ftNew = fsNewC.find(f => f.key === 'timeoutMs');
  ok('S116 新行默认值 200k / 中(medium) / 32000，新供应商默认 1 个模型，超时下拉默认 10 分钟=600000',
    dm102.name === '' && dm102.contextK === 200 && dm102.thinking === 'medium' && dm102.maxOutput === 32000
    && fmNew && fmNew.type === 'models' && fmNew.models.length === 1 && fmNew.models[0].contextK === 200 && fmNew.models[0].thinking === 'medium' && fmNew.models[0].maxOutput === 32000
    && ftNew && ftNew.type === 'select' && ftNew.value === '600000' && ['60000','300000','600000','1200000'].every(v => ftNew.options.some(o => o && o.v === v)));
  ok('S116 三应用（claude/codex/gemini）添加都用模型编辑器+超时下拉；Codex 保留 wire_api select',
    ['claude', 'codex', 'gemini'].every(app => { const fs = AIF102.aiFields(app, null); return fs.some(f => f.key === 'models' && f.type === 'models') && fs.some(f => f.key === 'timeoutMs' && f.type === 'select'); })
    && AIF102.aiFields('codex', null).some(f => f.key === 'wireApi' && f.type === 'select') && !AIF102.aiFields('claude', null).some(f => f.key === 'wireApi'));
  const editIn102 = { name: 'EditCo', base: 'https://e.example.com/anthropic', models: [
    { name: 'e-pro', contextK: 256, thinking: 'high', maxOutput: 64000 },
    { name: 'e-flash', contextK: 1000, thinking: 'off', maxOutput: 16000 } ], timeoutMs: 1200000 };
  const fsEdit102 = AIF102.aiFields('claude', editIn102);
  const fmEdit102 = fsEdit102.find(f => f.key === 'models'); const ftEdit102 = fsEdit102.find(f => f.key === 'timeoutMs');
  const fsPreset102 = AIF102.aiFields('codex', { name: 'GPT', base: 'https://x/v1', wireApi: 'responses', models: [{ name: 'gpt-5', contextK: 272, thinking: 'high', maxOutput: 0 }], timeoutMs: 450000 });
  const fmPreset102 = fsPreset102.find(f => f.key === 'models'); const ftPreset102 = fsPreset102.find(f => f.key === 'timeoutMs');
  ok('S116 编辑预填：已有 models 逐项预填（含 256k/1000k、high/off、64k）；非标准上下文 272/最大输出 0 归一化 32000/超时 450000 保留不丢',
    fmEdit102.models.length === 2 && fmEdit102.models[0].name === 'e-pro' && fmEdit102.models[0].contextK === 256 && fmEdit102.models[0].thinking === 'high' && fmEdit102.models[0].maxOutput === 64000
    && fmEdit102.models[1].name === 'e-flash' && fmEdit102.models[1].contextK === 1000 && fmEdit102.models[1].thinking === 'off' && fmEdit102.models[1].maxOutput === 16000
    && ftEdit102.value === '1200000'
    && fmPreset102.models[0].contextK === 272 && fmPreset102.models[0].maxOutput === 32000 && ftPreset102.value === '450000' && ftPreset102.options.some(o => o.v === '450000'));
  const valSrc102 = htmlAi102.slice(htmlAi102.indexOf('function validateModelsUi('), htmlAi102.indexOf('function ovVals('));
  const V102 = new Function(valSrc102 + '; return validateModelsUi;')();
  const vmGood102 = { name: 'm1', contextK: 256, thinking: 'high', maxOutput: 64000 };
  ok('S116 前端校验错误分支：空列表/空名/空白/重名/上下文非数字或≤0/思考非法/最大输出≤0 均有中文报错；冒号模型名允许',
    V102([vmGood102]) === ''
    && V102([]).includes('至少保留 1 个模型')
    && V102([{ ...vmGood102, name: '' }]).includes('模型名称不能为空')
    && V102([{ ...vmGood102, name: 'bad name' }]).includes('模型名称不能包含空白字符')
    && V102([{ ...vmGood102, name: 'bad\tname' }]).includes('模型名称不能包含空白字符')
    && V102([{ ...vmGood102, name: 'bad:name' }]) === ''
    && V102([{ ...vmGood102, name: 'qwen3:32b' }]) === ''
    && V102([{ ...vmGood102, name: 'deepseek-r1:free' }]) === ''
    && V102([{ ...vmGood102, name: 'dup' }, { ...vmGood102, name: 'dup' }]).includes('模型名称重复')
    && V102([{ ...vmGood102, contextK: 'abc' }]).includes('上下文长度需为大于 0 的数字')
    && V102([{ ...vmGood102, contextK: 0 }]).includes('上下文长度需为大于 0 的数字')
    && V102([{ ...vmGood102, thinking: 'ultra' }]).includes('思考强度只能是 off / low / medium / high')
    && V102([{ ...vmGood102, maxOutput: 0 }]).includes('最大输出需为大于 0 的数字')
    && V102([{ ...vmGood102, maxOutput: 'abc' }]).includes('最大输出需为大于 0 的数字'));
  ok('S116 前端回车/单选防误提交 + 至少保留 1 个模型（末行删除禁用）静态逻辑存在',
    htmlAi102.includes("if (t.type === 'radio') return;") && htmlAi102.includes("if (e.key === 'Enter') { e.preventDefault(); ovSubmit(); }")
    && htmlAi102.includes('cards.length <= 1') && htmlAi102.includes('d.disabled = last') && htmlAi102.includes('至少保留 1 个模型'));

  // S117 服务端：结构化数组解析/校验（old spec 字符串仍兼容）
  const structBase117 = { name: 'StructCo', base: 'https://struct.example.com/anthropic', timeoutMs: '300000' };
  const errStruct117 = async fields => {
    const e0 = errPosts().length; const n0 = calls.webviewPosts.length;
    await sendTo('termuxFileBridgeAi', { type: 'op', op: 'addCustom', app: 'claude', fields: fields });
    return errPosts().length === e0 + 1 && !calls.webviewPosts.slice(n0).some(p => p.type === 'ovClose');
  };
  const nameBad117 = await errStruct117({ ...structBase117, models: [{ name: '', contextK: 200, thinking: 'medium', maxOutput: 32000 }] })
    && await errStruct117({ ...structBase117, models: [{ name: 'bad name', contextK: 200, thinking: 'medium', maxOutput: 32000 }] })
    && await errStruct117({ ...structBase117, models: [{ name: 'bad\nname', contextK: 200, thinking: 'medium', maxOutput: 32000 }] })
    && await errStruct117({ ...structBase117, models: [{ name: 'dup', contextK: 200, thinking: 'medium', maxOutput: 32000 }, { name: 'dup', contextK: 128, thinking: 'low', maxOutput: 16000 }] });
  ok('S117 服务端结构化校验（名称）：空名/含空白（空格/换行）/重名均报错且不关弹层、不落库', nameBad117 && !lastPost('aiState').providers.some(p => p.name === 'StructCo'));
  const numBad117 = await errStruct117({ ...structBase117, models: [{ name: 'm', contextK: 'abc', thinking: 'medium', maxOutput: 32000 }] })
    && await errStruct117({ ...structBase117, models: [{ name: 'm', contextK: 0, thinking: 'medium', maxOutput: 32000 }] })
    && await errStruct117({ ...structBase117, models: [{ name: 'm', contextK: 128, thinking: 'medium', maxOutput: 0 }] })
    && await errStruct117({ ...structBase117, models: [{ name: 'm', contextK: 128, thinking: 'medium', maxOutput: 'abc' }] });
  ok('S117 服务端结构化校验（数值）：上下文非数字或≤0 / 最大输出≤0 或非数字均报错且不关弹层', numBad117);
  const miscBad117 = await errStruct117({ ...structBase117, models: [] })
    && await errStruct117({ ...structBase117, models: [{ name: 'm', contextK: 128, thinking: 'ultra', maxOutput: 32000 }] })
    && await errStruct117({ ...structBase117, models: [{ name: 'm', contextK: 128, thinking: 'medium', maxOutput: 32000 }], timeoutMs: 'abc' })
    && await errStruct117({ ...structBase117, models: [{ name: 'm', contextK: 128, thinking: 'medium', maxOutput: 32000 }], timeoutMs: '500' });
  const lastErrMsg117 = String(lastPost('error').msg);
  ok('S117 服务端结构化校验（其他）：模型数为 0 / 思考强度非法 / 超时非数字或<1000 均报错', miscBad117 && lastErrMsg117.includes('超时'));
  const nAdd117 = calls.webviewPosts.length;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'addCustom', app: 'claude', fields: { ...structBase117, models: [
    { name: 's-pro', contextK: '256', thinking: 'HIGH', maxOutput: '64000' },
    { name: 'qwen3:32b', contextK: 64, thinking: 'off', maxOutput: 8000 } ] } });
  const sc117 = lastPost('aiState').providers.find(p => p.name === 'StructCo');
  ok('S117 结构化数组添加成功：Provider.models 为 [{name,contextK,thinking,maxOutput}] 数值化、思考归一化、冒号模型名保留、timeoutMs=300000、ovClose+toast',
    !!sc117 && sc117.custom === true && sc117.models.length === 2 && JSON.stringify(sc117.models) === JSON.stringify([
      { name: 's-pro', contextK: 256, thinking: 'high', maxOutput: 64000 }, { name: 'qwen3:32b', contextK: 64, thinking: 'off', maxOutput: 8000 } ])
    && sc117.timeoutMs === 300000 && sc117.category === '自定义'
    && calls.webviewPosts.slice(nAdd117).some(p => p.type === 'ovClose') && calls.webviewPosts.slice(nAdd117).some(p => p.type === 'toast' && String(p.msg).includes('已添加自定义供应商')));
  const e117edit = errPosts().length;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'edit', app: 'claude', id: sc117.id, fields: { name: 'StructCo', base: 'https://struct.example.com/anthropic', models: [{ name: 's-pro2', contextK: 512, thinking: 'low', maxOutput: 128000 }], timeoutMs: '1200000' } });
  const se117 = lastPost('aiState').providers.find(p => p.id === sc117.id);
  ok('S117 结构化数组编辑成功：models 更新、timeoutMs=1200000 仍写入 aiCustom、ovClose', !!se117 && se117.models.length === 1 && se117.models[0].name === 's-pro2' && se117.models[0].contextK === 512 && se117.models[0].thinking === 'low' && se117.models[0].maxOutput === 128000 && se117.timeoutMs === 1200000 && calls.webviewPosts.slice(-6).some(p => p.type === 'ovClose'));
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'addCustom', app: 'claude', fields: { name: 'LegacyCo', base: 'https://legacy.example.com/anthropic', models: 'l1:128:low:16000, l2:64:off:8000', timeoutMs: '60000' } });
  const lc117 = lastPost('aiState').providers.find(p => p.name === 'LegacyCo');
  ok('S117 旧 spec 字符串兼容仍可用：逗号分隔 名称:上下文k:思考:最大输出 正常解析入数组', !!lc117 && lc117.models.length === 2 && lc117.models[0].name === 'l1' && lc117.models[0].contextK === 128 && lc117.models[0].thinking === 'low' && lc117.models[0].maxOutput === 16000 && lc117.timeoutMs === 60000);


  // ============ v0.12.3：去状态栏 ⚡ + SSH 与 GitHub/Gitee 三主按钮 + 设置账户 + Gitee 远程/克隆 ============

  // S118 状态栏仅 4 个文件桥图标、无 aiBar；AI 面板入口仍在设置菜单/命令
  const fbCmds118 = new Set(['termuxFileBridge.syncNow', 'termuxFileBridge.openSettings', 'termuxFileBridge.openGitPanel', 'termuxFileBridge.openFolderPicker']);
  ok('S118 状态栏仅 4 个文件桥图标（云同步/设置/Git/📂），无 $(zap)/openAiPanel 状态栏项，AI 命令仍在命令面板',
    !calls.statusItems.some(s => s.command === 'termuxFileBridge.openAiPanel' || String(s.text || '').includes('$(zap)'))
    && !!(calls.statusItems.find(s => s.command === 'termuxFileBridge.syncNow'))
    && !!(calls.statusItems.find(s => s.command === 'termuxFileBridge.openSettings'))
    && !!(calls.statusItems.find(s => s.command === 'termuxFileBridge.openGitPanel'))
    && !!(calls.statusItems.find(s => s.command === 'termuxFileBridge.openFolderPicker'))
    && [...fbCmds118].every(c => typeof registered.get(c) === 'function')
    && ['termuxFileBridge.openAiPanel', 'termuxFileBridge.openAiClaude', 'termuxFileBridge.openAiCodex', 'termuxFileBridge.openAiGemini', 'termuxFileBridge.quickSwitchAi'].every(c => typeof registered.get(c) === 'function')
    && !extSrc03.includes("'打开 AI 模型切换面板（三应用）', 'termuxFileBridge.openAiPanel'")
    && extSrc03.includes("reg('termuxFileBridge.openAiPanel'")
    && !/aiBar\.show\(/.test(extSrc03));

  // S119 SSH 双平台解析 / 文案 / 443 回退 / Gitee URL 与前端拼装 / 弹层结构
  const giteeAuth1 = T03.parseSshAuth('Welcome to Gitee.com, gitee_user!\n');
  const giteeAuth2 = T03.parseSshAuth('Hi gitee_user! You\'ve successfully authenticated, but Gitee.com does not provide shell access.');
  ok('S119 Gitee SSH 输出解析：Hi xxx! 与 Welcome to Gitee.com, xxx! 都归一化为已认证用户',
    giteeAuth1.ok === true && giteeAuth1.greeting === 'Hi gitee_user!' && giteeAuth2.ok === true && giteeAuth2.greeting === 'Hi gitee_user!'
    && T03.sshAuthUser('Welcome to Gitee.com, gitee_user!') === 'gitee_user' && T03.sshAuthUser('Hi github_one!') === 'github_one'
    && T03.sshAuthUser('\x1b[36;01mHi gitee_color!\x1b[0m') === 'gitee_color'
    && T03.parseSshAuth('Hi \x1b[36;01mgitee_color(@uid)\x1b[0m!\n').greeting === 'Hi gitee_color(@uid)!'
    && T03.formatSshProbeLine('gitee', { ok: true, greeting: 'Hi \x1b[36;01mgitee_color(@uid)\x1b[0m!' }) === 'Gitee：已认证为 gitee_color(@uid)'
    && T03.parseSshAuth('git@gitee.com: Permission denied (publickey).').ok === false);
  ok('S119 formatSshProbeLine：GitHub/Gitee 成功行、经 443 标注、失败中文原因',
    T03.formatSshProbeLine('github', { ok: true, greeting: 'Hi Alice!', ms: 123 }) === 'GitHub：已认证为 Alice（123 ms）'
    && T03.formatSshProbeLine('github', { ok: true, greeting: 'Hi Alice!', ms: 88, via443: true }) === 'GitHub：已认证为 Alice（88 ms）（经 443 端口）成功'
    && T03.formatSshProbeLine('gitee', { ok: true, greeting: 'Hi bob!' }) === 'Gitee：已认证为 bob'
    && T03.formatSshProbeLine('gitee', { ok: true, greeting: 'Welcome to Gitee.com, bob!' }) === 'Gitee：已认证为 bob'
    && T03.formatSshProbeLine('github', { ok: false, msg: '连接超时', detail: 'timed out' }) === 'GitHub：连接失败：连接超时｜timed out'
    && T03.formatSshProbeLine('gitee', { ok: false, msg: '认证失败（publickey）', detail: 'Permission denied (publickey)' }).includes('Gitee：连接失败：')
    && extSrc03.includes("sshShouldFallback443(r)") && extSrc03.includes("ssh.github.com") && extSrc03.includes('via443: true') && extSrc03.includes('sshSet443(true)'));
  ok('S119 sshShouldFallback443：超时/连接被拒/网络不可达 true；publickey/hostkey 认证类 false',
    T03.sshShouldFallback443({ timeout: true }) === true
    && T03.sshShouldFallback443({ errText: 'ssh: connect to host github.com port 22: Connection refused' }) === true
    && T03.sshShouldFallback443({ errText: 'ssh: connect to host github.com port 22: Connection timed out' }) === true
    && T03.sshShouldFallback443({ errText: 'ssh: connect to host github.com port 22: No route to host' }) === true
    && T03.sshShouldFallback443({ errText: 'git@github.com: Permission denied (publickey).' }) === false
    && T03.sshShouldFallback443({ errText: 'Host key verification failed.' }) === false
    && T03.sshShouldFallback443({ errText: 'Authentication failed for user' }) === false);
  ok('S119 Gitee URL 转换/平台识别/平台+协议拼装，GitHub 旧行为不回归',
    T03.remotePlatformFromUrl('git@gitee.com:o/r.git') === 'gitee'
    && T03.remotePlatformFromUrl('https://gitee.com/o/r') === 'gitee'
    && T03.remotePlatformFromUrl('https://github.com/o/r') === 'github'
    && T03.platformHost('gitee') === 'gitee.com' && T03.platformHost('github') === 'github.com'
    && T03.giteeHttpsToSsh('https://gitee.com/o/r.git') === 'git@gitee.com:o/r.git'
    && T03.giteeSshToHttps('git@gitee.com:o/r.git') === 'https://gitee.com/o/r.git'
    && T03.isGiteeHttpsUrl('https://gitee.com/o/r.git') && T03.isGiteeSshUrl('git@gitee.com:o/r.git')
    && !T03.isGiteeHttpsUrl('https://github.com/o/r.git') && !T03.isGiteeSshUrl('git@github.com:o/r.git')
    && JSON.stringify(T03.extractGiteeRepo('https://gitee.com/o/r.git')) === JSON.stringify({ owner: 'o', repo: 'r' })
    && JSON.stringify(T03.extractRepoFor('someone/proj', 'gitee')) === JSON.stringify({ owner: 'someone', repo: 'proj', platform: 'gitee' })
    && T03.normalizeGitUrl('someone/proj', 'ssh', 'gitee') === 'git@gitee.com:someone/proj.git'
    && T03.normalizeGitUrl('someone/proj', 'https', 'gitee') === 'https://gitee.com/someone/proj.git'
    && T03.normalizeGitUrl('https://gitee.com/someone/proj.git', 'ssh', 'github') === 'git@gitee.com:someone/proj.git'
    && T03.normalizeGitUrl('https://github.com/someone/proj.git', 'ssh', 'gitee') === 'git@github.com:someone/proj.git'
    && T03.normalizeGitUrl('someone/proj', 'ssh', 'github') === 'git@github.com:someone/proj.git'
    && T03.githubHttpsToSsh('https://github.com/o/r.git') === 'git@github.com:o/r.git');
  const repoJs119 = htmlGit03.slice(htmlGit03.indexOf('function repoExtract(raw, platform){'), htmlGit03.indexOf('function updateGhTip(){'));
  const RF119 = new Function(repoJs119 + '; return { repoExtract: repoExtract, repoBuild: repoBuild, repoAutoConvert: repoAutoConvert };')();
  ok('S119 前端 repoExtract/repoBuild/repoAutoConvert：Gitee 简写按平台+协议拼、完整 URL 主机优先、非托管原样返回',
    RF119.repoAutoConvert('guser/grepo', 'ssh', 'gitee') === 'git@gitee.com:guser/grepo.git'
    && RF119.repoAutoConvert('guser/grepo', 'https', 'gitee') === 'https://gitee.com/guser/grepo.git'
    && RF119.repoAutoConvert('guser/grepo', 'ssh', 'github') === 'git@github.com:guser/grepo.git'
    && RF119.repoAutoConvert('https://gitee.com/guser/grepo.git', 'ssh', 'github') === 'git@gitee.com:guser/grepo.git'
    && RF119.repoAutoConvert('https://github.com/a/b.git', 'https', 'gitee') === 'https://github.com/a/b.git'
    && RF119.repoAutoConvert('https://gitlab.com/a/b.git', 'ssh', 'github') === 'https://gitlab.com/a/b.git'
    && RF119.repoBuild({ owner: 'o', repo: 'r', platform: 'gitee' }, 'ssh', 'github') === 'git@gitee.com:o/r.git');
  ok('S119 Git 面板设置账户弹层结构：作用范围 global/local 单选、预填生效值、非仓库禁用本项目与提示文案',
    ['设置账户（Git 提交身份）', '作用范围', "key: 'scope', type: 'radio'", "v: 'global'", "v: 'local'", '全局', '本项目',
     'git config --global，本机所有仓库', 'git config --local，仅当前仓库', '当前仓库不是 Git 仓库，不可用',
     '提交到 GitHub / Gitee 都用这个作者身份', "scope: vals.scope || 'global'", 'disabled: !isRepo',
     'const defScope = (isRepo && (l.name || l.email)) ? \'local\' : \'global\';',
     'value: id.name || l.name || g.name || \'\'', 'value: id.email || l.email || g.email || \'\'',
     "hasEd ? '复制公钥' : '生成密钥并复制'", 'gIdentLocal'].every(x => htmlGit03.includes(x))
    && htmlGit03.includes('全局身份：') && htmlGit03.includes('本项目身份：') && htmlGit03.includes('当前工作区不是 Git 仓库（仅可用全局身份）')
    && htmlGit03.includes('gitIdentitySet') && extSrc03.includes("m.type === 'gitIdentitySet'"));

  // S120 生成密钥并复制：已有分支 / 无密钥分支 / 面板消息
  const oldHome120 = process.env.HOME;
  try {
    const hHas = fs.mkdtempSync(path.join(ROOT, 'v103-has-'));
    process.env.HOME = hHas;
    fs.mkdirSync(path.join(hHas, '.ssh'), { recursive: true });
    const priv120 = 'ED25519-PRIVATE-KEY-NOT-LEAK\n';
    const pub120 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIV103TESTKEY test@phone\n';
    write(path.join(hHas, '.ssh', 'id_ed25519'), priv120);
    write(path.join(hHas, '.ssh', 'id_ed25519.pub'), pub120);
    calls.clipboard = null;
    const rHas120 = await T03.sshGenerateAndCopy();
    ok('S120 已有密钥：不覆盖私钥，直接复制公钥并提示「密钥已存在，已复制公钥」',
      rHas120.ok === true && rHas120.generated === false && rHas120.copied === true && rHas120.msg === '密钥已存在，已复制公钥'
      && calls.clipboard === pub120.trim() && read(path.join(hHas, '.ssh', 'id_ed25519')) === priv120
      && !String(calls.clipboard).includes('PRIVATE'));

    const hNo = fs.mkdtempSync(path.join(ROOT, 'v103-gen-'));
    process.env.HOME = hNo;
    calls.clipboard = null;
    const rNo120 = await T03.sshGenerateAndCopy();
    const pubNo120 = read(path.join(hNo, '.ssh', 'id_ed25519.pub')).trim();
    ok('S120 无密钥：一键生成 ed25519 后立刻复制公钥并提示粘贴到 GitHub / Gitee',
      rNo120.ok === true && rNo120.generated === true && rNo120.copied === true
      && rNo120.msg === '已生成并复制公钥，请粘贴到 GitHub / Gitee 的 SSH 公钥设置页'
      && calls.clipboard === pubNo120 && pubNo120.startsWith('ssh-ed25519 ') && fs.existsSync(path.join(hNo, '.ssh', 'id_ed25519')));
    const rNoAgain120 = await T03.sshGenerateAndCopy();
    ok('S120 生成后再次点击：走已有分支不覆盖，仍返回「密钥已存在，已复制公钥」',
      rNoAgain120.ok === true && rNoAgain120.generated === false && rNoAgain120.msg === '密钥已存在，已复制公钥' && calls.clipboard === pubNo120);

    process.env.HOME = hHas; calls.clipboard = null;
    const n120 = calls.webviewPosts.length;
    await sendTo('termuxFileBridgeGit', { type: 'sshGenCopy' });
    const toast120 = calls.webviewPosts.slice(n120).filter(p => p.type === 'toast').pop();
    ok('S120 面板消息 sshGenCopy：已有密钥时复制公钥并 toast「密钥已存在，已复制公钥」，随后刷新 gitState',
      !!toast120 && toast120.msg === '密钥已存在，已复制公钥' && calls.clipboard === pub120.trim()
      && calls.webviewPosts.slice(n120).some(p => p.type === 'gitState')
      && extSrc03.includes("m.type === 'sshGenCopy'") && extSrc03.includes('sshGenerateAndCopy()'));
  } finally { process.env.HOME = oldHome120; }

  // S121 设置账户：读取/写入 global 与 local、校验、非仓库禁用；Gitee 远程改地址/提示
  const oldHome121 = process.env.HOME;
  try {
    const hId = fs.mkdtempSync(path.join(ROOT, 'v103-id-'));
    process.env.HOME = hId;
    const repoId = path.join(hId, 'repo');
    fs.mkdirSync(repoId, { recursive: true });
    execSync(`git -C "${repoId}" init -q`);
    const nonRepo = path.join(hId, 'plain'); fs.mkdirSync(nonRepo, { recursive: true });
    const gW = await T03.gitSetIdentity('GlobalOne', 'g1@example.com', 'global');
    const lNoRoot = await T03.gitSetIdentity('X', 'x@example.com', 'local', undefined);
    const lNonRepo = await T03.gitSetIdentity('X', 'x@example.com', 'local', nonRepo);
    const lBadName = await T03.gitSetIdentity('  ', 'x@example.com', 'global');
    const lBadMail = await T03.gitSetIdentity('X', 'bad-mail', 'local', repoId);
    const lW = await T03.gitSetIdentity('LocalOne', 'l1@example.com', 'local', repoId);
    const rG = await T03.gitReadIdentity('global');
    const rL = await T03.gitReadIdentity('local', repoId);
    ok('S121 gitSetIdentity 双作用域：global 写 ~/.gitconfig；local 写当前仓库 .git/config 且不动 global；空名/坏邮箱/无仓库/非仓库均拒',
      gW.ok === true && gW.msg.includes('全局 Git 身份已保存') && lW.ok === true && lW.msg.includes('本项目 Git 身份已保存')
      && rG.name === 'GlobalOne' && rG.email === 'g1@example.com' && rL.name === 'LocalOne' && rL.email === 'l1@example.com'
      && read(path.join(hId, '.gitconfig')).includes('GlobalOne') && read(path.join(hId, '.gitconfig')).includes('g1@example.com')
      && read(path.join(repoId, '.git', 'config')).includes('LocalOne')
      && !read(path.join(hId, '.gitconfig')).includes('LocalOne')
      && !lNoRoot.ok && lNoRoot.msg.includes('请先打开一个 Git 仓库')
      && !lNonRepo.ok && lNonRepo.msg.includes('当前工作区不是 Git 仓库')
      && !lBadName.ok && lBadName.msg.includes('user.name 不能为空')
      && !lBadMail.ok && lBadMail.msg.includes('user.email'));
    const rG2 = await T03.gitReadIdentity('global');
    ok('S121 gitReadIdentity 分别读取全局/本项目（未配置 local 时返回空）；local 优先的生效身份由 gitState 计算',
      rG2.ok === true && rG2.name === 'GlobalOne' && rG2.email === 'g1@example.com'
      && (await T03.gitReadIdentity('local', nonRepo)).ok === false
      && (await T03.gitReadIdentity('local', nonRepo)).name === '');
  } finally { process.env.HOME = oldHome121; }

  // 面板行为：非仓库工作区 → 设置账户 local 被拒、不关弹层；刷新 gitState 显示 isRepo=false / identityLocal 空
  const nonRepoWs = path.join(ROOT, 'projects', 'not-a-repo-103');
  fs.mkdirSync(nonRepoWs, { recursive: true });
  setWs(nonRepoWs);
  let n121 = calls.webviewPosts.length; let e121 = errPosts().length;
  await sendTo('termuxFileBridgeGit', { type: 'gitIdentitySet', name: 'Nope', email: 'nope@example.com', scope: 'local' });
  ok('S121 面板非仓库工作区设置本项目账户：中文报错、不关弹层、不写入身份',
    errPosts().length === e121 + 1 && String(lastPost('error').msg).includes('当前工作区不是 Git 仓库') && String(lastPost('error').msg).includes('git config --local')
    && !calls.webviewPosts.slice(n121).some(p => p.type === 'ovClose') && !calls.webviewPosts.slice(n121).some(p => p.type === 'toast'));
  await sendTo('termuxFileBridgeGit', { type: 'refresh' });
  const gsNoRepo121 = lastPost('gitState');
  ok('S121 非仓库工作区 gitState：isRepo=false、本项目身份为空、全局身份仍返回（面板据此禁用本项目并显示全局身份）',
    gsNoRepo121.isRepo === false && gsNoRepo121.identityLocal && gsNoRepo121.identityLocal.ok === false && gsNoRepo121.identityLocal.name === ''
    && gsNoRepo121.identityGlobal && gsNoRepo121.identityGlobal.ok === true && gsNoRepo121.identityGlobal.name === 'Tester'
    && htmlGit03.includes("disabled: !isRepo") && htmlGit03.includes('本项目身份：当前工作区不是 Git 仓库（仅可用全局身份）'));

  // 恢复仓库工作区，测试 Gitee 改远程（简写 SSH / HTTPS 提示与 githubSshSuggested）
  setWs(proj);
  await sendTo('termuxFileBridgeGit', { type: 'refresh' });
  let gs121 = lastPost('gitState');
  ok('S121 设置账户后 gitState 生效身份 local 优先、全局/本项目分别返回（S103 已改 global=Tester、local=LocalDev）',
    gs121.identityGlobal && gs121.identityGlobal.name === 'Tester' && gs121.identityGlobal.email === 'tester@example.com'
    && gs121.identityLocal && gs121.identityLocal.name === 'LocalDev' && gs121.identityLocal.email === 'local@example.com'
    && gs121.identity && gs121.identity.name === 'LocalDev' && gs121.identity.email === 'local@example.com');
  n121 = calls.webviewPosts.length;
  await sendTo('termuxFileBridgeGit', { type: 'op', op: 'remoteSet', url: 'giteeUser/GiteeProj', proto: 'ssh', platform: 'gitee' });
  gs121 = lastPost('gitState');
  ok('S121 改远程（Gitee 平台 + owner/repo + SSH）→ git@gitee.com:giteeUser/GiteeProj.git，remotePlatform/remoteIsGitee/sshSuggested 正确',
    gs121.remote && gs121.remote.url === 'git@gitee.com:giteeUser/GiteeProj.git' && gs121.remoteProto === 'ssh' && gs121.remoteProtoLabel === 'SSH'
    && gs121.remotePlatform === 'gitee' && gs121.remoteIsGitee === true && gs121.remoteIsGithub === false && gs121.sshSuggested === ''
    && calls.webviewPosts.slice(n121).some(p => p.type === 'ovClose'));
  n121 = calls.webviewPosts.length;
  await sendTo('termuxFileBridgeGit', { type: 'op', op: 'remoteSet', url: 'https://gitee.com/giteeUser/GiteeProj.git', proto: 'https', platform: 'gitee' });
  gs121 = lastPost('gitState');
  const toast121 = calls.webviewPosts.slice(n121).filter(p => p.type === 'toast').pop();
  ok('S121 改远程（Gitee HTTPS）→ sshSuggested 给 git@gitee.com 地址，toast 提醒 Gitee HTTPS 需用户名+密码/私人令牌并建议换 SSH',
    gs121.remote && gs121.remote.url === 'https://gitee.com/giteeUser/GiteeProj.git' && gs121.remoteProto === 'https'
    && gs121.remotePlatform === 'gitee' && gs121.remoteIsGitee === true && gs121.sshSuggested === 'git@gitee.com:giteeUser/GiteeProj.git'
    && !!toast121 && String(toast121.msg).includes('Gitee HTTPS 需用户名+密码/私人令牌') && String(toast121.msg).includes('git@gitee.com:giteeUser/GiteeProj.git'));
  n121 = calls.webviewPosts.length;
  await sendTo('termuxFileBridgeGit', { type: 'op', op: 'remoteSet', url: 'https://gitee.com/giteeUser/GiteeProj.git', proto: 'ssh', platform: 'github' });
  gs121 = lastPost('gitState');
  ok('S121 粘贴 Gitee HTTPS + 选 SSH 协议 → 归一化为 git@gitee.com SSH 地址（完整 URL 主机优先）',
    gs121.remote && gs121.remote.url === 'git@gitee.com:giteeUser/GiteeProj.git' && gs121.remoteProto === 'ssh' && gs121.remoteIsGitee === true);
  // 恢复本地远程，避免影响其它收尾断言（无后续测试，但保持环境干净）
  await sendTo('termuxFileBridgeGit', { type: 'op', op: 'remoteSet', url: path.join(HOME, 'remote2.git') });

  // S122 双平台测试连通 / 443 自动回退 / Gitee 远程测连通 / 克隆弹层平台单选 静态结构
  const sshHtml122 = htmlGit03;
  ok('S122 测试连通双平台：一次 sshTest 同时探测 GitHub/Gitee、GitHub 22 不通自动试 ssh.github.com:443 并自动写 443 配置、结果分两行显示',
    extSrc03.includes('async function sshProbeAll()') && extSrc03.includes("Promise.all([sshProbePlatform('github'), sshProbePlatform('gitee')])")
    && extSrc03.includes('sshProbeOnce(\'ssh.github.com\', 443)') && extSrc03.includes('const cfg = sshSet443(true)')
    && extSrc03.includes('via443: true') && extSrc03.includes('formatSshProbeLine(\'github\', github) + \'\\n\' + formatSshProbeLine(\'gitee\', gitee)')
    && extSrc03.includes("postGit({ type: 'sshTest', ok: r.ok, okAny: r.okAny, text: r.text, results: { github: r.github, gitee: r.gitee } })")
    && sshHtml122.includes('c.textContent = m.text || \'\'') && sshHtml122.includes('m.okAny')
    && sshHtml122.includes('正在测试 GitHub 与 Gitee 的 SSH 连通…') && sshHtml122.includes('bSshTest')
    && extSrc03.includes("const sshPlat = isGiteeSshUrl(s.remote.url) ? 'gitee' : 'github'") || (extSrc03.includes('isGiteeSshUrl(s.remote.url)') && extSrc03.includes('sshProbePlatform(sshPlat)')));
  ok('S122 克隆/改远程弹层平台单选 GitHub/Gitee 默认 GitHub，Gitee HTTPS 提示与「换成 SSH 地址」按钮逻辑存在',
    sshHtml122.includes("ovOpenF('改远程（origin）'") && sshHtml122.includes("ovOpenF('克隆仓库'")
    && (sshHtml122.match(/key: 'platform', type: 'radio'/g) || []).length === 2
    && sshHtml122.includes("value: 'github', options: [{ v: 'github', t: 'GitHub (github.com)' }, { v: 'gitee', t: 'Gitee (gitee.com)' }]")
    && sshHtml122.includes("const defPlatform = (gsCur && gsCur.remotePlatform === 'gitee') ? 'gitee' : 'github';")
    && sshHtml122.includes("platform: vals.platform || 'github'") && sshHtml122.includes("platform: vals.platform || 'github'")
    && sshHtml122.includes("input[name=\\\"ovr_platform\\\"]:checked") || (sshHtml122.includes('ovr_platform') && sshHtml122.includes('const plEl'))
    && sshHtml122.includes('平台：\' + plName') && sshHtml122.includes('Gitee HTTPS 需用户名+密码/私人令牌；')
    && sshHtml122.includes('GitHub HTTPS 需用户名+个人令牌 PAT；') && sshHtml122.includes('换成 SSH 地址') && sshHtml122.includes('bGToSsh'));
  ok('S122 Gitee 远程信息行与 SSH 身份探测平台路由静态代码存在',
    sshHtml122.includes("const isGitee = !!s.remoteIsGitee") && sshHtml122.includes("plName ? (plName + ' 连接：HTTPS（'") && sshHtml122.includes("isGitee ? '需用户名+密码/令牌'")
    && sshHtml122.includes('建议改远程换成 SSH：') && sshHtml122.includes("s.sshSuggested || (isGitee ? 'git@gitee.com:OWNER/REPO.git'")
    && extSrc03.includes("isGiteeSshUrl(s.remote.url)") && extSrc03.includes('SSH 身份（') && extSrc03.includes("isGiteeSshUrl") && extSrc03.includes('gitTestHint'));


  // ============ v0.12.3：⚙ 设置独立页面 + 改动弹确认 + syncOnStartup + 设置/快捷菜单去 AI 入口 ============

  // S123 package.json / 启动逻辑 / 设置 QuickPick 废弃静态
  const extSrc04 = read(path.join(__dirname, 'extension.js'));
  const pkg04 = JSON.parse(read(path.join(__dirname, 'package.json')));
  const prop04 = pkg04.contributes.configuration.properties['termuxFileBridge.syncOnStartup'];
  ok('S123 package.json 新增 syncOnStartup setting（boolean 默认 true，说明含开/关行为）及版本 0.12.3',
    pkg04.version === '0.12.3' && !!prop04 && prop04.type === 'boolean' && prop04.default === true
    && prop04.description.includes('进入 VS Code') && prop04.description.includes('自动校验') && prop04.description.includes('关闭 false'));
  const startIdx04 = extSrc04.indexOf('function startupAutoValidate()');
  const startBody04 = extSrc04.slice(startIdx04, extSrc04.indexOf('function emitProgress', startIdx04));
  ok('S123 startupAutoValidate 先读 syncOnStartup（false 直接 return 不自动同步），默认 true 仍走启动校验',
    startBody04.includes("cfg().get('syncOnStartup', true)") && startBody04.indexOf("cfg().get('syncOnStartup', true)") < startBody04.indexOf('twoWayOn()')
    && startBody04.includes('启动自动校验已关闭') && startBody04.includes('return'));
  ok('S123 设置/menu QuickPick 废弃：openSettings/menu 均打开独立设置面板，单实例 reveal+refresh，旧菜单项无 AI 四项',
    extSrc04.includes('async function openSettings() { return openSettingsPanel(); }')
    && extSrc04.includes("reg('termuxFileBridge.menu', async () => { await openSettingsPanel(); });")
    && extSrc04.includes('if (settingsPanel) { try { settingsPanel.reveal(); } catch (e) {} await refreshSettings(); return; }')
    && extSrc04.includes("createWebviewPanel('termuxFileBridgeSettings', '文件桥·设置 · v' + EXT_VERSION")
    && extSrc04.includes('onDidDispose(() => { settingsPanel = null; })')
    && !extSrc04.includes('文件桥设置与管理菜单')
    && !extSrc04.includes("'打开 AI 模型切换面板（三应用）', 'termuxFileBridge.openAiPanel'")
    && !extSrc04.includes("'AI 模型切换 · Claude Code', 'termuxFileBridge.openAiClaude'")
    && !extSrc04.includes("'AI 一键切换（选应用→供应商→模型）'"));

  // S124 打开设置页面：v0.12.3 精简 UI 的 HTML 结构/文案/自绘确认弹层/取消不写静态
  await cmd('termuxFileBridge.openSettings');
  const sp04 = calls.panels.filter(p => p.id === 'termuxFileBridgeSettings').pop();
  const htmlSet04 = sp04 ? sp04.webview.html : '';
  ok('S124 设置页面标题含版本 v0.12.3，四区块（同步 / 工作区与目录 / 其他 / AI 模型切换）无编号，单实例面板标题 v0.12.3',
    !!sp04 && sp04.title === '文件桥·设置 · v0.12.3' && htmlSet04.includes('⚙ 文件桥·设置 · v0.12.3')
    && ['<h3>同步</h3>','<h3>工作区与目录</h3>','<h3>其他</h3>','<h3>AI 模型切换</h3>'].every(x => htmlSet04.includes(x))
    && htmlSet04.indexOf('<h3>同步</h3>') < htmlSet04.indexOf('<h3>工作区与目录</h3>') && htmlSet04.indexOf('<h3>工作区与目录</h3>') < htmlSet04.indexOf('<h3>其他</h3>') && htmlSet04.indexOf('<h3>其他</h3>') < htmlSet04.indexOf('<h3>AI 模型切换</h3>')
    && !['A. 同步','B. 工作区与目录','C. 其他'].some(x => htmlSet04.includes(x))
    && ['bAiClaude','bAiCodex','bAiGemini','bAiQuick','一键切换'].every(x => htmlSet04.includes(x)));
  const htmlSet04Main = htmlSet04.slice(0, htmlSet04.indexOf('id="secKeys"') >= 0 ? htmlSet04.indexOf('id="secKeys"') : htmlSet04.length);
  ok('S124 设置页删除冗余文字：#note / #setFoot / #setVer / 顶部说明 / 区块编号 / 配置键括号 / 旧长文案与旧按钮文案均不再出现',
    !htmlSet04.includes('id="note"') && !htmlSet04.includes('setFoot') && !htmlSet04.includes('setVer')
    && !htmlSet04.includes('每一处改动都会先弹出确认框') && !htmlSet04.includes('A. 同步') && !htmlSet04.includes('B. 工作区与目录') && !htmlSet04.includes('C. 其他')
    && ['（twoWay）','（autoSync','（syncOnStartup）','（autoOpenWorkspace）','（appendProjectName）','（conflictPolicy）','（mode）'].every(x => !htmlSet04.includes(x))
    && !htmlSet04.includes('<b>开</b>') && !htmlSet04.includes('<b>关</b>')
    && ['查看同步记录/进度','打开工作区管理','打开手机文件管理面板','打开 Git 仓库面板','在 VS Code 设置页查看全部文件桥设置','pollMs（镜像轮询间隔','当前镜像目录','当前工作区目录','当前直连落点','当前生效模式'].every(x => !htmlSet04Main.includes(x)));
  ok('S124 设置页同步分区：5 个开关保留 id 与自绘 switch，标题去键名、副标题压成一行短文案',
    ['id="tTwoWay"','id="tAutoSync"','id="tSyncOnStartup"','id="tAutoOpenWorkspace"','id="tAppendProjectName"'].every(x => htmlSet04.includes(x))
    && ['<b>双向同步</b><small>工作区 ↔ 手机镜像</small>','<b>变更自动同步</b><small>关 = 仅手动同步</small>',
        '<b>自动校验并同步</b><small>进 VS Code 自动同步一次</small>','<b>自动打开工作区</b><small>无文件夹时自动打开工作区</small>',
        '<b>项目名子文件夹</b><small>镜像落到 &lt;项目名&gt;/ 子目录</small>'].every(x => htmlSet04.includes(x))
    && htmlSet04.includes('input[type=checkbox]{-webkit-appearance:none;appearance:none') && htmlSet04.includes('input[type=checkbox]:checked::after'));
  ok('S124 设置页冲突策略/存储模式单选卡片式胶囊（去内部值括号、小字一行）、路径短标签、短按钮文案与 id 齐全',
    ['name="conflictPolicy"','value="newer"','value="workspace"','value="mirror"','name="mode"','value="auto"','value="mirror"','value="direct"',
     '<b>修改时间较新者胜出</b>','<b>工作区胜出</b>','<b>镜像胜出</b>','<b>自动判断</b>','<b>镜像到手机</b>','<b>直连（共享存储）</b>',
     '默认 · 较新一方胜出，败方备份','以工作区为准，败方备份','以手机镜像为准，败方备份','共享存储直连，否则镜像','工作区留家目录，推荐','工作区就在共享存储',
     '.setRadios{display:grid','.setRadio.on{','工作区目录','镜像目录','直连目录',
     'bModWs','bModMirror','bModDirect','vWsRoot','vMirrorRoot','vDirectRoot','vModeEff',
     'bSetSyncNow','bSetSyncPanel','bOpenFolderMgr','bOpenManager','bOpenGit','bOpenSettingsUi',
     '>立即同步</button>','>同步记录</button>','>工作区管理</button>','>手机文件</button>','>Git 面板</button>','>打开 VS Code 设置页</button>','>修改</button>'].every(x => htmlSet04.includes(x))
    && !htmlSet04.includes('newer，默认') && !htmlSet04.includes('auto 自动判断') && !htmlSet04.includes('mirror 镜像') && !htmlSet04.includes('direct 直连'));
  ok('S124 设置页自绘确认/输入弹层保留：Enter/确定提交、Esc/取消关闭、取消回弹原值、仅确认回调写 setConfig/setPath，详细开关效果在确认弹框',
    ['id="ovForm"','id="ovOk"','id="ovCancel"','enterkeyhint','compositionend','isComposing','keyCode === 229','Escape',
     '点确定后才会保存并生效；点取消保持原值不变。','输入后点确定或按回车','input.checked = prev;','x.checked = (x.value === prev);',
     "$('ovCancel').onclick = ovClose",'function ovOpenF(','function ovSubmit()','paintChoices()',
     "ovOpenF(title, hint, [], () => { api.postMessage({ type: 'setConfig', key: key, value: next }); });",
     "api.postMessage({ type: 'setPath', kind: kind, value: vals.value })","api.postMessage({ type: 'syncNow' })",
     "'openSyncPanel'","'openFolder'","'openManager'","'openGit'","'openSettingsUi'",
     '开启后：','关闭后：','工作区 ↔ 手机镜像 双向同步（改 / 增 / 删都互相传播）','保存 / 手机侧变动后自动同步（镜像轮询 2.5s，保存防抖约 0.9s）',
     '每次进入自动全量校验 + 双向同步一次，并显示进度条 / 打开进度面板','没有打开文件夹 / 打开的是家目录时，自动打开工作区目录',
     '镜像落到 mirrorRoot/<项目名>/（每个项目独立）'].every(x => htmlSet04.includes(x))
    && htmlSet04.includes("api.postMessage({ type: 'setConfig', key: 'conflictPolicy', value: next })") || (htmlSet04.includes('ovOpenF(title, hint, [], () => { api.postMessage({ type: \'setConfig\', key: key, value: next }); });') && htmlSet04.includes('api.postMessage({ type: \'setPath\', kind: kind, value: vals.value })')));
  ok('S124 设置页 AI 区块：4 个整卡按钮（保留 bAi* id，无同名按钮重复），摘要占位「未配置」，无长 intro / 底部说明，含「打开 ›」',
    (htmlSet04.match(/<button type="button" id="bAiClaude" class="aiCard">/g) || []).length === 1
    && (htmlSet04.match(/<button type="button" id="bAiCodex" class="aiCard">/g) || []).length === 1
    && (htmlSet04.match(/<button type="button" id="bAiGemini" class="aiCard">/g) || []).length === 1
    && (htmlSet04.match(/<button type="button" id="bAiQuick" class="aiCard">/g) || []).length === 1
    && ['id="vAiClaude"','id="vAiCodex"','id="vAiGemini"','id="vAiQuick"','>打开 ›</span>','<span id="vAiClaude" class="aiSummary">未配置</span>','<span id="vAiQuick" class="aiSummary">当前标签：未配置</span>','.aiCard{'].every(x => htmlSet04.includes(x))
    && !['每个入口显示当前供应商 / 当前模型','Claude Code / Codex / Gemini CLI 直接打开 AI 面板对应标签','不再弹出 QuickPick 选单','>Claude Code</button>','>Codex</button>','>Gemini CLI</button>','>一键切换</button>'].some(x => htmlSet04.includes(x)));
  ok('S124 设置页视觉：卡片圆角 10px、浅边框、副标题 12px 低饱和、按钮 ≥40px、主按钮高亮、窄屏 flex/grid 换行、VS Code 主题变量',
    ['border-radius:10px','font-size:12px;opacity:.66','min-height:40px','min-height:42px','button.primary{background:var(--vscode-button-background)','flex-wrap:wrap','grid-template-columns:repeat(auto-fit','var(--vscode-editor-background)','var(--vscode-panel-border)'].every(x => htmlSet04.includes(x)));

  // S125 设置面板状态回传 + 各设置消息写入真实配置 + toast + 刷新；取消/非法不写
  await sp04._msgCb({ type: 'ready' });
  const st04 = lastPost('settingsState').state;
  ok('S125 设置面板 ready 回传完整状态字段（version/syncOnStartup/twoWay/autoSync/路径/模式/冲突/版本）',
    st04.version === '0.12.3' && st04.syncOnStartup === true && st04.twoWay === true && st04.autoSync === false
    && typeof st04.wsRootShort === 'string' && st04.wsRootShort.length > 0 && typeof st04.currentWorkspace === 'string'
    && typeof st04.mirrorShort === 'string' && st04.mirrorShort.includes('CodeMirror') && typeof st04.mirrorBaseShort === 'string'
    && typeof st04.directShort === 'string' && st04.directShort.includes('Code')
    && ['newer','workspace','mirror'].includes(st04.conflictPolicy) && st04.autoOpenWorkspace === true && st04.appendProjectName === true
    && ['auto','mirror','direct'].includes(st04.mode) && typeof st04.modeEffective === 'string' && typeof st04.pollMs === 'number'
    && typeof st04.lastSync === 'string' && typeof st04.syncing === 'boolean');
  let n125 = calls.webviewPosts.length;
  await sp04._msgCb({ type: 'setConfig', key: 'autoSync', value: true });
  let toast125 = calls.webviewPosts.slice(n125).filter(p => p.type === 'toast').pop();
  let ss125 = calls.webviewPosts.slice(n125).filter(p => p.type === 'settingsState').pop().state;
  ok('S125 变更自动同步 打开（确认后 setConfig）→ 写配置 true、toast「已开启」、刷新状态并启动轮询',
    configStore['autoSync'] === true && !!toast125 && String(toast125.msg).includes('已开启') && String(toast125.msg).includes('变更自动同步')
    && ss125.autoSync === true && TX.isMirrorPolling() === true);
  n125 = calls.webviewPosts.length;
  await sp04._msgCb({ type: 'setConfig', key: 'autoSync', value: false });
  toast125 = calls.webviewPosts.slice(n125).filter(p => p.type === 'toast').pop();
  ss125 = calls.webviewPosts.slice(n125).filter(p => p.type === 'settingsState').pop().state;
  ok('S125 变更自动同步 关闭 → 写配置 false、toast「已关闭」、停止轮询',
    configStore['autoSync'] === false && !!toast125 && String(toast125.msg).includes('已关闭') && ss125.autoSync === false && TX.isMirrorPolling() === false);
  n125 = calls.webviewPosts.length;
  await sp04._msgCb({ type: 'setConfig', key: 'syncOnStartup', value: false });
  toast125 = calls.webviewPosts.slice(n125).filter(p => p.type === 'toast').pop();
  ss125 = calls.webviewPosts.slice(n125).filter(p => p.type === 'settingsState').pop().state;
  ok('S125 进入 VS Code 自动校验同步 关闭 → syncOnStartup=false、toast 已关闭、状态刷新',
    configStore['syncOnStartup'] === false && !!toast125 && String(toast125.msg).includes('已关闭') && String(toast125.msg).includes('自动校验') && ss125.syncOnStartup === false);
  await sp04._msgCb({ type: 'setConfig', key: 'syncOnStartup', value: true });
  ok('S125 syncOnStartup 重新开启 → 配置 true', configStore['syncOnStartup'] === true && (await TX.settingsState()).syncOnStartup === true);
  await sp04._msgCb({ type: 'setConfig', key: 'autoOpenWorkspace', value: false });
  ok('S125 autoOpenWorkspace 可经设置面板关闭并写配置', configStore['autoOpenWorkspace'] === false && (await TX.settingsState()).autoOpenWorkspace === false);
  await sp04._msgCb({ type: 'setConfig', key: 'autoOpenWorkspace', value: true });
  ok('S125 autoOpenWorkspace 可重新开启', configStore['autoOpenWorkspace'] === true);
  await sp04._msgCb({ type: 'setConfig', key: 'appendProjectName', value: false });
  ok('S125 appendProjectName 可经设置面板关闭并写配置', configStore['appendProjectName'] === false && (await TX.settingsState()).appendProjectName === false);
  await sp04._msgCb({ type: 'setConfig', key: 'appendProjectName', value: true });
  ok('S125 appendProjectName 可重新开启', configStore['appendProjectName'] === true);
  await sp04._msgCb({ type: 'setConfig', key: 'twoWay', value: false });
  ok('S125 twoWay 可经设置面板关闭并写配置', configStore['twoWay'] === false && (await TX.settingsState()).twoWay === false);
  await sp04._msgCb({ type: 'setConfig', key: 'twoWay', value: true });
  ok('S125 twoWay 可重新开启', configStore['twoWay'] === true);
  for (const [k, rows] of [['conflictPolicy', ['workspace','mirror','newer']], ['mode', ['direct','mirror','auto']]]) {
    for (const v of rows) {
      n125 = calls.webviewPosts.length;
      await sp04._msgCb({ type: 'setConfig', key: k, value: v });
      toast125 = calls.webviewPosts.slice(n125).filter(p => p.type === 'toast').pop();
      ok('S125 设置面板保存 ' + k + '=' + v + ' → 写配置+toast 已保存+刷新状态',
        configStore[k] === v && !!toast125 && String(toast125.msg).includes('已保存')
        && calls.webviewPosts.slice(n125).some(p => p.type === 'settingsState' && p.state && p.state[k] === v)
        && (k !== 'mode' || (v === 'auto' ? ['mirror','direct'].includes((await TX.settingsState()).modeEffective) : (await TX.settingsState()).modeEffective === v)));
    }
  }
  let e125 = errPosts().length; let cfgBefore125 = JSON.stringify([configStore['conflictPolicy'], configStore['mode']]);
  await sp04._msgCb({ type: 'setConfig', key: 'conflictPolicy', value: 'bogus' });
  await sp04._msgCb({ type: 'setConfig', key: 'mode', value: 'sideways' });
  await sp04._msgCb({ type: 'setConfig', key: 'nope', value: true });
  ok('S125 设置面板非法值：conflictPolicy/mode/未知 key 均报错且不改配置',
    errPosts().length === e125 + 3 && JSON.stringify([configStore['conflictPolicy'], configStore['mode']]) === cfgBefore125);

  // S125b 设置面板目录修改（合法/非法/恢复）与按钮命令联动
  n125 = calls.webviewPosts.length;
  await sp04._msgCb({ type: 'setPath', kind: 'workspace', value: '~/storage/shared/bad-ws' });
  ok('S125b 设置面板改工作区目录为共享存储被拒且不写配置不关弹层', String(lastPost('error').msg).includes('工作区目录无效') || String(lastPost('error').msg).includes('共享存储'));
  e125 = errPosts().length; const mirBefore125b = configStore['mirrorRoot'];
  await sp04._msgCb({ type: 'setPath', kind: 'mirror', value: '~/outside-mirror' });
  ok('S125b 设置面板改镜像目录到共享存储外被拒且不写配置', errPosts().length === e125 + 1 && configStore['mirrorRoot'] === mirBefore125b);
  n125 = calls.webviewPosts.length;
  await sp04._msgCb({ type: 'setPath', kind: 'workspace', value: '~/projects' });
  ok('S125b 设置面板改工作区目录（合法）保存成功：配置写入+ovClose+toast+刷新 settingsState',
    configStore['workspaceRoot'] === '~/projects' && calls.webviewPosts.slice(n125).some(p => p.type === 'ovClose')
    && calls.webviewPosts.slice(n125).some(p => p.type === 'toast' && String(p.msg).includes('已保存'))
    && calls.webviewPosts.slice(n125).some(p => p.type === 'settingsState'));
  n125 = calls.webviewPosts.length;
  await sp04._msgCb({ type: 'setPath', kind: 'mirror', value: '~/storage/shared/CodeMirror' });
  await sp04._msgCb({ type: 'setPath', kind: 'direct', value: '~/storage/shared/Code' });
  ok('S125b 设置面板恢复镜像目录/直连落点为默认，均回 ovClose+toast',
    configStore['mirrorRoot'] === '~/storage/shared/CodeMirror' && calls.webviewPosts.slice(n125).filter(p => p.type === 'ovClose').length >= 2
    && calls.webviewPosts.slice(n125).some(p => p.type === 'toast'));
  // 立即同步按钮消息：触发 manual sync 并刷新状态
  const rBefore125 = TX.getLastResult();
  n125 = calls.webviewPosts.length;
  await sp04._msgCb({ type: 'syncNow' });
  const res125 = TX.getLastResult();
  ok('S125b 设置面板「立即同步」消息触发新的 syncNow（trigger=manual）并回 syncBusy/刷新 settingsState',
    !!res125 && res125 !== rBefore125 && res125.trigger === 'manual'
    && calls.webviewPosts.slice(n125).some(p => p.type === 'syncBusy' && p.busy === true)
    && calls.webviewPosts.slice(n125).some(p => p.type === 'settingsState'));
  // 按钮触发命令：查看同步记录/进度、打开工作区管理、打开手机文件管理、打开 Git 面板、设置页
  const rev125a = calls.reveals; await sp04._msgCb({ type: 'openSyncPanel' });
  const rev125b = calls.reveals; await sp04._msgCb({ type: 'openFolder' });
  const rev125c = calls.reveals; await sp04._msgCb({ type: 'openManager' });
  const rev125d = calls.reveals; await sp04._msgCb({ type: 'openGit' });
  ok('S125b 设置面板按钮消息分别打开/复用同步进度、工作区管理、手机文件管理、Git 仓库面板',
    calls.reveals > rev125a && calls.reveals > rev125b && calls.reveals > rev125c && calls.reveals > rev125d);
  const exec125 = calls.exec.length;
  await sp04._msgCb({ type: 'openSettingsUi' });
  ok('S125b 设置面板「在 VS Code 设置页查看全部文件桥设置」消息触发 workbench.action.openSettings', calls.exec.length > exec125 && calls.exec.slice(exec125).includes('workbench.action.openSettings'));

  // S126 单实例 reveal+refresh、onDidChangeConfiguration 刷新设置面板
  const countSet126 = calls.panels.filter(p => p.id === 'termuxFileBridgeSettings').length;
  const rev126 = calls.reveals; n125 = calls.webviewPosts.length;
  await cmd('termuxFileBridge.openSettings');
  ok('S126 设置面板单实例：再次打开不新建面板、reveal + 回传最新 settingsState',
    calls.panels.filter(p => p.id === 'termuxFileBridgeSettings').length === countSet126 && calls.reveals > rev126
    && calls.webviewPosts.slice(n125).some(p => p.type === 'settingsState'));
  n125 = calls.webviewPosts.length;
  configStore['autoSync'] = true;
  cfgCbs.slice(-1).forEach(cb => cb({ affectsConfiguration: k => k === 'termuxFileBridge.autoSync' }));
  await sleep(40);
  ok('S126 在 VS Code 设置页直接改 autoSync=true：onDidChangeConfiguration 即时启轮询并刷新设置面板',
    TX.autoSync() === true && TX.isMirrorPolling() === true
    && calls.webviewPosts.slice(n125).some(p => p.type === 'settingsState' && p.state && p.state.autoSync === true));
  n125 = calls.webviewPosts.length;
  configStore['autoSync'] = false;
  cfgCbs.slice(-1).forEach(cb => cb({ affectsConfiguration: k => k === 'termuxFileBridge.autoSync' }));
  await sleep(40);
  ok('S126 设置页改回 autoSync=false：停轮询并刷新设置面板', TX.autoSync() === false && TX.isMirrorPolling() === false
    && calls.webviewPosts.slice(n125).some(p => p.type === 'settingsState' && p.state && p.state.autoSync === false));

  // S127 syncOnStartup=false 时激活不自动同步（无启动校验进度），手动同步照常
  setWs(proj);
  configStore['autoSync'] = false; configStore['twoWay'] = true; configStore['syncOnStartup'] = false;
  ext.deactivate();
  const progN127 = calls.progressCalls.length;
  const histN127 = TX.getHistory().length;
  const rBefore127 = TX.getLastResult();
  const progState127 = TX.getSyncProgress();
  ext.activate(newContext());
  await sleep(1900);
  ok('S127 syncOnStartup=false：启动 1200ms 后不自动校验/同步、不弹启动进度条/进度面板，历史与结果不变',
    TX.getLastResult() === rBefore127 && TX.getHistory().length === histN127 && TX.getSyncProgress() === progState127
    && calls.progressCalls.length === progN127 && !calls.progressCalls.slice(progN127).some(o => String(o.title).includes('启动校验')));
  const rBeforeManual127 = TX.getLastResult();
  await cmd('termuxFileBridge.syncNow');
  ok('S127 syncOnStartup=false 时手动 syncNow 命令仍正常双向同步（trigger=manual）',
    TX.getLastResult() && TX.getLastResult() !== rBeforeManual127 && TX.getLastResult().trigger === 'manual' && TX.getLastResult().ok !== false);
  configStore['syncOnStartup'] = true;

  // ============ v0.12.3：移除内置代理 + 旧版残留清理 + AI 摘要 / 设置页与 AI 面板双向跳转 ============
  const T12 = ext._test;
  const { spawn } = require('child_process');
  const pkg12 = JSON.parse(read(path.join(__dirname, 'package.json')));
  const rd12 = read(path.join(__dirname, 'README.md'));
  const bv12 = read(path.join(__dirname, 'build_vsix.py'));
  const extSrc12 = read(path.join(__dirname, 'extension.js'));

  // S128 版本 / 文档 / 打包脚本 / 关键字清零
  ok('S128 版本 0.12.3：package.json / README / build_vsix.py / 扩展源码同步，命令仍 19 条、配置 12 项', pkg12.version === '0.12.3' && rd12.startsWith('# Termux 文件桥（termux-file-bridge）v0.12.3') && rd12.includes('termux-file-bridge-0.12.3.vsix') && bv12.includes('termux-file-bridge-0.12.3.vsix') && bv12.includes('Version="0.12.3"') && pkg12.description.includes('v0.12.3') && extSrc12.includes('v0.12.3') && pkg12.contributes.commands.length === 19 && Object.keys(pkg12.contributes.configuration.properties).length === 12);
  ok('S128 package.json 无代理命令/配置项/描述（syncOnStartup 仍默认 true，AI 命令保留）', !JSON.stringify(pkg12).match(/\b(proxy|mihomo|clash|subscription)\b|订阅|节点|延迟|7890|9090/i) && pkg12.contributes.configuration.properties['termuxFileBridge.syncOnStartup'].default === true && ['termuxFileBridge.openAiPanel', 'termuxFileBridge.quickSwitchAi', 'termuxFileBridge.openSettings'].every(c => pkg12.contributes.commands.some(x => x.command === c)));
  ok('S128 README v0.12.3：保留 v0.12.0 移除代理/旧版清理/AI 摘要/「← 设置」记录并新增 v0.12.3 UI 精简章节，已知局限 v0.12.3，无代理关键字', rd12.includes('零点零零六、v0.12.0') && rd12.includes('零点零零七、v0.12.1') && rd12.includes('旧版残留清理') && rd12.includes('已移除旧版代理设置') && rd12.includes('← 设置') && rd12.includes('已知局限（v0.12.3）') && rd12.includes('自绘 switch') && rd12.includes('当前：供应商 · 模型') && !rd12.includes('零点零零五、v0.12.3') && !rd12.includes('D. 代理（Clash 订阅）') && !rd12.match(/\b(proxy|mihomo|clash|subscription)\b|7890|9090/i));
  const legacyCutStart = extSrc12.indexOf('// v0.12.0：旧版代理残留一次性清理');
  const legacyCutEnd = extSrc12.indexOf('// ============================================================\n// v0.10.4：⚙ 设置页面', legacyCutStart);
  const extClean12 = (legacyCutStart >= 0 && legacyCutEnd > legacyCutStart ? extSrc12.slice(0, legacyCutStart) + extSrc12.slice(legacyCutEnd) : extSrc12)
    .replace(/claude-code-proxy/g, '')
    .split('\n').filter(l => !/LEGACY_PROXY|LegacyProxy|legacyProxy|cleanupLegacyProxy|旧版代理|旧版残留|已移除旧版代理设置/.test(l)).join('\n');
  ok('S128 扩展源码代理/内核/订阅/端口关键字清零（仅旧版清理迁移段与既有厂商端点除外），showInputBox 仍 0 处', !extClean12.match(/\b(proxy|mihomo|clash|subscription)\b|订阅|节点|延迟|7890|9090/i) && !extSrc12.includes('showInputBox') && !extSrc12.includes('MIHOMO_') && !extSrc12.includes('PROXY_PORT'));
  ok('S128 build_vsix.py v0.12.3 描述含 UI 精简 + 保留 v0.12.0 移除代理/旧版清理/AI 摘要，不再出现旧代理内核/端口描述', bv12.includes('Version="0.12.3"') && bv12.includes('v0.12.1 ⚙ 设置页 UI 精简与视觉优化') && bv12.includes('v0.12.0 移除内置代理与设置页代理区块') && bv12.includes('旧版代理残留清理') && bv12.includes('当前供应商 / 当前模型') && bv12.includes('← 设置') && bv12.includes('整卡可点卡片') && !bv12.match(/\b(mihomo|clash|subscription)\b|7890|9090/i));

  // S129 设置页 HTML：四区块顺序 / 无代理残留 / AI 4 入口摘要 / 页面跳转 / 自绘弹层 / 脚本可解析
  await cmd('termuxFileBridge.openSettings');
  let sp12 = calls.panels.filter(p => p.id === 'termuxFileBridgeSettings').pop();
  let h12 = sp12 ? sp12.webview.html : '';
  ok('S129 设置页 v0.12.3：标题含版本 + 同步 / 工作区与目录 / 其他 / AI 模型切换 四区块顺序（无 A./B./C. 编号，无 #note / #setFoot / #setVer）', !!sp12 && sp12.title === '文件桥·设置 · v0.12.3' && h12.includes('⚙ 文件桥·设置 · v0.12.3') && !h12.includes('文件桥 · v0.12.3</div>') && h12.includes('<h3>同步</h3>') && h12.includes('<h3>工作区与目录</h3>') && h12.includes('<h3>其他</h3>') && h12.includes('<h3>AI 模型切换</h3>') && h12.indexOf('<h3>同步</h3>') < h12.indexOf('<h3>工作区与目录</h3>') && h12.indexOf('<h3>工作区与目录</h3>') < h12.indexOf('<h3>其他</h3>') && h12.indexOf('<h3>其他</h3>') < h12.indexOf('<h3>AI 模型切换</h3>') && !h12.includes('A. 同步') && !h12.includes('B. 工作区与目录') && !h12.includes('C. 其他') && !h12.includes('D. ') && !h12.includes('E. 其他') && !h12.includes('id="note"') && !h12.includes('id="setFoot"') && !h12.includes('id="setVer"'));
  ok('S129 设置页彻底移除代理区块/控件/文案/脚本（含 proxy/mihomo/clash/7890/9090/代理 字样）', !['secProxy', 'bProxy', 'vProxy', 'tProxyEnabled', 'setProxyTestInfo', 'ovOpenPick', 'proxyBusy', 'setProxyEnabled', 'bProxySub', 'bProxyNode', 'D. 代理'].some(x => h12.includes(x)) && !/proxy|mihomo|clash|7890|9090|代理/i.test(h12));
  ok('S129 AI 模型切换区块：4 个整卡入口（bAi* id 保留、应用名 + 摘要 + 打开 ›），摘要占位「未配置」，跳转消息非 QuickPick', ['id="secAi"', 'id="vAiClaude"', 'id="vAiCodex"', 'id="vAiGemini"', 'id="vAiQuick"', 'id="bAiClaude"', 'id="bAiCodex"', 'id="bAiGemini"', 'id="bAiQuick"', 'class="aiCard"', '>打开 ›</span>', '>未配置</span>', '当前标签：未配置', "type: 'openAi', tab: 'claude'", "type: 'openAi', tab: 'codex'", "type: 'openAi', tab: 'gemini'", "type: 'openAi', tab: 'quick'"].every(x => h12.includes(x)) && !h12.includes("openAi: 'quickSwitch") && !h12.includes('每个入口显示当前供应商 / 当前模型') && !h12.includes('不再弹出 QuickPick 选单') && (h12.match(/id="bAiClaude"/g) || []).length === 1 && (h12.match(/id="bAiQuick"/g) || []).length === 1);
  ok('S129 设置页回归：sync 开关 / 目录修改 / 自绘确认弹层 / 消息脚本齐全，脚本与 AI 面板脚本语法均可解析', (() => {
    const jsOk = h => { try { new Function(h.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1]); return true; } catch (e) { return false; } };
    return jsOk(h12) && jsOk(T12.aiHtml('vscode-webview://test')) && ['bindToggle(', 'paintChoices()', "ovOpenF(title, hint, [], () => { api.postMessage({ type: 'setConfig', key: key, value: next }); });", "type: 'setPath'", "type: 'syncNow'", 'bOpenFolderMgr', 'bOpenManager', 'bOpenGit', 'bOpenSettingsUi', "$('ovCancel').onclick = ovClose", 'compositionend', 'bModWs', 'bModMirror', 'bModDirect'].every(x => h12.includes(x));
  })());
  const aiHtmlBack12 = T12.aiHtml('vscode-webview://test');
  ok('S129 AI 面板页头保留「← 设置」按钮并绑定 openSettings 消息，标题 v0.12.3，说明长句已轻度精简', aiHtmlBack12.includes('id="bABack"') && aiHtmlBack12.includes('← 设置') && aiHtmlBack12.includes("type: 'openSettings'") && aiHtmlBack12.includes('⚡ AI 模型切换 · v0.12.3') && aiHtmlBack12.indexOf('id="bABack"') < aiHtmlBack12.indexOf('class="title"') && aiHtmlBack12.includes("当前应用：' + s.appLabel + ' · 配置：' + s.file") && !aiHtmlBack12.includes('cc-switch 直连机制') && !aiHtmlBack12.includes('点模型芯片即切换') && aiHtmlBack12.includes('id="bAAdd"') && aiHtmlBack12.includes('id="bARestore"') && aiHtmlBack12.includes('id="bARefresh"'));

  // S130 AI 摘要读取真实配置 + 未配置回退 + settingsState 不泄露密钥
  const claudeFile12 = path.join(HOME, '.claude', 'settings.json');
  const codexFile12 = path.join(HOME, '.codex', 'config.toml');
  const geminiEnv12 = path.join(HOME, '.gemini', '.env');
  const geminiSet12 = path.join(HOME, '.gemini', 'settings.json');
  write(claudeFile12, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic', ANTHROPIC_MODEL: 'deepseek-v4-pro', ANTHROPIC_AUTH_TOKEN: 'sk-secret-claude-xyz' }, permissions: {} }, null, 2));
  write(codexFile12, 'model_provider = "custom"\nmodel = "deepseek-flash"\n\n[model_providers.custom]\nname = "DeepSeek"\nbase_url = "https://api.deepseek.com"\nwire_api = "responses"\n');
  write(geminiEnv12, 'GEMINI_API_KEY=sk-secret-gemini-xyz\nGOOGLE_GEMINI_BASE_URL=https://openrouter.ai/api\nGEMINI_MODEL=gemini-3.8-flash\n');
  write(geminiSet12, JSON.stringify({ security: { auth: { selectedType: 'gemini-api-key' } }, model: { name: 'gemini-3.8-flash' } }, null, 2));
  const sum12 = await T12.aiSettingsSummaries();
  ok('S130 AI 摘要 Claude：读 ~/.claude/settings.json env → DeepSeek / deepseek-v4-pro', sum12.claude.configured === true && sum12.claude.provider === 'DeepSeek' && sum12.claude.model === 'deepseek-v4-pro' && sum12.claude.summary === 'DeepSeek / deepseek-v4-pro');
  ok('S130 AI 摘要 Codex：读 ~/.codex/config.toml → DeepSeek / deepseek-flash', sum12.codex.configured === true && sum12.codex.provider === 'DeepSeek' && sum12.codex.model === 'deepseek-flash' && sum12.codex.summary === 'DeepSeek / deepseek-flash');
  ok('S130 AI 摘要 Gemini：读 ~/.gemini/.env + settings.json → OpenRouter / gemini-3.8-flash', sum12.gemini.configured === true && sum12.gemini.provider === 'OpenRouter' && sum12.gemini.model === 'gemini-3.8-flash' && sum12.gemini.summary === 'OpenRouter / gemini-3.8-flash');
  ok('S130 一键切换入口摘要跟随 AI 面板当前标签，摘要结果不含任何 API 密钥', sum12.quick && sum12.quick.app === sum12.currentApp && sum12.quick.summary === sum12[sum12.currentApp].summary && sum12.currentLabel === sum12[sum12.currentApp].label && !JSON.stringify(sum12).includes('sk-secret-claude-xyz') && !JSON.stringify(sum12).includes('sk-secret-gemini-xyz'));
  let n12 = calls.webviewPosts.length;
  await sp12._msgCb({ type: 'ready' });
  let ss12 = calls.webviewPosts.slice(n12).filter(p => p.type === 'settingsState').pop();
  ok('S130 设置页 ready 下发 settingsState.ai（三应用 + quick 摘要），不含密钥，且不含旧 proxy 字段', !!ss12 && ss12.state.ai && ss12.state.ai.claude.provider === 'DeepSeek' && ss12.state.ai.codex.provider === 'DeepSeek' && ss12.state.ai.gemini.provider === 'OpenRouter' && ss12.state.ai.quick.summary === ss12.state.ai[ss12.state.ai.currentApp].summary && ss12.state.proxy === undefined && !JSON.stringify(ss12).includes('sk-secret-claude-xyz') && !JSON.stringify(ss12).includes('sk-secret-gemini-xyz'));
  ok('S130 设置页 render 把摘要写入 4 个摘要容器（短格式「当前：供应商 · 模型」/「未配置」/「当前标签：…」）', h12.includes("$('vAiClaude').textContent = aiTxt(ai.claude)") && h12.includes("$('vAiCodex').textContent = aiTxt(ai.codex)") && h12.includes("$('vAiGemini').textContent = aiTxt(ai.gemini)") && h12.includes("$('vAiQuick').textContent = '当前标签 '") && h12.includes("'当前：' + a.provider + ' · ' + a.model") && h12.includes(": '未配置'") && !h12.includes('当前供应商：'));
  write(claudeFile12, JSON.stringify({ env: {} }, null, 2));
  fs.unlinkSync(codexFile12);
  write(geminiEnv12, '');
  write(geminiSet12, '{}');
  const sumEmpty12 = await T12.aiSettingsSummaries();
  ok('S130 无配置时三应用摘要显示「未配置」（不抛错、不伪造）', sumEmpty12.claude.configured === false && sumEmpty12.claude.summary === '未配置' && sumEmpty12.codex.configured === false && sumEmpty12.codex.summary === '未配置' && sumEmpty12.gemini.configured === false && sumEmpty12.gemini.summary === '未配置' && sumEmpty12.quick.configured === false && sumEmpty12.quick.summary === '未配置');
  write(codexFile12, 'model = "gpt-5.6-sol"\n');
  const sumOfficial12 = await T12.aiSettingsSummaries();
  ok('S130 Codex 官方登录态摘要：OpenAI 官方 / gpt-5.6-sol', sumOfficial12.codex.configured === true && sumOfficial12.codex.provider === 'OpenAI 官方' && sumOfficial12.codex.model === 'gpt-5.6-sol' && sumOfficial12.claude.summary === '未配置');

  // S131 双向导航：AI 面板「← 设置」+ 设置页 4 按钮页面跳转（无 QuickPick）
  sp12.dispose(); await sleep(15);
  const panelsBeforeBack12 = calls.panels.length;
  const aiP12 = calls.panels.filter(p => p.id === 'termuxFileBridgeAi').pop();
  ok('S131 AI 面板仍为单实例并保留页头「← 设置」按钮', !!aiP12 && calls.panels.filter(p => p.id === 'termuxFileBridgeAi').length === 1 && aiP12.webview.html.includes('id="bABack"') && aiP12.webview.html.includes('← 设置'));
  let nBack12 = calls.webviewPosts.length;
  await aiP12._msgCb({ type: 'openSettings' });
  const spNew12 = calls.panels.filter(p => p.id === 'termuxFileBridgeSettings').pop();
  ok('S131 AI 面板点「← 设置」→ 新建设置面板（v0.12.3）并回传最新 settingsState', calls.panels.length === panelsBeforeBack12 + 1 && !!spNew12 && spNew12 !== sp12 && spNew12.title === '文件桥·设置 · v0.12.3' && calls.webviewPosts.slice(nBack12).some(p => p.type === 'settingsState' && p.state.ai && p.state.ai.claude));
  const revBack12 = calls.reveals; nBack12 = calls.webviewPosts.length;
  await aiP12._msgCb({ type: 'openSettings' });
  ok('S131 设置面板已存在时「← 设置」只 reveal + 刷新，不新建面板', calls.reveals > revBack12 && calls.panels.length === panelsBeforeBack12 + 1 && calls.webviewPosts.slice(nBack12).some(p => p.type === 'settingsState'));
  const quickN12 = calls.quick.length;
  const aiPanelsN12 = calls.panels.filter(p => p.id === 'termuxFileBridgeAi').length;
  await spNew12._msgCb({ type: 'openAi', tab: 'claude' });
  let as12 = calls.webviewPosts.filter(p => p.type === 'aiState').pop();
  ok('S131 设置页入口 Claude Code → AI 面板 app=claude（页面跳转，无 QuickPick，不新建面板）', !!as12 && as12.app === 'claude' && calls.quick.length === quickN12 && calls.panels.filter(p => p.id === 'termuxFileBridgeAi').length === aiPanelsN12);
  await spNew12._msgCb({ type: 'openAi', tab: 'codex' });
  as12 = calls.webviewPosts.filter(p => p.type === 'aiState').pop();
  ok('S131 设置页入口 Codex → AI 面板 app=codex', !!as12 && as12.app === 'codex' && calls.quick.length === quickN12);
  await spNew12._msgCb({ type: 'openAi', tab: 'gemini' });
  as12 = calls.webviewPosts.filter(p => p.type === 'aiState').pop();
  ok('S131 设置页入口 Gemini CLI → AI 面板 app=gemini', !!as12 && as12.app === 'gemini' && calls.quick.length === quickN12);
  await spNew12._msgCb({ type: 'openAi', tab: 'quick' });
  as12 = calls.webviewPosts.filter(p => p.type === 'aiState').pop();
  ok('S131 设置页入口「一键切换」→ 直接打开/保持当前 AI 标签（gemini），不弹 QuickPick', !!as12 && as12.app === 'gemini' && calls.quick.length === quickN12 && calls.panels.filter(p => p.id === 'termuxFileBridgeAi').length === aiPanelsN12);
  ok('S131 旧 openAiPanel(app) 命令调用兼容仍在（claude/codex/gemini 三条直达命令与 openAiPanel 注册）', extSrc12.includes('function openAiPanel(app, tab)') && extSrc12.includes("reg('termuxFileBridge.openAiPanel', openAiPanel)") && extSrc12.includes("openAiPanel('claude')") && extSrc12.includes("openAiPanel('codex')") && extSrc12.includes("openAiPanel('gemini')"));

  // S132 旧版残留清理纯函数 / 文件清理 / 非本扩展进程不杀 / 幂等
  const BLK_S = T12.LEGACY_PROXY_BLOCK_START, BLK_E = T12.LEGACY_PROXY_BLOCK_END;
  const blkLines = [BLK_S, 'export HTTP_PROXY="http://127.0.0.1:7890"', 'export HTTPS_PROXY="http://127.0.0.1:7890"', 'export NO_PROXY="localhost,127.0.0.1,::1"', BLK_E].join('\n');
  const rcWithBlk = '# user init\nexport PATH="$HOME/bin:$PATH"\n' + blkLines + '\n# tail line\n';
  const rcStripped = T12.stripLegacyProxyBlock(rcWithBlk);
  ok('S132 stripLegacyProxyBlock：移除标记块并完整保留用户内容与结尾换行（LF）', rcStripped.changed === true && rcStripped.text === '# user init\nexport PATH="$HOME/bin:$PATH"\n# tail line\n' && !rcStripped.text.includes('termux-file-bridge proxy') && !rcStripped.text.includes('HTTP_PROXY'));
  const rcCrlf = '# crlf\r\nalias a=b\r\n' + blkLines.replace(/\n/g, '\r\n') + '\r\nexport BAR=2';
  const rcCrlfOut = T12.stripLegacyProxyBlock(rcCrlf);
  ok('S132 stripLegacyProxyBlock：CRLF 换行风格保留、块在中间、文件末尾无换行也保持不变', rcCrlfOut.changed === true && rcCrlfOut.text === '# crlf\r\nalias a=b\r\nexport BAR=2');
  const rcNoBlk = '# nothing here\nexport X=1\n';
  const rcNoBlkOut = T12.stripLegacyProxyBlock(rcNoBlk);
  ok('S132 stripLegacyProxyBlock：无标记块幂等返回原文（changed=false）', rcNoBlkOut.changed === false && rcNoBlkOut.text === rcNoBlk && T12.stripLegacyProxyBlock('').changed === false);
  ok('S132 stripLegacyProxyBlock：仅含标记块的文件清成空串；缺结束标记时从开始标记起清理到文件尾', T12.stripLegacyProxyBlock(BLK_S + '\nexport A=1\n' + BLK_E + '\n').text === '' && T12.stripLegacyProxyBlock('# before\n' + BLK_S + '\nexport B=2\n').text === '# before' && T12.stripLegacyProxyBlock('# before\n' + BLK_S + '\nexport B=2\n').changed === true);
  const alive12 = pid => { try { process.kill(pid, 0); return true; } catch (e) { return false; } };
  const tmpHomeA12 = path.join(HOME, 'legacy-clean-a'); fs.mkdirSync(tmpHomeA12, { recursive: true });
  write(path.join(tmpHomeA12, '.bashrc'), '# my bashrc\nexport FOO=1\n' + blkLines + '\nalias ll="ls -l"\n');
  write(path.join(tmpHomeA12, '.zshrc'), '# my zshrc\n' + blkLines + '\nexport BAR=2\n');
  const claudeKeep12 = JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://keep.example.com', API_KEY: 'keep-me' } }, null, 2);
  write(path.join(tmpHomeA12, '.claude', 'settings.json'), claudeKeep12);
  const sleepProc12 = spawn('sleep', ['30']); await sleep(60);
  write(path.join(tmpHomeA12, '.termux-file-bridge', 'proxy', 'mihomo.pid'), String(sleepProc12.pid));
  write(path.join(tmpHomeA12, '.termux-file-bridge', 'proxy', 'proxy.json'), JSON.stringify({ pid: sleepProc12.pid, enabled: true, subUrl: 'https://old.example/sub' }));
  write(path.join(tmpHomeA12, '.termux-file-bridge', 'proxy', 'config.yaml'), 'mixed-port: 7890\n');
  write(path.join(tmpHomeA12, '.termux-file-bridge', 'bin', 'mihomo'), 'OLD BINARY');
  const cleanA12 = T12.cleanupLegacyProxyResidue(tmpHomeA12);
  const bashA12 = read(path.join(tmpHomeA12, '.bashrc')), zshA12 = read(path.join(tmpHomeA12, '.zshrc'));
  ok('S132 cleanup：移除 ~/.bashrc 与 ~/.zshrc 的旧标记块，其余用户内容/换行完整保留', cleanA12.changed === true && cleanA12.shellFiles.length === 2 && bashA12 === '# my bashrc\nexport FOO=1\nalias ll="ls -l"\n' && zshA12 === '# my zshrc\nexport BAR=2\n' && !bashA12.includes('termux-file-bridge proxy') && !zshA12.includes('HTTP_PROXY'));
  ok('S132 cleanup：删除旧数据目录 ~/.termux-file-bridge/proxy 与 bin/mihomo（bin 空了一并删除）', cleanA12.removedDir === true && cleanA12.removedBin === true && !fs.existsSync(path.join(tmpHomeA12, '.termux-file-bridge', 'proxy')) && !fs.existsSync(path.join(tmpHomeA12, '.termux-file-bridge', 'bin', 'mihomo')) && !fs.existsSync(path.join(tmpHomeA12, '.termux-file-bridge', 'bin')));
  ok('S132 cleanup：非本扩展进程（cmdline 不含文件桥旧内核路径）绝不误杀，但目录照删', cleanA12.killed.length === 0 && alive12(sleepProc12.pid) === true && cleanA12.errors.length === 0);
  ok('S132 cleanup：~/.claude/settings.json 字节级原样不动', read(path.join(tmpHomeA12, '.claude', 'settings.json')) === claudeKeep12 && JSON.parse(read(path.join(tmpHomeA12, '.claude', 'settings.json'))).env.API_KEY === 'keep-me');
  try { sleepProc12.kill('SIGKILL'); } catch (e) {}
  const cleanA2 = T12.cleanupLegacyProxyResidue(tmpHomeA12);
  ok('S132 cleanup 幂等：第二次调用 changed=false、无 shell 文件变化、不删不存在的东西', cleanA2.changed === false && cleanA2.shellFiles.length === 0 && cleanA2.killed.length === 0 && cleanA2.removedDir === false && cleanA2.removedBin === false && read(path.join(tmpHomeA12, '.bashrc')) === bashA12);
  const tmpHomeMissing12 = path.join(HOME, 'legacy-clean-empty'); fs.mkdirSync(tmpHomeMissing12, { recursive: true });
  const cleanMissing12 = T12.cleanupLegacyProxyResidue(tmpHomeMissing12);
  ok('S132 cleanup：shell 文件不存在 / 无旧目录时无异常、无新文件、changed=false', cleanMissing12.changed === false && cleanMissing12.errors.length === 0 && !fs.existsSync(path.join(tmpHomeMissing12, '.bashrc')) && !fs.existsSync(path.join(tmpHomeMissing12, '.zshrc')) && !fs.existsSync(path.join(tmpHomeMissing12, '.termux-file-bridge')));
  const tmpHomeOwn12 = path.join(HOME, 'legacy-clean-own'); fs.mkdirSync(tmpHomeOwn12, { recursive: true });
  const ownBin12 = path.join(tmpHomeOwn12, '.termux-file-bridge', 'bin', 'mihomo');
  const ownProc12 = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', ownBin12]); await sleep(100);
  ok('S132 假旧内核进程命令行确实含文件桥旧内核路径（清理前存活）', alive12(ownProc12.pid) === true && T12.isLegacyBridgeMihomoProcess(ownProc12.pid, ownBin12) === true);
  write(path.join(tmpHomeOwn12, '.termux-file-bridge', 'proxy', 'mihomo.pid'), String(ownProc12.pid));
  write(ownBin12, 'OLD BINARY');
  write(path.join(tmpHomeOwn12, '.bashrc'), blkLines + '\nexport KEEP=1\n');
  const cleanOwn12 = T12.cleanupLegacyProxyResidue(tmpHomeOwn12);
  let ownDead12 = false; for (let i = 0; i < 30 && !ownDead12; i++) { if (!alive12(ownProc12.pid)) ownDead12 = true; else await sleep(30); }
  try { if (alive12(ownProc12.pid)) ownProc12.kill('SIGKILL'); } catch (e) {}
  ok('S132 cleanup：pid 记录且 /proc/<pid>/cmdline 含 .termux-file-bridge/bin/mihomo → 停掉本扩展旧内核进程并清理全部残留', cleanOwn12.killed.includes(ownProc12.pid) && ownDead12 === true && !fs.existsSync(path.join(tmpHomeOwn12, '.termux-file-bridge', 'proxy')) && !fs.existsSync(ownBin12) && read(path.join(tmpHomeOwn12, '.bashrc')) === 'export KEEP=1\n');
  const tmpHomePidJson12 = path.join(HOME, 'legacy-clean-pidjson'); fs.mkdirSync(path.join(tmpHomePidJson12, '.termux-file-bridge', 'proxy'), { recursive: true });
  write(path.join(tmpHomePidJson12, '.termux-file-bridge', 'proxy', 'proxy.json'), JSON.stringify({ pid: 4242 }));
  ok('S132 readLegacyProxyPid：无 mihomo.pid 时回退读 proxy.json 的 pid 字段', T12.readLegacyProxyPid(path.join(tmpHomePidJson12, '.termux-file-bridge', 'proxy')) === 4242);
  const tmpHomeErr12 = path.join(HOME, 'legacy-clean-err'); fs.mkdirSync(path.join(tmpHomeErr12, '.bashrc'), { recursive: true });
  write(path.join(tmpHomeErr12, '.zshrc'), blkLines + '\nexport Z=1\n');
  let errClean12 = null, errThrew12 = false; try { errClean12 = T12.cleanupLegacyProxyResidue(tmpHomeErr12); } catch (e) { errThrew12 = true; }
  ok('S132 cleanup 失败只记日志不抛出：~/.bashrc 是目录时记录 errors，其它文件（.zshrc）仍照常清理', errThrew12 === false && !!errClean12 && errClean12.errors.length >= 1 && read(path.join(tmpHomeErr12, '.zshrc')) === 'export Z=1\n' && errClean12.changed === true);
  const tmpHomeNonExt12 = path.join(HOME, 'legacy-clean-nonext'); fs.mkdirSync(path.join(tmpHomeNonExt12, '.termux-file-bridge', 'proxy'), { recursive: true });
  const otherProc12 = spawn('sleep', ['30']); await sleep(50);
  write(path.join(tmpHomeNonExt12, '.termux-file-bridge', 'proxy', 'proxy.json'), JSON.stringify({ pid: otherProc12.pid }));
  const cleanNonExt12 = T12.cleanupLegacyProxyResidue(tmpHomeNonExt12);
  ok('S132 cleanup：proxy.json 指向普通进程也不误杀（killed 空、进程仍存活）', cleanNonExt12.killed.length === 0 && alive12(otherProc12.pid) === true && !fs.existsSync(path.join(tmpHomeNonExt12, '.termux-file-bridge', 'proxy')));
  try { otherProc12.kill('SIGKILL'); } catch (e) {}

  // S133 激活时自动清理旧版残留：清理一次 + 提示一次 + 无残留静默 + 不碰 ~/.claude/settings.json
  const bashHome12 = path.join(HOME, '.bashrc'), zshHome12 = path.join(HOME, '.zshrc');
  const hadBashHome12 = fs.existsSync(bashHome12), oldBashHome12 = hadBashHome12 ? read(bashHome12) : null;
  const hadZshHome12 = fs.existsSync(zshHome12), oldZshHome12 = hadZshHome12 ? read(zshHome12) : null;
  const hadClaude12 = fs.existsSync(claudeFile12), oldClaude12 = hadClaude12 ? read(claudeFile12) : null;
  const claudeBeforeAct12 = read(claudeFile12);
  write(bashHome12, (oldBashHome12 || '# orig bash\n') + blkLines + '\n# after block\n');
  write(zshHome12, '# orig zsh\n' + blkLines + '\nexport USER_ZSH=1\n');
  write(path.join(HOME, '.termux-file-bridge', 'proxy', 'proxy.json'), JSON.stringify({ enabled: true }));
  write(path.join(HOME, '.termux-file-bridge', 'proxy', 'sub.yaml'), 'proxies: []\n');
  write(path.join(HOME, '.termux-file-bridge', 'bin', 'mihomo'), 'OLD BIN');
  configStore['syncOnStartup'] = false;
  ext.deactivate();
  const ctxClean12 = newContext();
  const infoN12 = calls.info.length;
  ext.activate(ctxClean12);
  const cleanMsg12 = calls.info.slice(infoN12).filter(m => String(m).includes('已移除旧版代理设置'));
  ok('S133 激活自动清理：移除 ~/.bashrc / ~/.zshrc 块、删除旧目录与内核文件，并提示一次「已移除旧版代理设置」', cleanMsg12.length === 1 && read(bashHome12) === '# orig bash\n# after block\n' && read(zshHome12) === '# orig zsh\nexport USER_ZSH=1\n' && !fs.existsSync(path.join(HOME, '.termux-file-bridge', 'proxy')) && !fs.existsSync(path.join(HOME, '.termux-file-bridge', 'bin', 'mihomo')) && !fs.existsSync(path.join(HOME, '.termux-file-bridge', 'bin')) && ctxClean12.globalState.get(T12.LEGACY_PROXY_CLEANUP_NOTIFIED_KEY) === true);
  ok('S133 激活清理不碰 ~/.claude/settings.json（内容字节级不变），清理后再次激活无残留完全静默', read(claudeFile12) === claudeBeforeAct12);
  write(path.join(HOME, '.termux-file-bridge', 'proxy', 'stray.txt'), 'x');
  const infoN2_12 = calls.info.length;
  ext.activate(ctxClean12);
  ok('S133 已提示过（globalState 标记）再次出现残留：对象照样清理但不再重复提示「已移除旧版代理设置」', !fs.existsSync(path.join(HOME, '.termux-file-bridge', 'proxy')) && calls.info.slice(infoN2_12).filter(m => String(m).includes('已移除旧版代理设置')).length === 0);
  ext.deactivate();
  if (hadBashHome12) fs.writeFileSync(bashHome12, oldBashHome12); else { try { fs.unlinkSync(bashHome12); } catch (e) {} }
  if (hadZshHome12) fs.writeFileSync(zshHome12, oldZshHome12); else { try { fs.unlinkSync(zshHome12); } catch (e) {} }
  if (hadClaude12) fs.writeFileSync(claudeFile12, oldClaude12); else { try { fs.unlinkSync(claudeFile12); } catch (e) {} }
  fs.rmSync(path.join(HOME, '.termux-file-bridge', 'proxy'), { recursive: true, force: true });
  fs.rmSync(path.join(HOME, '.termux-file-bridge', 'bin'), { recursive: true, force: true });
  configStore['syncOnStartup'] = true;

  // ============ v0.12.3：⚙ 设置页 UI 精简与视觉优化 ============
  const h12Main = h12.slice(0, h12.indexOf('id="secKeys"') >= 0 ? h12.indexOf('id="secKeys"') : h12.length);
  ok('S134 设置页 v0.12.3：冗余说明/编号/内部键名清理干净，旧 CSS 选择器与旧文案无残留', !['id="note"','setFoot','setVer','setItemTxt small b','.aiEntry{','.aiEntry .setBtn','.setItem input[type=checkbox]{width:24px','查看同步记录/进度','打开工作区管理','打开手机文件管理面板','打开 Git 仓库面板','在 VS Code 设置页查看全部文件桥设置'].some(x => h12Main.includes(x))
    && !/（twoWay）|（autoSync|（syncOnStartup）|（autoOpenWorkspace）|（appendProjectName）|（conflictPolicy）|（mode）/.test(h12)
    && !h12.includes('每一处改动都会先弹出确认框') && !h12.includes('每个入口显示当前供应商 / 当前模型') && !h12.includes('Claude Code / Codex / Gemini CLI 直接打开 AI 面板对应标签'));
  ok('S134 设置页 v0.12.3：自绘 switch / 卡片式胶囊单选 / AI 整卡 / 圆角 10px / 按钮 ≥40px / 窄屏媒体查询 / 明暗主题变量齐全', h12.includes('.setItem input[type=checkbox]{-webkit-appearance:none;appearance:none;width:44px;height:26px') && h12.includes('.setItem input[type=checkbox]:checked::after{transform:translateX(18px)') && h12.includes('.setRadios{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(170px,100%),1fr))') && h12.includes('.setRadios{grid-template-columns:1fr}') && h12.includes('.setRadio.on{') && h12.includes('paintChoices()') && h12.includes('.aiCard{') && h12.includes('@media (max-width:420px)') && h12.includes('border-radius:10px') && h12.includes('min-height:40px') && h12.includes('min-height:42px') && h12.includes('var(--vscode-'));
  ok('S134 设置页 v0.12.3：保留全部功能 id、4 个 AI 跳转消息与确认弹框回调，无原生 showInputBox', ['tTwoWay','tAutoSync','tSyncOnStartup','tAutoOpenWorkspace','tAppendProjectName','conflictPolicy','mode','bSetSyncNow','bSetSyncPanel','bModWs','bModMirror','bModDirect','vWsRoot','vMirrorRoot','vDirectRoot','vModeEff','bOpenFolderMgr','bOpenManager','bOpenGit','bOpenSettingsUi','bAiClaude','bAiCodex','bAiGemini','bAiQuick','vAiClaude','vAiCodex','vAiGemini','vAiQuick'].every(id => h12.includes(id))
    && ['openSyncPanel','openFolder','openManager','openGit','openSettingsUi','syncNow',"type: 'setPath'", "type: 'openAi'"].every(x => h12.includes(x)) && !extSrc12.includes('showInputBox'));
  ok('S134 AI 面板说明长句精简为「当前应用 · 配置 · 生效方式 · 密钥仅存本机」，功能按钮/表单/标签与布局结构不变', aiHtmlBack12.includes("当前应用：' + s.appLabel + ' · 配置：' + s.file + (s.file2 ? ' + ' + s.file2 : '') + (s.activation ? ' · ' + s.activation : '') + ' · 密钥仅存本机'") && !aiHtmlBack12.includes('cc-switch 直连机制') && !aiHtmlBack12.includes('点模型芯片即切换') && ['id="bABack"','id="bARefresh"','id="bAAdd"','id="bARestore"','id="tabs"','id="cards"','id="note"'].every(x => aiHtmlBack12.includes(x)));

  // ============ v0.12.3：AI 模型切换面板审计修复（测连通 / 思考强度 / 自定义模型） ============
  const T122 = ext._test;
  const extSrc122 = fs.readFileSync(path.join(__dirname, 'extension.js'), 'utf8');

  // S135 官方态统一：Claude anthropic 预设 official:true，无密钥 apply 允许；官方测连通提示统一
  await sendTo('termuxFileBridgeAi', { type: 'app', app: 'claude' });
  let as135 = lastPost('aiState');
  const anth135 = as135.providers.find(p => p.id === 'anthropic');
  ok('S135 Claude anthropic 预设标记 official:true（界面显示官方登录态），无需密钥即可 apply',
    !!anth135 && anth135.official === true);
  const errBefore135 = errPosts().length;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'apply', app: 'claude', id: 'anthropic', model: 'claude-sonnet-4-5' });
  const sj135 = JSON.parse(read(path.join(HOME, '.claude', 'settings.json')));
  ok('S135 官方 Claude 无密钥 apply 成功并写入配置（不再被「请先为...设置密钥」拦截）',
    errPosts().length === errBefore135 && sj135.env.ANTHROPIC_MODEL === 'claude-sonnet-4-5' && sj135.env.ANTHROPIC_BASE_URL === 'https://api.anthropic.com');
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'test', app: 'claude', id: 'anthropic', model: 'claude-sonnet-4-5' });
  const conn135 = lastPost('conn', p => p.id === 'anthropic');
  ok('S135 官方 Claude 测连通提示官方登录态（非「未设置密钥」），并不发网络请求',
    !!conn135 && conn135.ok === false && conn135.model === 'claude-sonnet-4-5' && conn135.msg.includes('官方登录态无需 API 端点') && conn135.msg.includes('直接运行 claude'));
  const offCodex135 = await T122.aiTest('codex', { official: true, base: '' }, '', 'gpt-5.6-sol');
  const offGem135 = await T122.aiTest('gemini', { official: true, base: '' }, '', 'gemini-3.8-flash');
  ok('S135 Codex / Gemini 官方态测连通提示统一且无网络请求',
    offCodex135.ok === false && offCodex135.msg.includes('官方登录态无需 API 端点') && offCodex135.msg.includes('codex')
    && offGem135.ok === false && offGem135.msg.includes('官方 OAuth 登录态无需 API 端点') && offGem135.msg.includes('gemini'));

  // S136 真实请求级测试：本地 mock HTTP server（Claude POST /v1/messages、Codex /models、Gemini /v1beta/models）
  const httpMod = require('http');
  const seen136 = [];
  const mockSrv136 = httpMod.createServer((req, res) => {
    let body = ''; req.on('data', c => { body += c; });
    req.on('end', () => {
      seen136.push({ method: req.method, url: req.url, headers: req.headers, body });
      const sendJson = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.url.endsWith('/v1/messages')) {
        if (req.url.startsWith('/missing/')) return sendJson(404, { type: 'error', error: { type: 'not_found_error', message: 'model not found: chosen-model' } });
        if (req.headers['x-api-key'] !== 'sk-ok') return sendJson(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
        let j = {}; try { j = JSON.parse(body || '{}'); } catch (e) {}
        if (!(Number(j.max_tokens) >= 16)) return sendJson(400, { type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens: must be >= 16' } });
        return sendJson(200, { id: 'msg_1', content: [{ type: 'text', text: 'pong' }] });
      }
      if (req.url === '/codex/models') {
        if (req.headers.authorization !== 'Bearer sk-ok') return sendJson(401, { error: { message: 'bad codex key' } });
        return sendJson(200, { data: [{ id: 'm' }] });
      }
      if (req.url === '/gemini/v1beta/models') {
        if (req.headers['x-goog-api-key'] !== 'sk-ok') return sendJson(401, { error: { message: 'gemini key invalid' } });
        return sendJson(200, { models: [] });
      }
      sendJson(404, { error: { message: 'no route' } });
    });
  });
  await new Promise(r => mockSrv136.listen(0, '127.0.0.1', r));
  mockSrv136.unref();
  const port136 = mockSrv136.address().port;
  const base136 = 'http://127.0.0.1:' + port136;
  // Claude 200：payload 用更兼容的 max_tokens:16，model 为指定当前模型，headers 齐全
  const rClaude136 = await T122.aiTest('claude', { base: base136 + '/anthropic' }, 'sk-ok', 'chosen-model');
  const reqC136 = seen136.find(r => r.url === '/anthropic/v1/messages');
  ok('S136 Claude 测连通：POST /v1/messages 携带当前模型与 max_tokens=16、headers 齐全，200 返回成功',
    rClaude136.ok === true && !!reqC136 && reqC136.method === 'POST' && JSON.parse(reqC136.body).model === 'chosen-model' && JSON.parse(reqC136.body).max_tokens === 16
    && reqC136.headers['x-api-key'] === 'sk-ok' && reqC136.headers.authorization === 'Bearer sk-ok' && reqC136.headers['anthropic-version'] === '2023-06-01' && reqC136.headers['content-type'].includes('application/json'));
  // Claude 401：显示 HTTP 状态 + 服务端 JSON message（中文可读）
  const rClaude401 = await T122.aiTest('claude', { base: base136 + '/anthropic' }, 'sk-bad', 'chosen-model');
  ok('S136 Claude 401：显示「HTTP 401：invalid x-api-key」（解析服务端 message，不刷整段 JSON）',
    rClaude401.ok === false && rClaude401.msg === 'HTTP 401：invalid x-api-key');
  // Claude 404：错误信息含状态 + message
  const rClaude404 = await T122.aiTest('claude', { base: base136 + '/missing' }, 'sk-ok', 'chosen-model');
  ok('S136 Claude 404：显示 HTTP 404 + 服务端 message',
    rClaude404.ok === false && rClaude404.msg.includes('HTTP 404') && rClaude404.msg.includes('model not found: chosen-model'));
  // Codex GET /models 200 / 401
  const rCodex136 = await T122.aiTest('codex', { base: base136 + '/codex', wireApi: 'responses' }, 'sk-ok', 'gpt-x');
  const reqX136 = seen136.find(r => r.url === '/codex/models');
  const rCodex401 = await T122.aiTest('codex', { base: base136 + '/codex', wireApi: 'responses' }, 'sk-bad', 'gpt-x');
  ok('S136 Codex 测连通：GET <base>/models Bearer 鉴权；200 成功，401 显示「HTTP 401：bad codex key」',
    rCodex136.ok === true && !!reqX136 && reqX136.method === 'GET' && reqX136.headers.authorization === 'Bearer sk-ok'
    && rCodex401.ok === false && rCodex401.msg === 'HTTP 401：bad codex key');
  // Gemini GET /v1beta/models 200 / 401
  const rGem136 = await T122.aiTest('gemini', { base: base136 + '/gemini' }, 'sk-ok', 'gemini-3.8-flash');
  const reqG136 = seen136.find(r => r.url === '/gemini/v1beta/models');
  const rGem401 = await T122.aiTest('gemini', { base: base136 + '/gemini' }, 'sk-bad', 'gemini-3.8-flash');
  ok('S136 Gemini 测连通：GET <base>/v1beta/models x-goog-api-key 鉴权；200 成功，401 显示「HTTP 401：gemini key invalid」',
    rGem136.ok === true && !!reqG136 && reqG136.method === 'GET' && reqG136.headers['x-goog-api-key'] === 'sk-ok'
    && rGem401.ok === false && rGem401.msg === 'HTTP 401：gemini key invalid');
  ok('S136 网络/超时错误统一中文原因；超长错误 message 截断到 160 字',
    T122.aiHttpErrText({ code: 'ETIMEDOUT', message: '请求超时（15 秒）' }).includes('超时')
    && T122.aiHttpErrText({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' }).includes('连接被拒绝')
    && T122.aiHttpErrText({ code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND' }).includes('域名解析失败')
    && T122.aiHttpBodyMsg(JSON.stringify({ error: { message: 'x'.repeat(300) } })).endsWith('…')
    && T122.aiHttpBodyMsg(JSON.stringify({ error: { message: 'x'.repeat(300) } })).length === 161
    && T122.aiHttpBodyMsg('{"error":{"message":"ok"}}') === 'ok');
  // 通过面板 op:test 走当前激活模型：新增 LocalMock（两个模型），激活第二个 qwen3:32b 后测连通应带当前模型而非首个
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'addCustom', app: 'claude', fields: { name: 'LocalMock', base: base136 + '/anthropic', timeoutMs: '60000', models: [
    { name: 'first-model', contextK: 64, thinking: 'low', maxOutput: 8000 },
    { name: 'qwen3:32b', contextK: 128, thinking: 'high', maxOutput: 16000 } ] } });
  let as136 = lastPost('aiState');
  const lm136 = as136.providers.find(p => p.name === 'LocalMock');
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'setKey', app: 'claude', id: lm136.id, key: 'sk-ok' });
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'apply', app: 'claude', id: lm136.id, model: 'qwen3:32b' });
  seen136.length = 0;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'test', app: 'claude', id: lm136.id, model: 'qwen3:32b' });
  const conn136a = lastPost('conn', p => p.id === lm136.id);
  const req136a = seen136.find(r => r.url === '/anthropic/v1/messages');
  ok('S136 面板测连通按「当前激活模型」发请求：请求体 model=qwen3:32b（含冒号），conn 回包带 model 与 ms',
    !!conn136a && conn136a.ok === true && conn136a.model === 'qwen3:32b' && typeof conn136a.ms === 'number' && typeof conn136a.ms === 'number'
    && !!req136a && JSON.parse(req136a.body).model === 'qwen3:32b');
  seen136.length = 0;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'test', app: 'claude', id: lm136.id });
  const conn136b = lastPost('conn', p => p.id === lm136.id);
  const req136b = seen136.find(r => r.url === '/anthropic/v1/messages');
  ok('S136 后端兜底：op:test 未显式带 model 时自动取当前激活模型 qwen3:32b（而不是 models[0]）',
    !!conn136b && conn136b.ok === true && conn136b.model === 'qwen3:32b' && !!req136b && JSON.parse(req136b.body).model === 'qwen3:32b');
  ok('S136 前端测连通：显示「测试中…」并禁用按钮防重复点击；render 用 connState 保留结果/按 app:id 隔离',
    htmlAi102.includes("bt.textContent = '测试中…'") && htmlAi102.includes("bt.disabled = true") && htmlAi102.includes("if (prev && prev.pending) return;")
    && htmlAi102.includes('const connState = {};') && htmlAi102.includes("const cst = connState[ck] || null;") && htmlAi102.includes("conn.dataset.ckey = ck")
    && htmlAi102.includes("测试模型：") && htmlAi102.includes("model: mdl") && htmlAi102.includes("const testModel = activeModel && pkModels.some(m => m.name === activeModel) ? activeModel : (pkModels[0] ? pkModels[0].name : '')"));
  await new Promise(r => mockSrv136.close(r));

  // S137 思考强度改为 AI 面板自绘单选弹层（无原生 QuickPick），预设 ov 与自定义 aiCustom 两条路径均生效/可清除/可回显
  const thinkStart137 = extSrc122.indexOf("if (m.op === 'think')");
  const thinkEnd137 = extSrc122.indexOf('function aiHtml(', thinkStart137);
  const thinkBlock137 = extSrc122.slice(thinkStart137, thinkEnd137);
  ok('S137 op:think 已移除 showQuickPick，改为前端自绘 choice 弹层（确认才写、取消不写），后端同时支持 ov 与 aiCustom 并回 ovClose',
    !thinkBlock137.includes('showQuickPick') && thinkBlock137.includes('ks.cu') && thinkBlock137.includes("postAi({ type: 'ovClose' })")
    && thinkBlock137.includes("['', 'off', 'low', 'medium', 'high']") && thinkBlock137.includes('thinkingOverride')
    && htmlAi102.includes('function renderTabs') && htmlAi102.includes("bth.id = 'bThink-' + p.id")
    && htmlAi102.includes("key: 'thinkingOverride', type: 'choice'")
    && htmlAi102.includes("v: '', t: '跟随模型预设'") && htmlAi102.includes("v: 'off', t: '关'") && htmlAi102.includes("v: 'low', t: '低'") && htmlAi102.includes("v: 'medium', t: '中'") && htmlAi102.includes("v: 'high', t: '高'")
    && htmlAi102.includes("if (f.type === 'choice')") && htmlAi102.includes("row.dataset.type = 'choice'") && htmlAi102.includes("const choiceName = 'ovc_' + f.key + '_' + (++mdlSeq);") && htmlAi102.includes("r.name = choiceName;") && htmlAi102.includes("choiceOpt") && htmlAi102.includes('.choiceOpt.on{')
    && htmlAi102.includes("if (x.dataset.type === 'choice')")
    && htmlAi102.includes("$('ovCancel').onclick = ovClose;")
    && (extSrc122.match(/showQuickPick\(/g) || []).length === 5);
  // 预设路径：deepseek 设 low 覆盖 -> apply deepseek-flash(off) 应写 4096/low；清除覆盖后回到模型自身 off
  await sendTo('termuxFileBridgeAi', { type: 'app', app: 'claude' });
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'setKey', app: 'claude', id: 'deepseek', key: 'sk-test-deepseek-123456' });
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'think', app: 'claude', id: 'deepseek', value: 'low' });
  let as137 = lastPost('aiState');
  ok('S137 预设思考覆盖：op think low 写入并刷新状态（ovClose + state thinkingOverride=low）',
    as137.providers.find(p => p.id === 'deepseek').thinkingOverride === 'low' && calls.webviewPosts.slice(-6).some(p => p.type === 'ovClose'));
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'apply', app: 'claude', id: 'deepseek', model: 'deepseek-flash' });
  const sj137 = JSON.parse(read(path.join(HOME, '.claude', 'settings.json')));
  ok('S137 预设思考覆盖生效：deepseek-flash(off) + 覆盖 low => MAX_THINKING_TOKENS=4096 / EFFORT=low',
    sj137.env.MAX_THINKING_TOKENS === '4096' && sj137.env.CLAUDE_CODE_EFFORT_LEVEL === 'low');
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'think', app: 'claude', id: 'deepseek', value: '' });
  as137 = lastPost('aiState');
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'apply', app: 'claude', id: 'deepseek', model: 'deepseek-flash' });
  const sj137b = JSON.parse(read(path.join(HOME, '.claude', 'settings.json')));
  ok('S137 清除覆盖「跟随模型预设」：state thinkingOverride 清空，apply 回到模型自身 off（MAX=0、无 EFFORT）',
    as137.providers.find(p => p.id === 'deepseek').thinkingOverride === '' && sj137b.env.MAX_THINKING_TOKENS === '0' && sj137b.env.CLAUDE_CODE_EFFORT_LEVEL === undefined);
  // 自定义路径：LocalMock 设 off 覆盖 -> apply first-model(low) 应 0；清除后回到 low(4096)
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'think', app: 'claude', id: lm136.id, value: 'off' });
  as137 = lastPost('aiState');
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'apply', app: 'claude', id: lm136.id, model: 'first-model' });
  const sj137c = JSON.parse(read(path.join(HOME, '.claude', 'settings.json')));
  ok('S137 自定义供应商思考覆盖：写入 aiCustom（而非只写 ov），apply first-model(low)+覆盖 off => MAX=0',
    as137.providers.find(p => p.id === lm136.id).thinkingOverride === 'off' && as137.providers.find(p => p.id === lm136.id).custom === true
    && sj137c.env.ANTHROPIC_MODEL === 'first-model' && sj137c.env.MAX_THINKING_TOKENS === '0');
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'think', app: 'claude', id: lm136.id, value: '' });
  as137 = lastPost('aiState');
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'apply', app: 'claude', id: lm136.id, model: 'first-model' });
  const sj137d = JSON.parse(read(path.join(HOME, '.claude', 'settings.json')));
  ok('S137 自定义清除覆盖：state thinkingOverride 清空，回到模型 thinking=low（MAX=4096 / EFFORT=low）',
    as137.providers.find(p => p.id === lm136.id).thinkingOverride === '' && sj137d.env.MAX_THINKING_TOKENS === '4096' && sj137d.env.CLAUDE_CODE_EFFORT_LEVEL === 'low');
  const errBefore137e = errPosts().length;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'think', app: 'claude', id: lm136.id, value: 'ultra' });
  ok('S137 非法思考强度取值被拒（error 且状态不变）',
    errPosts().length === errBefore137e + 1 && String(lastPost('error').msg).includes('思考强度取值无效') && lastPost('aiState').providers.find(p => p.id === lm136.id).thinkingOverride === '');
  const fsHint137 = AIF102.aiFields('claude', { name: 'H', base: 'https://h.example.com/anthropic', models: [{ name: 'm', contextK: 128, thinking: 'medium', maxOutput: 32000 }], timeoutMs: 600000, thinkingOverride: 'high' });
  ok('S137 编辑弹层提示：存在供应商思考覆盖时，模型编辑器 hint 明确提示「会优先于单模型思考设置 / 可在卡片改回跟随模型预设」',
    fsHint137.find(f => f.key === 'models').hint.includes('思考强度覆盖') && fsHint137.find(f => f.key === 'models').hint.includes('跟随模型预设'));
  // 前端渲染/卡片 badge/按钮 id 静态断言
  ok('S137 卡片显示覆盖 badge/模型 chip 标「（覆盖）」，测试/思考/编辑/删除/密钥按钮有稳定 id 且保留原协议',
    htmlAi102.includes("el('span', 'badge', '思考覆盖:' + (TL[p.thinkingOverride] || p.thinkingOverride))")
    && htmlAi102.includes("const ovTag = p.thinkingOverride ? '（覆盖）' : '';")
    && ['bKey-', 'bTest-', 'bThink-', 'bEdit-', 'bDel-'].every(pre => htmlAi102.includes("id = '" + pre + "' + p.id") || htmlAi102.includes("id='" + pre + "'") || htmlAi102.includes("'" + pre + "' + p.id"))
    && ['type: \'op\', op: \'apply\'', "op: 'setKey'", "op: 'test'", "op: 'edit'", "op: 'remove'"].every(x => htmlAi102.includes(x)));

  // S138 自定义供应商/添加模型：base 新增留空 + placeholder；编辑回显；冒号模型名；Codex 字段；编辑保存后重开回显；maxOutput 0 归一化
  const fieldsNew138 = AIF102.aiFields('claude', null);
  const baseNew138 = fieldsNew138.find(f => f.key === 'base');
  const nameNew138 = fieldsNew138.find(f => f.key === 'name');
  const fieldsCodexNew138 = AIF102.aiFields('codex', null);
  const baseCodexNew138 = fieldsCodexNew138.find(f => f.key === 'base');
  const wire138 = fieldsCodexNew138.find(f => f.key === 'wireApi');
  const to138 = fieldsCodexNew138.find(f => f.key === 'timeoutMs');
  const fieldsEdit138 = AIF102.aiFields('claude', { name: 'E', base: 'https://real.example.com/anthropic', models: [{ name: 'qwen3:32b', contextK: 256, thinking: 'high', maxOutput: 64000 }], timeoutMs: 120000 });
  ok('S138 新增自定义供应商 base URL 不再预填示例值：value 留空 + placeholder 占位（Claude/Codex）；编辑已有仍回显真实 base',
    baseNew138.value === '' && baseNew138.placeholder.includes('https://api.example.com/anthropic')
    && baseCodexNew138.value === '' && baseCodexNew138.placeholder.includes('https://api.example.com/v1')
    && fieldsEdit138.find(f => f.key === 'base').value === 'https://real.example.com/anthropic'
    && nameNew138.value === '' && !!nameNew138.placeholder
    && wire138 && wire138.type === 'select' && wire138.options.includes('responses') && wire138.options.includes('chat') && wire138.value === 'responses'
    && to138 && to138.type === 'select' && to138.value === '600000' && to138.options.some(o => o && o.v === '1200000')
    && fieldsNew138.find(f => f.key === 'models').models.length === 1 && fieldsNew138.find(f => f.key === 'models').models[0].name === '');
  ok('S138 模型卡片：默认 200k/中/32000、名称空；上下文/最大输出自定义、思考单选 .on 与 checked 同步、回车只跳下一字段不提交、删除按钮 type=button',
    htmlAi102.includes("const AI_CTX_OPTS = [32, 64, 128, 200, 256, 512, 1000, 2000]")
    && htmlAi102.includes('function focusNextModelField(cur){')
    && htmlAi102.includes("if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); focusNextModelField(ni); }")
    && htmlAi102.includes("if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); focusNextModelField(ci); }")
    && htmlAi102.includes("if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); focusNextModelField(mi); }")
    && htmlAi102.includes("if (t.closest && t.closest('.mdlCard')) { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); } return; }")
    && htmlAi102.includes("const del = el('button', 'mdlDel', '删除该模型'); del.type = 'button';")
    && htmlAi102.includes("add.type = 'button'")
    && htmlAi102.includes("maxOutput: isFinite(rawOut) && rawOut > 0 ? rawOut : 32000")
    && htmlAi102.includes("if ((d.thinking || 'medium') === o.v) { r.checked = true; lab.classList.add('on'); }")
    && htmlAi102.includes("ni.value = d.name || ''") && htmlAi102.includes("ni.placeholder = '如 claude-sonnet-4-5 / qwen3:32b'")
    && htmlAi102.includes("ctxIsCustom ? '__custom__' : String(d.contextK)") && htmlAi102.includes('ctxCustom') && htmlAi102.includes('maxCustom'));
  // 编辑自定义供应商后回显 + 停留在 aiCustom；应用新参数生效
  await sendTo('termuxFileBridgeAi', { type: 'app', app: 'claude' });
  const errBefore138 = errPosts().length;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'edit', app: 'claude', id: lm136.id, fields: { name: 'LocalMock2', base: base136 + '/anthropic', models: [{ name: 'qwen3:32b', contextK: 300, thinking: 'high', maxOutput: 128000 }, { name: 'deepseek-r1:free', contextK: 64, thinking: 'off', maxOutput: 8000 }], timeoutMs: '120000' } });
  const as138 = lastPost('aiState');
  const lm138 = as138.providers.find(p => p.id === lm136.id);
  const reopen138 = AIF102.aiFields('claude', lm138);
  ok('S138 自定义供应商编辑保存后：停留在 aiCustom（custom=true/不在预设）、字段重开完整回显（名称/冒号模型/300k/high/128000/超时 120000）',
    errPosts().length === errBefore138 && !!lm138 && lm138.custom === true && lm138.name === 'LocalMock2'
    && JSON.stringify(lm138.models) === JSON.stringify([{ name: 'qwen3:32b', contextK: 300, thinking: 'high', maxOutput: 128000 }, { name: 'deepseek-r1:free', contextK: 64, thinking: 'off', maxOutput: 8000 }])
    && lm138.timeoutMs === 120000 && as138.providers.filter(p => p.name === 'LocalMock2').length === 1
    && reopen138.find(f => f.key === 'name').value === 'LocalMock2' && reopen138.find(f => f.key === 'base').value === base136 + '/anthropic'
    && reopen138.find(f => f.key === 'models').models.length === 2 && reopen138.find(f => f.key === 'models').models[0].name === 'qwen3:32b'
    && reopen138.find(f => f.key === 'models').models[0].contextK === 300 && reopen138.find(f => f.key === 'models').models[0].thinking === 'high' && reopen138.find(f => f.key === 'models').models[0].maxOutput === 128000
    && reopen138.find(f => f.key === 'models').models[1].name === 'deepseek-r1:free'
    && reopen138.find(f => f.key === 'timeoutMs').value === '120000');
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'apply', app: 'claude', id: lm136.id, model: 'qwen3:32b' });
  const sj138 = JSON.parse(read(path.join(HOME, '.claude', 'settings.json')));
  ok('S138 编辑后的自定义供应商 apply 正确写 Claude 配置：base 为新值、上下文 300*1024=307200、输出 128000、思考 high=31999、超时 120000',
    sj138.env.ANTHROPIC_BASE_URL === base136 + '/anthropic' && sj138.env.ANTHROPIC_MODEL === 'qwen3:32b'
    && sj138.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS === '307200' && sj138.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS === '128000'
    && sj138.env.MAX_THINKING_TOKENS === '31999' && sj138.env.CLAUDE_CODE_EFFORT_LEVEL === 'high' && sj138.env.API_TIMEOUT_MS === '120000');
  // Codex 预设（maxOutput:0）编辑：aiFields 归一化 32000，直接保存不再因 maxOutput<=0 报错；wireApi / timeout 带入
  await sendTo('termuxFileBridgeAi', { type: 'app', app: 'codex' });
  let as138c = lastPost('aiState');
  const cOpen138 = as138c.providers.find(p => p.id === 'openai') || as138c.providers.find(p => p.official);
  const cFs138 = AIF102.aiFields('codex', cOpen138);
  const cModels138 = cFs138.find(f => f.key === 'models');
  const errN138c = errPosts().length;
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'edit', app: 'codex', id: cOpen138.id, fields: { name: cOpen138.name, base: cOpen138.base || '', wireApi: cOpen138.wireApi || 'responses', models: cModels138.models, timeoutMs: String(cOpen138.timeoutMs || 600000) } });
  const cBack138 = lastPost('aiState').providers.find(p => p.id === cOpen138.id);
  ok('S138 Codex 预设编辑：aiFields 把 maxOutput=0 归一化为 32000，直接保存成功不报「最大输出需为大于 0 的数字」；wire_api/超时正常带入',
    !!cOpen138 && cOpen138.official === true && cOpen138.wireApi === 'responses' && cOpen138.timeoutMs === 600000
    && cModels138.models.every(m => m.maxOutput === 32000)
    && cFs138.find(f => f.key === 'wireApi').value === 'responses' && cFs138.find(f => f.key === 'timeoutMs').value === '600000'
    && errPosts().length === errN138c && !!cBack138 && cBack138.models.every(m => m.maxOutput === 32000));
  // 自定义 Codex 供应商：wire_api=chat 保存后回显，编辑停留 aiCustom；超时下拉值保留
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'addCustom', app: 'codex', fields: { name: 'CodexMock', base: 'https://codex-mock.example/v1', wireApi: 'chat', models: [{ name: 'qwen3:32b', contextK: 128, thinking: 'medium', maxOutput: 32000 }], timeoutMs: '300000' } });
  const cx138 = lastPost('aiState').providers.find(p => p.name === 'CodexMock');
  const cxFs138 = AIF102.aiFields('codex', cx138);
  ok('S138 自定义 Codex 供应商：保存后出现在列表、wire_api=chat 与 timeout=300000 回显、模型名冒号保留',
    !!cx138 && cx138.custom === true && cx138.wireApi === 'chat' && cx138.timeoutMs === 300000 && cx138.models[0].name === 'qwen3:32b'
    && cxFs138.find(f => f.key === 'wireApi').value === 'chat' && cxFs138.find(f => f.key === 'timeoutMs').value === '300000');
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'edit', app: 'codex', id: cx138.id, fields: { name: 'CodexMock2', base: 'https://codex-mock.example/v1', wireApi: 'responses', models: [{ name: 'qwen3:32b', contextK: 256, thinking: 'low', maxOutput: 64000 }], timeoutMs: '600000' } });
  const cx138b = lastPost('aiState').providers.find(p => p.id === cx138.id);
  ok('S138 自定义 Codex 供应商编辑后停留 aiCustom、wire_api 与模型更新可回显、不产生重复条目',
    !!cx138b && cx138b.custom === true && cx138b.name === 'CodexMock2' && cx138b.wireApi === 'responses' && cx138b.timeoutMs === 600000
    && cx138b.models[0].name === 'qwen3:32b' && cx138b.models[0].contextK === 256 && cx138b.models[0].thinking === 'low' && cx138b.models[0].maxOutput === 64000
    && lastPost('aiState').providers.filter(p => p.name.startsWith('CodexMock')).length === 1);
  await sendTo('termuxFileBridgeAi', { type: 'op', op: 'remove', app: 'codex', id: cx138.id });
  const rem138 = lastPost('aiState').providers.some(p => p.id === cx138.id);
  ok('S138 自定义 Codex 供应商可删除（从列表移除）', rem138 === false);
  await sendTo('termuxFileBridgeAi', { type: 'app', app: 'claude' });
  ok('S138 全局回归：AI 面板仍无 showInputBox；showQuickPick 总数为 5（仅保留 quickSwitchAi 等非 AI 面板弹层）',
    !extSrc122.includes('showInputBox') && (extSrc122.match(/showQuickPick\(/g) || []).length === 5);


  // ============ v0.12.3：快捷键默认值 / 自定义设置 / 安全 JSONC 读写 ============
  const T123 = ext._test;
  const extSrc123 = fs.readFileSync(path.join(__dirname, 'extension.js'), 'utf8');
  const pkg123 = JSON.parse(read(path.join(__dirname, 'package.json')));
  const kb123 = pkg123.contributes.keybindings || [];

  // S139 package.json 仅有 copyPhonePath 默认快捷键；KB_COMMANDS 覆盖实质命令且排除别名
  ok('S139 package.json 版本 0.12.3，仅 copyPhonePath 有默认键位 ctrl+shift+c + when !terminalFocus，其余命令无默认键位',
    pkg123.version === '0.12.3' && kb123.length === 1 && kb123[0].command === 'termuxFileBridge.copyPhonePath'
    && kb123[0].key === 'ctrl+shift+c' && kb123[0].when === '!terminalFocus'
    && !kb123.some(k => k.command !== 'termuxFileBridge.copyPhonePath'));
  const kbCmdIds123 = T123.KB_COMMANDS.map(c => c.command);
  ok('S139 设置页快捷键清单列出全部文件桥实质命令（17 条），不重复列 menu / openWorkspaceManager 别名',
    kbCmdIds123.length === 17 && !kbCmdIds123.includes('termuxFileBridge.menu') && !kbCmdIds123.includes('termuxFileBridge.openWorkspaceManager')
    && ['termuxFileBridge.copyPhonePath','termuxFileBridge.syncNow','termuxFileBridge.openSettings','termuxFileBridge.openFolderPicker','termuxFileBridge.openManager','termuxFileBridge.openGitPanel','termuxFileBridge.openAiPanel','termuxFileBridge.openAiClaude','termuxFileBridge.openAiCodex','termuxFileBridge.openAiGemini','termuxFileBridge.quickSwitchAi','termuxFileBridge.switchMode','termuxFileBridge.migrateToShared','termuxFileBridge.showSyncProgress','termuxFileBridge.toggleAutoSync','termuxFileBridge.setWorkspaceRoot','termuxFileBridge.setMirrorRoot'].every(x => kbCmdIds123.includes(x))
    && pkg123.contributes.commands.filter(c => !['termuxFileBridge.menu','termuxFileBridge.openWorkspaceManager'].includes(c.command)).every(c => kbCmdIds123.includes(c.command)));

  // S140 组合键规范化 / 校验 / 显示
  ok('S140 组合键规范化与显示：Ctrl+Alt+K → ctrl+alt+k → Ctrl+Alt+K；Control+Option+ArrowUp → ctrl+alt+up',
    T123.normalizeKeybindingKey('Ctrl+Alt+K') === 'ctrl+alt+k' && T123.normalizeKeybindingKey('ctrl+shift+C') === 'ctrl+shift+c'
    && T123.normalizeKeybindingKey('Control+Option+ArrowUp') === 'ctrl+alt+up' && T123.displayKeybindingKey('ctrl+alt+k') === 'Ctrl+Alt+K'
    && T123.displayKeybindingKey('ctrl+shift+c') === 'Ctrl+Shift+C' && T123.displayKeybindingKey('ctrl+alt+up') === 'Ctrl+Alt+Up');
  ok('S140 校验：普通单键 / 纯修饰键 / 单 F 键均拒绝并提示需要包含 Ctrl/Alt/Shift 等修饰键；合法组合通过',
    (() => { const a = T123.validateKeybindingKey('k'), b = T123.validateKeybindingKey('Ctrl'), c = T123.validateKeybindingKey('F5'), d = T123.validateKeybindingKey('Ctrl+Alt+K');
      return !a.ok && a.msg.includes('需要包含 Ctrl/Alt/Shift 等修饰键') && !b.ok && !c.ok && c.msg.includes('需要包含 Ctrl/Alt/Shift 等修饰键') && d.ok && d.key === 'ctrl+alt+k'; })());

  // S141 JSONC 解析 / 更新（保留注释、其它条目、BOM、字符串内 // /*、尾逗号）
  ok('S141 resolveKeybindingsPath：globalStorageUri 上两级为 User 目录；缺省回退 ~/.local/share/code-server/User/keybindings.json',
    T123.resolveKeybindingsPath('/data/User/globalStorage/ext.id', HOME) === '/data/User/keybindings.json'
    && T123.resolveKeybindingsPath('', '/home/someone') === '/home/someone/.local/share/code-server/User/keybindings.json');
  const raw141 = '\uFEFF/* 顶部块注释 */\n[\n  // 保留用户条目\n  { "key": "ctrl+k", "command": "editor.action.deleteLines" },\n  { "key": "ctrl+alt+o", "command": "workbench.action.files.openFile", "when": "editorTextFocus" },\n  { "key": "ctrl+alt+s", "command": "termuxFileBridge.syncNow" },\n  { "key": "ctrl+alt+x", "command": "termuxFileBridge.copyPhonePath" },\n  { "key": "ctrl+alt+u", "command": "ext.url", "args": { "url": "https://example.com/a/*x*/" } },\n]\n';
  const parsed141 = T123.parseJsonc(raw141);
  ok('S141 parseJsonc 容错：BOM、// 与 /* */ 注释、尾逗号、字符串内 // 与 /* */ 不误处理',
    Array.isArray(parsed141) && parsed141.length === 5 && parsed141[4].args.url === 'https://example.com/a/*x*/');
  const set141 = T123.updateKeybindingsText(raw141, { type: 'set', command: 'termuxFileBridge.syncNow', key: 'Ctrl+Alt+K' });
  const entries141 = T123.parseJsonc(set141.text);
  ok('S141 自定义 syncNow：删除旧用户条目并加入新条目；其它条目原样、注释保留、BOM 保留、无临时文件',
    set141.ok && set141.changed && entries141.filter(e => e.command === 'termuxFileBridge.syncNow').length === 1
    && entries141.some(e => e.key === 'ctrl+alt+k' && e.command === 'termuxFileBridge.syncNow')
    && !entries141.some(e => e.key === 'ctrl+alt+s')
    && set141.text.includes('/* 顶部块注释 */') && set141.text.includes('// 保留用户条目')
    && set141.text.includes('{ "key": "ctrl+k", "command": "editor.action.deleteLines" }')
    && set141.text.includes('"url": "https://example.com/a/*x*/"') && set141.text.charCodeAt(0) === 0xFEFF && set141.text.includes('editorTextFocus'));
  const copySet141 = T123.updateKeybindingsText(set141.text, { type: 'set', command: 'termuxFileBridge.copyPhonePath', key: 'Ctrl+Alt+P' });
  const entriesCopy141 = T123.parseJsonc(copySet141.text);
  ok('S141 改 copyPhonePath 默认键：加入自定义键 + 负命令移除默认 ctrl+shift+c；删掉旧 copy 用户条目',
    copySet141.ok && entriesCopy141.some(e => e.key === 'ctrl+alt+p' && e.command === 'termuxFileBridge.copyPhonePath')
    && entriesCopy141.some(e => e.key === 'ctrl+shift+c' && e.command === '-termuxFileBridge.copyPhonePath')
    && !entriesCopy141.some(e => e.key === 'ctrl+alt+x') && copySet141.text.includes('// 保留用户条目'));
  const copyClear141 = T123.updateKeybindingsText(copySet141.text, { type: 'clear', command: 'termuxFileBridge.copyPhonePath' });
  const entriesClear141 = T123.parseJsonc(copyClear141.text);
  ok('S141 清除 copyPhonePath：用户条目与负命令条目都删除，其它条目与注释保留',
    copyClear141.ok && !entriesClear141.some(e => e.command === 'termuxFileBridge.copyPhonePath' || e.command === '-termuxFileBridge.copyPhonePath')
    && entriesClear141.some(e => e.command === 'editor.action.deleteLines') && copyClear141.text.includes('/* 顶部块注释 */'));
  const reset141 = T123.updateKeybindingsText(copyClear141.text, { type: 'resetAll' });
  const entriesReset141 = T123.parseJsonc(reset141.text);
  ok('S141 全部恢复默认：删净所有 termuxFileBridge.* 与负命令条目，保留其它条目与注释',
    reset141.ok && entriesReset141.length === 3 && entriesReset141.every(e => !String(e.command).includes('termuxFileBridge'))
    && reset141.text.includes('// 保留用户条目'));
  const defaultSet141 = T123.updateKeybindingsText(reset141.text, { type: 'set', command: 'termuxFileBridge.copyPhonePath', key: 'ctrl+shift+c' });
  ok('S141 copyPhonePath 设回默认键：不写自定义/负命令条目，恢复默认态',
    defaultSet141.ok && T123.parseJsonc(defaultSet141.text).every(e => !String(e.command).includes('termuxFileBridge')));
  const badKey141 = T123.updateKeybindingsText('[]', { type: 'set', command: 'termuxFileBridge.syncNow', key: 'k' });
  ok('S141 更新时校验非法组合键：返回中文错误且不改文件', !badKey141.ok && badKey141.msg.includes('需要包含 Ctrl/Alt/Shift 等修饰键'));
  let badJsonErr141 = '';
  try { T123.updateKeybindingsText('[\n  { "key": "ctrl+k", // bad\n  BAD\n]\n', { type: 'set', command: 'termuxFileBridge.syncNow', key: 'ctrl+alt+k' }); } catch (e) { badJsonErr141 = e.message; }
  ok('S141 非法 JSONC 抛出中文解析错误并声明未修改原文件', badJsonErr141.includes('keybindings.json 解析失败') && badJsonErr141.includes('未修改原文件'));

  // S142 真实文件读写 / 冲突 / 清除 / 全部恢复 / 解析失败绝不覆盖
  const gsPath123 = path.join(HOME, 'user-data-test', 'User', 'globalStorage', 'guzifeng.termux-file-bridge');
  const kbFile123 = T123.resolveKeybindingsPath(gsPath123, HOME);
  const raw142 = '// 用户注释\n[\n  { "key": "ctrl+k", "command": "editor.action.deleteLines" }\n]\n';
  write(kbFile123, raw142);
  const st142a = T123.kbGetState();
  const kbItem123 = (st, cmd) => st.items.find(i => i.command === cmd);
  ok('S142 初始 keybindings：copyPhonePath 显示 Ctrl+Shift+C（默认），其余文件桥命令显示未设置',
    st142a.error === '' && kbItem123(st142a, 'termuxFileBridge.copyPhonePath').display === 'Ctrl+Shift+C（默认）'
    && kbItem123(st142a, 'termuxFileBridge.copyPhonePath').isDefault === true && kbItem123(st142a, 'termuxFileBridge.syncNow').display === '未设置'
    && kbItem123(st142a, 'termuxFileBridge.openGitPanel').state === 'unset' && st142a.items.length === 17);
  const r142set = T123.applyKeybindingAction({ type: 'set', command: 'termuxFileBridge.syncNow', key: 'Ctrl+Alt+K' });
  const after142set = read(kbFile123);
  const parsed142set = T123.parseJsonc(after142set);
  ok('S142 自定义写入：keybindings.json 出现 {key,command}，其它条目与注释原样，原子写无 .tmp 残留',
    r142set.ok && r142set.msg.includes('立即同步') && r142set.msg.includes('Ctrl+Alt+K')
    && parsed142set.some(e => e.key === 'ctrl+alt+k' && e.command === 'termuxFileBridge.syncNow')
    && parsed142set.some(e => e.command === 'editor.action.deleteLines') && after142set.includes('// 用户注释')
    && fs.readdirSync(path.dirname(kbFile123)).filter(f => f.includes('.tmp-')).length === 0);
  ok('S142 保存后状态刷新：syncNow 显示 Ctrl+Alt+K（自定义），copy 仍默认',
    kbItem123(T123.kbGetState(), 'termuxFileBridge.syncNow').display === 'Ctrl+Alt+K' && kbItem123(T123.kbGetState(), 'termuxFileBridge.syncNow').state === 'custom'
    && kbItem123(T123.kbGetState(), 'termuxFileBridge.copyPhonePath').display === 'Ctrl+Shift+C（默认）');
  const r142conf = T123.applyKeybindingAction({ type: 'set', command: 'termuxFileBridge.openGitPanel', key: 'ctrl+alt+k' });
  ok('S142 冲突校验：被其它文件桥命令占用时拒绝保存并指出冲突命令名，文件不变',
    !r142conf.ok && r142conf.msg.includes('已被「立即同步」占用') && read(kbFile123) === after142set);
  const r142confDefault = T123.applyKeybindingAction({ type: 'set', command: 'termuxFileBridge.openGitPanel', key: 'ctrl+shift+c' });
  ok('S142 冲突校验覆盖 copyPhonePath 默认 Ctrl+Shift+C：拒绝并指出「复制手机侧目录路径」占用',
    !r142confDefault.ok && r142confDefault.msg.includes('已被「复制手机侧目录路径」占用') && read(kbFile123) === after142set);
  const r142copy = T123.applyKeybindingAction({ type: 'set', command: 'termuxFileBridge.copyPhonePath', key: 'Ctrl+Alt+P' });
  const parsed142copy = T123.parseJsonc(read(kbFile123));
  ok('S142 copyPhonePath 改键：写入自定义条目 + 负命令 -termuxFileBridge.copyPhonePath 移除默认 ctrl+shift+c',
    r142copy.ok && parsed142copy.some(e => e.key === 'ctrl+alt+p' && e.command === 'termuxFileBridge.copyPhonePath')
    && parsed142copy.some(e => e.key === 'ctrl+shift+c' && e.command === '-termuxFileBridge.copyPhonePath')
    && kbItem123(T123.kbGetState(), 'termuxFileBridge.copyPhonePath').display === 'Ctrl+Alt+P');
  const r142clearCopy = T123.applyKeybindingAction({ type: 'clear', command: 'termuxFileBridge.copyPhonePath' });
  const parsed142clearCopy = T123.parseJsonc(read(kbFile123));
  ok('S142 清除 copyPhonePath：用户条目与负命令条目消失，显示回 Ctrl+Shift+C（默认）',
    r142clearCopy.ok && !parsed142clearCopy.some(e => e.command === 'termuxFileBridge.copyPhonePath' || e.command === '-termuxFileBridge.copyPhonePath')
    && kbItem123(T123.kbGetState(), 'termuxFileBridge.copyPhonePath').display === 'Ctrl+Shift+C（默认）' && parsed142clearCopy.some(e => e.command === 'termuxFileBridge.syncNow'));
  const r142clearSync = T123.applyKeybindingAction({ type: 'clear', command: 'termuxFileBridge.syncNow' });
  ok('S142 清除自定义命令：用户条目删除并显示未设置，其它条目保留',
    r142clearSync.ok && !T123.parseJsonc(read(kbFile123)).some(e => e.command === 'termuxFileBridge.syncNow')
    && kbItem123(T123.kbGetState(), 'termuxFileBridge.syncNow').display === '未设置' && read(kbFile123).includes('editor.action.deleteLines'));
  T123.applyKeybindingAction({ type: 'set', command: 'termuxFileBridge.openGitPanel', key: 'ctrl+alt+g' });
  const r142reset = T123.applyKeybindingAction({ type: 'resetAll' });
  const parsed142reset = T123.parseJsonc(read(kbFile123));
  ok('S142 全部恢复默认：所有 termuxFileBridge.* 与负命令条目清空，其它条目/注释保留，列表恢复默认/未设置',
    r142reset.ok && parsed142reset.every(e => !String(e.command).includes('termuxFileBridge'))
    && read(kbFile123).includes('// 用户注释') && parsed142reset.some(e => e.command === 'editor.action.deleteLines')
    && kbItem123(T123.kbGetState(), 'termuxFileBridge.copyPhonePath').display === 'Ctrl+Shift+C（默认）'
    && kbItem123(T123.kbGetState(), 'termuxFileBridge.openGitPanel').display === '未设置');
  const badFileRaw142 = '// 坏文件\n[\n  BAD\n]\n';
  write(kbFile123, badFileRaw142);
  const r142bad = T123.applyKeybindingAction({ type: 'set', command: 'termuxFileBridge.syncNow', key: 'ctrl+alt+q' });
  const st142bad = T123.kbGetState();
  ok('S142 解析失败：返回中文报错、绝不覆盖原文件（字节级不变、无临时文件），状态里给出错误且默认项仍可显示',
    !r142bad.ok && r142bad.msg.includes('keybindings.json 解析失败') && read(kbFile123) === badFileRaw142
    && fs.readdirSync(path.dirname(kbFile123)).filter(f => f.includes('.tmp-')).length === 0
    && st142bad.error.includes('解析失败') && kbItem123(st142bad, 'termuxFileBridge.copyPhonePath').display === 'Ctrl+Shift+C（默认）');

  // S143 设置页 HTML / settingsState / 消息协议
  const html123 = T123.settingsPanelHtml('vscode-webview://test');
  ok('S143 设置页含「快捷键」区块（secKeys，位于 AI 区块之后），17 条命令行 + 设置按钮 + 底部按钮，不重复别名',
    html123.includes('id="secKeys"') && html123.includes('<h3>快捷键</h3>') && html123.indexOf('<h3>AI 模型切换</h3>') < html123.indexOf('<h3>快捷键</h3>')
    && html123.includes('id="kbVal-termuxFileBridge.copyPhonePath"') && html123.includes('Ctrl+Shift+C（默认）')
    && html123.includes('id="kbSet-termuxFileBridge.copyPhonePath"') && html123.includes('id="kbSet-termuxFileBridge.syncNow"')
    && ['复制手机侧目录路径','立即同步','打开设置','打开工作区管理','打开手机文件管理','打开 Git 仓库面板','打开 AI 模型切换','AI 模型切换 · Claude Code','AI 模型切换 · Codex','AI 模型切换 · Gemini CLI','AI 一键切换','切换存储模式','迁移到共享存储','查看同步记录/进度','开关变更自动同步','修改工作区目录','修改镜像目录'].every(x => html123.includes(x))
    && !html123.includes('kbVal-termuxFileBridge.menu') && !html123.includes('kbVal-termuxFileBridge.openWorkspaceManager')
    && html123.includes('id="bKbResetAll"') && html123.includes('全部恢复默认') && html123.includes('id="bKbOpenUi"') && html123.includes('打开 VS Code 快捷键页'));
  ok('S143 自绘快捷键弹层：录制区/当前值/内联错误/保存清除取消按钮与冲突检测、提示、无原生输入框',
    ['id="kbOv"','id="kbRecord"','id="kbCur"','id="kbErr"','id="kbHint"','id="kbSave"','id="kbClear"','id="kbCancel"'].every(x => html123.includes(x))
    && html123.includes('需要包含 Ctrl/Alt/Shift 等修饰键') && html123.includes('kbFindConflict') && html123.includes('已被「') && html123.includes('占用')
    && html123.includes("type: 'kbSet'") && html123.includes("type: 'kbClear'") && html123.includes("type: 'kbResetAll'") && html123.includes("type: 'openKeybindingsUi'")
    && html123.includes("m.type === 'kbClose') kbClose()") && html123.includes("$('kbErr').textContent = m.msg")
    && html123.includes('e.preventDefault()') && html123.includes('KB_BUILTIN_HINTS') && !html123.includes('showInputBox') && !html123.includes('showQuickPick'));
  write(kbFile123, '// 用户注释\n[\n  { "key": "ctrl+k", "command": "editor.action.deleteLines" }\n]\n');
  await cmd('termuxFileBridge.openSettings');
  const sp123 = panelOf('termuxFileBridgeSettings');
  let n143 = calls.webviewPosts.length;
  await sp123._msgCb({ type: 'ready' });
  let ss143 = lastPost('settingsState');
  ok('S143 settingsState 下发 keybindings：17 项、copyPhonePath 默认、其余未设置、无错误',
    !!ss143 && ss143.state.keybindings && ss143.state.keybindings.items.length === 17
    && kbItem123(ss143.state.keybindings, 'termuxFileBridge.copyPhonePath').display === 'Ctrl+Shift+C（默认）'
    && kbItem123(ss143.state.keybindings, 'termuxFileBridge.syncNow').display === '未设置' && !ss143.state.keybindings.error);
  n143 = calls.webviewPosts.length;
  await sp123._msgCb({ type: 'kbSet', command: 'termuxFileBridge.openGitPanel', key: 'Ctrl+Alt+G' });
  const posts143a = calls.webviewPosts.slice(n143);
  ok('S143 设置页 kbSet 消息：写盘 + 回 kbClose + toast + 刷新 settingsState（列表显示 Ctrl+Alt+G）',
    posts143a.some(p => p.type === 'kbClose') && posts143a.some(p => p.type === 'toast' && p.msg.includes('已保存快捷键') && p.msg.includes('Git 仓库面板'))
    && posts143a.some(p => p.type === 'settingsState' && kbItem123(p.state.keybindings, 'termuxFileBridge.openGitPanel').display === 'Ctrl+Alt+G')
    && T123.parseJsonc(read(kbFile123)).some(e => e.key === 'ctrl+alt+g' && e.command === 'termuxFileBridge.openGitPanel'));
  const before143conf = read(kbFile123);
  n143 = calls.webviewPosts.length;
  await sp123._msgCb({ type: 'kbSet', command: 'termuxFileBridge.syncNow', key: 'ctrl+alt+g' });
  const posts143b = calls.webviewPosts.slice(n143);
  ok('S143 设置页冲突：内联 error 不关弹层（无 kbClose）并指出冲突命令名，文件不写',
    posts143b.some(p => p.type === 'error' && p.msg.includes('已被「打开 Git 仓库面板」占用')) && !posts143b.some(p => p.type === 'kbClose') && read(kbFile123) === before143conf);
  n143 = calls.webviewPosts.length;
  await sp123._msgCb({ type: 'kbClear', command: 'termuxFileBridge.openGitPanel' });
  const posts143c = calls.webviewPosts.slice(n143);
  ok('S143 设置页 kbClear：删除条目并回 kbClose + toast + 状态未设置',
    posts143c.some(p => p.type === 'kbClose') && posts143c.some(p => p.type === 'toast')
    && !T123.parseJsonc(read(kbFile123)).some(e => e.command === 'termuxFileBridge.openGitPanel')
    && posts143c.some(p => p.type === 'settingsState' && p.state.keybindings.items.find(i => i.command === 'termuxFileBridge.openGitPanel').display === '未设置'));
  await sp123._msgCb({ type: 'kbSet', command: 'termuxFileBridge.syncNow', key: 'Ctrl+Alt+S' });
  n143 = calls.webviewPosts.length;
  await sp123._msgCb({ type: 'kbResetAll' });
  const posts143d = calls.webviewPosts.slice(n143);
  ok('S143 设置页全部恢复默认：清空 termux 条目、回 ovClose + toast + 状态恢复默认/未设置',
    posts143d.some(p => p.type === 'ovClose') && posts143d.some(p => p.type === 'toast' && p.msg.includes('已恢复默认快捷键'))
    && T123.parseJsonc(read(kbFile123)).every(e => !String(e.command).includes('termuxFileBridge'))
    && posts143d.some(p => p.type === 'settingsState' && p.state.keybindings.items.every(i => i.command === 'termuxFileBridge.copyPhonePath' ? i.display === 'Ctrl+Shift+C（默认）' : i.display === '未设置')));
  write(kbFile123, '// 坏文件\n[\n  BAD\n]\n');
  const badBefore143 = read(kbFile123);
  n143 = calls.webviewPosts.length;
  await sp123._msgCb({ type: 'kbSet', command: 'termuxFileBridge.syncNow', key: 'Ctrl+Alt+Q' });
  const posts143e = calls.webviewPosts.slice(n143);
  ok('S143 设置页遇坏 JSONC：内联 error 中文报错不关弹层、原文件字节级不变',
    posts143e.some(p => p.type === 'error' && p.msg.includes('keybindings.json 解析失败')) && !posts143e.some(p => p.type === 'kbClose') && read(kbFile123) === badBefore143);
  const n143e = calls.execArgs.length;
  await sp123._msgCb({ type: 'openKeybindingsUi' });
  const kbUiExec = calls.execArgs.slice(n143e).find(x => x.id === 'workbench.action.openGlobalKeybindings');
  ok('S143 打开 VS Code 快捷键页：executeCommand(workbench.action.openGlobalKeybindings, 文件桥)', !!kbUiExec && kbUiExec.args[0] === '文件桥');
  // 复制手机侧路径命令回归
  calls.clipboard = null;
  const nCop143 = calls.info.length;
  await cmd('termuxFileBridge.copyPhonePath');
  ok('S143 copyPhonePath 行为回归：写入剪贴板并提示已复制手机侧路径',
    typeof calls.clipboard === 'string' && calls.clipboard.length > 0 && calls.info.slice(nCop143).some(m => String(m).includes('已复制手机侧路径')));
  ok('S143 全局回归：extension.js 仍无 showInputBox；AI 面板不涉及 QuickPick（showQuickPick 仍仅 5 处非 AI 面板用途）',
    !extSrc123.includes('showInputBox') && (extSrc123.match(/showQuickPick\(/g) || []).length === 5);

  console.log(`\n全部通过：${passed} 项断言`);
  process.exit(0);
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });