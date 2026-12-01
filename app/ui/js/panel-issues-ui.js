/* panel-issues-ui.js — 右下角「问题反馈」入口与提交面板
 *
 * 2026-11-29 重做：对标 GitHub issue 本身的写法——用得上的字段全给，
 * 但必填只有「一句话说清问题」。
 *
 *  标题    必填，就一行
 *  描述    选填，想写多细写多细（Markdown 原样进 issue body）
 *  板块    选填，选了自动变成 issue 的 area:xxx label
 *  名字    不问。登录账号就是身份，issue 作者本人就是提交人
 *
 * 为什么去掉名字和必选板块：原来名字、标题、正文、板块四项全必填，
 * 填四个东西的工夫用户已经懒得报了。板块本来就是打 tag 用的，
 * 让他当必答项等于把分类员的活派给提问题的人。
 *
 * 登录态：和「设置 → 账号同步」共用同一个 GitHub cookie（chates_gh，30 天），
 * 授权一次，同步和提反馈都不用再登。
 *
 * 未登录时点提交：草稿存 localStorage → 整页跳授权 → 回来自动回填，不白填一遍。
 */
(function () {
  var TAXONOMY = null;              /* 缓存分类树，第二次打开直接复用 */
  var S = { group: null, leaf: null };

  function esc(s) { return DOM.escAttr(s); }

  function url(p) {
    try { if (typeof apiUrl === 'function') return apiUrl(p); } catch (e) {}
    return p;
  }

  function headers() {
    var h = { 'Content-Type': 'application/json' };
    try { if (typeof monitorToken !== 'undefined' && monitorToken) h['X-Monitor-Token'] = monitorToken; } catch (e) {}
    return h;
  }

  function version() {
    try {
      var el = document.getElementById('brandVerGh');
      /* 药丸文字就是版本号本身（不带来源前缀）；还是保险剥一次前缀 */
      var t = el ? String(el.textContent || '').replace(/^(?:GH\s*)?v/i, '').trim() : '';
      if (!t) { try { t = String(window.__APP_VER__ || '').trim(); } catch (e2) {} }
      return t;
    } catch (e) { return ''; }
  }

  /* 当前登录的 GitHub 账号（头像菜单里的资料由 panel-gh-user 维护）。
     拿不到就返回空，卡片上就不显示「以 @xxx 提交」那一行。 */
  function currentLogin() {
    try {
      var el = document.querySelector('[data-gh-login]');
      if (el) return el.getAttribute('data-gh-login') || '';
    } catch (e) {}
    try { return window.__GH_LOGIN__ || ''; } catch (e) { return ''; }
  }

  /* ─── 弹层骨架 ─────────────────────────────────────────────── */
  function buildOverlay() {
    var ov = document.createElement('div');
    ov.className = 'pw-issue-ov';
    ov.setAttribute('role', 'dialog');
    ov.setAttribute('aria-modal', 'true');
    ov.innerHTML = ''
      + '<div class="pw-issue-card">'
      +   '<div class="pw-issue-head">'
      +     '<h3>提交问题</h3>'
      +     '<button class="pw-issue-x" type="button" aria-label="关闭">×</button>'
      +   '</div>'
      +   '<div class="pw-issue-body">'
      +     '<div class="pw-issue-who" id="pwIssueWho"></div>'
      +     '<input class="pw-issue-title" id="pwIssueTitle" type="text" maxlength="200"'
      +       ' placeholder="一句话说清什么问题" autocomplete="off" enterkeyhint="done">'
      +     '<textarea class="pw-issue-ta" id="pwIssueDetail" maxlength="8000"'
      +       ' placeholder="详细描述（选填）&#10;怎么操作、看到了什么、期望是什么"></textarea>'
      +     '<div class="pw-issue-row">'
      +       '<label class="pw-issue-mini" for="pwIssueArea">板块</label>'
      +       '<select class="pw-issue-sel" id="pwIssueArea"><option value="">不选（默认）</option></select>'
      +     '</div>'
      +     '<div class="pw-issue-msg" id="pwIssueMsg"></div>'
      +   '</div>'
      +   '<div class="pw-issue-foot">'
      +     '<button class="pw-issue-btn ghost" type="button" id="pwIssueCancel">取消</button>'
      +     '<button class="pw-issue-btn primary" type="button" id="pwIssueSend">提交</button>'
      +   '</div>'
      + '</div>';
    return ov;
  }

  function showMsg(card, text, kind) {
    var el = card.querySelector('#pwIssueMsg');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'pw-issue-msg' + (kind ? ' ' + kind : '');
  }

  /* 顶部「以 @xxx 提交」提示：登录了就说明身份，没登录就说明提交时会先授权 */
  function renderWho(card) {
    var el = card.querySelector('#pwIssueWho');
    if (!el) return;
    var lg = currentLogin();
    if (lg) {
      el.textContent = '以 GitHub @' + lg + ' 的身份提交';
      el.className = 'pw-issue-who';
    } else {
      el.textContent = '提交前会先让你用 GitHub 登录一次，之后 30 天不用再登';
      el.className = 'pw-issue-who need';
    }
  }

  /* ─── 板块下拉：一级分组 + 二级细分，平铺成 optgroup ─────────── */
  function fillArea(card) {
    var sel = card.querySelector('#pwIssueArea');
    if (!sel || !TAXONOMY) return;
    sel.innerHTML = '<option value="">不选（默认）</option>';
    TAXONOMY.forEach(function (g) {
      var og = document.createElement('optgroup');
      og.label = g.label;
      /* 只选一级也合法：id 直接用 g.id */
      var gp = document.createElement('option');
      gp.value = g.id;
      gp.textContent = g.label + '（整个板块）';
      og.appendChild(gp);
      (g.children || []).forEach(function (c) {
        var op = document.createElement('option');
        op.value = c.id;
        op.textContent = c.label;
        og.appendChild(op);
      });
      sel.appendChild(og);
    });
  }


  /* ─── 提交 ─────────────────────────────────────────────────── */
  function submit(card) {
    var title = (card.querySelector('#pwIssueTitle').value || '').trim();
    var detail = (card.querySelector('#pwIssueDetail').value || '').trim();
    var area = (card.querySelector('#pwIssueArea').value || '').trim();

    /* 只有一项必填，别的都不拦 */
    if (!title) {
      showMsg(card, '写一句话说明问题就行', 'err');
      var t = card.querySelector('#pwIssueTitle');
      if (t) t.focus();
      return;
    }

    var btn = card.querySelector('#pwIssueSend');
    btn.disabled = true;
    btn.textContent = '提交中…';
    showMsg(card, '', '');

    var payload = {
      title: title,
      detail: detail,
      area: area,
      version: version(),
      platform: navigator.platform || '',
      ua: navigator.userAgent || ''
    };

    postIssue(card, payload);
  }

  /* 提交成功后的一小把烟花：从按钮位置炸开，一秒多自己收场。
     纯 canvas + rAF，不引第三方、不改页面结构；系统开了「减少动态效果」就干脆不画。
     整段包在 try 里——烟花出任何问题都不许影响「已提交」这个结果。 */
  function fireworks(anchor) {
    try {
      if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      var w = window.innerWidth, h = window.innerHeight;
      var r = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
      var ox = r && r.width ? r.left + r.width / 2 : w / 2;
      var oy = r && r.height ? r.top + r.height / 2 : h / 2;
      var cv = document.createElement('canvas');
      cv.width = w; cv.height = h;
      cv.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:2147483000';
      document.body.appendChild(cv);
      var ctx = cv.getContext('2d');
      if (!ctx) { cv.remove(); return; }
      var colors = ['#ffd166', '#8bd3ff', '#ff8fab', '#e9ecef', '#9be7b4'];
      var ps = [];
      for (var i = 0; i < 64; i++) {
        var a = Math.random() * Math.PI * 2;
        var sp = 2 + Math.random() * 5.5;
        ps.push({
          x: ox, y: oy,
          vx: Math.cos(a) * sp,
          vy: Math.sin(a) * sp - 1.8,
          c: colors[(Math.random() * colors.length) | 0],
          size: 1.4 + Math.random() * 2.2,
          life: 42 + ((Math.random() * 30) | 0),
          age: 0
        });
      }
      var t0 = performance.now();
      var tick = function (t) {
        var elapsed = t - t0;
        ctx.clearRect(0, 0, w, h);
        var alive = 0;
        for (var k = 0; k < ps.length; k++) {
          var p = ps[k];
          if (p.age > p.life) continue;
          alive++;
          p.age++;
          p.x += p.vx; p.y += p.vy;
          p.vy += 0.12;
          p.vx *= 0.985; p.vy *= 0.985;
          var f = 1 - p.age / p.life;
          ctx.globalAlpha = f > 0 ? f : 0;
          ctx.fillStyle = p.c;
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.size * (0.35 + f * 0.8), 0, 6.2832);
          ctx.fill();
        }
        ctx.globalAlpha = 1;
        if (alive > 0 && elapsed < 2400) requestAnimationFrame(tick);
        else cv.remove();
      };
      requestAnimationFrame(tick);
    } catch (e) {}
  }

  function postIssue(card, payload) {
    var btn = card.querySelector('#pwIssueSend');
    fetch(url('/api/issue/github'), {
      method: 'POST',
      headers: headers(),
      credentials: 'same-origin',
      body: JSON.stringify(payload)
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        return { ok: r.ok, status: r.status, body: j };
      });
    }).then(function (res) {
      var body = res.body || {};

      /* 没登录：先存草稿再整页跳授权，回来接着填 */
      if (res.status === 401 && body.need_login) {
        saveDraft(card);
        if (body.login_url) {
          showMsg(card, '正在跳转到 GitHub 授权…', 'ok');
          window.location.href = body.login_url;
          return;
        }
        btn.disabled = false;
        btn.textContent = '提交';
        /* 发布版没有 GitHub OAuth 凭据（公开包不能带 secret），login_url 为空。
           这时退回面板自己的本地收件箱，普通用户照样能提，不至于点了没反应。
           全量开发仓会配 OAuth，走不到这里。 */
        postIssueLocal(card, payload, btn);
        return;
      }

      btn.disabled = false;
      btn.textContent = '提交';

      if (res.ok && body.ok) {
        clearDraft();
        card.querySelector('#pwIssueTitle').value = '';
        card.querySelector('#pwIssueDetail').value = '';
        card.querySelector('#pwIssueArea').value = '';
        var no = body.number ? ('#' + body.number) : '—';
        var link = body.url
          ? '已提交 <a href="' + esc(body.url) + '" target="_blank" rel="noopener">' + no + '</a>'
          : ('已提交 ' + no);
        var m = card.querySelector('#pwIssueMsg');
        if (m) { m.innerHTML = link; m.className = 'pw-issue-msg ok'; }
        fireworks(btn);
      } else {
        showMsg(card, body.error || '提交失败，请稍后再试', 'err');
      }
    }).catch(function () {
      btn.disabled = false;
      btn.textContent = '提交';
      showMsg(card, '网络不通，没能提交', 'err');
    });
  }

  /* ─── 草稿：跳授权前暂存，回来回填 ───────────────────────────── */
  var DRAFT_KEY = 'chates.issue.draft';

  /* 本地收件箱兜底：/api/issue 是面板自己的 JSONL（不需要 GitHub 账号）。
     发布包不带 OAuth secret，login_url 恒为空，所以这条路是普通用户的主路。
     表单新版不再问名字、板块也可空，这里按后端校验补齐：名字给默认值，
     板块落到「其他 · 其他」，标题/描述本来就必填。 */
  function postIssueLocal(card, payload, btn) {
    var body = {
      name: payload.name || '未登录用户',
      category: payload.area || 'other-misc',
      title: payload.title || '',
      detail: payload.detail || ''
    };
    fetch(url('/api/issue'), {
      method: 'POST',
      headers: headers(),
      credentials: 'same-origin',
      body: JSON.stringify(body)
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        return { ok: r.ok, status: r.status, body: j };
      });
    }).then(function (res) {
      var j = res.body || {};
      btn.disabled = false;
      btn.textContent = '提交';
      if (res.ok && j.ok) {
        clearDraft();
        card.querySelector('#pwIssueTitle').value = '';
        card.querySelector('#pwIssueDetail').value = '';
        card.querySelector('#pwIssueArea').value = '';
        var m = card.querySelector('#pwIssueMsg');
        if (m) { m.innerHTML = '已收下' + (j.id ? (' · ' + esc(String(j.id))) : ''); m.className = 'pw-issue-msg ok'; }
        fireworks(btn);
      } else {
        showMsg(card, j.error || '提交失败，请稍后再试', 'err');
      }
    }).catch(function () {
      btn.disabled = false;
      btn.textContent = '提交';
      showMsg(card, '网络不通，没能提交', 'err');
    });
  }

  function saveDraft(card) {
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify({
        title: (card.querySelector('#pwIssueTitle').value || '').trim(),
        detail: (card.querySelector('#pwIssueDetail').value || '').trim(),
        area: (card.querySelector('#pwIssueArea').value || ''),
        ts: Date.now()
      }));
    } catch (e) {}
  }

  function clearDraft() {
    try { localStorage.removeItem(DRAFT_KEY); } catch (e) {}
  }

  function restoreDraft(card) {
    var d = null;
    try { d = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null'); } catch (e) {}
    if (!d) return false;
    if (!d.ts || Date.now() - d.ts > 30 * 60 * 1000) { clearDraft(); return false; }
    if (d.title) card.querySelector('#pwIssueTitle').value = d.title;
    if (d.detail) card.querySelector('#pwIssueDetail').value = d.detail;
    if (d.area) card.querySelector('#pwIssueArea').value = d.area;
    card.dataset.draftRestored = '1';
    showMsg(card, '授权已通过，草稿已恢复，可直接提交', 'ok');
    return true;
  }

  /* ─── 右键定位：把点到的那个元素描述出来，省得用户自己说「那个框」 ───
     为什么要采集而不是让他写：反馈「右边那个按钮错位了」我得猜是哪个按钮；
     带上 DOM 路径 + 文字，一眼就知道说的是哪儿。 */
  var PENDING_CTX = null;

  /* 右键点到哪儿，就把他归到哪个板块 —— 省得他提交完还得自己挑一遍。
     判据顺序：控件特征 → 所在页面 → 兜底 other-misc。
     为什么先看控件：同一个设置页里「工具调用」属面板模型，「朗读音色」属语音，
     只看页面 id 会全归成 setings 一类。 */
  var AREA_BY_HINT = [
    ['settingsToolsMode', 'panel-model'],
    ['settingsTts', 'panel-voice'],
    ['settingsVoice', 'panel-voice'],
    ['settingsMemory', 'panel-memory'],
    ['settingsName', 'panel-nav'],
    ['settingsAvatar', 'panel-nav']
  ];
  var AREA_BY_PAGE = {
    'chat': 'chat-panel',
    'overview': 'runtime-start',
    'assistant': 'chat-panel',
    'rooms': 'chat-panel',
    'comm': 'channel-config',
    'connectors': 'channel-config',
    'experts': 'chat-panel',
    'cron': 'panel-cron',
    'kb': 'panel-memory',
    'learning': 'panel-memory',
    'memory': 'panel-memory',
    'skills': 'panel-skill',
    'toolsets': 'panel-model',
    'models-home': 'panel-model',
    'models-select': 'panel-model',
    'models-config': 'panel-model',
    'models-providers': 'panel-model',
    'models-backends': 'panel-model',
    'settings': 'panel-nav',
    'usage': 'runtime-perf',
    'plans': 'other-feature',
    'tunnel': 'runtime-start',
    'updates': 'runtime-update'
  };

  function areaOf(el) {
    if (!el || el.nodeType !== 1) return '';
    /* 控件 id / 祖先控件 id 命中优先 */
    var n = el, guard = 0;
    while (n && n.nodeType === 1 && guard++ < 6) {
      var id = n.id || '';
      for (var i = 0; i < AREA_BY_HINT.length; i++) {
        if (id.indexOf(AREA_BY_HINT[i][0]) === 0) return AREA_BY_HINT[i][1];
      }
      n = n.parentElement;
    }
    var page = '';
    /* 只圈住 closest 这一步：老浏览器可能没有这个方法。
       不要把整段包进来 —— 表名写错之类的真错误会被这里吞掉，
       静默回落成 other-misc，看着像"没匹配上"，实际是代码坏了。 */
    var pg = null;
    try { pg = el.closest('[id^="page-"]'); } catch (e) { pg = null; }
    if (pg && pg.id) page = pg.id.replace(/^page-/, '');
    var hit = AREA_BY_PAGE[page];
    return hit || 'other-misc';
  }

  function describeNode(el) {
    if (!el || el.nodeType !== 1) return null;
    var path = [];
    var n = el;
    var guard = 0;
    while (n && n.nodeType === 1 && guard++ < 6) {
      var seg = n.tagName.toLowerCase();
      if (n.id) seg += '#' + n.id;
      else {
        var cls = (n.className && typeof n.className === 'string')
          ? n.className.trim().split(/\s+/).filter(Boolean).slice(0, 3)
          : [];
        if (cls.length) seg += '.' + cls.join('.');
      }
      path.unshift(seg);
      n = n.parentElement;
    }
    var rect = el.getBoundingClientRect();
    var text = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    var page = '';
    try {
      var pg = el.closest('[id^="page-"]');
      if (pg && pg.id) page = pg.id.replace(/^page-/, '');
    } catch (e) {}
    return {
      path: path.join(' > '),
      tag: el.tagName.toLowerCase(),
      id: el.id || '',
      cls: (typeof el.className === 'string' ? el.className : '').trim().slice(0, 80),
      text: text,
      page: page,
      area: areaOf(el),
      size: Math.round(rect.width) + '×' + Math.round(rect.height),
      pos: Math.round(rect.left) + ',' + Math.round(rect.top)
    };
  }

  function formatCtx(c) {
    if (!c) return '';
    var out = ['【点到的位置】'];
    if (c.page) out.push('页面：' + c.page);
    out.push('元素：' + c.path);
    if (c.text) out.push('文字：' + c.text);
    out.push('尺寸：' + c.size + '，位置 ' + c.pos);
    out.push('');
    out.push('问题描述：');   // 光标停在这行后面，用户直接接着写
    return out.join('\n');
  }

  function applyCtx(card) {
    if (!PENDING_CTX) return;
    var ta = card.querySelector('#pwIssueDetail');
    if (!ta) return;
    var txt = formatCtx(PENDING_CTX);
    ta.value = txt;
    /* 停在「问题描述：」后面，一打开就能直接写，不用自己挪光标 */
    var at = txt.lastIndexOf('问题描述：') + '问题描述：'.length;
    try { ta.setSelectionRange(at, at); } catch (e) {}
    /* 板块自动跟过去：右键点到哪儿就选哪个，省得他再挑一遍。
       选不到对应项就保持「不选」（不猜、不塞个错的进去）。
       从授权回来恢复了草稿的话，草稿优先 —— 那是他改过的内容，不能被原始右键位置盖掉。 */
    var sel = card.querySelector('#pwIssueArea');
    var draftWins = card.dataset.draftRestored === '1';
    card.dataset.draftRestored = '';
    if (sel && PENDING_CTX.area && !draftWins) {
      var hit = false;
      for (var i = 0; i < sel.options.length; i++) {
        if (sel.options[i].value === PENDING_CTX.area) { sel.selectedIndex = i; hit = true; break; }
      }
      if (!hit) sel.value = '';
    }
    /* 标题给个线索，绝大多数情况他改两个字就能发 */
    var ti = card.querySelector('#pwIssueTitle');
    if (ti && !ti.value) {
      var hint = PENDING_CTX.text
        ? ('「' + PENDING_CTX.text.slice(0, 16) + '」这一块有问题')
        : (PENDING_CTX.tag + ' 元素显示不对');
      ti.value = hint;
    }
    PENDING_CTX = null;
  }

  /* ─── 全站右键菜单 ───────────────────────────────────────────
     只有一项「提交问题」，点了带着命中元素的描述打开反馈面板。
     为什么全局接管：面板里到处是按钮和列表，出问题时他没法准确说出
     是哪个元素，右键点一下最直接。
     为什么不接管输入框：那里右键要粘贴，抢掉等于弄坏一个更有用的功能。 */
  var MENU_ID = 'pwCtxMenu';

  function removeMenu() {
    var m = document.getElementById(MENU_ID);
    if (m) m.remove();
  }

  function isEditable(t) {
    if (!t || t.nodeType !== 1) return false;
    var tag = t.tagName.toLowerCase();
    if (tag === 'textarea') return true;
    if (tag === 'input') {
      var ty = (t.getAttribute('type') || 'text').toLowerCase();
      return ['text', 'search', 'url', 'tel', 'password', 'email', 'number'].indexOf(ty) >= 0;
    }
    return t.isContentEditable === true;
  }

  function showMenu(x, y, ctx) {
    removeMenu();
    var m = document.createElement('div');
    m.id = MENU_ID;
    m.className = 'pw-ctxmenu';
    m.innerHTML = '<button type="button" class="pw-ctxitem">'
      + '<span class="ico">⚠</span><span>提交问题</span></button>';
    document.body.appendChild(m);

    /* 贴边时不越界：先量尺寸再定位，右边/下边不够就翻到另一侧 */
    var r = m.getBoundingClientRect();
    var left = x, top = y;
    if (left + r.width > innerWidth - 8) left = Math.max(8, innerWidth - r.width - 8);
    if (top + r.height > innerHeight - 8) top = Math.max(8, y - r.height);
    m.style.left = left + 'px';
    m.style.top = top + 'px';

    var item = m.querySelector('.pw-ctxitem');
    item.onclick = function () {
      removeMenu();
      open({ ctx: ctx });
    };
    item.focus();
  }

  document.addEventListener('contextmenu', function (e) {
    /* 输入区、可选文字放行原生菜单 —— 粘贴/复制比「提交问题」常用得多 */
    if (isEditable(e.target)) return;
    var sel = '';
    try { sel = String(window.getSelection() || '').trim(); } catch (e2) {}
    if (sel) return;

    e.preventDefault();
    showMenu(e.clientX, e.clientY, describeNode(e.target));
  }, true);

  /* 点别处、按 Esc、滚动、切窗口都收起 —— 菜单挂在 body 上，
     不收起会跟着页面漂到错误位置 */
  document.addEventListener('mousedown', function (e) {
    var m = document.getElementById(MENU_ID);
    if (m && !m.contains(e.target)) removeMenu();
  }, true);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') removeMenu();
  }, true);
  window.addEventListener('scroll', removeMenu, true);
  window.addEventListener('resize', removeMenu);
  window.addEventListener('blur', removeMenu);

  /* ─── 打开 / 关闭 ───────────────────────────────────────────── */
  function open(opts) {
    var old = document.querySelector('.pw-issue-ov');
    if (old) old.remove();
    PENDING_CTX = (opts && opts.ctx) || null;

    var ov = buildOverlay();
    document.body.appendChild(ov);

    var card = ov.querySelector('.pw-issue-card');
    card.querySelector('.pw-issue-x').onclick = close;
    card.querySelector('#pwIssueCancel').onclick = close;
    card.querySelector('#pwIssueSend').onclick = function () { submit(card); };

    /* 点遮罩关掉（手机上很常用），点卡片内部不关 */
    ov.addEventListener('click', function (e) { if (e.target === ov) close(); });

    /* 标题框回车直接提交；Shift+回车仍是换行（这里没有换行，直接提交） */
    var ti = card.querySelector('#pwIssueTitle');
    ti.onkeydown = function (e) {
      if (e.key === 'Enter') { e.preventDefault(); submit(card); }
    };

    renderWho(card);

    var ready = function (tax) {
      TAXONOMY = tax || [];
      fillArea(card);
      showMsg(card, '', '');
      /* 从 GitHub 授权跳回来的，把草稿还原 */
      if (card.dataset.ghReturn === '1') {
        card.dataset.ghReturn = '';
        if (!restoreDraft(card)) showMsg(card, 'GitHub 授权已通过，可以提交了', 'ok');
      }
      applyCtx(card);
      var t = card.querySelector('#pwIssueTitle');
      if (t) t.focus();
    };

    if (TAXONOMY) { ready(TAXONOMY); return; }
    fetch(url('/api/issue/taxonomy'), { credentials: 'same-origin', headers: headers() })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        /* 板块拿不到也算能用：下拉只剩「不选」，提交照样成功 */
        ready(j && j.ok && Array.isArray(j.taxonomy) ? j.taxonomy : []);
      })
      .catch(function () { ready([]); });
  }

  function close() {
    var ov = document.querySelector('.pw-issue-ov');
    if (ov) ov.remove();
  }

  /* Esc 关闭 */
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      var ov = document.querySelector('.pw-issue-ov');
      if (ov) { ov.remove(); e.stopPropagation(); }
    }
  }, true);

  window.pwIssueOpen = open;
  window.pwIssueClose = close;

  /* ─── 从 GitHub 授权落地：消化 ?gh_ok / ?gh_error ───────────────
   * 回调是后端 302 回面板根地址并带参数，这里读一次：
   *  - gh_ok=1      → 自动弹面板，恢复草稿
   *  - gh_error=xxx → 弹面板并显示原因
   * 参数立刻从地址栏抹掉，免得刷新又弹一次。
   */
  (function consumeGhReturn() {
    var q;
    try { q = new URLSearchParams(window.location.search || ''); } catch (e) { return; }
    var ok = q.get('gh_ok');
    var err = q.get('gh_error');
    var pending = q.get('gh_pending');
    if (!ok && !err && !pending) return;

    try {
      var u = new URL(window.location.href);
      u.searchParams.delete('gh_ok');
      u.searchParams.delete('gh_error');
      u.searchParams.delete('gh_pending');
      window.history.replaceState({}, '', u.pathname + (u.search ? u.search : '') + u.hash);
    } catch (e) {}

    /*
     * 中转模式：授权页在服务器上，服务器 302 回本机时只带 gh_pending=state，
     * 本机没有 code 也就没有 gh_ok。这里拿 state 问一次后端，拿到 cookie 就等同于
     * 成功；后端内部会在服务器上轮询，最长等 40 秒。
     */
    if (pending && !ok && !err) {
      /* 2026-12-01 晚（对话 3）：头像菜单在移动端走整页跳转（见 panel-gh-user.js doLogin），
         回来时不该顺手弹出「问题反馈」——他只点了个登录。带这个标记就只确认登录、
         播一下结果，让头像自己刷新。桌面小窗那条路不受影响。 */
      var fromAvatar = false;
      try {
        fromAvatar = sessionStorage.getItem('chates:gh-from-avatar') === '1';
        if (fromAvatar) sessionStorage.removeItem('chates:gh-from-avatar');
      } catch (e) { /* 存储被禁用就当没这个标记 */ }
      var ask = function () {
        if (!fromAvatar) open();
        var ov = document.querySelector('.pw-issue-ov');
        var card = ov && ov.querySelector('.pw-issue-card');
        if (card) showMsg(card, '正在确认 GitHub 授权…', '');
        fetch(url('/api/auth/github/poll?state=' + encodeURIComponent(pending)), {
          credentials: 'same-origin', cache: 'no-store'
        }).then(function (r) { return r.json(); }).then(function (j) {
          if (fromAvatar) {
            if (j && j.ok) {
              try { window.dispatchEvent(new CustomEvent('chates:gh-login')); } catch (e) {}
              if (typeof window.toast === 'function') window.toast('GitHub 已登录' + (j.login ? '：' + j.login : ''));
            } else if (typeof window.toast === 'function') {
              window.toast('GitHub 授权没有完成：' + ((j && j.error) || '未知原因'));
            }
            return;
          }
          var c2 = document.querySelector('.pw-issue-card');
          if (!c2) return;
          if (j && j.ok) {
            c2.dataset.ghReturn = '1';
            if (!(TAXONOMY && restoreDraft(c2))) {
              c2.dataset.ghReturn = '';
              showMsg(c2, 'GitHub 授权已通过，可以提交了', 'ok');
            }
          } else {
            showMsg(c2, 'GitHub 授权没有完成：' + ((j && j.error) || '未知原因'), 'err');
          }
        }).catch(function (e) {
          var c3 = document.querySelector('.pw-issue-card');
          if (c3) showMsg(c3, '确认授权失败：' + (e && e.message || e), 'err');
        });
      };
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', ask, { once: true });
      } else {
        ask();
      }
      return;
    }

    var launch = function () {
      open();
      var ov = document.querySelector('.pw-issue-ov');
      if (!ov) return;
      var card = ov.querySelector('.pw-issue-card');
      if (ok === '1') {
        card.dataset.ghReturn = '1';
        if (TAXONOMY && !restoreDraft(card)) {
          card.dataset.ghReturn = '';
          showMsg(card, 'GitHub 授权已通过，可以提交了', 'ok');
        }
      } else if (err) {
        showMsg(card, 'GitHub 授权没有完成：' + err, 'err');
      }
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', launch, { once: true });
    } else {
      launch();
    }
  })();
})();
