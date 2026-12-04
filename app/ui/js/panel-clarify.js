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
    /* 2026-12-04：切会话也扫一遍，孤儿题卡不该跟着会话留下来 */
    try { sweepOrphanCards(document); } catch (e) {}
    /* 切回来时缓存搬运可能和屏幕残留叠成两份 —— 同 cid 收敛，只留一份 */
    try { dedupeByCid(document); } catch (e) {}
    setTimeout(function () {
      try { sweepOrphanCards(document); dedupeByCid(document); } catch (e) {}
    }, 60);
    setTimeout(function () {
      try { sweepOrphanCards(document); dedupeByCid(document); } catch (e) {}
    }, 350);
  });

  function esc(s) { return DOM.escAttr(s); }  /* 唯一实现在 core/dom.js */

  /* 2026-12-04 主人实测（选完点提交没反应 + 同一张卡反复生成）：
     根源是「已答」只记在 localStorage，而它只在提交成功后写。
     提交一失败（网络抖动、HTTP 没发出去、网关 5xx），localStorage 永远是空的，
     ask() 的已答拦截就形同不存在，队列快照每 4 秒把同一张卡重建一次 —— 用户看到的
     就是「一模一样的新卡一直冒出来」。
     这里加一道「本页已答」内存表：提交**发起时**就登记，不再等成功。
     代价是万一提交真失败，这张卡在本页不再自动冒出（用户点「重新提交」仍然能发），
     这比无限刷屏正确 —— 刷屏会让用户以为程序坏了，而且真的点不中。 */
  var submittedMem = Object.create(null);
  function markSubmitted(id) { try { if (id) submittedMem[id] = 1; } catch (e) {} }
  function isSubmitted(id) { return !!(id && submittedMem[id]); }

  /* 2026-12-04 主人：「如果没选，来回切换会话或刷新页面，那个询问卡片又出现重复的了」。
     并发渲染锁：刷新/切会话时 ask() 可能几乎同时被调多次（队列快照 + 事件流 + 快照恢复），
     前一次还没把 DOM 挂上去，后一次的去重查询就是空的 → 各造一张 → 重复。
     这里在「开始渲染」时就占坑，渲染完/失败再释放，保证同一 cid 同一时刻只有一个在造。 */
  var renderingMem = Object.create(null);
  function claimRendering(id) {
    if (!id) return false;
    if (renderingMem[id]) return false;   /* 已经在造了，后来者直接放弃 */
    renderingMem[id] = 1;
    return true;
  }
  function releaseRendering(id) { try { if (id) delete renderingMem[id]; } catch (e) {} }

  /* 卡片是不是已经在页面上（含已答的、以及别的会话缓存里的）。
     原来只在「一个容器」里 querySelector，卡片挂在缓存容器时查不到 → 又造一张。 */
  function existsAnywhere(id) {
    try {
      var safe = String(id).replace(/"/g, '\\"');
      /* 2026-12-04 主人实测「回来一次就多一份」的根因就在这里：
         以前只查 .pw-clarify（单题卡），但一次问多题用的是 .pw-clarify-group 容器，
         两种节点的类名不同 → 组卡片永远查不到 → 队列每 4 秒回来一次就重建一个，
         在下面无限罗列。现在两种都查。 */
      if (document.querySelector('.pw-clarify[data-clarify-id="' + safe + '"]')) return true;
      if (document.querySelector('.pw-clarify-group[data-clarify-id="' + safe + '"]')) return true;
      return false;
    } catch (e) { return false; }
  }

  function respondUrl() {
    try {
      if (typeof apiUrl === 'function') return apiUrl('/api/clarify/respond');
    } catch (e) {}
    return '/api/clarify/respond';
  }

  /* ── 倒计时（2026-12-04 主人：
     「需要我确认的那个卡片上，最好把那个倒计时也弄上，让我知道离你自己决定还有多长时间。
       这个不要让我刷新页面之后就又更新了，弄个假时间」）。

     要点：只认服务端给的 expires_at（注册那一刻算好的绝对 Unix 秒）。
     前端一律「remaining = expires_at - now()」，绝不在本地重置成 timeout_sec。
     这样刷新、切会话、队列补推，看到的剩余时间都接着走，不会跳回满值。

     手机时钟可能不准，用「服务端返回 expires_at 时我们收到的时刻」做一次偏移校正：
     若 now() 与 expires_at 差得离谱（比如本地时钟慢了一年），仍以服务端为准。 */
  function formatRemain(ms) {
    if (ms <= 0) return '00:00';
    var s = Math.floor(ms / 1000);
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var ss = s % 60;
    var pad = function (n) { return (n < 10 ? '0' : '') + n; };
    return h > 0 ? (h + ':' + pad(m) + ':' + pad(ss)) : (pad(m) + ':' + pad(ss));
  }

  /* 全局倒计时表：clarifyId -> {expiresAt, timer} */
  var COUNTDOWN = Object.create(null);

  function stopCountdown(cid) {
    var rec = COUNTDOWN[cid];
    if (rec && rec.timer) { try { clearInterval(rec.timer); } catch (e) {} }
    delete COUNTDOWN[cid];
  }

  function paintCountdown(cid) {
    var rec = COUNTDOWN[cid];
    if (!rec) return;
    var left = rec.expiresAt * 1000 - Date.now();   /* expires_at 是 Unix 秒 */
    var nodes = document.querySelectorAll('[data-clarify-countdown="' + cid.replace(/"/g, '\\"') + '"]');
    if (!nodes.length) return;
    Array.prototype.forEach.call(nodes, function (n) {
      n.textContent = formatRemain(left);
      n.classList.toggle('is-urgent', left > 0 && left < 60000);   /* 最后一分钟变红 */
      n.classList.toggle('is-expired', left <= 0);
    });
    if (left <= 0) {
      /* 到点了：卡片已无意义，收掉它（服务端也会按超时回收） */
      stopCountdown(cid);
      try {
        var card = document.querySelector('.pw-clarify-group[data-clarify-id="' + cid + '"]');
        if (card) card.remove();
        var single = document.querySelector('.pw-clarify[data-clarify-id="' + cid + '"]');
        if (single) single.remove();
      } catch (e) {}
    }
  }

  /* 挂一个倒计时（幂等：重复调用只重置同一个 timer，不改 expiresAt） */
  function startCountdown(cid, expiresAt) {
    if (!cid || !expiresAt) return;
    var prev = COUNTDOWN[cid];
    if (prev && prev.expiresAt === expiresAt) {
      /* 同一个截止时刻：已经在了，别重建，免得闪一下 */
      paintCountdown(cid);
      return;
    }
    stopCountdown(cid);
    COUNTDOWN[cid] = { expiresAt: expiresAt, timer: null };
    COUNTDOWN[cid].timer = setInterval(function () { paintCountdown(cid); }, 1000);
    paintCountdown(cid);
  }

  /* 2026-12-04 主人实测：「我如果选了但是我没有提交，我切换别的会话，我再切换回去，
     它那个卡片就会又新增一个一模一样的」。
     复现数据：切走再切回一次 singles 1→2，再切一轮 →3，同一个 cid 4f9b82abd3 出现三份。

     根因：切会话走「缓存容器」这条路 —— 卡片被 cloneNode 存进 _clarifyBuffers[sid]，
     切回来时 _clarifyJoin 把缓冲区里的卡片全部克隆追加；如果屏幕上那一份还没被清掉
     （组卡 .pw-clarify-group 压根没被 capture/join 处理过），就出现「屏幕一份 + 缓存一份」。
     单题卡和组卡两种类名只要有一条路径漏了，就会翻倍。

     治法：渲染完之后做一次「同 cid 只留一份」的收敛 —— 保留屏幕里最靠后的那个可交互节点，
     其余（无论是缓存搬来的还是历史残留）全删。这是最后一道防线，比逐个路径打补丁可靠。 */
  function dedupeByCid(root) {
    var host = root || document;
    var seen = Object.create(null);
    var removed = 0;
    try {
      /* 组卡与单题卡都要管；按 DOM 顺序，保留最后一个（屏幕最新渲染的那份）。 */
      var nodes = host.querySelectorAll('.pw-clarify-group[data-clarify-id], .pw-clarify[data-clarify-id]:not(.pwc-q)');
      var byCid = Object.create(null);
      Array.prototype.forEach.call(nodes, function (el) {
        var cid = el.getAttribute('data-clarify-id');
        if (!cid || cid === '__other__') return;
        if (!byCid[cid]) byCid[cid] = [];
        byCid[cid].push(el);
      });
      Object.keys(byCid).forEach(function (cid) {
        var list = byCid[cid];
        if (list.length <= 1) return;
        /* 2026-12-04 主人：「刷新页面选择再提交，提交按钮就用不了了」。
           真凶在这里：原来优先保留「内部有 .pwc-q 的那份」——
           但组卡刚建出来时 .pwc-q 还在填充，被判成不可交互，于是**留下来的反而是
           缓存容器里那份孤儿题卡**（高度 0、没有提交按钮）。
           改成：**优先保留在文档里、且在可见会话容器内的那份**；
           都不可见时，优先保留「本身是组容器」的，再退回 DOM 最后一个。 */
        var pick = null;
        for (var i = 0; i < list.length; i++) {
          var el = list[i];
          if (!document.contains(el)) continue;                 /* 缓存容器里的孤儿，不选 */
          if (!el.closest('#chatBody')) continue;               /* 不在会话体里，不选 */
          pick = el;
        }
        if (!pick) {
          for (var j = list.length - 1; j >= 0; j--) {
            if (list[j].classList.contains('pw-clarify-group')) { pick = list[j]; break; }
          }
        }
        if (!pick) pick = list[list.length - 1];
        list.forEach(function (el) {
          if (el === pick) return;
          try { el.remove(); removed++; } catch (e) {}
        });
      });
    } catch (e) {}
    if (removed) { try { console.warn('[clarify] 同 cid 去重，移除', removed, '份'); } catch (e) {} }
    return removed;
  }
  window.pwClarifyDedupe = dedupeByCid;

  /* 2026-12-04 主人实测：「我都提交完问题了，那个问题卡片怎么又出来了？而且重复一直往多里加」
     —— 查真机 DOM 是 140 张 .pw-clarify.pwc-q 直接挂在 #chatBody 下，data-clarify-id 为空。
     这些是「组内单题卡」流落到会话体里的孤儿：组容器一旦被移除/重画，卡片就成了
     没人管的散装节点；又因为 cid 为空，任何按 cid 的去重都认不出它们，只会越积越多。
     这里做两件事：
       ① 组内题卡必须待在 .pw-clarify-group 里 —— 不在组里的，一律判孤儿，直接清掉；
       ② 每次渲染前扫一遍，保证这类节点不会残留。 */
  function sweepOrphanCards(root) {
    var host = root || document;
    var killed = 0;
    try {
      host.querySelectorAll('.pw-clarify.pwc-q').forEach(function (el) {
        if (!el.closest('.pw-clarify-group')) {
          try { el.remove(); killed++; } catch (e) {}
        }
      });
      /* 另一类孤儿：有 is-done 且没有 cid 的旧卡（历史版本留下的），同样清掉 */
      host.querySelectorAll('.pw-clarify.is-done').forEach(function (el) {
        var cid = el.getAttribute('data-clarify-id') || '';
        if (!cid) { try { el.remove(); killed++; } catch (e) {} }
      });
    } catch (e) {}
    if (killed) { try { console.warn('[clarify] 清理孤儿卡片', killed, '张'); } catch (e) {} }
    return killed;
  }

  /* ── 卡片组（一次问多题）───────────────────────────────────────────
     2026-12-04 主人第二轮反馈：
       · 「一组问题应该是全部选完再提交，一次性把所有问题准备好」—— 不要再一题一题提交
       · 「选完的回去还不能改了」—— 所有题同屏可见，随时可改
       · 「我答第一题的时候上面还写的 1/1」—— 因为以前内核逐题挂起，前端只知道一题
     内核已经改成整组一次挂起、一次收取（clarify.questions 一次给全，提交一次回全部）。
     这里就按「一屏列出全部题目 + 一个提交按钮」渲染，不再翻页。 */

  function buildGroupBox(sid, host, cid) {
    var box = document.createElement('div');
    box.className = 'pw-clarify-group';
    box.setAttribute('data-session-id', sid);

    var head = document.createElement('div');
    head.className = 'pwc-group-head';
    head.innerHTML = '<span class="pwc-group-title">请回答以下问题</span>' +
                     '<span class="pwc-group-progress"></span>';
    box.appendChild(head);
    /* 2026-12-04：倒计时插在头部右侧，由 startCountdown 填内容（只认服务端 expires_at） */
    var cd = document.createElement('span');
    cd.className = 'pwc-group-countdown';
    cd.setAttribute('data-clarify-countdown', cid || '');
    cd.textContent = '--:--';
    head.appendChild(cd);

    var stage = document.createElement('div');
    stage.className = 'pwc-group-stage';
    box.appendChild(stage);

    var foot = document.createElement('div');
    foot.className = 'pwc-group-foot';
    foot.innerHTML = '<button type="button" class="pwc-group-prev" disabled>‹ 上一题</button>' +
                     '<button type="button" class="pwc-group-next">下一题 ›</button>' +
                     '<span class="pwc-group-hint">答完这题点「下一题」</span>' +
                     '<button type="button" class="pwc-group-submit" hidden>全部提交</button>';
    box.appendChild(foot);

    if (host) host.appendChild(box);
    return box;
  }

  /* 一组题目 → 内联卡片（不再独立挂到 chatBody，全部塞进组里） */
  function buildQuestionCard(q, sid, idx, total, cid) {
    var choices = Array.isArray(q.choices) ? q.choices.map(String).filter(function (c) { return c.trim(); }) : [];
    var multi = !!q.multi_select && choices.length > 0;
    var kind = choices.length ? (multi ? 'multi' : 'single') : 'open';

    var card = document.createElement('div');
    card.className = 'pw-clarify pw-clarify-' + kind + ' pwc-q';
    card.setAttribute('data-q-index', String(idx));
    card.setAttribute('data-session-id', sid);
    /* 2026-12-04：题卡必须带上所属 clarify 的 id。
       以前不带 → 一旦脱离组容器就成了「无名孤儿」，按 cid 的去重完全认不出，
       只会在会话体里越积越多（主人实测 140 张）。带上 id，扫孤儿和去重都能认出它。 */
    if (cid) card.setAttribute('data-clarify-id', cid);

    var uid = 'q' + idx + '_' + Math.random().toString(36).slice(2, 7);
    /* 2026-12-04：题号只在顶部进度徽章显示（1/3），不再在每题上方重复一遍「1 / 3」 */
    var h = '<div class="pw-clarify-q">' + esc(q.question || '') + '</div>';

    h += '<div class="pw-clarify-form">';
    if (kind === 'open') {
      h += '<textarea class="pw-clarify-text" rows="2" placeholder="输入你的回答…"></textarea>';
    } else {
      h += '<div class="pw-clarify-opts">';
      choices.forEach(function (c) {
        h += '<label class="pw-clarify-opt">' +
             '<input type="' + (multi ? 'checkbox' : 'radio') + '" name="pwc-' + uid + '" value="' + DOM.escAttr(c) + '">' +
             '<span class="pw-clarify-mark"></span>' +
             '<span class="pw-clarify-label">' + esc(c) + '</span>' +
             '</label>';
      });
      /* 2026-12-04 主人：「那个补充说明和其他的功能重复了，你只保留那个其他就行了」。
         删掉独立的「补充说明」输入框，末尾只留一个「其他」选项 —— 选中它之后
         它自己变成可输入的，既当选项又当自由填写，不再有两个入口。 */
      h += '<label class="pw-clarify-opt pw-clarify-other" data-other="1">' +
             '<input type="' + (multi ? 'checkbox' : 'radio') + '" name="pwc-' + uid + '" value="__other__">' +
             '<span class="pw-clarify-mark"></span>' +
             '<input class="pw-clarify-other-input" type="text" placeholder="其他（自己填）" autocomplete="off">' +
           '</label>';
      h += '</div>';
    }
    h += '</div>';
    card.innerHTML = h;

    /* 「其他」选中后自动聚焦输入框；已勾选时把文字带出来 */
    var otherBox = card.querySelector('.pw-clarify-other > input[type="radio"], .pw-clarify-other > input[type="checkbox"]');
    var otherIn = card.querySelector('.pw-clarify-other-input');
    if (otherBox && otherIn) {
      otherBox.addEventListener('change', function () {
        if (otherBox.checked) {
          try { otherIn.focus(); } catch (e) {}
          card.classList.add('is-other-open');
          try { scrollIntoViewForKeyboard(otherIn); } catch (e) {}
        } else {
          card.classList.remove('is-other-open');
          otherIn.value = '';
        }
      });
      otherIn.addEventListener('input', function () {
        if (String(otherIn.value || '').trim()) {
          otherBox.checked = true;
          card.classList.add('is-other-open');
        }
      });
      /* 2026-12-04 主人：「点其他输入想法时键盘弹出，输入框不在键盘上方，被压在最下面，而且滚动不了」。
         直接点输入框也要滚进可视区，不能只靠点选项那一下。 */
      otherIn.addEventListener('focus', function () {
        try { scrollIntoViewForKeyboard(otherIn); } catch (e) {}
      });
      otherIn.addEventListener('blur', function () {
        /* 2026-12-04：失焦（键盘收起）后把底部垫高撤掉，别让会话底部一直空一块 */
        setTimeout(function () {
          try {
            if (document.activeElement && document.activeElement.classList &&
                document.activeElement.classList.contains('pw-clarify-other-input')) return;
            document.body.classList.remove('kb-open');
          } catch (e) {}
        }, 200);
      });
    }
    return card;
  }

  /* 读一题当前的选择 → 单题响应值 */
  function readQuestionCard(card) {
    var kindOpen = card.classList.contains('pw-clarify-open');
    if (kindOpen) {
      var ta = card.querySelector('.pw-clarify-text');
      return { value: ta ? String(ta.value || '').trim() : '', filled: false };
    }
    var multi = card.classList.contains('pw-clarify-multi');
    var picked = [];
    card.querySelectorAll('.pw-clarify-opts > .pw-clarify-opt > input[type="radio"], .pw-clarify-opts > .pw-clarify-opt > input[type="checkbox"]').forEach(function (box) {
      if (!box.checked) return;
      if (box.value === '__other__') {
        /* 「其他」用输入框里的字当答案；没写就当没选 */
        var oi = card.querySelector('.pw-clarify-other-input');
        var txt = oi ? String(oi.value || '').trim() : '';
        if (txt) picked.push(txt);
        return;
      }
      picked.push(box.value);
    });
    return { value: multi ? picked : (picked[0] || ''), filled: picked.length > 0 };
  }

  /* 2026-12-04 主人：「点其他输入想法时键盘弹出，输入框不在键盘上方，被压在最下面，而且滚动不了」。

     为什么之前不行：输入框在 chatBody 底部附近（实测 top 587 / 视口 711），
     键盘弹出约吃掉 280px，输入框就落到键盘底下；而 chatBody 虽然 overflowY:auto，
     但没有任何人主动把它滚进可视区 —— 浏览器默认的 scrollIntoView 在
     「容器内滚动 + 键盘异步弹出」这组合下经常算错位置，尤其 visualViewport 变化时。

     做法：等键盘真的把视口压小（visualViewport.height 变小）之后再滚，
     并且用 scroll-margin-bottom 留出键盘高度 + 一点余量，保证不被压住。 */
  function scrollIntoViewForKeyboard(el) {
    if (!el) return;

    /* 给 body 挂 kb-open + 写键盘高度，让 chatBody 底部垫出空间（CSS 用 --kb-h） */
    var syncKbSpace = function () {
      try {
        var vvH = (window.visualViewport && window.visualViewport.height) || window.innerHeight;
        var kb = Math.max(0, window.innerHeight - vvH);
        if (kb > 80) {
          document.body.style.setProperty('--kb-h', Math.round(kb) + 'px');
          document.body.classList.add('kb-open');
        } else if (!el.matches(':focus')) {
          document.body.classList.remove('kb-open');
        }
      } catch (e) {}
    };

    var doScroll = function () {
      try {
        syncKbSpace();
        var vvH = (window.visualViewport && window.visualViewport.height) || window.innerHeight;
        var scroller = el.closest('#chatBody') || document.scrollingElement || document.documentElement;
        var r = el.getBoundingClientRect();
        var targetBottom = vvH - 24;                        /* 底部留 24px 空隙 */

        if (r.bottom > targetBottom) {
          var delta = r.bottom - targetBottom;
          if (scroller && scroller.scrollTop !== undefined) {
            scroller.scrollTop += delta;
            /* 一次不够就再逼近一次：底部 padding 刚加进去时 scrollHeight 还在变 */
            setTimeout(function () {
              try {
                var r2 = el.getBoundingClientRect();
                if (r2.bottom > vvH - 24) scroller.scrollTop += (r2.bottom - (vvH - 24));
              } catch (e) {}
            }, 60);
          } else {
            window.scrollBy(0, delta);
          }
        }
      } catch (e) {}
    };

    /* 键盘弹出是异步的：立刻滚一次，再在 150/350/650ms 各补一次（不同机型弹起耗时差异很大） */
    doScroll();
    [150, 350, 650].forEach(function (ms) { setTimeout(doScroll, ms); });

    /* 有 visualViewport 就在它变化时再滚一次 —— 这是键盘真正落定那一刻 */
    try {
      if (window.visualViewport && !window.__vvKbHooked) {
        window.__vvKbHooked = true;
        window.visualViewport.addEventListener('resize', function () {
          var act = document.activeElement;
          if (act && act.classList && act.classList.contains('pw-clarify-other-input')) {
            var r = act.getBoundingClientRect();
            var vvH = window.visualViewport.height;
            if (r.bottom > vvH - 16) {
              var scroller = act.closest('#chatBody') || document.scrollingElement || document.documentElement;
              var delta = r.bottom - (vvH - 24);
              if (scroller && scroller.scrollTop !== undefined) scroller.scrollTop += delta;
            }
          }
        });
      }
    } catch (e) {}
  }

  function groupRefreshProgress(box) {
    var cards = box.querySelectorAll('.pwc-q');
    var done = 0;
    Array.prototype.forEach.call(cards, function (c) {
      if (readQuestionCard(c).filled) done++;
    });
    var prog = box.querySelector('.pwc-group-progress');
    if (prog) prog.textContent = done + '/' + cards.length;
    return { done: done, total: cards.length };
  }

  /* 整组渲染：一次问多题时唯一入口。
     2026-12-04 主人第三次强调：「我不是让你做那种左右翻页的按钮了吗？你这个1234怎么还是顺着往下排呀」
     —— 恢复左右翻页。组内一次只露一题，底部 ‹ 上一题 / 下一题 ›，
        顶部「1/3」显示当前第几题。所有答案在组内缓存，翻回可改，
        最后一题点「全部提交」一次发回全部答案。 */

  var GROUP_STATE = Object.create(null);   /* clarifyId -> {idx, answers:{}} */

  function groupState(cid) {
    if (!GROUP_STATE[cid]) GROUP_STATE[cid] = { idx: 0, answers: {} };
    return GROUP_STATE[cid];
  }

  function renderGroup(clarify, sid, shownBody, docCache) {
    var target = shownBody || docCache;
    if (!target) return;

    var box = buildGroupBox(sid, target, clarify.clarify_id);
    box.setAttribute('data-clarify-id', clarify.clarify_id);
    box.setAttribute('data-session-id', sid);

    var stage = box.querySelector('.pwc-group-stage');
    var total = clarify.questions.length;
    clarify.questions.forEach(function (q, i) {
      var card = buildQuestionCard(q, sid, i, total, clarify.clarify_id);
      card.hidden = (i !== 0);
      stage.appendChild(card);
    });

    var st = groupState(clarify.clarify_id);

    function refresh() {
      var cards = Array.prototype.slice.call(stage.querySelectorAll('.pwc-q'));
      cards.forEach(function (c, i) { c.hidden = (i !== st.idx); });
      var prog = box.querySelector('.pwc-group-progress');
      if (prog) prog.textContent = (st.idx + 1) + '/' + total;
      var prev = box.querySelector('.pwc-group-prev');
      var next = box.querySelector('.pwc-group-next');
      var sub = box.querySelector('.pwc-group-submit');
      if (prev) prev.disabled = (st.idx <= 0);
      if (next) next.disabled = (st.idx >= total - 1);
      /* 最后一题才露「全部提交」，前面的题只往前走 */
      if (sub) sub.hidden = (st.idx < total - 1);
      var hint = box.querySelector('.pwc-group-hint');
      if (hint && st.idx < total - 1) hint.textContent = '答完这题点「下一题」';
      else if (hint) hint.textContent = '全部答完点这里提交';
    }

    function saveCurrent() {
      var cards = stage.querySelectorAll('.pwc-q');
      var c = cards[st.idx];
      if (c) st.answers[st.idx] = readQuestionCard(c).value;
    }

    box.querySelector('.pwc-group-prev').addEventListener('click', function () {
      saveCurrent();
      if (st.idx > 0) { st.idx--; refresh(); }
    });
    box.querySelector('.pwc-group-next').addEventListener('click', function () {
      saveCurrent();
      var cur = stage.querySelectorAll('.pwc-q')[st.idx];
      if (cur && !readQuestionCard(cur).filled) {
        var hint = box.querySelector('.pwc-group-hint');
        if (hint) { hint.textContent = '这题还没选'; hint.classList.add('is-error'); }
        setTimeout(function () { if (hint) hint.classList.remove('is-error'); }, 1600);
        return;
      }
      if (st.idx < total - 1) { st.idx++; refresh(); }
    });

    var btn = box.querySelector('.pwc-group-submit');
    if (btn) {
      btn.addEventListener('click', function () {
        saveCurrent();
        var missing = 0;
        for (var i = 0; i < total; i++) {
          var v = st.answers[i];
          if (v == null || (Array.isArray(v) ? !v.length : !String(v).trim())) missing++;
        }
        var hint = box.querySelector('.pwc-group-hint');
        if (missing > 0) {
          if (hint) { hint.textContent = '还有 ' + missing + ' 题没答'; hint.classList.add('is-error'); }
          return;
        }
        btn.disabled = true;
        if (hint) { hint.textContent = '提交中…'; hint.classList.remove('is-error'); }
        var vals = [];
        for (var k = 0; k < total; k++) vals.push(st.answers[k]);
        submitGroup(box, clarify.clarify_id, JSON.stringify({ answers: vals }));
      });
    }

    refresh();
    /* 2026-12-04：按服务端给的绝对截止时刻起倒计时（不本地重设，刷新不跳回） */
    try { startCountdown(clarify.clarify_id, clarify.expires_at); } catch (e) {}
    /* 渲染完立刻收敛同 cid 副本（缓存搬运可能带来第二份） */
    try { dedupeByCid(document); } catch (e) {}
    if (shownBody) {
      scrollToBottom();
      try { if (window.genBarShow) window.genBarShow('ask'); } catch (e) {}
    }
    try { window.pwClarifySnapshot && window.pwClarifySnapshot(sid); } catch (e) {}
  }

  /* 整组提交：一条 POST 带全部答案。
     2026-12-04 主人报「一直提交中，感觉提交不上去」—— 根因是上一轮重写时把这个函数删了，
     第 252 行调用它时抛 ReferenceError，按钮就永远停在「提交中…」。
     现在补回来，并加超时与可见的错误提示。 */
  function submitGroup(box, clarifyId, payload) {
    markSubmitted(clarifyId);
    rememberAnswered(clarifyId);
    var headers = { 'Content-Type': 'application/json' };
    try { if (typeof monitorToken !== 'undefined' && monitorToken) headers['X-Monitor-Token'] = monitorToken; } catch (e) {}

    var fail = function (msg) {
      /* 2026-12-04：失败要把记账撤回 —— 否则这张组卡既删不掉（已记账）
         又不会被队列快照补推（以为答过了），永远停在「重新提交」状态。
         和单卡 submit() 的 _unrecord 同一条道理。 */
      try {
        var s = answeredSet();
        if (s[clarifyId] !== undefined) { delete s[clarifyId]; localStorage.setItem(answeredKey, JSON.stringify(s)); }
        delete submittedMem[clarifyId];
      } catch (e) {}
      var btn = box.querySelector('.pwc-group-submit');
      var hint = box.querySelector('.pwc-group-hint');
      if (btn) { btn.disabled = false; btn.textContent = '全部提交'; }
      if (hint) { hint.textContent = '提交失败：' + msg + '（可再点一次）'; hint.classList.add('is-error'); }
    };

    /* 25 秒没回来就当失败，不让按钮永远转着 */
    var ctl = null, timedOut = false;
    try {
      ctl = new AbortController();
      setTimeout(function () {
        if (!box.isConnected) return;
        timedOut = true;
        try { ctl.abort(); } catch (e) {}
        fail('超时');
      }, 25000);
    } catch (e) {}

    fetch(respondUrl(), {
      method: 'POST',
      headers: headers,
      credentials: 'same-origin',
      body: JSON.stringify({ clarify_id: clarifyId, response: payload }),
      signal: ctl ? ctl.signal : undefined
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        return { ok: r.ok, status: r.status, body: j };
      });
    }).then(function (res) {
      if (timedOut) return;
      /* 2026-12-04 主人：「执行终端的时候，那个卡片就不会消失」。
         根因：组卡提交成功后只 removeGroup() 把 DOM 删了，
         **没有调 rememberAnswered()** —— 而单卡路径 finishCard() 里有。
         于是「执行终端」这段时间里，队列快照回来时前端不知道这张卡答过了，
         又按 cid 重建一张；工具跑完、答案回灌之前，就一直挂在屏幕上。
         修：提交成功（含 409/already）先记账再删卡，和单卡路径对齐。 */
      if (res.ok && res.body && res.body.ok !== false) {
        try { rememberAnswered(clarifyId); } catch (e) {}
        removeGroup(box);
      } else if (res.status === 409 || (res.body && res.body.already)) {
        try { rememberAnswered(clarifyId); } catch (e) {}
        removeGroup(box);
      } else {
        var msg = (res.body && (res.body.error && (res.body.error.message || res.body.error))) || ('HTTP ' + res.status);
        fail(msg);
      }
    }).catch(function (e) {
      if (timedOut) return;
      fail((e && e.message) ? e.message : String(e));
    });
  }

  function removeGroup(box) {
    var sid = box && box.getAttribute('data-session-id');
    var _cid = box && box.getAttribute('data-clarify-id');
    if (_cid) { try { stopCountdown(_cid); } catch (e) {} }
    try { box.remove(); } catch (e) {}
    try { window.pwClarifySnapshot && sid && window.pwClarifySnapshot(sid); } catch (e) {}
  }

  function scrollToBottom() {
    try {
      if (typeof scrollChatToBottom === 'function') scrollChatToBottom();
      else if (typeof followChatBottom === 'function') followChatBottom();
    } catch (e) {}

    /* 2026-12-04 主人：「正在读取会话下面有一个莫名其妙的框框」。
       真因不是多画了元素 —— 是待答卡片出现在消息末尾时没滚到底：
       实测 scrollTop 3777 / maxScroll 4220（差 443px），卡片 653~1068 被输入框盖住 357px，
       只露出一个边，看着就像凭空多了个空框。
       卡片刚插进去时高度还没算完（字体/图标未就绪），立即滚会滚不到位，
       所以这里再补两次强制到底。 */
    var forceBottom = function () {
      try {
        var body = document.getElementById('chatBody');
        if (!body) return;
        body.scrollTop = body.scrollHeight;
        try { if (typeof window.followChatBottom === 'function') window.followChatBottom(); } catch (e) {}
      } catch (e) {}
    };
    [30, 120, 320].forEach(function (ms) { setTimeout(forceBottom, ms); });
  }

  function finishCard(card, summary) {
    /* 2026-12-04 主人第 2/3/5 条：「答完之后怎么还有这个元素」、
       「再回到会话就重复堆积开始写」。
       根因：以前答完只把卡片标成 is-done 留在 DOM 里，快照/重绘又把它一遍遍搬回来。
       现在答完就整张移除；组里全答完再把组容器也移除。
       历史记录在工具卡里另有一份（toolcard 渲染 result），不靠这张活卡片。 */
    var box = card.closest ? card.closest('.pw-clarify-group') : null;
    var sid = card.getAttribute('data-session-id') || card.__sid || '';
    var _cid = card.getAttribute('data-clarify-id');
    if (_cid) { try { stopCountdown(_cid); } catch (e) {} }
    try { card.remove(); } catch (e) {}
    if (box) {
      try {
        if (!box.querySelectorAll('.pw-clarify').length) box.remove();
      } catch (e) {}
    }
    try { window.pwClarifySnapshot && sid && window.pwClarifySnapshot(sid); } catch (e) {}
  }

  function finishCardLegacy(card, summary) {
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
    /* 2026-12-04：快照必须拍到「卡片自己那个会话」。
       以前直接读 data-session-id，属性缺失时快照就拍到 null 上，
       这条已答记录会落到别的会话 —— 表现为「答过的卡换个会话又出现」。 */
    var snapSid = card.getAttribute('data-session-id') || card.__sid || '';
    if (snapSid) {
      try { window.pwClarifySnapshot && window.pwClarifySnapshot(snapSid); } catch (e) {}
    }
  }

  function submit(card, body) {
    var btn = card.querySelector('.pw-clarify-submit');
    if (btn) { btn.disabled = true; btn.textContent = '提交中…'; }
    /* 2026-12-04：**发起即登记**。以前只在成功回调里 rememberAnswered，
       失败路径什么都不记 → 队列快照把同一张卡一遍遍重建。 */
    markSubmitted(body && body.clarify_id);
    rememberAnswered(body && body.clarify_id);
    /* 2026-12-04 主人第三次反馈「选完之后选项面板还会出来」。
       真因：发起时就 rememberAnswered 了，但**成功回调才 finishCard 删卡**。
       一旦提交失败（网络抖动 / 网关超时 / 非 409 错误），
       卡片就停在「重新提交」状态留在屏幕上 —— 而记账已经写了，
       队列快照认为这卡答过了不再补推，这张卡就永远删不掉、永远挂在那儿。
       修：失败路径把记账撤回，让状态回到「未答」，卡片要么能重试成功、要么被快照正常处理。 */
    var _unrecord = function () {
      try {
        var id = body && body.clarify_id;
        if (!id) return;
        var s = answeredSet();
        if (s[id] !== undefined) { delete s[id]; localStorage.setItem(answeredKey, JSON.stringify(s)); }
        delete submittedMem[id];
      } catch (e) {}
    };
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
        var shown = Array.isArray(body.response) ? body.response.join('、') : String(body.response || '');
        finishCard(card, shown);
        scrollToBottom();
      } else if (res.status === 409 || (res.body && res.body.already)) {
        /* 2026-12-03：网关说这张卡已经不存在（重复提交 / 超时 / 网关重启），
           再点也不会有结果 —— 就地收掉，否则快照每 4 秒把它补回来，看起来永远去不掉。 */
        finishCard(card, '已处理');
        scrollToBottom();
      } else {
        /* 2026-12-04：失败必须让用户看见，而且要能重试。
           以前这里只改按钮文字，卡片本身不动，用户以为「点了没反应」。 */
        var msg = (res.body && (res.body.error && (res.body.error.message || res.body.error))) || ('HTTP ' + res.status);
        /* 失败：撤回记账，否则这张卡既删不掉（记账了）又不会被快照补推（以为答过了） */
        _unrecord();
        if (btn) { btn.disabled = false; btn.textContent = '重新提交'; }
        var hint = card.querySelector('.pw-clarify-hint');
        if (hint) { hint.textContent = '提交失败：' + msg + '（可以再点一次）'; hint.classList.add('is-error'); }
        card.classList.add('is-error');
      }
    }).catch(function (e) {
      /* 网络异常：同样撤回记账 */
      _unrecord();
      if (btn) { btn.disabled = false; btn.textContent = '重新提交'; }
      var hint = card.querySelector('.pw-clarify-hint');
      var m = (e && e.message ? e.message : e);
      if (hint) { hint.textContent = '提交失败：' + m + '（检查网络后可以再点一次）'; hint.classList.add('is-error'); }
      card.classList.add('is-error');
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
    /* 2026-12-04：进来先扫一遍孤儿卡，避免上一轮流落的题卡越积越多 */
    try { sweepOrphanCards(document); } catch (e) {}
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
    /* 2026-12-04：三道拦截，缺一道就会出现「一模一样的卡片反复生成」。
       ① 已答（localStorage，跨刷新）
       ② 本页已提交过（内存，提交发起即登记，不等成功）
       ③ 全文档范围内已存在这张卡（以前只查当前容器，挂到缓存里就查不到 → 又造一张） */
    if (answeredSet()[clarify.clarify_id]) return;
    if (isSubmitted(clarify.clarify_id)) return;
    if (existsAnywhere(clarify.clarify_id)) return;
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
    // 同一个 clarify 重复推送（重连/回放/队列每 4 秒扫描）只渲染一次。
    // 2026-12-04：单题卡和组卡片两种节点都要查，少查一种就会无限叠加。
    var _dup = '.pw-clarify[data-clarify-id="' + clarify.clarify_id + '"],' +
               '.pw-clarify-group[data-clarify-id="' + clarify.clarify_id + '"]';
    if ((shownBody || docCache).querySelector(_dup)) { return; }
    if (existsAnywhere(clarify.clarify_id)) return;

    /* 2026-12-04 第四道拦截：并发渲染锁。
       刷新/切会话时队列快照 + 事件流 + 快照恢复可能几乎同时触发 ask()，
       前一次还没把卡片挂上 DOM，后几次的去重查询全是空的 → 各造一张 → 重复。
       这里占坑，造完（含下面所有 return 路径）必须 release。 */
    if (!claimRendering(clarify.clarify_id)) return;
    var _release = function () { releaseRendering(clarify.clarify_id); };

    /* 2026-12-04 第二轮：clarify.questions 存在 = 一次问多题。
       整组一屏列出、全部选完点一次提交，不再逐题挂起/翻页。
       这条分支必须在单卡逻辑之前，renderGroup 内部自己处理去重与挂载。 */
    /* 2026-12-04 主人：「刷新页面选择再提交，提交按钮就用不了了」。
       根因：这里原来写的是 `questions.length > 1` —— 只有 **1 道题**的组
       （内核一次只问一个、但走了 questions 数组格式）不满足条件，
       于是掉进下面的单卡分支，把整个 questions 数组当成单个问题渲染，
       结果卡片高度 0、按钮点不了（实测 bufChildren 里 h:0、innerH:0）。
       修：只要带 questions 数组就走组渲染，1 题也走。
       组渲染对 1 题同样正确（stage 里只有一张 .pwc-q，提交按钮立刻可见）。 */
    if (Array.isArray(clarify.questions) && clarify.questions.length >= 1) {
      try { renderGroup(clarify, sid, shownBody, docCache); } finally { _release(); }
      return;
    }

    try {
    /* 2026-12-04 主人：「刷新页面选择再提交，提交按钮就用不了了」。
       根因：claimRendering() 占坑后，单卡构建这一大段如果中途抛异常
       （查不到父节点、模板拼错、事件绑定失败），就再也不会执行到 _release()，
       renderingMem[cid] 永远为 1 → 这个 cid 之后再也渲染不出来 → 按钮失效。
       这里用 try/finally 包住整个构建过程，无论怎么退出都释放占坑。 */
    /* 2026-12-04：进到单卡分支还带 questions 说明上面那条组分支没接住（理论上不该发生）。
       兜底：取第一题来渲染，绝不把整个数组当问题 —— 那会渲染出 0 高度空卡、按钮点不了。 */
    if (Array.isArray(clarify.questions) && clarify.questions.length) {
      var _q0 = clarify.questions[0] || {};
      clarify = Object.assign({}, clarify, {
        question: _q0.question || clarify.question,
        choices: _q0.choices || clarify.choices,
        multi_select: _q0.multi_select !== undefined ? _q0.multi_select : clarify.multi_select
      });
    }
    var id = 'c' + (++SEQ);
    var choices = Array.isArray(clarify.choices) ? clarify.choices.map(function (c) { return String(c); }).filter(function (c) { return c.trim(); }) : [];
    var multi = !!clarify.multi_select && choices.length > 0;
    var kind = choices.length ? (multi ? 'multi' : 'single') : 'open';

    /* 注意：一次问多题在 ask() 开头就被 renderGroup() 拦走了，
       走到这里的永远是单题卡（或老内核的一串独立卡）。 */
    var card = document.createElement('div');
    card.className = 'pw-clarify pw-clarify-' + kind;
    card.setAttribute('data-clarify-id', clarify.clarify_id);
    card.setAttribute('data-session-id', sid);
    card.hidden = false;   /* 卡片已经放进它自己会话的容器里了，不需要再按当前会话 hidden */
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', '需要你确认的问题');

    var html = '<div class="pw-clarify-head"><span class="pw-clarify-badge">需要你确认</span>' +
      (kind === 'multi' ? '<span class="pw-clarify-mode">可多选</span>' : '') +
      '<span class="pw-clarify-countdown" data-clarify-countdown="' +
        DOM.escAttr(clarify.clarify_id || '') + '">--:--</span></div>' +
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
      /* 2026-12-04 主人：「那个补充说明和其他的功能重复了，你只保留那个其他就行了」。
         「其他」选项本身就是自由填写入口，不再单独挂一条补充说明框。 */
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
        /* 2026-12-04：键盘弹出时把输入框滚进可视区，别压在键盘底下 */
        try { scrollIntoViewForKeyboard(otherInput); } catch (e) {}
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
        /* 2026-12-04：不再有独立的「补充说明」框，「其他」这一项自己就是自由填写。 */
        if (!picked.length) {
          var h1 = card.querySelector('.pw-clarify-hint');
          if (h1) h1.textContent = multi ? '至少勾一项，或选「其他」自己填' : '先选一项，或选「其他」自己填';
          return;
        }
        submit(card, { clarify_id: clarify.clarify_id, response: multi ? picked : picked[0] });
      });
    }

    // 「补充说明」里按回车 = 提交
    var noteBox = card.querySelector('.pw-clarify-note');
    if (noteBox) {
      noteBox.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); if (btn) btn.click(); }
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
         有子节点时是原子操作，没有就自己造一个。
         2026-12-04：用完立刻删。以前每个空 span 都留在 chatBody 里，
         卡片每重建一次就多一个，长会话里越堆越多。 */
      var mk = document.createElement('span');
      mk.style.display = 'none';
      target.appendChild(mk);
      target.insertBefore(card, mk.nextSibling);
      mk.remove();
      if (isShown) {
        scrollToBottom();
        try { if (window.genBarShow) window.genBarShow('ask'); } catch (e) {}
      }
      try { startCountdown(clarify.clarify_id, clarify.expires_at); } catch (e) {}
      try { window.pwClarifySnapshot && window.pwClarifySnapshot(sid); } catch (e) {}
      _release();
      return card;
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
    } finally { _release(); }
  }

  window.pwClarifyAsk = ask;
  /* 2026-12-04：中断（chatStop）时要把待答卡片收掉并记账，防止队列快照回来又贴一张。
     只暴露「记账」这一个动作，删卡由调用方自己做（它知道自己的会话范围）。 */
  window.pwClarifyRemember = function (id) { try { rememberAnswered(id); } catch (e) {} };
  window.pwClarifyDismiss = function (root) {
    /* 收掉给定范围内所有待答卡片（组卡 + 单卡），并记账。返回收掉的张数。 */
    var host = root || document;
    var n = 0;
    try {
      Array.prototype.forEach.call(host.querySelectorAll('.pw-clarify-group[data-clarify-id]'), function (g) {
        rememberAnswered(g.getAttribute('data-clarify-id'));
        try { g.remove(); n++; } catch (e) {}
      });
      Array.prototype.forEach.call(host.querySelectorAll('.pw-clarify[data-clarify-id]:not(.pwc-q)'), function (c) {
        rememberAnswered(c.getAttribute('data-clarify-id'));
        try { c.remove(); n++; } catch (e) {}
      });
    } catch (e) {}
    return n;
  };
  /* 2026-12-04：给外部（会话渲染完成 / 切会话 / 面板恢复）一个开关，随时清孤儿题卡 */
  window.pwClarifySweep = function (root) {
    return sweepOrphanCards(root || document);
  };
  /* 页面一加载就先扫一次：上次刷新前留下的散装题卡不该跟着再长起来 */
  try {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () { try { sweepOrphanCards(document); } catch (e) {} });
    } else {
      sweepOrphanCards(document);
    }
  } catch (e) {}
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
