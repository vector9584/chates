#!/usr/bin/env node
// 从真实 main.js 里抠出 payload 判据段（payloadRoot/payloadHashes/KEY_FILES/
// safeReaddir/ensureRuntimeExtracted），用假目录跑 4 个场景。
// 不是重写一份逻辑——切片直接来自 electron/main.js，改了文件这份测试就跟着变。
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

// 不给路径就默认用仓库里的 electron/main.js —— 之前裸跑会 readFileSync(undefined) 抛栈，
// 用法对但忘带参数的人（包括我）看到的是崩溃而不是「啊我少传了参数」。
const MAIN = process.argv[2] || path.join(__dirname, '..', '..', 'electron', 'main.js');
const src = fs.readFileSync(MAIN, 'utf8');
const start = src.indexOf('function payloadRoot()');
const end = src.indexOf('// 数 tar 条目数');
if (start < 0 || end < 0) { console.error('切片定位失败'); process.exit(2); }
const slice = src.slice(start, end);

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'chates-main-'));
const RES = path.join(ROOT, 'resources');
fs.mkdirSync(RES, { recursive: true });
const payload = path.join(ROOT, 'payload');
const modPath = path.join(ROOT, 'sliced.js');

fs.writeFileSync(modPath,
  `const path=require('path'),fs=require('fs');\n` +
  `const RES=${JSON.stringify(RES)};\n` +
  `process.env.CHATES_PAYLOAD=${JSON.stringify(payload)};\n` +
  slice + `\nmodule.exports={ensureRuntimeExtracted,payloadHashes,payloadRoot};\n`);

const { ensureRuntimeExtracted, payloadHashes } = require(modPath);

function writeManifest(appH, rtH) {
  fs.writeFileSync(path.join(RES, 'payload.json'),
    JSON.stringify({ app: { hash8: appH, files: 3 }, runtime: { hash8: rtH, files: 1 } }));
}
function makePayload({ markerApp, markerRt, skipPython, extraFile }) {
  fs.rmSync(payload, { recursive: true, force: true });
  fs.mkdirSync(path.join(payload, 'app', 'server'), { recursive: true });
  fs.writeFileSync(path.join(payload, 'app', 'server', 'monitor.js'), 'x');
  fs.mkdirSync(path.join(payload, 'runtime', 'python'), { recursive: true });
  fs.writeFileSync(path.join(payload, 'runtime', 'node.exe'), 'n');
  if (!skipPython) fs.writeFileSync(path.join(payload, 'runtime', 'python', 'python.exe'), 'p');
  if (markerApp) fs.writeFileSync(path.join(payload, '.app-' + markerApp), '');
  if (markerRt) fs.writeFileSync(path.join(payload, '.rt-' + markerRt), '');
  if (extraFile) fs.writeFileSync(path.join(payload, extraFile), 'keep');
}
const exists = (p) => fs.existsSync(path.join(payload, p));
const results = [];
async function run(name, setup, expectRoot, checks) {
  setup();
  const got = await ensureRuntimeExtracted(() => {});
  const ok = (expectRoot === 'payload' ? got === payload : got === null);
  const detail = checks.map(([label, want]) => {
    const have = exists(label);
    return `${label}=${have ? '有' : '无'}${have === want ? '' : '(期望' + (want ? '有' : '无') + ')'}`;
  });
  results.push({ name, pass: ok && detail.every((d) => !d.includes('期望')), got: got === payload ? 'payload' : String(got), detail });
}

(async () => {
  writeManifest('aaaa1111', 'bbbb2222');

  await run('标记齐全→直接复用', () => makePayload({ markerApp: 'aaaa1111', markerRt: 'bbbb2222' }), 'payload',
    [['app', true], ['runtime', true]]);

  await run('标记缺失→清掉重解', () => makePayload({ markerApp: null, markerRt: null, extraFile: 'keep.txt' }), null,
    [['app', false], ['runtime', false], ['keep.txt', true]]);

  await run('旧 hash 标记→清掉重解', () => makePayload({ markerApp: '99999999', markerRt: 'bbbb2222', extraFile: 'keep.txt' }), null,
    [['app', false], ['runtime', false], ['.app-99999999', false], ['keep.txt', true]]);

  await run('半截 payload(缺 python.exe)→清掉重解', () => makePayload({ markerApp: 'aaaa1111', markerRt: 'bbbb2222', skipPython: true }), null,
    [['app', false], ['runtime', false]]);

  let bad = 0;
  for (const r of results) { if (!r.pass) bad++; console.log((r.pass ? 'PASS' : 'FAIL') + '  ' + r.name + '  → ' + r.got + '  [' + r.detail.join(' ') + ']'); }
  console.log(`\n${results.length - bad}/${results.length} 通过`);
  fs.rmSync(ROOT, { recursive: true, force: true });
  process.exit(bad ? 1 : 0);
})();