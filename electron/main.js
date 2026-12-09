// CHATES 主进程
//
// 设计要点（都是为了「双击就是完整应用」这一条）：
//
// 1. node 是子进程，不是 Electron 自带的 node。
//    面板 monitor.js 依赖 9000+ 行 node 原生逻辑，用 Electron 内嵌 node 去跑会踩
//    ELECTRON_RUN_AS_NODE 一堆坑（路径、原生模块 ABI、process.versions 差异）。
//    我们要的是「像 exe 一样」，不是「把 node 塞进 Electron 进程里」。
//
// 2. 启窗口前必须等端口真的能连上。
//    monitor.js 起来要 2~8 秒（读配置、扫知识库、算 manifest）。
//    直接 loadURL 会白屏一下，用户会以为坏了 —— 所以先显示 splash，探活后再切。
//
// 3. 退出必须把 node 一起带走。
//    Windows 上父进程退出不会自动杀子进程，不处理就会留下孤儿 node 占着 8650，
//    下次启动端口冲突。before-quit + will-quit + 异常退出三处都要兜。
//
// 4. 端口被占时不硬起，先探一下是不是自己的实例。
//    是 → 直接复用（用户双击两次不该起两个）；不是 → 报错让用户知道。

const { app, BrowserWindow, dialog, shell, Menu, nativeImage, ipcMain } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');
const net = require('net');

const IS_WIN = process.platform === 'win32';

// ── 离线优先：不因 Chromium 的后台联网动作拖慢启动 ────────────────
// 用户 2026-11-26 报"打开后还要做一次联网请求"。除了 electron-updater
// 拉 latest.yml（已改成手动触发），Chromium 自己还会做两件容易被误认为
// "程序在联网"的事，在纯本机应用里都该关掉：
//   1. 联网校验 SSL 证书吊销列表（CRL/OCSP）—— 内网无外网时会等到超时；
//   2. 拼写检查词典下载 —— 我们本就没开 spellcheck，但后台仍可能拉。
// 这两项不影响任何本地功能，关掉只减少启动路上的不确定等待。
app.commandLine.appendSwitch('disable-features', 'SpellcheckService,OptimizationHints,MediaRouter');
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('no-pings');

const RES = process.resourcesPath;           // 打包后 = <app>/resources

// userData 默认按 app.getName() 落在 %APPDATA%\<name>。
// 不显式改的话打包态会叫 chates-desktop，用户找不到自己的配置放哪。
// 必须在任何 getPath('userData') 调用之前设定。
app.setName('CHATES');
const PORT = Number(process.env.CHATES_PORT || 8650);
const HOST = '127.0.0.1';

let mainWindow = null;
let splashWindow = null;
let child = null;
let quitting = false;
// 后端重启期间置 true：child.on('exit') 里不能弹「后端已退出」再 app.quit()，
// 否则面板点一次重启 = 整个桌面程序退出。
let restartingBackend = false;

// ── payload（安装器解开的运行时目录）─────────────────────────
// 三种布局都要认（2026-11-30 定，2026-12-02 补 hash8 校验）：
//   ① 安装版：payload 落在 %LOCALAPPDATA%\CHATES\payload\{app,data,runtime}。
//      安装器逐块解开、runtime 按内容 hash 跳过，启动时零解压。
//      放 LOCALAPPDATA 而不是 $INSTDIR：升级会整目录换掉，app 每版都换可以，
//      runtime 400 MB 不该跟着重解。
//   ② 老安装版：resources\chates\（解开的）或 resources\chates.tgz（未解）。
//   ③ 开发态：electron/resources/chates。
function payloadRoot() {
  if (process.env.CHATES_PAYLOAD) return process.env.CHATES_PAYLOAD;
  const local = process.env.LOCALAPPDATA;
  return local ? path.join(local, 'CHATES', 'payload') : null;
}

// 读 resources/payload.json 里某一组的 hash8。安装器往 payload 目录写 .app-<hash8>
// / .rt-<hash8> 标记，两边用的是同一个指纹 —— 这就是"这份 payload 是不是本版本的"。
// 2026-12-02：以前这里只查三个文件在不在。用户卸 20.8、删目录、装 20.10 之后报
// "找不到面板文件(app/server/monitor.js)"，根因之一就是旧 payload 只要文件还在就被
// 当成新的直接用；另一条路是安装器解包失败只打 WARNING，半截 payload 也被认下来。
function payloadHashes() {
  const out = { app: null, runtime: null };
  try {
    const man = JSON.parse(fs.readFileSync(path.join(RES, 'payload.json'), 'utf8'));
    if (man && man.app && man.app.hash8) out.app = String(man.app.hash8);
    if (man && man.runtime && man.runtime.hash8) out.runtime = String(man.runtime.hash8);
  } catch { /* 开发态/老安装版没有 payload.json，退回纯文件判据 */ }
  return out;
}

const KEY_FILES = [
  ['app', 'server', 'monitor.js'],
  ['runtime', 'python', 'python.exe'],
  ['runtime', 'node.exe'],
];

function safeReaddir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

