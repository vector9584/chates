/* ── GitHub Gist 同步模块（2026-11-29） ────────────────────────────
 *
 * 做的是「像 VS Code Settings Sync 那样，把使用者的档案存进他自己的 GitHub」。
 * 存法是秘密 Gist：不出现在 Gist 列表、不被搜索、只有拿到 ID 的人能读。
 *
 * 分成两个层次，因为两类东西的量差三个数量级：
 *   manifest.json   —— 索引：每个分片是什么、多长、sha256、更新时间
 *   chunk-<n>.json  —— 实际内容，按 UTF-8 字节切，单片上限 700 KB
 *
 * 为什么切：Gist 对单文件的大小没有官方硬限，但超过 1 MB 的 patch 容易 413，
 * 而且一次全量替换整个 Gist 会很慢。切完只推变了的片，是增量。
 *
 * 安全边界（三条，都写进代码不靠自觉）：
 *   1. 只读白名单内的路径，绝不 glob 整个 data/
 *   2. .env / state.db / sessions/ 永远不碰（白名单里根本没有它们）
 *   3. config.yaml 原样同步——因为里面的 api_key 全是 ${ENV} 引用，不是明文
 *      但仍然做一次兜底扫描：一旦发现形如真实密钥的字符串就拒绝打包
 */

const GIST_API = 'https://api.github.com/gists';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync as _existsSync } from 'node:fs';
import { join as _join, dirname as _dirname } from 'node:path';
import { pythonPath } from './python-runtime.js';
import { fileURLToPath } from 'node:url';
const GIST_FILENAME_HINT = 'chates-sync';   // 用来认出我们建的那个 Gist
const CHUNK_MAX = 700 * 1024;               // 单分片上限，留足余量
const MANIFEST = 'manifest.json';   // 不能以 _ 开头：GitHub Gist 判下划线开头的文件名为非法，直接 422
const LEGACY_MANIFEST = '_manifest.json';  // 早期版本用过的名字，读的时候要认，否则老 gist 永远读不出来
const AVATAR_BUDGET = 500 * 1024;           // 头像原始字节预算（base64 后 ~667 KB，塞得进分片）

/* ── 同步内容白名单 ─────────────────────────────────────────────
 * kind: file —— 单文件；kind: tree —— 整棵目录里的文本文件
 * 顺序就是优先级，压力大时先砍后面的
 */
export const SYNC_SPEC = [
  { key: 'soul',   kind: 'file', path: 'SOUL.md',        label: '人格 SOUL',     max: 200 * 1024 },
  { key: 'agents', kind: 'file', path: 'AGENTS.md',      label: '执行参考 AGENTS', max: 200 * 1024 },
  { key: 'memory', kind: 'file', path: 'memories/MEMORY.md', label: '记忆 MEMORY', max: 100 * 1024 },
  { key: 'user',   kind: 'file', path: 'memories/USER.md',   label: '画像 USER',   max: 100 * 1024 },
  { key: 'config', kind: 'file', path: 'config.yaml',    label: '模型配置',       max: 300 * 1024 },
  { key: 'tasks',  kind: 'file', path: 'taskqueue/queue.json', label: '任务队列', max: 100 * 1024 },
  // 身份档案：名字 + 头像。真身在 panel-state/workspace.json 与 panel-state/avatars/，
  // 不在 data/ 下，所以 kind 标成 'external'——它在 spec 里只为「界面显示清单」，
  // 实际收集走 collectProfile()，不参与 collect() 的按路径读取。
  { key: 'profile', kind: 'external', label: '用户名 · 机器人名 · 头像', max: 2 * 1024 * 1024 },
  { key: 'knowledge', kind: 'tree', path: 'knowledge',   label: '知识库',
    max: 30 * 1024 * 1024,
    // 历史快照没必要同步：占了 8.7 MB 且全是旧版本。
    exclude: ['_历史版本', '_同步'],
    ext: ['.md', '.txt', '.json'],   // 知识库只收文本，附件另有去处
  },
];

/* ── 敏感值兜底扫描 ─────────────────────────────────────────────
 * config.yaml 里现在全是 ${VAR} 引用，但万一哪天有人手写了明文 key，
 * 下面这些模式能拦住。命中就整份拒绝，不静默剔除——静默剔除会让人以为
 * 同步成功了，其实少了东西。
 */
const SECRET_PATTERNS = [
  [/ghp_[A-Za-z0-9]{30,}/, 'GitHub PAT'],
  [/gh[ousr]_[A-Za-z0-9]{30,}/, 'GitHub token'],
  [/sk-[A-Za-z0-9_-]{20,}/, 'OpenAI 风格密钥'],
  [/AKIA[0-9A-Z]{16}/, 'AWS Access Key'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, '私钥'],
];

