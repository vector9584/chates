/**
 * GitHub OAuth 登录与代用户建 issue
 *
 * 设计要点：
 *  - client_id / secret 只从 data/.env 现读（monitor 进程的 process.env 里没有 .env 的内容，
 *    只有子进程通过 mergeEnvFile 才拿得到）。secret 绝不写进代码、绝不返回前端、绝不进日志。
 *  - 用户 token 只存内存，不落盘。键是随机 state，值带到期时间（10 分钟）。
 *    state 用一次即焚（不管成功失败），防重放。
 *  - 建 issue 时用「用户的 token」，所以 issue 作者是用户本人，他能收到后续回复通知。
 *    GitHub 侧权限不够（403/404）时如实回报，不退化成用管理员 PAT 顶替 —— 那会让 issue
 *    显示成管理员提的，等于骗人。
 */

import { readFileSync, existsSync } from 'node:fs';

const AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
/**
 * 中转服务（2026-11-30 接上）。
 * 为什么必须有它：exe 里只有 client_id，没有 client_secret —— secret 若打进安装包，
 * 任何人解包就拿到，等于把 OAuth App 公开。所以回调不能落在客户端本机，
 * 而是落在一台中转服务器上，由它用 secret 换 token，
 * 客户端再用 state 轮询取走（一次性，取走即焚）。
 * 服务端代码 /opt/agent-site/oauth/app.py，端点 /github/{start,callback,poll}。
 */
/* 中转端地址：仓库里只放占位符，打包时由 release-tools 从 env CHATES_OAUTH_RELAY 注入。
   本机实例走 .env 的 GITHUB_OAUTH_RELAY_BASE（非机密，属应用配置）。
   取不到就当没开中转，退回本地换 token（那条路要 secret）。 */
const RELAY_DEFAULT = '__CHATES_OAUTH_RELAY__'; // 打包时被 replace 成真实 host
const RELAY_SETTING = 'GITHUB_OAUTH_RELAY_BASE';

function relayOrigin(configured, override) {
  const raw = [override, configured, process.env[RELAY_SETTING], RELAY_DEFAULT]
    .map(value => String(value || '').trim()).find(Boolean);
  try {
    const url = new URL(raw);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
        url.search || url.hash || !/^\/+$/u.test(url.pathname)) return '';
    return url.origin;
  } catch {
    return '';
  }
}
const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const API_BASE = 'https://api.github.com';

/** 申请的最小权限集合。gist 用于同步，public_repo 用于建 issue。 */
const SCOPE = 'gist public_repo';