// ── 路径解析 ───────────────────────────────────────────────
// 开发态（electron . 直接跑）与打包态目录结构不同，两边都要能跑，
// 否则每次改壳都得先打包一遍才敢测。
// 安装包里的运行时是单个 tar（见 assemble.sh 第 8 段）。
// 安装器正常会解开它，但用户可能手工 copy 安装目录、或解压中途被打断，
// 所以这里再兜一层：目录不在就自己解一次，而不是直接报"找不到 monitor.js"。
async function ensureRuntimeExtracted(onProgress = () => {}) {
  const payload = payloadRoot();
  const target = path.join(RES, 'chates');
  const tarball = path.join(RES, 'chates.tgz');
  const has = (root, ...rel) => !!root && fs.existsSync(path.join(root, ...rel));
  const wants = payloadHashes();
  // 2026-11-27：以前只查 monitor.js 就判定"解压完成"，结果被 Windows 的
  // bsdtar 坑过一次——中途失败不回滚，app/ 和 runtime/python/ 目录都建好、
  // monitor.js 也解出来了，唯独 python.exe 没落地。此后每次启动都认这半截，
  // 模型配置 spawn 不到解释器 → /api/panel-models 直接 503 → 页面上 provider
  // 一个都不显示（用户看到的就是"配置全没了"，其实 config.yaml 好端端躺着）。
  // 判据要覆盖真正要用的可执行文件，缺一个就重解。
  const hasFiles = (root) => KEY_FILES.every((rel) => has(root, ...rel));
  // 标记文件由安装器在整组解包全部成功后才写（pack_payload.py）。
  // 有 payload.json 就必须对上标记：旧版本留下的 payload 没有本版标记，一律不认。
  // 开发态没有 payload.json，退化成只看文件。
  const marked = (root, which) =>
    !wants[which] || has(root, '.' + (which === 'app' ? 'app' : 'rt') + '-' + wants[which]);
  const complete = (root, which) => hasFiles(root) && marked(root, which);

  // ① 安装版（%LOCALAPPDATA%\\CHATES\\payload）：安装器已解好，这里只验版本。
  if (complete(payload, 'app') && complete(payload, 'runtime')) {
    onProgress({ stage: 'ready', pct: 100 });
    return payload;
  }
  // 目录在但不是本版本：清掉，避免在旧内容上叠加解压。
  if (payload && (has(payload, 'app') || has(payload, 'runtime')) && wants.app) {
    console.warn('[chates] payload 与 payload.json 版本不符（app ' + wants.app +
      '），旧的清掉重来：' + payload);
    try {
      fs.rmSync(path.join(payload, 'app'), { recursive: true, force: true });
      fs.rmSync(path.join(payload, 'runtime'), { recursive: true, force: true });
      for (const f of safeReaddir(payload)) {
        if (f.startsWith('.app-') || f.startsWith('.rt-')) {
          try { fs.unlinkSync(path.join(payload, f)); } catch { /* 标记删不掉不致命 */ }
        }
      }
    } catch (e) {
      console.error('[chates] 清理旧 payload 失败: ' + e.message);
    }
  }

  // ② 开发态 / 老安装版：resources/chates 目录。
  //    新安装版 runtime 单独一组（pack_payload.py 的 runtime 组），
  //    老布局则可能在 resources/runtime 下，两个位置各认各的，别拿一个条件卡另一个。
  const runtimePresent = (...rel) =>
    has(target, 'runtime', ...rel) || has(RES, 'runtime', ...rel);
  const legacyIntact = () =>
    has(target, 'app', 'server', 'monitor.js') &&
    runtimePresent('python', 'python.exe') && runtimePresent('node.exe');

  if (legacyIntact()) { onProgress({ stage: 'ready', pct: 100 }); return target; }
  if (!fs.existsSync(tarball)) return null;
  try {
    // 残缺目录不能就地叠加解压：bsdtar 不会清掉旧根目录，缺的那份可能一直补不上。
    console.log('[chates] extracting runtime tarball -> ' + target);
    fs.rmSync(target, { recursive: true, force: true });
    fs.mkdirSync(target, { recursive: true });

    // 2026-11-30：解压从 spawnSync 改成 spawn + 逐行读。
    // 同步版本锁死主进程，splash 窗口拿不到任何进度，用户看到的就是「窗口卡住一两分钟」。
    // 现在先数条目（只读 tar 头，很快），解压时按已解条数报百分比 + 当前文件名。
    onProgress({ stage: 'count', pct: null, file: '' });
    const total = await tarCountEntries(tarball);
    onProgress({ stage: 'extract', done: 0, total, pct: 0, file: '' });
    const code = await tarExtract(tarball, target, total, onProgress);
    // 2026-11-27 的结论保留：bsdtar 遇到处理不了的条目会 exit=1，但文件已经全解出来，
    // 所以退出码只当日志，判据只认 legacyIntact()。
    if (code !== 0) {
      console.warn('[chates] tar exit=' + code + '（继续按文件判据校验）');
    }
    if (legacyIntact()) { onProgress({ stage: 'ready', pct: 100 }); return target; }
    console.error('[chates] tar 解开后关键文件仍不全: ' +
      ['app/server/monitor.js', 'runtime/python/python.exe', 'runtime/node.exe']
        .filter((rel) => !fs.existsSync(path.join(target, ...rel.split('/')))).join(', '));
  } catch (e) {
    console.error('[chates] extract failed: ' + e.message);
  }
  return null;
}