export function scanSecrets(text) {
  for (const [re, name] of SECRET_PATTERNS) {
    const m = text.match(re);
    if (m) return { hit: true, kind: name, sample: m[0].slice(0, 12) + '…' };
  }
  return { hit: false };
}

/* ── 身份档案（用户名 / 机器人名 / 两个头像）──────────────────────
 *
 * 存的地方不是 data/ 下的文件，而是 panel-state/workspace.json 的 identity：
 *   user_name / user_avatar / assistant_name / assistant_avatar / avatar_shape
 * 头像字段是 "/api/workspace-ui/avatars/<sha256>.<ext>" 这种 URL，真身是
 * panel-state/avatars/ 下的文件。
 *
 * 为什么不直接同步二进制：Gist 单文件 1 MB、分片 700 KB，而头像允许到 5 MB
 * （当前实例里就有一个 1.4 MB 的 51 帧 GIF）。所以走 panel-avatar-shrink.py
 * 压到 500 KB 以内再 base64。本地原图一个字节不动——压缩只发生在同步这一步。
 *
 * 同步出去的是一个 JSON 字符串，key 为 profile。
 */
function stateDirFrom(dataDir) {
  // panel-state 在 VAR 下，而 github-sync 只拿到 dataDir。
  // custom_routes 调进来时会显式传 stateDir，这里给个同构兜底。
  return _join(_dirname(dataDir), 'panel-state');
}

function readIdentity(stateDir, fs, path) {
  const p = path.join(stateDir, 'workspace.json');
  if (!fs.existsSync(p)) return null;
  try {
    const d = JSON.parse(fs.readFileSync(p, 'utf8'));
    return d && d.identity ? d.identity : null;
  } catch { return null; }
}

/** 把 "/api/workspace-ui/avatars/<name>" 映射成磁盘路径 */
function avatarAbsPath(stateDir, url) {
  if (typeof url !== 'string') return null;
  const m = url.match(/\/api\/workspace-ui\/avatars\/([a-f0-9]{64}\.(?:png|jpg|gif|webp))$/);
  if (!m) return null;
  return _join(stateDir, 'avatars', m[1]);
}

/** 调 python 压缩头像，返回 { ok, mime, base64, bytes, note } */
function shrinkAvatar(file) {
  return new Promise((resolve) => {
    let py;
    try { py = pythonPath(); } catch (e) { return resolve({ ok: false, error: '找不到 Python: ' + e.message }); }
    // Windows 上 new URL(import.meta.url).pathname 得到 "/C:/..."（前导斜杠 + 盘符），
    // 再做 join 就变成 "\C:\..."，Python 脚本路径直接不存在。必须走 fileURLToPath。
    const script = _join(_dirname(fileURLToPath(import.meta.url)), 'panel-avatar-shrink.py');
    execFile(py, [script, file], { timeout: 120000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const out = String(stdout || '').trim();
      const lines = out.split('\n').filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].trim().startsWith('{')) {
          try { return resolve(JSON.parse(lines[i])); } catch { /* 往前找 */ }
        }
      }
      resolve({ ok: false, error: (err && err.message) || String(stderr || '').slice(0, 200) || '压缩失败' });
    });
  });
}