/* ── 配置读取：每次现读，改 .env 不需要重启进程 ── */
function readEnvFile(envPath, keys) {
  const out = Object.fromEntries(keys.map((k) => [k, '']));
  try {
    if (!existsSync(envPath)) return out;
    const text = readFileSync(envPath, 'utf8');
    for (const k of keys) {
      const m = text.match(new RegExp('^' + k + '[ \\t]*=[ \\t]*([^\\r\\n]*)$', 'm'));
      if (m && m[1]) out[k] = m[1].trim().replace(/^["']|["']$/g, '');
    }
  } catch {}
  return out;
}

// 维护与更新检查复用登录的中转地址。保留已有的元数据专用环境变量覆盖。
export function githubApiBase(envPath) {
  const configured = envPath ? readEnvFile(envPath, [RELAY_SETTING])[RELAY_SETTING] : '';
  const origin = relayOrigin(configured, process.env.GH_RELAY_BASE);
  return origin ? `${origin}/api/gh` : '';
}

// Only the bundled service is known to also host the external access gateway.
export function bundledExternalAccessUrl() {
  if (!RELAY_DEFAULT.startsWith('https://')) return '';
  const origin = relayOrigin('', RELAY_DEFAULT);
  return origin ? `${origin}/remote/` : '';
}

export function oauthConfig(envPath) {
  const c = readEnvFile(envPath, [
    'GITHUB_OAUTH_CLIENT_ID',
    'GITHUB_OAUTH_CLIENT_SECRET',
    'GITHUB_OAUTH_REDIRECT',
    'GITHUB_OAUTH_RELAY',
    RELAY_SETTING,
  ]);
  const origin = relayOrigin(c[RELAY_SETTING]);
  const relayBase = origin ? `${origin}/oauth` : '';
  return {
    clientId: c.GITHUB_OAUTH_CLIENT_ID,
    clientSecret: c.GITHUB_OAUTH_CLIENT_SECRET,
    redirectUri: c.GITHUB_OAUTH_REDIRECT,
    // relay 开着（默认开）就只认 client_id：没有 secret 也能登录。
    // 关掉（GITHUB_OAUTH_RELAY=0）才走老的本地换 token，那条路要求本机有 secret。
    relay: (c.GITHUB_OAUTH_RELAY || '1') !== '0',
    relayBase,
    // 中转模式只要求中转地址：client_id/secret 都在服务器上，客户端不碰。
    // 老路才要求 client_id + secret + redirect。
    ready: Boolean(
      (c.GITHUB_OAUTH_RELAY || '1') !== '0'
        ? relayBase
        : c.GITHUB_OAUTH_CLIENT_ID && c.GITHUB_OAUTH_CLIENT_SECRET && c.GITHUB_OAUTH_REDIRECT
    ),
  };
}

/* ── state 仓库：内存，10 分钟过期，用一次即焚 ── */
const STATE_TTL_MS = 10 * 60 * 1000;
const stateStore = new Map();

function randState() {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return Buffer.from(b).toString('base64url');
}

function sweepStates(now) {
  for (const [k, v] of stateStore) if (v.exp <= now) stateStore.delete(k);
}

export function startAuth(envPath, { returnTo = '' } = {}) {
  const cfg = oauthConfig(envPath);
  if (!cfg.ready) return { ok: false, error: 'GitHub 登录未配置，请联系管理员' };

  const now = Date.now();
  sweepStates(now);
  const state = randState();
  stateStore.set(state, { exp: now + STATE_TTL_MS, returnTo: String(returnTo || '').slice(0, 300) });

  // 走中转：先把 state 交给中转登记，再让浏览器去 GitHub。
  // 中转用服务器上的 secret 建授权地址并保管 token，本机既不存 secret 也不当回调。
  // 这样 state 在两边一致，poll 一开始就是 pending，而不是「expired」喊 120 秒。
  if (cfg.relay) {
    return { ok: true, url: cfg.relayBase + '/github/start?state=' + encodeURIComponent(state), state };
  }

  // 老路（GITHUB_OAUTH_RELAY=0）：本机直连，需要 client_secret。
  const u = new URL(AUTHORIZE_URL);
  u.searchParams.set('client_id', cfg.clientId);
  u.searchParams.set('redirect_uri', cfg.redirectUri);
  // 权限只要两项，都是最小可用：
  //   public_repo —— 在公开仓建 issue（问题反馈）
  //   gist        —— 建秘密 Gist 存同步数据（配置/档案/知识库）
  // 不使用 repo 全量权限：那会让授权页提示「读写你所有仓库」，太重。
  u.searchParams.set('scope', SCOPE);
  u.searchParams.set('state', state);
  return { ok: true, url: u.toString(), state };
}

/**
 * 取最近一个还没过期的 state。
 *
 * 为什么需要这个出口：中转模式（默认开）的授权页在自己域上显示「授权成功」就停住，
 * 不回跳本机。本机唯一的接手方式是主动拿 state 去 /github/poll 要 token，
 * 可 state 是这里生成的、只出现在那一跳的地址栏里 —— 前端弹窗跨域读不到，
 * 于是出现「GitHub 显示授权成功、回到面板还是没登录」（主人 2026-12-01 实测）。
 * 前端点完登录立刻问一次这个函数暴露的端点，再 poll，才真正接上。
 */
export function lastPendingState() {
  const now = Date.now();
  sweepStates(now);
  let best = "";
  let exp = 0;
  for (const [k, v] of stateStore) {
    if (v.exp > exp) { best = k; exp = v.exp; }
  }
  return best;
}

/**
 * 只读 state 里存的 returnTo，不消费。
 *
 * 中转模式下 callback 那一跳是服务器发起的 302，得靠这里把用户送回点登录时所在的
 * 页面（手机整页跳转会丢掉当前会话视图，落回首页等于「原来的会话全没了」）。
 * 真正消费 state 的是后面的 /poll，所以这里只能读、不能删。
 */
export function peekReturnTo(state) {
  const now = Date.now();
  sweepStates(now);
  const hit = stateStore.get(String(state || ''));
  if (!hit || hit.exp <= now) return '';
  return hit.returnTo || '';
}

/** 取走并销毁 state（无论调用方后续是否成功） */
function consumeState(state) {
  const now = Date.now();
  sweepStates(now);
  const hit = stateStore.get(String(state || ''));
  if (!hit) return null;
  stateStore.delete(String(state));
  if (hit.exp <= now) return null;
  return hit;
}

/* ── 用 code 换 access_token ── */
async function exchangeCode(cfg, code) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      code,
      redirect_uri: cfg.redirectUri,
    }),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, error: 'GitHub 返回非 JSON：' + text.slice(0, 120) };
  }
  if (data.error) {
    return { ok: false, error: data.error_description || data.error };
  }
  if (!data.access_token) return { ok: false, error: 'GitHub 未返回 access_token' };
  return {
    ok: true,
    token: data.access_token,
    scope: data.scope || '',
    tokenType: data.token_type || 'bearer',
  };
}