// 数 tar 条目数（bsdtar -tzf 只读头，比解压快得多）
function tarCountEntries(tarball) {
  return new Promise((resolve) => {
    const { spawn } = require('child_process');
    let n = 0;
    try {
      const p = spawn('tar', ['-tzf', tarball], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      p.stdout.on('data', (c) => { for (let i = 0; i < c.length; i++) if (c[i] === 10) n++; });
      p.on('error', () => resolve(0));
      p.on('close', () => resolve(n));
    } catch { resolve(0); }
  });
}

// 解压并流式报进度。bsdtar -v 每行一个路径，有的版本写 stdout 有的写 stderr，两个流都数。
function tarExtract(tarball, target, total, onProgress) {
  return new Promise((resolve) => {
    const { spawn } = require('child_process');
    let done = 0, lastName = '', lastPush = 0, lastPct = -1;
    const tick = (chunk) => {
      const s = chunk.toString('utf8');
      for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) done++;
      const line = s.split(/\r?\n/).filter(Boolean).pop();
      if (line) lastName = line.trim();
      const pct = total > 0 ? Math.min(99, Math.floor((done * 100) / total)) : null;
      const now = Date.now();
      // 百分比每 2% 推一次，或至少 400ms 一次 —— 小包别推成 2%→99% 两跳，
      // 大包也别把 executeJavaScript 灌成几百次。
      if (pct === null || lastPct < 0 || pct - lastPct >= 2 || now - lastPush >= 400) {
        lastPush = now;
        if (pct !== null) lastPct = pct;
        onProgress({ stage: 'extract', done, total, pct, file: lastName });
      }
    };
    try {
      const p = spawn('tar', ['-xvzf', tarball, '-C', target], {
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
      p.stdout.on('data', tick);
      p.stderr.on('data', tick);
      p.on('error', () => resolve(-1));
      p.on('close', (code) => {
        onProgress({ stage: 'extract', done: total || done, total, pct: 99, file: lastName });
        resolve(code);
      });
    } catch { resolve(-1); }
  });
}

function resolveRoots() {
  // 2026-11-30：解压挪到 boot() 里 await（要带进度条），这里不再同步触发 ——
  // 原来这一行会把主进程锁死，splash 连窗都出不来。没解压时下面的 existsSync
  // 直接返回 null，boot() 会给出「安装不完整」的明确提示。
  const candidates = [
    payloadRoot(),                               // 安装版：%LOCALAPPDATA%\CHATES\payload
    path.join(RES, 'chates'),                    // 打包：resources/chates/
    path.join(__dirname, 'resources', 'chates'), // 开发
  ].filter(Boolean);
  for (const r of candidates) {
    if (fs.existsSync(path.join(r, 'app', 'server', 'monitor.js'))) {
      // var 也放用户目录：pid / token / shell.log 全是运行时产物，
      // 写在安装目录会因权限和升级覆盖出问题。
      const dataRoot = resolveUserData(path.join(r, 'data'));
      const varDir = path.join(app.getPath('userData'), 'var');
      fs.mkdirSync(varDir, { recursive: true });
      return {
        root: r,
        appDir: path.join(r, 'app'),
        dataDir: dataRoot,
        varDir,
        // runtime/ 不再进 chates.tgz，统一在 resources/runtime/ 下；
        // 老包装出的布局在 resources/chates/runtime/ 下。两条路都试。
        node: pickRuntime(
          path.join(r, 'runtime', 'node.exe'),
          path.join(RES, 'runtime', 'node.exe')),
        python: pickRuntime(
          path.join(r, 'runtime', 'python', 'python.exe'),
          path.join(RES, 'runtime', 'python', 'python.exe')),
      };
    }
  }
  return null;
}

/**
 * 取运行时可执行文件：先看 <root>/<name>，再看 resources/<name>。
 * 2026-11-27：chates.tgz 曾经只解出一半（目录建了、python.exe 没落地），
 * 而真正完整的 runtime 一直躺在 resources/ 下。两条路都试，别一条不通就认死。
 */
// 取运行时可执行文件：按候选顺序返回第一个真实存在的。
// 2026-11-27 血案：这个函数原来写死"先 <root>/<name>、再 resources/<name>"，
// 但 runtime 实际落在 resources/runtime/ 下，回落少算一层 runtime，永远找不到，
// 返回的那个不存在的 resources/chates/node.exe 就成了 startBackend 报的
// "找不到 node 运行时"。改成显式候选列表，调用方把老布局/新布局两条路都列出来。
function pickRuntime(...candidates) {
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0]; // 都不在：返回第一个，让上层报出可读的路径
}

// shell.log 落点缓存。
// 2026-11-27 血案：这个函数曾经每次调用都走 resolveRoots()，而 resolveRoots()
// 第一行是 ensureRuntimeExtracted()（会跑 tar、会 console.log）。只要解压那一步
// 出点岔子，logLine → resolveRoots → ensureRuntimeExtracted → 日志 → logLine
// 就是一条无限递归链：进程活着、窗口不出、shell.log 里只有一行 roots root=，
// 用户看到的就是"启动卡死、后端根本没起"。日志函数必须是纯叶子，不许回读业务路径。
let _logDir = null;
function logDir() {
  if (_logDir) return _logDir;
  try {
    _logDir = path.join(app.getPath('userData'), 'var');
    fs.mkdirSync(_logDir, { recursive: true });
  } catch {
    _logDir = null;
  }
  return _logDir;
}

function logLine(msg) {
  const line = `[chates] ${new Date().toISOString()} ${msg}`;
  console.log(line);
  try {
    const d = logDir();
    if (d) fs.appendFileSync(path.join(d, 'shell.log'), line + '\r\n');
  } catch {}
}

// ── 端口探活 ───────────────────────────────────────────────
function probePort(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, HOST);
  });
}

