/* panel-clarify.js — 交互式确认卡片（clarify 工具在面板里的落地面）
 *
 * 链路：agent 调 clarify → 网关 SSE `event: clarify.request`
 *       → monitor.js createSSEParser → ws {clarify:{...}}
 *       → 这里渲染单选/多选/开放三种卡片
 *       → 用户点选/输入 → POST /api/clarify/respond
 *       → clarify_gateway 唤醒被阻塞的 agent 线程
 *
 * 约定：
 *  - 多选必须有「其他」入口（勾选 + 输入框），单选同理；开放问答只给输入框
 *  - 提交后卡片原地变成「已回复」摘要，输入全部禁用，防重复提交
 *  - 手机端一行一个选项、按钮满宽；PC 也不做多列，避免长选项换行错位
 */
(function () {
  var SEQ = 0;
  var answeredKey = 'panel-clarify-answered-v1';
  function answeredSet() { try { return JSON.parse(localStorage.getItem(answeredKey) || '{}') || {}; } catch (e) { return {}; } }
  function rememberAnswered(id) { try { var s = answeredSet(); s[id] = Date.now(); localStorage.setItem(answeredKey, JSON.stringify(s)); } catch (e) {} }
  /* 2026-12-03：卡片物理上已经跟着自己会话走（存在各自会话的快照里），
     切换会话时 DOM 整片换掉，不需要再按 currentSession 去 hidden 别的卡片。
     残留的 hidden 一律解除，否则从旧缓存搬回来的卡会一直看不见。 */
  window.addEventListener('panel-session-changed', function () {
    document.querySelectorAll('.pw-clarify[data-session-id]').forEach(function (card) {
      if (card.hidden) card.hidden = false;
    });
  });

  function esc(s) { return DOM.escAttr(s); }  /* 唯一实现在 core/dom.js */

  function respondUrl() {
    try {
      if (typeof apiUrl === 'function') return apiUrl('/api/clarify/respond');
    } catch (e) {}
    return '/api/clarify/respond';
  }

  function scrollToBottom() {
    try {
      if (typeof scrollChatToBottom === 'function') scrollChatToBottom();
      else if (typeof followChatBottom === 'function') followChatBottom();
    } catch (e) {}
  }

  function finishCard(card, summary) {
    var wrap = card.querySelector('.pw-clarify-form');
    if (wrap) wrap.remove();
    var foot = card.querySelector('.pw-clarify-foot');
    if (foot) foot.remove();
    card.classList.add('is-done');
    /* 答完就不是「需要你确认」了：换成静态记录头（问题本身保留，方便事后回看问了什么）。
       2026-12-03 主人第 3 条：卡片选项消失，留下一条可读的记录。 */
    var badge = card.querySelector('.pw-clarify-badge');
    if (badge) { badge.textContent = '已确认'; badge.classList.add('is-done'); }
    var mode = card.querySelector('.pw-clarify-mode');
    if (mode) mode.remove();
    card.setAttribute('role', 'note');
    card.removeAttribute('aria-label');
    /* 答完状态跟着卡片走：切走再切回、或重绘后从缓存搬回来，仍是「已确认」而不是又问一遍。
       缓存在提交前就更新一次（幂等），提交失败回滚时再拍一次。 */
    var done = document.createElement('div');
    done.className = 'pw-clarify-done';
    done.innerHTML = '<span class="pw-clarify-done-mark">✓</span>' + esc(summary);
    card.appendChild(done);
    try { window.pwClarifySnapshot && window.pwClarifySnapshot(card.getAttribute('data-session-id')); } catch (e) {}
  }

  function submit(card, body) {
    var btn = card.querySelector('.pw-clarify-submit');
    if (btn) { btn.disabled = true; btn.textContent = '提交中…'; }
    var headers = { 'Content-Type': 'application/json' };
    try { if (typeof monitorToken !== 'undefined' && monitorToken) headers['X-Monitor-Token'] = monitorToken; } catch (e) {}
    fetch(respondUrl(), {
      method: 'POST',
      headers: headers,
      credentials: 'same-origin',
      body: JSON.stringify(body)
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, status: r.status, body: j }; });
    }).then(function (res) {
      if (res.ok && res.body && res.body.ok !== false) {
        rememberAnswered(body.clarify_id);
        var shown = Array.isArray(body.response) ? body.response.join('、') : String(body.response || '');
        finishCard(card, shown);
        scrollToBottom();
      } else if (res.status === 409 || (res.body && res.body.already)) {
        /* 2026-12-03：网关说这张卡已经不存在（重复提交 / 超时 / 网关重启），
           再点也不会有结果 —— 就地收掉，否则快照每 4 秒把它补回来，看起来永远去不掉。 */
        rememberAnswered(body.clarify_id);
        finishCard(card, '已处理');
        scrollToBottom();
      } else {
        var msg = (res.body && (res.body.error && (res.body.error.message || res.body.error))) || ('HTTP ' + res.status);
        if (btn) { btn.disabled = false; btn.textContent = '重新提交'; }
        var hint = card.querySelector('.pw-clarify-hint');
        if (hint) { hint.textContent = '提交失败：' + msg; hint.classList.add('is-error'); }
      }
    }).catch(function (e) {
      if (btn) { btn.disabled = false; btn.textContent = '重新提交'; }
      var hint = card.querySelector('.pw-clarify-hint');
      if (hint) { hint.textContent = '提交失败：' + (e && e.message ? e.message : e); hint.classList.add('is-error'); }
    });
  }

  function buildOtherRow(kind, id) {
    var type = kind === 'multi' ? 'checkbox' : 'radio';
    return '<label class="pw-clarify-opt pw-clarify-other">' +
      '<input type="' + type + '" name="pwc-' + id + '" value="__other__">' +
      '<span class="pw-clarify-mark"></span>' +
      '<input class="pw-clarify-other-input" type="text" placeholder="其他（自己填）" autocomplete="off" enterkeyhint="done">' +
      '</label>';
  }

  function ask(clarify, sid, opts) {
    if (!clarify || !clarify.clarify_id) return;
    sid = sid || clarify.session_id || '';
    if (!sid) return;
    var fromHistory = !!(opts && opts.fromHistory);
    /* 2026-12-03 主人第 1 条：卡片归各自的会话。
       以前这里要求「本卡片的会话 == 当前打开的会话」，别的会话的提问直接丢掉；
       现在只要它属于一个已打开的标签就收下，先 hidden 挂着，切过去才显示。
       卡片一律从所在会话的缓存直接挂进 DOM（而不是渲染在「当前正在显示的那个会话」下面）。 */
    var openTabs = [];
    try {
      openTabs = Array.isArray(window._getOpenTabs && window._getOpenTabs()) && window._getOpenTabs().length
        ? window._getOpenTabs()
        : (Array.isArray(window._openTabs) ? window._openTabs : []);
    } catch (e) {}
    var activeSid = (typeof window.currentSession === 'string') ? window.currentSession : '';
    if (answeredSet()[clarify.clarify_id]) return;
    var body = document.getElementById('chatBody');
    if (!body) return;
    /* 判「这一屏是不是这个会话」不能只认 data-sid 属性：首次进入会话时主循环还没跑过，
       属性是空的，卡片会被当成「本会话没渲染过」直接丢掉。三个信号任一命中即可。 */
    var shownBody = (body.getAttribute('data-sid') === sid || sid === activeSid
      || (activeSid === '' && body.querySelector('.msg'))) ? body : null;
    /* 不在屏幕上的会话也要收：卡片进它自己的缓存容器，切过去时由 _clarifyJoin 带出来。
       以前这里直接 return，等于「别的会话推来的卡不存在」。 */
    var docCache = null;
    try {
      docCache = window.pwChatDomCacheEnsure ? window.pwChatDomCacheEnsure(sid)
        : (typeof window.pwChatDomCache === 'function' ? window.pwChatDomCache(sid) : null);
    } catch (e) {}
    if (!shownBody && !docCache) return;
    // 同一个 clarify 重复推送（重连/回放）只渲染一次（显示中的 DOM 与缓存容器各查一次）
    if ((shownBody || docCache).querySelector('.pw-clarify[data-clarify-id="' + clarify.clarify_id + '"]')) { return; }

    var id = 'c' + (++SEQ);
    var choices = Array.isArray(clarify.choices) ? clarify.choices.map(function (c) { return String(c); }).filter(function (c) { return c.trim(); }) : [];
    var multi = !!clarify.multi_select && choices.length > 0;
    var kind = choices.length ? (multi ? 'multi' : 'single') : 'open';

    var card = document.createElement('div');
    card.className = 'pw-clarify pw-clarify-' + kind;
    card.setAttribute('data-clarify-id', clarify.clarify_id);
    card.setAttribute('data-session-id', sid);
    card.hidden = false;   /* 卡片已经放进它自己会话的容器里了，不需要再按当前会话 hidden */
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', '需要你确认的问题');

    var html = '<div class="pw-clarify-head"><span class="pw-clarify-badge">需要你确认</span>' +
      (kind === 'multi' ? '<span class="pw-clarify-mode">可多选</span>' : '') + '</div>' +
      '<div class="pw-clarify-q">' + esc(clarify.question || '') + '</div>';

    html += '<div class="pw-clarify-form">';
    if (kind === 'open') {
      html += '<textarea class="pw-clarify-text" rows="3" placeholder="输入你的回答…" enterkeyhint="done"></textarea>';
    } else {
      html += '<div class="pw-clarify-opts">';
      choices.forEach(function (c) {
        html += '<label class="pw-clarify-opt">' +
          '<input type="' + (multi ? 'checkbox' : 'radio') + '" name="pwc-' + id + '" value="' + DOM.escAttr(c) + '">' +
          '<span class="pw-clarify-mark"></span>' +
          '<span class="pw-clarify-label">' + esc(c) + '</span>' +
          '</label>';
      });
      html += buildOtherRow(kind, id);
      html += '</div>';
    }
    html += '<div class="pw-clarify-foot">' +
      '<button type="button" class="pw-clarify-submit">提交</button>' +
      '<span class="pw-clarify-hint">' + (kind === 'multi' ? '可勾选多个，也可自己填' : kind === 'single' ? '选一个，或者自己填' : '直接输入') + '</span>' +
      '</div></div>';

    card.innerHTML = html;

    // 「其他」输入框获得焦点即自动勾选，省一次点击
    var otherInput = card.querySelector('.pw-clarify-other-input');
    if (otherInput) {
      otherInput.addEventListener('focus', function () {
        var box = card.querySelector('.pw-clarify-other input[type="' + (multi ? 'checkbox' : 'radio') + '"]');
        if (box) box.checked = true;
      });
    }

    /* 单选不再「点一下就提交」。以前点普通选项会直接提交，可点「其他（自己填）」那行时
       radio 先被勾上、change 立刻触发，提交上去的是字面量 __other__，用户一个字还没打。
       现在三种形态统一走「提交」按钮：它才读得到其他框里的真实文字。 */

    var btn = card.querySelector('.pw-clarify-submit');
    if (btn) {
      btn.addEventListener('click', function () {
        if (kind === 'open') {
          var ta = card.querySelector('.pw-clarify-text');
          var text = ta ? String(ta.value || '').trim() : '';
          if (!text) { var h0 = card.querySelector('.pw-clarify-hint'); if (h0) h0.textContent = '先写点什么再提交'; return; }
          submit(card, { clarify_id: clarify.clarify_id, response: text });
          return;
        }
        var picked = [];
        card.querySelectorAll('.pw-clarify-opts > .pw-clarify-opt > input').forEach(function (box) {
          if (!box.checked) return;
          if (box.value === '__other__') {
            var t = otherInput ? String(otherInput.value || '').trim() : '';
            if (t) picked.push(t);
          } else {
            picked.push(box.value);
          }
        });
        if (!picked.length) {
          var h1 = card.querySelector('.pw-clarify-hint');
          if (h1) h1.textContent = multi ? '至少勾一项' : '先选一项';
          return;
        }
        submit(card, { clarify_id: clarify.clarify_id, response: multi ? picked : picked[0] });
      });
    }

    // 「其他」里按回车 = 提交
    if (otherInput) {
      otherInput.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); if (btn) btn.click(); }
      });
    }
    var taEl = card.querySelector('.pw-clarify-text');
    if (taEl) {
      taEl.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); if (btn) btn.click(); }
      });
      setTimeout(function () { try { taEl.focus(); } catch (e) {} }, 30);
    }

    /* 2026-12-03：插进「这张卡片所属会话」的 DOM 里，不是当前屏幕上那个会话。
       会话正在显示 → 按 position 插在对应位置；没在显示 → 进缓存片段，切过去就在。
       position = 'history'：来自已存消息，直接接到末尾（它本来就是历史的一部分）。 */
    var isShown = !!shownBody;
    var target = isShown ? body : docCache;
    try { window.__pwcT = (window.__pwcT || []).concat([{sid: clarify.clarify_id, shown: isShown, sameBody: body === document.getElementById('chatBody'), targetIsBody: target === document.getElementById('chatBody'), targetTag: target ? target.nodeName : 'null', tgtKids: target ? target.childNodes.length : -1}]); } catch (e) {}
    card.setAttribute('data-pos', fromHistory ? 'history' : 'flow');
    var _anchor = null;
    if (isShown && !fromHistory) {
      try {
        if (typeof window.pwClarifyAnchor === 'function') _anchor = window.pwClarifyAnchor(window.currentSession);
      } catch (e) {}
    }
    if (!_anchor) {
      /* 拿不到锚点宁可自己造一个隐形插槽：insertBefore 需要参照节点，
         有子节点时是原子操作，没有就自己造一个。 */
      var mk = document.createElement('span');
      mk.style.display = 'none';
      target.appendChild(mk);
      _anchor = mk;
    }
    target.insertBefore(card, _anchor.nextSibling);
    if (isShown) {
      scrollToBottom();
      /* 卡片在等人，不是模型在算：把状态条从「正在回复 Ns」换成「等你选一个」，
         否则用户看着计时器一直涨，以为我卡死了。选完/超时后正常的工具事件会覆盖它。 */
      try { if (window.genBarShow) window.genBarShow('ask'); } catch (e) {}
      try {
        if (window.matchMedia && window.matchMedia('(max-width: 760px)').matches && taEl) taEl.focus();
      } catch (e) {}
    }
    try { window.pwClarifySnapshot && window.pwClarifySnapshot(sid); } catch (e) {}
  }

  window.pwClarifyAsk = ask;
  // 2026-11-12：新消息抢占。会话里那张卡片没人答时，队列 worker 会一直等它（默认 600s），
  // 后面所有消息都排在后面发不出去。用户既然改说别的了，就把挂着的提问按「跳过」结掉。
  window.pwClarifyDismissPending = function (reason, sid) {
    sid = sid || window.currentSession || '';
    var cards = Array.prototype.slice.call(document.querySelectorAll('.pw-clarify:not(.is-done)'))
      .filter(function (card) { return card.getAttribute('data-session-id') === sid; });
    if (!cards.length) return 0;
    var text = String(reason || '（跳过：用户没有回答，改为发送了新消息）');
    cards.forEach(function (card) {
      var id = card.getAttribute('data-clarify-id');
      if (!id) return;
      var headers = { 'Content-Type': 'application/json' };
      try { if (typeof monitorToken !== 'undefined' && monitorToken) headers['X-Monitor-Token'] = monitorToken; } catch (e) {}
      fetch(respondUrl(), {
        method: 'POST',
        headers: headers,
        credentials: 'same-origin',
        body: JSON.stringify({ clarify_id: id, response: text })
      }).then(function () {
        if (!card.classList.contains('is-done')) { rememberAnswered(id); finishCard(card, '已跳过（你改说了别的）'); }
      }).catch(function () {
        if (!card.classList.contains('is-done')) { rememberAnswered(id); finishCard(card, '已跳过（你改说了别的）'); }
      });
    });
    return cards.length;
  };
  window.pwClarifyRespond = function (clarifyId, response) {
    var card = document.querySelector('.pw-clarify[data-clarify-id="' + clarifyId + '"]');
    if (!card) return;
    submit(card, { clarify_id: clarifyId, response: response });
  };
})();