async function fetchUser(token) {
  const res = await fetch(API_BASE + '/user', {
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'chates-panel',
    },
  });
  if (!res.ok) {
    return { ok: false, error: '取用户信息失败 HTTP ' + res.status };
  }
  const u = await res.json();
  return { ok: true, login: u.login, name: u.name || u.login, avatar: u.avatar_url || '' };
}

/* ── 真实权限核验 ─────────────────────────────────────────────
   cookie 里的 scope 只是登录当时抄下来的字符串，中转模式经常是空串，
   而能不能写 gist 只看 token 本身。所以别信字符串，直接拿 token 打一次
   /gists：200 就是有 gist 权限，401/403 才是真的没权限。 */
export async function probeGistAccess(token) {
  if (!token) return { ok: false, status: 0, error: '缺少令牌' };
  try {
    const res = await fetch(`${API_BASE}/gists?per_page=1`, {
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'chates-panel',
      },
    });
    const scopes = String(res.headers.get('x-oauth-scopes') || '')
      .split(',').map((s) => s.trim()).filter(Boolean);
    if (res.status === 200) return { ok: true, status: 200, scopes };
    if (res.status === 401) return { ok: false, status: 401, scopes, error: 'GitHub 授权已失效，请退出后重新登录' };
    return {
      ok: false, status: res.status, scopes,
      error: '这个令牌没有 gist 权限（scope：' + (scopes.join(',') || '读不到') + '）',
    };
  } catch (e) {
    return { ok: false, status: 0, error: '连不上 GitHub：' + ((e && e.message) || e) };
  }
}

/* ── 中转模式：轮询服务器取 token ── */
/**
 * 本地换 token 要求本机有 client_secret；中转模式下本机没有 secret，
 * 只能问服务器要：state 是自己生成的，服务器认这个 state 才给 token。
 * 一次性：服务器交付即删，所以这里失败重试没意义 —— 直接如实报错。
 */
export async function pollRelayToken(envPath, state, { timeoutMs = 120000, intervalMs = 1500 } = {}) {
  const cfg = oauthConfig(envPath);
  const url = cfg.relayBase + '/github/poll?state=' + encodeURIComponent(String(state || ''));
  const deadline = Date.now() + timeoutMs;
  let last = '等待授权';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { headers: { Accept: 'application/json' } });
      const data = await res.json().catch(() => ({}));
      if (data && data.status === 'ok' && data.token) {
        const usr = await fetchUser(data.token);
        if (!usr.ok) return { ok: false, error: usr.error };
        return {
          ok: true,
          login: usr.login,
          name: usr.name,
          avatar: usr.avatar,
          token: data.token,
          scope: data.scope || '',
        };
      }
      if (data && data.status === 'error') return { ok: false, error: data.error || '授权失败' };
      if (data && data.status) last = data.status;
    } catch (e) {
      last = '连不上中转服务：' + ((e && e.message) || e);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return { ok: false, error: '等待授权超时（' + last + '），请重新点击登录' };
}

/**
 * 回调处理：校验 state → 换 token → 取身份
 * 返回 { ok, login, name, avatar, token, returnTo } 或 { ok:false, error }
 */
export async function handleCallback(envPath, { code, state }) {
  const cfg = oauthConfig(envPath);
  if (!cfg.ready) return { ok: false, error: 'GitHub 登录未配置' };

  const saved = consumeState(state);
  if (!saved) return { ok: false, error: '登录已过期或被重复使用，请重新点击提交' };

  // 中转模式下回调落在服务器上，本机根本没收到 code —— state 即凭据。
  if (cfg.relay) {
    const got = await pollRelayToken(envPath, state);
    if (!got.ok) return { ok: false, error: got.error };
    return { ...got, returnTo: saved.returnTo || '' };
  }

  if (!code) return { ok: false, error: 'GitHub 未返回授权码（可能用户取消了授权）' };

  const ex = await exchangeCode(cfg, code);
  if (!ex.ok) return { ok: false, error: ex.error };

  const usr = await fetchUser(ex.token);
  if (!usr.ok) return { ok: false, error: usr.error };

  return {
    ok: true,
    login: usr.login,
    name: usr.name,
    avatar: usr.avatar,
    token: ex.token,
    scope: ex.scope,
    returnTo: saved.returnTo || '',
  };
}