function httpGetOk(url, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ ok: res.statusCode === 200, status: res.statusCode, body }));
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, status: 0, body: '' }); });
    req.on('error', () => resolve({ ok: false, status: 0, body: '' }));
  });
}

async function waitPanelReady(deadlineMs = 60000) {
  const started = Date.now();
  while (Date.now() - started < deadlineMs) {
    const r = await httpGetOk(`http://${HOST}:${PORT}/`);
    if (r.ok) return true;
    await new Promise((r2) => setTimeout(r2, 400));
  }
  return false;
}

// ── 用户数据目录 ───────────────────────────────────────────
// 安装目录里的 data 是「出厂数据」（config.yaml / .env / 知识库 / 技能），
// 不能当运行时数据目录用：
//   1. 安装到 AppData\Local\Programs 后，升级会整个覆盖，用户配置全丢；
//   2. 那目录对普通用户可能只读，写 log/pid/会话会失败。
// 所以首次启动把出厂 data 拷到 %APPDATA%\CHATES\data，之后只认用户目录。
// 用 app.getPath('userData') 而不是硬拼路径 —— 用户改了 APPDATA 也不会错。
function resolveUserData(factory) {
  const stamped = path.join(app.getPath('userData'), '.seeded');
  const target = path.join(app.getPath('userData'), 'data');
  if (fs.existsSync(stamped) && fs.existsSync(target)) return target;

  // 这里绝不能调 logLine：logLine 内部会调 resolveRoots → resolveUserData，
  // 首启时形成无限递归。种子阶段的输出走到 stderr，由外层决定要不要看。
  console.log('[chates] seeding user data (first run) ...');
  fs.mkdirSync(target, { recursive: true });
  if (factory && fs.existsSync(factory)) {
    // 用 fs.cpSync：node 22 自带，递归复制 + 保留结构，比手写递归稳
    fs.cpSync(factory, target, { recursive: true, force: false, errorOnExist: false });
    console.log('[chates] seeded from ' + factory);
  }
  // 标记文件放 userData 根，不放 data 里 —— 免得被当成用户文件同步出去
  fs.writeFileSync(stamped, new Date().toISOString());
  return target;
}