/** 收集身份档案；头像是内联 base64，取不到就只同步名字 */
export async function collectProfile({ dataDir, fs, path, stateDir }) {
  const sd = stateDir || stateDirFrom(dataDir);
  const id = readIdentity(sd, fs, path);
  if (!id) return { error: '没有找到身份设置（panel-state/workspace.json）' };

  const profile = {
    user_name: id.user_name || '',
    assistant_name: id.assistant_name || '',
    avatar_shape: id.avatar_shape || 'rounded',
    user_avatar: null,
    assistant_avatar: null,
    _collected_at: new Date().toISOString(),
  };
  const notes = [];   // 真错误：头像文件丢了、压缩失败
  const info = [];    // 不是错误：压缩成功这类要告诉人、但同步本身没问题的提示

  for (const [field, srcField] of [['user_avatar', 'user_avatar'], ['assistant_avatar', 'assistant_avatar']]) {
    const raw = id[srcField];
    if (!raw) continue;
    // emoji 头像（"👤"/"🤖"）不是文件，原样带走
    if (!/^\/api\//.test(raw)) { profile[field] = { kind: 'text', value: raw }; continue; }

    const abs = avatarAbsPath(sd, raw);
    if (!abs || !fs.existsSync(abs)) { notes.push(`${field}: 头像文件不在，跳过`); continue; }
    const size = fs.statSync(abs).size;
    if (size <= AVATAR_BUDGET) {
      // 已经够小：原样带走，不重编码
      const b = fs.readFileSync(abs);
      const ext = abs.split('.').pop().toLowerCase();
      const mime = ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif'
        : ext === 'webp' ? 'image/webp' : 'image/jpeg';
      profile[field] = { kind: 'inline', mime, bytes: size, note: '原图', b64: b.toString('base64') };
    } else {
      const s = await shrinkAvatar(abs);
      if (!s.ok) { notes.push(`${field}: 压缩失败 ${s.error || ''}`); continue; }
      profile[field] = { kind: 'inline', mime: s.mime, bytes: s.bytes, note: s.note, b64: s.base64 };
      info.push(`${field}: ${Math.round(size / 1024)} KB → ${Math.round(s.bytes / 1024)} KB（${s.note}）`);
    }
  }

  return { profile, notes, info };
}

/** 把 profile 拆成「瘦身份 + 两个头像」三份，供分片各占一片
 *
 * 为什么拆：分片是按 key 边界切的，一个 key 若超过 700 KB 就切不动。
 * 实测两个头像 base64 合起来 736 KB，塞进单个 profile key 会超限。
 * 拆开后头像是独立 key，各自成片；瘦 profile 只剩名字，几十字节。
 */
export function splitProfile(profile) {
  const slim = { ...profile };
  const extras = {};
  for (const f of ['user_avatar', 'assistant_avatar']) {
    if (profile[f]) {
      // key 不能用 "profile/<field>"：pullAll 会把 "xxx/<数字>" 当成树分片去合并，
      // 这里的 field 虽不是数字，但保持一眼可辨的平铺命名更稳妥。
      extras['avatar-' + f] = JSON.stringify(profile[f]);
      slim[f] = null;   // 瘦版只留个占位，真身在 avatar-<field>
    }
  }
  return { slim, extras };
}


export async function collect({ dataDir, fs, path }) {
  const files = {};
  const errors = [];
  const stat = {};

  for (const spec of SYNC_SPEC) {
    // external 项（身份档案/头像）不走这里：它不在 data/ 下，且要先压缩二进制，
    // 由 pushAll 里的 collectProfile() 单独处理。
    if (spec.kind === 'external') continue;
    const abs = path.join(dataDir, spec.path);
    try {
      if (spec.kind === 'file') {
        if (!fs.existsSync(abs)) { stat[spec.key] = { missing: true }; continue; }
        const text = await fs.promises.readFile(abs, 'utf8');
        if (Buffer.byteLength(text, 'utf8') > spec.max) {
          errors.push({ key: spec.key, error: `超过单项上限 ${Math.round(spec.max / 1024)} KB` });
          continue;
        }
        const scan = scanSecrets(text);
        if (scan.hit) {
          errors.push({ key: spec.key, error: `疑似含 ${scan.kind}（${scan.sample}），已拒绝同步` });
          continue;
        }
        files[spec.key] = text;
        stat[spec.key] = { bytes: Buffer.byteLength(text, 'utf8') };
      } else if (spec.kind === 'tree') {
        const got = await collectTree(abs, spec, fs, path);
        if (got.error) { errors.push({ key: spec.key, error: got.error }); continue; }
        const totalBytes = Object.values(got.map).reduce((a, b) => a + Buffer.byteLength(b, 'utf8'), 0);
        if (totalBytes > spec.max) {
          errors.push({ key: spec.key, error: `知识库超过上限 ${Math.round(spec.max / 1024 / 1024)} MB（实际 ${(totalBytes / 1024 / 1024).toFixed(1)} MB）` });
          continue;
        }
        // 关键：知识库不能当成一个 8 MB 的 value 塞进去——那样 chunkify 切不动它，
        // 会产出「72 KB + 9 MB」这种头重脚轻的分片。所以在这里先按目录切成
        // knowledge/0、knowledge/1…每个约 400 KB，让外层能均匀分配。
        const parts = splitTree(got.map, 400 * 1024);
        parts.forEach((part, i) => { files[`${spec.key}/${i}`] = JSON.stringify(part); });
        stat[spec.key] = {
          bytes: totalBytes,
          files: Object.keys(got.map).length,
          parts: parts.length,
        };
      }
    } catch (e) {
      errors.push({ key: spec.key, error: '读取失败：' + (e && e.message ? e.message : String(e)) });
    }
  }
  return { ok: errors.length === 0, files, errors, stat };
}

/** 递归收一棵目录里的文本文件，返回 { relPath: content } */
async function collectTree(root, spec, fs, path) {
  const map = {};
  const skip = new Set(spec.exclude || []);
  const allowExt = spec.ext || null;

  // 用 fs.promises 异步读：知识库上千个小文件，readdirSync/readFileSync 会把
  // monitor 事件循环整段卡死（实测 1033 个文件 1.3 秒），期间页面完全无响应。
  async function walk(dir, rel) {
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (skip.has(e.name)) continue;
      if (e.name.startsWith('.')) continue;
      const abs = path.join(dir, e.name);
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) { await walk(abs, r); continue; }
      if (!e.isFile()) continue;
      if (allowExt) {
        const ext = path.extname(e.name).toLowerCase();
        if (!allowExt.includes(ext)) continue;
      }
      try {
        const text = await fs.promises.readFile(abs, 'utf8');
        // 单文件超过 1 MB 的文本不塞进知识库 blob（多半是数据导出，不是笔记）
        if (Buffer.byteLength(text, 'utf8') > 1024 * 1024) continue;
        map[r] = text;
      } catch { /* 二进制读不出来的自然跳过 */ }
    }
  }
  await walk(root, '');
  return { map };
}

