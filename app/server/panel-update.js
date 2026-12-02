// 发布版更新检查（Windows / fpk 通用）。
// 只读 GitHub Release 的公开元数据，不做下载动作——下载交给 win/update.ps1 或用户手动。
// 设计取舍：
//   - 不缓存到磁盘，每次现查；Release API 匿名 60 次/小时足够面板按钮用
//   - 网络不通就返回 ok:false + 原因，不抛异常、不阻塞面板其他功能

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';

const REPO = 'vector9584/chates';
// GitHub 走自家中转（2026-12-02）：匿名 REST 是每出口 IP 60 次/小时，
// 面板按钮、顶栏版本标、门站首页三处一起刷，几分钟就能吃光配额，
// 之后所有人看到的都是 ok:false。中转端每小时才打一轮
// GitHub，缓存落盘，限流/断网时发上一轮数据并标 X-Relay-Cache: stale。
// 兜底只留「中转站整个挂了」这一条：直连 api.github.com 会重新吃掉配额，
// 等于把这个修复自己绕过去，所以不再保留直连。
// 中转地址由 env 覆盖：仓库里只放占位符，打包时由 release-tools 从 env CHATES_OAUTH_RELAY 注入。
// 不要退回直连 api.github.com（匿名 60 次/小时，一退就等于把配额问题重新引回来）。
const GH_RELAY_HOST = process.env.GH_RELAY_BASE || '__CHATES_OAUTH_RELAY__';
// 占位符没被替换 = 这个包没配中转，宁可显式报错也不要静默退回直连
const GH_RELAY = GH_RELAY_HOST.indexOf('__') === 0 ? '' : GH_RELAY_HOST.replace(/\/+$/, '') + '/api/gh';
const API = [
  `${GH_RELAY}/releases/latest`,
];
const TIMEOUT_MS = 12000;

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

// 版本比较：只比数字段，"0.20.0-win.6" 里 win 后面的数字也参与比较
function verParts(v) {
  return String(v || '')
    .replace(/^v/i, '')
    .split(/[^0-9]+/)
    .filter(Boolean)
    .map(Number);
}

// 读本机「已安装」版本 —— 顺序不能反（2026-11-30 血）。
//   1. TRIM_APPVER：fnOS 应用中心装 fpk 时注入的进程环境，应用面板显示的就是它，
//      唯一等于「你装的是哪一版」的数。代码被就地更新过也不会变。
//   2. /var/apps/<app>/manifest 的 version=：同一个数的落盘来源，进程环境丢了才轮到它。
//   3. version.json：Windows 安装包 / 开发检出才走这条（没有 fnOS 清单）。
// 之前只读 version.json，把「代码同步过、包没重装」的机器报成已装新版，
// 和应用面板显示的 1.20.8 打架 —— 那是自欺欺人，不是显示 bug。
function readInstallManifest() {
  const cands = [
    process.env.CHATES_INSTALL_MANIFEST,
    process.env.TRIM_APPMANIFEST,
    process.env.TRIM_APPDEST && join(process.env.TRIM_APPDEST, '..', 'manifest'),
    process.env.CHATES_APP_ROOT && join(process.env.CHATES_APP_ROOT, 'manifest'),
    '/var/apps/chates/manifest',
  ].filter(Boolean);
  for (const p of cands) {
    try {
      if (!existsSync(p)) continue;
      const m = readFileSync(p, 'utf8').match(/^\s*version\s*=\s*(\S+)\s*$/m);
      if (m && m[1]) return { tag: m[1].replace(/^v/i, ''), source: 'manifest', path: p };
    } catch {
      /* 换下一个候选 */
    }
  }
  return null;
}

export function readInstalledVersion() {
  const env = String(process.env.CHATES_APPVER || process.env.TRIM_APPVER || '').trim();
  if (env) return { tag: env.replace(/^v/i, ''), date: '', name: '', source: 'env' };

  const mf = readInstallManifest();
  if (mf) return { tag: mf.tag, date: '', name: '', source: 'manifest' };

  const roots = [
    process.env.CHATES_APP_ROOT,
    fileURLToPath(new URL('..', import.meta.url)),
  ].filter(Boolean);
  for (const root of roots) {
    for (const name of ['version.json', 'app/version.json']) {
      try {
        const p = join(root, name);
        if (!existsSync(p)) continue;
        const j = JSON.parse(readFileSync(p, 'utf8'));
        const tag = j.tag || j.version || '';
        if (!tag) continue;
        return { tag, date: j.date || j.published || '', name: j.name || '', source: 'version.json' };
      } catch {
        /* 换下一个候选 */
      }
    }
  }
  return null;
}