// ── 起 node 子进程 ─────────────────────────────────────────
function startBackend(roots) {
  const monitor = path.join(roots.appDir, 'server', 'monitor.js');
  if (!fs.existsSync(roots.node)) {
    throw new Error(`找不到 node 运行时：${roots.node}`);
  }
  const env = {
    ...process.env,
    APP_DIR: roots.appDir,
    HERMES_HOME: roots.dataDir,
    DATA_DIR: roots.dataDir,
    VAR_DIR: roots.varDir,
    HERMES_VAR_DIR: roots.varDir,
    UI_HOST: HOST,
    UI_PORT: String(PORT),
    // Electron 窗口从 http://127.0.0.1:<port>/ 根路径打开；只有 fnOS 安装版
    // 才以 /app/chates 为资源基址。复用宿主的 BASE_PATH 会令 Electron 按
    // /app/chates/css/... 请求资源，服务器返回 404，表现为整页无样式。
    BASE_PATH: '/',
    // 独立版只 bind 127.0.0.1，对端就是本机用户本人，没有隧道风险。
    // 不开这个开关 panel-auth 会把 loopback 判成不可信 → bootstrap 恒 401，
    // 而生成设备授权码又必须先登录 —— 死锁，全新安装直接进不去面板。
    // fpk/生产环境不设这个变量，保持 2026-11-17 的隧道防护。
    HERMES_PANEL_TRUST_LOOPBACK: '1',
    // 告诉 monitor：这个后端由 Electron 托管，没有 fnOS、没有 cmd/main、没有 dev/*.sh。
    // 面板「重启应用」改走 desktop-restart.request 文件握手，由本进程执行。
    CHATES_DESKTOP: '1',
    // 独立版 python 布局跟 fpk 版不同，两个位置都要告诉 monitor：
    //   python.exe  在 runtime/python/        （monitor 用它跑 panel-models.py 等脚本）
    //   hermes.exe  在 runtime/python/Scripts/（monitor 用它 --version / profile / gateway）
    // fpk 版两个在同一个 venv/Scripts 下，所以以前一个变量就够。
    CHATES_PYTHON_ROOT: path.dirname(roots.python),
    CHATES_PYTHON_SCRIPT: path.join(path.dirname(roots.python), 'Scripts'),
  };
  // Electron 自己的 ELECTRON_RUN_AS_NODE 会污染子进程，必须清掉
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;

  logLine(`starting backend: ${roots.node} ${monitor}`);
  child = spawn(roots.node, [monitor], {
    cwd: roots.appDir,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => logLine('out ' + d.toString().trimEnd()));
  child.stderr.on('data', (d) => logLine('err ' + d.toString().trimEnd()));
  const proc = child;
  proc.on('exit', (code, sig) => {
    logLine(`backend exited code=${code} sig=${sig} quitting=${quitting}`);
    // 只清自己那一份：重启时旧进程的退出事件可能晚于新进程 spawn，
    // 无条件 child=null 会把新句柄抹掉，之后 stopBackend 就杀不到东西了。
    if (child === proc) child = null;
    if (!quitting && !restartingBackend) {
      dialog.showErrorBox('CHATES 后端已退出',
        `面板服务意外停止（code=${code}）。\n\n详细日志：${path.join(roots.varDir, 'shell.log')}`);
      app.quit();
    }
  });
  return child;
}

// ── 桌面版重启：monitor 只写请求文件，真正动手的是这里 ──────────────
// 为什么必须由主进程做：monitor 自己 kill 自己做不到「杀干净再起来」；
// Windows 上只杀 node 会把 python 子进程留成孤儿，必须 taskkill /T /F。
// 顺序固定：杀整棵树 → 等端口真正释放 → 重新 spawn。跳过「等端口」那步，
// 就是用户报了很久的「第一次启动显示端口占用」。
function waitPortFree(port, timeoutMs = 20000) {
  const net = require('net');
  const t0 = Date.now();
  return new Promise((resolve) => {
    const probe = () => {
      const s = net.connect({ host: '127.0.0.1', port });
      let settled = false;
      const retry = () => {
        if (settled) return;
        settled = true;
        try { s.destroy(); } catch {}
        if (Date.now() - t0 > timeoutMs) return resolve(false);
        setTimeout(probe, 350);
      };
      s.setTimeout(500);
      s.once('connect', retry);
      s.once('error', () => { if (settled) return; settled = true; try { s.destroy(); } catch {} resolve(true); });
      s.once('timeout', () => { if (settled) return; settled = true; try { s.destroy(); } catch {} resolve(true); });
    };
    probe();
  });
}

function watchDesktopRestart(roots) {
  const reqFile = path.join(roots.varDir, 'desktop-restart.request');
  const resFile = path.join(roots.varDir, 'desktop-restart.result.json');
  let busy = false;
  const timer = setInterval(async () => {
    if (busy || !fs.existsSync(reqFile)) return;
    busy = true;
    let req = null;
    try {
      const raw = fs.readFileSync(reqFile, 'utf8').trim();
      fs.unlinkSync(reqFile);
      if (!raw) { busy = false; return; }
      req = JSON.parse(raw);
    } catch (e) {
      logLine('desktop restart request unreadable: ' + e.message);
      busy = false;
      return;
    }
    logLine('desktop restart requested id=' + req.id);
    try {
      restartingBackend = true;
      stopBackend();
      const free = await waitPortFree(PORT, 20000);
      if (!free) throw new Error(`端口 ${PORT} 20 秒没有释放，可能有残留进程还在监听`);
      startBackend(roots);
      restartingBackend = false;
      fs.writeFileSync(resFile, JSON.stringify({ id: req.id, ok: true, at: new Date().toISOString(), pid: child && child.pid }) + '\n');
      logLine('desktop restart done id=' + req.id);
    } catch (e) {
      restartingBackend = false;
      try { fs.writeFileSync(resFile, JSON.stringify({ id: req.id, ok: false, error: e.message, at: new Date().toISOString() }) + '\n'); } catch {}
      logLine('desktop restart failed: ' + e.message);
      dialog.showErrorBox('重启失败', e.message);
    } finally {
      busy = false;
    }
  }, 700);
  timer.unref?.();
}

function stopBackend() {
  if (!child) return;
  logLine('stopping backend');
  try {
    if (IS_WIN) {
      // Windows 上 kill() 只杀 node 本身，monitor 起的 python 子进程会活下来。
      // /T 杀整棵树，/F 强制 —— 这两个参数缺一个就会留孤儿。
      const { execFileSync } = require('child_process');
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
    }
  } catch (e) {
    logLine('stop backend failed: ' + e.message);
  }
  child = null;
}

// ── 窗口 ───────────────────────────────────────────────────
function createSplash() {
  splashWindow = new BrowserWindow({
    width: 460,
    height: 280,
    frame: false,
    resizable: false,
    show: false,
    backgroundColor: '#00000000',
    transparent: true,
    hasShadow: false,
    webPreferences: { contextIsolation: true },
  });
  const f = path.join(__dirname, 'splash.html');
  if (fs.existsSync(f)) splashWindow.loadFile(f);
  splashWindow.once('ready-to-show', () => splashWindow && splashWindow.show());
}

function closeSplash() {
  if (splashWindow) {
    try { splashWindow.close(); } catch {}
    splashWindow = null;
  }
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#0b1220',
    title: 'CHATES',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  // 页面 <title> 不要覆盖窗口标题（2026-11-26 用户报"窗口左上角怎么还
  // 写的 Hermes"）。虽然 index.html 的 <title> 已经改成 CHATES，但只要
  // 网页里任何脚本改了 document.title，Electron 默认就会同步到窗口，
  // 左上角又跑偏。这里显式接管：窗口标题永远是我们设的那个。
  mainWindow.on('page-title-updated', (e) => { e.preventDefault(); });

  // 站内链接窗口内开，站外链接交给系统浏览器 —— 否则用户点个文档链接
  // 整个应用就变成网页浏览器了，回不来。
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(`http://${HOST}:${PORT}`)) {
      return { action: 'allow' };
    }
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // 窗口可见性必须可观测。`ready-to-show` 只在页面完成首帧绘制后才触发，
  // 一旦加载失败（端口还没起、白页、DNS 解析失败）它就永远不来 ——
  // 现象是「进程活着、服务 200、但用户看不到窗口」，极难定位。
  // 所以三条路任一条先到就显示，并全部写日志。
  let shown = false;
  const showOnce = (why) => {
    if (shown || !mainWindow) return;
    shown = true;
    try { mainWindow.show(); mainWindow.focus(); } catch (e) { logLine('show failed: ' + e.message); }
    closeSplash();
    logLine('window shown (' + why + ')');
  };

  mainWindow.once('ready-to-show', () => showOnce('ready-to-show'));
  mainWindow.webContents.on('did-finish-load', () => showOnce('did-finish-load'));
  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
    logLine('did-fail-load ' + code + ' ' + desc + ' ' + url);
    // 失败也给窗口：让用户看到错误页而不是什么都没有
    showOnce('did-fail-load');
  });
  // 兜底：2.5 秒还没就绪就直接显示，宁可看到空白也别看不到窗口
  setTimeout(() => showOnce('timeout-fallback'), 2500);

  mainWindow.on('closed', () => { mainWindow = null; });
  return mainWindow;
}