/** 把 { relPath: content } 按字节切成若干份，每份不超过 targetBytes。
 *  单个文件本身就超标的，独占一份（后面 chunkify 会给它单独一片）。 */
function splitTree(map, targetBytes) {
  const parts = [];
  let cur = {};
  let bytes = 2;
  for (const [k, v] of Object.entries(map)) {
    const size = Buffer.byteLength(v, 'utf8') + Buffer.byteLength(k, 'utf8') + 8;
    if (bytes + size > targetBytes && Object.keys(cur).length) {
      parts.push(cur);
      cur = {};
      bytes = 2;
    }
    cur[k] = v;
    bytes += size;
  }
  if (Object.keys(cur).length) parts.push(cur);
  return parts.length ? parts : [{}];
}

/* ── 分片 ─────────────────────────────────────────────────────────
 * 按 UTF-8 字节切，不按字符切——按字符切会遇到中文字符被劈成半个，
 * 拼回来就乱码。
 */
export function chunkify(files) {
  const chunks = [];
  let cur = {};
  let curBytes = 2; // {}
  for (const [k, v] of Object.entries(files)) {
    const size = Buffer.byteLength(v, 'utf8') + Buffer.byteLength(k, 'utf8') + 8;
    if (curBytes + size > CHUNK_MAX && Object.keys(cur).length) {
      chunks.push(cur);
      cur = {};
      curBytes = 2;
    }
    cur[k] = v;
    curBytes += size;
  }
  if (Object.keys(cur).length) chunks.push(cur);
  return chunks.length ? chunks : [{}];
}

/* ── manifest ───────────────────────────────────────────────────
 * 记每个分片装了什么、多大、什么时候推的。
 * 拉取时先读 manifest 判断要不要拉，避免每次都全量。
 */
export function buildManifest(chunks, meta = {}) {
  const now = new Date().toISOString();
  return {
    version: 1,
    app: GIST_FILENAME_HINT,
    updated_at: now,
    ...meta,
    chunks: chunks.map((c, i) => ({
      file: `chunk-${i}.json`,
      keys: Object.keys(c),
      bytes: Buffer.byteLength(JSON.stringify(c), 'utf8'),
      sha256: sha256(JSON.stringify(c)),
    })),
  };
}

export function sha256(s) {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

/* ── Gist 读写（全部要 token） ───────────────────────────────── */

function gh(token, path, init = {}) {
  return fetch(GIST_API + path, {
    ...init,
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'chates-panel',
      ...(init.headers || {}),
    },
  });
}

/** 找到这个用户已有的同步 Gist。找到返回 id，没有返回 '' */
export async function findSyncGist(token) {
  if (!token) return { ok: false, error: '未登录' };
  const found = [];
  for (let page = 1; page <= 5; page++) {
    // GIST_API 已经指向 .../gists，这里只拼 query，不能再带一个 /gists
    const res = await gh(token, `?per_page=100&page=${page}`);
    if (res.status === 401) return { ok: false, error: '授权已失效，请重新登录' };
    if (!res.ok) return { ok: false, error: '列 Gist 失败 HTTP ' + res.status };
    const list = await res.json();
    if (!Array.isArray(list) || !list.length) break;
    for (const g of list) {
      const names = Object.keys(g.files || {});
      if (names.includes(MANIFEST) || names.includes(LEGACY_MANIFEST)) found.push(g);
    }
    if (list.length < 100) break;
  }
  if (!found.length) return { ok: true, id: '', gist: null };
  // 有多个就取最近更新的那个，其余留着不动（不自动删别人的东西）
  found.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
  return { ok: true, id: found[0].id, gist: found[0], duplicates: found.length - 1 };
}