/* ── 建 issue（以用户身份） ── */
export async function createIssueAsUser(token, repo, { title, body, labels = [] }) {
  if (!token) return { ok: false, error: '缺少用户授权，请先登录 GitHub' };
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    return { ok: false, error: '仓库名不合法：' + String(repo) };
  }
  const res = await fetch(`${API_BASE}/repos/${repo}/issues`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'chates-panel',
    },
    body: JSON.stringify({ title, body, labels: labels.filter(Boolean) }),
  });

  const text = await res.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {}

  if (res.status === 201 && data.number) {
    return { ok: true, number: data.number, url: data.html_url, author: data.user?.login || '' };
  }
  if (res.status === 401) {
    return { ok: false, error: 'GitHub 授权已失效，请重新登录后提交' };
  }
  if (res.status === 403) {
    return { ok: false, error: '你的 GitHub 账号没有在该仓库提 issue 的权限（403）' };
  }
  if (res.status === 404) {
    return { ok: false, error: '仓库不存在或无权限（404）：' + repo };
  }
  return {
    ok: false,
    error: `GitHub 拒绝（HTTP ${res.status}）：${(data.message || text).slice(0, 160)}`,
  };
}

/** 板块 id → GitHub label。
 * 为什么加 area: 前缀：label 列表要和 bug/enhancement 这类常用 label 并存，
 * 裸用「对话」「面板」在列表里分不清是板块还是别的分类，前缀一看就懂。
 * GitHub 对不存在的 label 会自动创建，所以这里不需要先去仓库建好。 */
const AREA_LABELS = {
  chat: 'area:对话', 'chat-session': 'area:对话-会话', 'chat-tree': 'area:对话-会话树',
  'chat-panel': 'area:对话-面板', 'chat-input': 'area:对话-输入框',
  'chat-render': 'area:对话-渲染', 'chat-stream': 'area:对话-流式',
  panel: 'area:面板', 'panel-nav': 'area:面板-导航', 'panel-model': 'area:面板-模型',
  'panel-skill': 'area:面板-技能', 'panel-memory': 'area:面板-记忆',
  'panel-cron': 'area:面板-定时任务', 'panel-file': 'area:面板-文件',
  'panel-voice': 'area:面板-语音', 'panel-theme': 'area:面板-主题',
  channel: 'area:渠道', 'channel-config': 'area:渠道-配置', 'channel-recv': 'area:渠道-收不到',
  'channel-send': 'area:渠道-发不出', 'channel-media': 'area:渠道-图片语音',
  runtime: 'area:运行', 'runtime-start': 'area:运行-启动', 'runtime-update': 'area:运行-更新',
  'runtime-perf': 'area:运行-性能', 'runtime-error': 'area:运行-报错',
  other: 'area:其他', 'other-feature': 'area:其他-建议', 'other-doc': 'area:其他-文档',
  'other-misc': 'area:其他-杂项',
};

export function areaToLabel(area) {
  const k = String(area || '').trim();
  if (!k) return '';
  if (AREA_LABELS[k]) return AREA_LABELS[k];
  // 前端直接传完整 label（如已带 area: 前缀）时原样放行；
  // 认不出的 id 一律不猜，宁可只留 user-report，也不往仓库塞脏 label。
  if (k.startsWith('area:') && /^[\w:.\u4e00-\u9fa5-]+$/.test(k)) return k;
  return '';
}

/** 组装 issue 正文：把用户在面板填的字段搬成 GitHub 看得懂的样子 */
export function buildIssueBody({ name, categoryLabel, detail, context, login }) {
  const lines = [];
  lines.push(String(detail || '').trim());
  lines.push('');
  lines.push('---');
  lines.push('**提交信息**');
  lines.push('');
  /* 面板已经不问名字了，提交人就是登录账号本身，别拼出「提交人：（GitHub @x）」 */
  const who = (name && login && name !== login) ? `${name}（GitHub @${login}）`
    : (login ? `@${login}` : (name || '未署名'));
  lines.push('- 提交人：' + who);
  if (categoryLabel) lines.push('- 板块：' + categoryLabel);
  if (context?.version) lines.push('- 面板版本：' + context.version);
  if (context?.platform) lines.push('- 平台：' + context.platform);
  if (context?.ua) lines.push('- 浏览器：' + context.ua);
  lines.push('- 时间：' + new Date().toISOString());
  lines.push('');
  lines.push('_由面板「问题反馈」提交，作者为提交人本人_');
  return lines.join('\n');
}