// ── 应用菜单 ───────────────────────────────────────────────
// ── 更新 ───────────────────────────────────────────────────
// 不自己写下载器。electron-updater 负责 latest.yml 比对、分块下载、静默安装、
// 装完重启回新版本 —— 这条链在 NSIS 生态里被磨了很多年，自己造只会多一处出错的地方。
//
// 依赖只在打包态用得上；开发态（electron .）没装也不该炸，所以 require 放 try 里。
// latest.yml 由 electron-builder 在 publish 配置存在时自动产出，和 Setup.exe 一起传上
// Release —— 少了它 autoUpdater 会一直说"没有新版本"，这是最容易漏的一步。
let updater = null;

function loadUpdater() {
  if (!app.isPackaged) return null;
  if (updater !== null) return updater || null;
  try {
    updater = require('electron-updater').autoUpdater;
  } catch (e) {
    logLine('updater 载入失败: ' + (e && e.message));
    updater = false;
    return null;
  }
  const logger = { info: logLine, warn: logLine, error: logLine, debug: () => {} };
  updater.logger = logger;
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  // 手动检查时也别无限等：GitHub 在国内经常连不上，卡住不如早点告诉他。
  updater.requestHeaders = { 'Cache-Control': 'no-cache' };

  /* 常驻监听只记日志。给用户的提示统一由 checkUpdates 的 finish() 弹，
     否则手动检查时这里弹一个、那边弹一个，一次点击两个框。 */
  updater.on('error', (e) => {
    logLine('update error: ' + (e && e.message));
  });
  updater.on('update-available', (info) => {
    logLine(`update available: ${info && info.version}`);
  });
  updater.on('update-not-available', () => {
    logLine('update: 已是最新');
  });
  updater.on('download-progress', (p) => {
    if (p && p.percent) logLine(`update download ${p.percent.toFixed(1)}%`);
  });
  updater.on('update-downloaded', (info) => {
    logLine('update downloaded: ' + (info && info.version));
    const choice = dialog.showMessageBoxSync({
      type: 'info', title: '更新已就绪',
      message: `新版本 ${info && info.version} 已下载完成。`,
      detail: '现在重启会关闭当前会话并安装新版本。选「稍后」则下次退出时自动安装。',
      buttons: ['立即重启并安装', '稍后'], defaultId: 0, cancelId: 1,
    });
    if (choice === 0) {
      quitting = true;
      stopBackend();
      // isSilent=false：让用户看见安装进度；isForceRunAfter=true：装完自己回来
      setImmediate(() => updater.quitAndInstall(false, true));
    }
  });
  return updater;
}