/** 读 manifest。失败时也把 gist 一并带出去，调用方可以退化成「按分片文件名重建」 */
export async function readManifest(token, gistId) {
  const res = await gh(token, '/' + gistId);
  if (!res.ok) return { ok: false, error: '读 Gist 失败 HTTP ' + res.status };
  const g = await res.json();
  const all = g.files || {};
  const use = all[MANIFEST] || all[LEGACY_MANIFEST];   // 老 gist 里的 _manifest.json 也要认
  if (!use) return { ok: false, error: '这个 Gist 里没有同步索引', gist: g };
  let text = use.content;
  // GitHub 对 >1MB 的文件不返回正文（content 是空串、truncated 为 true），只能走 raw_url
  if ((text == null || text === '' || use.truncated) && use.raw_url) {
    try {
      const r2 = await fetch(use.raw_url, { headers: { 'User-Agent': 'chates-panel' } });
      text = await r2.text();
    } catch { /* 落到下面的诊断分支 */ }
  }
  if (typeof text !== 'string') text = text == null ? '' : String(text);
  try {
    let manifest = JSON.parse(text);
    /* 兼容历史脏数据：早先写侧多 stringify 了一层，Gist 里躺的是「JSON 字符串」，
       读回来 parse 一次只能得到字符串，得再剥一层才是对象。不兼容的话，这种
       Gist 永远报「索引损坏」——主人 2026-11-29 遇到的就是这个。 */
    if (typeof manifest === 'string') manifest = JSON.parse(manifest);
    if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.chunks)) {
      throw new Error('not a manifest');
    }
    return { ok: true, manifest, gist: g };
  } catch {
    const size = Buffer.byteLength(text, 'utf8');
    const head = text.slice(0, 80).replace(/\s+/g, ' ');
    return {
      ok: false,
      error: `同步索引损坏（${size} 字节：${head || '内容为空'}）`,
      gist: g,
      raw: text,
    };
  }
}

/** 读一个分片 */
export async function readChunk(token, gistId, filename) {
  const res = await gh(token, '/' + gistId);
  if (!res.ok) return { ok: false, error: '读 Gist 失败 HTTP ' + res.status };
  const g = await res.json();
  const file = (g.files || {})[filename];
  if (!file) return { ok: false, error: '缺少分片 ' + filename };
  let text = file.content;
  if (text == null && file.raw_url) {
    const r2 = await fetch(file.raw_url, { headers: { 'User-Agent': 'chates-panel' } });
    text = await r2.text();
  }
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: false, error: '分片 ' + filename + ' 损坏' };
  }
}

/** 建或更新 Gist。files 是 { 文件名: 内容字符串 }，传 null 表示删这个文件。
 *  GitHub 要求 files 每个值是 { content: "..." } 而不是裸字符串，直接塞字符串会回
 *  422 Invalid property /files/<名>。统一在这一层包，调用方不用改。 */
export async function writeGist(token, gistId, files, description) {
  const payloadFiles = {};
  for (const [k, v] of Object.entries(files)) {
    payloadFiles[k] = v === null ? null : { content: String(v) };
  }
  const body = { files: payloadFiles };
  if (description) body.description = description;
  const res = gistId
    ? await gh(token, '/' + gistId, { method: 'PATCH', body: JSON.stringify(body) })
    : await gh(token, '', {
        method: 'POST',
        body: JSON.stringify({ ...body, description, public: false }),
      });
  if (res.status === 401) return { ok: false, error: '授权已失效，请重新登录' };
  if (res.status === 404 && gistId) {
    return { ok: false, error: 'gist_gone', message: '原来的同步 Gist 已不存在（可能被手动删了）' };
  }
  if (res.status === 413) return { ok: false, error: '内容过大被 GitHub 拒绝，请减少同步项' };
  if (!res.ok) {
    let msg = 'HTTP ' + res.status;
    try {
      const j = await res.json();
      if (j && j.message) {
        // GitHub 会把整个文件内容回显进 message（如 422 的 Invalid property），
        // 里面可能是几 KB 的 manifest，原样塞给前端会把 title/气泡/卡片撑爆。
        const m = String(j.message).replace(/\s+/g, ' ').trim();
        msg += ' ' + (m.length > 200 ? m.slice(0, 200) + '…' : m);
      }
    } catch {}
    return { ok: false, error: '写 Gist 失败 ' + msg };
  }
  const g = await res.json();
  return { ok: true, id: g.id, url: g.html_url, updated_at: g.updated_at };
}

/* ── 高层动作：推 / 拉 ───────────────────────────────────────── */