export function compareVersion(a, b) {
  const pa = verParts(a);
  const pb = verParts(b);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}

async function fetchLatest() {
  let lastErr = '';
  for (const url of API) {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
      const r = await fetch(url, {
        signal: ctl.signal,
        headers: { 'User-Agent': 'chates-panel', Accept: 'application/vnd.github+json' },
      }).finally(() => clearTimeout(timer));
      if (!r.ok) { lastErr = `HTTP ${r.status}`; continue; }
      const j = await r.json();
      if (!j || !j.tag_name) { lastErr = 'no tag_name'; continue; }
      return {
        tag: j.tag_name,
        name: j.name || j.tag_name,
        published: j.published_at || '',
        notes: String(j.body || '').slice(0, 4000),
        assets: (j.assets || []).map((a) => ({
          name: a.name,
          size: a.size,
          url: a.browser_download_url,
          downloads: a.download_count || 0,
        })),
      };
    } catch (e) {
      lastErr = e?.name === 'AbortError' ? 'timeout' : (e?.message || String(e));
    }
  }
  return { error: lastErr || 'unreachable' };
}

export function createUpdateHandler({ currentVersion, platform }) {
  return async function handleUpdate(req, path) {
    // GET /api/update/check —— 版本对比 + 该平台对应资产
    if (req.method === 'GET' && path === '/api/update/check') {
      const cur = typeof currentVersion === 'function' ? currentVersion() : currentVersion;
      const rel = await fetchLatest();
      if (rel.error) {
        return json({ ok: false, current: cur, error: rel.error });
      }
      const latest = rel.tag.replace(/^v/i, '');
      const outdated = compareVersion(cur, latest) < 0;
      // 按平台挑资产：Windows 看 Setup-*.zip，fnOS 看 *.fpk
      const want = platform === 'win32'
        ? (n) => /^HermesWin-Setup-.*\.zip$/i.test(n)
        : (n) => /\.fpk$/i.test(n);
      const picked = rel.assets.filter((a) => want(a.name));
      return json({
        ok: true,
        current: cur,
        latest: rel.tag,
        latestVersion: latest,
        outdated,
        published: rel.published,
        notes: rel.notes,
        assets: picked.length ? picked : rel.assets,
        pickup: picked.length ? 'matched' : 'none_for_platform',
      });
    }

    // GET /api/update/current —— 当前这份代码的发布版本（不联网，本地读）
    // 面板拿它渲染 GitHub 版标记：装的是发布版就显示 tag，跑源码开发就不显示。
    if (req.method === 'GET' && path === '/api/update/current') {
      try {
        const info = readInstalledVersion();
        if (!info || !info.tag) return json({ ok: false, error: 'not_a_release' });
        return json({ ok: true, ...info });
      } catch (e) {
        return json({ ok: false, error: e?.message || 'unreadable' });
      }
    }

    // GET /api/update/releases —— 最近几版，便于手动翻
    if (req.method === 'GET' && path === '/api/update/releases') {
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
        const r = await fetch(`${GH_RELAY}/releases?per_page=5`, {
          signal: ctl.signal,
          headers: { 'User-Agent': 'chates-panel', Accept: 'application/vnd.github+json' },
        }).finally(() => clearTimeout(timer));
        if (!r.ok) return json({ ok: false, error: `HTTP ${r.status}` });
        const list = await r.json();
        return json({
          ok: true,
          releases: (list || []).map((x) => ({
            tag: x.tag_name,
            name: x.name,
            published: x.published_at,
            prerelease: x.prerelease,
            assets: (x.assets || []).map((a) => ({ name: a.name, size: a.size, url: a.browser_download_url })),
          })),
        });
      } catch (e) {
        return json({ ok: false, error: e?.message || 'unreachable' });
      }
    }

    return null;
  };
}