/* 检查更新。返回 Promise<{status, version?, message?}>，status 取值：
     dev | update | latest | error | timeout
   两条调用路径共用它：
     - 菜单「帮助 → 检查更新」：quiet=false，自己弹系统对话框
     - 顶栏版本号药丸（IPC）：quiet=true，结果回给页面，用页面内的 toast 提示
   为什么改成返回 Promise：原来它只弹 dialog 不返回结果，页面那头只能干等，
   最后落到 30 秒超时 —— 看不出到底是"已是最新"还是"连不上"。
   updater 的事件回调在 updater.js 里（update-available / update-not-available /
   error），这里用一次性监听把结果等出来，超时兜底。 */
function checkUpdates(manual, quiet) {
  const u = loadUpdater();
  if (!u) {
    if (manual && !quiet) dialog.showMessageBox({ type: 'info', title: '当前为开发模式',
      message: '开发态不检查更新，打包安装后才生效。' });
    return Promise.resolve({ status: 'dev' });
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      try { u.removeListener('update-available', onAvail); } catch (_) {}
      try { u.removeListener('update-not-available', onNone); } catch (_) {}
      try { u.removeListener('error', onErr); } catch (_) {}
      if (manual && !quiet) {
        if (r.status === 'update') {
          dialog.showMessageBox({ type: 'info', title: '发现新版本',
            message: `发现新版本 ${r.version || ''}，正在后台下载。`,
            detail: '下载完成后会提示重启安装。' });
        } else if (r.status === 'latest') {
          dialog.showMessageBox({ type: 'info', title: '已是最新版本',
            message: `当前 ${app.getVersion()} 已是最新。` });
        } else if (r.status === 'timeout') {
          dialog.showMessageBox({ type: 'warning', title: '检查更新超时',
            message: '连不上更新服务器（30 秒无响应）。',
            detail: '国内访问 GitHub 常常不通。这不影响本地功能，联网后点顶栏版本号重试。' });
        } else if (r.status === 'error') {
          dialog.showMessageBox({ type: 'warning', title: '检查更新失败',
            message: String(r.message || '未知错误') });
        }
      }
      resolve(r);
    };
    const onAvail = (info) => finish({ status: 'update', version: (info && info.version) || '' });
    const onNone = () => finish({ status: 'latest' });
    const onErr = (e) => { logLine('checkForUpdates 抛出: ' + (e && e.message)); finish({ status: 'error', message: String(e && e.message || e) }); };
    const guard = setTimeout(() => {
      logLine('checkForUpdates 超时（30s），按无网处理');
      finish({ status: 'timeout' });
    }, 30000);

    try {
      u.on('update-available', onAvail);
      u.on('update-not-available', onNone);
      u.on('error', onErr);
    } catch (_) {}

    u.checkForUpdates()
      .then((res) => {
        /* electron-updater 的返回值里通常带 updateInfo，
           但事件也可能先触发。谁先到谁说话，finish 幂等。 */
        if (res && res.updateInfo && !settled) {
          const cur = app.getVersion();
          const nv = res.updateInfo.version || '';
          if (nv && nv !== cur) finish({ status: 'update', version: nv });
          else if (nv) finish({ status: 'latest' });
        }
      })
      .catch(onErr);
  });
}

/* 顶栏「GitHub 版本号」点一下触发检查更新（2026-11-26）。
   原来这个功能只在「帮助 → 检查更新」，但主窗口 autoHideMenuBar: true，
   菜单栏默认不显示，用户压根找不到 —— 报"你是不是乱说的"。
   改成同时提供 IPC 入口，页面上的版本号药丸就是按钮。
   返回 { ok, status, message }，页面据此提示；永远 resolve，不抛。 */
ipcMain.handle('chates:check-updates', async () => {
  try {
    const r = await checkUpdates(true, true);
    const map = {
      dev: '开发模式下不检查更新',
      update: `发现新版本 ${(r && r.version) || ''}，正在后台下载`,
      latest: '已是最新版本',
      timeout: '连不上更新服务器（30 秒无响应）',
      error: (r && r.message) || '检查更新失败',
    };
    return {
      ok: !!(r && (r.status === 'update' || r.status === 'latest')),
      status: (r && r.status) || 'unknown',
      version: (r && r.version) || '',
      message: map[(r && r.status)] || '检查完成',
    };
  } catch (e) {
    return { ok: false, status: 'error', message: String(e && e.message || e) };
  }
});

