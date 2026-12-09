/* panel-slash.js — 斜杠命令：注册表 + 自动补全 + 命令 chip
 *
 * 设计要点：
 * 1. 一张表驱动三处：自动补全候选、快捷指令面板、/help。
 * 2. 执行仍走 window.handleSlashCommand（panel-workspace-ui.js），本文件只负责
 *    「把命令送到它手上」和「参数填写的交互」，不重复实现业务分支。
 * 3. 带参命令选中后不弹框：命令收进 chip，光标落进 textarea，用户只打参数。
 *    发送时 sendChat 把 chip 拼回 `/cmd 参数`。
 */
(function () {
  'use strict';
  if (window.__slashInit) return;
  window.__slashInit = 1;

  /* kind: none=选中即执行（不收参数）
   *       chip=必须填参数，选中后进 chip
   *       opt =参数可选，选中后也进 chip，但 chip 里直接回车就是只发命令本身
   *       pick=就地选单
   * 注意 opt 也会进 chip（历史如此）。要「选了就跑、不问参数」只能用 none。 */
  var groups = [
    {title: '当前任务', entries: [
      ['goal', '长期目标', '设定跨回合目标，可查看、暂停和继续', '目标', 'chip', '◎'],
      ['plan', '只做计划', '生成待审阅的方案，本轮禁用执行工具', '要规划什么', 'chip', '☷'],
      ['steer', '补充当前回合', '合并到当前气泡，下一次模型请求读取补充', '补充要求', 'chip', '↪'],
      ['queue', '排队发送', '等当前回合结束，单独排队执行', '下一条消息', 'chip', '≡'],
      ['stop', '停止当前回合', '取消正在执行的这一轮', '', 'none', '■', ['interrupt']]
    ]},
    {title: '会话与设置', entries: [
      ['new', '新建会话', '设置会话名称与归类', '', 'none', '＋'],
      ['title', '名称与归类', '编辑当前会话，也可输入 /title 新名称', '', 'none', '✎'],
      ['compress', '压缩上下文', '早段以摘要替换，保留近期消息及归档原文', '', 'none', '⇲', ['compact']],
      ['model', '切换模型', '为当前会话选择模型', '', 'none', '◈', ['provider']],
      ['personality', '表达风格', '设置当前会话的表达方式', '', 'none', '◌']
    ]},
    {title: '查看与帮助', entries: [
      ['usage', '会话用量', '查看模型返回的用量与上下文估算', '', 'none', '↗', ['insights']],
      ['status', '运行状态', '查看服务与当前任务状态', '', 'none', '◉'],
      ['help', '命令帮助', '查看命令与参数', '', 'none', '?']
    ]}
  ];
  var CMDS = groups.flatMap(function (g) {
    return g.entries.map(function ([n, title, d, a, k, ico, aliases]) {
      return {n, title, d, a, k, ico, aliases: aliases || [], group: g.title};
    });
  });
  window.SLASH_COMMANDS = CMDS;
  function byName(n) { return CMDS.find(function(c) { return c.n === n || c.aliases.includes(n); }); }
  window.panelSlashName = function(n) { return byName(n)?.n || n; };

  var pop = null, items = [], sel = 0, chipBar = null, chipEl = null;
  window.__slashPending = null;

  function el(tag, cls, html) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  }
  function ta() { return document.getElementById('chatInput'); }

  /* ── 候选浮层 ───────────────────────────────────────────── */
  function ensurePop() {
    if (pop && pop.isConnected) return pop;
    pop = el('div', 'slash-pop');
    pop.id = 'slashPop';
    pop.setAttribute('role', 'listbox');
    pop.hidden = true;
    document.body.appendChild(pop);
    return pop;
  }

  function place() {
    var t = ta(); if (!t || !pop || pop.hidden) return;
    var r = t.getBoundingClientRect();
    var h = pop.offsetHeight || 0;
    var top = r.top - h - 6;
    if (top < 8) top = r.bottom + 6;              // 上方不够就翻到下面
    pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - pop.offsetWidth - 8)) + 'px';
    pop.style.top = top + 'px';
    pop.style.minWidth = Math.min(Math.max(r.width, 260), 520) + 'px';
  }

  function filter(cmds, q) {
    q = q.toLowerCase();
    if (!q) return cmds;
    var starts = [], has = [];
    for (var i = 0; i < cmds.length; i++) {
      var c = cmds[i];
      if (c.n.indexOf(q) === 0) starts.push(c);
      else if (c.n.indexOf(q) > 0 || c.d.indexOf(q) >= 0) has.push(c);
    }
    return starts.concat(has);
  }

  function render(q) {
    ensurePop();
    items = filter(CMDS, q);
    sel = 0;
    if (!items.length) { pop.hidden = true; return; }
    pop.innerHTML = '';
    items.forEach(function (c, i) {
      var row = el('div', 'slash-item' + (i === 0 ? ' on' : ''));
      row.setAttribute('role', 'option');
      row.dataset.name = c.n;
      row.innerHTML = '<span class="slash-name">/' + c.n + (c.a ? ' <i>' + c.a + '</i>' : '') + '</span>' +
                      '<span class="slash-desc">' + c.d + '</span>';
      row.addEventListener('mousedown', function (ev) { ev.preventDefault(); pick(i); });
      pop.appendChild(row);
    });
    pop.hidden = false;
    place();
  }

  function move(d) {
    if (!pop || pop.hidden) return;
    var rows = pop.querySelectorAll('.slash-item');
    if (!rows.length) return;
    rows[sel] && rows[sel].classList.remove('on');
    sel = (sel + d + rows.length) % rows.length;
    rows[sel].classList.add('on');
    if (rows[sel].scrollIntoView) rows[sel].scrollIntoView({ block: 'nearest' });
  }

  function hidePop() { if (pop) pop.hidden = true; }

  /* ── chip ──────────────────────────────────────────────── */
  function ensureChipBar() {
    if (chipBar && chipBar.isConnected) return chipBar;
    chipBar = el('div', 'slash-chips');
    chipBar.id = 'slashChipBar';
    var anchor = document.getElementById('skillChips');
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(chipBar, anchor.nextSibling);
    else document.getElementById('chatComposer').prepend(chipBar);
    return chipBar;
  }

  function setChip(name) {
    window.__slashPending = byName(name) || { n: name, k: 'chip', a: '' };
    window.syncComposerOptionLocks?.();
    ensureChipBar();
    chipBar.innerHTML = '';
    chipEl = el('span', 'slash-chip');
    chipEl.innerHTML = '<b>/' + name + '</b>' +
      (window.__slashPending.a ? '<em>' + window.__slashPending.a + '</em>' : '') +
      '<button type="button" aria-label="取消命令" title="取消">×</button>';
    chipEl.querySelector('button').addEventListener('click', function (e) { e.preventDefault(); clearChip(); });
    chipBar.appendChild(chipEl);
    chipBar.hidden = false;
    var t = ta(); if (t) { t.focus(); t.placeholder = window.__slashPending.a || '输入参数…'; }
  }

  window.slashClearChip = function () { clearChip(); };
  function clearChip() {
    window.__slashPending = null;
    window.syncComposerOptionLocks?.();
    if (chipBar) { chipBar.innerHTML = ''; chipBar.hidden = true; }
    var t = ta(); if (t) { t.placeholder = '输入消息…'; }
  }

  /* ── 选中一条命令 ───────────────────────────────────────── */
  function pick(i) {
    var c = items[i]; if (!c) return;
    hidePop();
    window.slashInsert(c.n, true);
  }

  /* ── 输入联动 ───────────────────────────────────────────── */
  function onInput() {
    var t = ta(); if (!t) return;
    var v = t.value;
    if (window.__slashPending) { hidePop(); return; }     // chip 模式不再弹候选
    if (/^\/\S+\s/.test(v)) { hidePop(); return; }
    /* 只要行首是 /，就弹候选。
       旧版正则 /^\/([a-z]*)$/ 要求整框只有一个 /词，用户「先打了一堆字、再把光标
       挪到最前面补 /」时 value 变成 "/一堆中文"，正则不匹配 → 浮层不弹（2026-11-11 报的）。
       现在只认行首 /，后面第一个词若全是字母数字就当过滤词，否则当空查询列全量。 */
    if (v.charAt(0) === '/') {
      var w = v.slice(1).split(/\s/)[0];
      render(/^[a-z0-9]*$/i.test(w) ? w : '');
      return;
    }
    hidePop();
  }

  function onKeyDown(e) {
    if (window.__slashPending) {
      if (e.key === 'Escape') { e.preventDefault(); clearChip(); return; }
      if (e.key === 'Backspace' && !ta().value) { e.preventDefault(); clearChip(); return; }
      if (e.key === 'Enter' && !e.shiftKey) { window.__slashEnter = true; }
      return;
    }
    if (!pop || pop.hidden) {
      /* 空输入框按 / 立刻弹全量 */
      if (e.key === '/' && !ta().value) { setTimeout(function () { render(''); }, 0); }
      return;
    }
    if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
    else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); pick(sel); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); hidePop(); }
  }

  /* Enter 发送时若浮层开着，先收浮层不发送（onKey 在冒泡阶段，这里已 stopPropagation） */

  function bind() {
    var t = ta(); if (!t || t.__slashBound) return;
    t.__slashBound = 1;
    t.addEventListener('input', onInput);
    t.addEventListener('keydown', onKeyDown, true);      // 捕获阶段，抢在 onKey 之前
    t.addEventListener('blur', function () { setTimeout(hidePop, 120); });
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    document.addEventListener('click', function (e) {
      if (pop && !pop.hidden && !pop.contains(e.target) && e.target !== t) hidePop();
    });
  }

  window.slashInsert = function (name, fromCompletion) {
    var c = byName(String(name || '').replace(/^\//, '').toLowerCase());
    if (!c) return false;
    var t = ta();
    if (fromCompletion && t) { t.value = ''; t.style.height = 'auto'; }
    if (c.k === 'none') {
      window.handleSlashCommand('/' + c.n, {keepDraft: !fromCompletion});
    } else {
      setChip(c.n);
    }
    return true;
  };

  if (window.PV) window.PV.quickGroups = groups.map(function(g) {
    return {title:g.title, commands:CMDS.filter(c => c.group === g.title).map(c => ({
      ico:c.ico, title:c.title, sub:c.d, cmd:'/' + c.n,
    }))};
  });
  window.slashBoot = bind;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();


/* ══════════════════════════════════════════════════════════════════
 * 真实命令实现：/status、/queue、/steer、/goal
 * 这一层只做「取真数据 → 渲染 → 调真接口」，没有数据就直说没有。
 * 由 panel-workspace-ui.js 的 handleSlashCommand 分发进来。
 * ══════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  function $id(id) { return document.getElementById(id); }
  function esc(s) { return DOM.escAttr(s); }  /* 唯一实现在 core/dom.js */
  function toast(msg, kind) {
    if (window.ui && ui.toast) return ui.toast(msg, kind);
    if (typeof window.toast === 'function') return window.toast(msg);
    console.log('[slash]', msg);
  }

  function api(path, method, body) {
    if (typeof window.api === 'function') return window.api(path, method || 'GET', body);
    var opt = { method: method || 'GET', credentials: 'same-origin', headers: {} };
    if (body) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
    return fetch(path, opt).then(function (r) { return r.json(); });
  }

  function sid() { return window.currentSession || ''; }

  /* ─────────────── /status：真数字，不切页 ─────────────── */
  function status() {
    var m = $id('miniPopup');
    var ctxTxt = '';
    var ctxEl = $id('statCtx') || $id('ctxBadge');
    if (ctxEl) ctxTxt = (ctxEl.textContent || '').trim();
    var msgEl = $id('statMsgs');
    var msgTxt = msgEl ? (msgEl.textContent || '').trim() : '';

    var model = (typeof window._getSessionModel === 'function' && window._getSessionModel()) || '';
    var prov = '';
    try {
      var c = window._cfg || {};
      /* 2026-11-16：c.default_model 已废除（它不参与路由，只在清单为空时当
         占位符）。这里只留老格式 custom_providers 的 model 字段兜底。 */
      if (!model) model = c.model || '';
      prov = c.active_provider || '';
    } catch (e) {}

    api('/api/status').then(function (st) {
      st = st || {};
      var g = st.gateway || {}, d = st.dashboard || {};
      var act = g.active || {};
      var rows = [
        ['模型', model ? (model + (prov ? ' · ' + prov : '')) : '（跟随默认）'],
        ['会话', (sid() ? sid().slice(0, 8) : '—') + (msgTxt ? ' · ' + msgTxt : '')],
        ['上下文', ctxTxt || '—'],
        ['Gateway', (g.running ? '运行中' : '未运行') + (g.healthy === false ? ' · 不健康' : '') + (g.pid ? ' · pid ' + g.pid : '') + (g.port ? ' · :' + g.port : '')],
        ['在跑', act.agents != null ? ('agent ' + act.agents + ' · api ' + (act.api || 0) + ' · 委派 ' + (act.delegations || 0)) : '—'],
        ['版本', (g.version || st.version || '—') + (st.uptime ? ' · 已运行 ' + st.uptime : '')],
        ['Dashboard', (d.running ? '运行中' : '未运行') + (d.port ? ' · :' + d.port : '')],
        ['内存', st.mem_kb ? (st.mem_kb / 1024).toFixed(0) + ' MB' : '—']
      ];
      var html = '<div class="stt-wrap">';
      rows.forEach(function (r) {
        html += '<div class="stt-row"><span class="stt-k">' + esc(r[0]) + '</span><span class="stt-v">' + esc(r[1]) + '</span></div>';
      });
      html += '</div>';
      html += '<div class="stt-actions">'
            + '<button type="button" class="btn sm" onclick="slashRun.modelPick()">切换模型</button></div>';
      if (window.ui && ui.modal) ui.modal({ title: '运行状态', body: html, width: 460 });
      else toast(html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    }).catch(function (e) {
      toast('取状态失败：' + (e && e.message ? e.message : e));
    });
  }

  /* ─────────────── /queue：真队列，可取消/重试/标已阅 ─────────────── */
  function queue(arg) {
    if (!arg) return window.slashInsert('/queue');
    return window.sendRaw(arg, {fromComposer:true, command:'/queue'});
  }

  function closeModal() {
    var b = document.querySelectorAll('.uikit-backdrop');
    if (b.length) {
      var x = b[b.length - 1].querySelector('.modal-close');
      if (x) { x.click(); return; }
    }
    if (window.ui && ui.closeTop) ui.closeTop();
    var m = document.getElementById('miniPopup');
    if (m && !m.hidden && typeof window.closeMini === 'function') window.closeMini();
  }

  function steer(arg) {
    if (!arg) return window.slashInsert('/steer');
    return window.sendRaw(arg, {fromComposer: true, delivery: 'steer', command: '/steer'});
  }

  async function usage(arg) {
    if (arg && !['all', '全部'].includes(arg)) throw Error('用法：/usage [all]');
    if (!sid() || arg) { window.switchPage('usage'); return; }
    var session = sid();
    var r = await api('/api/sessions/' + encodeURIComponent(session) + '/usage');
    if (!r?.ok) throw Error(r?.error || '会话用量暂不可用');
    if (sid() !== session) return;
    var last = r.last_usage || {};
    var number = n => Number.isFinite(n) ? n.toLocaleString('zh-CN') : '未报告';
    var row = (label, value) => '<p>' + esc(label) + '　<b>' + esc(value) + '</b></p>';
    var body = row('上次请求输入', number(last.prompt_tokens))
      + row('上次请求输出', number(last.completion_tokens))
      + row('上次请求总量', number(last.total_tokens))
      + row('会话上下文估算', number(r.usage.conversation ?? r.usage.total))
      + '<p>单位为 Token。请求用量来自网关回执，上下文估算不用于计费。</p>'
      + '<button type="button" class="btn sm" data-all-usage>查看全局用量与费用</button>';
    ui.modal({title:'会话用量', body, width:460});
    document.querySelector('.uikit-backdrop [data-all-usage]').onclick = function () { closeModal(); window.switchPage('usage'); };
  }

  function help() {
    var sections = [...new Set(window.SLASH_COMMANDS.map(c => c.group))];
    var body = sections.map(group => '<p><b>' + esc(group) + '</b></p><dl>' + window.SLASH_COMMANDS.filter(c => c.group === group)
      .map(c => '<dt><b>/' + esc(c.n) + '</b> ' + esc(c.a) + '</dt><dd>' + esc(c.d) + '</dd>').join('') + '</dl>').join('');
    ui.modal({title:'快捷指令帮助', body, width:520});
  }

  async function goal(arg) {
    var text = (arg || '').trim();
    var action = text.toLowerCase();
    if (action === 'resume' || action === '继续') {
      closeModal();
      return window.sendRaw('/goal resume', {fromComposer: true, goal: {action: 'resume'}});
    }
    if (action === 'pause' || action === '暂停') {
      closeModal();
      return window.chatStop({goalOnly: true});
    }
    if (!text || ['status', '查看', 'clear', '清除'].includes(action)) {
      var sessionId = sid();
      var clearing = action === 'clear' || action === '清除';
      if (clearing && !sessionId) throw Error('当前会话没有目标');
      var state = sessionId ? await window.panelGoalState(sessionId, clearing) : {status: 'none'};
      if (sid() !== sessionId) return;
      if (clearing) { closeModal(); toast('已清除当前会话的目标'); return; }
      var label = {active: state.running ? '进行中' : '待恢复', paused: '已暂停', done: '已完成'}[state.status];
      var html = label
        ? '<div class="goal-box"><div class="goal-lab">' + esc(label) + ' · ' + esc(String(state.turns_used)) + '/' + esc(String(state.max_turns)) + ' 轮</div>'
          + '<div class="goal-txt">' + esc(state.goal) + '</div>'
          + (state.reason ? '<div class="goal-hint">' + esc(state.reason) + '</div>' : '') + '</div>'
          + '<div class="stt-actions">' + (state.running
            ? '<button type="button" class="btn sm" data-goal="pause">暂停</button>'
            : (state.status !== 'done' ? '<button type="button" class="btn sm" data-goal="resume">继续</button>' : '')
              + '<button type="button" class="btn sm danger" data-goal="clear">清除目标</button>') + '</div>'
        : '<div class="goal-box empty">当前会话没有目标。输入 /goal 和目标内容即可开始。</div>';
      if (window.ui && ui.modal) {
        ui.modal({title: '长期目标', body: html, width: 440});
        document.querySelectorAll('.uikit-backdrop [data-goal]').forEach(function (button) {
          button.onclick = function () { if (sid() === sessionId) goal(button.dataset.goal).catch(function(e) { toast(e.message); }); };
        });
      }
      return;
    }
    if (text.startsWith('-- ')) text = text.slice(3).trim();
    if (!text || text.length > 16000) throw Error('目标需填写且最多 16000 字');
    return window.sendRaw(text, {fromComposer: true, goal: {action: 'start', text: text}});
  }

  function modelPick() {
    var btn = $id('btnModel');
    if (btn && typeof window.openMini === 'function') { window.openMini(btn, 'model'); return; }
    if (typeof window.switchPage === 'function') window.switchPage('models');
  }

  window.slashRun = {
    status: status, queue: queue,
    steer: steer, goal: goal, usage: usage, help: help, modelPick: modelPick
  };
})();
