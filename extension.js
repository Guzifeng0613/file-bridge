'use strict';
// Termux 文件桥 v0.12.3（快捷键：默认仅复制手机侧目录路径 Ctrl+Shift+C，其余命令默认无快捷键、可在设置页自绘弹层自定义；安全 JSONC 读写用户 keybindings.json 仅改 termuxFileBridge.* 条目并保留其它条目/注释，支持清除/全部恢复默认/负命令移除默认；保留 v0.12.2 AI 面板审计修复、v0.12.1 设置页 UI 精简、v0.12.0 移除内置代理与旧版残留清理及全部既有行为）
// 兼容 v0.9.3 全部图形化：所有输入/确认走面板内自绘弹层，Esc=取消/Enter=确定；Git 面板含 SSH/GitHub/远程仓库管理。
// twoWay=true（默认）双向同步：工作区与镜像互相传播增/改/删，冲突按策略（默认修改时间较新者胜出）并备份败方；
// twoWay=false 退回旧单向（工作区 -> 手机共享存储，只出不进）。点状态栏主图标 = 手动同步一次；保存自动同步可开关。
const vscode = require('vscode');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');

// 当前扩展版本：优先读同目录 package.json，读不到时用常量兜底（各面板页头/标签页显示，一眼确认装的是新版）
const EXT_VERSION = (() => { try { const p = require('./package.json'); return (p && p.version) || '0.12.3'; } catch (e) { return '0.12.3'; } })();
const DEFAULT_MIRROR_ROOT = '~/storage/shared/CodeMirror';
const TOL = 2500; // mtime 比较容差(ms)，吸收 FUSE 时间戳精度误差；容差内的疑似改动靠内容比对兜底
let out, statusBar, context, debounceTimer, syncing = false, pendingSync = false;
// v0.10.0 双向同步状态
let ignoringUntil = 0, mirrorPollTimer = null, mirrorPollIntervalMs = 0, mirrorFsWatcher = null, mirrorWatchedDir = null;
let lastMirrorSnap = null, lastTwoWayResult = null, withProgressReporter = null;
let syncPanel = null;
let settingsPanel = null;
const syncHistory = [];
let syncProgress = { phase: 'idle', message: '等待同步…', cur: 0, total: 0, running: false, summary: null, errors: [], at: 0 };

function log(msg) { const line = `[${new Date().toLocaleTimeString()}] ${msg}`; if (out && out.appendLine) out.appendLine(line); else if (process.env.BRIDGE_DEBUG) console.log('[ext]', line); }
function cfg() { return vscode.workspace.getConfiguration('termuxFileBridge'); }
function expandHome(p) { return p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p; }
function sharedRoot() { return path.join(os.homedir(), 'storage', 'shared'); }
function wsRoot() { const f = vscode.workspace.workspaceFolders; return f && f[0] ? f[0].uri.fsPath : null; }
// 把路径解析为「真实路径」：已存在部分走 realpath（穿掉符号链接），不存在的尾部按字面拼接。
// 这样「逃逸 symlink 下新建的不存在子路径」也能被正确判定（v0.8.0 修复：不再对不存在路径退回字面解析）。
function realResolve(p) {
  let cur = path.resolve(String(p || ''));
  const tail = [];
  for (;;) {
    try { const rp = fs.realpathSync(cur); return tail.length ? path.join.apply(path, [rp].concat(tail.reverse())) : rp; }
    catch (e) {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(String(p || ''));
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}
function underShared(p) {
  const r = realResolve(expandHome(String(p || '')));
  return sharedRoots().some(b => r === b || r.startsWith(b + path.sep));
}
// 是否指向手机共享存储根（字面路径 / realpath / /sdcard / /storage/emulated/0 任一别名）——删根保护用
function isSharedRoot(p) {
  const r = realResolve(p);
  return sharedRoots().includes(r);
}
// 界面用的短路径：家目录 → ~，共享存储 → 内部存储（少显示长斜杠路径）
function shortPath(p) {
  if (!p) return '';
  const home = os.homedir();
  const rp = path.resolve(String(p));
  const root = path.resolve(sharedRoot());
  if (rp === root) return '内部存储';
  if (rp.startsWith(root + path.sep)) return '内部存储' + rp.slice(root.length);
  if (rp === home) return '~';
  if (rp.startsWith(home + path.sep)) return '~' + rp.slice(home.length);
  return String(p);
}
function mode() {
  const ov = context.workspaceState.get('modeOverride');
  if (ov && ov !== 'auto') return ov;
  const m = cfg().get('mode', 'auto');
  if (m !== 'auto') return m;
  const r = wsRoot();
  return r && underShared(r) ? 'direct' : 'mirror';
}
// v0.9.2：~ 展开；相对路径按家目录展开（不按进程 cwd，避免 code-server 启动目录不确定把镜像带偏）；~user 之类不展开
function expandHomePath(p) {
  const s0 = String(p === undefined || p === null ? '' : p).trim();
  if (!s0) return '';
  if (s0 === '~') return os.homedir();
  if (s0.startsWith('~/')) return path.join(os.homedir(), s0.slice(2));
  if (path.isAbsolute(s0)) return s0;
  return path.join(os.homedir(), s0);
}
// mirrorRoot 设置的容错读取：空串 / 空白 / 非字符串 / 读取异常 → 默认 ~/storage/shared/CodeMirror
function mirrorRootRaw() {
  let v;
  try { v = cfg().get('mirrorRoot', DEFAULT_MIRROR_ROOT); } catch (e) { v = ''; }
  const s0 = (v === undefined || v === null) ? '' : String(v).trim();
  return s0 || DEFAULT_MIRROR_ROOT;
}
// mirrorRoot 的绝对路径（空/非法回退默认；相对路径按家目录展开）
function mirrorRootAbs() {
  try {
    const raw = mirrorRootRaw();
    const abs = path.resolve(expandHomePath(raw));
    if (!raw || !abs) throw new Error('empty');
    return abs;
  } catch (e) {
    return path.resolve(expandHomePath(DEFAULT_MIRROR_ROOT));
  }
}
function mirrorDir() {
  const base = mirrorRootAbs();
  const r = wsRoot();
  if (!r) return base;
  return cfg().get('appendProjectName', true) ? path.join(base, path.basename(r)) : base;
}
function excludes() { return cfg().get('exclude', ['.git', 'node_modules']); }
function autoSync() {
  const ov = context.workspaceState.get('autoSync');
  return ov === undefined ? cfg().get('autoSync', false) : ov;
}
function lastSync() { return context.workspaceState.get('lastSync', 0); }
function setLastSync(t) { return context.workspaceState.update('lastSync', t); }

function warnNoWs() { vscode.window.showWarningMessage('文件桥：请先打开一个文件夹。'); }
function warnStorage() {
  log('未检测到共享存储 ~/storage/shared');
  vscode.window.showErrorMessage('文件桥：未检测到共享存储。请在 Termux 里执行 termux-setup-storage 并点 ALLOW 后重试。');
}

async function stat(p) { try { return await fsp.stat(p); } catch (e) { return null; } }
// 工作区侧遍历：收集文件相对路径；可选把目录相对路径也收进 dirs（空目录也要镜像）
async function walk(dir, base, ex, acc, dirs) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return acc; }
  for (const ent of entries) {
    if (ex.includes(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (dirs) dirs.push(path.relative(base, full));
      await walk(full, base, ex, acc, dirs);
    } else if (ent.isFile()) acc.push(path.relative(base, full));
  }
  return acc;
}
// 镜像侧清理用：文件 + 符号链接都算可清理项（工作区侧不镜像 symlink）
async function walkClean(dir, base, ex, acc, dirs) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return acc; }
  for (const ent of entries) {
    if (ex.includes(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (dirs) dirs.push(path.relative(base, full));
      await walkClean(full, base, ex, acc, dirs);
    } else acc.push(path.relative(base, full));
  }
  return acc;
}
async function sameContent(a, b) {
  const [ba, bb] = await Promise.all([fsp.readFile(a), fsp.readFile(b)]);
  return ba.equals(bb);
}
async function mkdirTree(src, dst) {
  await fsp.mkdir(dst, { recursive: true });
  let ents;
  try { ents = await fsp.readdir(src, { withFileTypes: true }); } catch (e) { return; }
  for (const e of ents) if (e.isDirectory()) await mkdirTree(path.join(src, e.name), path.join(dst, e.name));
}
async function copyPreserve(src, dst) {
  await fsp.mkdir(path.dirname(dst), { recursive: true });
  await fsp.copyFile(src, dst);
  const s = await fsp.stat(src);
  try { await fsp.utimes(dst, s.atime, s.mtime); } catch (e) { /* FUSE 可能不支持，忽略 */ }
}

// 单向更新：工作区 -> 镜像。工作区是唯一事实源：
// 新增/改动一律覆盖过去，镜像里多出来的文件/空目录一律删除；绝不读回、绝不改工作区。
// 返回 true=成功，false=被拒绝/失败（面板 toast 按结果提示）。
async function push(silent) {
  const root = wsRoot(); if (!root) { warnNoWs(); return false; }
  if (mode() !== 'mirror') {
    if (!silent) vscode.window.showInformationMessage('文件桥：当前为直连模式，工作区本身就在手机可见目录，无需更新镜像。');
    return false;
  }
  if (syncing) {
    if (!silent) vscode.window.showInformationMessage('文件桥：正在更新中，请稍候…');
    return false;
  }
  if (!fs.existsSync(sharedRoot())) { warnStorage(); return false; }
  const mir = mirrorDir(), ex = excludes(), ls = lastSync();
  const mirAbs = path.resolve(mir), rootAbs = path.resolve(root);
  const mirR = realResolve(mirAbs), rootR = realResolve(rootAbs);
  if (mirAbs === rootAbs || mirR === rootR) {
    const msg = '文件桥：镜像目录不能与工作区相同（同路径复制会毁文件），已拒绝更新';
    log(msg); if (!silent) vscode.window.showErrorMessage(msg);
    return false;
  }
  // 工作区位于镜像目录内部（镜像被配成了工作区的上级）：清理段会误删兄弟项目文件，必须拒绝
  if (rootAbs.startsWith(mirAbs + path.sep) || rootR.startsWith(mirR + path.sep)) {
    const msg = '文件桥：镜像目录不能是工作区的上级目录（请把 mirrorRoot 指到别处，或开启 appendProjectName）';
    log(msg); if (!silent) vscode.window.showErrorMessage(msg);
    return false;
  }
  // v0.9.2：镜像落在工作区内部也直接拒绝（会自我复制、污染工作区、文件管理器里还找不到）
  if (mirAbs.startsWith(rootAbs + path.sep) || mirR.startsWith(rootR + path.sep)) {
    const msg = '文件桥：镜像目录不能在工作区内部（会自我复制并污染工作区），请把 mirrorRoot 改到手机共享存储（📂 工作区管理 →「镜像目录」）';
    log(msg); if (!silent) vscode.window.showErrorMessage(msg);
    return false;
  }
  const mirInsideWs = false; // v0.9.2：工作区内部镜像已在上方直接拒绝
  if (!underShared(mir)) {
    const msg = '文件桥：镜像目录不在手机共享存储下，文件管理器将看不到它';
    log(msg); if (!silent) vscode.window.showWarningMessage(msg);
  }
  syncing = true; renderStatus();
  let ok = true;
  try {
    const srcDirs = [];
    const srcFiles = await walk(root, root, ex, [], srcDirs);
    const srcSet = new Set(srcFiles);
    let copied = 0, deleted = 0, pruned = 0;
    // 空目录也镜像（源侧目录集 → mkdir -p）
    for (const rel of srcDirs) {
      const d = path.join(mir, rel);
      if (mirInsideWs && (path.resolve(d) === mirAbs || path.resolve(d).startsWith(mirAbs + path.sep))) continue;
      await fsp.mkdir(d, { recursive: true });
    }
    for (const rel of srcFiles) {
      const s = path.join(root, rel), d = path.join(mir, rel);
      if (mirInsideWs && path.resolve(s).startsWith(mirAbs + path.sep)) continue; // 防镜像自我复制
      const ss = await stat(s), ds = await stat(d);
      if (!ss) continue;
      if (process.env.BRIDGE_DEBUG) console.log('[dbg] %s ss.mtime=%s ds.mtime=%s ls=%s size=%s/%s', rel, ss.mtimeMs, ds && ds.mtimeMs, ls, ss.size, ds && ds.size);
      if (!ds || !ds.isFile() || ds.size !== ss.size || Math.abs(ds.mtimeMs - ss.mtimeMs) > TOL) {
        await copyPreserve(s, d); copied++;
      } else if (ss.mtimeMs >= ls - 3000 || ds.mtimeMs >= ls - 3000 || Math.abs(ss.mtimeMs - ds.mtimeMs) > 2) {
        // 容差内：近期碰过、或两端 mtime 不一致（回拨/解压带旧时间戳）→ 内容比对兜底
        if (!(await sameContent(s, d))) { await copyPreserve(s, d); copied++; }
      }
    }
    const mirDirs = [];
    const mirFiles = await walkClean(mir, mir, ex, [], mirDirs);
    for (const rel of mirFiles) {
      if (srcSet.has(rel)) continue;
      try { await fsp.unlink(path.join(mir, rel)); deleted++; } catch (e) { /* 已被删，忽略 */ }
    }
    // 清理镜像里工作区已不存在的空目录（自底向上；源侧仍存在的目录不动，含刚建好的合法空目录）
    const srcDirSet = new Set(srcDirs);
    const mirDirsDesc = mirDirs.slice().sort((a, b) => b.split(path.sep).length - a.split(path.sep).length);
    for (const rel of mirDirsDesc) {
      if (srcDirSet.has(rel)) continue;
      try { await fsp.rmdir(path.join(mir, rel)); pruned++; } catch (e) { /* 非空或已删，忽略 */ }
    }
    await setLastSync(Date.now());
    if (process.env.BRIDGE_DEBUG) console.log('[dbg] setLastSync=%s silent=%s', Date.now(), silent);
    log(`单向更新完成：更新${copied} 删除${deleted}${pruned ? ' 清空目录' + pruned : ''} → ${mir}`);
    if (!silent) vscode.window.showInformationMessage(`文件桥：单向更新完成（更新${copied}，删除${deleted}），手机目录已与工作区一致。`);
  } catch (e) {
    ok = false;
    log('更新失败：' + e.message);
    if (!silent) vscode.window.showErrorMessage('文件桥更新失败：' + e.message);
  } finally {
    syncing = false; renderStatus();
    if (pendingSync) { pendingSync = false; setTimeout(() => { push(true); }, 300); }
  }
  return ok;
}

// ================= v0.10.0 双向同步引擎（twoWay=true） =================
let syncEventsLog = [];
function twoWayOn() { try { return cfg().get('twoWay', true) !== false; } catch (e) { return true; } }
function pollMs() { const v = Number(cfg().get('pollMs', 2500)); return (isFinite(v) && v >= 500) ? Math.min(v, 60000) : 2500; }
function conflictPolicy() { const v = String(cfg().get('conflictPolicy', 'newer') || 'newer'); return ['newer', 'workspace', 'mirror'].includes(v) ? v : 'newer'; }
function bridgeDataRoot() { return path.join(os.homedir(), '.termux-file-bridge'); }
function syncStatePath(root) { const h = crypto.createHash('sha256').update(path.resolve(String(root || ''))).digest('hex').slice(0, 16); return path.join(bridgeDataRoot(), 'sync-state', h + '.json'); }
function conflictsRoot(ts) { return path.join(bridgeDataRoot(), 'conflicts', ts); }
async function sha256File(p) { const b = await fsp.readFile(p); return crypto.createHash('sha256').update(b).digest('hex'); }
function loadBaseline(root, mir) {
  try {
    const raw = fs.readFileSync(syncStatePath(root), 'utf8');
    const o = JSON.parse(raw);
    if (!o || typeof o !== 'object' || !o.files || typeof o.files !== 'object') return null;
    if (mir && path.resolve(String(o.mirror || '')) !== path.resolve(String(mir))) return null; // 镜像目录换了 → 重新握手，不把新空目录当删除
    return { files: o.files, dirs: Array.isArray(o.dirs) ? o.dirs : [], mirror: o.mirror, updatedAt: o.updatedAt || 0 };
  } catch (e) { return null; }
}
function saveBaseline(root, obj) {
  const fp = syncStatePath(root);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = fp + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, JSON.stringify(Object.assign({ version: 1, root: path.resolve(root), updatedAt: Date.now() }, obj), null, 2));
  fs.renameSync(tmp, fp);
}
async function atomicCopy(src, dst) {
  await fsp.mkdir(path.dirname(dst), { recursive: true });
  const tmp = dst + '.tmp-tfb-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  try {
    await fsp.copyFile(src, tmp);
    const s = await fsp.stat(src);
    try { await fsp.utimes(tmp, s.atime, s.mtime); } catch (e) { /* FUSE 可能不支持，忽略 */ }
    await fsp.rename(tmp, dst);
  } catch (e) { try { await fsp.unlink(tmp); } catch (e2) {} throw e; }
}
async function scanDirsOnly(root, ex) {
  const dirs = [];
  async function rec(dir, relDir) {
    let entries; try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      if (ex.includes(ent.name)) continue;
      if (!ent.isDirectory()) continue;
      const rel = relDir ? relDir + '/' + ent.name : ent.name;
      dirs.push(rel);
      await rec(path.join(dir, ent.name), rel);
    }
  }
  if (fs.existsSync(root)) await rec(root, '');
  return dirs;
}
// 扫描一侧：先 stat；只有 size/mtime 与基线不同（或基线没有）才算 sha256。基线记录各侧实际 mtime，避免 FUSE 时间戳误差导致循环触发
async function twoWayScan(root, ex, base, side, onFile) {
  const files = new Map(); const dirs = [];
  async function rec(dir, relDir) {
    let entries; try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      if (ex.includes(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = relDir ? relDir + '/' + ent.name : ent.name;
      if (ent.isDirectory()) { dirs.push(rel); await rec(full, rel); }
      else if (ent.isFile()) {
        let st; try { st = await fsp.stat(full); } catch (e) { continue; }
        const b = base && base.files ? base.files[rel] : null;
        const bm = b ? (side === 'ws' ? (b.wsMtimeMs !== undefined ? b.wsMtimeMs : b.mtimeMs) : (b.mirMtimeMs !== undefined ? b.mirMtimeMs : b.mtimeMs)) : undefined;
        let sha;
        if (b && b.sha256 && st.size === b.size && bm !== undefined && Math.abs(st.mtimeMs - bm) <= 2) sha = b.sha256;
        else { try { sha = await sha256File(full); } catch (e) { continue; } }
        files.set(rel, { size: st.size, mtimeMs: st.mtimeMs, sha256: sha });
        if (onFile) onFile(files.size);
      }
    }
  }
  if (fs.existsSync(root)) await rec(root, '');
  return { files, dirs, exists: fs.existsSync(root) };
}
function emitProgress(phase, cur, total, message, extra) {
  const st = Object.assign({}, syncProgress, { phase, cur, total, message, at: Date.now(), running: phase !== 'done' && phase !== 'error' }, extra || {});
  syncProgress = st;
  syncEventsLog.push({ phase, cur, total, message, at: st.at });
  if (syncEventsLog.length > 300) syncEventsLog.splice(0, syncEventsLog.length - 300);
  if (withProgressReporter && message) {
    let inc = 0;
    if (phase === 'sync' && total > 0) inc = 100 / total;
    else if (phase === 'done') inc = 0;
    try { withProgressReporter.report({ message: message, increment: inc }); } catch (e) { /* 忽略进度上报错误 */ }
  }
  if (syncPanel) { try { syncPanel.webview.postMessage({ type: 'syncProgress', state: st }); } catch (e) { /* 忽略 */ } }
  if (settingsPanel) { try { settingsPanel.webview.postMessage({ type: 'syncProgress', state: st }); } catch (e) { /* 忽略 */ } }
  renderStatus();
}
function pushSyncHistory(rec) {
  syncHistory.unshift(rec);
  if (syncHistory.length > 20) syncHistory.length = 20;
  if (syncPanel) { try { syncPanel.webview.postMessage({ type: 'syncHistory', history: syncHistory }); } catch (e) {} }
}
async function backupConflict(ts, rel, srcPath) {
  const dst = path.join(conflictsRoot(ts), rel);
  await atomicCopy(srcPath, dst);
  return dst;
}

async function runTwoWaySync(opts) {
  opts = opts || {};
  if (opts.useWithProgress && vscode.window.withProgress && vscode.ProgressLocation) {
    return await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: '文件桥：启动校验与双向同步', cancellable: false }, async progress => {
      withProgressReporter = progress;
      try { return await runTwoWayCore(opts); } finally { withProgressReporter = null; }
    });
  }
  return await runTwoWayCore(opts);
}

async function runTwoWayCore(opts) {
  const silent = !!opts.silent;
  const t0 = Date.now();
  const root = wsRoot();
  const emptyRes = { ok: false, scanned: 0, updated: 0, pulled: 0, deleted: 0, conflicts: 0, backedUp: [], actions: [], errors: [], durationMs: 0, trigger: opts.trigger || 'manual' };
  if (!root) { if (!silent) warnNoWs(); return emptyRes; }
  if (mode() !== 'mirror') { if (!silent) vscode.window.showInformationMessage('文件桥：当前为直连模式，工作区本身就在手机可见目录，无需同步镜像。'); return emptyRes; }
  if (syncing) { pendingSync = true; if (!silent) vscode.window.showInformationMessage('文件桥：正在同步中，请稍候…'); return Object.assign({}, emptyRes, { busy: true }); }
  if (!fs.existsSync(sharedRoot())) { warnStorage(); return emptyRes; }
  const mir = mirrorDir();
  const mirAbs = path.resolve(mir), rootAbs = path.resolve(root);
  const mirR = realResolve(mirAbs), rootR = realResolve(rootAbs);
  if (mirAbs === rootAbs || mirR === rootR) {
    const msg = '文件桥：镜像目录不能与工作区相同（同路径复制会毁文件），已拒绝同步';
    log(msg); if (!silent) vscode.window.showErrorMessage(msg); return emptyRes;
  }
  if (rootAbs.startsWith(mirAbs + path.sep) || rootR.startsWith(mirR + path.sep)) {
    const msg = '文件桥：镜像目录不能是工作区的上级目录（请把 mirrorRoot 指到别处，或开启 appendProjectName）';
    log(msg); if (!silent) vscode.window.showErrorMessage(msg); return emptyRes;
  }
  if (mirAbs.startsWith(rootAbs + path.sep) || mirR.startsWith(rootR + path.sep)) {
    const msg = '文件桥：镜像目录不能在工作区内部（会自我复制并污染工作区），请把 mirrorRoot 改到手机共享存储（📂 工作区管理 →「镜像目录」）';
    log(msg); if (!silent) vscode.window.showErrorMessage(msg); return emptyRes;
  }
  if (!underShared(mir)) {
    const msg = '文件桥：镜像目录不在手机共享存储下，文件管理器将看不到它';
    log(msg); if (!silent) vscode.window.showWarningMessage(msg);
  }
  if (opts.showPanel) openSyncPanel();
  syncing = true;
  const ex = excludes();
  const stats = Object.assign({}, emptyRes, { ok: true });
  const base = loadBaseline(root, mir);
  stats.firstHandshake = !base;
  syncEventsLog = [];
  emitProgress('scan', 0, 0, '校验 0 个文件', { summary: null, errors: [] });
  log(`开始${stats.firstHandshake ? '首次握手' : '双向校验'}：${shortPath(root)} ↔ ${shortPath(mir)}（策略 ${conflictPolicy()}）`);
  let finalDirs = [];
  try {
    const W = await twoWayScan(root, ex, base, 'ws', n => { if (n <= 3 || n % 5 === 0) emitProgress('scan', n, 0, `校验 ${n} 个文件`); });
    const M = await twoWayScan(mir, ex, base, 'mir', n => { if (n <= 3 || n % 5 === 0) emitProgress('scan', n + W.files.size, 0, `校验 ${n + W.files.size} 个文件`); });
    const union = new Set([...W.files.keys(), ...M.files.keys()]);
    stats.scanned = union.size; stats.wsFiles = W.files.size; stats.mirFiles = M.files.size;
    emitProgress('scan', stats.wsFiles + stats.mirFiles, stats.wsFiles + stats.mirFiles, `校验 ${union.size}/${union.size}`);
    const baseFiles = base ? base.files : {};
    const baseDirs = new Set(base && base.dirs ? base.dirs : []);
    // 计划
    const plan = [];
    for (const rel of union) {
      const w = W.files.get(rel), m = M.files.get(rel), b = baseFiles[rel];
      const bh = b ? b.sha256 : undefined;
      const wChanged = w ? (!b || w.sha256 !== bh) : !!b;
      const mChanged = m ? (!b || m.sha256 !== bh) : !!b;
      if (!w && !m) continue;
      if (w && m && w.sha256 === m.sha256) continue;
      if (wChanged && !mChanged) {
        if (w) plan.push({ rel, op: 'push' });
        else plan.push({ rel, op: 'deleteMirror' });
      } else if (!wChanged && mChanged) {
        if (m) plan.push({ rel, op: 'pull' });
        else plan.push({ rel, op: 'deleteWorkspace' });
      } else if (wChanged && mChanged) {
        const pol = conflictPolicy();
        let win;
        if (pol === 'workspace') win = 'workspace';
        else if (pol === 'mirror') win = 'mirror';
        else {
          // newer：默认修改时间较新一方胜出；一边删一边改时保留仍存在（被修改）的一方
          if (w && m) win = (w.mtimeMs > m.mtimeMs + 1) ? 'workspace' : ((m.mtimeMs > w.mtimeMs + 1) ? 'mirror' : 'workspace');
          else if (w) win = 'workspace';
          else win = 'mirror';
        }
        if (win === 'workspace') plan.push({ rel, op: w ? 'conflictPush' : 'conflictDeleteMirror', conflict: 'workspace' });
        else plan.push({ rel, op: m ? 'conflictPull' : 'conflictDeleteWorkspace', conflict: 'mirror' });
      }
    }
    // 应用的最终内容与“扫描时看到的”两侧 stat（用于写基线）：
    // 不用同步结束后再 stat 的实时值——若外部恰在同步过程中改了源文件/目标文件，实时 stat 会把新 mtime 配旧 hash，导致轮询缓存误判“没变”而永久漏同步。
    // 写入新文件时目标侧 mtime 记为源侧扫描 mtime（atomicCopy 会 utimes 成该时间）；FUSE 若取整导致偏差，下次只会多算一次 hash 然后对齐，不会丢改动。
    const finalMap = new Map();
    for (const rel of union) {
      const w = W.files.get(rel), m = M.files.get(rel);
      if (w && m) finalMap.set(rel, { sha: w.sha256, wsMtimeMs: w.mtimeMs, wsSize: w.size, mirMtimeMs: m.mtimeMs, mirSize: m.size });
      else if (w) finalMap.set(rel, { sha: w.sha256, wsMtimeMs: w.mtimeMs, wsSize: w.size, mirMtimeMs: w.mtimeMs, mirSize: w.size });
      else if (m) finalMap.set(rel, { sha: m.sha256, wsMtimeMs: m.mtimeMs, wsSize: m.size, mirMtimeMs: m.mtimeMs, mirSize: m.size });
    }
    const statFrom = (w, m) => {
      if (w) return { sha: w.sha256, wsMtimeMs: w.mtimeMs, wsSize: w.size, mirMtimeMs: w.mtimeMs, mirSize: w.size };
      return { sha: m.sha256, wsMtimeMs: m.mtimeMs, wsSize: m.size, mirMtimeMs: m.mtimeMs, mirSize: m.size };
    };
    const failed = new Set();
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const totalSync = plan.length;
    emitProgress('sync', 0, totalSync, `同步 0/${totalSync}`, { summary: null });
    for (let i = 0; i < plan.length; i++) {
      const a = plan[i]; const rel = a.rel;
      const wp = path.join(root, rel), mp = path.join(mir, rel);
      try {
        if (a.op === 'push') { const w = W.files.get(rel); await atomicCopy(wp, mp); stats.updated++; finalMap.set(rel, statFrom(w, null)); stats.actions.push({ op: 'push', rel }); }
        else if (a.op === 'pull') { const m = M.files.get(rel); await atomicCopy(mp, wp); stats.pulled++; finalMap.set(rel, statFrom(null, m)); stats.actions.push({ op: 'pull', rel }); }
        else if (a.op === 'deleteMirror') { try { await fsp.unlink(mp); stats.deleted++; } catch (e) { if (e.code !== 'ENOENT') throw e; } finalMap.delete(rel); stats.actions.push({ op: 'deleteMirror', rel }); }
        else if (a.op === 'deleteWorkspace') { try { await fsp.unlink(wp); stats.deleted++; } catch (e) { if (e.code !== 'ENOENT') throw e; } finalMap.delete(rel); stats.actions.push({ op: 'deleteWorkspace', rel }); }
        else if (a.op === 'conflictPush') {
          if (M.files.has(rel)) { const bp = await backupConflict(ts, rel, mp); stats.backedUp.push(bp); }
          const w = W.files.get(rel); await atomicCopy(wp, mp); stats.conflicts++; stats.updated++; finalMap.set(rel, statFrom(w, null)); stats.actions.push({ op: 'conflict', winner: 'workspace', rel, backup: stats.backedUp[stats.backedUp.length - 1] || '' });
        } else if (a.op === 'conflictPull') {
          if (W.files.has(rel)) { const bp = await backupConflict(ts, rel, wp); stats.backedUp.push(bp); }
          const m = M.files.get(rel); await atomicCopy(mp, wp); stats.conflicts++; stats.pulled++; finalMap.set(rel, statFrom(null, m)); stats.actions.push({ op: 'conflict', winner: 'mirror', rel, backup: stats.backedUp[stats.backedUp.length - 1] || '' });
        } else if (a.op === 'conflictDeleteMirror') {
          if (M.files.has(rel)) { const bp = await backupConflict(ts, rel, mp); stats.backedUp.push(bp); }
          try { await fsp.unlink(mp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
          stats.conflicts++; stats.deleted++; finalMap.delete(rel); stats.actions.push({ op: 'conflict', winner: 'workspace', rel, deleted: true });
        } else if (a.op === 'conflictDeleteWorkspace') {
          if (W.files.has(rel)) { const bp = await backupConflict(ts, rel, wp); stats.backedUp.push(bp); }
          try { await fsp.unlink(wp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
          stats.conflicts++; stats.deleted++; finalMap.delete(rel); stats.actions.push({ op: 'conflict', winner: 'mirror', rel, deleted: true });
        }
      } catch (e) {
        failed.add(rel);
        const em = `${rel}：${e && e.message || e}`;
        stats.errors.push(em); log('同步项失败 ' + em);
      }
      emitProgress('sync', i + 1, totalSync, `同步 ${i + 1}/${totalSync}`, { summary: null, errors: stats.errors.slice() });
    }
    // 目录：新增空目录双向传播；基线中存在但一侧已删除的空目录清理（自底向上 rmdir，仅删空目录）
    const wDirOrig = new Set(W.dirs), mDirOrig = new Set(M.dirs);
    for (const d of W.dirs) {
      if (ex.includes(path.basename(d))) continue;
      if (!baseDirs.has(d) && !mDirOrig.has(d)) { try { await fsp.mkdir(path.join(mir, d), { recursive: true }); } catch (e) { stats.errors.push('mkdir镜像 ' + d + '：' + e.message); } }
    }
    for (const d of M.dirs) {
      if (!baseDirs.has(d) && !wDirOrig.has(d)) { try { await fsp.mkdir(path.join(root, d), { recursive: true }); } catch (e) { stats.errors.push('mkdir工作区 ' + d + '：' + e.message); } }
    }
    const desc = arr => arr.slice().sort((a, b) => b.split('/').length - a.split('/').length);
    for (const d of desc([...baseDirs].filter(x => !wDirOrig.has(x) && mDirOrig.has(x)))) { try { await fsp.rmdir(path.join(mir, d)); stats.deleted++; } catch (e) { /* 非空或已删 */ } }
    for (const d of desc([...baseDirs].filter(x => !mDirOrig.has(x) && wDirOrig.has(x)))) { try { await fsp.rmdir(path.join(root, d)); stats.deleted++; } catch (e) { /* 非空或已删 */ } }
    // 写基线：记录同步后两侧真实 stat；失败项保留旧基线（下次重试）
    const filesOut = {};
    for (const [rel, st] of finalMap) {
      if (failed.has(rel)) { if (baseFiles[rel]) filesOut[rel] = baseFiles[rel]; continue; }
      filesOut[rel] = { size: st.wsSize !== undefined ? st.wsSize : st.mirSize, mtimeMs: st.wsMtimeMs !== undefined ? st.wsMtimeMs : st.mirMtimeMs, sha256: st.sha, wsMtimeMs: st.wsMtimeMs, wsSize: st.wsSize, mirMtimeMs: st.mirMtimeMs, mirSize: st.mirSize };
    }
    // 保留失败/未涉及但仍在基线的文件（例如被排除项不碰）
    finalDirs = Array.from(new Set([...(await scanDirsOnly(root, ex)), ...(await scanDirsOnly(mir, ex))])).sort();
    saveBaseline(root, { mirror: path.resolve(mir), files: filesOut, dirs: finalDirs });
    await setLastSync(Date.now());
    stats.durationMs = Date.now() - t0;
    lastTwoWayResult = stats;
    const summary = { scanned: stats.scanned, updated: stats.updated, pulled: stats.pulled, deleted: stats.deleted, conflicts: stats.conflicts, durationMs: stats.durationMs, backedUp: stats.backedUp.slice(), errors: stats.errors.slice(), firstHandshake: stats.firstHandshake, wsFiles: stats.wsFiles, mirFiles: stats.mirFiles, at: Date.now(), trigger: stats.trigger };
    if (stats.errors.length) stats.ok = false;
    pushSyncHistory(summary);
    try { await Promise.resolve(context.workspaceState.update('lastTwoWaySummary', summary)); } catch (e) {}
    const doneMsg = `完成：扫描 ${stats.scanned} 个文件，更新 ${stats.updated}，回传 ${stats.pulled}，删除 ${stats.deleted}，冲突 ${stats.conflicts}（${stats.durationMs}ms${stats.errors.length ? '，失败 ' + stats.errors.length : ''}）`;
    emitProgress('done', stats.scanned, stats.scanned, doneMsg, { summary, errors: stats.errors.slice(), running: false });
    log('双向同步' + doneMsg + ` → ${mir}`);
    if (!silent) {
      if (stats.errors.length) vscode.window.showWarningMessage('文件桥：同步完成但有 ' + stats.errors.length + ' 个失败项，详情请看「文件桥·同步进度」面板。');
      else vscode.window.showInformationMessage('文件桥：' + doneMsg);
    }
  } catch (e) {
    stats.ok = false;
    stats.errors.push(String(e && e.message || e));
    stats.durationMs = Date.now() - t0;
    log('双向同步失败：' + e.message);
    emitProgress('error', 0, 0, '同步失败：' + e.message, { summary: null, errors: stats.errors.slice(), running: false });
    if (!silent) vscode.window.showErrorMessage('文件桥双向同步失败：' + e.message);
  } finally {
    syncing = false;
    ignoringUntil = Date.now() + 1000;
    lastMirrorSnap = null;
    renderStatus();
    if (pendingSync) { pendingSync = false; setTimeout(() => { runSyncAuto(); }, 300); }
  }
  return stats;
}

function git(args, cwd) {
  return new Promise(res => execFile('git', args, { cwd }, (err, stdout) => res({ err, stdout: stdout || '' })));
}
async function gitCompat(root) {
  const inside = await git(['rev-parse', '--is-inside-work-tree'], root);
  if (inside.err) { log('git 兼容配置跳过：不是 git 仓库或未安装 git（' + root + '）'); return false; }
  const a = await git(['config', 'core.fileMode', 'false'], root);
  const b = await git(['config', 'core.symlinks', 'false'], root);
  if (a.err || b.err) { log('git 兼容参数写入失败：' + ((a.err || b.err).message || '')); return false; }
  const g = await git(['config', '--global', '--get-all', 'safe.directory'], root);
  if (!g.stdout.split('\n').includes(root)) {
    const add = await git(['config', '--global', '--add', 'safe.directory', root], root);
    if (add.err) { log('safe.directory 写入失败：' + (add.err.message || '')); return false; }
  }
  log('已配置 git 兼容参数：' + root);
  return true;
}

// 直连迁移：整项目(含 .git)复制到共享存储并配置 git 兼容参数。
// 目标已存在时「覆盖合并」= 复制全部文件，并清理目标里工作区已不存在的文件（避免陈旧残留）。
async function migrate() {
  const root = wsRoot(); if (!root) return warnNoWs();
  if (underShared(root)) { vscode.window.showInformationMessage('文件桥：工作区已在共享存储中，无需迁移。'); return; }
  if (!fs.existsSync(sharedRoot())) return warnStorage();
  const dest = path.join(expandHome(cfg().get('directRoot', '~/storage/shared/Code')), path.basename(root));
  if (fs.existsSync(dest)) {
    const ok = await vscode.window.showWarningMessage(`目标已存在：${dest}，覆盖合并（会清理目标里工作区已不存在的文件）？`, { modal: true }, '覆盖合并');
    if (ok !== '覆盖合并') return;
  }
  syncing = true; renderStatus();
  try {
    await mkdirTree(root, dest); // 含空目录（.git/objects、.git/refs 等），否则迁移后 git 不认仓库
    const files = await walk(root, root, [], []);
    for (const rel of files) await copyPreserve(path.join(root, rel), path.join(dest, rel));
    // 覆盖合并：清掉目标侧多出来的旧文件（工作区是唯一事实源）
    const destSet = new Set(files);
    let removed = 0;
    for (const rel of await walkClean(dest, dest, [], [], null)) {
      if (destSet.has(rel)) continue;
      try { await fsp.unlink(path.join(dest, rel)); removed++; } catch (e) { /* 忽略 */ }
    }
    await gitCompat(dest);
    log(`迁移完成：${dest}（${files.length} 个文件${removed ? '，清理陈旧文件' + removed : ''}）`);
    const open = await vscode.window.showInformationMessage(
      `文件桥：已迁移到 ${dest} 并配置 git 兼容参数。注意：共享存储不支持可执行位/符号链接，git hooks 与项目脚本在其中无法执行。`,
      '打开新位置'
    );
    if (open) vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(dest), false);
  } catch (e) {
    log('迁移失败：' + e.message);
    vscode.window.showErrorMessage('文件桥迁移失败：' + e.message);
  }
  syncing = false; renderStatus();
}

// ================= v0.10.0 同步进度面板 + 镜像侧轮询 =================
function syncPanelHtml(cspSource) {
  const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src ${cspSource} 'nonce-${nonce}';">
<style>
 body{font-family:var(--vscode-font-family);color:var(--vscode-editor-foreground);background:var(--vscode-editor-background);margin:0;padding:12px;font-size:13px}
 #top{display:flex;align-items:center;gap:8px;margin-bottom:10px} .title{font-weight:700;font-size:15px;margin-right:auto}
 button{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:none;border-radius:3px;padding:5px 12px;cursor:pointer}
 button:disabled{opacity:.55;cursor:default}
 #bSyncNow{font-weight:700}
 .card{border:1px solid var(--vscode-panel-border,#8886);border-radius:6px;padding:12px;margin-bottom:12px}
 #stage{font-size:15px;font-weight:600;margin-bottom:10px;min-height:22px}
 .bar{height:18px;border-radius:9px;background:var(--vscode-editorWidget-background,#8883);overflow:hidden;border:1px solid var(--vscode-panel-border,#8886)}
 #fill{height:100%;width:0%;background:var(--vscode-progressBar-background,#0e639c);transition:width .25s ease}
 .line{display:flex;justify-content:space-between;margin-top:6px;opacity:.9}
 #summary{margin-top:10px;line-height:1.7;font-size:13px}
 #errs{margin-top:8px;color:var(--vscode-errorForeground,#c62828);white-space:pre-wrap;line-height:1.5}
 h3{font-size:13px;margin:10px 0 6px} .hrow{padding:4px 0;border-bottom:1px dashed var(--vscode-panel-border,#8884);opacity:.9}
 .note{margin-top:10px;opacity:.75;font-size:12px;line-height:1.6}
</style></head><body>
<div id="top"><span class="title">📡 文件桥·同步进度 · v${EXT_VERSION}</span><button id="bSyncNow">立即同步</button><button id="bClose">关闭</button></div>
<div class="card">
 <div id="stage">等待同步…</div>
 <div class="bar"><div id="fill"></div></div>
 <div class="line"><span id="pct">0%</span><span id="counts"></span></div>
 <div id="summary"></div><div id="errs"></div>
</div>
<h3>最近同步记录</h3><div id="hist">暂无记录</div>
<div class="note">双向同步：工作区 ↔ 手机镜像（twoWay 默认开启）。冲突默认「修改时间较新一方胜出」，败方原文件备份到 ~/.termux-file-bridge/conflicts/；工作区/镜像的重命名按“删 + 增”传播。</div>
<script nonce="${nonce}">
const api = acquireVsCodeApi(); const $ = id => document.getElementById(id);
function render(s) { if (!s) return; const ph = s.phase || 'idle'; let pct = 0;
  if (ph === 'done' || ph === 'error') pct = 100; else if (s.total > 0) pct = Math.min(99, Math.round(s.cur / s.total * 100)); else if (ph === 'scan') pct = Math.min(15, 5 + (s.cur || 0));
  $('fill').style.width = pct + '%'; $('fill').style.background = ph === 'error' ? '#c62828' : (ph === 'done' ? '#2e7d32' : '');
  $('stage').textContent = s.message || '等待同步…'; $('pct').textContent = pct + '%';
  $('counts').textContent = s.total > 0 ? ((ph === 'scan' ? '校验 ' : '同步 ') + (s.cur || 0) + '/' + s.total) : '';
  const sum = s.summary;
  if (sum) { $('summary').textContent = '扫描 ' + sum.scanned + ' 个文件 · 更新 ' + sum.updated + ' · 回传 ' + sum.pulled + ' · 删除 ' + sum.deleted + ' · 冲突 ' + sum.conflicts + ' · 耗时 ' + sum.durationMs + 'ms' + (sum.firstHandshake ? '（首次握手）' : '') + (sum.conflicts ? ' · 备份 ' + (sum.backedUp || []).length + ' 个文件' : '') + (sum.updated + sum.pulled + sum.deleted + sum.conflicts === 0 ? ' · 已是最新' : ''); }
  else $('summary').textContent = '';
  const errs = s.errors || []; $('errs').textContent = errs.length ? '失败：' + errs.join('；') : '';
  const btn = $('bSyncNow'); if (btn) { btn.disabled = !!s.running; btn.textContent = s.running ? '同步中…' : '立即同步'; }
}
function renderHist(h) { const box = $('hist'); box.innerHTML = ''; if (!h || !h.length) { box.textContent = '暂无记录'; return; }
  h.slice(0, 10).forEach(r => { const d = document.createElement('div'); d.className = 'hrow';
    d.textContent = new Date(r.at).toLocaleString() + ' · 扫描' + r.scanned + ' 更新' + r.updated + ' 回传' + r.pulled + ' 删除' + r.deleted + ' 冲突' + r.conflicts + ' · ' + r.durationMs + 'ms' + (r.errors && r.errors.length ? ' · 失败' + r.errors.length : '');
    box.appendChild(d); }); }
window.addEventListener('message', e => { const m = e.data; if (m.type === 'syncProgress') render(m.state); else if (m.type === 'syncHistory') renderHist(m.history); });
$('bClose').onclick = () => api.postMessage({ type: 'close' });
$('bSyncNow').onclick = () => api.postMessage({ type: 'syncNow' });
api.postMessage({ type: 'ready' });
</script></body></html>`;
}
function openSyncPanel() {
  if (syncPanel) {
    try { syncPanel.reveal(); syncPanel.webview.postMessage({ type: 'syncProgress', state: syncProgress }); syncPanel.webview.postMessage({ type: 'syncHistory', history: syncHistory }); } catch (e) {}
    return;
  }
  syncPanel = vscode.window.createWebviewPanel('termuxFileBridgeSync', '文件桥·同步进度 · v' + EXT_VERSION, vscode.ViewColumn.One, { enableScripts: true, retainContextWhenHidden: true });
  syncPanel.webview.html = syncPanelHtml(syncPanel.webview.cspSource);
  syncPanel.onDidDispose(() => { syncPanel = null; });
  syncPanel.webview.onDidReceiveMessage(m => {
    if (!m) return;
    if (m.type === 'ready') { try { syncPanel.webview.postMessage({ type: 'syncProgress', state: syncProgress }); syncPanel.webview.postMessage({ type: 'syncHistory', history: syncHistory }); } catch (e) {} }
    else if (m.type === 'syncNow') { try { Promise.resolve(runSyncCommand()).catch(e => log('手动同步失败：' + (e && e.message || e))); } catch (e) { log('手动同步失败：' + (e && e.message || e)); } }
    else if (m.type === 'close') { try { syncPanel.dispose(); } catch (e) {} }
  });
}

async function mirrorSnapshot(mir, ex) {
  if (!fs.existsSync(mir)) return new Map();
  const map = new Map();
  async function rec(dir, relDir) {
    let entries; try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      if (ex.includes(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = relDir ? relDir + '/' + ent.name : ent.name;
      if (ent.isDirectory()) { map.set('d:' + rel, '1'); await rec(full, rel); }
      else if (ent.isFile()) { let st; try { st = await fsp.stat(full); } catch (e) { continue; } map.set('f:' + rel, st.size + ':' + st.mtimeMs); }
    }
  }
  await rec(mir, '');
  return map;
}
function snapDiff(a, b) {
  if (!a || !b) return true;
  if (a.size !== b.size) return true;
  for (const [k, v] of a) { if (b.get(k) !== v) return true; }
  return false;
}
// 镜像当前快照与基线是否不一致：用于同步刚结束时补捉“同步过程中/忽略窗口内”错过的外部改动，避免只重置快照而漏掉这次修改
async function mirrorDiffersFromBaseline(mir, ex) {
  const root = wsRoot(); if (!root) return false;
  const base = loadBaseline(root, mir); if (!base) return true;
  const snap = await mirrorSnapshot(mir, ex);
  const fkeys = new Set();
  for (const [k, v] of snap) {
    if (!k.startsWith('f:')) continue;
    const rel = k.slice(2); fkeys.add(rel);
    const b = base.files[rel]; if (!b) return true;
    const idx = String(v).indexOf(':');
    const sz = Number(String(v).slice(0, idx)), mt = Number(String(v).slice(idx + 1));
    const bm = b.mirMtimeMs !== undefined ? b.mirMtimeMs : b.mtimeMs;
    if (sz !== (b.mirSize !== undefined ? b.mirSize : b.size)) return true;
    if (!isFinite(mt) || Math.abs(mt - bm) > 2) return true;
  }
  for (const rel of Object.keys(base.files || {})) if (!fkeys.has(rel)) return true;
  const dkeys = new Set(); for (const k of snap.keys()) if (k.startsWith('d:')) dkeys.add(k.slice(2));
  const bdirs = new Set(base.dirs || []);
  if (dkeys.size !== bdirs.size) return true;
  for (const d of dkeys) if (!bdirs.has(d)) return true;
  return false;
}
function ensureMirrorWatch(mir) {
  if (mirrorWatchedDir === mir && mirrorFsWatcher) return;
  try { if (mirrorFsWatcher) mirrorFsWatcher.close(); } catch (e) {}
  mirrorFsWatcher = null; mirrorWatchedDir = null;
  if (!fs.existsSync(mir)) return;
  const onEv = () => {
    if (!twoWayOn() || mode() !== 'mirror' || !autoSync()) return;
    if (syncing) { pendingSync = true; return; }
    if (Date.now() < ignoringUntil) return;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => { runSyncAuto(); }, 250);
  };
  try { mirrorFsWatcher = fs.watch(mir, { recursive: true }, onEv); mirrorWatchedDir = mir; mirrorFsWatcher.on('error', () => {}); }
  catch (e) {
    try { mirrorFsWatcher = fs.watch(mir, onEv); mirrorWatchedDir = mir; mirrorFsWatcher.on('error', () => {}); } catch (e2) { mirrorFsWatcher = null; }
  }
}
function runSyncAuto() {
  if (mode() !== 'mirror' || !autoSync()) return;
  if (twoWayOn()) return runTwoWaySync({ trigger: 'auto', silent: true, useWithProgress: false });
  return push(true);
}
async function mirrorPollTick() {
  if (!twoWayOn() || mode() !== 'mirror' || !autoSync()) { lastMirrorSnap = null; return; }
  const root = wsRoot(); if (!root) return;
  const cur = pollMs();
  if (cur !== mirrorPollIntervalMs) {
    if (mirrorPollTimer) clearInterval(mirrorPollTimer);
    mirrorPollIntervalMs = cur;
    mirrorPollTimer = setInterval(() => { mirrorPollTick().catch(e => log('镜像轮询失败：' + e.message)); }, cur);
  }
  if (syncing) return;
  const mir = mirrorDir();
  ensureMirrorWatch(mir);
  const snap = await mirrorSnapshot(mir, excludes());
  if (lastMirrorSnap === null) {
    let diffBase = false;
    try { diffBase = await mirrorDiffersFromBaseline(mir, excludes()); } catch (e) { diffBase = false; }
    if (!diffBase) { lastMirrorSnap = snap; return; }
  } else if (!snapDiff(lastMirrorSnap, snap)) return;
  if (Date.now() < ignoringUntil) return; // 不推进快照：忽略窗口结束后还能再次检测到这次改动
  lastMirrorSnap = snap;
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => { runSyncAuto(); }, 150);
}
function stopMirrorPolling() {
  if (mirrorPollTimer) { clearInterval(mirrorPollTimer); mirrorPollTimer = null; }
  mirrorPollIntervalMs = 0;
  try { if (mirrorFsWatcher) mirrorFsWatcher.close(); } catch (e) {}
  mirrorFsWatcher = null; mirrorWatchedDir = null; lastMirrorSnap = null;
}
// v0.10.1：轮询只在「变更自动同步」开启时运行；默认关（仅启动校验一次 + 手动点同步）
function startMirrorPolling() {
  if (!autoSync() || !twoWayOn()) { stopMirrorPolling(); return; }
  if (mirrorPollTimer) clearInterval(mirrorPollTimer);
  mirrorPollIntervalMs = pollMs();
  mirrorPollTimer = setInterval(() => { mirrorPollTick().catch(e => log('镜像轮询失败：' + e.message)); }, mirrorPollIntervalMs);
  mirrorPollTick().catch(() => {});
}
function startupAutoValidate() {
  if (!cfg().get('syncOnStartup', true)) { log('启动自动校验已关闭（syncOnStartup=false），等待手动同步'); return; }
  if (!twoWayOn() || mode() !== 'mirror') return;
  if (!wsRoot() || !fs.existsSync(sharedRoot())) return;
  setTimeout(() => {
    if (!twoWayOn() || mode() !== 'mirror' || !wsRoot() || syncing) return;
    runTwoWaySync({ trigger: 'startup', silent: true, showPanel: true, useWithProgress: true });
  }, 1200); // 等 code-server workbench 完成首屏/重载后再开进度面板与通知进度条，避免面板在重载竞态中空白
}
function runSyncCommand() {
  if (twoWayOn()) return runTwoWaySync({ trigger: 'manual', silent: false, showPanel: true, useWithProgress: false });
  return push(false);
}

function renderStatus() {
  if (!statusBar) return;
  const m = mode();
  if (syncing) {
    if (twoWayOn() && syncProgress && syncProgress.running && syncProgress.message && syncProgress.phase !== 'done' && syncProgress.phase !== 'error') statusBar.text = `$(sync~spin) ${syncProgress.message}`;
    else statusBar.text = '$(sync~spin)';
  } else if (m === 'mirror') {
    statusBar.text = twoWayOn() ? '$(cloud)' : '$(cloud-upload)';
  } else statusBar.text = '$(folder-active)';
  const ls = lastSync();
  if (m === 'mirror') {
    if (twoWayOn()) {
      const r = lastTwoWayResult;
      statusBar.tooltip = `双向同步：工作区 ↔ 手机镜像\n保存自动更新：${autoSync() ? '开（保存/镜像变动自动同步）' : '关（手动点此同步）'}\n点击 = 立即双向同步一次（启动时自动校验一次）\n上次同步：${ls ? new Date(ls).toLocaleString() : '从未'}${r ? `\n上次结果：更新${r.updated} 回传${r.pulled} 删除${r.deleted} 冲突${r.conflicts}` : ''}`;
    } else {
      statusBar.tooltip = `单向镜像：工作区 → 手机目录（手机侧改动不会回灌）\n点击 = 立即更新一次\n保存自动更新：${autoSync() ? '开' : '关（手动点此同步）'}\n上次更新：${ls ? new Date(ls).toLocaleString() : '从未'}`;
    }
  } else {
    statusBar.tooltip = `直连模式：工作区即手机可见目录\n点击 = 查看说明`;
  }
  statusBar.show();
}

function schedule(uri, isSave) {
  if (process.env.BRIDGE_DEBUG) console.log('[dbg] schedule syncing=%s mode=%s auto=%s', syncing, mode(), autoSync());
  if (mode() !== 'mirror' || !autoSync()) return;
  const root = wsRoot(); if (!root) return;
  if (uri && uri.fsPath && uri.fsPath.startsWith(mirrorDir() + path.sep)) return; // 防镜像自触发
  if (!isSave && !syncing && Date.now() < ignoringUntil) return; // 防同步自身写入回触发（用户手动保存不受忽略窗口影响）
  if (syncing) { pendingSync = true; return; } // 正在更新：记下来，本次结束后补跑一次
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => { runSyncAuto(); }, twoWayOn() ? 900 : 2000);
}

// ---------- 手机文件管理面板（Webview）：浏览共享存储全内容，不止沙箱 ----------
let managerPanel = null;
let listSeq = 0;
let _realShared = null;
function sharedRoots() {
  const s = path.resolve(sharedRoot());
  if (_realShared === null) { try { _realShared = fs.realpathSync(s); } catch (e) { _realShared = s; } }
  return [s, _realShared, '/sdcard', '/storage/emulated/0'];
}
function guardShared(p) {
  const r = realResolve(String(p || ''));
  return sharedRoots().some(b => r === b || r.startsWith(b + path.sep)) ? r : null;
}
// 面包屑在扩展侧生成：根 + 各级绝对路径，客户端只渲染与回点，不做路径猜测
function crumbsFor(p) {
  const base = sharedRoots().find(b => p === b || p.startsWith(b + path.sep)) || path.resolve(sharedRoot());
  const out = [{ label: '📱 内部存储', path: base }];
  let acc = base;
  for (const seg of p.slice(base.length).split('/').filter(Boolean)) {
    acc = path.join(acc, seg);
    out.push({ label: seg, path: acc });
  }
  return out;
}
async function listDir(p) {
  const ents = await fsp.readdir(p, { withFileTypes: true });
  const out = [];
  for (const e of ents) {
    const st = await stat(path.join(p, e.name));
    out.push({ name: e.name, isDir: e.isDirectory(), size: st ? st.size : 0, mtime: st ? st.mtimeMs : 0 });
  }
  out.sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name, 'zh'));
  return out;
}
// 文件管理辅助：二进制判定（扩展名 + 头 512 字节是否含 NUL）、条目名校验、文件/目录通用拷贝
const BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.apk', '.zip', '.rar', '.7z', '.gz', '.tar', '.pdf', '.mp3', '.mp4', '.m4a', '.ogg', '.flac', '.wav', '.avi', '.mkv', '.woff', '.woff2', '.ttf', '.otf', '.so', '.o', '.a', '.bin', '.exe', '.class', '.jar', '.wasm']);
async function looksBinary(file) {
  if (BINARY_EXT.has(path.extname(file).toLowerCase())) return true;
  try {
    const fh = await fsp.open(file, 'r');
    const buf = Buffer.alloc(512);
    const r = await fh.read(buf, 0, 512, 0);
    await fh.close();
    return buf.slice(0, r.bytesRead).includes(0);
  } catch (e) { return false; }
}
function validEntryName(clean) {
  if (!clean || clean === '.' || clean === '..') return false;
  if (/[\/\\:*?"<>|\x00-\x1f]/.test(clean)) return false;
  if (clean !== clean.trim()) return false;
  if (/[. ]$/.test(clean)) return false;
  return true;
}
async function copyAny(src, dst) {
  const st = await fsp.stat(src);
  if (st.isDirectory()) {
    await mkdirTree(src, dst);
    for (const rel of await walk(src, src, [], [])) await copyPreserve(path.join(src, rel), path.join(dst, rel));
  } else {
    await copyPreserve(src, dst);
  }
}
// ============================================================
// v0.9.1 面板内自绘输入弹层（form + input + 确定/取消）
// 背景：安卓软键盘右下角「确定」是 IME 动作（keyCode 229），VS Code 原生 QuickInput 原生输入框（QuickInput）不认，
// 导致手机上面板里的新建 / 重命名 / 设密钥无法提交。改为 webview 自绘 <form>：软键盘确定 / 回车 / 点「确定」都能提交；
// 校验失败时错误显示在弹层内、弹层不关、已输内容保留。
// ============================================================
const OV_CSS = `
 #ov{position:fixed;left:0;right:0;top:0;bottom:0;background:rgba(0,0,0,.35);display:none;align-items:flex-start;justify-content:center;z-index:99;padding:8px;overflow:auto}
 #ov.show{display:flex}
 #ovBox{box-sizing:border-box;background:var(--vscode-editorWidget-background,#252526);color:var(--vscode-editor-foreground);border:1px solid var(--vscode-widget-border,var(--vscode-panel-border));border-radius:8px;padding:12px;width:min(100%,520px);max-height:calc(100vh - 16px);max-height:calc(100dvh - 16px);box-shadow:0 2px 12px rgba(0,0,0,.45);margin-top:4px;display:flex;flex-direction:column;overflow:hidden}
 #ovBox form{display:flex;flex-direction:column;min-height:0;flex:1 1 auto;overflow:hidden}
 #ovTitle{font-weight:600;font-size:14px;margin-bottom:6px;word-break:break-all}
 #ovHint{font-size:12px;opacity:.8;line-height:1.55;margin-bottom:8px}
 #ovFields{display:flex;flex-direction:column;gap:8px;min-height:0;flex:1 1 auto;overflow-y:auto;-webkit-overflow-scrolling:touch;padding-right:2px}
 .ovRow{display:flex;flex-direction:column;gap:3px}
 .ovRow label{font-size:12px;opacity:.8;line-height:1.4}
 .ovRow input,.ovRow select{box-sizing:border-box;width:100%;padding:9px 10px;font-size:16px;border-radius:4px;border:1px solid var(--vscode-input-border,var(--vscode-panel-border));background:var(--vscode-input-background,#3c3c3c);color:var(--vscode-input-foreground,#ccc);outline:none}
 .ovRow input[type=radio]{width:auto;padding:0;margin:3px 0 0;accent-color:var(--vscode-button-background,#0e639c);flex:0 0 auto}
 .ovRadios{display:flex;flex-direction:column;gap:6px}
 .ovRadio{display:flex;align-items:flex-start;gap:8px;padding:8px 10px;border:1px solid var(--vscode-panel-border);border-radius:6px;cursor:pointer;font-size:13px!important;opacity:1!important;font-weight:400!important;line-height:1.45!important}
 .ovRadio.disabled{opacity:.5!important;cursor:not-allowed}
 .ovRadioTxt{display:flex;flex-direction:column;gap:2px;line-height:1.45}
 .ovRadioTxt b{font-weight:600}
 .ovRadioTxt small{opacity:.7;font-size:11px;font-weight:400}
 .ovRow input:focus,.ovRow select:focus{border-color:var(--vscode-focusBorder,#0e639c)}
 #ovErr{color:var(--vscode-errorForeground,#f48771);font-size:12px;min-height:16px;margin-top:6px;line-height:1.45;white-space:pre-wrap;word-break:break-all}
 #ovBtns{display:flex;gap:8px;justify-content:flex-end;margin-top:8px;flex:0 0 auto;position:sticky;bottom:0;background:var(--vscode-editorWidget-background,#252526);padding-top:4px;z-index:2}
 #ovBtns button{padding:9px 18px;font-size:14px}
 #ovBtns #ovOk{font-weight:600}
 #ovTip{display:none;margin-top:8px;padding:7px 8px;border:1px solid var(--vscode-inputValidation-warningBorder,#b89500);border-radius:4px;font-size:12px;line-height:1.5;word-break:break-all;background:var(--vscode-inputValidation-warningBackground,rgba(184,149,0,.12))}
 #ovTip button{margin-top:6px}
`;
const OV_HTML = `
<div id="ov"><div id="ovBox"><div id="ovTitle"></div><div id="ovHint"></div>
<form id="ovForm" autocomplete="off" novalidate>
<div id="ovFields"><div class="ovRow"><input id="ovInput" name="name" type="text" enterkeyhint="done" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" autofocus></div></div>
<div id="ovTip" role="note"></div>
<div id="ovErr" role="alert"></div>
<div id="ovBtns"><button type="submit" id="ovOk">确定</button><button type="button" id="ovCancel">取消</button></div>
</form>
</div></div>`;
function managerHtml(cspSource) {
  const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src ${cspSource} 'nonce-${nonce}';">
<style>
 body{font-family:var(--vscode-font-family);color:var(--vscode-editor-foreground);background:var(--vscode-editor-background);margin:0;padding:12px;font-size:13px}
 #top{display:flex;align-items:center;gap:8px;flex-wrap:wrap;position:sticky;top:0;background:var(--vscode-editor-background);padding:6px 0;z-index:2}
 .title{font-size:15px;font-weight:600;margin-right:auto}
 button{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:none;border-radius:4px;padding:5px 10px;cursor:pointer;font-size:12px}
 button:hover{background:var(--vscode-button-hoverBackground)}
 button.link{background:none;color:var(--vscode-textLink-foreground);padding:2px 6px}
 #crumb{margin:6px 0;display:flex;flex-wrap:wrap;gap:2px;align-items:center}
 #crumb button{background:none;color:var(--vscode-textLink-foreground);padding:2px 4px}
 #crumb .sep{opacity:.45;padding:0 1px}
 #meta{opacity:.75;font-size:12px;margin-bottom:8px;line-height:1.6}
 table{width:100%;border-collapse:collapse}
 th{text-align:left;opacity:.65;font-weight:500;padding:6px 8px;border-bottom:1px solid var(--vscode-panel-border)}
 td{padding:6px 8px;border-bottom:1px solid var(--vscode-panel-border);vertical-align:middle}
 tr:hover td{background:var(--vscode-list-hoverBackground)}
 td.name{cursor:pointer;font-weight:500}
 td.num{opacity:.7;white-space:nowrap;font-variant-numeric:tabular-nums}
 #toast{position:fixed;bottom:14px;left:50%;transform:translateX(-50%);background:var(--vscode-notifications-background);color:var(--vscode-notifications-foreground);border:1px solid var(--vscode-notifications-border);padding:8px 14px;border-radius:6px;display:none;max-width:80%}
 .empty{opacity:.6;padding:24px;text-align:center}
${OV_CSS}
</style></head><body>
<div id="top"><span class="title">📱 手机文件管理 · v${EXT_VERSION}</span>
<button id="bRefresh">刷新</button><button id="bSync">更新镜像</button><button id="bMkdir">新建文件夹</button><button id="bCopy">复制当前路径</button></div>
<div id="crumb"></div><div id="meta"></div>
<table><thead><tr><th>名称</th><th>大小</th><th>修改时间</th><th>操作</th></tr></thead><tbody id="rows"></tbody></table>
<div id="toast"></div>${OV_HTML}
<script nonce="${nonce}">
const api = acquireVsCodeApi(); let cwd = ''; let lastSeq = 0;
const $ = id => document.getElementById(id);
const fmtSize = n => n < 1024 ? n + ' B' : n < 1048576 ? (n/1024).toFixed(1) + ' KB' : (n/1048576).toFixed(1) + ' MB';
function toast(msg){ const t = $('toast'); t.textContent = msg; t.style.display = 'block'; clearTimeout(t._h); t._h = setTimeout(() => t.style.display = 'none', 2600); }

// v0.9.1 面板内自绘输入弹层：Enter / 软键盘确定 / 点确定 都能提交
let ovCb = null, ovBusy = false, ovPendingEnter = false;
function ovOpen(title, hint, value, password, cb){
  ovCb = cb; ovBusy = false; ovPendingEnter = false;
  $('ovTitle').textContent = title; $('ovHint').textContent = hint;
  const inp = $('ovInput'); inp.parentNode.style.display = ''; inp.value = value || ''; inp.type = password ? 'password' : 'text';
  inp.setAttribute('enterkeyhint', 'done');
  $('ovErr').textContent = ''; $('ov').classList.add('show');
  setTimeout(() => { try { inp.focus(); if (inp.select) inp.select(); } catch (e) {} }, 30);
}
function ovClose(){ $('ov').classList.remove('show'); ovCb = null; ovBusy = false; ovPendingEnter = false; }
function ovErr(msg){ $('ovErr').textContent = msg || ''; ovBusy = false; }
function ovSubmit(){
  if (ovBusy || !$('ov').classList.contains('show')) return;
  ovBusy = true; $('ovErr').textContent = '';
  const v = $('ovInput').value;
  try { ovCb(v); } catch (e) { ovErr(String(e && e.message || e)); }
}
$('ovForm').addEventListener('submit', e => { e.preventDefault(); ovSubmit(); });
$('ovInput').addEventListener('keydown', e => {
  if (e.isComposing || e.keyCode === 229) { if (e.key === 'Enter') ovPendingEnter = true; return; }
  if (e.key === 'Enter') { e.preventDefault(); ovSubmit(); }
});
$('ovInput').addEventListener('compositionend', () => { if (ovPendingEnter) { ovPendingEnter = false; setTimeout(ovSubmit, 0); } });
$('ovCancel').onclick = ovClose;
document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('ov').classList.contains('show')) { e.preventDefault(); ovClose(); } });
// v0.9.3：面板内自绘确认弹层（删除/覆盖等，确定/取消按钮，Esc=取消）
function ovConfirm(title, msg, cb){
  ovCb = () => cb(); ovBusy = false; ovPendingEnter = false;
  $('ovTitle').textContent = title; $('ovHint').textContent = msg; $('ovInput').parentNode.style.display = 'none'; $('ovErr').textContent = ''; $('ov').classList.add('show');
}
function crumb(list){ const box = $('crumb'); box.textContent = '';
  (list || []).forEach((c, i) => { if (i) { const s = document.createElement('span'); s.className = 'sep'; s.textContent = '›'; box.appendChild(s); } const b = document.createElement('button'); b.textContent = c.label; const target = c.path; b.onclick = () => api.postMessage({type:'list', path: target}); box.appendChild(b); });
}
function render(m){ cwd = m.cwd; crumb(m.crumbs); const tb = $('rows'); tb.textContent = '';
  if (!m.items.length){ const tr = document.createElement('tr'); const td = document.createElement('td'); td.colSpan = 4; td.className = 'empty'; td.textContent = '（空目录）'; tr.appendChild(td); tb.appendChild(tr); return; }
  m.items.forEach(it => { const tr = document.createElement('tr');
    const tdN = document.createElement('td'); tdN.className = 'name'; tdN.textContent = (it.isDir ? '📁 ' : '📄 ') + it.name;
    tdN.onclick = () => it.isDir ? api.postMessage({type:'list', path: cwd + '/' + it.name}) : api.postMessage({type:'open', path: cwd + '/' + it.name});
    const tdS = document.createElement('td'); tdS.className = 'num'; tdS.textContent = it.isDir ? '—' : fmtSize(it.size);
    const tdT = document.createElement('td'); tdT.className = 'num'; tdT.textContent = new Date(it.mtime).toLocaleString();
    const tdA = document.createElement('td');
    const mk = (label, msg) => { const b = document.createElement('button'); b.className = 'link'; b.textContent = label; b.onclick = () => api.postMessage(Object.assign({path: cwd + '/' + it.name}, msg)); tdA.appendChild(b); };
    if (it.isDir){ mk('进入', {type:'list'}); mk('拷入工作区', {type:'copyIn'}); } else { mk('打开', {type:'open'}); mk('拷入工作区', {type:'copyIn'}); }
    const rn = document.createElement('button'); rn.className = 'link'; rn.textContent = '重命名';
    rn.onclick = () => { const tp = cwd + '/' + it.name; ovOpen('重命名', '新名称（原名：' + it.name + '）。输入后点确定或按回车。', it.name, false, v => api.postMessage({type:'rename', path: tp, name: v})); };
    tdA.appendChild(rn);
    mk('删除', {type:'del'});
    tr.append(tdN, tdS, tdT, tdA); tb.appendChild(tr); });
}
window.addEventListener('message', e => { const m = e.data;
  if (m.type === 'init'){ $('meta').innerHTML = ''; const d = document.createElement('div');
    d.textContent = '镜像目录: ' + m.mirror + '　|　模式: ' + m.mode + '　|　工作区: ' + (m.ws || '未打开'); $('meta').appendChild(d); }
  else if (m.type === 'entries'){ if (m.seq && m.seq < lastSeq) return; lastSeq = m.seq || lastSeq; render(m); }
  else if (m.type === 'toast'){ toast(m.msg); }
  else if (m.type === 'confirm'){ ovConfirm(m.confirmType === 'copyIn' ? '覆盖确认' : '删除确认', m.msg, () => api.postMessage({ type: m.confirmType === 'copyIn' ? 'copyIn' : 'del', path: m.path, confirmed: true })); }
  else if (m.type === 'ovClose'){ ovClose(); }
  else if (m.type === 'error'){ if ($('ov').classList.contains('show')) ovErr(m.msg); else toast('⚠ ' + m.msg); }
  else if (m.type === 'refresh'){ api.postMessage({type:'list', path: cwd}); }
});
$('bRefresh').onclick = () => api.postMessage({type:'list', path: cwd});
$('bSync').onclick = () => api.postMessage({type:'sync'});
$('bMkdir').onclick = () => ovOpen('新建文件夹', '输入文件夹名（新建在当前目录下）。输入后点确定或按回车。', '', false, v => api.postMessage({type:'mkdir', path: cwd, name: v}));
$('bCopy').onclick = () => api.postMessage({type:'copypath', path: cwd});
api.postMessage({type:'ready'});
</script></body></html>`;
}
function openManager() {
  if (managerPanel) { managerPanel.reveal(); return; }
  if (!fs.existsSync(sharedRoot())) return warnStorage();
  managerPanel = vscode.window.createWebviewPanel('termuxFileBridgeManager', '文件桥·手机文件管理 · v' + EXT_VERSION, vscode.ViewColumn.One, { enableScripts: true, retainContextWhenHidden: true });
  managerPanel.webview.html = managerHtml(managerPanel.webview.cspSource);
  managerPanel.onDidDispose(() => { managerPanel = null; });
  managerPanel.webview.onDidReceiveMessage(async m => {
    const post = o => { if (managerPanel) managerPanel.webview.postMessage(o); };
    try {
      if (m.type === 'ready') {
        post({ type: 'init', mirror: shortPath(mirrorDir()), mode: mode(), ws: shortPath(wsRoot() || '') });
        post({ type: 'entries', cwd: sharedRoot(), items: await listDir(sharedRoot()), seq: ++listSeq, crumbs: crumbsFor(sharedRoot()) });
      } else if (m.type === 'list') {
        const p = guardShared(m.path); if (!p) return post({ type: 'error', msg: '路径越界：只允许浏览手机共享存储' });
        const seq = ++listSeq;
        const items = await listDir(p);
        post({ type: 'entries', cwd: p, items, seq, crumbs: crumbsFor(p) });
      } else if (m.type === 'open') {
        const p = guardShared(m.path); if (!p) return post({ type: 'error', msg: '路径越界' });
        const st = await stat(p);
        if (st && st.isDirectory()) return post({ type: 'error', msg: '这是一个文件夹，请点击「进入」浏览' });
        if (await looksBinary(p)) return post({ type: 'error', msg: '二进制文件不支持在编辑器内打开（可拷入工作区后用其他 App 打开）' });
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(p));
        await vscode.window.showTextDocument(doc);
      } else if (m.type === 'copyIn') {
        const p = guardShared(m.path); const root = wsRoot();
        if (!p || !root) return post({ type: 'error', msg: '拷入工作区需要先打开一个文件夹' });
        const base = path.basename(p);
        const dst = path.join(root, base);
        const srcSt = await stat(p);
        const srcDir = !!(srcSt && srcSt.isDirectory());
        if (fs.existsSync(dst)) {
          const dstSt = await stat(dst);
          const dstDir = !!(dstSt && dstSt.isDirectory());
          if (srcDir !== dstDir) return post({ type: 'error', msg: `工作区已存在同名${dstDir ? '文件夹' : '文件'} ${base}，未拷贝` });
          // v0.9.3：覆盖确认改为面板内自绘确认弹层（确定/取消按钮，不依赖原生对话框）
          if (m.confirmed !== true) return post({ type: 'confirm', confirmType: 'copyIn', path: m.path, msg: `工作区已存在 ${base}，${srcDir ? '覆盖合并' : '覆盖'}？` });
        }
        await copyAny(p, dst);
        post({ type: 'toast', msg: `已拷入工作区: ${base}` });
      } else if (m.type === 'del') {
        const p = guardShared(m.path);
        if (!p || isSharedRoot(p)) return post({ type: 'error', msg: '不允许删除存储根目录' });
        if (m.confirmed !== true) return post({ type: 'confirm', confirmType: 'del', path: m.path, msg: `删除 ${path.basename(p)}？不可恢复（手机共享存储中的该项会被删除）` });
        await fsp.rm(p, { recursive: true, force: true });
        post({ type: 'refresh' });
      } else if (m.type === 'mkdir') {
        const p = guardShared(m.path); if (!p) return post({ type: 'error', msg: '路径越界' });
        if (m.name === undefined || m.name === null) return post({ type: 'error', msg: '缺少文件夹名' });
        const clean = String(m.name).trim();
        if (!validEntryName(clean)) return post({ type: 'error', msg: '文件夹名不合法（不能为空、.、..、含 / \\ : * ? " < > | 或结尾是点/空格）' });
        const target = path.join(p, clean);
        if (fs.existsSync(target)) return post({ type: 'error', msg: `同名项已存在：${clean}` });
        await fsp.mkdir(target, { recursive: true });
        post({ type: 'ovClose' });
        post({ type: 'refresh' });
      } else if (m.type === 'rename') {
        const p = guardShared(m.path); if (!p || isSharedRoot(p)) return post({ type: 'error', msg: '不允许重命名存储根目录' });
        if (m.name === undefined || m.name === null) return post({ type: 'error', msg: '缺少新名称' });
        const clean = String(m.name).trim();
        if (!validEntryName(clean)) return post({ type: 'error', msg: '名称不合法（不能为空、.、..、含 / \\ : * ? " < > | 或结尾是点/空格）' });
        const target = path.join(path.dirname(p), clean);
        if (target === p) { post({ type: 'ovClose' }); return; }
        if (fs.existsSync(target)) return post({ type: 'error', msg: `同名项已存在：${clean}` });
        await fsp.rename(p, target);
        post({ type: 'ovClose' });
        post({ type: 'refresh' });
      } else if (m.type === 'sync') {
        const ok = await push(false);
        post({ type: 'toast', msg: ok ? '镜像已更新' : '镜像更新未完成' });
      } else if (m.type === 'copypath') {
        await vscode.env.clipboard.writeText(String(m.path || ''));
        post({ type: 'toast', msg: '路径已复制' });
      }
    } catch (e) { post({ type: 'error', msg: e.message }); }
  });
}

// ---------- Git 仓库可视化面板：远程/提交/分支/连通性 + 基础操作 ----------
let gitPanel = null, gitTimer = null, gitPoll = null, gitTesting = false;
const GIT_SSH_COMMAND_SAFE = 'ssh -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new';
// v0.9.2：git 子进程环境 —— ① SSH 非交互（BatchMode/ConnectTimeout/accept-new，避免 passphrase / host-key 询问挂到超时）；
// ② HOME 兜底（ssh 才能找到 ~/.ssh 密钥与 known_hosts）；③ Termux 下若 PATH 缺 $PREFIX/bin（找不到 git/ssh）则补上。
function gitEnv() {
  const env = Object.assign({}, process.env, {
    GIT_TERMINAL_PROMPT: '0', GIT_MERGE_AUTOEDIT: 'no',
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || GIT_SSH_COMMAND_SAFE
  });
  if (!env.HOME) env.HOME = os.homedir();
  try {
    const prefix = process.env.PREFIX || path.join(os.homedir(), '..', 'usr');
    const bin = prefix && path.resolve(prefix, 'bin');
    if (bin && fs.existsSync(bin)) {
      const cur = String(env.PATH || '');
      const parts = cur.split(':').filter(Boolean);
      if (!parts.includes(bin)) env.PATH = bin + (cur ? ':' + cur : '');
    }
  } catch (e) { /* ignore */ }
  return env;
}
function gitExec(args, cwd, timeout) {
  return new Promise(res => execFile('git', ['-c', 'core.quotepath=false'].concat(args), {
    cwd, timeout: timeout || 20000, env: gitEnv()
  }, (err, stdout, stderr) => res({ err, out: (stdout || '').replace(/\s+$/, ''), errText: (stderr || '').trim() })));
}
function gitValidBranchName(name) {
  const n = String(name || '');
  if (!n || /\s/.test(n) || n.startsWith('-') || n.startsWith('/') || n.endsWith('/') || n.endsWith('.') || n.endsWith('.lock') || n.includes('..') || n === '@' || /[~^:?*\[\\]/.test(n)) return false;
  return true;
}
function gitValidRemoteUrl(u) {
  return /^(https?:\/\/[^\s]+|ssh:\/\/[^\s]+|git@[^\s:]+:[^\s]+|git:\/\/[^\s]+|file:\/\/[^\s]+|\/[^\s]+|[A-Za-z]:[\\/][^\s]+)$/.test(String(u || ''));
}
function repoNameFromUrl(u) {
  const s = String(u || '').replace(/\/+$/, '');
  const b = s.split('/').pop() || s;
  return b.replace(/\.git$/, '') || '(未知仓库)';
}
// v0.9.3：远程仓库「连到哪里」——协议判定 / GitHub & Gitee 地址互转 / SSH 密钥与身份检测 / ssh -T 输出解析（v0.10.3 补 Gitee）
function remoteProtocol(url) {
  const u = String(url || '').trim();
  if (!u) return '';
  if (/^git@[^\s:]+:[^\s]+$/i.test(u) || /^ssh:\/\//i.test(u)) return 'ssh';
  if (/^https?:\/\//i.test(u)) return 'https';
  if (/^file:\/\//i.test(u) || /^\//.test(u) || /^[A-Za-z]:[\\/]/.test(u)) return 'local';
  return 'other';
}
function remoteProtocolLabel(proto) {
  return proto === 'ssh' ? 'SSH' : proto === 'https' ? 'HTTPS' : proto === 'local' ? '本地路径' : proto === 'other' ? '其他' : '';
}
function platformHost(platform) { return platform === 'gitee' ? 'gitee.com' : 'github.com'; }
function platformName(platform) { return platform === 'gitee' ? 'Gitee' : 'GitHub'; }
function remotePlatformFromUrl(url) {
  const t = String(url || '').trim();
  if (/^(?:https?:\/\/|ssh:\/\/|git@)(?:www\.)?gitee\.com(?:[:\/]|$)/i.test(t)) return 'gitee';
  if (/^(?:https?:\/\/|ssh:\/\/|git@)(?:www\.)?github\.com(?:[:\/]|$)/i.test(t)) return 'github';
  return '';
}
// 平台托管仓库解析：支持 HTTPS / SSH / ssh:// / owner/repo 简写；完整 URL 主机名优先于显式 platform；非托管地址返回 null
function extractRepoFor(raw, platform) {
  const t = String(raw || '').trim();
  if (!t) return null;
  const pats = [
    /^https?:\/\/(?:www\.)?(github|gitee)\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i,
    /^git@(github|gitee)\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i,
    /^ssh:\/\/(?:[^@\s]+@)?(github|gitee)\.com(?::\d+)?\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i
  ];
  for (const re of pats) {
    const m = t.match(re);
    if (m && m[2] && m[3]) return { owner: m[2], repo: m[3], platform: m[1].toLowerCase() };
  }
  const sm = t.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/);
  if (sm && sm[1] && sm[2]) return { owner: sm[1], repo: sm[2], platform: platform === 'gitee' ? 'gitee' : 'github' };
  return null;
}
function extractGithubRepo(raw) { const r = extractRepoFor(raw, 'github'); return (r && r.platform === 'github') ? { owner: r.owner, repo: r.repo } : null; }
function extractGiteeRepo(raw) { const r = extractRepoFor(raw, 'gitee'); return (r && r.platform === 'gitee') ? { owner: r.owner, repo: r.repo } : null; }
function httpsToSshFor(url, platform) {
  const t = String(url || '').trim();
  if (!/^https?:\/\//i.test(t)) return '';
  const hostPlat = remotePlatformFromUrl(t);
  if (!hostPlat) return '';
  if (platform && hostPlat !== platform) return '';
  const r = extractRepoFor(t, hostPlat);
  if (!r) return '';
  return 'git@' + platformHost(r.platform) + ':' + r.owner + '/' + r.repo + '.git';
}
function sshToHttpsFor(url, platform) {
  const t = String(url || '').trim();
  if (!/^(?:git@|ssh:\/\/)/i.test(t)) return '';
  const hostPlat = remotePlatformFromUrl(t);
  if (!hostPlat) return '';
  if (platform && hostPlat !== platform) return '';
  const r = extractRepoFor(t, hostPlat);
  if (!r) return '';
  return 'https://' + platformHost(r.platform) + '/' + r.owner + '/' + r.repo + '.git';
}
function githubHttpsToSsh(url) { return httpsToSshFor(url, 'github'); }
function giteeHttpsToSsh(url) { return httpsToSshFor(url, 'gitee'); }
function isGithubHttpsUrl(url) { return !!githubHttpsToSsh(url); }
function isGiteeHttpsUrl(url) { return !!giteeHttpsToSsh(url); }
function isGithubSshUrl(url) {
  const u = String(url || '').trim();
  if (/^git@github\.com:[^\s]+$/i.test(u)) return true;
  return /^ssh:\/\/(?:[^@\s]+@)?github\.com(?::\d+)?\/[^\s]+$/i.test(u);
}
function isGiteeSshUrl(url) {
  const u = String(url || '').trim();
  if (/^git@gitee\.com:[^\s]+$/i.test(u)) return true;
  return /^ssh:\/\/(?:[^@\s]+@)?gitee\.com(?::\d+)?\/[^\s]+$/i.test(u);
}
function githubSshToHttps(url) { return isGithubSshUrl(url) ? sshToHttpsFor(url, 'github') : ''; }
function giteeSshToHttps(url) { return isGiteeSshUrl(url) ? sshToHttpsFor(url, 'gitee') : ''; }
function isGithubUrlAny(url) { return isGithubHttpsUrl(url) || isGithubSshUrl(url); }
function isGiteeUrlAny(url) { return isGiteeHttpsUrl(url) || isGiteeSshUrl(url); }
// 按协议 + 平台归一化地址：owner/repo 简写按平台+协议拼；完整 GitHub/Gitee 地址按自身主机名互转；非托管/本地原样返回
function normalizeGitUrl(raw, proto, platform) {
  const t = String(raw || '').trim();
  if (!t || (proto !== 'ssh' && proto !== 'https')) return t;
  const r = extractRepoFor(t, platform || 'github');
  if (!r) return t;
  const host = platformHost(r.platform);
  return proto === 'ssh' ? ('git@' + host + ':' + r.owner + '/' + r.repo + '.git') : ('https://' + host + '/' + r.owner + '/' + r.repo + '.git');
}
// 只看 ~/.ssh 下文件名/是否存在（existsSync），绝不读取私钥内容！
function sshKeyStatus() {
  const dir = path.join(os.homedir(), '.ssh');
  const ex = n => { try { return fs.existsSync(path.join(dir, n)); } catch (e) { return false; } };
  const ed25519 = ex('id_ed25519'), ed25519Pub = ex('id_ed25519.pub'), rsa = ex('id_rsa'), rsaPub = ex('id_rsa.pub');
  let summary;
  if (ed25519) {
    summary = '~/.ssh/id_ed25519 已存在' + (ed25519Pub ? '，公钥 ~/.ssh/id_ed25519.pub 已存在' : '（缺 .pub 公钥：可 ssh-keygen -y -f ~/.ssh/id_ed25519 > ~/.ssh/id_ed25519.pub 生成后加到 GitHub / Gitee）');
  } else if (rsa) {
    summary = '未找到 ~/.ssh/id_ed25519；有旧的 ~/.ssh/id_rsa' + (rsaPub ? ' / id_rsa.pub' : '') + '（建议点「生成密钥并复制」改用 ed25519）';
  } else {
    summary = '未找到 ~/.ssh/id_ed25519（点下方「生成密钥并复制」生成 ed25519 并自动复制公钥，粘贴到 GitHub / Gitee 的 SSH 公钥设置页）';
  }
  return { dir: shortPath(dir), ed25519, ed25519Pub, rsa, rsaPub, hasKey: ed25519 || rsa, summary, pub: sshPubInfo(), ssh443: sshConfig443State() };
}
// v0.9.3 图形化 SSH 管理：公钥文本 / 短摘要（只读 id_ed25519.pub，绝不读私钥）、生成密钥、GitHub 443 端口开关
function sshPubInfo() {
  const dir = path.join(os.homedir(), '.ssh'); const pub = path.join(dir, 'id_ed25519.pub');
  let pubText = '', fingerprint = '', keyType = '';
  try {
    if (fs.existsSync(pub)) {
      pubText = fs.readFileSync(pub, 'utf8').trim();
      const parts = pubText.split(/\s+/); keyType = parts[0] || '';
      fingerprint = keyType + ' ' + crypto.createHash('sha256').update(pubText).digest('hex').slice(0, 16);
    }
  } catch (e) { /* 读不到公钥按不存在处理 */ }
  return { pubPath: shortPath(pub), exists: !!pubText, pubText, keyType, fingerprint, preview: pubText ? (pubText.slice(0, 24) + '…' + pubText.slice(-12)) : '' };
}
function sshGenerateKey() {
  return new Promise(res => {
    const dir = path.join(os.homedir(), '.ssh'); const key = path.join(dir, 'id_ed25519');
    if (fs.existsSync(key)) return res({ ok: false, msg: '~/.ssh/id_ed25519 已存在，不覆盖（如需新密钥请先备份再手动删除旧密钥）' });
    try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (e) { /* 目录已存在/无权限时交给 ssh-keygen 报错 */ }
    execFile('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', key], { timeout: 15000, env: gitEnv() }, (err, so, se) => {
      if (err) {
        const m = err.code === 'ENOENT' ? '未找到 ssh-keygen（Termux 可执行 pkg install openssh）' : String(se || err.message || '').trim().slice(0, 200);
        return res({ ok: false, msg: '生成 SSH 密钥失败：' + m });
      }
      try { fs.chmodSync(key, 0o600); } catch (e) { /* ignore */ }
      res({ ok: true, msg: '已生成 ~/.ssh/id_ed25519 与 ~/.ssh/id_ed25519.pub（已复制公钥，可粘贴到 GitHub / Gitee 的 SSH 公钥设置页）' });
    });
  });
}
// v0.10.3 单按钮「生成密钥并复制 / 复制公钥」：无密钥先生成再复制公钥；已有密钥不覆盖，直接复制公钥
async function sshGenerateAndCopy() {
  const dir = path.join(os.homedir(), '.ssh'); const key = path.join(dir, 'id_ed25519');
  const info0 = sshPubInfo();
  if (fs.existsSync(key) || info0.exists) {
    if (!info0.pubText) return { ok: false, generated: false, copied: false, msg: '密钥已存在，但缺少 ~/.ssh/id_ed25519.pub 公钥文件（可执行 ssh-keygen -y -f ~/.ssh/id_ed25519 > ~/.ssh/id_ed25519.pub 生成后重试）' };
    try { await vscode.env.clipboard.writeText(info0.pubText); }
    catch (e) { return { ok: false, generated: false, copied: false, msg: '复制公钥失败：' + ((e && e.message) || e) }; }
    return { ok: true, generated: false, copied: true, msg: '密钥已存在，已复制公钥' };
  }
  const gen = await sshGenerateKey();
  if (!gen.ok) return { ok: false, generated: false, copied: false, msg: gen.msg };
  const info = sshPubInfo();
  if (!info.pubText) return { ok: false, generated: true, copied: false, msg: '已生成密钥，但未找到 ~/.ssh/id_ed25519.pub 公钥' };
  try { await vscode.env.clipboard.writeText(info.pubText); }
  catch (e) { return { ok: true, generated: true, copied: false, msg: '已生成密钥，但复制公钥失败：' + ((e && e.message) || e) }; }
  return { ok: true, generated: true, copied: true, msg: '已生成并复制公钥，请粘贴到 GitHub / Gitee 的 SSH 公钥设置页' };
}
const SSH443_BEGIN = '# >>> termux-file-bridge github-443 >>>';
const SSH443_END = '# <<< termux-file-bridge github-443 <<<';
function sshConfig443State() {
  const cfg = path.join(os.homedir(), '.ssh', 'config');
  let txt = ''; try { if (fs.existsSync(cfg)) txt = fs.readFileSync(cfg, 'utf8'); } catch (e) { /* ignore */ }
  return { enabled: txt.indexOf(SSH443_BEGIN) >= 0, path: shortPath(cfg) };
}
// 写/撤 ~/.ssh/config 的 GitHub 443 标记块（Host github.com → ssh.github.com:443），自动回退成功时自动写入，次级链接可撤销
function sshSet443(enable) {
  try {
    const dir = path.join(os.homedir(), '.ssh'); const cfg = path.join(dir, 'config');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    let txt = ''; try { if (fs.existsSync(cfg)) txt = fs.readFileSync(cfg, 'utf8'); } catch (e) { /* ignore */ }
    const stripRe = /^# >>> termux-file-bridge github-443 >>>[\s\S]*?# <<< termux-file-bridge github-443 <<<\r?\n?/m;
    txt = txt.replace(stripRe, '');
    if (enable) {
      const block = SSH443_BEGIN + '\nHost github.com\n    HostName ssh.github.com\n    Port 443\n    User git\n' + SSH443_END + '\n';
      txt = block + txt;
    }
    fs.writeFileSync(cfg, txt.trim() ? (txt.endsWith('\n') ? txt : txt + '\n') : '');
    try { fs.chmodSync(cfg, 0o600); } catch (e) { /* ignore */ }
    return { ok: true, enabled: !!enable, msg: enable ? '已开启：~/.ssh/config 让 github.com 走 ssh.github.com:443（可在 SSH 区块点「撤销 GitHub 443 配置」）' : '已撤销 443 配置（~/.ssh/config 已恢复其余内容）' };
  } catch (e) { return { ok: false, enabled: sshConfig443State().enabled, msg: '写入 ~/.ssh/config 失败：' + (e && e.message || e) }; }
}
function sshAuthUser(greeting) {
  // Gitee 的 ssh -T 输出会带 ANSI 颜色码（如 \x1b[36;01m用户名\x1b[0m），先剥掉再解析
  const t = String(greeting || '').replace(/\x1b\[[0-9;]*m/g, '');
  const m = t.match(/Hi\s+([^\s!]+)\s*!/) || t.match(/Welcome to Gitee\.com,\s*([^\s!]+)\s*!/i);
  return m ? m[1] : '';
}
// 解析 `ssh -T git@github.com/gitee.com` 输出：GitHub "Hi USER!"，Gitee "Hi USER!"/"Welcome to Gitee.com, USER!"（exit code 可能非 0 仍算成功）
function parseSshAuth(output) {
  const t = String(output || '');
  const u = sshAuthUser(t);
  if (u) return { ok: true, greeting: 'Hi ' + u + '!' };
  if (/successfully authenticated/i.test(t)) return { ok: true, greeting: 'successfully authenticated' };
  return { ok: false, greeting: '' };
}
// 旧单平台文案（保留兼容）；新「测试连通」用 formatSshProbeLine / sshProbeAll
function sshTestText(r) {
  if (r && r.ok) {
    const u = sshAuthUser(r.greeting);
    if (u) return '✔ 已认证为 ' + u + '（GitHub SSH 连接正常）';
    return '✔ ' + (r.greeting || '认证成功') + '（GitHub SSH 连接正常）';
  }
  return '✘ 连接失败：' + ((r && r.msg) || '未知错误') + ((r && r.detail) ? '｜' + r.detail : '') + '（若 22 端口被封，测试连通会自动改试 443 端口）';
}
// v0.10.3「测试连通」双平台逐行文案（纯函数）
function formatSshProbeLine(platform, r) {
  const name = platformName(platform);
  if (r && r.ok) {
    const u = sshAuthUser(r.greeting || '');
    if (platform === 'github') {
      return 'GitHub：已认证为 ' + (u || r.greeting || '') + '（' + Math.max(0, Math.round(Number(r.ms) || 0)) + ' ms）' + (r.via443 ? '（经 443 端口）成功' : '');
    }
    return 'Gitee：已认证为 ' + (u || r.greeting || '');
  }
  return name + '：连接失败：' + ((r && r.msg) || '未知错误') + ((r && r.detail) ? '｜' + r.detail : '');
}
function sshShouldFallback443(r) {
  const t = ((r && r.errText) || '') + '\n' + ((r && r.msg) || '') + '\n' + ((r && r.detail) || '');
  if (/Permission denied \(publickey|Authentication failed|Host key verification failed|REMOTE HOST IDENTIFICATION/i.test(t)) return false;
  return !!(r && (r.timeout || r.errCode === 'ETIMEDOUT' || /timed? ?out|Connection refused|Failed to connect|Network is unreachable|No route to host|Connection timed out|Connection reset|Connection closed/i.test(t)));
}
function sshProbeOnce(host, port) {
  return new Promise(res => {
    const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new'];
    if (port) args.push('-p', String(port));
    args.push('-T', 'git@' + host);
    execFile('ssh', args, { timeout: 14000, env: gitEnv() }, (err, stdout, stderr) => {
      const combined = String(stdout || '') + '\n' + String(stderr || '');
      const parsed = parseSshAuth(combined);
      if (parsed.ok) return res({ ok: true, greeting: parsed.greeting, user: sshAuthUser(parsed.greeting) || '', msg: parsed.greeting });
      const errText = String(stderr || '') + (stdout ? '\n' + String(stdout) : '');
      const fake = { err: err || new Error('ssh failed'), errText };
      const key = gitStderrKeyLine(errText || (err && err.message) || '');
      res({ ok: false, greeting: '', user: '', msg: gitTestHint('git@' + host + ':u/r.git', fake).slice(0, 260), detail: key, errText, errCode: err && err.code, timeout: !!(err && (err.killed || err.code === 'ETIMEDOUT')) });
    });
  });
}
// 探测某平台 SSH 身份；GitHub 22 端口连不上时自动改试 ssh.github.com:443 并自动写 ~/.ssh/config 443 标记块
async function sshProbePlatform(platform) {
  const pl = platform === 'gitee' ? 'gitee' : 'github';
  const t0 = Date.now();
  let r = await sshProbeOnce(platformHost(pl), 0);
  r.platform = pl;
  if (r.ok) { r.ms = Date.now() - t0; return r; }
  if (pl === 'github' && sshShouldFallback443(r)) {
    const r2 = await sshProbeOnce('ssh.github.com', 443);
    const ms = Date.now() - t0;
    if (r2.ok) {
      const cfg = sshSet443(true);
      return Object.assign({}, r2, { platform: pl, ms, via443: true, config443: !!(cfg && cfg.ok) });
    }
    return Object.assign({}, r2, { platform: pl, ms, via443Tried: true, msg: '22 端口连不上，443 端口也失败：' + r2.msg, detail: r2.detail || r.detail });
  }
  r.ms = Date.now() - t0;
  return r;
}
async function sshProbeAll() {
  const [github, gitee] = await Promise.all([sshProbePlatform('github'), sshProbePlatform('gitee')]);
  return { github, gitee, ok: !!(github.ok && gitee.ok), okAny: !!(github.ok || gitee.ok), text: formatSshProbeLine('github', github) + '\n' + formatSshProbeLine('gitee', gitee) };
}
function sshProbeGithub() { return sshProbePlatform('github'); }
async function gitReadIdentity(scope, root) {
  const local = scope === 'local';
  if (local && !root) return { name: '', email: '', ok: false };
  const cwd = local ? root : os.homedir();
  const flag = local ? '--local' : '--global';
  const [nm, em] = await Promise.all([gitExec(['config', flag, '--get', 'user.name'], cwd), gitExec(['config', flag, '--get', 'user.email'], cwd)]);
  const id = { name: nm.err ? '' : nm.out.trim(), email: em.err ? '' : em.out.trim() };
  id.ok = !!(id.name && id.email);
  return id;
}
// v0.10.3：设置账户（scope=global 写 ~/.gitconfig 本机所有仓库；scope=local 写当前仓库 .git/config）
async function gitSetIdentity(name, email, scope, root) {
  const n = String(name === undefined || name === null ? '' : name).trim();
  const e = String(email === undefined || email === null ? '' : email).trim();
  const sc = scope === 'local' ? 'local' : 'global';
  if (!n) return { ok: false, msg: 'user.name 不能为空' };
  if (!/^[^\s@]+@[^\s@]+$/.test(e)) return { ok: false, msg: 'user.email 格式不对（示例 you@example.com）' };
  if (sc === 'local') {
    if (!root) return { ok: false, msg: '请先打开一个 Git 仓库，再设置本项目身份（git config --local）' };
    const inside = await gitExec(['rev-parse', '--is-inside-work-tree'], root);
    if (inside.err || inside.out !== 'true') return { ok: false, msg: '当前工作区不是 Git 仓库，不能设置本项目身份（git config --local）' };
  }
  const flag = sc === 'local' ? '--local' : '--global';
  const cwd = sc === 'local' ? root : os.homedir();
  const r1 = await gitExec(['config', flag, 'user.name', n], cwd);
  if (r1.err) return { ok: false, msg: '保存 user.name 失败：' + String(r1.errText || r1.err.message).slice(0, 160) };
  const r2 = await gitExec(['config', flag, 'user.email', e], cwd);
  if (r2.err) return { ok: false, msg: '保存 user.email 失败：' + String(r2.errText || r2.err.message).slice(0, 160) };
  return { ok: true, scope: sc, msg: sc === 'local' ? ('本项目 Git 身份已保存：' + n + ' <' + e + '>（仅当前仓库）') : ('全局 Git 身份已保存：' + n + ' <' + e + '>（本机所有仓库）') };
}
async function gitState() {
  const root = wsRoot();
  const sshKeys = sshKeyStatus();
  const identityGlobal = await gitReadIdentity('global');
  const emptyLocal = { name: '', email: '', ok: false };
  if (!root) return { noWs: true, root: null, isRepo: false, remote: null, remoteProto: '', remoteProtoLabel: '', remotePlatform: '', remoteIsGithub: false, remoteIsGitee: false, githubSshSuggested: '', sshSuggested: '', identity: Object.assign({}, identityGlobal), identityGlobal, identityLocal: emptyLocal, sshKeys, version: EXT_VERSION };
  const inside = await gitExec(['rev-parse', '--is-inside-work-tree'], root);
  if (inside.err || inside.out !== 'true') return { root, isRepo: false, remote: null, remoteProto: '', remoteProtoLabel: '', remotePlatform: '', remoteIsGithub: false, remoteIsGitee: false, githubSshSuggested: '', sshSuggested: '', identity: Object.assign({}, identityGlobal), identityGlobal, identityLocal: emptyLocal, sshKeys, version: EXT_VERSION };
  const [br, head, st, rem, up, lg, brs, sta, identityLocal] = await Promise.all([
    gitExec(['branch', '--show-current'], root),
    gitExec(['log', '-1', '--format=%h%x1f%s%x1f%an%x1f%ar'], root),
    gitExec(['status', '--porcelain=v1'], root),
    gitExec(['remote', '-v'], root),
    gitExec(['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'], root),
    gitExec(['log', '-20', '--format=%h%x1f%s%x1f%an%x1f%ar'], root),
    gitExec(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], root),
    gitExec(['stash', 'list', '--format=%gd%x1f%s'], root),
    gitReadIdentity('local', root)
  ]);
  let remote = null;
  for (const line of rem.out.split('\n')) {
    const m = line.match(/^(\S+)\s+(\S+)\s+\(fetch\)$/);
    if (m) { remote = { name: m[1], url: m[2] }; break; }
  }
  const hp = head.err ? null : head.out.split('\x1f');
  const upParts = up.err ? null : up.out.split(/\s+/);
  // 当前生效身份：本项目（local）优先，否则全局（global）；两个作用域分别回传供面板显示
  const identity = { name: identityLocal.name || identityGlobal.name, email: identityLocal.email || identityGlobal.email };
  identity.ok = !!(identity.name && identity.email);
  const proto = remote ? remoteProtocol(remote.url) : '';
  const platform = remote ? remotePlatformFromUrl(remote.url) : '';
  const sshSuggested = remote ? httpsToSshFor(remote.url) : '';
  return {
    root, isRepo: true,
    branch: br.out || '(detached)',
    head: hp ? { hash: hp[0], subject: hp[1], author: hp[2], when: hp[3] } : null,
    remote, repoName: remote ? repoNameFromUrl(remote.url) : repoNameFromUrl(root),
    remoteProto: proto, remoteProtoLabel: remoteProtocolLabel(proto),
    remotePlatform: platform,
    remoteIsGithub: platform === 'github',
    remoteIsGitee: platform === 'gitee',
    githubSshSuggested: platform === 'github' ? sshSuggested : '',
    sshSuggested,
    identity, identityGlobal, identityLocal, sshKeys, version: EXT_VERSION,
    ahead: upParts ? +upParts[0] : null, behind: upParts ? +upParts[1] : null,
    status: st.out ? st.out.split('\n').map(l => ({ xy: l.slice(0, 2), path: l.slice(3) })) : [],
    log: lg.err ? [] : lg.out.split('\n').map(l => { const p = l.split('\x1f'); return { hash: p[0], subject: p[1], author: p[2], when: p[3] }; }),
    branches: brs.out ? brs.out.split('\n') : [],
    stash: sta.out ? sta.out.split('\n').map(l => { const p = l.split('\x1f'); return { id: p[0], subject: p[1] }; }) : []
  };
}
function postGit(o) { if (gitPanel) gitPanel.webview.postMessage(o); }
async function refreshGit() { postGit(Object.assign({ type: 'gitState' }, await gitState())); }
function gitSchedule() {
  if (!gitPanel) return;
  clearTimeout(gitTimer);
  gitTimer = setTimeout(() => { refreshGit(); }, 1500);
}
// 从 stderr 里挑关键错误行给用户看（最多 2 行、240 字）
function gitStderrKeyLine(errText) {
  const lines = String(errText || '').split('\n').map(x => x.trim()).filter(Boolean);
  const key = lines.filter(l => /fatal:|error:|Permission denied|Could not resolve|timed out|Connection|refused|Host key|not found|does not appear|Authentication failed/i.test(l));
  return (key.length ? key : lines).slice(0, 2).join(' / ').slice(0, 240);
}
// 失败原因 → 中文可操作提示（纯函数，便于单测）
function gitTestHint(url, r) {
  const errText = String((r && r.errText) || '').trim();
  const emsg = String((r && r.err && r.err.message) || '');
  const code = r && r.err && r.err.code;
  const all = errText + '\n' + emsg;
  const isTimeout = !!((r && r.err) && (r.err.killed || code === 'ETIMEDOUT' || /ETIMEDOUT|timed? ?out/i.test(all)));
  const isHttps = /^https?:\/\//i.test(String(url || ''));
  const hostMatch = String(url || '').match(/^(?:https?:\/\/|ssh:\/\/|git@)(?:www\.)?([^\/:\s]+)/i);
  const host = hostMatch ? hostMatch[1].toLowerCase() : '';
  const isGitee = host === 'gitee.com';
  const hints = [];
  if (isTimeout) {
    if (isGitee) hints.push('连接超时：检查网络，Gitee 22 端口可能被拦截，可切 5G/换网络再试');
    else hints.push('连接超时：检查网络，校园 Wi-Fi 可能拦截 22 端口，可切 5G 再试；也可在 ~/.ssh/config 让 github.com 走 ssh.github.com:443（Host github.com / HostName ssh.github.com / Port 443 / User git）');
  }
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(all)) hints.push('主机指纹校验失败：在 Termux 执行 ssh-keygen -R github.com（或对应主机）清除旧记录后重试');
  if (/Permission denied \(publickey|Permission denied, please try again|Authentication failed|could not read Username/i.test(all)) hints.push('SSH/账号认证失败：确认已把 ~/.ssh/id_ed25519.pub 加入 GitHub/Gitee；没有密钥可在 Termux 执行 ssh-keygen -t ed25519 生成');
  if (/Could not resolve host|Name or service not known|Network is unreachable|Connection refused|Failed to connect/i.test(all)) hints.push('网络/DNS 解析失败：检查是否联网、远程地址是否写对');
  if (/Repository not found|not found|does not appear to be a git repository|No such file or directory/i.test(all)) hints.push('仓库不存在或无权限：核对 URL 与账号权限（私有仓库需 SSH 密钥或令牌）');
  if (isHttps) hints.push(isGitee ? 'Gitee HTTPS 需要账号密码/令牌，建议点「改远程」换成 SSH 地址 git@gitee.com:用户名/仓库.git' : 'HTTPS 需要账号令牌，建议点「改远程」换成 SSH 地址 git@github.com:用户名/仓库.git');
  if (!hints.length) hints.push('检查网络、远程地址与 SSH 密钥，或点「改远程」确认地址');
  return Array.from(new Set(hints)).join('；');
}
async function gitTest() {
  const s = await gitState();
  if (!s.isRepo || !s.remote) {
    postGit({ type: 'conn', ok: false, noRemote: !!(s.isRepo && !s.remote), msg: s.isRepo ? '未配置远程仓库：点顶部「改远程」填写地址' : '当前不是 Git 仓库（先点「初始化」或「克隆」）' });
    return;
  }
  if (gitTesting) return;
  gitTesting = true;
  const t0 = Date.now();
  try {
    // v0.10.3：远程是 GitHub / Gitee SSH 时顺带探测对应平台 SSH 身份；GitHub 22 不通自动改试 443
    const sshPlat = isGithubSshUrl(s.remote.url) ? 'github' : (isGiteeSshUrl(s.remote.url) ? 'gitee' : '');
    const [r, sshInfo] = await Promise.all([
      gitExec(['ls-remote', s.remote.name, 'HEAD'], s.root, 28000),
      sshPlat ? sshProbePlatform(sshPlat) : Promise.resolve(null)
    ]);
    const ms = Date.now() - t0;
    const sshText = sshInfo
      ? (sshInfo.ok ? ('SSH 身份（' + platformName(sshPlat) + '）：' + (sshInfo.user ? ('已认证为 ' + sshInfo.user) : sshInfo.greeting))
        : ('SSH 检查（' + platformName(sshPlat) + '）：' + sshInfo.msg + (sshInfo.detail ? '｜' + sshInfo.detail : '') + (sshInfo.via443Tried ? '（已自动改试 443 端口）' : '')))
      : '';
    if (!r.err) { postGit({ type: 'conn', ok: true, ms, msg: '远程可达', ssh: sshInfo, sshText }); return; }
    const hint = gitTestHint(s.remote.url, r);
    const key = gitStderrKeyLine(r.errText || r.err.message || '');
    postGit({ type: 'conn', ok: false, ms, msg: hint + (key ? '｜' + key : ''), detail: key, timeout: !!(r.err && (r.err.killed || r.err.code === 'ETIMEDOUT')), ssh: sshInfo, sshText });
  } finally { gitTesting = false; }
}
async function gitOp(m) {
  const root = wsRoot(); if (!root) return postGit({ type: 'error', msg: '请先打开一个文件夹' });
  const run = async (args, okMsg, timeout) => {
    const r = await gitExec(args, root, timeout);
    if (r.err) postGit({ type: 'error', msg: (r.errText || r.err.message).slice(0, 300) });
    else postGit({ type: 'toast', msg: okMsg + (r.out ? '：' + r.out.split('\n')[0].slice(0, 120) : '') });
    await refreshGit();
    return r;
  };
  switch (m.op) {
    case 'fetch': return run(['fetch', '--all', '--prune'], 'fetch 完成');
    case 'pull': return run(['pull', '--ff-only'], 'pull 完成（快进）');
    case 'push': {
      const up = await gitExec(['rev-parse', '--abbrev-ref', '@{upstream}'], root);
      return up.err ? run(['push', '-u', 'origin', 'HEAD'], 'push 完成并设置上游', 60000) : run(['push'], 'push 完成', 60000);
    }
    case 'add': return run(['add', '-A'], '已暂存全部改动');
    // v0.9.2：以下输入全部由 webview 自绘弹层随消息带上来（m.message / m.name / m.url / m.dest / m.value）
    case 'commit': {
      const msg = String(m.message === undefined || m.message === null ? '' : m.message).trim();
      if (!msg) return postGit({ type: 'error', msg: '提交信息不能为空（输入后点确定或按回车）' });
      // 先查身份再提交：避免 git 报错后再补一条 error 造成双提示（v0.8.0）
      const em = await gitExec(['config', '--get', 'user.email'], root);
      const nm = await gitExec(['config', '--get', 'user.name'], root);
      if (!em.out.trim() || !nm.out.trim()) return postGit({ type: 'error', msg: '请先配置身份：git config --global user.name 与 user.email' });
      const r = await run(['commit', '-m', msg], '提交完成');
      if (!r.err) postGit({ type: 'ovClose' });
      return r;
    }
    case 'commitPush': {
      const msg = String(m.message === undefined || m.message === null ? '' : m.message).trim();
      if (!msg) return postGit({ type: 'error', msg: '提交信息不能为空（输入后点确定或按回车）' });
      const em = await gitExec(['config', '--get', 'user.email'], root);
      const nm = await gitExec(['config', '--get', 'user.name'], root);
      if (!em.out.trim() || !nm.out.trim()) return postGit({ type: 'error', msg: '请先配置身份：git config --global user.name 与 user.email' });
      const c = await gitExec(['commit', '-m', msg], root);
      if (c.err) { postGit({ type: 'error', msg: (c.errText || c.err.message).slice(0, 300) }); await refreshGit(); return; }
      const r = await run(['push', '-u', 'origin', 'HEAD'], '提交并 push 完成', 60000);
      if (!r.err) postGit({ type: 'ovClose' });
      return r;
    }
    case 'branchNew': {
      const name = String(m.name === undefined || m.name === null ? '' : m.name).trim();
      if (!name) return postGit({ type: 'error', msg: '分支名不能为空（输入后点确定或按回车）' });
      if (!gitValidBranchName(name)) return postGit({ type: 'error', msg: '分支名不合法：不能含空格、~ ^ : ? * [ \\、不能以 - 或 / 开头/结尾、不能含 ..' });
      const r = await run(['checkout', '-b', name], '已创建并切换分支');
      if (!r.err) postGit({ type: 'ovClose' });
      return r;
    }
    case 'branchSwitch': {
      const s = await gitState();
      const pick = await vscode.window.showQuickPick(s.branches.map(b => ({ label: b })), { ignoreFocusOut: true, placeHolder: '切换分支' });
      if (!pick) return;
      return run(['checkout', pick.label], '已切换分支');
    }
    case 'checkout': return run(['checkout', String(m.name || '')], '已切换分支');
    case 'remoteSet': {
      const url = normalizeGitUrl(String(m.url === undefined || m.url === null ? '' : m.url).trim(), m.proto, m.platform || 'github');
      if (!url) return postGit({ type: 'error', msg: '远程仓库 URL 不能为空（输入后点确定或按回车）' });
      if (!gitValidRemoteUrl(url)) return postGit({ type: 'error', msg: 'URL 格式不对：示例 git@github.com:用户名/仓库.git、git@gitee.com:用户名/仓库.git、https://github.com/用户名/仓库.git 或本地路径 /path/to/repo.git' });
      const has = await gitExec(['remote', 'get-url', 'origin'], root);
      const r = has.err ? await run(['remote', 'add', 'origin', url], '已添加远程 origin') : await run(['remote', 'set-url', 'origin', url], '已更新远程 origin');
      if (!r.err) {
        postGit({ type: 'ovClose' });
        // v0.10.3：GitHub / Gitee HTTPS 都提示「需令牌 / 建议换 SSH」
        const ssh = httpsToSshFor(url);
        if (ssh) {
          const plName = platformName(remotePlatformFromUrl(url));
          const tip = plName === 'Gitee' ? ('Gitee HTTPS 需用户名+密码/私人令牌；建议改用 SSH 地址 ' + ssh) : ('GitHub HTTPS 需用户名+个人令牌 PAT；建议改用 SSH 地址 ' + ssh);
          postGit({ type: 'toast', msg: '提醒：' + tip });
        }
      }
      return r;
    }
    case 'stash': return run(['stash', 'push', '-m', '面板暂存 ' + new Date().toLocaleString()], '已 stash');
    case 'stashPop': return run(['stash', 'pop'], '已恢复 stash');
    case 'init': return run(['init'], '已初始化仓库');
    case 'diff': {
      const s = await gitState();
      const entry = (s.status || []).find(x => x.path === m.path);
      let text;
      if (entry && entry.xy.includes('?')) {
        try { text = (await fsp.readFile(path.join(root, m.path), 'utf8')).split('\n').slice(0, 200).join('\n'); }
        catch (e) { text = '（无法读取文件）'; }
      } else {
        const r = await gitExec(['diff', 'HEAD', '--', m.path], root);
        text = r.out || '（与 HEAD 无差异）';
      }
      postGit({ type: 'diffView', path: m.path, text });
      return;
    }
    case 'clone': {
      const url = normalizeGitUrl(String(m.url === undefined || m.url === null ? '' : m.url).trim(), m.proto, m.platform || 'github');
      if (!url) return postGit({ type: 'error', msg: '仓库 URL 不能为空（输入后点确定或按回车）' });
      if (!gitValidRemoteUrl(url)) return postGit({ type: 'error', msg: 'URL 格式不对：示例 https://github.com/用户名/仓库.git、https://gitee.com/用户名/仓库.git、git@github.com:用户名/仓库.git 或 git@gitee.com:用户名/仓库.git' });
      const destTxt = String(m.dest === undefined || m.dest === null ? '' : m.dest).trim();
      // 落点留空 → 工作区目录下 <仓库名>（默认工作区目录 ~/projects，即 ~/projects/<仓库名>）
      const target = destTxt ? path.resolve(expandHomePath(destTxt)) : path.join(wsRootAbs(), repoNameFromUrl(url));
      if (fs.existsSync(target)) { postGit({ type: 'error', msg: '克隆目标已存在：' + shortPath(target) + '（请换一个落点目录）' }); return; }
      const r = await gitExec(['clone', url, target], os.homedir(), 120000);
      if (r.err) {
        const hint = gitTestHint(url, r), key = gitStderrKeyLine(r.errText || r.err.message || '');
        postGit({ type: 'error', msg: ('克隆失败：' + hint + (key ? '｜' + key : '')).slice(0, 600) });
      } else {
        postGit({ type: 'ovClose' });
        const ssh = httpsToSshFor(url);
        let note = '';
        if (ssh) {
          const plName = platformName(remotePlatformFromUrl(url));
          note = '｜提醒：' + (plName === 'Gitee' ? 'Gitee HTTPS 需用户名+密码/私人令牌' : 'GitHub HTTPS 需用户名+个人令牌 PAT') + '；后续 push 建议把远程换成 SSH 地址 ' + ssh;
        }
        // v0.9.3：不再用原生通知询问，改为面板内确认弹层（确定 = 打开新仓库，取消 = 留在当前）
        postGit({ type: 'cloneDone', path: target, text: '克隆完成：' + shortPath(target) + note });
      }
      await refreshGit();
      return;
    }
    case 'remoteRemove': { const r = await run(['remote', 'remove', 'origin'], '已删除远程 origin'); if (!r.err) postGit({ type: 'ovClose' }); return r; }
    case 'copyHash': await vscode.env.clipboard.writeText(String(m.hash || '')); postGit({ type: 'toast', msg: '已复制提交哈希' }); return;
    case 'copyUrl': {
      const s = await gitState();
      await vscode.env.clipboard.writeText(s.remote ? s.remote.url : '');
      postGit({ type: 'toast', msg: '已复制远程 URL' });
      return;
    }
    default: return postGit({ type: 'error', msg: '未知操作：' + String(m.op || '') });
  }
}

function gitHtml(cspSource) {
  const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src ${cspSource} 'nonce-${nonce}';">
<style>
 body{font-family:var(--vscode-font-family);color:var(--vscode-editor-foreground);background:var(--vscode-editor-background);margin:0;padding:12px;font-size:13px}
 #top{display:flex;align-items:center;gap:8px;flex-wrap:wrap;position:sticky;top:0;background:var(--vscode-editor-background);padding:6px 0;z-index:2}
 .title{font-size:15px;font-weight:600;margin-right:auto}
 button{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:none;border-radius:4px;padding:5px 10px;cursor:pointer;font-size:12px}
 button:hover{background:var(--vscode-button-hoverBackground)}
 button.link{background:none;color:var(--vscode-textLink-foreground);padding:2px 6px}
 button.link.cur{font-weight:700;text-decoration:underline}
 #gremote{opacity:.75;font-size:12px;word-break:break-all;margin:2px 0 6px}
 #gconn{background:var(--vscode-textBlockQuote-background);border:1px solid var(--vscode-panel-border);border-radius:6px;padding:8px 10px;margin:4px 0 10px;font-size:12px;line-height:1.75}
 #gconn .connrow{display:flex;align-items:center;gap:6px;flex-wrap:wrap;word-break:break-all}
 #gconn .url{font-family:var(--vscode-editor-font-family);word-break:break-all}
 .badge{display:inline-block;border-radius:8px;padding:1px 8px;font-size:11px;font-weight:600;color:#fff;background:#666}
 .badge.ssh{background:#2f7d32}.badge.https{background:#9a6b00}.badge.local{background:#3a5f9e}.badge.other{background:#666}
 #gHostRow{opacity:.9}#gSshRow{opacity:.9}#gIdentRow{opacity:.9}
 #gSshBox{background:var(--vscode-textBlockQuote-background);border:1px solid var(--vscode-panel-border);border-radius:6px;padding:8px 10px;margin:4px 0 10px;font-size:12px;line-height:1.75}
 #gSshBox .connrow{display:flex;align-items:center;gap:6px;flex-wrap:wrap;word-break:break-all;margin:2px 0}
 #gSshConn{font-size:12px;white-space:pre-line;line-height:1.7}
 .sshMain{padding:8px 14px;font-size:13px;font-weight:600}
 .sshSubLink{margin-top:2px}
 button:disabled{opacity:.55;cursor:default}
 #gchips{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px}
 .chip{border:1px solid var(--vscode-panel-border);border-radius:10px;padding:2px 10px;font-size:12px;opacity:.9}
 #conn{font-size:12px;margin-left:8px}
 #conn.ok{color:var(--vscode-testing-iconPassed,#3fb950)}
 #conn.bad{color:var(--vscode-testing-iconFailed,#f85149)}
 #conn{max-width:100%;word-break:break-all;white-space:normal}
 button:disabled{opacity:.55;cursor:default}
 h3{font-size:13px;margin:14px 0 6px;opacity:.8}
 table{width:100%;border-collapse:collapse}
 th{text-align:left;opacity:.65;font-weight:500;padding:5px 8px;border-bottom:1px solid var(--vscode-panel-border)}
 td{padding:5px 8px;border-bottom:1px solid var(--vscode-panel-border);vertical-align:middle}
 td.name{cursor:pointer}
 td.num{opacity:.7;white-space:nowrap;font-variant-numeric:tabular-nums}
 td.xy{font-family:var(--vscode-editor-font-family);white-space:pre;opacity:.8}
 tr:hover td{background:var(--vscode-list-hoverBackground)}
 .empty{opacity:.6;padding:14px;text-align:center}
 #gBranches{display:flex;gap:4px;flex-wrap:wrap}
 .stashline{opacity:.8;font-size:12px;padding:2px 0}
 #gDiff{display:none;background:var(--vscode-textBlockQuote-background);border:1px solid var(--vscode-panel-border);border-radius:6px;padding:8px;font-family:var(--vscode-editor-font-family);font-size:12px;white-space:pre-wrap;word-break:break-all;max-height:300px;overflow:auto;margin-top:10px}
 #gNoRepo{opacity:.8;padding:10px 0}
 #toast{position:fixed;bottom:14px;left:50%;transform:translateX(-50%);background:var(--vscode-notifications-background);color:var(--vscode-notifications-foreground);border:1px solid var(--vscode-notifications-border);padding:8px 14px;border-radius:6px;display:none;max-width:80%}
${OV_CSS}
</style></head><body>
<div id="top"><span class="title" id="gtitle">🌿 Git 仓库 · v${EXT_VERSION}</span><span id="conn"></span>
<button id="bGRefresh">刷新</button><button id="bGTest">测连通</button><button id="bGCopyUrl" style="display:none">复制URL</button><button id="bGFetch">fetch</button><button id="bGPull">pull</button><button id="bGPush">push</button><button id="bGAdd">暂存全部</button><button id="bGCommit">提交</button><button id="bGCommitPush">提交并push</button><button id="bGStash">stash</button><button id="bGStashPop">恢复stash</button><button id="bGBranchNew">新分支</button><button id="bGBranchSwitch">切分支</button><button id="bGRemote">改远程</button><button id="bGClone">克隆</button><button id="bGInit">初始化</button></div>
<div id="gconn">
 <div id="gRemoteRow" class="connrow"></div>
 <div id="gNoRemote" class="connrow" style="display:none">未配置远程仓库：点「改远程」填写地址，或点「克隆」拉取远程仓库。
   <button id="bGrEdit">改远程</button><button id="bGrClone">克隆</button></div>
 <div id="gRemoteBtns" class="connrow" style="display:none"><button id="bGrEdit2">改远程</button><button id="bGrCopy">复制 URL</button><button id="bGrDel">删除远程</button><button id="bGrClone2">克隆</button></div>
 <div id="gHostRow" class="connrow"></div>
 <div id="gSshRow" class="connrow"></div>
</div>
<h3>SSH 与 GitHub / Gitee</h3>
<div id="gSshBox">
 <div id="gSshKey"></div>
 <div id="gSshPub" style="font-family:var(--vscode-editor-font-family);font-size:11px;word-break:break-all;opacity:.85"></div>
 <div class="connrow"><button id="bSshGen" class="sshMain">生成密钥并复制</button><button id="bSshTest" class="sshMain">测试连通</button><button id="bIdSet" class="sshMain">设置账户</button></div>
 <div id="gSshConn" class="connrow"></div>
 <div id="gSshHint" style="opacity:.7">「生成密钥并复制」：无密钥时生成 ~/.ssh/id_ed25519 并自动复制公钥；已有密钥不覆盖，直接复制公钥——粘贴到 GitHub / Gitee 的 SSH 公钥设置页。「测试连通」同时测试 GitHub 与 Gitee SSH 并分别显示结果（已认证为 &lt;用户名&gt;）；GitHub 22 端口不通时自动改试 ssh.github.com:443 并标注「（经 443 端口）成功」。「设置账户」可设置全局（git config --global）或本项目（git config --local）的 user.name / user.email。</div>
 <div id="gSsh443Row" class="connrow sshSubLink" style="display:none"><button id="bSsh443Undo" class="link">撤销 GitHub 443 配置</button></div>
 <div id="gIdentRow" class="connrow"></div>
 <div id="gIdentLocal" class="connrow"></div>
</div><div id="gchips"></div><div id="gNoRepo" style="display:none">当前工作区不是 Git 仓库：可点「初始化」新建，或点「克隆」拉取远程仓库。</div>
<h3>工作区改动（点击看 diff）</h3>
<table><thead><tr><th>状态</th><th>文件</th></tr></thead><tbody id="gStatus"></tbody></table>
<h3>最近提交（点击复制哈希）</h3>
<table><thead><tr><th>哈希</th><th>说明</th><th>作者 · 时间</th></tr></thead><tbody id="gLog"></tbody></table>
<h3>分支（点击切换）</h3><div id="gBranches"></div>
<h3>stash</h3><div id="gStash"></div>
<pre id="gDiff"></pre>
<div id="toast"></div>${OV_HTML}
<script nonce="${nonce}">
const api = acquireVsCodeApi();
const $ = id => document.getElementById(id);
function toast(m){ const t = $('toast'); t.textContent = m; t.style.display = 'block'; clearTimeout(t._h); t._h = setTimeout(() => t.style.display = 'none', 2600); }
function el(t, c, txt){ const e = document.createElement(t); if (c) e.className = c; if (txt !== undefined) e.textContent = txt; return e; }
const EXT_VER = '${EXT_VERSION}';
function emptyRow(tb, cols, txt){ const tr = el('tr'); const td = el('td', 'empty', txt); td.colSpan = cols; tr.appendChild(td); tb.appendChild(tr); }
// v0.9.2 Git 面板自绘输入弹层（提交信息 / 新分支 / 改远程 / 克隆 URL+落点）：Enter / 软键盘确定 / 点确定 均可提交；
// 校验失败或 git 报错由扩展回 error → 显示在弹层内，弹层不关、已输内容保留；成功回 ovClose。
let ovCb = null, ovBusy = false, ovPendingEnter = false, gsCur = null;
function ovOpenF(title, hint, fields, cb){
  ovCb = cb; ovBusy = false; ovPendingEnter = false;
  $('ovTitle').textContent = title; $('ovHint').textContent = hint;
  const box = $('ovFields'); box.textContent = '';
  fields.forEach(f => {
    const row = el('div', 'ovRow');
    if (f.label){ const lab = el('label', '', f.label); lab.htmlFor = 'ovf_' + f.key; row.appendChild(lab); }
    if (f.type === 'radio') {
      const grp = el('div', 'ovRadios'); grp.id = 'ovf_' + f.key;
      const opts = f.options || [];
      const firstVal = opts.length ? (typeof opts[0] === 'string' ? opts[0] : opts[0].v) : '';
      const initVal = f.value !== undefined ? f.value : firstVal;
      opts.forEach(o => {
        const val = typeof o === 'string' ? o : o.v;
        const txt = typeof o === 'string' ? o : o.t;
        const dis = typeof o === 'object' && !!o.disabled;
        const lab = el('label', 'ovRadio' + (dis ? ' disabled' : ''));
        const r = el('input'); r.type = 'radio'; r.name = 'ovr_' + f.key; r.value = val; r.disabled = dis; r.checked = (val === initVal);
        r.dataset.key = f.key;
        r.addEventListener('change', () => { $('ovErr').textContent = ''; updateGhTip(); });
        lab.appendChild(r);
        const wrap = el('span', 'ovRadioTxt'); wrap.appendChild(el('b', '', txt));
        if (typeof o === 'object' && o.d) wrap.appendChild(el('small', '', o.d));
        lab.appendChild(wrap); grp.appendChild(lab);
      });
      row.appendChild(grp); box.appendChild(row); return;
    }
    let inp;
    if (f.type === 'select' || f.type === 'proto') {
      inp = el('select');
      (f.options || []).forEach(o => { const op = el('option', '', typeof o === 'string' ? o : o.t); op.value = typeof o === 'string' ? o : o.v; inp.appendChild(op); });
      inp.value = f.value || (f.options && f.options[0] ? (typeof f.options[0] === 'string' ? f.options[0] : f.options[0].v) : '');
      inp.addEventListener('change', () => { $('ovErr').textContent = ''; updateGhTip(); });
    } else {
      inp = el('input'); inp.type = f.password ? 'password' : 'text';
      inp.setAttribute('enterkeyhint', 'done'); inp.setAttribute('autocomplete', 'off'); inp.setAttribute('autocorrect', 'off'); inp.setAttribute('autocapitalize', 'off'); inp.setAttribute('spellcheck', 'false');
      inp.value = f.value || '';
      inp.addEventListener('keydown', e => {
        if (e.isComposing || e.keyCode === 229) { if (e.key === 'Enter') ovPendingEnter = true; return; }
        if (e.key === 'Enter') { e.preventDefault(); ovSubmit(); }
      });
      inp.addEventListener('compositionend', () => { if (ovPendingEnter) { ovPendingEnter = false; setTimeout(ovSubmit, 0); } });
      inp.addEventListener('input', () => { $('ovErr').textContent = ''; updateGhTip(); });
    }
    inp.id = 'ovf_' + f.key; inp.dataset.key = f.key;
    row.appendChild(inp); box.appendChild(row);
  });
  $('ovErr').textContent = ''; $('ov').classList.add('show');
  updateGhTip();
  setTimeout(() => { try { const first = box.querySelector('input'); if (first) { first.focus(); if (first.select) first.select(); } } catch (e) {} }, 30);
}
function ovOpen(title, hint, value, password, cb){ ovOpenF(title, hint, [{ key: 'v', value: value || '', password: !!password }], vals => cb(vals.v)); }
function ovClose(){ $('ov').classList.remove('show'); ovCb = null; ovBusy = false; ovPendingEnter = false; const tip = $('ovTip'); if (tip) { tip.style.display = 'none'; tip.textContent = ''; } }
// v0.10.3：GitHub / Gitee 通用地址解析/拼装 + 弹层实时提示（平台由单选 platform 决定或由完整 URL 主机名识别）
function repoExtract(raw, platform){
  const t = String(raw || '').trim();
  const pats = [
    /^https?:\\/\\/(?:www\\.)?(github|gitee)\\.com\\/([A-Za-z0-9_.-]+)\\/([A-Za-z0-9_.-]+?)(?:\\.git)?\\/?$/i,
    /^git@(github|gitee)\\.com:([A-Za-z0-9_.-]+)\\/([A-Za-z0-9_.-]+?)(?:\\.git)?\\/?$/i,
    /^ssh:\\/\\/(?:[^@\\s]+@)?(github|gitee)\\.com(?::\\d+)?\\/([A-Za-z0-9_.-]+)\\/([A-Za-z0-9_.-]+?)(?:\\.git)?\\/?$/i
  ];
  for (const re of pats) { const m = t.match(re); if (m && m[2] && m[3]) return { owner: m[2], repo: m[3], platform: m[1].toLowerCase() }; }
  const sm = t.match(/^([A-Za-z0-9_.-]+)\\/([A-Za-z0-9_.-]+?)(?:\\.git)?\\/?$/);
  if (sm && sm[1] && sm[2]) return { owner: sm[1], repo: sm[2], platform: platform === 'gitee' ? 'gitee' : 'github' };
  return null;
}
function repoBuild(r, proto, platform){
  if (!r) return '';
  const pl = (r.platform === 'gitee' || r.platform === 'github') ? r.platform : (platform === 'gitee' ? 'gitee' : 'github');
  const host = pl === 'gitee' ? 'gitee.com' : 'github.com';
  return proto === 'https' ? ('https://' + host + '/' + r.owner + '/' + r.repo + '.git') : ('git@' + host + ':' + r.owner + '/' + r.repo + '.git');
}
function repoAutoConvert(raw, proto, platform){ const r = repoExtract(raw, platform); return r ? repoBuild(r, proto, platform) : raw; }
function ghExtract(raw){ return repoExtract(raw, 'github'); }
function ghBuild(r, proto){ return repoBuild(r, proto, 'github'); }
function ghAutoConvert(raw, proto){ return repoAutoConvert(raw, proto, 'github'); }
function updateGhTip(){
  const tip = $('ovTip'); if (!tip) return;
  const inp = $('ovf_url') || $('ovf_v');
  const sel = $('ovf_proto');
  if (!inp || !$('ov').classList.contains('show')) { tip.style.display = 'none'; tip.textContent = ''; return; }
  const plEl = document.querySelector('input[name="ovr_platform"]:checked');
  const platform = plEl ? plEl.value : 'github';
  const r = repoExtract(inp.value, platform);
  if (!r) { tip.style.display = 'none'; tip.textContent = ''; return; }
  const proto = sel ? sel.value : 'ssh';
  const pl = r.platform || platform;
  const plName = pl === 'gitee' ? 'Gitee' : 'GitHub';
  const target = repoBuild(r, proto, platform);
  const hasSsh = !!(gsCur && gsCur.sshKeys && gsCur.sshKeys.hasKey);
  tip.style.display = 'block'; tip.textContent = '';
  if (sel) tip.appendChild(el('div', '', '平台：' + plName + '；按当前协议（' + (proto === 'ssh' ? 'SSH' : 'HTTPS') + '）将使用：' + target + (hasSsh && proto === 'https' ? '（检测到本机 SSH 密钥，建议走 SSH）' : '')));
  if (proto === 'https') {
    tip.appendChild(el('div', '', (pl === 'gitee' ? 'Gitee HTTPS 需用户名+密码/私人令牌；' : 'GitHub HTTPS 需用户名+个人令牌 PAT；') + (hasSsh ? '本机已配 SSH，建议用 ' : '建议用 ') + repoBuild(r, 'ssh', platform)));
    const btn = el('button', '', '换成 SSH 地址'); btn.type = 'button'; btn.id = 'bGToSsh';
    btn.onclick = () => { if (sel) sel.value = 'ssh'; inp.value = repoBuild(r, 'ssh', platform); inp.dispatchEvent(new Event('input', { bubbles: true })); };
    tip.appendChild(btn);
  }
}
function ovConfirm(title, msg, cb){
  ovOpenF(title, msg, [], () => cb());
}
function ovErr(msg){ $('ovErr').textContent = msg || ''; ovBusy = false; }
function ovSubmit(){
  if (ovBusy || !$('ov').classList.contains('show')) return;
  ovBusy = true; $('ovErr').textContent = '';
  const o = {};
  $('ovFields').querySelectorAll('[data-key]').forEach(x => {
    if (x.type === 'radio') { if (x.checked) o[x.dataset.key] = x.value; }
    else o[x.dataset.key] = x.value;
  });
  // v0.10.3：按所选平台+协议自动归一化简写/地址（GitHub/Gitee owner/repo → SSH 或 HTTPS；HTTPS ↔ SSH 互转）
  if (o.proto && o.url !== undefined) o.url = repoAutoConvert(o.url, o.proto, o.platform || 'github');
  try { ovCb(o); } catch (e) { ovErr(String(e && e.message || e)); }
}
$('ovForm').addEventListener('submit', e => { e.preventDefault(); ovSubmit(); });
$('ovCancel').onclick = ovClose;
document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('ov').classList.contains('show')) { e.preventDefault(); ovClose(); } });
function protoCls(p){ return p === 'ssh' ? 'ssh' : p === 'https' ? 'https' : p === 'local' ? 'local' : 'other'; }
function renderRemote(s){
  const rr = $('gRemoteRow'); rr.textContent = '';
  const no = $('gNoRemote');
  const rb = $('gRemoteBtns');
  if (rb) rb.style.display = s.remote ? '' : 'none';
  if (s.remote) {
    no.style.display = 'none'; rr.style.display = '';
    rr.appendChild(el('span', 'badge ' + protoCls(s.remoteProto), s.remoteProtoLabel || '其他'));
    rr.appendChild(el('span', 'url', s.remote.name + ' → ' + s.remote.url));
    const isGitee = !!s.remoteIsGitee, isGithub = !!s.remoteIsGithub;
    const plName = isGitee ? 'Gitee' : (isGithub ? 'GitHub' : '');
    $('gHostRow').textContent = s.remoteProto === 'ssh'
      ? (plName ? (plName + ' 连接：SSH（' + s.remote.url + '）；点「测连通」可看 SSH 身份') : '远程协议：SSH')
      : (s.remoteProto === 'https'
        ? (plName ? (plName + ' 连接：HTTPS（' + (isGitee ? '需用户名+密码/令牌' : '需用户名+个人令牌 PAT') + '）；建议改远程换成 SSH：' + (s.sshSuggested || (isGitee ? 'git@gitee.com:OWNER/REPO.git' : 'git@github.com:OWNER/REPO.git'))) : '远程协议：HTTPS（需账号令牌/密码）')
        : (s.remoteProto === 'local' ? '远程协议：本地路径（不走网络，可直接「测连通」）' : ('远程协议：' + (s.remoteProtoLabel || '其他'))));
  } else if (s.isRepo) {
    rr.style.display = 'none'; no.style.display = '';
    $('gHostRow').textContent = '远程仓库：未配置 origin（点「改远程」填写地址，或「克隆」拉取远程仓库）';
  } else {
    rr.style.display = 'none'; no.style.display = 'none';
    $('gHostRow').textContent = '';
  }
  const k = s.sshKeys || {};
  $('gSshRow').textContent = 'SSH 密钥：' + (k.summary || '未检测到 ~/.ssh/id_ed25519（可点下方「生成密钥并复制」）');
  const pub = k.pub || {};
  $('gSshKey').textContent = 'SSH 密钥：' + (k.summary || '未检测到 ~/.ssh/id_ed25519（可点「生成密钥并复制」）');
  $('gSshPub').textContent = pub.exists ? ('公钥指纹/短摘要：' + pub.fingerprint + '｜' + pub.pubPath + '｜' + pub.preview + '（可粘贴到 GitHub / Gitee 的 SSH 公钥设置页）') : '公钥：未找到 ~/.ssh/id_ed25519.pub（点「生成密钥并复制」一次完成生成+复制，再粘贴到 GitHub / Gitee 的 SSH 公钥设置页）';
  const hasEd = !!(k.ed25519 || pub.exists);
  const gb = $('bSshGen'); gb.disabled = false; gb.textContent = hasEd ? '复制公钥' : '生成密钥并复制';
  const tb = $('bSshTest'); tb.disabled = false; tb.textContent = '测试连通';
  const en443 = !!(k.ssh443 && k.ssh443.enabled);
  $('gSsh443Row').style.display = en443 ? '' : 'none';
  const gid = s.identityGlobal || { ok: false };
  const lid = s.identityLocal || { ok: false };
  $('gIdentRow').textContent = gid.ok ? ('全局身份：' + gid.name + ' <' + gid.email + '>（git config --global，本机所有仓库）') : '全局身份：未配置（点「设置账户」填写 user.name / user.email）';
  $('gIdentLocal').textContent = s.isRepo ? (lid.ok ? ('本项目身份：' + lid.name + ' <' + lid.email + '>（git config --local，仅当前仓库）') : '本项目身份：未配置（点「设置账户」选择「本项目」填写）') : '本项目身份：当前工作区不是 Git 仓库（仅可用全局身份）';
}
function render(s){
  gsCur = s;
  $('gtitle').textContent = '🌿 ' + (s.repoName || '（未打开工作区）') + ' · v' + EXT_VER;
  renderRemote(s);
  const chips = $('gchips'); chips.textContent = '';
  if (s.isRepo){
    chips.appendChild(el('span', 'chip', '分支 ' + s.branch));
    chips.appendChild(el('span', 'chip', s.head ? ('HEAD ' + s.head.hash + ' · ' + s.head.subject) : '尚无提交'));
    chips.appendChild(el('span', 'chip', s.ahead === null ? '无上游' : ('领先 ' + s.ahead + ' / 落后 ' + s.behind)));
  }
  const ops = ['bGFetch','bGPull','bGPush','bGAdd','bGCommit','bGCommitPush','bGStash','bGStashPop','bGBranchNew','bGBranchSwitch','bGRemote'];
  ops.forEach(id => $(id).style.display = s.isRepo ? '' : 'none');
  $('bGInit').style.display = (!s.isRepo && s.root) ? '' : 'none';
  $('bGCopyUrl').style.display = s.remote ? '' : 'none';
  $('gNoRepo').style.display = (!s.isRepo && s.root) ? '' : 'none';
  const st = $('gStatus'); st.textContent = '';
  (s.status || []).forEach(f => { const tr = el('tr'); tr.appendChild(el('td', 'xy', f.xy)); const b = el('td', 'name', f.path); b.onclick = () => api.postMessage({ type: 'op', op: 'diff', path: f.path }); tr.appendChild(b); st.appendChild(tr); });
  if (!(s.status || []).length) emptyRow(st, 2, '工作区干净');
  const lg = $('gLog'); lg.textContent = '';
  (s.log || []).forEach(c => { const tr = el('tr'); const h = el('td', 'num', c.hash); h.style.cursor = 'pointer'; h.onclick = () => api.postMessage({ type: 'op', op: 'copyHash', hash: c.hash }); tr.appendChild(h); tr.appendChild(el('td', '', c.subject)); tr.appendChild(el('td', 'num', c.author + ' · ' + c.when)); lg.appendChild(tr); });
  if (!(s.log || []).length) emptyRow(lg, 3, '（无提交）');
  const bs = $('gBranches'); bs.textContent = '';
  (s.branches || []).forEach(b => { const btn = el('button', 'link' + (b === s.branch ? ' cur' : ''), b); btn.onclick = () => api.postMessage({ type: 'op', op: 'checkout', name: b }); bs.appendChild(btn); });
  const sta = $('gStash'); sta.textContent = '';
  (s.stash || []).forEach(x => sta.appendChild(el('div', 'stashline', x.id + ' ' + x.subject)));
  if (!(s.stash || []).length) sta.appendChild(el('div', 'stashline', '（无 stash）'));
}
window.addEventListener('message', e => { const m = e.data;
  if (m.type === 'gitState') render(m);
  else if (m.type === 'conn'){ const c = $('conn'); const base = m.ok ? ('✔ 连通正常 ' + m.ms + 'ms') : ('✘ 连通失败：' + m.msg); c.textContent = base + (m.sshText ? ' ｜ ' + m.sshText : ''); c.className = m.ok ? 'ok' : 'bad'; const tb = $('bGTest'); tb.disabled = false; tb.textContent = '测连通'; }
  else if (m.type === 'diffView'){ $('gDiff').textContent = '── ' + m.path + ' ──\\n' + m.text; $('gDiff').style.display = 'block'; }
  else if (m.type === 'sshTest'){
    const c = $('gSshConn'); c.textContent = m.text || '';
    c.style.color = m.ok ? 'var(--vscode-testing-iconPassed,#3fb950)' : (m.okAny ? 'var(--vscode-editorWarning-foreground,#d29922)' : 'var(--vscode-testing-iconFailed,#f85149)');
    const tb = $('bSshTest'); tb.disabled = false; tb.textContent = '测试连通';
  }
  else if (m.type === 'cloneDone'){ ovConfirm('克隆完成', m.text + ' 是否打开新仓库？', () => api.postMessage({ type: 'openFolder', path: m.path })); }
  else if (m.type === 'ovClose') ovClose();
  else if (m.type === 'toast') toast(m.msg);
  else if (m.type === 'error') { if ($('ov').classList.contains('show')) ovErr(m.msg); else toast('⚠ ' + m.msg); }
});
$('bGRefresh').onclick = () => api.postMessage({ type: 'refresh' });
$('bGTest').onclick = () => { const tb = $('bGTest'); if (tb.disabled) return; tb.disabled = true; tb.textContent = '测试中…'; const c = $('conn'); c.textContent = '测试中…'; c.className = ''; api.postMessage({ type: 'test' }); };
$('bGCopyUrl').onclick = () => api.postMessage({ type: 'op', op: 'copyUrl' });
[['bGFetch','fetch'],['bGPull','pull'],['bGPush','push'],['bGAdd','add'],['bGStash','stash'],['bGStashPop','stashPop'],['bGBranchSwitch','branchSwitch'],['bGInit','init']].forEach(p => { $(p[0]).onclick = () => api.postMessage({ type: 'op', op: p[1] }); });
$('bGCommit').onclick = () => ovOpen('提交','输入提交信息（可多行）。输入后点确定或按回车。','',false,v=>api.postMessage({type:'op',op:'commit',message:v}));
$('bGCommitPush').onclick = () => ovOpen('提交并 push','输入提交信息（提交后自动 push）。输入后点确定或按回车。','',false,v=>api.postMessage({type:'op',op:'commitPush',message:v}));
$('bGBranchNew').onclick = () => ovOpen('新建分支','输入新分支名（如 dev / feature-x）。输入后点确定或按回车。','',false,v=>api.postMessage({type:'op',op:'branchNew',name:v}));
function openRemoteOv(){
  const cur = (gsCur && gsCur.remote) ? gsCur.remote.url : '';
  const defProto = (gsCur && gsCur.remoteProto) === 'https' ? 'https' : 'ssh';
  const defPlatform = (gsCur && gsCur.remotePlatform === 'gitee') ? 'gitee' : 'github';
  ovOpenF('改远程（origin）','可选平台 GitHub / Gitee 与协议 SSH（推荐）/ HTTPS；填 owner/repo 简写（如 Guzifeng0613/EditHere）或完整 URL，简写会按所选平台+协议自动拼成 git@github.com:owner/repo.git / git@gitee.com:owner/repo.git / https://github.com/owner/repo.git / https://gitee.com/owner/repo.git。点确定或按回车。',[
    { key: 'platform', type: 'radio', label: '平台', value: defPlatform, options: [{ v: 'github', t: 'GitHub (github.com)' }, { v: 'gitee', t: 'Gitee (gitee.com)' }] },
    { key: 'proto', type: 'proto', label: '协议（有 SSH 密钥建议选 SSH）', value: defProto, options: [{ v: 'ssh', t: 'SSH（推荐）' }, { v: 'https', t: 'HTTPS（需令牌 PAT）' }] },
    { key: 'url', label: '仓库地址（owner/repo 简写或完整 URL）', value: cur }
  ], vals => api.postMessage({ type: 'op', op: 'remoteSet', url: vals.url, proto: vals.proto, platform: vals.platform || 'github' }));
  updateGhTip();
}
function openCloneOv(){
  const hasKey = !!(gsCur && gsCur.sshKeys && gsCur.sshKeys.hasKey);
  const defProto = hasKey ? 'ssh' : 'https';
  ovOpenF('克隆仓库','仓库 URL（支持 GitHub / Gitee 的 owner/repo 简写或完整 URL）+ 落点目录（留空 = 工作区目录 <仓库名>，通常 ~/projects/<仓库名>）。' + (hasKey ? '检测到本机 SSH 密钥，默认走 SSH。' : '未检测到 SSH 密钥，默认 HTTPS（需用户名+个人令牌 PAT）。') + ' 点确定或按回车。',[
    { key: 'platform', type: 'radio', label: '平台', value: 'github', options: [{ v: 'github', t: 'GitHub (github.com)' }, { v: 'gitee', t: 'Gitee (gitee.com)' }] },
    { key: 'proto', type: 'proto', label: '协议', value: defProto, options: [{ v: 'ssh', t: 'SSH（推荐）' }, { v: 'https', t: 'HTTPS（需令牌 PAT）' }] },
    { key: 'url', label: '仓库 URL（owner/repo 或完整 URL）', value: '' },
    { key: 'dest', label: '克隆落点目录（留空用默认 ~/projects/<仓库名>）', value: '' }
  ], vals => api.postMessage({ type: 'op', op: 'clone', url: vals.url, dest: vals.dest, proto: vals.proto, platform: vals.platform || 'github' }));
  updateGhTip();
}
$('bGRemote').onclick = openRemoteOv; $('bGrEdit').onclick = openRemoteOv; $('bGrEdit2').onclick = openRemoteOv;
$('bGClone').onclick = openCloneOv; $('bGrClone').onclick = openCloneOv; $('bGrClone2').onclick = openCloneOv;
$('bGrCopy').onclick = () => api.postMessage({ type: 'op', op: 'copyUrl' });
$('bGrDel').onclick = () => { const u = (gsCur && gsCur.remote) ? gsCur.remote.url : ''; ovConfirm('删除远程', '删除 origin（' + u + '）？只删除本地 git remote 配置，不删远程仓库和本地文件。', () => api.postMessage({ type: 'op', op: 'remoteRemove' })); };
$('bSshGen').onclick = () => {
  const b = $('bSshGen'); if (b.disabled) return;
  b.disabled = true; const old = b.textContent; b.textContent = '处理中…';
  api.postMessage({ type: 'sshGenCopy' });
  setTimeout(() => { if (b.textContent === '处理中…') { b.disabled = false; b.textContent = old; } }, 6000);
};
$('bSshTest').onclick = () => {
  const tb = $('bSshTest'); if (tb.disabled) return;
  tb.disabled = true; tb.textContent = '测试中…';
  const c = $('gSshConn'); c.textContent = '正在测试 GitHub 与 Gitee 的 SSH 连通…'; c.style.color = '';
  api.postMessage({ type: 'sshTest' });
};
$('bSsh443Undo').onclick = () => api.postMessage({ type: 'sshToggle443' });
$('bIdSet').onclick = () => {
  const g = (gsCur && gsCur.identityGlobal) || {};
  const l = (gsCur && gsCur.identityLocal) || {};
  const id = (gsCur && gsCur.identity) || {};
  const isRepo = !!(gsCur && gsCur.isRepo);
  const defScope = (isRepo && (l.name || l.email)) ? 'local' : 'global';
  ovOpenF('设置账户（Git 提交身份）','提交到 GitHub / Gitee 都用这个作者身份。全局 = git config --global（本机所有仓库）；本项目 = git config --local（仅当前仓库）。',[
    { key: 'scope', type: 'radio', label: '作用范围', value: defScope, options: [
      { v: 'global', t: '全局', d: 'git config --global，本机所有仓库' },
      { v: 'local', t: '本项目', d: isRepo ? 'git config --local，仅当前仓库' : '当前仓库不是 Git 仓库，不可用', disabled: !isRepo }
    ] },
    { key: 'name', label: 'user.name（用户名）', value: id.name || l.name || g.name || '' },
    { key: 'email', label: 'user.email（邮箱）', value: id.email || l.email || g.email || '' }
  ], vals => api.postMessage({ type: 'gitIdentitySet', name: vals.name, email: vals.email, scope: vals.scope || 'global' }));
};
api.postMessage({ type: 'ready' });
</script></body></html>`;
}
function openGitPanel() {
  if (gitPanel) { gitPanel.reveal(); return; }
  gitPanel = vscode.window.createWebviewPanel('termuxFileBridgeGit', '文件桥·Git 仓库可视化 · v' + EXT_VERSION, vscode.ViewColumn.One, { enableScripts: true, retainContextWhenHidden: true });
  gitPanel.webview.html = gitHtml(gitPanel.webview.cspSource);
  gitPanel.onDidDispose(() => { gitPanel = null; clearTimeout(gitTimer); clearInterval(gitPoll); });
  gitPoll = setInterval(() => { refreshGit(); }, 30000);
  gitPanel.webview.onDidReceiveMessage(async m => {
    try {
      if (m.type === 'ready') { await refreshGit(); gitTest().catch(e => postGit({ type: 'conn', ok: false, msg: e.message })); }
      else if (m.type === 'refresh') await refreshGit();
      else if (m.type === 'test') await gitTest();
      else if (m.type === 'op') await gitOp(m);
      else if (m.type === 'sshGenCopy') {
        // v0.10.3 单按钮：无密钥生成后立刻复制公钥；已有密钥不覆盖，直接复制公钥
        const r = await sshGenerateAndCopy();
        postGit({ type: r.ok ? 'toast' : 'error', msg: r.msg });
        await refreshGit();
      } else if (m.type === 'sshGenerate') {
        const r = await sshGenerateKey();
        postGit({ type: r.ok ? 'toast' : 'error', msg: r.msg });
        await refreshGit();
      } else if (m.type === 'sshCopyPub') {
        const info = sshPubInfo();
        if (!info.pubText) return postGit({ type: 'error', msg: '没有 ~/.ssh/id_ed25519.pub 公钥可复制（点「生成密钥并复制」）' });
        await vscode.env.clipboard.writeText(info.pubText);
        postGit({ type: 'toast', msg: '公钥已复制：粘贴到 GitHub / Gitee 的 SSH 公钥设置页' });
      } else if (m.type === 'sshTest') {
        // 一次测试 GitHub 与 Gitee 两个 SSH 连通并分别显示结果；GitHub 22 不通自动改试 ssh.github.com:443
        const r = await sshProbeAll();
        postGit({ type: 'sshTest', ok: r.ok, okAny: r.okAny, text: r.text, results: { github: r.github, gitee: r.gitee } });
        await refreshGit();
      } else if (m.type === 'sshToggle443') {
        const cur = sshConfig443State(); const r = sshSet443(!cur.enabled);
        postGit({ type: r.ok ? 'toast' : 'error', msg: r.msg });
        await refreshGit();
      } else if (m.type === 'gitIdentitySet') {
        const r = await gitSetIdentity(m.name, m.email, m.scope, wsRoot());
        if (r.ok) { postGit({ type: 'ovClose' }); postGit({ type: 'toast', msg: r.msg }); await refreshGit(); }
        else postGit({ type: 'error', msg: r.msg });
      } else if (m.type === 'openFolder') {
        const p = String(m.path || ''); if (p && fs.existsSync(p)) await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(p), false);
      }
    } catch (e) { postGit({ type: 'error', msg: e.message }); }
  });
}

// ---------- AI 模型供应商切换面板（cc-switch 直连机制：Claude Code / Codex / Gemini CLI 三应用一键切换） ----------
// 对齐 cc-switch：只改各 CLI 配置文件里的「关键字段」，其余字段（hooks / MCP / 权限 / 注释 / 自建表）原样保留；
// 首次写入前做字节级备份到 ~/.termux-file-bridge/backups/ai-first-write/；配置文件解析失败则不写入任何内容。
let aiPanel = null;
let aiCurrentApp = 'claude';
// 思考强度档位 → 真实生效 env：MAX_THINKING_TOKENS（0=关）+ CLAUDE_CODE_EFFORT_LEVEL
const AI_THINK = {
  off: { tokens: '0', effort: '' },
  low: { tokens: '4096', effort: 'low' },
  medium: { tokens: '10240', effort: 'medium' },
  high: { tokens: '31999', effort: 'high' }
};
// 思考档位 → Codex 的 model_reasoning_effort（none 是 Codex 认可的关闭档）
const CODEX_EFFORT = { off: 'none', low: 'low', medium: 'medium', high: 'high' };
// 常规预设（Claude Code，Anthropic Messages 兼容端点）；每模型带上下文档位(k)/思考强度/最大输出
const AI_PRESETS = [
  { id: 'anthropic', name: 'Anthropic 官方', category: '账号登录', base: 'https://api.anthropic.com', official: true, timeoutMs: 600000, fast: 'claude-sonnet-4-5', opus: 'claude-opus-4-5', models: [
    { name: 'claude-sonnet-4-5', contextK: 200, thinking: 'medium', maxOutput: 32000 },
    { name: 'claude-opus-4-5', contextK: 200, thinking: 'high', maxOutput: 32000 } ] },
  { id: 'deepseek', name: 'DeepSeek', category: '模型厂商', base: 'https://api.deepseek.com/anthropic', timeoutMs: 600000, fast: 'deepseek-flash', opus: 'deepseek-v4-pro', models: [
    { name: 'deepseek-v4-pro', contextK: 256, thinking: 'high', maxOutput: 64000 },
    { name: 'deepseek-flash', contextK: 128, thinking: 'off', maxOutput: 32000 } ] },
  { id: 'kimi', name: 'Kimi (Moonshot)', category: '模型厂商', base: 'https://api.moonshot.cn/anthropic', timeoutMs: 600000, fast: 'kimi-for-coding', opus: 'kimi-k3[1m]', models: [
    { name: 'kimi-k3[1m]', contextK: 1000, thinking: 'high', maxOutput: 64000 },
    { name: 'kimi-for-coding', contextK: 256, thinking: 'high', maxOutput: 32000 } ] },
  { id: 'glm', name: '智谱 GLM', category: '模型厂商', base: 'https://open.bigmodel.cn/api/anthropic', timeoutMs: 600000, fast: 'glm-4.5-air', opus: 'glm-4.6', models: [
    { name: 'glm-4.6', contextK: 200, thinking: 'medium', maxOutput: 32000 },
    { name: 'glm-4.5-air', contextK: 128, thinking: 'off', maxOutput: 16000 } ] },
  { id: 'qwen', name: '通义千问 (阿里云)', category: '模型厂商', base: 'https://dashscope.aliyuncs.com/api/v2/apps/claude-code-proxy', timeoutMs: 600000, fast: 'qwen3-coder-plus', opus: 'qwen3-max', models: [
    { name: 'qwen3-coder-plus', contextK: 1000, thinking: 'medium', maxOutput: 64000 },
    { name: 'qwen3-max', contextK: 256, thinking: 'high', maxOutput: 32000 } ] },
  { id: 'minimax', name: 'MiniMax', category: '模型厂商', base: 'https://api.minimaxi.com/anthropic', timeoutMs: 600000, fast: 'MiniMax-M2', opus: 'MiniMax-M2', models: [
    { name: 'MiniMax-M2', contextK: 200, thinking: 'high', maxOutput: 32000 } ] },
  { id: 'seed', name: '豆包 (火山方舟)', category: '模型厂商', base: 'https://ark.cn-beijing.volces.com/api/coding', timeoutMs: 600000, fast: 'ark-code-latest', opus: 'ark-code-latest', models: [
    { name: 'ark-code-latest', contextK: 256, thinking: 'high', maxOutput: 64000 } ] },
  { id: 'openrouter', name: 'OpenRouter', category: '第三方平台', base: 'https://openrouter.ai/api/v1', timeoutMs: 600000, fast: 'deepseek/deepseek-chat', opus: 'anthropic/claude-sonnet-4.5', models: [
    { name: 'anthropic/claude-sonnet-4.5', contextK: 200, thinking: 'medium', maxOutput: 32000 },
    { name: 'deepseek/deepseek-chat', contextK: 128, thinking: 'off', maxOutput: 8000 } ] }
];
// Codex（OpenAI Responses/Chat 兼容端点；官方走 ChatGPT 登录态 ~/.codex/auth.json，本扩展不碰它）
const CODEX_PRESETS = [
  { id: 'openai', name: 'OpenAI 官方', category: '账号登录', base: '', official: true, wireApi: 'responses', timeoutMs: 600000, models: [
    { name: 'gpt-5.6-sol', contextK: 272, thinking: 'high', maxOutput: 0 },
    { name: 'gpt-5.6-terra', contextK: 272, thinking: 'medium', maxOutput: 0 } ] },
  { id: 'deepseek', name: 'DeepSeek', category: '模型厂商', base: 'https://api.deepseek.com', wireApi: 'responses', timeoutMs: 600000, models: [
    { name: 'deepseek-flash', contextK: 1024, thinking: 'high', maxOutput: 0 } ] },
  { id: 'kimi', name: 'Kimi (Moonshot)', category: '模型厂商', base: 'https://api.moonshot.cn/v1', wireApi: 'responses', timeoutMs: 600000, models: [
    { name: 'kimi-k3.1-pro', contextK: 256, thinking: 'high', maxOutput: 0 },
    { name: 'kimi-for-coding', contextK: 256, thinking: 'high', maxOutput: 0 } ] },
  { id: 'glm', name: '智谱 GLM', category: '模型厂商', base: 'https://open.bigmodel.cn/api/v1', wireApi: 'responses', timeoutMs: 600000, models: [
    { name: 'glm-5.3', contextK: 1024, thinking: 'high', maxOutput: 0 },
    { name: 'glm-5.3-flash', contextK: 1024, thinking: 'high', maxOutput: 0 } ] },
  { id: 'seed', name: '豆包 (火山 Coding Plan)', category: '模型厂商', base: 'https://ark.cn-beijing.volces.com/api/coding/v3', wireApi: 'responses', timeoutMs: 600000, models: [
    { name: 'ark-code-latest', contextK: 256, thinking: 'high', maxOutput: 0 } ] },
  { id: 'qwen', name: '通义千问 Coding', category: '模型厂商', base: 'https://coding-intl.dashscope.aliyuncs.com/v1', wireApi: 'chat', timeoutMs: 600000, models: [
    { name: 'qwen3-coder-plus', contextK: 128, thinking: 'medium', maxOutput: 0 } ] },
  { id: 'openrouter', name: 'OpenRouter', category: '第三方平台', base: 'https://openrouter.ai/api/v1', wireApi: 'responses', timeoutMs: 600000, models: [
    { name: 'openai/gpt-6.2-sol', contextK: 272, thinking: 'high', maxOutput: 0 } ] }
];
// Gemini CLI（原生 Gemini 协议端点；官方走 OAuth 登录态，本扩展不碰 oauth_creds.json）
const GEMINI_PRESETS = [
  { id: 'google', name: 'Google 官方', category: '账号登录', base: '', official: true, models: [
    { name: 'gemini-3.8-flash', contextK: 1000, thinking: 'medium', maxOutput: 0 },
    { name: 'gemini-4-carbon', contextK: 1000, thinking: 'high', maxOutput: 0 } ] },
  { id: 'aistudio', name: 'Google AI Studio', category: '模型厂商', base: '', models: [
    { name: 'gemini-3.8-flash', contextK: 1000, thinking: 'medium', maxOutput: 0 },
    { name: 'gemini-4-carbon', contextK: 1000, thinking: 'high', maxOutput: 0 } ] },
  { id: 'openrouter', name: 'OpenRouter', category: '第三方平台', base: 'https://openrouter.ai/api', models: [
    { name: 'gemini-3.8-flash', contextK: 1000, thinking: 'medium', maxOutput: 0 },
    { name: 'gemini-4-carbon', contextK: 1000, thinking: 'high', maxOutput: 0 } ] }
];
const AI_APP_IDS = ['claude', 'codex', 'gemini'];
const AI_APPS = {
  claude: { label: 'Claude Code', presets: AI_PRESETS, activation: 'claude 新会话生效（热重载）' },
  codex: { label: 'Codex', presets: CODEX_PRESETS, activation: '需重启 codex 后生效' },
  gemini: { label: 'Gemini CLI', presets: GEMINI_PRESETS, activation: '需重启 gemini 后生效' }
};
function aiApp(app) { return AI_APPS[app] ? app : 'claude'; }
// 每应用独立的 overrides/removed/custom 存储键；Claude 沿用 v0.7.0 的旧键 → 老数据零迁移直接生效
function aiStoreKeys(app) {
  if (app === 'claude') return { ov: 'aiOverrides', rm: 'aiRemoved', cu: 'aiCustom' };
  return { ov: 'ai_' + app + '_overrides', rm: 'ai_' + app + '_removed', cu: 'ai_' + app + '_custom' };
}
function aiProviders(app) {
  app = aiApp(app);
  const ks = aiStoreKeys(app);
  const ov = context.globalState.get(ks.ov, {});
  const removed = context.globalState.get(ks.rm, []);
  const custom = context.globalState.get(ks.cu, []);
  return AI_APPS[app].presets.filter(p => !removed.includes(p.id)).map(p => ov[p.id] || p).concat(custom);
}
function parseModelsSpec(s) {
  return String(s).split(',').map(x => x.trim()).filter(Boolean).map(x => {
    const p = x.split(':');
    return { name: p[0], contextK: +p[1] || 128, thinking: AI_THINK[p[2]] ? p[2] : 'medium', maxOutput: Math.min(+p[3] || 32000, 64000) };
  });
}
function modelsSpec(list) { return (list || []).map(m => m.name + ':' + m.contextK + ':' + m.thinking + ':' + (m.maxOutput || 0)).join(', '); }
function aiSettingsFile() { return path.join(os.homedir(), '.claude', 'settings.json'); }
function codexConfigFile() { return path.join(os.homedir(), '.codex', 'config.toml'); }
function geminiEnvFile() { return path.join(os.homedir(), '.gemini', '.env'); }
function geminiSettingsFile() { return path.join(os.homedir(), '.gemini', 'settings.json'); }
function aiConfigFile(app) { return app === 'claude' ? aiSettingsFile() : app === 'codex' ? codexConfigFile() : geminiEnvFile(); }
// 严格读 JSON：文件不存在 → obj=null；空文件 → {}；解析失败抛错（调用方据此「不写入」）
async function readJsonFile(file) {
  let raw;
  try { raw = await fsp.readFile(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { obj: null, raw: null }; throw e; }
  if (!raw.trim()) return { obj: {}, raw };
  try { const obj = JSON.parse(raw); return { obj: (obj && typeof obj === 'object') ? obj : {}, raw }; }
  catch (e) { throw new Error('配置文件 JSON 解析失败（' + path.basename(file) + '）：' + e.message + '。未写入任何内容'); }
}
async function aiReadSettings() { try { const r = await readJsonFile(aiSettingsFile()); return r.obj || {}; } catch (e) { return {}; } }
function aiBackupDir() { return path.join(os.homedir(), '.termux-file-bridge', 'backups', 'ai-first-write'); }
// 首次写某个配置文件前，先字节级备份一份（只备份一次，不覆盖最早的原件）
async function aiBackupOnce(file) {
  try {
    await fsp.access(file);
    const dir = aiBackupDir();
    const tag = crypto.createHash('sha1').update(path.resolve(file)).digest('hex').slice(0, 8);
    const dest = path.join(dir, path.basename(file) + '.' + tag + '.bak');
    if (fs.existsSync(dest)) return;
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    await fsp.copyFile(file, dest);
    await fsp.writeFile(dest + '.source', path.resolve(file));
  } catch (e) { /* 原文件不存在/不可读：没有可备份内容 */ }
}
// 原子写：临时文件 + rename；含密钥文件 0600（对齐 cc-switch）
async function aiWriteFile(file, content, mode) {
  await aiBackupOnce(file);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  await fsp.writeFile(tmp, content, { mode: mode || 0o600 });
  await fsp.rename(tmp, file);
  try { await fsp.chmod(file, mode || 0o600); } catch (e) { /* 某些 FS 不支持 chmod，忽略 */ }
}
// ---- 文本级 TOML 改改写（无第三方依赖，保留注释/表序/其它表；对齐 cc-switch 的增量补丁思路） ----
function reEsc(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function tomlQuote(v) { return JSON.stringify(String(v)); }
function tomlHeaderName(line) {
  const t = String(line).trim();
  if (!t.startsWith('[')) return null;
  const arr = t.startsWith('[[');
  const m = t.match(/^\[\[?\s*(.*?)\s*\]\]?\s*(?:#.*)?$/);
  if (!m) return null;
  const name = m[1].split('.').map(s => s.trim().replace(/^["']|["']$/g, '')).join('.');
  return { name, array: arr };
}
function tomlFindSection(lines, target) {
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const h = tomlHeaderName(lines[i]);
    if (!h) continue;
    if (start >= 0) return [start, i];
    if (!h.array && h.name === target) start = i;
  }
  return start >= 0 ? [start, lines.length] : null;
}
function tomlTopEnd(lines) { for (let i = 0; i < lines.length; i++) if (tomlHeaderName(lines[i])) return i; return lines.length; }
function tomlSetTop(lines, key, raw) {
  const topEnd = tomlTopEnd(lines);
  const re = new RegExp('^\\s*' + reEsc(key) + '\\s*=');
  for (let i = 0; i < topEnd; i++) if (re.test(lines[i])) { lines[i] = key + ' = ' + raw; return; }
  let at = -1;
  for (let i = 0; i < topEnd; i++) if (/^\s*[A-Za-z0-9_-]+\s*=/.test(lines[i])) at = i;
  if (at >= 0) { lines.splice(at + 1, 0, key + ' = ' + raw); return; }
  let ins = topEnd;
  while (ins > 0 && (/^\s*#/.test(lines[ins - 1]) || !lines[ins - 1].trim())) ins--;
  lines.splice(ins, 0, key + ' = ' + raw);
}
function tomlRemoveTop(lines, key) {
  const topEnd = tomlTopEnd(lines);
  const re = new RegExp('^\\s*' + reEsc(key) + '\\s*=');
  for (let i = topEnd - 1; i >= 0; i--) if (re.test(lines[i])) { lines.splice(i, 1); return true; }
  return false;
}
function tomlScalar(raw) {
  const s = String(raw).trim();
  if (s.startsWith('"')) {
    const m = s.match(/^"((?:\\.|[^"\\])*)"/);
    if (m) { try { return JSON.parse('"' + m[1] + '"'); } catch (e) { return m[1]; } }
  }
  if (s.startsWith("'")) { const m = s.match(/^'([^']*)'/); if (m) return m[1]; }
  const t = s.replace(/\s+#.*$/, '').trim();
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (/^-?\d+$/.test(t)) return parseInt(t, 10);
  return t;
}
function parseCodexConfig(text) {
  const res = { top: {}, table: {}, hasTable: false };
  let cur = null;
  for (const line of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const h = tomlHeaderName(t);
    if (h) { cur = h.name; if (cur === 'model_providers.custom') res.hasTable = true; continue; }
    const kv = t.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const val = tomlScalar(kv[2]);
    if (cur === null) res.top[kv[1]] = val;
    else if (cur === 'model_providers.custom') res.table[kv[1]] = val;
  }
  return res;
}
// TOML 粗校验：表头闭合、键值行合法、引号成对（支持三引号多行串与多行数组），防止把坏文件改得更坏
function codexTomlLooksSane(text) {
  const lines = String(text || '').split(/\r?\n/);
  let multi = '', depth = 0;
  const KEYLINE = /^(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)(?:\s*\.\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+))*\s*=\s*\S/;
  for (const line of lines) {
    if (multi) { if (line.includes(multi)) multi = ''; continue; }
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    if (depth === 0) {
      if (t.startsWith('[')) {
        if (!/^\[\[?\s*[^\[\]]+\s*\]\]?\s*(?:#.*)?$/.test(t)) return false;
        continue;
      }
      if (!KEYLINE.test(t)) return false;
    }
    if ((t.split('"""').length - 1) % 2 === 1) { multi = '"""'; continue; }
    if ((t.split("'''").length - 1) % 2 === 1) { multi = "\x27\x27\x27"; continue; }
    let inD = false, inS = false;
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      if (ch === '\\' && inD) { i++; continue; }
      if (ch === '"' && !inS) inD = !inD;
      else if (ch === "'" && !inD) inS = !inS;
      else if (ch === '#' && !inD && !inS) break;
      else if (!inD && !inS) { if (ch === '[' || ch === '{') depth++; else if (ch === ']' || ch === '}') { depth--; if (depth < 0) return false; } }
    }
    if (inD || inS) return false;
  }
  return !multi && depth === 0;
}
// ---- 三应用各自的「当前激活状态」读取（从真实配置文件反推） ----
async function aiClaudeActive() {
  const obj = await aiReadSettings(); const env = obj.env || {};
  if (!env.ANTHROPIC_BASE_URL) return null;
  const ctxK = env.CLAUDE_CODE_MAX_CONTEXT_TOKENS ? Math.round(+env.CLAUDE_CODE_MAX_CONTEXT_TOKENS / 1024) : null;
  const thinkLabel = Object.keys(AI_THINK).find(k => AI_THINK[k].tokens === String(env.MAX_THINKING_TOKENS)) || '';
  return { base: env.ANTHROPIC_BASE_URL, model: env.ANTHROPIC_MODEL || '', contextK: ctxK, thinking: thinkLabel, effort: env.CLAUDE_CODE_EFFORT_LEVEL || '' };
}
async function aiCodexActive() {
  let text;
  try { text = await fsp.readFile(codexConfigFile(), 'utf8'); } catch (e) { return null; }
  const c = parseCodexConfig(text);
  const prov = String(c.top.model_provider || '');
  const model = String(c.top.model || '');
  const ctxK = c.top.model_context_window ? Math.round(+c.top.model_context_window / 1024) : null;
  const thinking = String(c.top.model_reasoning_effort || '');
  if (!prov || prov === 'openai') return { base: '', model, official: true, wireApi: '', contextK: ctxK, thinking };
  if (prov === 'custom') return { base: String(c.table.base_url || ''), model, official: false, contextK: ctxK, thinking, wireApi: String(c.table.wire_api || '') };
  return { base: '', model, provider: prov, official: false, contextK: ctxK, thinking };
}
function parseEnvLoose(text) {
  const map = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const t = line.trim(); if (!t || t.startsWith('#')) continue;
    const m = t.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '').trim();
    map[m[1]] = v;
  }
  return map;
}
async function aiGeminiActive() {
  let envText = ''; try { envText = await fsp.readFile(geminiEnvFile(), 'utf8'); } catch (e) { /* 无 .env */ }
  let st = {};
  try { const r = await readJsonFile(geminiSettingsFile()); st = r.obj || {}; } catch (e) { return null; }
  const env = parseEnvLoose(envText);
  const sel = (st.security && st.security.auth && st.security.auth.selectedType) || '';
  const model = (st.model && st.model.name) || env.GEMINI_MODEL || '';
  if (!sel && !String(envText).trim() && !Object.keys(st).length) return null;
  return { base: env.GOOGLE_GEMINI_BASE_URL || '', model, auth: sel, keyed: !!(env.GEMINI_API_KEY || env.GOOGLE_API_KEY) };
}
async function aiActiveOf(app) {
  try { return app === 'claude' ? await aiClaudeActive() : app === 'codex' ? await aiCodexActive() : await aiGeminiActive(); } catch (e) { return null; }
}
async function aiSettingsSummaries() {
  const out = {};
  for (const app of AI_APP_IDS) {
    let active = null;
    try { active = await aiActiveOf(app); } catch (e) { active = null; }
    let configured = false, provider = '未配置', model = '';
    if (active) {
      const modelStr = String(active.model || '').trim();
      const base = String(active.base || '').trim();
      const useful = !!(modelStr || base || active.provider || active.official || active.auth || active.keyed);
      const emptyCodex = app === 'codex' && !modelStr && !base && !active.provider;
      const emptyGemini = app === 'gemini' && !modelStr && !base && !active.auth && !active.keyed;
      if (useful && !emptyCodex && !emptyGemini) {
        configured = true;
        let prov = '';
        try {
          const id = aiActiveId(app, active, aiProviders(app));
          if (id) { const p = aiProviders(app).find(x => x.id === id); if (p) prov = p.name; }
        } catch (e) {}
        if (!prov) {
          if (active.provider) prov = String(active.provider);
          else if (active.official) prov = app === 'codex' ? 'OpenAI 官方' : (app === 'gemini' ? 'Google 官方' : '官方登录态');
          else if (active.keyed) prov = 'Google AI Studio';
          else if (base) { try { prov = new URL(base).host || base; } catch (e) { prov = base; } }
          else if (active.auth) prov = 'Google 官方';
        }
        if (!prov) prov = '未配置';
        model = modelStr || '未指定模型';
        out[app] = { app, label: AI_APPS[app].label, configured: true, provider: prov, model, summary: prov + ' / ' + model };
      }
    }
    if (!configured) out[app] = { app, label: AI_APPS[app].label, configured: false, provider: '未配置', model: '', summary: '未配置' };
  }
  const cur = out[aiCurrentApp] || out.claude;
  out.currentApp = aiCurrentApp;
  out.currentLabel = AI_APPS[aiCurrentApp].label;
  out.quick = { app: aiCurrentApp, label: AI_APPS[aiCurrentApp].label, configured: cur.configured, provider: cur.provider, model: cur.model, summary: cur.summary };
  return out;
}
function aiActiveId(app, active, providers) {
  if (!active) return '';
  if (app === 'claude') { const p = providers.find(x => x.base === active.base); return p ? p.id : ''; }
  if (app === 'codex') {
    if (active.provider) return '';
    const off = !!active.official;
    const p = providers.find(x => (x.base || '') === (active.base || '') && !!x.official === off);
    return p ? p.id : '';
  }
  const wantOfficial = active.auth === 'oauth-personal';
  const p = providers.find(x => (x.base || '') === (active.base || '') && !!x.official === wantOfficial);
  return p ? p.id : '';
}
async function aiState(app) {
  app = aiApp(app || aiCurrentApp);
  const meta = AI_APPS[app];
  const keys = context.globalState.get('aiKeys', {});
  const providers = aiProviders(app);
  const active = await aiActiveOf(app);
  const activeId = aiActiveId(app, active, providers);
  const apps = [];
  for (const a of AI_APP_IDS) {
    const ac = a === app ? active : await aiActiveOf(a);
    apps.push({ id: a, label: AI_APPS[a].label, activeModel: ac ? String(ac.model || '') : '', activeId: a === app ? activeId : '' });
  }
  return {
    app, appLabel: meta.label, activation: meta.activation,
    file: aiConfigFile(app), file2: app === 'gemini' ? geminiSettingsFile() : '',
    active, activeId, apps,
    providers: providers.map(p => ({
      id: p.id, name: p.name, base: p.base || '', models: p.models, category: p.category || '自定义',
      timeoutMs: p.timeoutMs || 600000, thinkingOverride: p.thinkingOverride || '',
      wireApi: p.wireApi || '', official: !!p.official,
      custom: !meta.presets.some(x => x.id === p.id),
      hasKey: !!keys[p.id], keyMask: keys[p.id] ? String(keys[p.id]).slice(0, 4) + '…' + String(keys[p.id]).slice(-4) : ''
    }))
  };
}
function postAi(o) { if (aiPanel) aiPanel.webview.postMessage(o); }
async function refreshAi(app) { const st = await aiState(app || aiCurrentApp); postAi(Object.assign({ type: 'aiState' }, st)); return st; }
// ---- 三应用 writer：只动关键字段 ----
async function writeClaudeConfig(p, model, key) {
  const file = aiSettingsFile();
  const { obj } = await readJsonFile(file);
  const o = obj || {};
  const env = Object.assign({}, o.env || {});
  // 先清掉上一家写入的托管键（cc-switch 口径：ANTHROPIC_* 全清 + 本扩展写过的键），用户自己的键（如 OTHER）保留
  const managed = ['CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_MAX_CONTEXT_TOKENS', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'MAX_THINKING_TOKENS', 'CLAUDE_CODE_EFFORT_LEVEL', 'API_TIMEOUT_MS'];
  for (const k of Object.keys(env)) {
    if (k.startsWith('ANTHROPIC_') || managed.includes(k)) delete env[k];
  }
  const think = AI_THINK[p.thinkingOverride || model.thinking] || AI_THINK.medium;
  Object.assign(env, {
    ANTHROPIC_BASE_URL: p.base,
    ANTHROPIC_MODEL: model.name,
    ANTHROPIC_SMALL_FAST_MODEL: p.fast || model.name,
    ANTHROPIC_DEFAULT_OPUS_MODEL: p.opus || model.name,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model.name,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: p.fast || model.name,
    CLAUDE_CODE_SUBAGENT_MODEL: model.name,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: String((model.contextK || 128) * 1024),
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(model.maxOutput || 32000),
    MAX_THINKING_TOKENS: think.tokens,
    API_TIMEOUT_MS: String(p.timeoutMs || 600000)
  });
  if (think.effort) env.CLAUDE_CODE_EFFORT_LEVEL = think.effort;
  if (key) env.ANTHROPIC_AUTH_TOKEN = key; // 官方可留空走登录态
  o.env = env;
  await aiWriteFile(file, JSON.stringify(o, null, 2));
}
async function writeCodexConfig(p, model, key) {
  const file = codexConfigFile();
  let text = '';
  try { text = await fsp.readFile(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (!codexTomlLooksSane(text)) throw new Error('配置文件 TOML 结构校验失败（~/.codex/config.toml），未写入任何内容');
  let lines = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const eff = CODEX_EFFORT[p.thinkingOverride || model.thinking] || 'medium';
  tomlSetTop(lines, 'model_reasoning_effort', tomlQuote(eff));
  if (model.contextK) tomlSetTop(lines, 'model_context_window', String(Math.round(model.contextK * 1024)));
  else tomlRemoveTop(lines, 'model_context_window');
  if (p.official) {
    // 官方走 auth.json 的 ChatGPT 登录态：移除 custom 路由并抹掉密钥行，表结构留着给下次切换覆盖
    tomlRemoveTop(lines, 'model_provider');
    const sec = tomlFindSection(lines, 'model_providers.custom');
    if (sec) {
      const keep = lines.slice(sec[0] + 1, sec[1]).filter(l => !/^\s*(experimental_bearer_token|requires_openai_auth)\s*=/.test(l));
      lines = lines.slice(0, sec[0] + 1).concat(keep, lines.slice(sec[1]));
    }
  } else {
    tomlSetTop(lines, 'model_provider', '"custom"');
    const block = ['[model_providers.custom]', 'name = ' + tomlQuote(p.name), 'base_url = ' + tomlQuote(p.base), 'wire_api = ' + tomlQuote(p.wireApi || 'responses')];
    if (key) block.push('experimental_bearer_token = ' + tomlQuote(key));
    const sec = tomlFindSection(lines, 'model_providers.custom');
    if (sec) lines = lines.slice(0, sec[0]).concat(block, lines.slice(sec[1]));
    else {
      if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('');
      lines = lines.concat(block);
    }
  }
  tomlSetTop(lines, 'model', tomlQuote(model.name));
  const outText = lines.join('\n').replace(/\n+$/, '') + '\n';
  if (!codexTomlLooksSane(outText)) throw new Error('生成的 TOML 校验失败，未写入任何内容');
  await aiWriteFile(file, outText, 0o600);
}
function geminiFloorEnvKey(k) {
  return k.startsWith('GOOGLE_') || ['GEMINI_API_KEY', 'GEMINI_MODEL', 'GEMINI_API_KEY_AUTH_MECHANISM', 'GEMINI_CLI_CUSTOM_HEADERS', 'GEMINI_DEFAULT_AUTH_TYPE', 'GEMINI_CLI_USE_COMPUTE_ADC', 'CODE_ASSIST_ENDPOINT', 'CODE_ASSIST_API_VERSION'].includes(k);
}
function dotenvKeyOf(line) { const m = String(line).match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/); return m ? m[1] : null; }
function dotenvFormatVal(v) { v = String(v); return /^[A-Za-z0-9_\-.:\/@\[\]+,=]+$/.test(v) ? v : JSON.stringify(v); }
async function writeGeminiConfig(p, model, key) {
  const envFile = geminiEnvFile(), stFile = geminiSettingsFile();
  let envText = '';
  try { envText = await fsp.readFile(envFile, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  // 先严格读 settings.json：坏了就直接抛错，两个文件都不写
  const { obj } = await readJsonFile(stFile);
  const o = obj || {};
  // .env：删掉托管行（保留注释、空行、其他用户变量与顺序），再追加目标变量（cc-switch 同口径）
  let lines = envText.replace(/\r\n/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  lines = lines.filter(l => { const k = dotenvKeyOf(l); return !(k && geminiFloorEnvKey(k)); });
  if (!p.official) {
    lines.push('GEMINI_API_KEY=' + dotenvFormatVal(key || ''));
    if (p.base) lines.push('GOOGLE_GEMINI_BASE_URL=' + dotenvFormatVal(p.base));
    lines.push('GEMINI_MODEL=' + dotenvFormatVal(model.name));
  }
  // settings.json：只改 security.auth.selectedType 与 model.name，其它字段原样保留
  o.security = Object.assign({}, o.security);
  o.security.auth = Object.assign({}, o.security.auth, { selectedType: p.official ? 'oauth-personal' : 'gemini-api-key' });
  o.model = Object.assign({}, o.model, { name: model.name });
  const envOut = lines.length ? lines.join('\n') + '\n' : '';
  await aiWriteFile(stFile, JSON.stringify(o, null, 2));
  await aiWriteFile(envFile, envOut, 0o600);
}
async function applyAi(id, modelName, app) {
  app = aiApp(app || aiCurrentApp);
  const p = aiProviders(app).find(x => x.id === id);
  if (!p) { const msg = '供应商不存在'; postAi({ type: 'error', msg }); return { ok: false, msg }; }
  const model = (p.models || []).find(x => x.name === modelName);
  if (!model) { const msg = '模型不在该供应商列表内'; postAi({ type: 'error', msg }); return { ok: false, msg }; }
  const keys = context.globalState.get('aiKeys', {});
  const key = keys[p.id];
  const needKey = !p.official && !key;
  if (needKey) { const msg = '请先为 ' + p.name + ' 设置 API 密钥'; postAi({ type: 'error', msg }); return { ok: false, msg }; }
  try {
    if (app === 'claude') await writeClaudeConfig(p, model, key);
    else if (app === 'codex') await writeCodexConfig(p, model, key);
    else await writeGeminiConfig(p, model, key);
  } catch (e) { const msg = e.message; postAi({ type: 'error', msg }); return { ok: false, msg }; }
  const msg = '已切换 ' + p.name + ' / ' + model.name + ' · ' + AI_APPS[app].label + '（' + AI_APPS[app].activation + '）';
  postAi({ type: 'toast', msg });
  await refreshAi(app);
  return { ok: true, msg };
}
function httpRequest(method, urlStr, headers, body, timeout) {
  return new Promise(res => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return res({ err: e, status: 0, text: '' }); }
    const mod = u.protocol === 'http:' ? require('http') : require('https');
    let done = false;
    const fin = o => { if (!done) { done = true; res(o); } };
    const secs = Math.round((timeout || 15000) / 1000);
    const req = mod.request(u, { method, timeout: timeout || 15000, headers: Object.assign({}, headers, body ? { 'content-length': Buffer.byteLength(body) } : {}) }, r => {
      let d = ''; r.on('data', c => { d += c; }); r.on('end', () => fin({ status: r.statusCode, text: d }));
    });
    req.on('timeout', () => { const e = new Error('请求超时（' + secs + ' 秒）'); e.code = 'ETIMEDOUT'; req.destroy(); fin({ err: e, status: 0, text: '' }); });
    req.on('error', e => fin({ err: e, status: 0, text: '' }));
    if (body) req.write(body);
    req.end();
  });
}
function aiHttpErrText(err) {
  const code = err && err.code ? String(err.code) : '';
  const m = String(err && err.message || err || '');
  if (code === 'ETIMEDOUT' || /timeout|ETIMEDOUT|超时/i.test(m)) return m && m.includes('超时') ? m : '请求超时（15 秒）';
  if (code === 'ECONNREFUSED' || /ECONNREFUSED/i.test(m)) return '连接被拒绝（服务未启动或端口未监听）';
  if (code === 'ENOTFOUND' || /ENOTFOUND/i.test(m)) return '域名解析失败（请检查 base URL 与网络）';
  if (code === 'ECONNRESET' || /socket hang up|ECONNRESET/i.test(m)) return '连接被重置（服务端提前断开）';
  if (/certificate|self signed|SSL|TLS/i.test(m)) return 'TLS/证书校验失败：' + m.slice(0, 80);
  return '网络错误：' + (m || '未知错误');
}
function aiHttpBodyMsg(text) {
  let raw = String(text || '').trim();
  if (!raw) return '';
  try {
    const j = JSON.parse(raw);
    const e = j && j.error;
    let msg = (e && (e.message || e.msg || e.detail)) || (j && (j.message || j.msg || j.detail)) || '';
    if (typeof msg !== 'string') msg = msg ? JSON.stringify(msg) : '';
    if (msg) raw = msg;
  } catch (e) { /* 非 JSON：按纯文本处理 */ }
  raw = raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  return raw.length > 160 ? raw.slice(0, 160) + '…' : raw;
}
function aiHttpResult(status, text, okMsg) {
  if (status === 200) return { ok: true, msg: okMsg || '端点可用' };
  const m = aiHttpBodyMsg(text);
  return { ok: false, msg: 'HTTP ' + status + (m ? '：' + m : '') };
}
// Anthropic 端点：base 已以 /v1 结尾时不再重复拼 /v1（修复 v0.7.0 OpenRouter 双 /v1 问题）
function anthropicMessagesUrl(base) { const b = String(base).replace(/\/+$/, ''); return /\/v1$/.test(b) ? b + '/messages' : b + '/v1/messages'; }
async function aiTest(app, p, key, model) {
  app = aiApp(app);
  if (app === 'claude') {
    if (p.official) return { ok: false, msg: '官方登录态无需 API 端点，请直接运行 claude' };
    if (!model) return { ok: false, msg: '未找到可测试的模型' };
    const body = JSON.stringify({ model, max_tokens: 16, messages: [{ role: 'user', content: 'ping' }] });
    const r = await httpRequest('POST', anthropicMessagesUrl(p.base), { 'content-type': 'application/json', 'x-api-key': key, authorization: 'Bearer ' + key, 'anthropic-version': '2023-06-01', accept: 'application/json' }, body, 15000);
    if (r.err) return { ok: false, msg: aiHttpErrText(r.err) };
    return aiHttpResult(r.status, r.text);
  }
  if (app === 'codex') {
    if (p.official) return { ok: false, msg: '官方登录态无需 API 端点，请直接运行 codex' };
    if (!p.base) return { ok: false, msg: 'base URL 为空，请先编辑供应商填写端点' };
    const r = await httpRequest('GET', String(p.base).replace(/\/+$/, '') + '/models', { authorization: 'Bearer ' + key, accept: 'application/json' }, null, 15000);
    if (r.err) return { ok: false, msg: aiHttpErrText(r.err) };
    return aiHttpResult(r.status, r.text);
  }
  if (p.official) return { ok: false, msg: '官方 OAuth 登录态无需 API 端点，请直接运行 gemini' };
  const base = (p.base || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
  const r = await httpRequest('GET', base + '/v1beta/models', { 'x-goog-api-key': key, accept: 'application/json' }, null, 15000);
  if (r.err) return { ok: false, msg: aiHttpErrText(r.err) };
  return aiHttpResult(r.status, r.text);
}
// v0.9.1：AI 面板的「设密钥 / 添加自定义供应商 / 编辑」改为面板内自绘表单（多字段），提交时字段一并带上来；
// 这里只做校验与组装（Claude 4 字段；Codex 多一个 wire_api）。不再调用 QuickInput 原生输入框。
function aiFieldsToProvider(app, f) {
  f = f || {};
  const isCodex = app === 'codex';
  const name = String(f.name === undefined || f.name === null ? '' : f.name).trim();
  if (!name) return { err: '供应商名称不能为空' };
  const base = String(f.base === undefined || f.base === null ? '' : f.base).trim().replace(/\/+$/, '');
  if (app === 'claude' && !base) return { err: 'Anthropic 兼容端点 base URL 不能为空' };
  if (base && !/^https?:\/\/\S+$/i.test(base)) return { err: 'base URL 需以 http:// 或 https:// 开头' };
  const wireRaw = String(f.wireApi === undefined || f.wireApi === null ? 'responses' : f.wireApi).trim().toLowerCase();
  if (isCodex && wireRaw !== 'chat' && wireRaw !== 'responses') return { err: 'wire_api 只能是 responses 或 chat' };
  const wireApi = isCodex ? wireRaw : 'responses';
  // v0.10.2：结构化模型数组（webview 点选）优先；旧 spec 字符串（a:128:high:32000, b:64:off:8000）仍兼容
  let list = [];
  if (Array.isArray(f.models)) {
    if (!f.models.length) return { err: '模型列表不能为空：至少保留 1 个模型' };
    const seen = {};
    for (let i = 0; i < f.models.length; i++) {
      const m = f.models[i] && typeof f.models[i] === 'object' ? f.models[i] : {};
      const pre = '第 ' + (i + 1) + ' 个模型：';
      const mn = String(m.name === undefined || m.name === null ? '' : m.name).trim();
      if (!mn) return { err: pre + '模型名称不能为空' };
      if (/[\s\u0000-\u001f\u007f]/.test(mn)) return { err: pre + '模型名称不能包含空白字符（空格/换行/制表符）' };
      if (seen[mn]) return { err: pre + '模型名称重复（' + mn + '）' };
      seen[mn] = true;
      const cRaw = m.contextK; const ck = Number(cRaw);
      if (cRaw === '' || cRaw === null || cRaw === undefined || !Number.isFinite(ck) || ck <= 0) return { err: pre + '上下文长度需为大于 0 的数字（单位 k）' };
      const thRaw = m.thinking === undefined || m.thinking === null || m.thinking === '' ? 'medium' : String(m.thinking).trim().toLowerCase();
      if (!AI_THINK[thRaw]) return { err: pre + '思考强度只能是 off / low / medium / high' };
      const mRaw = m.maxOutput; const mo = Number(mRaw);
      if (mRaw === '' || mRaw === null || mRaw === undefined || !Number.isFinite(mo) || mo <= 0) return { err: pre + '最大输出需为大于 0 的数字' };
      list.push({ name: mn, contextK: ck, thinking: thRaw, maxOutput: mo });
    }
  } else {
    const specStr = String(f.models === undefined || f.models === null ? '' : f.models);
    const specItems = specStr.split(',').map(x => x.trim()).filter(Boolean);
    const badSpec = !specItems.length || specItems.some(x => {
      const p = x.split(':');
      return p.length > 4 || !p[0] || /\s/.test(p[0])
        || (p.length > 1 && !/^\d+$/.test(p[1]))
        || (p.length > 2 && !/^(off|low|medium|high)$/i.test(p[2]))
        || (p.length > 3 && !/^\d+$/.test(p[3]));
    });
    if (badSpec) return { err: '模型列表为空或格式不对（示例：model-pro:200:high:32000, model-flash:128:off:16000）' };
    list = parseModelsSpec(specStr);
  }
  const toRaw = String(f.timeoutMs === undefined || f.timeoutMs === null ? '' : f.timeoutMs).trim();
  const to = toRaw === '' ? 600000 : Number(toRaw);
  if (!Number.isFinite(to) || to < 1000) return { err: '请求超时需为不小于 1000 的数字（可选 1 / 5 / 10 / 20 分钟）' };
  return { ok: true, value: { name, base, wireApi, models: list, timeoutMs: to } };
}
async function aiOp(m) {
  const app = aiApp(m.app || aiCurrentApp);
  const ks = aiStoreKeys(app);
  const presets = AI_APPS[app].presets;
  if (m.op === 'setKey') {
    const p = aiProviders(app).find(x => x.id === m.id); if (!p) return;
    const key = String(m.key === undefined || m.key === null ? '' : m.key).trim();
    if (!key) return postAi({ type: 'error', msg: 'API 密钥不能为空（输入后点确定或按回车）' });
    const keys = context.globalState.get('aiKeys', {});
    keys[m.id] = key;
    await context.globalState.update('aiKeys', keys);
    postAi({ type: 'ovClose' });
    postAi({ type: 'toast', msg: p.name + ' 密钥已保存（仅存本机）' });
    return refreshAi(app);
  }
  if (m.op === 'apply') { await applyAi(m.id, m.model, app); return; }
  if (m.op === 'test') {
    const p = aiProviders(app).find(x => x.id === m.id); if (!p) return;
    const keys = context.globalState.get('aiKeys', {});
    const models = p.models || [];
    let model = String(m.model === undefined || m.model === null ? '' : m.model).trim();
    if (!model) {
      const active = await aiActiveOf(app);
      if (active && active.model && models.some(x => x.name === active.model)) model = active.model;
      else model = models[0] ? models[0].name : '';
    }
    if (p.official) {
      const offMsg = app === 'claude' ? '官方登录态无需 API 端点，请直接运行 claude' : app === 'codex' ? '官方登录态无需 API 端点，请直接运行 codex' : '官方 OAuth 登录态无需 API 端点，请直接运行 gemini';
      return postAi({ type: 'conn', app, id: m.id, ok: false, msg: offMsg, model });
    }
    if (!keys[m.id]) return postAi({ type: 'conn', app, id: m.id, ok: false, msg: '未设置密钥', model });
    const t0 = Date.now();
    const r = await aiTest(app, p, keys[m.id] || '', model);
    return postAi({ type: 'conn', app, id: m.id, ok: r.ok, ms: Date.now() - t0, msg: r.msg, model });
  }
  if (m.op === 'addCustom') {
    const r = aiFieldsToProvider(app, m.fields);
    if (r.err) return postAi({ type: 'error', msg: r.err });
    const f = r.value;
    const custom = context.globalState.get(ks.cu, []);
    custom.push(Object.assign({ id: 'custom-' + app + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6), category: '自定义', fast: f.models[f.models.length - 1].name, opus: f.models[0].name }, f));
    await context.globalState.update(ks.cu, custom);
    postAi({ type: 'ovClose' });
    postAi({ type: 'toast', msg: '已添加自定义供应商 ' + f.name });
    return refreshAi(app);
  }
  if (m.op === 'edit') {
    const p = aiProviders(app).find(x => x.id === m.id); if (!p) return;
    const r = aiFieldsToProvider(app, m.fields);
    if (r.err) return postAi({ type: 'error', msg: r.err });
    const f = r.value;
    const ov = context.globalState.get(ks.ov, {});
    const val = Object.assign({}, p, f, { fast: f.models[f.models.length - 1].name, opus: f.models[0].name });
    if (p.custom || p.category === '自定义' || /^custom-/.test(String(p.id))) {
      // 自定义供应商的编辑直接落到 aiCustom 列表（aiProviders 只对预设套用 ov 覆盖）
      const custom = context.globalState.get(ks.cu, []);
      const idx = custom.findIndex(x => x.id === m.id);
      if (idx >= 0) custom[idx] = val;
      await context.globalState.update(ks.cu, custom);
      delete ov[m.id];
    } else {
      ov[m.id] = val;
    }
    await context.globalState.update(ks.ov, ov);
    postAi({ type: 'ovClose' });
    postAi({ type: 'toast', msg: '已更新供应商 ' + f.name });
    return refreshAi(app);
  }
  if (m.op === 'remove') {
    if (presets.some(x => x.id === m.id)) {
      const removed = context.globalState.get(ks.rm, []);
      if (!removed.includes(m.id)) removed.push(m.id);
      await context.globalState.update(ks.rm, removed);
    } else {
      await context.globalState.update(ks.cu, context.globalState.get(ks.cu, []).filter(x => x.id !== m.id));
    }
    const ov = context.globalState.get(ks.ov, {});
    delete ov[m.id];
    await context.globalState.update(ks.ov, ov);
    postAi({ type: 'toast', msg: '已删除供应商（可点恢复默认预设找回预设）' });
    return refreshAi(app);
  }
  if (m.op === 'restore') {
    await context.globalState.update(ks.ov, {});
    await context.globalState.update(ks.rm, []);
    postAi({ type: 'toast', msg: '已恢复默认预设（自定义供应商保留）' });
    return refreshAi(app);
  }
  if (m.op === 'think') {
    const p = aiProviders(app).find(x => x.id === m.id); if (!p) return;
    const rawVal = m.value === undefined || m.value === null ? '' : String(m.value).trim();
    const val = (rawVal === 'follow' || rawVal === '__follow__') ? '' : rawVal;
    if (['', 'off', 'low', 'medium', 'high'].indexOf(val) < 0) return postAi({ type: 'error', msg: '思考强度取值无效（可选：跟随模型预设 / off / low / medium / high）' });
    if (presets.some(x => x.id === m.id)) {
      const ov = context.globalState.get(ks.ov, {});
      ov[m.id] = Object.assign({}, p, { thinkingOverride: val });
      await context.globalState.update(ks.ov, ov);
    } else {
      const custom = context.globalState.get(ks.cu, []);
      const idx = custom.findIndex(x => x.id === m.id);
      if (idx >= 0) { custom[idx] = Object.assign({}, custom[idx], { thinkingOverride: val }); await context.globalState.update(ks.cu, custom); }
      const ov = context.globalState.get(ks.ov, {});
      if (ov[m.id]) { delete ov[m.id]; await context.globalState.update(ks.ov, ov); }
    }
    const label = val ? ({ off: '关', low: '低', medium: '中', high: '高' }[val] || val) : '跟随模型预设';
    postAi({ type: 'ovClose' });
    postAi({ type: 'toast', msg: p.name + ' 思考强度：' + label });
    return refreshAi(app);
  }
}
function aiHtml(cspSource) {
  const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src ${cspSource} 'nonce-${nonce}';">
<style>
 body{font-family:var(--vscode-font-family);color:var(--vscode-editor-foreground);background:var(--vscode-editor-background);margin:0;padding:12px;font-size:13px}
 #top{display:flex;align-items:center;gap:8px;flex-wrap:wrap;position:sticky;top:0;background:var(--vscode-editor-background);padding:6px 0;z-index:2}
 .title{font-size:15px;font-weight:600;margin-right:auto}
 button{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:none;border-radius:4px;padding:5px 10px;cursor:pointer;font-size:12px}
 button:hover{background:var(--vscode-button-hoverBackground)}
 button.link{background:none;color:var(--vscode-textLink-foreground);padding:2px 6px}
 #tabs{display:flex;gap:6px;flex-wrap:wrap;margin:2px 0 10px}
 .tab{background:transparent;color:var(--vscode-foreground);border:1px solid var(--vscode-panel-border);border-radius:14px;padding:4px 12px}
 .tab.cur{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border-color:transparent}
 #note{opacity:.75;font-size:12px;margin-bottom:10px;line-height:1.6}
 .card{border:1px solid var(--vscode-panel-border);border-radius:8px;padding:10px;margin-bottom:10px}
 .card.active{border-color:var(--vscode-testing-iconPassed,#3fb950)}
 .cname{font-weight:600;font-size:14px}
 .badge{font-size:11px;border:1px solid var(--vscode-panel-border);border-radius:10px;padding:1px 8px;margin-left:6px;opacity:.9}
 .badge.on{color:var(--vscode-testing-iconPassed,#3fb950);border-color:currentColor}
 .cbase{opacity:.7;font-size:12px;word-break:break-all;margin:4px 0}
 .models{display:flex;gap:6px;flex-wrap:wrap;margin:6px 0}
 .mchip{border:1px solid var(--vscode-panel-border);background:none;color:var(--vscode-foreground);border-radius:12px;padding:3px 12px;cursor:pointer;font-size:12px}
 .mchip.cur{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border-color:transparent}
 .conn{font-size:12px;margin-left:8px;word-break:break-word;overflow-wrap:anywhere}
 .conn.ok{color:var(--vscode-testing-iconPassed,#3fb950)}
 .conn.bad{color:var(--vscode-testing-iconFailed,#f85149)}
 #toast{position:fixed;bottom:14px;left:50%;transform:translateX(-50%);background:var(--vscode-notifications-background);color:var(--vscode-notifications-foreground);border:1px solid var(--vscode-notifications-border);padding:8px 14px;border-radius:6px;display:none;max-width:80%}
 #ovBox{max-height:calc(100vh - 16px);max-height:calc(100dvh - 16px)}
 .mdlList{display:flex;flex-direction:column;gap:8px;margin:4px 0 8px}
 .mdlCard{border:1px solid var(--vscode-panel-border,#555);border-radius:6px;padding:8px;display:flex;flex-direction:column;gap:7px;background:rgba(255,255,255,.03)}
 .mdlHead{display:flex;align-items:center;justify-content:space-between;font-size:12px;font-weight:600;opacity:.9}
 .mdlField{display:flex;flex-direction:column;gap:3px}
 .mdlField label{font-size:12px;opacity:.8;line-height:1.4}
 .mdlField input,.mdlField select{box-sizing:border-box;width:100%;padding:9px 10px;font-size:16px;border-radius:4px;border:1px solid var(--vscode-input-border,var(--vscode-panel-border));background:var(--vscode-input-background,#3c3c3c);color:var(--vscode-input-foreground,#ccc);outline:none}
 .mdlField input:focus,.mdlField select:focus{border-color:var(--vscode-focusBorder,#0e639c)}
 .mdlField input[type="number"]{margin-top:4px}
 .thinkRow{display:flex;gap:6px}
 .thinkOpt{flex:1 1 0;display:flex;align-items:center;justify-content:center;gap:4px;min-height:42px;padding:8px 4px;border:1px solid var(--vscode-panel-border,#666);border-radius:6px;font-size:14px;cursor:pointer;user-select:none;background:var(--vscode-button-secondaryBackground,transparent);color:var(--vscode-foreground)}
 .thinkOpt input{width:auto;margin:0;pointer-events:none}
 .thinkOpt.on{border-color:var(--vscode-focusBorder,#0e639c);background:var(--vscode-button-background,#0e639c);color:var(--vscode-button-foreground,#fff);font-weight:600}
 .choiceRow{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:6px;margin-top:4px}
 .choiceOpt{position:relative;display:flex;flex-direction:column;gap:2px;min-height:46px;padding:8px 10px;border:1px solid var(--vscode-panel-border,#666);border-radius:6px;font-size:13px;cursor:pointer;user-select:none;background:var(--vscode-button-secondaryBackground,transparent);color:var(--vscode-foreground)}
 .choiceOpt input{position:absolute;opacity:0;pointer-events:none}
 .choiceOpt.on{border-color:var(--vscode-focusBorder,#0e639c);background:var(--vscode-button-background,#0e639c);color:var(--vscode-button-foreground,#fff)}
 .choiceOpt b{font-size:13px}
 .choiceOpt small{font-size:11px;opacity:.75;line-height:1.35}
 .choiceOpt.on small{opacity:.92}
 .mdlFoot{display:flex;justify-content:flex-end}
 .mdlDel{background:none;color:var(--vscode-errorForeground,#f48771);border:1px solid currentColor;border-radius:4px;padding:5px 10px;font-size:12px;cursor:pointer}
 .mdlDel:disabled{opacity:.4;cursor:default}
 .mdlAdd{background:var(--vscode-button-secondaryBackground,#3a3d41);color:var(--vscode-button-secondaryForeground,#ccc);border:1px solid var(--vscode-panel-border,#666);border-radius:5px;padding:8px 12px;font-size:13px;cursor:pointer}
 .mdlHint{font-size:11px;opacity:.7;line-height:1.45}
${OV_CSS}
</style></head><body>
<div id="tabs"></div>
<div id="top"><button id="bABack">← 设置</button><span class="title">⚡ AI 模型切换 · v${EXT_VERSION}</span><button id="bARefresh">刷新</button><button id="bAAdd">添加自定义供应商</button><button id="bARestore">恢复默认预设</button></div>
<div id="note"></div>
<div id="cards"></div>
<div id="toast"></div>${OV_HTML}
<script nonce="${nonce}">
const api = acquireVsCodeApi();
const $ = id => document.getElementById(id);
function toast(m){ const t = $('toast'); t.textContent = m; t.style.display = 'block'; clearTimeout(t._h); t._h = setTimeout(() => t.style.display = 'none', 2600); }
function el(t, c, txt){ const e = document.createElement(t); if (c) e.className = c; if (txt !== undefined) e.textContent = txt; return e; }

// v0.10.2 AI 面板自绘表单弹层：结构化模型编辑器（名称 text + 上下文下拉/自定义 + 思考强度单选大按钮 + 最大输出下拉/自定义 + 超时下拉）
// Enter / 软键盘确定 / 点确定 都能提交；校验失败显示在弹层内、弹层不关、已输内容保留。
let ovCb = null, ovBusy = false, ovPendingEnter = false, mdlSeq = 0;
const AI_CTX_OPTS = [32, 64, 128, 200, 256, 512, 1000, 2000];
const AI_OUT_OPTS = [{ k: 4, v: 4000 }, { k: 8, v: 8000 }, { k: 16, v: 16000 }, { k: 32, v: 32000 }, { k: 64, v: 64000 }, { k: 128, v: 128000 }];
const AI_THINK_OPTS = [{ v: 'off', t: '关' }, { v: 'low', t: '低' }, { v: 'medium', t: '中' }, { v: 'high', t: '高' }];
const AI_TIMEOUT_OPTS = [{ v: '60000', t: '1 分钟（60000 ms）' }, { v: '300000', t: '5 分钟（300000 ms）' }, { v: '600000', t: '10 分钟（600000 ms，默认）' }, { v: '1200000', t: '20 分钟（1200000 ms）' }];
function aiDefaultModel(){ return { name: '', contextK: 200, thinking: 'medium', maxOutput: 32000 }; }
function aiFields(app, p){
  const isCodex = app === 'codex';
  const fs = [];
  fs.push({ key: 'name', label: '供应商名称', value: p ? p.name : '', placeholder: '如 DeepSeek（自定义名称）' });
  const baseLabel = app === 'claude' ? 'Anthropic 兼容端点 base URL（必填）' : isCodex ? 'OpenAI 兼容端点 base URL' : 'Gemini 兼容端点 base URL（留空 = Google 官方端点）';
  const basePh = app === 'claude' ? 'https://api.example.com/anthropic' : isCodex ? 'https://api.example.com/v1' : 'https://generativelanguage.googleapis.com（留空 = Google 官方端点）';
  fs.push({ key: 'base', label: baseLabel, value: p ? (p.base || '') : '', placeholder: basePh });
  if (isCodex) fs.push({ key: 'wireApi', label: 'wire_api', type: 'select', options: ['responses', 'chat'], value: p ? (p.wireApi || 'responses') : 'responses' });
  const models = (p && Array.isArray(p.models) && p.models.length ? p.models : [aiDefaultModel()]).map(m => {
    const rawCtx = m && m.contextK !== undefined && m.contextK !== null ? Number(m.contextK) : NaN;
    const rawOut = m && m.maxOutput !== undefined && m.maxOutput !== null ? Number(m.maxOutput) : NaN;
    return {
      name: m && m.name !== undefined && m.name !== null ? String(m.name) : '',
      contextK: isFinite(rawCtx) && rawCtx > 0 ? rawCtx : 200,
      thinking: m && ['off', 'low', 'medium', 'high'].indexOf(String(m.thinking)) >= 0 ? String(m.thinking) : 'medium',
      maxOutput: isFinite(rawOut) && rawOut > 0 ? rawOut : 32000
    };
  });
  const hint = '新模型默认：上下文 200k · 思考 中 · 最大输出 32000；可添加多个模型，至少保留 1 个。'
    + (p && p.thinkingOverride ? ' 当前供应商已设置思考强度覆盖「' + ({ off: '关', low: '低', medium: '中', high: '高' }[p.thinkingOverride] || p.thinkingOverride) + '」，会优先于下方单模型思考设置；可在卡片「思考强度」中改回「跟随模型预设」。' : '');
  fs.push({ key: 'models', type: 'models', label: '模型列表（每张卡片一个模型；上下文 / 思考强度 / 最大输出均为点选）', models: models, hint: hint });
  let toVal = String(p && p.timeoutMs !== undefined && p.timeoutMs !== null && p.timeoutMs !== '' ? p.timeoutMs : 600000);
  const timeoutOpts = AI_TIMEOUT_OPTS.slice();
  if (!timeoutOpts.some(o => o.v === toVal)) timeoutOpts.push({ v: toVal, t: '当前值（' + toVal + ' ms）' });
  fs.push({ key: 'timeoutMs', type: 'select', label: '请求超时（下拉选择）', options: timeoutOpts, value: toVal });
  fs[fs.length - 1].last = true;
  return fs;
}
function renumberModels(){
  const list = $('mdlList'); if (!list) return;
  const cards = list.querySelectorAll('.mdlCard');
  Array.prototype.forEach.call(cards, (c, i) => {
    const t = c.querySelector('.mdlTitle'); if (t) t.textContent = '模型 ' + (i + 1);
    const d = c.querySelector('.mdlDel'); if (d) { const last = cards.length <= 1; d.disabled = last; d.title = last ? '至少保留 1 个模型' : '删除该模型'; }
  });
}
function focusNextModelField(cur){
  const list = $('mdlList'); if (!list) return;
  const card = cur && cur.closest ? cur.closest('.mdlCard') : null;
  const scope = card || list;
  const fields = Array.prototype.filter.call(scope.querySelectorAll('input:not([type="radio"]), select'), x => x.offsetParent !== null);
  const idx = fields.indexOf(cur);
  if (idx >= 0 && idx + 1 < fields.length) { try { fields[idx + 1].focus(); } catch (e) {} return; }
  const cards = Array.prototype.slice.call(list.querySelectorAll('.mdlCard'));
  const ci = cards.indexOf(card);
  if (ci >= 0 && ci + 1 < cards.length) { const n = cards[ci + 1].querySelector('[data-role="mname"]'); if (n) { try { n.focus(); } catch (e) {} return; } }
  const add = $('bAddModel'); if (add) { try { add.focus(); } catch (e) {} }
}
function addModelCard(initial){
  const list = $('mdlList'); if (!list) return null;
  const src = initial || {};
  const rawCtx = src.contextK !== undefined && src.contextK !== null ? Number(src.contextK) : NaN;
  const rawOut = src.maxOutput !== undefined && src.maxOutput !== null ? Number(src.maxOutput) : NaN;
  const d = {
    name: src.name !== undefined && src.name !== null ? String(src.name) : '',
    contextK: isFinite(rawCtx) && rawCtx > 0 ? rawCtx : 200,
    thinking: ['off', 'low', 'medium', 'high'].indexOf(String(src.thinking)) >= 0 ? String(src.thinking) : 'medium',
    maxOutput: isFinite(rawOut) && rawOut > 0 ? rawOut : 32000
  };
  const card = el('div', 'mdlCard');
  const uid = 'm' + (++mdlSeq);
  card.dataset.uid = uid;
  const head = el('div', 'mdlHead'); head.appendChild(el('span', 'mdlTitle', '模型')); card.appendChild(head);
  // ① 模型名称（text；回车不提交整个表单，跳到下一字段/卡片）
  const nameWrap = el('div', 'mdlField'); const nl = el('label', '', '模型名称'); nl.htmlFor = 'mn_' + uid; nameWrap.appendChild(nl);
  const ni = el('input'); ni.type = 'text'; ni.id = 'mn_' + uid; ni.dataset.role = 'mname'; ni.value = d.name || ''; ni.placeholder = '如 claude-sonnet-4-5 / qwen3:32b';
  ni.setAttribute('enterkeyhint', 'next'); ni.setAttribute('autocomplete', 'off'); ni.setAttribute('autocorrect', 'off'); ni.setAttribute('autocapitalize', 'off'); ni.setAttribute('spellcheck', 'false');
  ni.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); focusNextModelField(ni); }
  });
  ni.addEventListener('input', () => { $('ovErr').textContent = ''; });
  nameWrap.appendChild(ni); card.appendChild(nameWrap);
  // ② 上下文长度（下拉单选常用档 + 自定义… 数字输入 k）
  const ctxWrap = el('div', 'mdlField'); const cl = el('label', '', '上下文长度'); cl.htmlFor = 'ctx_' + uid; ctxWrap.appendChild(cl);
  const cs = el('select'); cs.id = 'ctx_' + uid; cs.dataset.role = 'ctxSel';
  AI_CTX_OPTS.forEach(k => { const op = el('option', '', k + 'k'); op.value = String(k); cs.appendChild(op); });
  const ctxCusOp = el('option', '', '自定义…'); ctxCusOp.value = '__custom__'; cs.appendChild(ctxCusOp);
  const ctxIsCustom = AI_CTX_OPTS.indexOf(Number(d.contextK)) < 0;
  cs.value = ctxIsCustom ? '__custom__' : String(d.contextK);
  const ci = el('input'); ci.type = 'number'; ci.inputMode = 'numeric'; ci.min = '1'; ci.step = '1'; ci.id = 'ctxc_' + uid; ci.dataset.role = 'ctxCustom'; ci.placeholder = '自定义上下文长度（k，如 300）';
  ci.setAttribute('enterkeyhint', 'next');
  ci.value = ctxIsCustom ? String(d.contextK) : ''; ci.style.display = ctxIsCustom ? '' : 'none';
  ci.addEventListener('input', () => { $('ovErr').textContent = ''; });
  ci.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); focusNextModelField(ci); }
  });
  cs.addEventListener('change', () => {
    const cus = cs.value === '__custom__'; ci.style.display = cus ? '' : 'none';
    $('ovErr').textContent = '';
    if (cus) { try { ci.focus(); } catch (e) {} }
  });
  ctxWrap.append(cs, ci); card.appendChild(ctxWrap);
  // ③ 思考强度（横向单选大按钮：关 off / 低 low / 中 medium / 高 high；默认 中）
  const twWrap = el('div', 'mdlField'); const tl = el('label', '', '思考强度'); twWrap.appendChild(tl);
  const tr = el('div', 'thinkRow'); tr.setAttribute('role', 'radiogroup'); tr.setAttribute('aria-label', '思考强度');
  AI_THINK_OPTS.forEach(o => {
    const lab = el('label', 'thinkOpt'); lab.title = o.v;
    const r = el('input'); r.type = 'radio'; r.name = 'think_' + uid; r.value = o.v; r.dataset.role = 'think';
    if ((d.thinking || 'medium') === o.v) { r.checked = true; lab.classList.add('on'); }
    r.addEventListener('change', () => {
      if (r.checked) Array.prototype.forEach.call(tr.querySelectorAll('.thinkOpt'), x => x.classList.remove('on'));
      if (r.checked) lab.classList.add('on');
      $('ovErr').textContent = '';
    });
    lab.append(r, el('span', '', o.t)); tr.appendChild(lab);
  });
  twWrap.appendChild(tr); card.appendChild(twWrap);
  // ④ 最大输出（下拉 4k/8k/16k/32k/64k/128k + 自定义… 数字输入 tokens）
  const maxWrap = el('div', 'mdlField'); const ml = el('label', '', '最大输出'); ml.htmlFor = 'max_' + uid; maxWrap.appendChild(ml);
  const ms = el('select'); ms.id = 'max_' + uid; ms.dataset.role = 'maxSel';
  AI_OUT_OPTS.forEach(o => { const op = el('option', '', o.k + 'k'); op.value = String(o.v); ms.appendChild(op); });
  const maxCusOp = el('option', '', '自定义…'); maxCusOp.value = '__custom__'; ms.appendChild(maxCusOp);
  const maxIsCustom = !AI_OUT_OPTS.some(o => o.v === Number(d.maxOutput));
  ms.value = maxIsCustom ? '__custom__' : String(d.maxOutput);
  const mi = el('input'); mi.type = 'number'; mi.inputMode = 'numeric'; mi.min = '1'; mi.step = '1'; mi.id = 'maxc_' + uid; mi.dataset.role = 'maxCustom'; mi.placeholder = '自定义最大输出（tokens，如 32000）';
  mi.setAttribute('enterkeyhint', 'next');
  mi.value = maxIsCustom ? String(d.maxOutput) : ''; mi.style.display = maxIsCustom ? '' : 'none';
  mi.addEventListener('input', () => { $('ovErr').textContent = ''; });
  mi.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); focusNextModelField(mi); }
  });
  ms.addEventListener('change', () => {
    const cus = ms.value === '__custom__'; mi.style.display = cus ? '' : 'none';
    $('ovErr').textContent = '';
    if (cus) { try { mi.focus(); } catch (e) {} }
  });
  maxWrap.append(ms, mi); card.appendChild(maxWrap);
  // ⑤ 删除该模型（至少保留 1 个）
  const foot = el('div', 'mdlFoot'); const del = el('button', 'mdlDel', '删除该模型'); del.type = 'button';
  del.onclick = () => {
    const cards = $('mdlList').querySelectorAll('.mdlCard');
    if (cards.length <= 1) { $('ovErr').textContent = '至少保留 1 个模型'; return; }
    card.remove(); renumberModels(); $('ovErr').textContent = '';
  };
  foot.appendChild(del); card.appendChild(foot);
  list.appendChild(card); renumberModels();
  return card;
}
function ovOpen(title, hint, fields, cb){
  ovCb = cb; ovBusy = false; ovPendingEnter = false;
  $('ovTitle').textContent = title; $('ovHint').textContent = hint;
  const box = $('ovFields'); box.textContent = '';
  fields.forEach(f => {
    if (f.type === 'models') {
      const wrap = el('div', 'mdlWrap'); wrap.appendChild(el('label', '', f.label || '模型列表'));
      const holder = el('div', 'mdlHolder'); holder.id = 'ovf_' + f.key; holder.dataset.key = f.key; holder.dataset.type = 'models';
      const list = el('div', 'mdlList'); list.id = 'mdlList'; holder.appendChild(list);
      const add = el('button', 'mdlAdd', '＋ 添加模型'); add.type = 'button'; add.id = 'bAddModel';
      add.onclick = () => { const c = addModelCard(aiDefaultModel()); $('ovErr').textContent = ''; if (c) { const inp = c.querySelector('[data-role="mname"]'); if (inp) { try { inp.focus(); } catch (e) {} } } };
      holder.appendChild(add);
      wrap.appendChild(holder);
      wrap.appendChild(el('div', 'mdlHint', f.hint || '新模型默认：上下文 200k · 思考 中 · 最大输出 32000；可添加多个模型，至少保留 1 个。'));
      box.appendChild(wrap);
      (f.models && f.models.length ? f.models : [aiDefaultModel()]).forEach(m => addModelCard(m));
      return;
    }
    if (f.type === 'choice') {
      const wrap = el('div', 'mdlField'); wrap.appendChild(el('label', '', f.label || '请选择'));
      const row = el('div', 'choiceRow'); row.dataset.key = f.key; row.dataset.type = 'choice';
      const curVal = String(f.value === undefined || f.value === null ? '' : f.value);
      const choiceName = 'ovc_' + f.key + '_' + (++mdlSeq); // 同一组单选共用 name（否则各选项互不排斥，:checked 会取到旧值）
      (f.options || []).forEach(o => {
        const v = String(o.v === undefined || o.v === null ? '' : o.v);
        const lab = el('label', 'choiceOpt' + (curVal === v ? ' on' : ''));
        const r = el('input'); r.type = 'radio'; r.name = choiceName; r.value = v; r.dataset.role = 'choice';
        if (curVal === v) r.checked = true;
        r.addEventListener('change', () => {
          if (!r.checked) return;
          Array.prototype.forEach.call(row.querySelectorAll('.choiceOpt'), x => x.classList.remove('on'));
          lab.classList.add('on'); $('ovErr').textContent = '';
        });
        lab.append(r, el('b', '', o.t || v || '默认'));
        if (o.d) lab.append(el('small', '', o.d));
        row.appendChild(lab);
      });
      wrap.appendChild(row);
      if (f.hint) wrap.appendChild(el('div', 'mdlHint', f.hint));
      box.appendChild(wrap);
      return;
    }
    const row = el('div', 'ovRow'); const lab = el('label', '', f.label); lab.htmlFor = 'ovf_' + f.key; row.appendChild(lab);
    let ctl;
    if (f.type === 'select') {
      ctl = el('select');
      (f.options || []).forEach(o => { const op = el('option', '', typeof o === 'string' ? o : o.t); op.value = typeof o === 'string' ? o : o.v; ctl.appendChild(op); });
      ctl.value = f.value || '';
      ctl.addEventListener('change', () => { $('ovErr').textContent = ''; });
    } else {
      ctl = el('input'); ctl.type = f.type === 'password' ? 'password' : 'text';
      ctl.setAttribute('enterkeyhint', f.last ? 'done' : 'next'); ctl.setAttribute('autocomplete', 'off'); ctl.setAttribute('autocorrect', 'off'); ctl.setAttribute('autocapitalize', 'off'); ctl.setAttribute('spellcheck', 'false'); ctl.setAttribute('autofocus', '');
      ctl.value = f.value || ''; ctl.placeholder = f.placeholder || '';
      ctl.addEventListener('input', () => { $('ovErr').textContent = ''; });
      ctl.addEventListener('keydown', e => {
        if (e.isComposing || e.keyCode === 229) { if (e.key === 'Enter') ovPendingEnter = true; return; }
        if (e.key === 'Enter') { e.preventDefault(); ovSubmit(); }
      });
      ctl.addEventListener('compositionend', () => { if (ovPendingEnter) { ovPendingEnter = false; setTimeout(ovSubmit, 0); } });
    }
    ctl.id = 'ovf_' + f.key; ctl.dataset.key = f.key; row.appendChild(ctl); box.appendChild(row);
  });
  $('ovErr').textContent = ''; $('ov').classList.add('show');
  setTimeout(() => { try { const first = box.querySelector('.mdlCard [data-role="mname"], input, select'); if (first) { first.focus(); if (first.select && first.tagName === 'INPUT' && first.type !== 'radio') first.select(); } } catch (e) {} }, 30);
}
function ovClose(){ $('ov').classList.remove('show'); ovCb = null; ovBusy = false; ovPendingEnter = false; }
function ovErr(msg){ $('ovErr').textContent = msg || ''; ovBusy = false; }
function collectModels(){
  const list = $('mdlList'); if (!list) return [];
  const cards = list.querySelectorAll('.mdlCard');
  const toNumOrRaw = v => { const t = String(v === undefined || v === null ? '' : v).trim(); if (t === '') return ''; return /^\d+(\.\d+)?$/.test(t) ? Number(t) : t; };
  return Array.prototype.map.call(cards, card => {
    const nameEl = card.querySelector('[data-role="mname"]');
    const cs = card.querySelector('[data-role="ctxSel"]'); const cc = card.querySelector('[data-role="ctxCustom"]');
    const ctxRaw = cs && cs.value === '__custom__' ? (cc ? cc.value : '') : (cs ? cs.value : '');
    const ms = card.querySelector('[data-role="maxSel"]'); const mc = card.querySelector('[data-role="maxCustom"]');
    const maxRaw = ms && ms.value === '__custom__' ? (mc ? mc.value : '') : (ms ? ms.value : '');
    const picked = card.querySelector('input[type="radio"]:checked');
    return { name: nameEl ? String(nameEl.value || '').trim() : '', contextK: toNumOrRaw(ctxRaw), thinking: picked ? picked.value : 'medium', maxOutput: toNumOrRaw(maxRaw) };
  });
}
function validateModelsUi(list){
  if (!list || !list.length) return '模型列表不能为空：至少保留 1 个模型';
  const seen = {};
  for (let i = 0; i < list.length; i++) {
    const m = list[i]; const nm = String(m.name || '').trim(); const pre = '第 ' + (i + 1) + ' 个模型：';
    if (!nm) return pre + '模型名称不能为空';
    if (/[\\s]/.test(nm)) return pre + '模型名称不能包含空白字符（空格/换行/制表符）';
    if (seen[nm]) return pre + '模型名称重复（' + nm + '）';
    seen[nm] = true;
    const cRaw = m.contextK; const ck = Number(cRaw);
    if (cRaw === '' || cRaw === null || cRaw === undefined || !isFinite(ck) || ck <= 0) return pre + '上下文长度需为大于 0 的数字（单位 k）';
    if (['off', 'low', 'medium', 'high'].indexOf(String(m.thinking)) < 0) return pre + '思考强度只能是 off / low / medium / high';
    const mRaw = m.maxOutput; const mo = Number(mRaw);
    if (mRaw === '' || mRaw === null || mRaw === undefined || !isFinite(mo) || mo <= 0) return pre + '最大输出需为大于 0 的数字';
  }
  return '';
}
function ovVals(){
  const o = {};
  $('ovFields').querySelectorAll('[data-key]').forEach(x => {
    if (x.dataset.type === 'models') { o[x.dataset.key] = collectModels(); return; }
    if (x.dataset.type === 'choice') { const c = x.querySelector('input[type="radio"]:checked'); o[x.dataset.key] = c ? c.value : ''; return; }
    o[x.dataset.key] = x.value;
  });
  return o;
}
function ovSubmit(){
  if (ovBusy || !$('ov').classList.contains('show')) return;
  ovBusy = true; $('ovErr').textContent = '';
  const vals = ovVals();
  if (vals.models !== undefined) {
    const msg = validateModelsUi(vals.models);
    if (msg) { ovErr(msg); return; }
  }
  try { ovCb(vals); } catch (e) { ovErr(String(e && e.message || e)); }
}
$('ovForm').addEventListener('submit', e => { e.preventDefault(); ovSubmit(); });
$('ovForm').addEventListener('keydown', e => {
  const t = e.target; if (!t || t.tagName !== 'INPUT') return;
  if (t.type === 'radio') return; // 单选按钮回车不误提交
  if (t.closest && t.closest('.mdlCard')) { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); } return; } // 模型卡片字段回车不提交整表单
  if (e.isComposing || e.keyCode === 229) { if (e.key === 'Enter') ovPendingEnter = true; return; }
  if (e.key === 'Enter') { e.preventDefault(); ovSubmit(); }
});
$('ovForm').addEventListener('compositionend', () => { if (ovPendingEnter) { ovPendingEnter = false; setTimeout(ovSubmit, 0); } });
$('ovCancel').onclick = ovClose;
document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('ov').classList.contains('show')) { e.preventDefault(); ovClose(); } });
let curApp = 'claude';
const connState = {};
function renderTabs(s){
  const tb = $('tabs'); tb.textContent = '';
  (s.apps || []).forEach(a => {
    const b = el('button', 'tab' + (a.id === s.app ? ' cur' : ''), a.label + (a.activeModel ? ' · ' + a.activeModel : ''));
    b.onclick = () => api.postMessage({ type: 'app', app: a.id });
    tb.appendChild(b);
  });
}
function render(s){
  curApp = s.app || 'claude';
  renderTabs(s);
  $('note').textContent = '当前应用：' + s.appLabel + ' · 配置：' + s.file + (s.file2 ? ' + ' + s.file2 : '') + (s.activation ? ' · ' + s.activation : '') + ' · 密钥仅存本机';
  const box = $('cards'); box.textContent = '';
  const TL = { off: '关', low: '低', medium: '中', high: '高' };
  const appKey = s.app || curApp;
  (s.providers || []).forEach(p => {
    const isActive = !!s.activeId && p.id === s.activeId;
    const ck = appKey + ':' + p.id;
    const cst = connState[ck] || null;
    const card = el('div', 'card' + (isActive ? ' active' : ''));
    const head = el('div'); head.appendChild(el('span', 'cname', p.name));
    head.appendChild(el('span', 'badge', p.category));
    if (isActive) head.appendChild(el('span', 'badge on', '当前 ' + (s.active.model || '') + (s.active.contextK ? ' · ' + s.active.contextK + 'k' : '') + (s.active.thinking ? ' · 思考' + (TL[s.active.thinking] || s.active.thinking) : '')));
    if (p.thinkingOverride) head.appendChild(el('span', 'badge', '思考覆盖:' + (TL[p.thinkingOverride] || p.thinkingOverride)));
    head.appendChild(el('span', 'badge', p.official ? '官方登录态' : (p.hasKey ? ('密钥 ' + p.keyMask) : '未设密钥')));
    const conn = el('span', 'conn' + (cst && !cst.pending ? (cst.ok ? ' ok' : ' bad') : ''));
    conn.id = 'conn-' + p.id; conn.dataset.ckey = ck;
    if (cst) { conn.textContent = cst.pending ? '测试中…' : (cst.ok ? ('✔ ' + cst.ms + 'ms') : ('✘ ' + cst.msg)); if (cst.model) conn.title = '测试模型：' + cst.model; }
    head.appendChild(conn);
    card.appendChild(head);
    card.appendChild(el('div', 'cbase', (p.base || '官方登录态（不写端点）') + (p.wireApi ? ' · wire_api ' + p.wireApi : '') + '　超时 ' + Math.round((p.timeoutMs || 600000) / 1000) + 's'));
    const ms = el('div', 'models');
    (p.models || []).forEach(m => {
      const ovTag = p.thinkingOverride ? '（覆盖）' : '';
      const chip = el('button', 'mchip' + (isActive && s.active.model === m.name ? ' cur' : ''), m.name + ' · ' + m.contextK + 'k · 思考' + (TL[p.thinkingOverride || m.thinking] || m.thinking) + ovTag);
      chip.onclick = () => api.postMessage({ type: 'op', op: 'apply', id: p.id, model: m.name, app: appKey });
      ms.appendChild(chip);
    });
    card.appendChild(ms);
    const acts = el('div');
    const bk = el('button', 'link', p.hasKey ? '改密钥' : '设密钥'); bk.id = 'bKey-' + p.id;
    bk.onclick = () => ovOpen(p.name + ' · API 密钥', '密钥仅保存在本机（globalState），不写入对话；输入后点确定或按回车（支持粘贴）。', [{ key: 'key', label: p.name + ' 的 API 密钥', type: 'password', value: '', last: true }], vals => api.postMessage({ type: 'op', op: 'setKey', id: p.id, app: appKey, key: vals.key }));
    const pkModels = p.models || [];
    const activeModel = isActive && s.active && s.active.model ? String(s.active.model) : '';
    const testModel = activeModel && pkModels.some(m => m.name === activeModel) ? activeModel : (pkModels[0] ? pkModels[0].name : '');
    const bt = el('button', 'link', cst && cst.pending ? '测试中…' : '测连通'); bt.id = 'bTest-' + p.id; bt.dataset.ckey = ck;
    bt.title = '测试模型：' + (testModel || '未指定');
    if (cst && cst.pending) bt.disabled = true;
    bt.onclick = () => {
      const prev = connState[ck];
      if (prev && prev.pending) return;
      const mdl = testModel;
      connState[ck] = { pending: true, model: mdl, app: appKey };
      bt.disabled = true; bt.textContent = '测试中…';
      const cur = $('conn-' + p.id);
      if (cur && cur.dataset.ckey === ck) { cur.textContent = '测试中…'; cur.className = 'conn'; cur.title = '测试模型：' + (mdl || '未指定'); }
      api.postMessage({ type: 'op', op: 'test', id: p.id, app: appKey, model: mdl });
    };
    const bth = el('button', 'link', '思考强度'); bth.id = 'bThink-' + p.id;
    bth.onclick = () => ovOpen(p.name + ' · 思考强度', '供应商级思考强度覆盖会优先于单模型设置；选「跟随模型预设」恢复按模型生效。', [
      { key: 'thinkingOverride', type: 'choice', label: '思考强度', value: p.thinkingOverride || '', options: [
        { v: '', t: '跟随模型预设', d: '按每个模型自己的思考强度生效' },
        { v: 'off', t: '关', d: 'Claude: 0 tokens / Codex: none' },
        { v: 'low', t: '低', d: 'Claude: 4096 tokens / Codex: low' },
        { v: 'medium', t: '中', d: 'Claude: 10240 tokens / Codex: medium' },
        { v: 'high', t: '高', d: 'Claude: 31999 tokens / Codex: high' }
      ] }
    ], vals => api.postMessage({ type: 'op', op: 'think', id: p.id, app: appKey, value: vals.thinkingOverride }));
    const be = el('button', 'link', '编辑'); be.id = 'bEdit-' + p.id;
    be.onclick = () => ovOpen('编辑供应商 · ' + p.name, '只改本机保存的参数；模型字段回车跳到下一项，不提前提交。', aiFields(appKey, p), vals => api.postMessage({ type: 'op', op: 'edit', id: p.id, app: appKey, fields: vals }));
    const bd = el('button', 'link', '删除'); bd.id = 'bDel-' + p.id;
    bd.onclick = () => api.postMessage({ type: 'op', op: 'remove', id: p.id, app: appKey });
    acts.append(bk, bt, bth, be, bd);
    card.appendChild(acts);
    box.appendChild(card);
  });
}
window.addEventListener('message', e => { const m = e.data;
  if (m.type === 'aiState') render(m);
  else if (m.type === 'conn'){
    const key = (m.app || curApp) + ':' + m.id;
    connState[key] = { pending: false, ok: !!m.ok, ms: m.ms, msg: m.msg, model: m.model || '' };
    const c = $('conn-' + m.id);
    if (c && c.dataset.ckey === key) { c.textContent = m.ok ? ('✔ ' + m.ms + 'ms') : ('✘ ' + m.msg); c.className = 'conn ' + (m.ok ? 'ok' : 'bad'); if (m.model) c.title = '测试模型：' + m.model; }
    const btn = $('bTest-' + m.id);
    if (btn && btn.dataset.ckey === key) { btn.disabled = false; btn.textContent = '测连通'; }
  }
  else if (m.type === 'ovClose') ovClose();
  else if (m.type === 'toast') toast(m.msg);
  else if (m.type === 'error') { if ($('ov').classList.contains('show')) ovErr(m.msg); else toast('⚠ ' + m.msg); }
});
$('bABack').onclick = () => api.postMessage({ type: 'openSettings' });
$('bARefresh').onclick = () => api.postMessage({ type: 'refresh', app: curApp });
$('bAAdd').onclick = () => ovOpen('添加自定义供应商 · ' + curApp, '填写后点确定或按回车；点取消关闭。', aiFields(curApp, null), vals => api.postMessage({ type: 'op', op: 'addCustom', app: curApp, fields: vals }));
$('bARestore').onclick = () => api.postMessage({ type: 'op', op: 'restore', app: curApp });
api.postMessage({ type: 'ready' });
</script></body></html>`;
}
// v0.11.0：openAiPanel(app, tab) 支持设置页「页面跳转」直接落到对应应用标签；原 openAiPanel('claude') 等调用完全兼容。
// tab 可为 'claude' | 'codex' | 'gemini'；'quick'/空 = 打开 AI 面板并保持当前标签（不再弹 QuickPick 选单）。
function openAiPanel(app, tab) {
  const want = (typeof app === 'string' && app) ? app : (typeof tab === 'string' ? tab : '');
  if (want && AI_APPS[want]) aiCurrentApp = aiApp(want);
  if (aiPanel) { try { aiPanel.reveal(); } catch (e) {} return refreshAi(aiCurrentApp).catch(() => {}); }
  aiPanel = vscode.window.createWebviewPanel('termuxFileBridgeAi', '文件桥·AI 模型切换 · v' + EXT_VERSION, vscode.ViewColumn.One, { enableScripts: true, retainContextWhenHidden: true });
  aiPanel.webview.html = aiHtml(aiPanel.webview.cspSource);
  aiPanel.onDidDispose(() => { aiPanel = null; });
  aiPanel.webview.onDidReceiveMessage(async m => {
    try {
      if (m.type === 'ready') await refreshAi(aiCurrentApp);
      else if (m.type === 'openSettings') await openSettingsPanel();
      else if (m.type === 'refresh') { if (m.app) aiCurrentApp = aiApp(m.app); await refreshAi(aiCurrentApp); }
      else if (m.type === 'app') { aiCurrentApp = aiApp(m.app); await refreshAi(aiCurrentApp); }
      else if (m.type === 'op') await aiOp(m);
    } catch (e) { postAi({ type: 'error', msg: e.message }); }
  });
}
// AI 一键切换入口：选应用 → 选供应商 → 选模型，无需打开面板（命令面板 / 设置菜单 / 快捷菜单均可进）
async function quickSwitchAi() {
  const appPick = await vscode.window.showQuickPick(AI_APP_IDS.map(a => ({
    label: AI_APPS[a].label, id: a,
    description: a === 'claude' ? '~/.claude/settings.json' : a === 'codex' ? '~/.codex/config.toml' : '~/.gemini/.env + settings.json'
  })), { ignoreFocusOut: true, placeHolder: 'AI 一键切换：选择应用' });
  if (!appPick) return;
  const app = appPick.id;
  const provs = aiProviders(app);
  const pPick = await vscode.window.showQuickPick(provs.map(p => ({
    label: p.name, id: p.id,
    description: (p.official ? '官方登录态' : (p.base || '')) + ((p.models || [])[0] ? ' · ' + p.models[0].name : '')
  })), { ignoreFocusOut: true, placeHolder: AI_APPS[app].label + '：选择供应商' });
  if (!pPick) return;
  const p = provs.find(x => x.id === pPick.id);
  if (!p) return;
  const mPick = await vscode.window.showQuickPick((p.models || []).map(m => ({
    label: m.name, description: m.contextK + 'k · 思考 ' + (p.thinkingOverride || m.thinking), model: m.name
  })), { ignoreFocusOut: true, placeHolder: p.name + '：选择模型（选中即写入配置）' });
  if (!mPick) return;
  const r = await applyAi(p.id, mPick.model, app);
  if (r.ok) vscode.window.showInformationMessage('文件桥：' + r.msg);
  else vscode.window.showErrorMessage('文件桥：' + r.msg);
}

// ============================================================
// v0.9.0 工作区目录（workspaceRoot）+ 自动打开干净工作区 + 工作区管理面板
// ============================================================
const DEFAULT_WS_ROOT = '~/projects';
const WS_SEED_README = [
  '# 我的工作区',
  '',
  '- 这里是文件桥的「工作区目录」（默认 ~/projects），里面只放项目文件夹。',
  '- 新建 / 打开 / 改名 / 删除项目：点 code-server 左下角 📂 图标（工作区管理），或命令面板搜「文件桥: 打开工作区管理」。',
  '- 以后开项目就用它或自动打开，不用再走「文件 → 打开文件夹…」原生对话框手敲 /data/data/com.termux/files/home/... 长路径。',
  '- 想换工作区目录位置：工作区管理面板顶部「修改工作区目录」，或设置 termuxFileBridge.workspaceRoot（必须在 ~ 家目录内，不能是家目录本身，不能放手机共享存储）。',
  ''
].join('\n');
function wsRootSetting() { return String(cfg().get('workspaceRoot', DEFAULT_WS_ROOT) || DEFAULT_WS_ROOT); }
// 工作区目录校验：必须在 $HOME 内（realpath 判定，穿掉符号链接）、不能是家目录本身、不能落手机共享存储
function describeWsRootIssue(abs) {
  const homeR = realResolve(os.homedir());
  const r = realResolve(abs);
  if (r === homeR) return '不能是家目录本身（会满屏点文件）';
  if (!r.startsWith(homeR + path.sep)) return '必须在 Termux 家目录（~）内';
  if (underShared(abs) || underShared(r)) return '不能放在手机共享存储里（共享存储无执行位/符号链接，git 不健康）';
  return '';
}
// 校验后的绝对路径；设置无效时回退默认 ~/projects
function wsRootAbs() {
  const abs = path.resolve(expandHome(wsRootSetting()));
  const issue = describeWsRootIssue(abs);
  if (!issue) return abs;
  log('workspaceRoot 设置无效（' + issue + '）：' + wsRootSetting() + '，回退 ' + DEFAULT_WS_ROOT);
  return path.resolve(expandHome(DEFAULT_WS_ROOT));
}
// 确保工作区目录存在；初次建库（空目录 / 无 README 与 .gitkeep）时放一份简短引导 README
async function ensureWorkspaceRoot() {
  const abs = wsRootAbs();
  const st = await stat(abs);
  if (!st) await fsp.mkdir(abs, { recursive: true });
  else if (!st.isDirectory()) throw new Error('工作区目录被同名文件占用：' + shortPath(abs));
  let names = [];
  try { names = await fsp.readdir(abs); } catch (e) {}
  const hasGuide = names.some(n => /^readme/i.test(n)) || names.includes('.gitkeep');
  if (!hasGuide) { try { await fsp.writeFile(path.join(abs, 'README.md'), WS_SEED_README, 'utf8'); } catch (e) {} }
  return abs;
}
// 自动打开判定：只在 ① 没打开任何文件夹 ② 打开的是家目录本身 时，自动打开 workspaceRoot；
// 已打开 workspaceRoot 下某项目、或用户打开的是别处真实项目 → 不抢；本次会话（workspaceState）已尝试过不再试（防循环）。
async function maybeAutoOpenWorkspace(abs) {
  if (context.workspaceState.get('autoOpenTried', false)) return { ok: false, reason: '已尝试过自动打开，跳过（防循环）' };
  if (!wsRoot() && vscode.workspace.workspaceFile) return { ok: false, reason: '已打开 .code-workspace 工作区文件，不抢' };
  const cur = wsRoot();
  const targetR = realResolve(abs);
  const homeR = realResolve(os.homedir());
  let why = '';
  if (!cur) why = '当前没有打开任何文件夹';
  else {
    const curR = realResolve(cur);
    if (curR === targetR) return { ok: false, reason: '已在目标工作区' };
    if (curR !== homeR) return { ok: false, reason: '已打开其他工作区，不抢' };
    why = '当前打开的是家目录本身（满屏点文件）';
  }
  await context.workspaceState.update('autoOpenTried', true);
  try {
    const st = await stat(abs);
    if (!st || !st.isDirectory()) return { ok: false, reason: '工作区目录不可用' };
    log('自动打开工作区（' + why + '）→ ' + shortPath(abs));
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(abs), false);
    return { ok: true, reason: why, target: abs };
  } catch (e) {
    log('自动打开工作区失败：' + e.message);
    return { ok: false, reason: e.message };
  }
}
// 保存工作区目录：校验（须在 ~ 内、非家目录本身、非共享存储、非同名文件）→ 写设置 → 确保目录存在（含引导 README）
// 面板走 saveWorkspaceRoot(m.value)；v0.9.3 起命令面板 / 设置菜单也走面板弹层，全扩展不再使用原生 QuickInput 原生输入框
async function saveWorkspaceRoot(raw) {
  const cur = wsRootSetting();
  const txt = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!txt) return { ok: false, msg: '工作区目录无效：路径不能为空' };
  const abs = path.resolve(expandHome(txt));
  const issue = describeWsRootIssue(abs);
  if (issue) return { ok: false, msg: '工作区目录无效：' + issue };
  const st = await stat(abs);
  if (st && !st.isDirectory()) return { ok: false, msg: '工作区目录无效：目标已存在且不是文件夹（' + shortPath(abs) + '）' };
  await cfg().update('workspaceRoot', txt, vscode.ConfigurationTarget.Global);
  let made;
  try { made = await ensureWorkspaceRoot(); }
  catch (e) { await cfg().update('workspaceRoot', cur, vscode.ConfigurationTarget.Global); return { ok: false, msg: '工作区目录不可用：' + e.message }; }
  return { ok: true, abs: made || abs };
}
// v0.9.3：命令面板 / 设置菜单的「修改工作区目录」不再用原生 QuickInput 原生输入框，改为打开 📂 工作区管理面板并直接弹工作区根目录弹层
async function setWorkspaceRootCommand() {
  return openFolderModalInPanel('root');
}

// v0.9.2：镜像目录 / 直连落点目录的校验与保存（面板弹层与设置菜单共用）
// 镜像目录：留空 = 恢复默认 ~/storage/shared/CodeMirror；必须在共享存储下；相对路径按家目录展开但会因不在共享存储被拒；
// 不能与工作区相同 / 是工作区上级 / 在工作区内部。
function validateMirrorRoot(raw) {
  const txt0 = String(raw === undefined || raw === null ? '' : raw).trim();
  const txt = txt0 || DEFAULT_MIRROR_ROOT;
  const isRel = !(txt === '~' || txt.startsWith('~/') || path.isAbsolute(txt));
  let abs;
  try { abs = path.resolve(expandHomePath(txt)); } catch (e) { return { ok: false, msg: '镜像目录无效：路径格式不对' }; }
  // 先判工作区重叠（给出具体原因），再判是否在共享存储内
  const r = wsRoot();
  if (r) {
    const rootR = realResolve(r), mirR = realResolve(abs);
    if (rootR === mirR) return { ok: false, msg: '镜像目录无效：不能与工作区相同（工作区在 ~/projects 下，镜像应放手机共享存储）' };
    if (rootR.startsWith(mirR + path.sep)) return { ok: false, msg: '镜像目录无效：不能是工作区的上级目录（会把整个工作区自我复制）' };
    if (mirR.startsWith(rootR + path.sep)) return { ok: false, msg: '镜像目录无效：不能在工作区内部（会自我复制并污染工作区）' };
  }
  if (!underShared(abs)) {
    return { ok: false, msg: (isRel ? '镜像目录不能写相对路径（按家目录展开为 ' + shortPath(abs) + '，不在手机共享存储内）；' : '') + '镜像目录无效：必须位于手机共享存储下（~/storage/shared，即手机文件管理器里的「内部存储」）' };
  }
  return { ok: true, abs, txt };
}
async function saveMirrorRoot(raw) {
  const v = validateMirrorRoot(raw);
  if (!v.ok) return v;
  await cfg().update('mirrorRoot', v.txt, vscode.ConfigurationTarget.Global);
  renderStatus();
  return { ok: true, abs: v.abs, txt: v.txt, msg: '镜像目录已改为 ' + shortPath(v.abs) };
}
function validateDirectRoot(raw) {
  const txt = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!txt) return { ok: false, msg: '直连落点目录不能为空（默认 ~/storage/shared/Code）' };
  const isRel = !(txt === '~' || txt.startsWith('~/') || path.isAbsolute(txt));
  let abs;
  try { abs = path.resolve(expandHomePath(txt)); } catch (e) { return { ok: false, msg: '直连落点目录无效：路径格式不对' }; }
  if (!underShared(abs)) return { ok: false, msg: (isRel ? '直连落点目录不能写相对路径（按家目录展开为 ' + shortPath(abs) + '）；' : '') + '直连落点目录必须位于手机共享存储下（~/storage/shared）' };
  return { ok: true, abs, txt };
}
async function saveDirectRoot(raw) {
  const v = validateDirectRoot(raw);
  if (!v.ok) return v;
  await cfg().update('directRoot', v.txt, vscode.ConfigurationTarget.Global);
  renderStatus();
  return { ok: true, abs: v.abs, txt: v.txt, msg: '直连落点目录已改为 ' + shortPath(v.abs) };
}

// ---------- 工作区管理面板（原「可视化选文件夹」升级）：默认展示 workspaceRoot，干净的项目文件夹列表 ----------
let folderPanel = null, folderPendingModal = null;
function guardWorkspace(p) {
  const rootR = realResolve(wsRootAbs());
  const r = realResolve(String(p || ''));
  return (r === rootR || r.startsWith(rootR + path.sep)) ? r : null;
}
function guardBrowse(p) {
  const roots = [path.resolve(sharedRoot())].concat(sharedRoots().slice(1), [os.homedir()]);
  const r = realResolve(String(p || ''));
  return roots.some(b => r === b || r.startsWith(b + path.sep)) ? r : null;
}
function crumbsWorkspace(p, rootR) {
  const out = [{ label: '工作区', path: rootR }];
  let acc = rootR;
  for (const seg of p.slice(rootR.length).split('/').filter(Boolean)) { acc = path.join(acc, seg); out.push({ label: seg, path: acc }); }
  return out;
}
function crumbsBrowse(p) {
  const home = path.resolve(os.homedir());
  const base = [path.resolve(sharedRoot())].concat(sharedRoots().slice(1), [home]).find(b => p === b || p.startsWith(b + path.sep)) || home;
  const out = [{ label: base === home ? '家目录' : '内部存储', path: base }];
  let acc = base;
  for (const seg of p.slice(base.length).split('/').filter(Boolean)) { acc = path.join(acc, seg); out.push({ label: seg, path: acc }); }
  return out;
}
// 面板状态：面包屑只给短标签（绝不渲染长斜杠路径），cwd 仅回传给扩展侧使用
async function wsPanelState(view, p) {
  const rootR = realResolve(wsRootAbs());
  const home = path.resolve(os.homedir());
  const v = view === 'browse' ? 'browse' : 'workspace';
  const cur = v === 'browse' ? (guardBrowse(p) || home) : (guardWorkspace(p) || rootR);
  let ents = [];
  try { ents = await fsp.readdir(cur, { withFileTypes: true }); } catch (e) { ents = []; }
  const entries = [];
  for (const e of ents) {
    let isDir = e.isDirectory();
    if (!isDir && e.isSymbolicLink()) { const st = await stat(path.join(cur, e.name)); isDir = !!(st && st.isDirectory()); }
    if (isDir) entries.push({ name: e.name, path: path.join(cur, e.name) });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  let directRaw = '~/storage/shared/Code';
  try { directRaw = String(cfg().get('directRoot', directRaw) || directRaw).trim() || directRaw; } catch (e) {}
  const curWs = wsRoot();
  return {
    view: v, cwd: cur, rootShort: shortPath(rootR), rootRaw: wsRootSetting(),
    // v0.9.2：镜像目录状态（面板说明行显示当前实际镜像位置；「镜像目录」弹层预填 mirrorRaw 并做实时预览）
    mirrorRaw: mirrorRootRaw(), mirrorBase: shortPath(mirrorRootAbs()), mirrorNow: shortPath(mirrorDir()),
    appendProjectName: !!cfg().get('appendProjectName', true), projName: curWs ? path.basename(curWs) : '', directRaw,
    crumbs: v === 'browse' ? crumbsBrowse(cur) : crumbsWorkspace(cur, rootR),
    dirs: entries.map(x => x.name), entries,
    roots: v === 'browse' ? [{ label: '家目录', path: home }, { label: '内部存储', path: path.resolve(sharedRoot()) }] : [{ label: '工作区', path: rootR }]
  };
}
function postFolder(o) { if (folderPanel) folderPanel.webview.postMessage(o); }
async function postFolderState(view, p) { postFolder(Object.assign({ type: 'pickState' }, await wsPanelState(view, p))); }
function folderHtml(cspSource) {
  const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src ${cspSource} 'nonce-${nonce}';">
<style>
 body{font-family:var(--vscode-font-family);color:var(--vscode-editor-foreground);background:var(--vscode-editor-background);margin:0;padding:12px;font-size:13px}
 #top{display:flex;align-items:center;gap:8px;flex-wrap:wrap;position:sticky;top:0;background:var(--vscode-editor-background);padding:6px 0;z-index:2}
 .title{font-size:15px;font-weight:600;margin-right:auto}
 button{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:none;border-radius:4px;padding:5px 10px;cursor:pointer;font-size:12px}
 button:hover{background:var(--vscode-button-hoverBackground)}
 button.link{background:none;color:var(--vscode-textLink-foreground);padding:2px 6px}
 #crumb{margin:8px 0;display:flex;flex-wrap:wrap;gap:2px;align-items:center}
 #crumb button{background:none;color:var(--vscode-textLink-foreground);padding:2px 4px}
 #note{opacity:.75;font-size:12px;margin-bottom:8px;line-height:1.6}
 table{width:100%;border-collapse:collapse}
 th{text-align:left;opacity:.65;font-weight:500;padding:6px 8px;border-bottom:1px solid var(--vscode-panel-border)}
 td{padding:6px 8px;border-bottom:1px solid var(--vscode-panel-border)}
 td.name{cursor:pointer;font-weight:500}
 tr:hover td{background:var(--vscode-list-hoverBackground)}
 .empty{opacity:.6;padding:24px;text-align:center}
 #toast{position:fixed;bottom:14px;left:50%;transform:translateX(-50%);background:var(--vscode-notifications-background);color:var(--vscode-notifications-foreground);border:1px solid var(--vscode-notifications-border);padding:8px 14px;border-radius:6px;display:none;max-width:80%}
${OV_CSS}
</style></head><body>
<div id="top"><span class="title">📂 工作区管理 · v${EXT_VERSION}</span>
<button id="bNewProject">新建项目</button><button id="bNewFolder">新建文件夹</button><button id="bSetRoot">修改工作区目录</button><button id="bMirror">镜像目录</button><button id="bBrowse">浏览其他目录</button><button id="bBackWs">返回工作区</button>
<span id="roots"></span><button id="bRefresh">刷新</button><button id="bCopy">复制路径</button></div>
<div id="crumb"></div>
<div id="note"></div>
<table><thead><tr><th>文件夹</th><th>操作</th></tr></thead><tbody id="rows"></tbody></table>
<div id="toast"></div>${OV_HTML}
<script nonce="${nonce}">
const api = acquireVsCodeApi(); let st = { view: 'workspace', cwd: '' }; let rootRaw = '~/projects';
let mirrorRaw = '~/storage/shared/CodeMirror', mirrorNow = '', projName = '', appendProj = true, directRaw = '~/storage/shared/Code';
const $ = id => document.getElementById(id);
function toast(m){ const t = $('toast'); t.textContent = m; t.style.display = 'block'; clearTimeout(t._h); t._h = setTimeout(() => t.style.display = 'none', 2600); }
function el(t, c, txt){ const e = document.createElement(t); if (c) e.className = c; if (txt !== undefined) e.textContent = txt; return e; }

// v0.9.1 面板内自绘输入弹层：Enter / 软键盘确定 / 点确定 都能提交
let ovCb = null, ovBusy = false, ovPendingEnter = false;
function ovOpen(title, hint, value, password, cb){
  ovCb = cb; ovBusy = false; ovPendingEnter = false;
  $('ovTitle').textContent = title; $('ovHint').textContent = hint;
  const inp = $('ovInput'); inp.parentNode.style.display = ''; inp.value = value || ''; inp.type = password ? 'password' : 'text'; inp.oninput = () => { $('ovErr').textContent = ''; };
  inp.setAttribute('enterkeyhint', 'done');
  $('ovErr').textContent = ''; $('ov').classList.add('show');
  setTimeout(() => { try { inp.focus(); if (inp.select) inp.select(); } catch (e) {} }, 30);
}
function ovClose(){ $('ov').classList.remove('show'); ovCb = null; ovBusy = false; ovPendingEnter = false; }
function ovErr(msg){ $('ovErr').textContent = msg || ''; ovBusy = false; }
function ovSubmit(){
  if (ovBusy || !$('ov').classList.contains('show')) return;
  ovBusy = true; $('ovErr').textContent = '';
  const v = $('ovInput').value;
  try { ovCb(v); } catch (e) { ovErr(String(e && e.message || e)); }
}
$('ovForm').addEventListener('submit', e => { e.preventDefault(); ovSubmit(); });
$('ovInput').addEventListener('keydown', e => {
  if (e.isComposing || e.keyCode === 229) { if (e.key === 'Enter') ovPendingEnter = true; return; }
  if (e.key === 'Enter') { e.preventDefault(); ovSubmit(); }
});
$('ovInput').addEventListener('compositionend', () => { if (ovPendingEnter) { ovPendingEnter = false; setTimeout(ovSubmit, 0); } });
$('ovCancel').onclick = ovClose;
document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('ov').classList.contains('show')) { e.preventDefault(); ovClose(); } });
// v0.9.3：面板内自绘确认弹层（删除等，确定/取消按钮，Esc=取消）
function ovConfirm(title, msg, cb){
  ovCb = () => cb(); ovBusy = false; ovPendingEnter = false;
  $('ovTitle').textContent = title; $('ovHint').textContent = msg; $('ovInput').parentNode.style.display = 'none'; $('ovErr').textContent = ''; $('ov').classList.add('show');
}
// v0.9.2：镜像目录弹层（预填 mirrorRaw；输入时实时预览实际镜像短路径）+ 直连落点弹层
function shortMirrorInput(raw){
  let v = String(raw || '').trim();
  if (!v) v = '~/storage/shared/CodeMirror';
  let p = v === '~' ? '~' : (v.startsWith('~/') ? v : (v.startsWith('/') ? v : '~/' + v));
  const SH = '~/storage/shared', SD = '/storage/emulated/0', SD2 = '/sdcard';
  if (p === SH || p === SD || p === SD2) return '内部存储';
  if (p.startsWith(SH + '/')) return '内部存储' + p.slice(SH.length);
  if (p.startsWith(SD + '/')) return '内部存储' + p.slice(SD.length);
  if (p.startsWith(SD2 + '/')) return '内部存储' + p.slice(SD2.length);
  return p;
}
function mirrorPreview(raw){ const b = shortMirrorInput(raw); return (appendProj && projName) ? b + '/' + projName : b; }
function mirrorHint(raw, live){
  const now = mirrorNow || mirrorPreview(mirrorRaw);
  return '镜像目录须在 ~/storage/shared 下（手机文件管理器里的「内部存储 / …」）。' + (live ? '预览：' + mirrorPreview(raw) + '；' : '') + '当前实际镜像路径：' + now + '（项目名子文件夹' + (appendProj ? '开' : '关') + '）。留空 = 恢复默认 ~/storage/shared/CodeMirror；输入后点确定或按回车。';
}
function openMirrorModal(){
  ovOpen('镜像目录（手机文件管理器里可见的镜像位置）', mirrorHint(mirrorRaw, false), mirrorRaw, false, v => api.postMessage({ type: 'setMirror', value: v, path: st.cwd }));
  const inp = $('ovInput');
  inp.oninput = () => { $('ovErr').textContent = ''; $('ovHint').textContent = mirrorHint(inp.value, true); };
}
function openRootModal(){
  ovOpen('修改工作区目录', '须在 Termux 家目录 ~ 内、不能是家目录本身、不能放手机共享存储；默认 ~/projects。输入后点确定或按回车。', rootRaw, false, v => api.postMessage({ type: 'setRoot', value: v }));
  const inp = $('ovInput');
  inp.oninput = () => { $('ovErr').textContent = ''; };
}
function openDirectModal(){
  ovOpen('直连落点目录 (directRoot)', '直连迁移（迁移当前项目到共享存储）的落点根目录，须在 ~/storage/shared 下（手机文件管理器里的「内部存储」）；默认 ~/storage/shared/Code。输入后点确定或按回车。', directRaw, false, v => api.postMessage({ type: 'setDirect', value: v, path: st.cwd }));
}
function render(s){
  st = { view: s.view || 'workspace', cwd: s.cwd };
  if (s.rootRaw) rootRaw = s.rootRaw;
  if (s.mirrorRaw) mirrorRaw = s.mirrorRaw;
  if (s.mirrorNow) mirrorNow = s.mirrorNow;
  if (s.projName !== undefined) projName = s.projName || '';
  if (s.appendProjectName !== undefined) appendProj = !!s.appendProjectName;
  if (s.directRaw) directRaw = s.directRaw;
  const ws = st.view !== 'browse';
  ['bNewProject','bNewFolder','bSetRoot','bMirror','bBrowse'].forEach(id => { $(id).style.display = ws ? '' : 'none'; });
  $('bBackWs').style.display = ws ? 'none' : '';
  const rs = $('roots'); rs.textContent = '';
  if (!ws) (s.roots || []).forEach(r => { const b = el('button', 'link', r.label); b.onclick = () => api.postMessage({ type: 'list', view: 'browse', path: r.path }); rs.appendChild(b); });
  const cb = $('crumb'); cb.textContent = '';
  (s.crumbs || []).forEach((c, i) => { const b = el('button', '', (i ? '› ' : '') + c.label); const t = c.path; b.onclick = () => api.postMessage({ type: 'list', view: st.view, path: t }); cb.appendChild(b); });
  const mirLine = ' 当前镜像目录：' + (s.mirrorNow || mirrorPreview(mirrorRaw)) + '（手机文件管理器 → 内部存储/…；点顶部「镜像目录」可改）。';
  $('note').textContent = ws
    ? '干净的工作区（' + (s.rootShort || '') + '）：只列项目文件夹。点名字进入下级，点「打开」把该项目作为工作区；顶部可新建项目 / 文件夹、改名、删除。新建 / 重命名 / 改目录 / 镜像目录都用面板内输入弹层：输入后点确定或按回车（手机软键盘的确定也能提交）。' + mirLine + ' 以后开项目就用左下角 📂 图标或自动打开，不必走「文件 → 打开文件夹…」手敲长路径。'
    : '浏览其他目录（只读）：可在家目录（沙箱）与内部存储（手机真实文件）之间切换，只能进入与「打开」为工作区，不能新建 / 改名 / 删除。' + mirLine;
  const tb = $('rows'); tb.textContent = '';
  const es = s.entries || (s.dirs || []).map(n => ({ name: n, path: s.cwd + '/' + n }));
  if (!es.length){ const tr = el('tr'); const td = el('td', 'empty', ws ? '还没有项目：点顶部「新建项目」开始（创建后会自动打开）' : '（无子文件夹）'); td.colSpan = 2; tr.appendChild(td); tb.appendChild(tr); return; }
  es.forEach(d => {
    const tr = el('tr'); const n = el('td', 'name', '📁 ' + d.name);
    n.onclick = () => api.postMessage({ type: 'list', view: st.view, path: d.path });
    const a = el('td');
    const go = el('button', 'link', '进入'); go.onclick = () => api.postMessage({ type: 'list', view: st.view, path: d.path });
    const op = el('button', 'link', '打开'); op.onclick = () => api.postMessage({ type: 'open', view: st.view, path: d.path });
    a.append(go, op);
    if (ws) {
      const rn = el('button', 'link', '重命名'); rn.onclick = () => ovOpen('重命名文件夹', '新名称（原名：' + d.name + '）。输入后点确定或按回车。', d.name, false, v => api.postMessage({ type: 'rename', view: st.view, path: d.path, name: v }));
      const dl = el('button', 'link', '删除'); dl.onclick = () => api.postMessage({ type: 'del', view: st.view, path: d.path });
      a.append(rn, dl);
    }
    tr.append(n, a); tb.appendChild(tr);
  });
}
window.addEventListener('message', e => { const m = e.data;
  if (m.type === 'pickState') render(m);
  else if (m.type === 'openMirror') openMirrorModal();
  else if (m.type === 'openDirect') openDirectModal();
  else if (m.type === 'openRoot') openRootModal();
  else if (m.type === 'confirm') ovConfirm('删除确认', m.msg, () => api.postMessage({ type: 'del', path: m.path, confirmed: true }));
  else if (m.type === 'ovClose') ovClose();
  else if (m.type === 'toast') toast(m.msg);
  else if (m.type === 'error') { if ($('ov').classList.contains('show')) ovErr(m.msg); else toast('⚠ ' + m.msg); }
});
$('bNewProject').onclick = () => { const at = st.cwd; ovOpen('新建项目', '输入项目文件夹名（创建后自动打开为工作区）。输入后点确定或按回车。', '', false, v => api.postMessage({ type: 'create', isProject: true, name: v, view: 'workspace', path: at })); };
$('bNewFolder').onclick = () => { const at = st.cwd; ovOpen('新建文件夹', '输入文件夹名（新建在当前目录，不打开）。输入后点确定或按回车。', '', false, v => api.postMessage({ type: 'create', isProject: false, name: v, view: 'workspace', path: at })); };
$('bMirror').onclick = openMirrorModal;
$('bBrowse').onclick = () => api.postMessage({ type: 'browse' });
$('bBackWs').onclick = () => api.postMessage({ type: 'list', view: 'workspace', path: '' });
$('bSetRoot').onclick = openRootModal;
$('bRefresh').onclick = () => api.postMessage({ type: 'list', view: st.view, path: st.cwd });
$('bCopy').onclick = () => api.postMessage({ type: 'copy', view: st.view, path: st.cwd });
api.postMessage({ type: 'ready' });
</script></body></html>`;
}
function openFolderPicker() {
  if (folderPanel) { folderPanel.reveal(); return; }
  folderPanel = vscode.window.createWebviewPanel('termuxFileBridgeFolder', '文件桥·工作区管理 · v' + EXT_VERSION, vscode.ViewColumn.One, { enableScripts: true, retainContextWhenHidden: true });
  folderPanel.webview.html = folderHtml(folderPanel.webview.cspSource);
  folderPanel.onDidDispose(() => { folderPanel = null; });
  folderPanel.webview.onDidReceiveMessage(async m => {
    const view = m.view === 'browse' ? 'browse' : 'workspace';
    const rootNow = () => wsRootAbs();
    const rootR = () => realResolve(rootNow());
    try {
      if (m.type === 'ready') {
        const issue0 = describeWsRootIssue(path.resolve(expandHome(wsRootSetting())));
        await ensureWorkspaceRoot();
        await postFolderState('workspace', rootNow());
        if (issue0) postFolder({ type: 'error', msg: `workspaceRoot 设置无效（${issue0}），已回退默认 ${DEFAULT_WS_ROOT}` });
        const pend = folderPendingModal; folderPendingModal = null;
        if (pend === 'root') postFolder({ type: 'openRoot' });
        else if (pend === 'mirror') postFolder({ type: 'openMirror' });
        else if (pend === 'direct') postFolder({ type: 'openDirect' });
        return;
      }
      if (m.type === 'list') {
        if (view === 'browse') {
          if (!m.path) return postFolderState('browse', path.resolve(os.homedir()));
          const p = guardBrowse(m.path); if (!p) return postFolder({ type: 'error', msg: '路径越界：浏览模式仅允许家目录与手机共享存储' });
          return postFolderState('browse', p);
        }
        if (!m.path) return postFolderState('workspace', rootR());
        const p = guardWorkspace(m.path); if (!p) return postFolder({ type: 'error', msg: '路径越界：只允许访问工作区目录内' });
        return postFolderState('workspace', p);
      }
      if (m.type === 'browse') { await postFolderState('browse', path.resolve(os.homedir())); return; }
      if (m.type === 'up') {
        if (view === 'browse') {
          const cur = m.path ? (guardBrowse(m.path) || path.resolve(os.homedir())) : path.resolve(os.homedir());
          const parent = path.dirname(cur);
          return postFolderState('browse', guardBrowse(parent) ? parent : cur);
        }
        const cur = (m.path && guardWorkspace(m.path)) || rootR();
        if (cur === rootR()) return postFolderState('workspace', cur);
        const parent = path.dirname(cur);
        return postFolderState('workspace', guardWorkspace(parent) ? parent : cur);
      }
      if (m.type === 'open') {
        const p = view === 'browse' ? guardBrowse(m.path) : guardWorkspace(m.path);
        if (!p) return postFolder({ type: 'error', msg: '路径越界' });
        const st = await stat(p); if (!st || !st.isDirectory()) return postFolder({ type: 'error', msg: '只能打开文件夹' });
        postFolder({ type: 'toast', msg: '正在打开：' + shortPath(p) });
        await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(p), false);
        return;
      }
      if (m.type === 'copy') {
        const p = view === 'browse' ? guardBrowse(m.path) : guardWorkspace(m.path); if (!p) return postFolder({ type: 'error', msg: '路径越界' });
        await vscode.env.clipboard.writeText(p); postFolder({ type: 'toast', msg: '完整路径已复制' }); return;
      }
      // 以下为写操作：仅工作区模式可做；浏览模式只读
      if (m.type === 'create' || m.type === 'newProject' || m.type === 'newFolder' || m.type === 'rename' || m.type === 'del' || m.type === 'setRoot' || m.type === 'setMirror' || m.type === 'setDirect') {
        if (view !== 'workspace') return postFolder({ type: 'error', msg: '浏览模式为只读：只能查看与打开；新建 / 改名 / 删除请点「返回工作区」' });
      }
      // v0.9.1：名称由 webview 自绘表单随消息带上来（m.name / m.value），扩展侧只校验执行，不再调用 QuickInput 原生输入框
      if (m.type === 'create' || m.type === 'newFolder' || m.type === 'newProject') {
        let dir;
        if (m.path) { dir = guardWorkspace(m.path); if (!dir) return postFolder({ type: 'error', msg: '路径越界：只允许在工作区目录内操作' }); }
        else dir = rootR();
        const isProject = m.type === 'newProject' || !!m.isProject;
        const clean = String(m.name === undefined || m.name === null ? '' : m.name).trim();
        if (!clean || !validEntryName(clean)) return postFolder({ type: 'error', msg: '名称不合法（不能为空、.、..、含 / \\ : * ? " < > | 或控制字符，或结尾是点/空格）' });
        const target = path.join(dir, clean);
        if (!guardWorkspace(target)) return postFolder({ type: 'error', msg: '路径越界' });
        if (fs.existsSync(target)) return postFolder({ type: 'error', msg: '同名项已存在：' + clean });
        await fsp.mkdir(target, { recursive: true });
        postFolder({ type: 'ovClose' });
        postFolder({ type: 'toast', msg: (isProject ? '已创建项目：' : '已新建文件夹：') + clean });
        if (isProject) { await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(target), false); return; }
        return postFolderState('workspace', dir);
      }
      if (m.type === 'rename') {
        const p = guardWorkspace(m.path); if (!p) return postFolder({ type: 'error', msg: '路径越界：只允许在工作区目录内操作' });
        if (p === rootR()) return postFolder({ type: 'error', msg: '工作区根目录不能在这里重命名（可用「修改工作区目录」）' });
        const clean = String(m.name === undefined || m.name === null ? '' : m.name).trim();
        if (!clean || !validEntryName(clean)) return postFolder({ type: 'error', msg: '名称不合法（不能为空、.、..、含 / \\ : * ? " < > | 或控制字符，或结尾是点/空格）' });
        const target = path.join(path.dirname(p), clean);
        if (target === p) return postFolder({ type: 'ovClose' });
        if (!guardWorkspace(target)) return postFolder({ type: 'error', msg: '路径越界' });
        if (fs.existsSync(target)) return postFolder({ type: 'error', msg: '同名项已存在：' + clean });
        await fsp.rename(p, target);
        postFolder({ type: 'ovClose' });
        postFolder({ type: 'toast', msg: '已重命名：' + clean });
        return postFolderState('workspace', path.dirname(p));
      }
      if (m.type === 'del') {
        const p = guardWorkspace(m.path); if (!p) return postFolder({ type: 'error', msg: '路径越界：只允许在工作区目录内操作' });
        if (p === rootR()) return postFolder({ type: 'error', msg: '不能删除工作区根目录' });
        const base = path.basename(p);
        // v0.9.3：删除确认改为工作区管理面板内自绘确认弹层
        if (m.confirmed !== true) return postFolder({ type: 'confirm', confirmType: 'del', path: m.path, msg: `删除「${base}」？其中的文件会一并删除，不可恢复。` });
        await fsp.rm(p, { recursive: true, force: true });
        postFolder({ type: 'toast', msg: '已删除：' + base });
        return postFolderState('workspace', path.dirname(p));
      }
      if (m.type === 'setRoot') {
        const r = await saveWorkspaceRoot(m.value);
        if (!r.ok) return postFolder({ type: 'error', msg: r.msg });
        postFolder({ type: 'ovClose' });
        postFolder({ type: 'toast', msg: '工作区目录已改为 ' + shortPath(r.abs) });
        return postFolderState('workspace', r.abs);
      }
      // v0.9.2：镜像目录 / 直连落点目录（面板内自绘弹层提交；校验失败回弹层内错误且不关弹层）
      if (m.type === 'setMirror') {
        const r = await saveMirrorRoot(m.value);
        if (!r.ok) return postFolder({ type: 'error', msg: r.msg });
        postFolder({ type: 'ovClose' });
        const cur = (m.path && guardWorkspace(m.path)) || rootR();
        await postFolderState('workspace', cur);
        return postFolder({ type: 'toast', msg: '镜像目录已改为 ' + shortPath(r.abs) + '（手机文件管理器 → 内部存储/…）' });
      }
      if (m.type === 'setDirect') {
        const r = await saveDirectRoot(m.value);
        if (!r.ok) return postFolder({ type: 'error', msg: r.msg });
        postFolder({ type: 'ovClose' });
        const cur = (m.path && guardWorkspace(m.path)) || rootR();
        await postFolderState('workspace', cur);
        return postFolder({ type: 'toast', msg: '直连落点目录已改为 ' + shortPath(r.abs) });
      }
    } catch (e) { postFolder({ type: 'error', msg: e.message }); }
  });
}
// v0.9.2/v0.9.3：设置菜单 / 命令入口 → 打开（或复用）工作区管理面板并直接弹出「工作区根目录」/「镜像目录」/「直连落点」弹层
function openFolderModalInPanel(kind) {
  const msgType = kind === 'root' ? 'openRoot' : (kind === 'direct' ? 'openDirect' : 'openMirror');
  if (folderPanel) { folderPanel.reveal(); folderPanel.webview.postMessage({ type: msgType }); return; }
  folderPendingModal = kind === 'root' ? 'root' : (kind === 'direct' ? 'direct' : 'mirror');
  openFolderPicker();
}

// ============================================================
// v0.12.0：旧版代理残留一次性清理（v0.11.0 曾写入 ~/.bashrc / ~/.zshrc 环境变量块、~/.termux-file-bridge/proxy、bin/mihomo）
// 仅在激活时执行：移除自己的标记块；只停 cmdline 确实指向 .termux-file-bridge/bin/mihomo 的进程；删除残留文件；绝不碰 ~/.claude/settings.json。
// ============================================================
const LEGACY_PROXY_BLOCK_START = '# >>> termux-file-bridge proxy >>>';
const LEGACY_PROXY_BLOCK_END = '# <<< termux-file-bridge proxy <<<';
const LEGACY_PROXY_CLEANUP_NOTIFIED_KEY = 'legacyProxyCleanupNotified_v012';
function stripLegacyProxyBlock(text) {
  const raw = String(text === undefined || text === null ? '' : text);
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);
  const out = [];
  let inBlock = false, removed = false;
  for (const line of lines) {
    const t = line.trim();
    if (!inBlock && t === LEGACY_PROXY_BLOCK_START) { inBlock = true; removed = true; continue; }
    if (inBlock) { if (t === LEGACY_PROXY_BLOCK_END) inBlock = false; continue; }
    out.push(line);
  }
  if (!removed) return { changed: false, text: raw };
  return { changed: true, text: out.join(eol) };
}
function readLegacyProxyPid(proxyDir) {
  try {
    const t = String(fs.readFileSync(path.join(proxyDir, 'mihomo.pid'), 'utf8')).trim();
    const n = parseInt(t, 10);
    if (isFinite(n) && n > 1) return n;
  } catch (e) {}
  try {
    const j = JSON.parse(fs.readFileSync(path.join(proxyDir, 'proxy.json'), 'utf8')) || {};
    const n = parseInt(j.pid, 10);
    if (isFinite(n) && n > 1) return n;
  } catch (e) {}
  return 0;
}
function isLegacyBridgeMihomoProcess(pid, binPath) {
  if (!pid || !isFinite(pid) || pid <= 1 || pid === process.pid) return false;
  try {
    const raw = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8');
    const cmd = raw.replace(/\0/g, ' ').trim();
    if (!cmd) return false;
    const marker = path.join('.termux-file-bridge', 'bin', 'mihomo');
    if (cmd.includes(marker)) return true;
    if (binPath && cmd.includes(binPath)) return true;
    return false;
  } catch (e) { return false; }
}
function cleanupLegacyProxyResidue(homeOpt) {
  const home = homeOpt || os.homedir();
  const root = path.join(home, '.termux-file-bridge');
  const proxyDir = path.join(root, 'proxy');
  const binDir = path.join(root, 'bin');
  const binPath = path.join(binDir, 'mihomo');
  const result = { changed: false, shellFiles: [], killed: [], removedDir: false, removedBin: false, errors: [] };
  for (const name of ['.bashrc', '.zshrc']) {
    const f = path.join(home, name);
    try {
      if (!fs.existsSync(f)) continue;
      const raw = fs.readFileSync(f, 'utf8');
      const r = stripLegacyProxyBlock(raw);
      if (r.changed) {
        fs.writeFileSync(f, r.text);
        result.shellFiles.push(f);
        result.changed = true;
      }
    } catch (e) { const m = '清理 ' + name + ' 旧版环境变量块失败：' + ((e && e.message) || e); result.errors.push(m); log(m); }
  }
  if (fs.existsSync(proxyDir)) {
    try {
      const pid = readLegacyProxyPid(proxyDir);
      if (pid && isLegacyBridgeMihomoProcess(pid, binPath)) {
        try { process.kill(pid, 'SIGTERM'); result.killed.push(pid); }
        catch (e) { if (!e || e.code !== 'ESRCH') { const m = '停止旧版内核进程失败（pid ' + pid + '）：' + ((e && e.message) || e); result.errors.push(m); log(m); } }
      }
    } catch (e) { const m = '读取旧版代理进程记录失败：' + ((e && e.message) || e); result.errors.push(m); log(m); }
    try { fs.rmSync(proxyDir, { recursive: true, force: true }); result.removedDir = true; result.changed = true; }
    catch (e) { const m = '删除旧版代理目录失败：' + ((e && e.message) || e); result.errors.push(m); log(m); }
  }
  if (fs.existsSync(binPath)) {
    try { fs.rmSync(binPath, { force: true }); result.removedBin = true; result.changed = true; }
    catch (e) { const m = '删除旧版内核文件失败：' + ((e && e.message) || e); result.errors.push(m); log(m); }
  }
  try { if (fs.existsSync(binDir) && fs.readdirSync(binDir).length === 0) fs.rmdirSync(binDir); } catch (e) {}
  if (result.changed) log('已清理旧版代理残留：' + JSON.stringify({ shellFiles: result.shellFiles.length, killed: result.killed, removedDir: result.removedDir, removedBin: result.removedBin, errors: result.errors.length }));
  return result;
}
// ============================================================
// v0.10.4：⚙ 设置页面（独立 Webview 面板，取代 QuickPick 菜单；每项改动先弹确认再写入）
// ============================================================
const SETTING_BOOL_LABELS = {
  twoWay: '双向同步',
  autoSync: '变更自动同步',
  syncOnStartup: '进入 VS Code 时自动校验并同步',
  autoOpenWorkspace: '启动时自动打开干净工作区',
  appendProjectName: '项目名子文件夹'
};
const SETTING_CONFLICT_LABELS = { newer: '修改时间较新者胜出', workspace: '工作区胜出', mirror: '镜像胜出' };
const SETTING_MODE_LABELS = { auto: '自动判断', mirror: '镜像到手机', direct: '直连（共享存储）' };

// ============================================================
// v0.12.3：快捷键（默认仅复制手机侧目录路径 Ctrl+Shift+C；其余命令默认无快捷键，可在设置页自定义）
// 只改 VS Code 用户 keybindings.json 里 command 为 termuxFileBridge.* 的条目，保留其它条目与注释原样。
// ============================================================
const KB_COMMANDS = [
  { command: 'termuxFileBridge.copyPhonePath', label: '复制手机侧目录路径', defaultKey: 'ctrl+shift+c' },
  { command: 'termuxFileBridge.syncNow', label: '立即同步' },
  { command: 'termuxFileBridge.openSettings', label: '打开设置' },
  { command: 'termuxFileBridge.openFolderPicker', label: '打开工作区管理' },
  { command: 'termuxFileBridge.openManager', label: '打开手机文件管理' },
  { command: 'termuxFileBridge.openGitPanel', label: '打开 Git 仓库面板' },
  { command: 'termuxFileBridge.openAiPanel', label: '打开 AI 模型切换' },
  { command: 'termuxFileBridge.openAiClaude', label: 'AI 模型切换 · Claude Code' },
  { command: 'termuxFileBridge.openAiCodex', label: 'AI 模型切换 · Codex' },
  { command: 'termuxFileBridge.openAiGemini', label: 'AI 模型切换 · Gemini CLI' },
  { command: 'termuxFileBridge.quickSwitchAi', label: 'AI 一键切换' },
  { command: 'termuxFileBridge.switchMode', label: '切换存储模式' },
  { command: 'termuxFileBridge.migrateToShared', label: '迁移到共享存储' },
  { command: 'termuxFileBridge.showSyncProgress', label: '查看同步记录/进度' },
  { command: 'termuxFileBridge.toggleAutoSync', label: '开关变更自动同步' },
  { command: 'termuxFileBridge.setWorkspaceRoot', label: '修改工作区目录' },
  { command: 'termuxFileBridge.setMirrorRoot', label: '修改镜像目录' }
];
const KB_DEFAULT_COMMAND = 'termuxFileBridge.copyPhonePath';
const KB_DEFAULT_KEY = 'ctrl+shift+c';
const KB_MOD_ALIASES = { ctrl: 'ctrl', control: 'ctrl', alt: 'alt', option: 'alt', shift: 'shift', meta: 'meta', cmd: 'meta', command: 'meta', super: 'meta', win: 'meta' };
const KB_KEY_ALIASES = { esc: 'escape', escape: 'escape', return: 'enter', enter: 'enter', spacebar: 'space', space: 'space', tab: 'tab', backspace: 'backspace', delete: 'delete', del: 'delete', insert: 'insert', ins: 'insert', home: 'home', end: 'end', pageup: 'pageup', pgup: 'pageup', pagedown: 'pagedown', pgdn: 'pagedown', up: 'up', arrowup: 'up', down: 'down', arrowdown: 'down', left: 'left', arrowleft: 'left', right: 'right', arrowright: 'right', plus: 'plus', minus: 'minus', equal: 'equal', comma: 'comma', period: 'period', slash: 'slash', backslash: 'backslash', semicolon: 'semicolon', quote: 'quote', backquote: 'backquote' };
function kbNormalizeKeyName(k) {
  const s = String(k === undefined || k === null ? '' : k).trim().toLowerCase();
  if (!s) return '';
  if (KB_KEY_ALIASES[s]) return KB_KEY_ALIASES[s];
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(s)) return s;
  if (s.length === 1) {
    if (/[a-z0-9]/.test(s)) return s;
    if (/[`\-=[\]\\;',./]/.test(s)) return s;
    return '';
  }
  return '';
}
function normalizeKeybindingKey(raw) {
  const s = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!s) return '';
  const parts = s.split('+').map(x => x.trim().toLowerCase()).filter(Boolean);
  if (parts.length < 2) return '';
  const mods = [];
  for (let i = 0; i < parts.length - 1; i++) {
    const m = KB_MOD_ALIASES[parts[i]];
    if (!m) return '';
    if (!mods.includes(m)) mods.push(m);
  }
  const key = kbNormalizeKeyName(parts[parts.length - 1]);
  if (!key || !mods.length) return '';
  const order = ['ctrl', 'alt', 'shift', 'meta'];
  return order.filter(m => mods.includes(m)).concat(key).join('+');
}
function validateKeybindingKey(raw) {
  const txt = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!txt) return { ok: false, msg: '需要包含 Ctrl/Alt/Shift 等修饰键，请按下组合键' };
  const norm = normalizeKeybindingKey(txt);
  if (!norm) return { ok: false, msg: '需要包含 Ctrl/Alt/Shift 等修饰键（如 Ctrl+Alt+K），不支持单独普通键或纯修饰键' };
  const parts = norm.split('+');
  const key = parts[parts.length - 1];
  // 单独 F 键没有修饰键已被上面拒绝；允许组合修饰键 + F 键
  return { ok: true, key: norm };
}
function displayKeybindingKey(raw) {
  const norm = normalizeKeybindingKey(raw);
  const src = norm || String(raw === undefined || raw === null ? '' : raw);
  if (!src) return '';
  return src.split('+').filter(Boolean).map(p => {
    if (p === 'ctrl') return 'Ctrl';
    if (p === 'alt') return 'Alt';
    if (p === 'shift') return 'Shift';
    if (p === 'meta') return 'Meta';
    if (p === 'up') return 'Up';
    if (p === 'down') return 'Down';
    if (p === 'left') return 'Left';
    if (p === 'right') return 'Right';
    return p.length === 1 ? p.toUpperCase() : p.charAt(0).toUpperCase() + p.slice(1);
  }).join('+');
}
function stripJsoncCommentsAndBom(raw) {
  let s = String(raw === undefined || raw === null ? '' : raw);
  if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
  let out = '', i = 0, inStr = false, esc = false;
  while (i < s.length) {
    const c = s[i], n = s[i + 1];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      i++; continue;
    }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === '/' && n === '/') {
      out += '  '; i += 2;
      while (i < s.length && s[i] !== '\n' && s[i] !== '\r') { out += ' '; i++; }
      continue;
    }
    if (c === '/' && n === '*') {
      out += '  '; i += 2;
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) { out += (s[i] === '\n' || s[i] === '\r') ? s[i] : ' '; i++; }
      if (i < s.length) { out += '  '; i += 2; }
      continue;
    }
    out += c; i++;
  }
  return out;
}
function stripJsoncTrailingCommas(clean) {
  let out = '', inStr = false, esc = false;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === ',') {
      let j = i + 1; while (j < clean.length && /\s/.test(clean[j])) j++;
      if (clean[j] === '}' || clean[j] === ']') { out += ' '; continue; }
    }
    out += c;
  }
  return out;
}
function parseJsonc(text) {
  const cleaned = stripJsoncTrailingCommas(stripJsoncCommentsAndBom(text));
  if (!cleaned.trim()) return [];
  try { return JSON.parse(cleaned); }
  catch (e) { throw new Error('keybindings.json 解析失败：' + ((e && e.message) || e) + '。未修改原文件'); }
}
function skipJsoncValue(s, i) {
  const c = s[i];
  if (c === '"') {
    i++;
    while (i < s.length) {
      if (s[i] === '\\') { i += 2; continue; }
      if (s[i] === '"') return i + 1;
      i++;
    }
    return i;
  }
  if (c === '{' || c === '[') {
    let depth = 0, inStr = false, esc = false;
    for (; i < s.length; i++) {
      const ch = s[i];
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') { depth--; if (depth === 0) return i + 1; }
    }
    return i;
  }
  while (i < s.length && !/[\s,\]]/.test(s[i])) i++;
  return i;
}
function jsoncArrayInfo(textNoBom) {
  // scan 把注释替换为等长空格但保留尾逗号（用于准确定位条目及其后逗号范围）；
  // clean 再把尾逗号替换为空格用于 JSON 合法性校验。
  const scan = stripJsoncCommentsAndBom(textNoBom);
  const clean = stripJsoncTrailingCommas(scan);
  let parsed;
  try { parsed = JSON.parse(clean); }
  catch (e) { throw new Error('keybindings.json 解析失败：' + ((e && e.message) || e) + '。未修改原文件'); }
  if (!Array.isArray(parsed)) throw new Error('keybindings.json 格式无效：顶层必须是数组。未修改原文件');
  let i = 0;
  while (i < scan.length && /\s/.test(scan[i])) i++;
  if (scan[i] !== '[') throw new Error('keybindings.json 格式无效：顶层必须是数组。未修改原文件');
  const open = i; i++;
  const elements = []; let close = -1;
  while (i < scan.length) {
    while (i < scan.length && /\s/.test(scan[i])) i++;
    if (scan[i] === ']') { close = i; break; }
    const start = i;
    const end = skipJsoncValue(scan, i);
    if (end <= start) throw new Error('keybindings.json 解析失败：数组条目格式异常。未修改原文件');
    let value;
    try { value = JSON.parse(stripJsoncTrailingCommas(scan.slice(start, end))); } catch (e) { throw new Error('keybindings.json 解析失败：' + ((e && e.message) || e) + '。未修改原文件'); }
    i = end;
    while (i < scan.length && /\s/.test(scan[i])) i++;
    let comma = -1;
    if (scan[i] === ',') { comma = i; i++; }
    elements.push({ start, end, comma, value });
    if (comma < 0) {
      while (i < scan.length && /\s/.test(scan[i])) i++;
      if (scan[i] === ']') { close = i; break; }
      throw new Error('keybindings.json 解析失败：缺少逗号或右方括号。未修改原文件');
    }
  }
  if (close < 0) throw new Error('keybindings.json 解析失败：缺少右方括号。未修改原文件');
  return { clean, open, close, elements };
}
function kbEntryInfo(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v) || typeof v.command !== 'string') return null;
  const neg = v.command.startsWith('-');
  const cmd = neg ? v.command.slice(1) : v.command;
  return { cmd, neg, isBridge: cmd.startsWith('termuxFileBridge.'), isTermux: cmd.startsWith('termuxFileBridge.') };
}
function kbFormatEntry(o) {
  return '{ ' + Object.keys(o).map(k => JSON.stringify(k) + ': ' + JSON.stringify(o[k])).join(', ') + ' }';
}
function updateKeybindingsText(raw, action) {
  const orig = String(raw === undefined || raw === null ? '' : raw);
  const hasBom = orig.charCodeAt(0) === 0xFEFF;
  let text = hasBom ? orig.slice(1) : orig;
  if (!stripJsoncCommentsAndBom(text).trim()) {
    text = (text.trim() ? text.replace(/\s*$/, '\n') : '') + '[]\n';
  }
  const info = jsoncArrayInfo(text);
  const act = action || {};
  let additions = [];
  const removeFlags = info.elements.map(el => {
    const ei = kbEntryInfo(el.value);
    if (!ei || !ei.isBridge) return false;
    if (act.type === 'resetAll') return true;
    if (act.type === 'clear' || act.type === 'set') return ei.cmd === act.command;
    return false;
  });
  if (act.type === 'set') {
    const v = validateKeybindingKey(act.key);
    if (!v.ok) return { ok: false, msg: v.msg };
    const cmd = String(act.command || '');
    const def = KB_COMMANDS.find(c => c.command === cmd);
    if (!def) return { ok: false, msg: '未知的文件桥命令：' + cmd };
    const key = v.key;
    if (cmd === KB_DEFAULT_COMMAND && key === KB_DEFAULT_KEY) {
      // 设回默认组合：清除所有用户条目（包括负命令），恢复默认键
    } else {
      additions.push({ key: key, command: cmd });
      if (cmd === KB_DEFAULT_COMMAND) additions.push({ key: KB_DEFAULT_KEY, command: '-' + KB_DEFAULT_COMMAND });
    }
  }
  // 删除目标条目（以及其后随逗号，保持 JSONC 合法；最后一条无逗号时保留前一条的尾逗号，JSONC 允许尾逗号）
  const ranges = [];
  for (let idx = 0; idx < info.elements.length; idx++) {
    if (!removeFlags[idx]) continue;
    const el = info.elements[idx];
    if (el.comma >= 0) ranges.push([el.start, el.comma + 1]);
    else ranges.push([el.start, el.end]);
  }
  let out = text;
  ranges.sort((a, b) => b[0] - a[0]).forEach(r => { out = out.slice(0, r[0]) + out.slice(r[1]); });
  const changedByRemoval = ranges.length > 0;
  let changed = changedByRemoval;
  if (additions.length) {
    const info2 = jsoncArrayInfo(out);
    const close = info2.close;
    const before = out.slice(0, close).replace(/\s+$/, '');
    const after = out.slice(close);
    const hasEls = info2.elements.length > 0;
    const lastCh = before[before.length - 1];
    const needComma = hasEls && lastCh !== ',';
    const lines = additions.map(a => '  ' + kbFormatEntry(a)).join(',\n');
    out = before + (needComma ? '\n,' : '') + '\n' + lines + '\n' + after;
    changed = true;
  }
  if (!changed) return { ok: true, changed: false, text: orig, entries: [] };
  // 写入前自检：新内容必须能解析为数组
  let check;
  try { check = JSON.parse(stripJsoncTrailingCommas(stripJsoncCommentsAndBom(out))); } catch (e) { throw new Error('keybindings.json 更新后校验失败：' + ((e && e.message) || e) + '。未修改原文件'); }
  if (!Array.isArray(check)) throw new Error('keybindings.json 更新后校验失败：顶层不是数组。未修改原文件');
  return { ok: true, changed: true, text: (hasBom ? '\uFEFF' : '') + out, entries: check };
}
function resolveKeybindingsPath(globalStorageFsPath, home) {
  if (globalStorageFsPath) {
    // globalStorageUri = <User>/globalStorage/<extId> → 上两级即 User 目录
    return path.join(path.dirname(path.dirname(String(globalStorageFsPath))), 'keybindings.json');
  }
  return path.join(home || os.homedir(), '.local', 'share', 'code-server', 'User', 'keybindings.json');
}
function userKeybindingsFile() {
  let g = '';
  try {
    if (context && context.globalStorageUri) g = context.globalStorageUri.fsPath || context.globalStorageUri.path || '';
  } catch (e) {}
  return resolveKeybindingsPath(g, os.homedir());
}
function readUserKeybindings() {
  const file = userKeybindingsFile();
  let raw = '', exists = false;
  try {
    if (fs.existsSync(file)) { exists = true; raw = fs.readFileSync(file, 'utf8'); }
  } catch (e) { return { ok: false, file, raw: '', entries: [], error: '读取 keybindings.json 失败：' + ((e && e.message) || e) }; }
  if (!exists || !raw.trim()) return { ok: true, file, raw, entries: [], exists };
  try {
    const parsed = parseJsonc(raw);
    if (!Array.isArray(parsed)) return { ok: false, file, raw, entries: [], error: 'keybindings.json 格式无效：顶层必须是数组。未修改原文件' };
    return { ok: true, file, raw, entries: parsed, exists };
  } catch (e) {
    return { ok: false, file, raw, entries: [], error: (e && e.message) || String(e) };
  }
}
function kbEffectiveMap(entries) {
  const positives = {}, negatives = {};
  (entries || []).forEach(v => {
    const ei = kbEntryInfo(v);
    if (!ei || !ei.isBridge || typeof v.key !== 'string') return;
    const key = String(v.key).trim();
    if (!key) return;
    const norm = normalizeKeybindingKey(key) || key.toLowerCase();
    if (ei.neg) { if (!negatives[ei.cmd]) negatives[ei.cmd] = []; negatives[ei.cmd].push(norm); }
    else { positives[ei.cmd] = norm; } // 后出现的用户自定义条目生效
  });
  const map = {};
  KB_COMMANDS.forEach(def => {
    const pos = positives[def.command] || '';
    const negs = negatives[def.command] || [];
    const defNorm = def.defaultKey || '';
    const customKey = (pos && (!defNorm || pos !== defNorm)) ? pos : '';
    if (customKey) {
      map[def.command] = { key: customKey, display: displayKeybindingKey(customKey), isDefault: false, state: 'custom', hasPositive: true, hasNegative: negs.length > 0 };
    } else if (defNorm && !negs.includes(defNorm)) {
      map[def.command] = { key: defNorm, display: displayKeybindingKey(defNorm) + '（默认）', isDefault: true, state: 'default', hasPositive: false, hasNegative: false };
    } else {
      map[def.command] = { key: '', display: '未设置', isDefault: false, state: 'unset', hasPositive: false, hasNegative: negs.length > 0 };
    }
  });
  return map;
}
function kbGetState() {
  const r = readUserKeybindings();
  if (!r.ok) {
    return { file: r.file, error: r.error, items: KB_COMMANDS.map(def => ({ command: def.command, label: def.label, key: def.defaultKey || '', display: def.defaultKey ? displayKeybindingKey(def.defaultKey) + '（默认）' : '未设置', isDefault: !!def.defaultKey, state: def.defaultKey ? 'default' : 'unset' })) };
  }
  const map = kbEffectiveMap(r.entries);
  return {
    file: r.file,
    error: '',
    items: KB_COMMANDS.map(def => Object.assign({ command: def.command, label: def.label }, map[def.command] || { key: '', display: '未设置', isDefault: false, state: 'unset' }))
  };
}
function kbFindBridgeConflict(command, normKey) {
  const r = readUserKeybindings();
  if (!r.ok) return '';
  const map = kbEffectiveMap(r.entries);
  for (const def of KB_COMMANDS) {
    if (def.command === command) continue;
    const m = map[def.command];
    if (m && m.key && normalizeKeybindingKey(m.key) === normKey) return def.label || def.command;
  }
  return '';
}
function writeFileAtomicSync(file, content) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) {}
    throw e;
  }
}
function applyKeybindingAction(action) {
  const act = action || {};
  const r = readUserKeybindings();
  if (!r.ok) return { ok: false, msg: r.error };
  if (act.type === 'set') {
    const v = validateKeybindingKey(act.key);
    if (!v.ok) return { ok: false, msg: v.msg };
    const cmd = String(act.command || '');
    const def = KB_COMMANDS.find(c => c.command === cmd);
    if (!def) return { ok: false, msg: '未知的文件桥命令：' + cmd };
    const conflict = kbFindBridgeConflict(cmd, v.key);
    if (conflict) return { ok: false, msg: '快捷键 ' + displayKeybindingKey(v.key) + ' 已被「' + conflict + '」占用，请换一个组合键' };
  }
  let res;
  try { res = updateKeybindingsText(r.raw, act); }
  catch (e) { return { ok: false, msg: (e && e.message) || String(e) }; }
  if (!res.ok) return res;
  if (!res.changed) {
    const msg = act.type === 'resetAll' ? '已恢复默认快捷键' : act.type === 'clear' ? '已清除快捷键' : '快捷键已保存';
    return { ok: true, changed: false, msg };
  }
  try { writeFileAtomicSync(r.file, res.text); }
  catch (e) { return { ok: false, msg: '写入 keybindings.json 失败：' + ((e && e.message) || e) }; }
  if (act.type === 'resetAll') return { ok: true, changed: true, msg: '已恢复默认快捷键' };
  if (act.type === 'clear') {
    const def = KB_COMMANDS.find(c => c.command === act.command);
    const back = def && def.defaultKey ? ('恢复默认 ' + displayKeybindingKey(def.defaultKey)) : '已清除快捷键';
    return { ok: true, changed: true, msg: back };
  }
  const def = KB_COMMANDS.find(c => c.command === act.command);
  return { ok: true, changed: true, msg: '已保存快捷键：' + (def ? def.label : act.command) + ' → ' + displayKeybindingKey(act.key) };
}

async function settingsState() {
  const c = cfg();
  const wsRaw = wsRootSetting();
  let wsAbs = path.resolve(expandHome(DEFAULT_WS_ROOT));
  try { wsAbs = wsRootAbs(); } catch (e) {}
  const mirRaw = mirrorRootRaw();
  let mirBase = path.resolve(expandHomePath(DEFAULT_MIRROR_ROOT));
  try { mirBase = mirrorRootAbs(); } catch (e) {}
  let mirNow = mirBase; try { mirNow = mirrorDir(); } catch (e) {}
  const dirRaw = String(c.get('directRoot', '~/storage/shared/Code') || '~/storage/shared/Code');
  let dirAbs = dirRaw; try { dirAbs = path.resolve(expandHomePath(dirRaw)); } catch (e) {}
  const curRoot = wsRoot();
  const ls = lastSync();
  return {
    version: EXT_VERSION,
    wsRootRaw: wsRaw,
    wsRootShort: shortPath(wsAbs),
    currentWorkspace: curRoot ? shortPath(curRoot) : '',
    hasWorkspace: !!curRoot,
    autoOpenWorkspace: !!c.get('autoOpenWorkspace', true),
    mirrorRaw: mirRaw,
    mirrorShort: shortPath(mirNow),
    mirrorBaseShort: shortPath(mirBase),
    appendProjectName: !!c.get('appendProjectName', true),
    directRaw: dirRaw,
    directShort: shortPath(dirAbs),
    twoWay: twoWayOn(),
    autoSync: autoSync(),
    syncOnStartup: !!c.get('syncOnStartup', true),
    conflictPolicy: conflictPolicy(),
    pollMs: pollMs(),
    exclude: excludes(),
    mode: String(c.get('mode', 'auto') || 'auto'),
    modeEffective: mode(),
    modeOverride: context.workspaceState.get('modeOverride') || '',
    syncing: !!syncing,
    lastSync: ls ? new Date(ls).toLocaleString() : '从未',
    syncMessage: syncProgress && syncProgress.message ? syncProgress.message : '',
    keybindings: kbGetState(),
    ai: await aiSettingsSummaries()
  };
}

async function applySettingChange(key, value) {
  const c = cfg();
  if (Object.prototype.hasOwnProperty.call(SETTING_BOOL_LABELS, key)) {
    const val = value === true || value === 'true';
    try {
      if (key === 'autoSync') await context.workspaceState.update('autoSync', undefined);
      await c.update(key, val, vscode.ConfigurationTarget.Global);
    } catch (e) { return { ok: false, msg: '保存设置失败：' + ((e && e.message) || e) }; }
    if (key === 'autoSync' || key === 'twoWay') { try { startMirrorPolling(); } catch (e) {} renderStatus(); }
    else if (key === 'appendProjectName' || key === 'mode' || key === 'autoOpenWorkspace') renderStatus();
    return { ok: true, msg: '已' + (val ? '开启' : '关闭') + ' ' + SETTING_BOOL_LABELS[key], key, value: val };
  }
  if (key === 'conflictPolicy') {
    const val = String(value === undefined || value === null ? '' : value);
    if (!SETTING_CONFLICT_LABELS[val]) return { ok: false, msg: '冲突策略只能是 newer / workspace / mirror' };
    try { await c.update(key, val, vscode.ConfigurationTarget.Global); }
    catch (e) { return { ok: false, msg: '保存设置失败：' + ((e && e.message) || e) }; }
    return { ok: true, msg: '已保存 冲突策略：' + SETTING_CONFLICT_LABELS[val], key, value: val };
  }
  if (key === 'mode') {
    const val = String(value === undefined || value === null ? '' : value);
    if (!SETTING_MODE_LABELS[val]) return { ok: false, msg: '存储模式只能是 auto / mirror / direct' };
    try {
      // 设置页面以全局设置为准，清掉旧的工作区模式覆盖
      await context.workspaceState.update('modeOverride', undefined);
      await c.update(key, val, vscode.ConfigurationTarget.Global);
    } catch (e) { return { ok: false, msg: '保存设置失败：' + ((e && e.message) || e) }; }
    renderStatus();
    return { ok: true, msg: '已保存 存储模式：' + SETTING_MODE_LABELS[val], key, value: val };
  }
  return { ok: false, msg: '未知设置项：' + key };
}

function settingsPanelHtml(cspSource) {
  const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src ${cspSource} 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
 body{font-family:var(--vscode-font-family);color:var(--vscode-editor-foreground);background:var(--vscode-editor-background);margin:0;padding:10px 12px 28px;font-size:13px;line-height:1.5}
 *{box-sizing:border-box}
 #top{display:flex;align-items:center;gap:8px;flex-wrap:wrap;position:sticky;top:0;background:var(--vscode-editor-background);padding:8px 0 10px;z-index:3;border-bottom:1px solid var(--vscode-panel-border);margin-bottom:12px}
 .title{font-size:16px;font-weight:700;margin-right:auto;min-width:0;flex:1 1 140px;overflow-wrap:anywhere;line-height:1.35}
 button{font-family:inherit;font-size:13px;min-height:40px;max-width:100%;padding:0 14px;border-radius:8px;border:1px solid var(--vscode-panel-border);background:var(--vscode-button-secondaryBackground,var(--vscode-button-background));color:var(--vscode-button-secondaryForeground,var(--vscode-button-foreground));cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;transition:background .12s,border-color .12s,opacity .12s}
 button:hover{background:var(--vscode-button-secondaryHoverBackground,var(--vscode-button-hoverBackground))}
 button:focus-visible{outline:2px solid var(--vscode-focusBorder,#0e639c);outline-offset:2px}
 button:disabled{opacity:.5;cursor:not-allowed}
 button.primary{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border-color:transparent;font-weight:600}
 button.primary:hover{background:var(--vscode-button-hoverBackground)}
 #bSetRefresh{min-height:40px;padding:0 12px;font-size:13px}
 .setSection{border:1px solid var(--vscode-panel-border);border-radius:10px;padding:12px;margin:0 0 12px;background:var(--vscode-editorWidget-background,rgba(127,127,127,.06))}
 .setSection h3{margin:0 0 10px;font-size:14px;font-weight:700;letter-spacing:.01em}
 .setItem{display:flex;align-items:center;gap:12px;padding:10px 12px;margin:8px 0;border:1px solid var(--vscode-panel-border);border-radius:10px;cursor:pointer;min-height:52px;background:var(--vscode-editor-background);transition:border-color .12s,background .12s}
 .setItem:hover{border-color:var(--vscode-focusBorder,var(--vscode-panel-border))}
 .setItem:active{background:var(--vscode-list-activeSelectionBackground)}
 .setItem input[type=checkbox]{-webkit-appearance:none;appearance:none;width:44px;height:26px;margin:0;flex:0 0 44px;border-radius:999px;border:1px solid var(--vscode-panel-border);background:var(--vscode-input-background,rgba(127,127,127,.25));position:relative;cursor:pointer;outline:none;transition:background .15s,border-color .15s}
 .setItem input[type=checkbox]::after{content:'';position:absolute;top:2px;left:2px;width:20px;height:20px;border-radius:50%;background:var(--vscode-foreground);opacity:.7;transition:transform .15s,opacity .15s,background .15s}
 .setItem input[type=checkbox]:checked{background:var(--vscode-button-background);border-color:var(--vscode-button-background)}
 .setItem input[type=checkbox]:checked::after{transform:translateX(18px);background:var(--vscode-button-foreground);opacity:1}
 .setItem input[type=checkbox]:focus-visible{box-shadow:0 0 0 2px var(--vscode-focusBorder,#0e639c)}
 .setItemTxt{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
 .setItemTxt b{font-size:14px;font-weight:600;line-height:1.35}
 .setItemTxt small{font-size:12px;opacity:.66;line-height:1.4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
 .setSub{margin:12px 0 6px;font-size:12px;font-weight:600;opacity:.72}
 .setRadios{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(170px,100%),1fr));gap:8px}
 .setRadio{min-width:0;display:flex;align-items:flex-start;gap:8px;padding:10px 11px;border:1px solid var(--vscode-panel-border);border-radius:10px;cursor:pointer;min-height:52px;background:var(--vscode-editor-background);transition:border-color .12s,background .12s}
 .setRadio:hover{border-color:var(--vscode-focusBorder,var(--vscode-panel-border))}
 .setRadio.on{border-color:var(--vscode-button-background);background:var(--vscode-list-activeSelectionBackground,rgba(14,99,156,.12));box-shadow:inset 0 0 0 1px var(--vscode-button-background)}
 .setRadio input[type=radio]{-webkit-appearance:none;appearance:none;width:18px;height:18px;margin:2px 0 0;flex:0 0 18px;border-radius:50%;border:1px solid var(--vscode-panel-border);background:transparent;position:relative;cursor:pointer;outline:none}
 .setRadio input[type=radio]:focus-visible{box-shadow:0 0 0 2px var(--vscode-focusBorder,#0e639c)}
 .setRadio.on input[type=radio]{border-color:var(--vscode-button-background);background:var(--vscode-button-background)}
 .setRadio.on input[type=radio]::after{content:'';position:absolute;left:5px;top:5px;width:6px;height:6px;border-radius:50%;background:var(--vscode-button-foreground)}
 .setRadio>span{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
 .setRadio b{font-size:13px;font-weight:600;line-height:1.35;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
 .setRadio small{opacity:.66;font-size:12px;line-height:1.4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
 .setPath{display:flex;align-items:center;gap:10px;padding:10px 0;border-bottom:1px dashed var(--vscode-panel-border);flex-wrap:wrap}
 .setPath.last{border-bottom:none;padding-bottom:2px}
 .setPathInfo{flex:1 1 180px;min-width:0}
 .setPathLabel{display:block;font-size:12px;opacity:.62;margin-bottom:2px}
 .setPathTxt{font-size:12px;opacity:.9;word-break:break-all;line-height:1.45}
 .setPath .setBtn{flex:0 0 auto;min-height:40px;padding:0 14px;font-weight:500}
 .setBtns{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0 0}
 .setBtns .setBtn{flex:1 1 96px;min-width:0;padding:0 10px}
 .setBtn{min-height:42px;padding:0 16px;font-size:13px;font-weight:600}
 .setBtn.primary{min-width:120px}
 #setSyncInfo{font-size:12px;opacity:.68;margin:8px 0 0}
 #vModeEff{font-size:12px;opacity:.68;margin:8px 0 0;line-height:1.45}
 .setInfo{font-size:12px;opacity:.9;margin:6px 0;line-height:1.55;word-break:break-all}
 .setInfo.ok{color:var(--vscode-testing-iconPassed,#3fb950);opacity:1}
 .setInfo.bad{color:var(--vscode-errorForeground,#f48771);opacity:1}
 .setInfo.busy{opacity:.8}
 .aiEntries{display:flex;flex-direction:column;gap:8px}
 .aiCard{display:flex;align-items:center;gap:10px;width:100%;min-height:58px;padding:10px 12px;border:1px solid var(--vscode-panel-border);border-radius:10px;background:var(--vscode-editor-background);color:var(--vscode-editor-foreground);text-align:left;font:inherit;cursor:pointer;white-space:normal;transition:border-color .12s,background .12s}
 .aiCard:hover{background:var(--vscode-list-hoverBackground,var(--vscode-editor-background));border-color:var(--vscode-focusBorder,var(--vscode-panel-border))}
 .aiCard:active{background:var(--vscode-list-activeSelectionBackground)}
 .aiEntryInfo{display:flex;flex-direction:column;gap:3px;flex:1;min-width:0}
 .aiEntryInfo b{font-size:14px;font-weight:600;line-height:1.3}
 .aiSummary{font-size:12px;opacity:.68;line-height:1.4;word-break:break-all}
 .aiGo{flex:0 0 auto;font-size:12px;font-weight:600;color:var(--vscode-textLink-foreground);white-space:nowrap}
 .kbList{display:flex;flex-direction:column;gap:8px}
 .kbItem{display:flex;align-items:center;gap:10px;padding:9px 11px;border:1px solid var(--vscode-panel-border);border-radius:10px;background:var(--vscode-editor-background);flex-wrap:wrap}
 .kbInfo{flex:1 1 160px;min-width:0;display:flex;flex-direction:column;gap:2px}
 .kbInfo b{font-size:13px;font-weight:600;line-height:1.35;overflow-wrap:anywhere}
 .kbVal{font-size:12px;line-height:1.4;word-break:break-all;font-family:var(--vscode-editor-font-family,monospace);opacity:.72}
 .kbVal.kbCustom{color:var(--vscode-textLink-foreground);opacity:1}
 .kbVal.kbNone{opacity:.55}
 .kbItem .kbSetBtn{flex:0 0 auto;min-height:40px;padding:0 14px;font-weight:500}
 .kbFileErr{color:var(--vscode-errorForeground,#f48771);font-size:12px;margin:2px 0 8px;line-height:1.5;word-break:break-all}
 #kbOv{position:fixed;left:0;right:0;top:0;bottom:0;background:rgba(0,0,0,.35);display:none;align-items:flex-start;justify-content:center;z-index:110;padding:8px;overflow:auto}
 #kbOv.show{display:flex}
 #kbBox{box-sizing:border-box;background:var(--vscode-editorWidget-background,#252526);color:var(--vscode-editor-foreground);border:1px solid var(--vscode-widget-border,var(--vscode-panel-border));border-radius:10px;padding:12px;width:min(100%,460px);max-height:calc(100vh - 16px);max-height:calc(100dvh - 16px);box-shadow:0 2px 12px rgba(0,0,0,.45);margin-top:4px;display:flex;flex-direction:column;overflow:hidden}
 #kbTitle{font-weight:700;font-size:14px;margin-bottom:6px;word-break:break-all}
 #kbCur{font-size:12px;opacity:.75;margin-bottom:8px;line-height:1.45;word-break:break-all}
 #kbRecord{border:1px dashed var(--vscode-focusBorder,#0e639c);border-radius:10px;padding:16px 10px;text-align:center;cursor:pointer;outline:none;user-select:none;-webkit-user-select:none;background:var(--vscode-input-background,rgba(127,127,127,.12));font-size:16px;font-weight:600;min-height:56px;display:flex;align-items:center;justify-content:center;word-break:break-all}
 #kbRecord:focus{border-style:solid;box-shadow:0 0 0 2px var(--vscode-focusBorder,#0e639c)}
 #kbHint{font-size:12px;opacity:.7;margin:8px 0 0;line-height:1.5;word-break:break-all}
 #kbHint.warn{color:var(--vscode-editorWarning-foreground,#cca700);opacity:1}
 #kbErr{color:var(--vscode-errorForeground,#f48771);font-size:12px;min-height:16px;margin-top:6px;line-height:1.45;white-space:pre-wrap;word-break:break-all}
 #kbBtns{display:flex;gap:8px;justify-content:flex-end;margin-top:10px;flex-wrap:wrap}
 #kbBtns button{min-height:42px}
 @media (max-width:420px){body{padding:8px 8px 24px}.setSection{padding:10px}.setItem{padding:9px 10px;gap:10px}.setRadios{grid-template-columns:1fr}.setBtns .setBtn{flex:1 1 calc(50% - 4px)}.setPath{gap:8px}.kbItem{padding:9px 10px}.kbItem .kbSetBtn{flex:1 1 100%}}{body{padding:8px 8px 24px}.setSection{padding:10px}.setItem{padding:9px 10px;gap:10px}.setRadios{grid-template-columns:1fr}.setBtns .setBtn{flex:1 1 calc(50% - 4px)}.setPath{gap:8px}}
 #toast{position:fixed;bottom:14px;left:50%;transform:translateX(-50%);background:var(--vscode-notifications-background);color:var(--vscode-notifications-foreground);border:1px solid var(--vscode-notifications-border);padding:8px 14px;border-radius:6px;display:none;max-width:86%;z-index:120}
${OV_CSS}
</style></head><body>
<div id="top"><span class="title">⚙ 文件桥·设置 · v${EXT_VERSION}</span><button id="bSetRefresh" type="button">刷新</button></div>

<div class="setSection" id="secSync">
 <h3>同步</h3>
 <label class="setItem" for="tTwoWay"><input type="checkbox" id="tTwoWay"><span class="setItemTxt"><b>双向同步</b><small>工作区 ↔ 手机镜像</small></span></label>
 <label class="setItem" for="tAutoSync"><input type="checkbox" id="tAutoSync"><span class="setItemTxt"><b>变更自动同步</b><small>关 = 仅手动同步</small></span></label>
 <label class="setItem" for="tSyncOnStartup"><input type="checkbox" id="tSyncOnStartup"><span class="setItemTxt"><b>自动校验并同步</b><small>进 VS Code 自动同步一次</small></span></label>
 <div class="setSub">冲突策略</div>
 <div class="setRadios">
  <label class="setRadio"><input type="radio" name="conflictPolicy" value="newer"><span><b>修改时间较新者胜出</b><small>默认 · 较新一方胜出，败方备份</small></span></label>
  <label class="setRadio"><input type="radio" name="conflictPolicy" value="workspace"><span><b>工作区胜出</b><small>以工作区为准，败方备份</small></span></label>
  <label class="setRadio"><input type="radio" name="conflictPolicy" value="mirror"><span><b>镜像胜出</b><small>以手机镜像为准，败方备份</small></span></label>
 </div>
 <div class="setBtns"><button id="bSetSyncNow" class="setBtn primary" type="button">立即同步</button><button id="bSetSyncPanel" class="setBtn" type="button">同步记录</button></div>
 <div id="setSyncInfo"></div>
</div>

<div class="setSection" id="secWork">
 <h3>工作区与目录</h3>
 <div class="setPath"><div class="setPathInfo"><span class="setPathLabel">工作区目录</span><div id="vWsRoot" class="setPathTxt"></div></div><button id="bModWs" class="setBtn" type="button">修改</button></div>
 <label class="setItem" for="tAutoOpenWorkspace"><input type="checkbox" id="tAutoOpenWorkspace"><span class="setItemTxt"><b>自动打开工作区</b><small>无文件夹时自动打开工作区</small></span></label>
 <div class="setPath"><div class="setPathInfo"><span class="setPathLabel">镜像目录</span><div id="vMirrorRoot" class="setPathTxt"></div></div><button id="bModMirror" class="setBtn" type="button">修改</button></div>
 <label class="setItem" for="tAppendProjectName"><input type="checkbox" id="tAppendProjectName"><span class="setItemTxt"><b>项目名子文件夹</b><small>镜像落到 &lt;项目名&gt;/ 子目录</small></span></label>
 <div class="setPath last"><div class="setPathInfo"><span class="setPathLabel">直连目录</span><div id="vDirectRoot" class="setPathTxt"></div></div><button id="bModDirect" class="setBtn" type="button">修改</button></div>
 <div class="setSub">存储模式</div>
 <div class="setRadios">
  <label class="setRadio"><input type="radio" name="mode" value="auto"><span><b>自动判断</b><small>共享存储直连，否则镜像</small></span></label>
  <label class="setRadio"><input type="radio" name="mode" value="mirror"><span><b>镜像到手机</b><small>工作区留家目录，推荐</small></span></label>
  <label class="setRadio"><input type="radio" name="mode" value="direct"><span><b>直连（共享存储）</b><small>工作区就在共享存储</small></span></label>
 </div>
 <div id="vModeEff"></div>
 <div class="setBtns"><button id="bOpenFolderMgr" class="setBtn" type="button">工作区管理</button><button id="bOpenManager" class="setBtn" type="button">手机文件</button><button id="bOpenGit" class="setBtn" type="button">Git 面板</button></div>
</div>

<div class="setSection" id="secOther">
 <h3>其他</h3>
 <div class="setBtns"><button id="bOpenSettingsUi" class="setBtn" type="button">打开 VS Code 设置页</button></div>
</div>

<div class="setSection" id="secAi">
 <h3>AI 模型切换</h3>
 <div class="aiEntries">
  <button type="button" id="bAiClaude" class="aiCard"><span class="aiEntryInfo"><b>Claude Code</b><span id="vAiClaude" class="aiSummary">未配置</span></span><span class="aiGo">打开 ›</span></button>
  <button type="button" id="bAiCodex" class="aiCard"><span class="aiEntryInfo"><b>Codex</b><span id="vAiCodex" class="aiSummary">未配置</span></span><span class="aiGo">打开 ›</span></button>
  <button type="button" id="bAiGemini" class="aiCard"><span class="aiEntryInfo"><b>Gemini CLI</b><span id="vAiGemini" class="aiSummary">未配置</span></span><span class="aiGo">打开 ›</span></button>
  <button type="button" id="bAiQuick" class="aiCard"><span class="aiEntryInfo"><b>一键切换</b><span id="vAiQuick" class="aiSummary">当前标签：未配置</span></span><span class="aiGo">打开 ›</span></button>
 </div>
</div>

<div class="setSection" id="secKeys">
 <h3>快捷键</h3>
 <div id="kbFileErr" class="kbFileErr"></div>
 <div class="kbList">${KB_COMMANDS.map(c => `<div class="kbItem" data-cmd="${c.command}"><div class="kbInfo"><b>${c.label}</b><span class="kbVal" id="kbVal-${c.command}">${c.defaultKey ? displayKeybindingKey(c.defaultKey) + '（默认）' : '未设置'}</span></div><button type="button" class="setBtn kbSetBtn" id="kbSet-${c.command}" data-cmd="${c.command}">设置</button></div>`).join('')}</div>
 <div class="setBtns"><button id="bKbResetAll" class="setBtn" type="button">全部恢复默认</button><button id="bKbOpenUi" class="setBtn" type="button">打开 VS Code 快捷键页</button></div>
</div>

<div id="kbOv"><div id="kbBox">
 <div id="kbTitle">设置快捷键</div>
 <div id="kbCur">当前：未设置</div>
 <div id="kbRecord" tabindex="0" role="button" aria-label="按下组合键录制"><span id="kbRecordTxt">按下组合键…</span></div>
 <div id="kbHint"></div>
 <div id="kbErr" role="alert"></div>
 <div id="kbBtns"><button type="button" id="kbSave" class="primary">保存</button><button type="button" id="kbClear">清除</button><button type="button" id="kbCancel">取消</button></div>
</div></div>

<div id="toast"></div>${OV_HTML}
<script nonce="${nonce}">
const api = acquireVsCodeApi();
const $ = id => document.getElementById(id);
let st = null, ovCb = null, ovBusy = false, ovPendingEnter = false;
function toast(m){ const t = $('toast'); t.textContent = m; t.style.display = 'block'; clearTimeout(t._h); t._h = setTimeout(() => t.style.display = 'none', 3000); }
function el(t, c, txt){ const e = document.createElement(t); if (c) e.className = c; if (txt !== undefined) e.textContent = txt; return e; }
function ovOpenF(title, hint, fields, cb){
  ovCb = cb; ovBusy = false; ovPendingEnter = false;
  $('ovTitle').textContent = title; $('ovHint').textContent = hint;
  const box = $('ovFields'); box.textContent = '';
  (fields || []).forEach(f => {
    const row = el('div', 'ovRow');
    if (f.label) { const lab = el('label', '', f.label); lab.htmlFor = 'ovf_' + f.key; row.appendChild(lab); }
    const inp = el('input'); inp.type = 'text'; inp.id = 'ovf_' + f.key; inp.dataset.key = f.key; inp.value = f.value || '';
    inp.setAttribute('enterkeyhint', 'done'); inp.setAttribute('autocomplete', 'off'); inp.setAttribute('autocorrect', 'off'); inp.setAttribute('autocapitalize', 'off'); inp.setAttribute('spellcheck', 'false');
    inp.addEventListener('keydown', e => {
      if (e.isComposing || e.keyCode === 229) { if (e.key === 'Enter') ovPendingEnter = true; return; }
      if (e.key === 'Enter') { e.preventDefault(); ovSubmit(); }
    });
    inp.addEventListener('compositionend', () => { if (ovPendingEnter) { ovPendingEnter = false; setTimeout(ovSubmit, 0); } });
    inp.addEventListener('input', () => { $('ovErr').textContent = ''; });
    row.appendChild(inp); box.appendChild(row);
  });
  $('ovErr').textContent = ''; $('ov').classList.add('show');
  setTimeout(() => { try { const first = box.querySelector('input'); if (first) { first.focus(); if (first.select) first.select(); } } catch (e) {} }, 30);
}
function ovClose(){ $('ov').classList.remove('show'); ovCb = null; ovBusy = false; ovPendingEnter = false; }
function ovErr(msg){ $('ovErr').textContent = msg || ''; ovBusy = false; }
function ovSubmit(){
  if (ovBusy || !$('ov').classList.contains('show')) return;
  ovBusy = true; $('ovErr').textContent = '';
  const o = {}; $('ovFields').querySelectorAll('[data-key]').forEach(x => { o[x.dataset.key] = x.value; });
  try { ovCb && ovCb(o); } catch (e) { ovErr(String(e && e.message || e)); }
}
$('ovForm').addEventListener('submit', e => { e.preventDefault(); ovSubmit(); });
$('ovCancel').onclick = ovClose;
document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('ov').classList.contains('show')) { e.preventDefault(); ovClose(); } });

function paintChoices(){
  document.querySelectorAll('.setRadio').forEach(l => { const r = l.querySelector('input[type=radio]'); if (r) l.classList.toggle('on', !!r.checked); });
}
// v0.12.3 快捷键弹层（自绘录制区；仅改用户 keybindings.json 的 termuxFileBridge.* 条目）
const KB_REQUIRE_MSG = '需要包含 Ctrl/Alt/Shift 等修饰键';
const KB_BUILTIN_HINTS = {
 'ctrl+shift+p': 'VS Code 命令面板', 'ctrl+p': 'VS Code 快速打开', 'ctrl+shift+e': 'VS Code 资源管理器',
 'ctrl+shift+f': 'VS Code 全局搜索', 'ctrl+shift+g': 'VS Code 源代码管理', 'ctrl+shift+x': 'VS Code 扩展',
 'ctrl+shift+d': 'VS Code 运行和调试', 'ctrl+shift+c': 'VS Code 终端复制（终端聚焦时）', 'ctrl+c': 'VS Code 复制',
 'ctrl+v': 'VS Code 粘贴', 'ctrl+x': 'VS Code 剪切', 'ctrl+s': 'VS Code 保存', 'ctrl+z': 'VS Code 撤销',
 'ctrl+y': 'VS Code 重做', 'ctrl+f': 'VS Code 查找', 'ctrl+h': 'VS Code 替换', 'ctrl+b': 'VS Code 切换侧边栏',
 'ctrl+j': 'VS Code 切换面板', 'ctrl+alt+f': 'VS Code 格式化文档'
};
let kbCmd = '', kbDraft = '', kbBusy = false;
function kbKeyName(k){
  let s = String(k || '').toLowerCase();
  const map = { escape:'escape', enter:'enter', tab:'tab', backspace:'backspace', delete:'delete', insert:'insert', home:'home', end:'end', pageup:'pageup', pagedown:'pagedown', arrowup:'up', arrowdown:'down', arrowleft:'left', arrowright:'right', ' ':'space', space:'space', '+':'plus' };
  const shifted = { '!':'1', '@':'2', '#':'3', '$':'4', '%':'5', '^':'6', '&':'7', '*':'8', '(':'9', ')':'0', '_':'-', '+':'=', '{':'[', '}':']', ':':';', '"':"'", '<':',', '>':'.', '?':'/' };
  if (shifted[s]) s = shifted[s];
  if (map[s]) return map[s];
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(s)) return s;
  const punct = String.fromCharCode(45,61,91,93,92,59,39,44,46,47,96);
  if (s.length === 1 && (/[a-z0-9]/.test(s) || punct.indexOf(s) >= 0)) return s;
  return '';
}
function kbNormalize(raw){
  const parts = String(raw || '').trim().toLowerCase().split('+').map(x => x.trim()).filter(Boolean);
  if (parts.length < 2) return '';
  const mods = [];
  const amap = { ctrl:'ctrl', control:'ctrl', alt:'alt', option:'alt', shift:'shift', meta:'meta', cmd:'meta', command:'meta' };
  for (let i = 0; i < parts.length - 1; i++) { const m = amap[parts[i]]; if (!m) return ''; if (!mods.includes(m)) mods.push(m); }
  const key = kbKeyName(parts[parts.length - 1]);
  if (!key || !mods.length) return '';
  return ['ctrl','alt','shift','meta'].filter(m => mods.includes(m)).concat(key).join('+');
}
function kbDisplay(raw){
  const norm = kbNormalize(raw) || String(raw || '');
  if (!norm) return '';
  return norm.split('+').filter(Boolean).map(p => {
    if (p === 'ctrl') return 'Ctrl'; if (p === 'alt') return 'Alt'; if (p === 'shift') return 'Shift'; if (p === 'meta') return 'Meta';
    if (p === 'up' || p === 'down' || p === 'left' || p === 'right') return p.charAt(0).toUpperCase() + p.slice(1);
    return p.length === 1 ? p.toUpperCase() : p.charAt(0).toUpperCase() + p.slice(1);
  }).join('+');
}
function kbFindConflict(cmd, key){
  const kb = (st && st.keybindings) || { items: [] };
  const norm = kbNormalize(key) || key;
  for (const it of (kb.items || [])) {
    if (it.command === cmd) continue;
    if (it.key && (kbNormalize(it.key) || it.key) === norm) return it.label || it.command;
  }
  return '';
}
function kbClose(){ $('kbOv').classList.remove('show'); kbCmd = ''; kbDraft = ''; kbBusy = false; }
function kbOpen(cmd){
  const kb = (st && st.keybindings) || { items: [] };
  const it = (kb.items || []).find(x => x.command === cmd) || { label: cmd, key: '', display: '未设置', isDefault: false, state: 'unset' };
  kbCmd = cmd; kbDraft = it.state === 'custom' ? (kbNormalize(it.key) || it.key) : ''; kbBusy = false;
  const row = document.querySelector('.kbItem[data-cmd="' + cmd + '"] b');
  $('kbTitle').textContent = '设置快捷键 · ' + (row ? row.textContent : (it.label || cmd));
  $('kbCur').textContent = '当前：' + (it.display || '未设置');
  $('kbRecordTxt').textContent = kbDraft ? kbDisplay(kbDraft) : '按下组合键…';
  $('kbErr').textContent = '';
  const hint = $('kbHint'); hint.textContent = '按下包含 Ctrl / Alt / Shift / Meta 的组合键；按 Esc 取消。'; hint.className = '';
  $('kbOv').classList.add('show');
  setTimeout(() => { try { $('kbRecord').focus(); } catch (e) {} }, 30);
}
function kbTakeKey(e){
  if (e.repeat) return '';
  const k = e.key;
  if (['Control','Shift','Alt','Meta','CapsLock','Dead','Unidentified','OS'].includes(k)) return null;
  const mods = [];
  if (e.ctrlKey) mods.push('ctrl'); if (e.altKey) mods.push('alt'); if (e.shiftKey) mods.push('shift'); if (e.metaKey) mods.push('meta');
  const name = kbKeyName(k);
  if (!name) return '';
  if (!mods.length) return '';
  return ['ctrl','alt','shift','meta'].filter(m => mods.includes(m)).concat(name).join('+');
}
$('kbRecord').addEventListener('keydown', e => {
  e.preventDefault(); e.stopPropagation();
  if (e.key === 'Escape') { kbClose(); return; }
  const norm = kbTakeKey(e);
  if (norm === null) { $('kbRecordTxt').textContent = '继续按主键…'; return; }
  if (!norm) { kbDraft = ''; $('kbRecordTxt').textContent = '按下组合键…'; $('kbErr').textContent = KB_REQUIRE_MSG; const h = $('kbHint'); h.textContent = '需要 Ctrl / Alt / Shift / Meta 组合键，例如 Ctrl+Alt+K'; h.className = 'warn'; return; }
  kbDraft = norm;
  $('kbRecordTxt').textContent = kbDisplay(norm);
  const conflict = kbFindConflict(kbCmd, norm);
  const h = $('kbHint');
  if (conflict) {
    $('kbErr').textContent = '快捷键 ' + kbDisplay(norm) + ' 已被「' + conflict + '」占用，请换一个组合键';
    h.textContent = '与其它文件桥命令冲突时无法保存。'; h.className = 'warn';
  } else {
    $('kbErr').textContent = '';
    if (KB_BUILTIN_HINTS[norm]) { h.textContent = '提示：' + kbDisplay(norm) + ' 在 VS Code 中通常用于「' + KB_BUILTIN_HINTS[norm] + '」，仍可保存，但可能覆盖或受上下文影响。'; h.className = 'warn'; }
    else { h.textContent = '提示：若该组合已被 VS Code 内置快捷键占用，保存后以你的设置为准（可按上下文覆盖）。'; h.className = ''; }
  }
});
$('kbRecord').addEventListener('click', () => { try { $('kbRecord').focus(); } catch (e) {} });
$('kbSave').onclick = () => {
  if (kbBusy) return;
  if (!kbDraft) { $('kbErr').textContent = '请先按下新的组合键'; return; }
  const conflict = kbFindConflict(kbCmd, kbDraft);
  if (conflict) { $('kbErr').textContent = '快捷键 ' + kbDisplay(kbDraft) + ' 已被「' + conflict + '」占用，请换一个组合键'; return; }
  kbBusy = true; $('kbErr').textContent = '';
  api.postMessage({ type: 'kbSet', command: kbCmd, key: kbDraft });
};
$('kbClear').onclick = () => {
  if (kbBusy) return;
  kbBusy = true; $('kbErr').textContent = '';
  api.postMessage({ type: 'kbClear', command: kbCmd });
};
$('kbCancel').onclick = kbClose;
document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('kbOv').classList.contains('show')) { e.preventDefault(); kbClose(); } });
document.querySelectorAll('.kbSetBtn').forEach(b => { b.onclick = () => kbOpen(b.dataset.cmd); });
$('bKbResetAll').onclick = () => ovOpenF('全部恢复默认快捷键？', '将清除所有文件桥命令的用户快捷键设置（包括移除默认的负命令条目）：复制手机侧目录路径恢复默认 Ctrl+Shift+C，其余命令恢复未设置。', [], () => { api.postMessage({ type: 'kbResetAll' }); });
$('bKbOpenUi').onclick = () => api.postMessage({ type: 'openKeybindingsUi' });

function render(s){
  st = s;
  const setChk = (id, v) => { const el = $(id); if (el) el.checked = !!v; };
  setChk('tTwoWay', s.twoWay); setChk('tAutoSync', s.autoSync); setChk('tSyncOnStartup', s.syncOnStartup);
  setChk('tAutoOpenWorkspace', s.autoOpenWorkspace); setChk('tAppendProjectName', s.appendProjectName);
  document.querySelectorAll('input[name="conflictPolicy"]').forEach(r => { r.checked = (r.value === s.conflictPolicy); });
  document.querySelectorAll('input[name="mode"]').forEach(r => { r.checked = (r.value === s.mode); });
  paintChoices();
  $('vWsRoot').textContent = s.wsRootShort + (s.currentWorkspace ? ' · 当前打开 ' + s.currentWorkspace : ' · 当前未打开项目');
  $('vMirrorRoot').textContent = s.mirrorShort + ' · 基目录 ' + s.mirrorBaseShort;
  $('vDirectRoot').textContent = s.directShort;
  $('vModeEff').textContent = '生效模式：' + s.modeEffective + (s.modeOverride ? '（工作区覆盖：' + s.modeOverride + '）' : '');
  $('setSyncInfo').textContent = s.syncing ? ('同步中：' + (s.syncMessage || '正在同步…')) : ('上次同步：' + (s.lastSync || '从未'));
  const b = $('bSetSyncNow'); if (b) { b.disabled = !!s.syncing; b.textContent = s.syncing ? '同步中…' : '立即同步'; }
  const ai = s.ai || {};
  const aiTxt = a => (a && a.configured) ? ('当前：' + a.provider + ' · ' + a.model) : '未配置';
  $('vAiClaude').textContent = aiTxt(ai.claude);
  $('vAiCodex').textContent = aiTxt(ai.codex);
  $('vAiGemini').textContent = aiTxt(ai.gemini);
  const q = ai.quick || {};
  $('vAiQuick').textContent = '当前标签 ' + (q.label || ai.currentLabel || '') + '：' + (q.configured ? (q.provider + ' · ' + q.model) : '未配置');
  const kb = s.keybindings || { items: [], error: '' };
  (kb.items || []).forEach(it => {
    const val = $('kbVal-' + it.command); if (!val) return;
    val.textContent = it.display || '未设置';
    val.className = 'kbVal' + (it.state === 'custom' || it.state === 'default' ? '' : ' kbNone') + (it.state === 'custom' ? ' kbCustom' : '');
  });
  const kfe = $('kbFileErr'); if (kfe) kfe.textContent = kb.error || '';
}
function bindToggle(id, key, label, onTxt, offTxt){
  const input = $(id);
  input.addEventListener('change', () => {
    const prev = !!(st && st[key]); const next = !!input.checked;
    if (next === prev) return;
    input.checked = prev; // 取消时回弹为原值，不生效
    const title = (next ? '开启 ' : '关闭 ') + label + '？';
    const hint = label + '\\n开启后：' + onTxt + '\\n关闭后：' + offTxt + '\\n\\n点确定后才会保存并生效；点取消保持原值不变。';
    ovOpenF(title, hint, [], () => { api.postMessage({ type: 'setConfig', key: key, value: next }); });
  });
}
bindToggle('tTwoWay', 'twoWay', '双向同步', '工作区 ↔ 手机镜像 双向同步（改 / 增 / 删都互相传播）', '退回旧单向 工作区 → 手机镜像（手机侧改动不回传）');
bindToggle('tAutoSync', 'autoSync', '变更自动同步', '保存 / 手机侧变动后自动同步（镜像轮询 2.5s，保存防抖约 0.9s）', '仅手动点击状态栏云图标 / 同步进度面板「立即同步」才同步');
bindToggle('tSyncOnStartup', 'syncOnStartup', '进入 VS Code 时自动校验并同步', '每次进入自动全量校验 + 双向同步一次，并显示进度条 / 打开进度面板', '进入时不自动同步，需手动点同步');
bindToggle('tAutoOpenWorkspace', 'autoOpenWorkspace', '启动时自动打开干净工作区', '没有打开文件夹 / 打开的是家目录时，自动打开工作区目录', '不自动打开，需手动选择项目');
bindToggle('tAppendProjectName', 'appendProjectName', '项目名子文件夹', '镜像落到 mirrorRoot/<项目名>/（每个项目独立）', '直接落 mirrorRoot 本身（多项目会互相覆盖，慎用）');
function bindRadio(name, key, label, labelFn, descFn){
  document.querySelectorAll('input[name="' + name + '"]').forEach(r => {
    r.addEventListener('change', () => {
      if (!r.checked) return;
      const prev = st ? st[key] : ''; const next = r.value;
      if (next === prev) return;
      document.querySelectorAll('input[name="' + name + '"]').forEach(x => { x.checked = (x.value === prev); }); // 取消回弹
      paintChoices();
      const title = '切换 ' + label + '为「' + labelFn(next) + '」？';
      const hint = '当前：' + labelFn(prev) + '\\n改为：' + labelFn(next) + '\\n开启 / 选择后会怎样：' + descFn(next) + '\\n取消则保持「' + labelFn(prev) + '」不变。';
      ovOpenF(title, hint, [], () => { api.postMessage({ type: 'setConfig', key: key, value: next }); });
    });
  });
}
bindRadio('conflictPolicy', 'conflictPolicy', '冲突策略', v => (v === 'workspace' ? '工作区胜出' : v === 'mirror' ? '镜像胜出' : '修改时间较新者胜出'), v => (v === 'workspace' ? '两侧都改且内容不同时以工作区（VS Code）为准，败方备份到 conflicts/' : v === 'mirror' ? '两侧都改且内容不同时以手机镜像为准，败方备份到 conflicts/' : '两侧都改且内容不同时以修改时间较新的一方为准，败方备份到 conflicts/'));
bindRadio('mode', 'mode', '存储模式', v => (v === 'mirror' ? '镜像到手机' : v === 'direct' ? '直连（共享存储）' : '自动判断'), v => (v === 'mirror' ? '工作区留家目录，镜像到手机共享存储；git 健康，推荐' : v === 'direct' ? '工作区本身位于共享存储，文件管理器与 git 同目录（无执行位/符号链接）' : '工作区位于共享存储时直连，否则镜像'));
function openPathModal(kind, title, hint, val){
  ovOpenF(title, hint + ' 输入后点确定或按回车。', [{ key: 'value', value: val }], vals => api.postMessage({ type: 'setPath', kind: kind, value: vals.value }));
}
$('bModWs').onclick = () => openPathModal('workspace', '修改工作区目录', '工作区目录是干净的项目根，必须在 Termux 家目录内、不能是家目录本身、不能放手机共享存储。', st ? st.wsRootRaw : '~/projects');
$('bModMirror').onclick = () => openPathModal('mirror', '修改镜像目录', '镜像目录必须在手机共享存储下（~/storage/shared），不能与工作区相同 / 在上层 / 内部；留空恢复默认 ~/storage/shared/CodeMirror。', st ? st.mirrorRaw : '~/storage/shared/CodeMirror');
$('bModDirect').onclick = () => openPathModal('direct', '修改直连落点目录', '直连迁移的落点根目录，必须在手机共享存储下（~/storage/shared）；默认 ~/storage/shared/Code。', st ? st.directRaw : '~/storage/shared/Code');
$('bSetRefresh').onclick = () => api.postMessage({ type: 'refresh' });
$('bSetSyncNow').onclick = () => { const b = $('bSetSyncNow'); if (b.disabled) return; b.disabled = true; b.textContent = '同步中…'; $('setSyncInfo').textContent = '同步中…'; api.postMessage({ type: 'syncNow' }); };
$('bSetSyncPanel').onclick = () => api.postMessage({ type: 'openSyncPanel' });
$('bOpenFolderMgr').onclick = () => api.postMessage({ type: 'openFolder' });
$('bOpenManager').onclick = () => api.postMessage({ type: 'openManager' });
$('bOpenGit').onclick = () => api.postMessage({ type: 'openGit' });
$('bOpenSettingsUi').onclick = () => api.postMessage({ type: 'openSettingsUi' });
// AI 模型切换：页面跳转（打开 AI 面板对应 tab，不是 QuickPick）
$('bAiClaude').onclick = () => api.postMessage({ type: 'openAi', tab: 'claude' });
$('bAiCodex').onclick = () => api.postMessage({ type: 'openAi', tab: 'codex' });
$('bAiGemini').onclick = () => api.postMessage({ type: 'openAi', tab: 'gemini' });
$('bAiQuick').onclick = () => api.postMessage({ type: 'openAi', tab: 'quick' });
window.addEventListener('message', e => {
  const m = e.data || {};
  if (m.type === 'settingsState') render(m.state || {});
  else if (m.type === 'syncProgress') { const s = m.state || {}; const b = $('bSetSyncNow'); if (b) { b.disabled = !!s.running; b.textContent = s.running ? '同步中…' : '立即同步'; } if (s.running) $('setSyncInfo').textContent = '同步中：' + (s.message || '正在同步…'); }
  else if (m.type === 'syncBusy') { const b = $('bSetSyncNow'); if (b) { b.disabled = !!m.busy; b.textContent = m.busy ? '同步中…' : '立即同步'; } }
  else if (m.type === 'ovClose') ovClose();
  else if (m.type === 'kbClose') kbClose();
  else if (m.type === 'toast') toast(m.msg);
  else if (m.type === 'error') { if ($('kbOv').classList.contains('show')) { $('kbErr').textContent = m.msg; kbBusy = false; } else if ($('ov').classList.contains('show')) ovErr(m.msg); else toast('⚠ ' + m.msg); }
});
api.postMessage({ type: 'ready' });
</script></body></html>`;
}

function postSettings(o) { if (settingsPanel) { try { settingsPanel.webview.postMessage(o); } catch (e) {} } }
async function refreshSettings() { if (!settingsPanel) return; postSettings({ type: 'settingsState', state: await settingsState() }); }

async function openSettingsPanel() {
  if (settingsPanel) { try { settingsPanel.reveal(); } catch (e) {} await refreshSettings(); return; }
  settingsPanel = vscode.window.createWebviewPanel('termuxFileBridgeSettings', '文件桥·设置 · v' + EXT_VERSION, vscode.ViewColumn.One, { enableScripts: true, retainContextWhenHidden: true });
  settingsPanel.webview.html = settingsPanelHtml(settingsPanel.webview.cspSource);
  settingsPanel.onDidDispose(() => { settingsPanel = null; });
  settingsPanel.webview.onDidReceiveMessage(async m => {
    if (!m) return;
    try {
      if (m.type === 'ready' || m.type === 'refresh') { await refreshSettings(); return; }
      if (m.type === 'setConfig') {
        const r = await applySettingChange(m.key, m.value);
        if (!r.ok) return postSettings({ type: 'error', msg: r.msg });
        postSettings({ type: 'ovClose' });
        postSettings({ type: 'toast', msg: r.msg });
        await refreshSettings();
        return;
      }
      if (m.type === 'setPath') {
        let r;
        if (m.kind === 'workspace') { r = await saveWorkspaceRoot(m.value); if (r.ok) r.msg = '已保存 工作区目录：' + shortPath(r.abs); }
        else if (m.kind === 'mirror') r = await saveMirrorRoot(m.value);
        else if (m.kind === 'direct') r = await saveDirectRoot(m.value);
        else r = { ok: false, msg: '未知目录类型' };
        if (!r.ok) return postSettings({ type: 'error', msg: r.msg });
        postSettings({ type: 'ovClose' });
        postSettings({ type: 'toast', msg: r.msg || '已保存' });
        await refreshSettings();
        return;
      }
      if (m.type === 'syncNow') {
        postSettings({ type: 'syncBusy', busy: true });
        try { await runSyncCommand(); } catch (e) { postSettings({ type: 'error', msg: '同步失败：' + ((e && e.message) || e) }); }
        await refreshSettings();
        return;
      }
      if (m.type === 'openSyncPanel') { openSyncPanel(); return; }
      if (m.type === 'openFolder') { openFolderPicker(); return; }
      if (m.type === 'openManager') { openManager(); return; }
      if (m.type === 'openGit') { openGitPanel(); return; }
      if (m.type === 'openSettingsUi') { await vscode.commands.executeCommand('workbench.action.openSettings', 'termuxFileBridge'); return; }
      if (m.type === 'openAi') {
        const tab = String(m.tab || '');
        if (tab === 'claude' || tab === 'codex' || tab === 'gemini') await openAiPanel(tab);
        else await openAiPanel(); // 一键切换：直接打开 AI 面板当前标签，不弹 QuickPick
        return;
      }
      if (m.type === 'kbSet' || m.type === 'kbClear') {
        const r = applyKeybindingAction({ type: m.type === 'kbSet' ? 'set' : 'clear', command: String(m.command || ''), key: String(m.key || '') });
        if (!r.ok) return postSettings({ type: 'error', msg: r.msg });
        postSettings({ type: 'kbClose' });
        postSettings({ type: 'toast', msg: r.msg });
        await refreshSettings();
        return;
      }
      if (m.type === 'kbResetAll') {
        const r = applyKeybindingAction({ type: 'resetAll' });
        if (!r.ok) return postSettings({ type: 'error', msg: r.msg });
        postSettings({ type: 'ovClose' });
        postSettings({ type: 'toast', msg: r.msg });
        await refreshSettings();
        return;
      }
      if (m.type === 'openKeybindingsUi') {
        await vscode.commands.executeCommand('workbench.action.openGlobalKeybindings', '文件桥');
        return;
      }
    } catch (e) { postSettings({ type: 'error', msg: (e && e.message) || String(e) }); }
  });
  await refreshSettings();
}
// ⚙ 状态栏按钮 / openSettings 命令 / menu 快捷命令统一打开独立设置页面（原 QuickPick 菜单废弃）
async function openSettings() { return openSettingsPanel(); }
function openSettingsCommand() { return openSettingsPanel(); }

function activate(ctx) {
  context = ctx;
  out = vscode.window.createOutputChannel('Termux 文件桥');
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.text = '$(cloud-upload)'; // 纯图标：文件桥主按钮，占位最小
  statusBar.command = 'termuxFileBridge.syncNow'; // 点击 = 立即单向更新一次
  statusBar.tooltip = '文件桥 · 点击立即单向更新（工作区 → 手机目录）';
  statusBar.show();
  ctx.subscriptions.push(out, statusBar);
  const setBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  setBar.text = '$(gear) 设置';
  setBar.command = 'termuxFileBridge.openSettings';
  setBar.tooltip = '文件桥 · 设置页面（同步 / 工作区与目录 / 其他 / AI 模型切换）';
  setBar.show();
  ctx.subscriptions.push(setBar);
  const gitBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 98);
  gitBar.text = '$(git-branch)'; // 纯图标：Git 仓库可视化入口
  gitBar.command = 'termuxFileBridge.openGitPanel';
  gitBar.tooltip = '文件桥 · Git 仓库可视化（远程/提交/分支/连通性/基础操作）';
  gitBar.show();
  ctx.subscriptions.push(gitBar);
  // v0.10.3：移除状态栏 ⚡ AI 快捷图标（AI 面板入口保留在 ⚙ 设置菜单与命令面板）
  const folderBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 96);
  folderBar.text = '$(folder-opened)'; // 纯图标：可视化选文件夹入口
  folderBar.command = 'termuxFileBridge.openFolderPicker';
  folderBar.tooltip = '文件桥 · 工作区管理（📂 干净的项目根：选/建/改名/删项目；替代「文件 → 打开文件夹…」手敲长路径）';
  folderBar.show();
  ctx.subscriptions.push(folderBar);
  const reg = (id, fn) => ctx.subscriptions.push(vscode.commands.registerCommand(id, fn));

  reg('termuxFileBridge.openManager', openManager);
  reg('termuxFileBridge.openGitPanel', openGitPanel);
  reg('termuxFileBridge.openAiPanel', openAiPanel);
  reg('termuxFileBridge.openAiClaude', () => openAiPanel('claude'));
  reg('termuxFileBridge.openAiCodex', () => openAiPanel('codex'));
  reg('termuxFileBridge.openAiGemini', () => openAiPanel('gemini'));
  reg('termuxFileBridge.quickSwitchAi', quickSwitchAi);
  reg('termuxFileBridge.openFolderPicker', openFolderPicker);
  reg('termuxFileBridge.openWorkspaceManager', openFolderPicker);
  reg('termuxFileBridge.setWorkspaceRoot', setWorkspaceRootCommand);
  reg('termuxFileBridge.setMirrorRoot', () => openFolderModalInPanel('mirror'));
  reg('termuxFileBridge.openSettings', openSettings);
  reg('termuxFileBridge.syncNow', () => runSyncCommand());
  reg('termuxFileBridge.showSyncProgress', openSyncPanel);
  reg('termuxFileBridge.toggleAutoSync', async () => {
    const next = !autoSync();
    let saved = false;
    try { await ctx.workspaceState.update('autoSync', undefined); } catch (e) {}
    try { await cfg().update('autoSync', next, vscode.ConfigurationTarget.Global); saved = true; } catch (e) {}
    if (!saved) { try { await ctx.workspaceState.update('autoSync', next); } catch (e) {} }
    if (autoSync()) startMirrorPolling(); else stopMirrorPolling();
    renderStatus();
    vscode.window.showInformationMessage(`文件桥：变更自动同步已${autoSync() ? '开启（保存/镜像变动自动双向同步）' : '关闭（仅启动时自动校验一次，之后点状态栏或同步面板「立即同步」）'}`);
  });
  reg('termuxFileBridge.switchMode', async () => {
    const pick = await vscode.window.showQuickPick([
      { label: 'mirror', description: '镜像同步：工作区留家目录，镜像到手机目录（git 健康，推荐；默认双向）' },
      { label: 'direct', description: '直连：工作区本身在共享存储（文件管理器与 git 同目录）' },
      { label: 'auto', description: '按工作区位置自动判断' }
    ], { ignoreFocusOut: true, placeHolder: '选择存储模式' });
    if (!pick) return;
    await ctx.workspaceState.update('modeOverride', pick.label);
    renderStatus();
    if (pick.label === 'direct' && wsRoot() && !underShared(wsRoot())) {
      vscode.window.showInformationMessage('文件桥：已切直连。请执行「迁移当前项目到共享存储」，或直接打开共享存储中的项目。');
    }
  });
  reg('termuxFileBridge.migrateToShared', migrate);
  reg('termuxFileBridge.copyPhonePath', async () => {
    const p = mode() === 'mirror' ? mirrorDir() : wsRoot();
    if (!p) return warnNoWs();
    await vscode.env.clipboard.writeText(p);
    vscode.window.showInformationMessage(`文件桥：已复制手机侧路径 ${p}`);
  });
  reg('termuxFileBridge.menu', async () => { await openSettingsPanel(); });

  ctx.subscriptions.push(vscode.workspace.onDidSaveTextDocument(() => { schedule(null, true); gitSchedule(); }));
  // v0.10.1：设置页直接改 autoSync / twoWay / pollMs 时即时生效（清掉旧 workspaceState 覆盖，让设置项权威；轮询开关随 autoSync 启停）
  if (typeof vscode.workspace.onDidChangeConfiguration === 'function') {
    const cfgWatch = vscode.workspace.onDidChangeConfiguration(e => {
      if (!e || typeof e.affectsConfiguration !== 'function') return;
      const keys = ['autoSync', 'twoWay', 'pollMs', 'syncOnStartup', 'autoOpenWorkspace', 'appendProjectName', 'conflictPolicy', 'mode', 'workspaceRoot', 'mirrorRoot', 'directRoot'];
      if (!keys.some(k => e.affectsConfiguration('termuxFileBridge.' + k))) return;
      if (e.affectsConfiguration('termuxFileBridge.autoSync')) {
        try { const p = ctx.workspaceState.update('autoSync', undefined); if (p && p.catch) p.catch(() => {}); } catch (err) {}
      }
      if (e.affectsConfiguration('termuxFileBridge.mode')) {
        try { const p = ctx.workspaceState.update('modeOverride', undefined); if (p && p.catch) p.catch(() => {}); } catch (err) {}
      }
      startMirrorPolling();
      renderStatus();
      refreshSettings().catch(() => {});
    });
    if (cfgWatch && ctx.subscriptions && ctx.subscriptions.push) ctx.subscriptions.push(cfgWatch);
  }
  const watcher = vscode.workspace.createFileSystemWatcher('**/*');
  watcher.onDidCreate(u => { schedule(u); gitSchedule(); });
  watcher.onDidDelete(u => { schedule(u); gitSchedule(); });
  watcher.onDidChange(u => { schedule(u); gitSchedule(); });
  ctx.subscriptions.push(watcher);

  const root = wsRoot();
  if (root && mode() === 'direct') {
    gitCompat(root).then(ok => {
      if (ok && !ctx.workspaceState.get('directWarned')) {
        ctx.workspaceState.update('directWarned', true);
        vscode.window.showWarningMessage('文件桥·直连模式：已配置 git 兼容参数。共享存储不支持可执行位/符号链接，git hooks 与项目脚本无法在其中执行。');
      }
    });
  }
  renderStatus();
  // v0.9.0：启动即确保工作区目录存在（mkdir -p + 引导 README）；必要时自动打开干净工作区（不抢已有项目，失败/已尝试不再重试）
  startMirrorPolling();
  ensureWorkspaceRoot().then(abs => {
    if (cfg().get('autoOpenWorkspace', true)) return maybeAutoOpenWorkspace(abs);
    return null;
  }).then(() => { startupAutoValidate(); }).catch(e => log('工作区目录初始化失败：' + e.message));
  log('文件桥已激活，模式=' + mode() + '，twoWay=' + twoWayOn());
  // v0.12.0：激活时一次性清理 v0.11.0 旧版代理残留（幂等；无残留静默；失败仅记日志，不阻塞激活）
  try {
    const lc = cleanupLegacyProxyResidue();
    if (lc && lc.changed) {
      let notified = false;
      try { notified = !!(ctx.globalState && ctx.globalState.get && ctx.globalState.get(LEGACY_PROXY_CLEANUP_NOTIFIED_KEY, false)); } catch (e) {}
      if (!notified) {
        try { if (ctx.globalState && ctx.globalState.update) ctx.globalState.update(LEGACY_PROXY_CLEANUP_NOTIFIED_KEY, true); } catch (e) {}
        try { vscode.window.showInformationMessage('已移除旧版代理设置'); } catch (e) {}
      }
    }
  } catch (e) { log('旧版代理残留清理异常：' + ((e && e.message) || e)); }
}

function deactivate() {
  clearTimeout(debounceTimer); clearTimeout(gitTimer); clearInterval(gitPoll); stopMirrorPolling();
}

module.exports = {
  activate, deactivate,
  // 供离线单测直接校验的纯函数 / 小工具（VS Code 侧不使用这些导出）
  _test: { gitEnv, gitTestHint, gitStderrKeyLine, gitValidBranchName, gitValidRemoteUrl, expandHomePath, mirrorRootRaw, mirrorRootAbs, mirrorDir, validateMirrorRoot, validateDirectRoot, EXT_VERSION, remoteProtocol, remoteProtocolLabel, remotePlatformFromUrl, platformHost, platformName, githubHttpsToSsh, giteeHttpsToSsh, githubSshToHttps, giteeSshToHttps, isGithubHttpsUrl, isGiteeHttpsUrl, isGithubSshUrl, isGiteeSshUrl, extractRepoFor, extractGithubRepo, extractGiteeRepo, normalizeGitUrl, sshKeyStatus, sshPubInfo, sshGenerateKey, sshGenerateAndCopy, parseSshAuth, sshAuthUser, sshTestText, formatSshProbeLine, sshShouldFallback443, sshProbePlatform, sshProbeAll, sshConfig443State, sshSet443, gitReadIdentity, gitSetIdentity, settingsState, applySettingChange, openSettingsPanel, autoSync: () => autoSync(), isMirrorPolling: () => !!mirrorPollTimer, twoWayOn, pollMs, conflictPolicy, syncStatePath, loadBaseline, saveBaseline, sha256File, atomicCopy, twoWayScan, mirrorSnapshot, snapDiff, mirrorDiffersFromBaseline, getSyncProgress: () => syncProgress, getSyncEvents: () => syncEventsLog.slice(), getLastResult: () => lastTwoWayResult, getHistory: () => syncHistory.slice(),
    // v0.12.0：AI 摘要 / 设置页与 AI 面板跳转 / 旧版代理残留清理
    openAiPanel, settingsPanelHtml, aiHtml, aiSettingsSummaries, aiTest, aiFieldsToProvider, aiHttpErrText, aiHttpBodyMsg,
    stripLegacyProxyBlock, readLegacyProxyPid, isLegacyBridgeMihomoProcess, cleanupLegacyProxyResidue,
    LEGACY_PROXY_BLOCK_START, LEGACY_PROXY_BLOCK_END, LEGACY_PROXY_CLEANUP_NOTIFIED_KEY,
    // v0.12.3：快捷键（JSONC 安全读写 / 规范化 / 冲突检测）
    KB_COMMANDS, KB_DEFAULT_COMMAND, KB_DEFAULT_KEY, normalizeKeybindingKey, displayKeybindingKey, validateKeybindingKey,
    parseJsonc, updateKeybindingsText, resolveKeybindingsPath, kbEffectiveMap, kbGetState, kbFindBridgeConflict, applyKeybindingAction
  }
};