function buildMenu() {
  // 只留必要项。默认菜单里 Electron 自带的 "Toggle Developer Tools"
  // 给普通用户点进 DevTools 是灾难，但排查问题又需要 —— 放「帮助」里加密码不合算，
  // 改成 --dev 启动参数才给。
  const dev = process.argv.includes('--dev');
  const tmpl = [
    {
      label: '文件',
      submenu: [
        { label: '在浏览器中打开', click: () => shell.openExternal(`http://${HOST}:${PORT}/`) },
        { label: '打开数据目录', click: () => { const r = resolveRoots(); if (r) shell.openPath(r.dataDir); } },
        { type: 'separator' },
        { label: '退出', role: 'quit' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '刷新', role: 'reload' },
        { label: '实际大小', role: 'resetZoom' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { type: 'separator' },
        { label: '全屏', role: 'togglefullscreen' },
        ...(dev ? [{ type: 'separator' }, { label: '开发者工具', role: 'toggleDevTools' }] : []),
      ],
    },
    {
      label: '帮助',
      submenu: [
        { label: '打开日志目录', click: () => { const r = resolveRoots(); if (r) shell.openPath(r.varDir); } },
        { type: 'separator' },
        { label: '检查更新', click: () => checkUpdates(true) },
        { label: `版本 ${app.getVersion()}`, enabled: false },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(tmpl));
}

// ── 主流程 ─────────────────────────────────────────────────
async function boot() {
  // 2026-11-30：splash 必须在任何耗时操作之前出来。原来 resolveRoots() 里同步解压，
  // 用户双击后先是几十秒毫无反应（连窗都没有），然后才看到 splash —— 那才是最吓人的。
  createSplash();
  const pushProgress = (p) => {
    if (!splashWindow || splashWindow.isDestroyed()) return;
    // splash 是 loadFile 且没有 preload，直接把进度注进页面里最省事
    splashWindow.webContents
      .executeJavaScript(`window.__chatesProgress && window.__chatesProgress(${JSON.stringify(p)})`)
      .catch(() => {});
  };

  // 已经有一份在跑就直接复用（这时不用解压，省掉几十秒），用户双击两次不该起两个实例
  const already = await probePort(PORT);
  if (already) {
    const r = await httpGetOk(`http://${HOST}:${PORT}/`);
    if (r.ok) {
      logLine('existing instance detected, reusing');
      closeSplash();
      createMainWindow();
      mainWindow.loadURL(`http://${HOST}:${PORT}/`);
      return;
    }
    closeSplash();
    dialog.showErrorBox('端口被占用',
      `端口 ${PORT} 被其他程序占用，CHATES 无法启动。\n\n请关闭占用该端口的程序后重试。`);
    app.quit();
    return;
  }

  // 首次安装 / 升级之后在这里展开运行环境，一个文件一个文件地报进度
  await ensureRuntimeExtracted(pushProgress);

  const roots = resolveRoots();
  if (!roots) {
    closeSplash();
    // 2026-12-02：原来只说"找不到面板文件，请重新运行安装程序"，用户看不懂。
    // 实际情况几乎总是安装时解包没成功（杀毒软件锁文件 / 写入被拦），
    // 所以把该查什么、去哪清直接写进提示框里。
    const pdir = payloadRoot() || '(未设置 LOCALAPPDATA)';
    dialog.showErrorBox('安装不完整',
      `找不到面板文件（app/server/monitor.js）。\n\n` +
      `程序文件应当解在：\n${pdir}\n\n` +
      `请依次尝试：\n` +
      `1. 关掉杀毒软件/安全软件后，重新运行安装程序；\n` +
      `2. 若仍失败，删掉上面这个目录再装一次；\n` +
      `3. 安装时若弹出"解包失败"，请把提示里的文件名一并反馈。`);
    app.quit();
    return;
  }
  logLine(`roots root=${roots.root}`);

  watchDesktopRestart(roots);
  try {
    startBackend(roots);
  } catch (e) {
    closeSplash();
    dialog.showErrorBox('后端启动失败', e.message);
    app.quit();
    return;
  }

  const ok = await waitPanelReady(60000);
  if (!ok) {
    closeSplash();
    dialog.showErrorBox('面板启动超时',
      `等了 60 秒面板仍未就绪。\n\n日志：${path.join(roots.varDir, 'shell.log')}`);
    stopBackend();
    app.quit();
    return;
  }
  logLine('panel ready');

  createMainWindow();
  mainWindow.loadURL(`http://${HOST}:${PORT}/`);
}

// 单实例锁：第二次双击直接把已有窗口拉到前台
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    buildMenu();
    boot();
    // 启动 20 秒后静默查一次：错开启动高峰。失败不弹窗——
    // 首次安装当天没网很常见，等用户手动查再报。
    // 不在启动后自动联网检查（2026-11-26 用户报"打开后还要做一次联网请求"）。
    // 原因：electron-updater 会去 github.com 拉 latest.yml。国内网络下这一步
    // 要么等很久，要么一直挂着，用户看到的就是"启动完还在转"。
    // 改成只在「帮助 → 检查更新」里手动触发；有网的时候顺手去点一次即可。
    // 不想联网就完全不会发请求，本地功能一概不受影响。
  });

  app.on('window-all-closed', () => {
    // 不给 mac 那套「关窗不退」的逻辑 —— 这是个本地服务壳，
    // 窗口关了后端还在跑，用户会以为没退出。
    quitting = true;
    stopBackend();
    app.quit();
  });

  app.on('before-quit', () => {
    quitting = true;
    stopBackend();
  });

  // 兜底：进程被强杀/崩溃时也尽量带走子进程
  process.on('exit', () => { if (!quitting) stopBackend(); });
  process.on('SIGINT', () => { quitting = true; stopBackend(); app.quit(); });
  process.on('uncaughtException', (e) => {
    logLine('uncaught: ' + (e && e.stack || e));
  });
}