export async function pushAll(token, { dataDir, fs, path, gistId, login, stateDir }) {
  const col = await collect({ dataDir, fs, path });
  const errors = col.errors || [];
  const infos = [];          // 提示类（头像压缩等），不是失败，前端不能按错误渲染
  const stat = col.stat || {};

  // 身份档案单独收：它是 panel-state 下的，不在 data/ 白名单里，
  // 而且头像是二进制，要先压缩再 base64，不能走普通文本读取。
  try {
    const prof = await collectProfile({ dataDir, fs, path, stateDir });
    if (prof.error) {
      errors.push('身份档案: ' + prof.error);
    } else {
      // 头像单独成 key，避免一个 key 超过分片上限（实测两图合计 736 KB）
      const { slim, extras } = splitProfile(prof.profile);
      col.files.profile = JSON.stringify(slim);
      stat['profile'] = Buffer.byteLength(col.files.profile, 'utf8');
      for (const [k, v] of Object.entries(extras)) {
        col.files[k] = v;
        stat[k] = Buffer.byteLength(v, 'utf8');
      }
      if (prof.notes && prof.notes.length) errors.push(...prof.notes.map((n) => '头像: ' + n));
      if (prof.info && prof.info.length) infos.push(...prof.info.map((n) => '头像已压缩（不影响同步）：' + n));
    }
  } catch (e) {
    errors.push('身份档案: ' + (e && e.message ? e.message : String(e)));
  }
  if (!col.ok && !Object.keys(col.files).length) {
    return { ok: false, error: '没有可同步的内容', errors };
  }

  const chunks = chunkify(col.files);
  const manifest = buildManifest(chunks, { owner: login || '' });

  const files = { [MANIFEST]: JSON.stringify(manifest, null, 1) };
  chunks.forEach((c, i) => { files[`chunk-${i}.json`] = JSON.stringify(c); });

  let target = gistId;
  if (!target) {
    const found = await findSyncGist(token);
    if (!found.ok) return { ok: false, error: found.error };
    target = found.id;
  }

  // 旧分片比现在多的话，要显式删掉，否则 git 历史里会一直留着
  let oldCount = 0;
  if (target) {
    const cur = await readManifest(token, target);
    if (cur.ok && Array.isArray(cur.manifest.chunks)) oldCount = cur.manifest.chunks.length;
  }
  for (let i = chunks.length; i < oldCount; i++) files[`chunk-${i}.json`] = null;

  const w = await writeGist(token, target, files, `CHATES 同步 · ${login || ''}`);
  if (!w.ok) {
    if (w.error === 'gist_gone') {
      // Gist 被删了，重建一个再推一次（一次重试，不多）
      const w2 = await writeGist(token, '', files, `CHATES 同步 · ${login || ''}`);
      if (!w2.ok) return { ok: false, error: w2.error };
      return { ok: true, id: w2.id, url: w2.url, manifest, errors: col.errors, infos, stat: col.stat };
    }
    return { ok: false, error: w.error };
  }
  return { ok: true, id: w.id, url: w.url, manifest, errors: col.errors, infos, stat: col.stat };
}

export async function pullAll(token, { gistId }) {
  let target = gistId;
  if (!target) {
    const found = await findSyncGist(token);
    if (!found.ok) return { ok: false, error: found.error };
    if (!found.id) return { ok: false, error: '还没有同步过，云端没有数据' };
    target = found.id;
  }
  const m = await readManifest(token, target);
  // 索引坏了不能让用户卡死：gist 里 chunk-*.json 还在，按文件名重建一份够用的
  let manifest = m.ok ? m.manifest : null;
  let rebuilt = false;
  if (!manifest) {
    const names = Object.keys((m.gist && m.gist.files) || {})
      .filter((n) => /^chunk-\d+\.json$/.test(n))
      .sort((a, b) => parseInt(a.slice(6), 10) - parseInt(b.slice(6), 10));
    if (!names.length) return { ok: false, error: m.error || '云端没有可用的分片' };
    manifest = { chunks: names.map((n) => ({ file: n })) };
    rebuilt = true;
  }

  const raw = {};
  for (const c of manifest.chunks || []) {
    const r = await readChunk(token, target, c.file);
    if (!r.ok) return { ok: false, error: r.error };
    Object.assign(raw, r.data);
  }

  // 把 knowledge/0…knowledge/N 这些分片拼回一个 { 相对路径: 内容 } 字典。
  // 不拼回去的话，调用方拿到的是 23 个散块，没法知道哪个文件属于哪一段。
  const files = {};
  const treeParts = {};
  for (const [k, v] of Object.entries(raw)) {
    const slash = k.indexOf('/');
    if (slash > 0 && /^\d+$/.test(k.slice(slash + 1))) {
      const base = k.slice(0, slash);
      (treeParts[base] = treeParts[base] || []).push([Number(k.slice(slash + 1)), v]);
    } else {
      files[k] = v;
    }
  }
  for (const [base, parts] of Object.entries(treeParts)) {
    parts.sort((a, b) => a[0] - b[0]);
    const merged = {};
    for (const [, blob] of parts) {
      try { Object.assign(merged, JSON.parse(blob)); } catch { /* 坏片跳过，下面靠计数报警 */ }
    }
    files[base] = merged;
  }

  // 把头像从独立 key 拼回 profile，调用方拿到的 profile 是完整的
  if (files.profile) {
    try {
      const prof = JSON.parse(files.profile);
      for (const f of ['user_avatar', 'assistant_avatar']) {
        const k = 'avatar-' + f;
        if (files[k]) {
          try { prof[f] = JSON.parse(files[k]); } catch { /* 坏片留 null */ }
          delete files[k];   // 收进 profile 后不再单独暴露
        }
      }
      files.profile = JSON.stringify(prof);
    } catch { /* profile 本身坏了，保留下面的完整性校验会报 */ }
  }

  // 完整性校验：manifest 里记了每片的 sha256，重算一遍对不上就报出来。
  // 不静默返回半份数据——那样用户会以为同步成功了，其实知识库缺一半。
  const bad = [];
  (manifest.chunks || []).forEach((c, i) => {
    if (c.sha256 && sha256OfChunk(raw, c.keys) !== c.sha256) bad.push(i);
  });

  return { ok: true, manifest, files, corruptChunks: bad, rebuilt };
}

