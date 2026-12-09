/* panel-gh-user.js —— 右上角账号按钮 / 头像菜单 / 档案同步面板
 *
 * 三件事：
 *   1. 未登录显示人形图标，登录后换成 GitHub 头像
 *   2. 点头像弹出菜单：账号信息、档案同步、提交问题、退出登录
 *   3. 同步面板：显示云端状态，一键上传 / 下载
 *
 * 数据全部来自 /api/sync/status，不做本地缓存——头像和登录态以服务端 cookie 为准，
 * 前端只负责画，避免出现「界面说登录了其实 token 过期」。
 */
(function () {
  'use strict';

  /* 基址必须跟着面板真实挂载路径走。之前这里自己拼 window.PW_BASE，
     可那个全局变量全站没人定义 —— API 退化成裸 '/api'，请求打到站点根被
     鉴权拦下，界面就永远停在「未同步」。apiUrl() 是 core/api.js 里的
     唯一基址入口，带 /app/xxx 兜底。 */
  const API = apiUrl('/api');
  const $ = (s) => document.querySelector(s);

  let state = { logged_in: false, login: '', avatar: '', gist: null, items: [] };
  let menuEl = null;
  let syncEl = null;
  let syncBusy = '';   // '' | 'push' | 'pull' —— 在途的是哪一次，重开面板据此禁用按钮
  /* 上一次同步的结果，重开面板要能看见。
     面板会在点完立刻关掉（进度看头像上的圈），所以「失败原因」不能只写进
     已经消失的 DOM —— 主人要求它落在同步卡片那行说明文字里（2026-11-29）。 */
  let lastResult = null;   // null | { ok:bool, msg:html, err:string }

  /* ── 状态刷新 ───────────────────────────────────────────── */
  async function refresh() {
    try {
      const r = await fetch(API + '/sync/status', { credentials: 'same-origin' });
      if (!r.ok) return;
      state = await r.json();
    } catch { return; }
    const previousLogin = window.__GH_LOGIN__ || '';
    paint();
    if (window.__GH_LOGIN__ && window.__GH_LOGIN__ !== previousLogin) {
      window.dispatchEvent(new Event('chates:gh-account-ready'));
    }
    /* 云端索引坏了必须主动挂红圈：等主人自己悬停才发现，等于没提示。
       静默挂圈（quiet），不然每次刷新都弹一次气泡。 */
    const g = state.gist;
    if (g && g.error && !syncBusy) {
      setRing('sync-fail', '云端索引待修复：' + g.error, true);
      // 索引坏了是当前真实问题，优先级高于面板上残留的上一次操作结果
      if (syncEl) setNote(errNote(g));
    }
  }

  function paint() {
    const btn = $('#btnGhUser');
    if (!btn) return;
    /* 把登录名挂到全局：反馈面板要显示「以 @xxx 提交」，
       它和这里是两个独立脚本，闭包里的 state 拿不到。 */
    try { window.__GH_LOGIN__ = state.logged_in ? (state.login || '') : ''; } catch (e) {}
    const icon = $('#ghUserIconGuest');
    const img = $('#ghUserAvatar');
    if (state.logged_in && state.avatar) {
      if (icon) icon.style.display = 'none';
      img.src = state.avatar;
      img.style.display = 'block';
      // 失败态的红圈和错误提示不能被一次重绘抹掉，只有下次发起同步才清
      if (!btn.classList.contains('sync-fail')) btn.title = state.login || '已登录';
      btn.classList.add('logged-in');
    } else {
      if (icon) icon.style.display = 'block';
      img.style.display = 'none';
      img.removeAttribute('src');
      // 同步失败的红圈/气泡同样不能被未登录态的重绘抹掉
      if (!btn.classList.contains('sync-fail')) btn.title = '登录 GitHub';
      btn.classList.remove('logged-in');
    }
  }

  /* ── 同步状态环 ───────────────────────────────────────────
     状态挂在头像按钮上，不在同步卡片里——卡片关掉了请求照样在跑，
     圈还在呼吸就说明还没结束（主人 2026-11-29）。 */
  const RING = ['syncing', 'sync-fail'];
  let ringTimer = 0;

  /* 失败提示走自绘气泡，不用按钮的 title —— 按钮上有 overflow:hidden
     （裁头像用的），原生 tooltip 在部分浏览器里要悬停一两秒才出来，
     主人反馈「移上去只有一个问号光标、看不到具体错误」（2026-11-29）。 */
  let tipEl = null;
  let tipHideTimer = 0;

  function ensureTip() {
    if (tipEl && tipEl.isConnected) return tipEl;
    tipEl = document.createElement('div');
    tipEl.className = 'gh-sync-tip';
    tipEl.setAttribute('role', 'tooltip');
    document.body.appendChild(tipEl);
    return tipEl;
  }

  function placeTip() {
    const btn = $('#btnGhUser');
    if (!btn || !tipEl) return;
    const r = btn.getBoundingClientRect();
    tipEl.style.top = Math.round(r.bottom + 8) + 'px';
    tipEl.style.right = Math.round(Math.max(8, window.innerWidth - r.right)) + 'px';
  }

  function showTip() {
    if (!tipEl || !tipEl.textContent) return;
    placeTip();
    tipEl.classList.add('on');
  }

  function hideTip() { if (tipEl) tipEl.classList.remove('on'); }

  /** 写提示文案；传空串即彻底清掉。auto=false 时只备好内容，等鼠标悬停才显示 */
  function setTip(text, auto) {
    const t = ensureTip();
    t.textContent = text || '';
    clearTimeout(tipHideTimer);
    if (!text) { hideTip(); return; }
    if (auto === false) return;
    // 失败后先自己亮几秒，不用主人去猜要往哪儿悬停
    showTip();
    tipHideTimer = setTimeout(hideTip, 6000);
  }

  /* 失败的红圈要一直挂着，直到下一次发起同步为止 —— 四秒就淡掉等于没提示。
     具体错在哪挂在气泡上，鼠标放到头像上就能看见（主人 2026-11-29）。 */
  function setRing(name, errText, quiet) {
    const btn = $('#btnGhUser');
    if (!btn) return;
    RING.forEach((c) => btn.classList.remove(c));
    clearTimeout(ringTimer);
    if (!name) {
      btn.title = state.logged_in ? (state.login || '已登录') : '登录 GitHub';
      setTip('');
      return;
    }
    btn.classList.add(name);
    if (name === 'syncing') {
      btn.title = '正在同步到 GitHub…';
      setTip('');
    } else {
      const text = String(errText || '未知错误');
      btn.title = text;
      // quiet：刷新状态时只挂圈、备好气泡内容，不主动弹（免得每次刷新都糊一脸提示）
      setTip('同步失败：' + text, quiet ? false : undefined);
    }
  }

  /* ── 菜单 ───────────────────────────────────────────────── */
  function closeMenu() {
    if (menuEl) { menuEl.remove(); menuEl = null; }
    document.removeEventListener('click', onDocClick, true);
  }

  function onDocClick(e) {
    if (!menuEl) return;
    if (menuEl.contains(e.target) || e.target.closest('#btnGhUser')) return;
    closeMenu();
  }

  window.pwUserMenuToggle = function (ev) {
    if (ev) ev.stopPropagation();
    if (menuEl) { closeMenu(); return; }
    openMenu();
  };

  function openMenu() {
    const btn = $('#btnGhUser');
    if (!btn) return;
    closeMenu();

    menuEl = document.createElement('div');
    menuEl.className = 'gh-user-menu';
    menuEl.innerHTML = state.logged_in
      ? `
        <div class="gh-user-head">
          <img src="${esc(state.avatar)}" alt="">
          <div>
            <div class="gh-user-name">${esc(state.login || '')}</div>
            <div class="gh-user-sub">已连接 GitHub</div>
          </div>
        </div>
        <div class="gh-user-sep"></div>
        <button class="gh-user-item" data-act="sync">
          <span>档案同步</span>
          <span class="gh-user-hint">${esc(syncHint())}</span>
        </button>
        <button class="gh-user-item rich" data-act="issue">
          <span class="gh-user-ic" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 9.6 9.6 0 0 1-3.4-.6L3.5 21l1.7-4.3A8.4 8.4 0 0 1 12 3.1a8.4 8.4 0 0 1 9 8.4z"/><path d="M9.6 9.6a2.5 2.5 0 1 1 3.4 2.3c-.6.3-1 .9-1 1.6v.3"/><path d="M12 17h.01"/></svg></span>
          <span class="gh-user-txt">
            <span class="gh-user-t">问题反馈</span>
          </span>
          <span class="gh-user-arrow" aria-hidden="true">›</span>
        </button>
        <div class="gh-user-sep"></div>
        <button class="gh-user-item danger" data-act="logout"><span>退出登录</span></button>
      `
      : `
        <div class="gh-user-guest">
          <div class="gh-user-guest-t">还没登录 GitHub</div>
          <div class="gh-user-guest-d">登录后可以把档案存进你自己的 GitHub，换设备也能取回。</div>
        </div>
        <button class="gh-user-item rich" data-act="issue">
          <span class="gh-user-ic" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 9.6 9.6 0 0 1-3.4-.6L3.5 21l1.7-4.3A8.4 8.4 0 0 1 12 3.1a8.4 8.4 0 0 1 9 8.4z"/><path d="M9.6 9.6a2.5 2.5 0 1 1 3.4 2.3c-.6.3-1 .9-1 1.6v.3"/><path d="M12 17h.01"/></svg></span>
          <span class="gh-user-txt">
            <span class="gh-user-t">问题反馈</span>
            <span class="gh-user-d">不用先登录</span>
          </span>
          <span class="gh-user-arrow" aria-hidden="true">›</span>
        </button>
        <div class="gh-user-sep"></div>
        <button class="gh-user-item primary" data-act="login"><span>用 GitHub 登录</span></button>
      `;

    document.body.appendChild(menuEl);
    const rect = btn.getBoundingClientRect();
    menuEl.style.top = (rect.bottom + 8) + 'px';
    menuEl.style.right = Math.max(8, window.innerWidth - rect.right) + 'px';

    menuEl.addEventListener('click', async (e) => {
      const el = e.target.closest('[data-act]');
      if (!el) return;
      const act = el.dataset.act;
      closeMenu();
      if (act === 'login') doLogin();
      else if (act === 'logout') doLogout();
      else if (act === 'issue') openIssue();
      else if (act === 'sync') openSync();
    });

    setTimeout(() => document.addEventListener('click', onDocClick, true), 0);
  }

  /* 登录入口两条路：
     - 本机配了 OAuth（服务端有自己的 client_id/secret）→ 跳 GitHub 授权页
     - 没配（分发版 exe/fpk 必然没配，secret 不能进安装包）→ 令牌登录
     以前这里无条件跳 /auth/github/start，未配置时用户只看到一屏 JSON 错误，
     等于「登录功能不存在」（主人 2026-11-29 实测）。
     2026-12-01：改开独立弹窗。原来 `location.href` 整页跳走，授权回来整页重载，
     正在看的会话、草稿、滚动位置全丢（主人原话「你把原来的会话都弄没了」）。 */
  async function doLogin() {
    const back = location.pathname + location.search;
    let configured = false;
    try {
      const r = await fetch(API + '/auth/github/status', { cache: 'no-store' });
      const j = await r.json();
      configured = !!(j && j.configured);
    } catch { /* 状态拿不到就走令牌，别把入口堵死 */ }
    if (!configured) { openTokenLogin(); return; }
    const url = API + '/auth/github/start?return_to=' + encodeURIComponent(back);
    /* 2026-12-01 晚（对话 3）：移动端一律整页跳转，不开小窗。
       `if (!w)` 这条兜底判的是「有没有拿到句柄」，而 iOS Safari / Android Chrome
       拿到的是非 null 的 WindowProxy，只是对它的 location 赋值被拦下 —— 窗口停在
       about:blank，手机上看到的就是一片白。只有微信/QQ 内置浏览器才真返回 null，
       所以按句柄判空永远兜不到移动端。pointer:fine 判据顺带覆盖了平板和触屏笔电。 */
    const isDesktopApp = window.CHATES_SHELL?.isDesktop === true;
    const isMobile = !isDesktopApp && (/Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
      || (window.matchMedia && !window.matchMedia('(pointer:fine)').matches));
    if (isMobile) {
      try { sessionStorage.setItem('chates:gh-from-avatar', '1'); } catch { /* 隐私模式禁用存储，照跳 */ }
      location.href = url;   // 整页跳转，回来靠 return_to 落回原页面
      return;
    }
    // 桌面壳允许本机 OAuth 入口直接开窗，授权重定向发生在小窗内。
    const w = window.open(isDesktopApp ? url : '', 'chatesGhLogin',
      'width=520,height=680,menubar=no,toolbar=no,location=yes,status=no');
    if (!w) {
      if (isDesktopApp) {
        window.ui?.toast?.('无法打开 GitHub 登录窗口，请重试');
      } else {
        location.href = url;
      }
      return;
    }
    if (!isDesktopApp) {
      try { w.location.href = url; } catch { w.location = url; }
    }
    closeMenu();
    /* 2026-12-01：中转模式下授权页停在 <chates-relay-host>，成功后那一跳落回
       本机 /auth/github/callback?gh_pending=<state>。这个轮询以前只在问题反馈面板里
       有，头像菜单这条路根本没人接 —— 于是「GitHub 说授权成功、面板还是未登录」。
       这里同时盯三件事：①小窗被关掉（用户放弃或授权完自己关了）；②当前页地址
       出现 gh_pending（整页跳转那条退路）；③最多等两分钟，然后主动去换 token。 */
    let wClosed = false;
    let done = false;
    const timer = setInterval(() => {
      try { if (w.closed) { wClosed = true; clearInterval(timer); } } catch {}
    }, 500);
    const stopWatch = () => { done = true; clearInterval(timer); window.removeEventListener('message', onMsg); };
    const onMsg = (ev) => {
      if (ev.origin === location.origin && ev.data && ev.data.type === 'chates:gh-login') {
        stopWatch();
        waitRelayLogin();
      }
    };
    window.addEventListener('message', onMsg);
    // 小窗被关掉（授权完了、或者用户放弃）就不再干等，直接去问一次结果
    const closer = setInterval(() => {
      if (done) { clearInterval(closer); return; }
      if (wClosed) { clearInterval(closer); stopWatch(); waitRelayLogin(); }
    }, 700);
    // 兜底：轮询自己盯满两分钟就结束，别留下监听
    setTimeout(() => { if (!done) stopWatch(); }, 125000);
    waitRelayLogin().finally(() => { if (!done) stopWatch(); });
  }

  /* 中转模式下授权页停在 <chates-relay-host> 上显示「授权成功」，不回跳本机。
     state 只出现在那一跳的地址栏里、弹窗跨域读不到，于是「GitHub 说授权成功、
     面板还是没登录」。这里先拿本机最近一次的 state，再拿它去 /poll 换 token —— 
     /poll 内部会等中转把 token 交付（最长两分钟），成功即 Set-Cookie 并回身份。 */
  let relayBusy = false;
  async function waitRelayLogin() {
    if (relayBusy) return;
    relayBusy = true;
    const t0 = Date.now();
    try {
      while (Date.now() - t0 < 120000) {
        await new Promise((r) => setTimeout(r, 2000));
        let st = '';
        try {
          const j = await (await fetch(API + '/auth/github/pending', { cache: 'no-store' })).json();
          st = (j && j.state) || '';
        } catch { /* 抖动，下一轮再问 */ }
        if (!st) continue;
        try {
          const r = await fetch(API + '/auth/github/poll?state=' + encodeURIComponent(st), { cache: 'no-store' });
          const j = await r.json().catch(() => ({}));
          if (j && j.ok) { refresh(); break; }
          if (j && j.error) { break; }   // 过期/失败，别拿同一个 state 死循环
        } catch { /* poll 可能长挂到超时，下一轮重来 */ }
      }
    } finally {
      relayBusy = false;
    }
  }

  /* ── 令牌登录 ────────────────────────────────────────────────
     令牌只 POST 给本机后端，后端校验后封进 HttpOnly cookie；前端不留副本。 */
  let tokenEl = null;
  function closeToken() {
    if (tokenEl) { tokenEl.remove(); tokenEl = null; }
  }
  function openTokenLogin() {
    closeToken();
    const wrap = document.createElement('div');
    wrap.className = 'gh-user-menu';
    wrap.style.cssText = 'position:fixed;top:70px;right:16px;width:350px;padding:14px;z-index:9999';
    wrap.innerHTML = `
      <div class="gh-user-guest">
        <div class="gh-user-guest-t">用 GitHub 令牌登录</div>
        <div class="gh-user-guest-d">这台机器没配 OAuth 应用。去 GitHub「设置 → Developer settings → Personal access tokens」建一个，勾 <b>public_repo</b> 和 <b>gist</b>，把令牌粘到下面。</div>
      </div>
      <input id="ghTokenInput" type="password" placeholder="ghp_… 或 github_pat_…" autocomplete="off" spellcheck="false"
             style="width:100%;box-sizing:border-box;margin:10px 0;padding:8px 10px;border-radius:8px;border:1px solid rgba(255,255,255,.16);background:rgba(0,0,0,.25);color:inherit;font-size:13px;font-family:inherit">
      <div id="ghTokenNote" style="margin:0 0 8px;font-size:12px;color:var(--danger,#e5534b);min-height:1em"></div>
      <div style="display:flex;gap:8px">
        <button class="gh-user-item primary" id="ghTokenSave" style="flex:1;justify-content:center">保存并登录</button>
        <button class="gh-user-item" id="ghTokenCancel" style="flex:0 0 auto">取消</button>
      </div>`;
    document.body.appendChild(wrap);
    tokenEl = wrap;
    const input = wrap.querySelector('#ghTokenInput');
    const note = wrap.querySelector('#ghTokenNote');
    wrap.querySelector('#ghTokenCancel').onclick = closeToken;
    wrap.querySelector('#ghTokenSave').onclick = async () => {
      const t = String(input.value || '').trim();
      if (!t) { note.textContent = '先粘一个令牌'; return; }
      note.style.color = '';
      note.textContent = '校验中…';
      try {
        const r = await fetch(API + '/auth/github/token', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: t }),
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.ok) { note.textContent = j.error || ('HTTP ' + r.status); return; }
        closeToken();
        await refresh();
        if (window.ui && ui.toast) ui.toast('已登录 ' + (j.login || ''));
      } catch (e) {
        note.textContent = '登录失败：' + ((e && e.message) || e);
      }
    };
    setTimeout(() => { try { input.focus(); } catch (e) {} }, 30);
  }

  async function doLogout() {
    try { await fetch(API + '/auth/github/logout', { method: 'POST', credentials: 'same-origin' }); } catch {}
    state = { logged_in: false, login: '', avatar: '', gist: null, items: state.items };
    paint();
    // 退出登录不该继续挂着上一次同步的失败红圈：那是上一个账号的账
    setRing(null);
  }

  function openIssue() {
    if (typeof window.pwIssueOpen === 'function') window.pwIssueOpen();
    else alert('反馈面板未加载');
  }

  /* ── 同步面板 ───────────────────────────────────────────── */
  function fmtBytes(n) {
    if (!n) return '0 B';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(2) + ' MB';
  }

  /* 后端给的是 'YYYY-MM-DD HH:mm:ss'，Safari 不认这种带空格的写法，
     必须换成 ISO 的 T 才能 new Date()。不换的话 iOS 上直接显示原始字符串。 */
  function toDate(s) {
    if (s instanceof Date) return s;
    if (typeof s === 'number') return new Date(s);
    let t = String(s || '').trim();
    if (!t) return new Date(NaN);
    if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(t)) t = t.replace(/\s+/, 'T');
    return new Date(t);
  }

  function fmtTime(s) {
    if (!s) return '—';
    const d = toDate(s);
    if (isNaN(d)) return s;
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  /* 菜单里那行提示放的是「什么时候同步的」，不是「同步过没有」——
     主人要的是能一眼看出这批档案是不是今天的。今天的只给时:分，
     往前的补上 月-日，够看又不占宽度。 */
  function hintTime(s) {
    const d = toDate(s);
    if (isNaN(d)) return '';
    const p = (x) => String(x).padStart(2, '0');
    const now = new Date();
    const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
    return d.toDateString() === now.toDateString() ? hm : `${d.getMonth() + 1}-${p(d.getDate())} ${hm}`;
  }

  function syncHint() {
    if (syncBusy) return '同步中…';
    const g = state.gist;
    if (g && g.error) return '索引待修复';
    if (g && g.updated_at) {
      const t = hintTime(g.updated_at);
      return t ? `已同步 · ${t}` : '已同步';
    }
    return '未同步';
  }

  function closeSync() {
    if (syncEl) { syncEl.remove(); syncEl = null; }
  }

  function openSync() {
    closeSync();
    syncEl = document.createElement('div');
    syncEl.className = 'gh-sync-mask';
    syncEl.innerHTML = `
      <div class="gh-sync-box">
        <div class="gh-sync-head">
          <span>档案同步</span>
          <button class="gh-sync-x" data-x>×</button>
        </div>
        <div class="gh-sync-body">
          <div class="gh-sync-state" data-state>读取云端状态…</div>
          <div class="gh-sync-items" data-items></div>
          <div class="gh-sync-note" data-note>
            存在你自己的 GitHub 秘密 Gist 里，别人看不到。密钥不会同步——配置里只有
            <code>\${变量}</code> 占位符，真实的 key 留在这台机器。
          </div>
        </div>
        <div class="gh-sync-foot">
          <button class="gh-sync-btn" data-push>上传到 GitHub</button>
          <button class="gh-sync-btn ghost" data-pull>从 GitHub 取回</button>
        </div>
      </div>`;
    document.body.appendChild(syncEl);

    syncEl.addEventListener('click', (e) => {
      if (e.target === syncEl || e.target.closest('[data-x]')) { syncEl.remove(); syncEl = null; }
    });
    syncEl.querySelector('[data-push]').addEventListener('click', doPush);
    syncEl.querySelector('[data-pull]').addEventListener('click', doPull);

    if (syncBusy) {
      // 上次的请求还在跑：按钮立刻灰掉，别让人以为还能再点一次
      markBusy(syncBusy);
      renderSyncState('<span class="dim">上一次同步还在进行，完成后头像上的圈会消失。</span>');
    } else if (lastResult) {
      /* 刚同步完又打开面板：结果写进底部那行说明文字（.gh-sync-note），
         上面的云端状态行照常显示真状态，两行各管各的，不互相顶掉。 */
      renderSyncState();
      setNote(lastResult.msg);
      refresh().then(() => { if (syncEl) renderSyncState(); });
    } else {
      // 重开面板要看到云端真状态，不是上次打开时的旧值
      renderSyncState();
      setNote();
      refresh().then(() => { if (syncEl) renderSyncState(); });
    }
  }

  /* 面板按「在途」画一遍：两个按钮都灰掉，正在跑的那个换文案 */
  function markBusy(kind) {
    if (!syncEl) return;
    const p = syncEl.querySelector('[data-push]');
    const l = syncEl.querySelector('[data-pull]');
    if (p) { p.disabled = true; p.textContent = kind === 'push' ? '上传中…' : '上传到 GitHub'; }
    if (l) { l.disabled = true; l.textContent = kind === 'pull' ? '读取中…' : '从 GitHub 取回'; }
  }

  function markIdle() {
    if (!syncEl) return;
    const p = syncEl.querySelector('[data-push]');
    const l = syncEl.querySelector('[data-pull]');
    if (p) { p.disabled = false; p.textContent = '上传到 GitHub'; }
    if (l) { l.disabled = false; l.textContent = '从 GitHub 取回'; }
  }

  // 说明行默认文案（原来写死在 openSync 模板里）。同步结果会临时覆盖它，重开面板回到这行。
  const DEFAULT_NOTE = '存在你自己的 GitHub 秘密 Gist 里，别人看不到。密钥不会同步——配置里只有 <code>${变量}</code> 占位符，真实的 key 留在这台机器。';

  /* 同步结果写进面板底部那行说明文字（.gh-sync-note），不占上面的云端状态行 */
  function setNote(html) {
    if (!syncEl) return;
    const n = syncEl.querySelector('[data-note]');
    if (n) n.innerHTML = html || DEFAULT_NOTE;
  }

  /* 索引坏了要告诉人怎么修，不是丢一句「无法解析」就完事 */
  function errNote(g) {
    const fix = g && g.needs_repair
      ? '分片还在：点「从 GitHub 取回」会自动重建索引；点「上传到 GitHub」用本机内容直接覆盖。'
      : '点「上传到 GitHub」重新生成一份。';
    return '<span class="warn">' + esc(g && g.error ? g.error : '云端索引损坏') + '</span><br>' + fix;
  }

  function renderSyncState(extra) {
    if (!syncEl) return;
    const st = syncEl.querySelector('[data-state]');
    const box = syncEl.querySelector('[data-items]');
    if (extra) { st.innerHTML = extra; }

    if (!state.gist) {
      if (!extra) st.innerHTML = '<span class="dim">云端还没有存档，点「上传到 GitHub」开始。</span>';
      box.innerHTML = '';
      return;
    }
    if (state.gist.error) {
      // 状态行只留一句短状态，长错误和修法归说明行（errNote），别把整块撑乱
      st.innerHTML = '<span class="warn">云端索引损坏</span>' +
        (state.gist.needs_repair ? `<span class="dim"> · ${state.gist.chunks} 个分片还在</span>` : '');
      box.innerHTML = '';
      return;
    }
    if (!extra) {
      st.innerHTML = `云端存档：<b>${esc(fmtTime(state.gist.updated_at))}</b> · ${state.gist.chunks} 个分片 · ${state.gist.keys} 项`;
      // 自动同步状态（保存名字/头像后后台补推的那次）
      const a = state.auto_sync;
      if (a?.skipped) {
        st.innerHTML += `<div class="dim" style="margin-top:4px">上次保存未自动同步：${esc(a.skipped)}</div>`;
      } else if (a && a.ok) {
        st.innerHTML += `<div class="good" style="margin-top:4px">改完名字/头像已自动同步 · ${esc(fmtTime(new Date(a.at).toISOString()))}</div>`;
      } else if (a && a.ok === false && a.error) {
        st.innerHTML += `<div class="warn" style="margin-top:4px">自动同步失败：${esc(a.error)}</div>`;
      }
    }
    const items = state.items || [];
    box.innerHTML = items.map((it) => `<div class="gh-sync-row"><span>${esc(it.label)}</span></div>`).join('');
  }

  async function doPush() {
    if (syncBusy) return;
    syncBusy = 'push';
    setRing('syncing');
    renderSyncState('<span class="dim">正在打包并上传，知识库较大时约需十几秒…</span>');
    markBusy('push');
    // 点了就走人：面板立刻关掉，进度看头像上的圈，不用在这儿守着
    closeSync();
    let fail = false;
    let msg = '';
    let errText = '';      // 纯文本版，跟红圈一起挂到 title 上
    try {
      const r = await fetch(API + '/sync/push', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const j = await r.json();
      if (j.need_reauth || j.need_login) {
        fail = true;
        errText = j.error || 'GitHub 授权失效，需要重新登录';
        msg = '<span class="warn">' + esc(errText) + '</span>';
      } else if (!j.ok) {
        fail = true;
        errText = '上传失败：' + (j.error || '未知错误');
        msg = '<span class="warn">' + esc(errText) + '</span>';
      } else {
        // errors 有两种形状：collect() 出来的是 {key,error}，头像压缩提示是纯字符串。
        // 早先只按前者渲染，后者会显示成「undefined：undefined」。
        const fmtErr = (e) => typeof e === 'string' ? e : (e && e.key ? `${e.key}：${e.error || ''}` : String(e));
        const warn = (j.errors || []).length
          ? '<div class="warn" style="margin-top:8px">部分项未同步：' +
            j.errors.map(fmtErr).map(esc).join('；') + '</div>'
          : '';
        const tips = (j.infos || []).length
          ? '<div class="dim" style="margin-top:6px">' + j.infos.map(esc).join('；') + '</div>'
          : '';
        msg = `<span class="good">已上传</span> · ${fmtTime(j.updated_at)} · ${j.chunks} 个分片` + warn + tips;
        await refresh();
      }
    } catch (e) {
      fail = true;
      errText = '网络错误：' + e.message;
      msg = '<span class="warn">' + esc(errText) + '</span>';
    }
    syncBusy = '';
    setRing(fail ? 'sync-fail' : null, errText);
    lastResult = { ok: !fail, msg, err: errText };
    if (syncEl) {          // 中途又点开过面板：把结果补上
      markIdle();
      renderSyncState();
      setNote(msg);
    }
  }

  async function doPull() {
    if (syncBusy) return;
    syncBusy = 'pull';
    setRing('syncing');
    renderSyncState('<span class="dim">正在从 GitHub 读取…</span>');
    markBusy('pull');
    let fail = false;
    let msg = '';
    let errText = '';
    try {
      const r = await fetch(API + '/sync/pull', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const j = await r.json();
      if (!j.ok) {
        fail = true;
        errText = '读取失败：' + (j.error || '未知错误');
        msg = '<span class="warn">' + esc(errText) + '</span>';
      } else {
        const rows = Object.entries(j.summary || {})
          .map(([k, v]) => {
            const label = (state.items.find((i) => i.key === k) || {}).label || k;
            const size = v.files ? `${v.files} 个文件` : fmtBytes(v.bytes);
            return `<div class="gh-sync-row"><span>${esc(label)}</span><span class="dim">${esc(size)}</span></div>`;
          })
          .join('');
        if (syncEl) {
          const box = syncEl.querySelector('[data-items]');
          if (box) box.innerHTML = rows;
        }
        msg = `<span class="good">云端存档</span> · ${fmtTime(j.updated_at)} · 来自 ${esc(j.owner || '你的账号')}` +
          (j.corrupt_chunks && j.corrupt_chunks.length
            ? `<div class="warn" style="margin-top:8px">有 ${j.corrupt_chunks.length} 个分片校验失败，数据可能不完整</div>`
            : '');
      }
    } catch (e) {
      fail = true;
      errText = '网络错误：' + e.message;
      msg = '<span class="warn">' + esc(errText) + '</span>';
    }
    syncBusy = '';
    setRing(fail ? 'sync-fail' : null, errText);
    lastResult = { ok: !fail, msg, err: errText };
    if (syncEl) {
      markIdle();
      renderSyncState();
      setNote(msg);
    }
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  /* ── 启动 ───────────────────────────────────────────────── */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else boot();

  function boot() {
    refresh();
    // 失败气泡：悬停/聚焦头像时显示上一次同步的具体错误
    const btn = $('#btnGhUser');
    if (btn) {
      btn.addEventListener('mouseenter', showTip);
      btn.addEventListener('mouseleave', hideTip);
      btn.addEventListener('focus', showTip);
      btn.addEventListener('blur', hideTip);
    }
    // OAuth 回跳后地址栏带 gh_ok / gh_error，这里消掉并刷新头像
    const u = new URL(location.href);
    if (u.searchParams.has('gh_ok') || u.searchParams.has('gh_error')) {
      u.searchParams.delete('gh_ok');
      u.searchParams.delete('gh_error');
      history.replaceState(null, '', u.pathname + (u.search || ''));
      refresh();
    }
    // 别的地方（反馈面板）登录成功后也能让头像跟着变
    window.addEventListener('chates:gh-login', refresh);
    // 授权弹窗回跳后 postMessage 过来（见文件开头那段）
    window.addEventListener('message', function (ev) {
      if (ev.origin === location.origin && ev.data && ev.data.type === 'chates:gh-login') refresh();
    });
  }

  window.pwGhUserRefresh = refresh;
  window.pwGhUserLogin = doLogin;
  /* 给验收脚本用：直接驱动 OAuth 入口，不必真的走一遍 GitHub */
  window.__ghDoLogin = doLogin;
  /* 给验收脚本用：单独驱动状态环，不必真的去点上传 */
  window.__ghSyncRing = setRing;
})();