/** 按 manifest 记的 keys 挑出原始字符串重算 sha256（序列化方式必须与 push 时一致） */
function sha256OfChunk(raw, keys) {
  const o = {};
  for (const k of keys || []) if (k in raw) o[k] = raw[k];
  return createHash('sha256').update(JSON.stringify(o), 'utf8').digest('hex');
}

/* ── 增量推送：只更新身份档案，不动知识库 ─────────────────────────
 *
 * 为什么单独做：保存头像/名字是高频道动作，若每次都走 pushAll，
 * 要重读 1023 个知识库文件 + 重算 22 片 sha256，用户改个头像等半分钟。
 *
 * 做法：拉现有 manifest → 找出所有「非 profile 相关」的 key 原样保留
 * → 只重切含 profile 的分片，其余分片文件一字不改。
 *
 * 实现上用「按 key 重组分片」而不是「按分片号复用」：分片号会漂移，
 * 但 manifest 里记着每片的 keys，可以精确知道哪些片要重算、哪些片可以照抄。
 * 照抄的片内容一个字节都不变，所以它们的 sha256 依然有效。
 */
export async function pushProfileOnly(token, { dataDir, fs, path, gistId, login, stateDir }) {
  const prof = await collectProfile({ dataDir, fs, path, stateDir });
  if (prof.error) return { ok: false, error: prof.error };

  const { slim, extras } = splitProfile(prof.profile);
  const newFiles = { profile: JSON.stringify(slim), ...extras };

  let target = gistId;
  if (!target) {
    const found = await findSyncGist(token);
    if (!found.ok) return { ok: false, error: found.error };
    target = found.id;
  }
  if (!target) {
    // 从没同步过 → 没有「保留旧片」这回事，直接全量推
    return pushAll(token, { dataDir, fs, path, gistId: '', login, stateDir });
  }

  const cur = await readManifest(token, target);
  if (!cur.ok) return { ok: false, error: cur.error };
  const oldChunks = cur.manifest.chunks || [];

  // 把旧分片全部读回来，才知道哪些 key 属于「要保留」的那部分
  const raw = {};
  for (const c of oldChunks) {
    const r = await readChunk(token, target, c.file);
    if (!r.ok) return { ok: false, error: '读取旧分片失败：' + r.error };
    Object.assign(raw, r.data);
  }

  // 丢掉所有 profile 相关 key（含旧的 avatar-* 与 profile），保留其余
  const PROFILE_KEYS = /^(profile|avatar-user_avatar|avatar-assistant_avatar)$/;
  const kept = {};
  for (const [k, v] of Object.entries(raw)) if (!PROFILE_KEYS.test(k)) kept[k] = v;

  // 保留部分按原样重新切（顺序稳定，切出来的片与旧片内容一致的部分可复用）
  const merged = { ...kept };
  for (const [k, v] of Object.entries(newFiles)) merged[k] = v;

  const keptChunks = chunkify(kept);
  const allChunks = chunkify(merged);

  // 逐片判断能不能照抄：内容与旧片相同的，直接引用旧文件名不重写
  const oldByHash = new Map();
  oldChunks.forEach((c) => { if (c.sha256) oldByHash.set(c.sha256, c); });

  const files = {};
  const manifestChunks = [];
  let reused = 0;
  allChunks.forEach((c, i) => {
    const body = JSON.stringify(c);          // c 是纯数据对象，keys 由 Object.keys(c) 得出
    const keys = Object.keys(c);
    const h = createHash('sha256').update(body, 'utf8').digest('hex');
    const name = `chunk-${i}.json`;
    // 只有「纯保留片」才可能命中；含 profile 的片一定变，必然重写
    const hasProfile = keys.some((k) => PROFILE_KEYS.test(k));
    const hit = !hasProfile && oldByHash.get(h);
    if (hit) {
      // 旧文件名可能与新号不同，用旧文件内容原地不动，manifest 指过去
      manifestChunks.push({ file: hit.file, keys, sha256: h, bytes: Buffer.byteLength(body, 'utf8') });
      reused++;
      return;
    }
    files[name] = body;
    manifestChunks.push({ file: name, keys, sha256: h, bytes: Buffer.byteLength(body, 'utf8') });
  });

  const manifest = buildManifestFromChunks(manifestChunks, { owner: login || '' });
  files[MANIFEST] = JSON.stringify(manifest, null, 1);

  // 旧片比现在多 → 删多余；已被复用但文件名不同的旧片不能删（manifest 还指着它）
  const referenced = new Set(manifestChunks.map((c) => c.file));
  const oldCount = oldChunks.length;
  const newCount = manifestChunks.length;
  for (const c of oldChunks) {
    if (!referenced.has(c.file) && !(c.file in files)) files[c.file] = null;
  }
  for (let i = newCount; i < oldCount; i++) {
    const nm = `chunk-${i}.json`;
    if (!referenced.has(nm)) files[nm] = null;
  }

  const w = await writeGist(token, target, files, `CHATES 身份同步 · ${login || ''}`);
  if (!w.ok) return { ok: false, error: w.error };

  return {
    ok: true, id: w.id, url: w.url, manifest,
    errors: (prof.notes || []).map((n) => '头像: ' + n),
    reused, rewritten: Object.keys(files).filter((k) => k !== MANIFEST && files[k] !== null).length,
  };
}

/** 用现成的片信息直接组 manifest（增量推时不能重算 keys，否则顺序会漂） */
function buildManifestFromChunks(chunks, { owner }) {
  // buildManifest 自己会算 file/keys/bytes/sha256，但它按 chunk-<i> 连续编号，
  // 而复用的旧片文件名可能与新序号不同（如复用 chunk-23 但现在是第 24 片），
  // 所以这里只借它的外壳，chunks 数组用我们算好的覆盖。
  const m = buildManifest(chunks.map(() => ({})), { owner });
  m.chunks = chunks.map((c) => ({ file: c.file, keys: c.keys, sha256: c.sha256, bytes: c.bytes }));
  return m;
}

/* ── 拉取落地：把 profile 里的头像 base64 还原成文件 ─────────────
 *
 * 为什么不直接写回 workspace.json 的 avatar URL：URL 里的 sha256 必须
 * 和新文件内容一致，否则 GET /api/workspace-ui/avatars/<name> 会 404。
 * 所以按「内容哈希」重新算文件名，写法与 panel-workspace.js 的上传接口完全一致。
 *
 * 返回新的 identity 片段（只有头像字段），调用方负责合并与写盘。
 */
export function materializeProfile(profile, { stateDir, fs, path }) {
  const out = {};
  const notes = [];
  for (const field of ['user_avatar', 'assistant_avatar']) {
    const v = profile && profile[field];
    if (!v) continue;
    if (v.kind === 'text') { out[field] = v.value; continue; }
    if (v.kind !== 'inline' || !v.b64) continue;
    try {
      const buf = Buffer.from(v.b64, 'base64');
      const ext = v.mime === 'image/png' ? 'png'
        : v.mime === 'image/gif' ? 'gif'
          : v.mime === 'image/webp' ? 'webp' : 'jpg';
      const name = createHash('sha256').update(buf).digest('hex') + '.' + ext;
      const dir = _join(stateDir, 'avatars');
      fs.mkdirSync(dir, { recursive: true });
      const dst = _join(dir, name);
      if (!fs.existsSync(dst)) fs.writeFileSync(dst, buf);
      out[field] = '/api/workspace-ui/avatars/' + name;
      notes.push(`${field}: 落地 ${Math.round(buf.length / 1024)} KB`);
    } catch (e) {
      notes.push(`${field}: 落地失败 ${e.message}`);
    }
  }
  return { identity: out, notes };
}
