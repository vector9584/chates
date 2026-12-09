/* 会话树（Rail）+ 浏览器式多会话标签 + 流式渲染节流
 * 来源：index.html 内联 app.js 第 579-2091 行（共 1513 行）
 * 2026-11-13 按原分区纯搬运外移，逻辑零改动。全局作用域与执行顺序与原内联块一致。 */

/* ============================ 会话树（Rail） ============================ */
/* ============================ 多会话标签（浏览器式多开） ============================ */
/* _openTabs：已打开的会话标签 id 数组（有序）；_tabDrafts：各标签输入框草稿；_tabStreaming：流式状态 */
var _openTabs = [];
var _tabDrafts = {};
var _tabStreaming = {};
var _chatHTML = {};
/* 2026-12-01：每个会话「上次快照时间」，流式路径按 1s 节流序列化（见 panel-durable renderTurn） */
var _chatSnapAt = {};
/* 会话消息窗口化（2026-11-20 用户要求：别一次性注入全部消息）。
   进会话只取最后一页，滚到顶再往前取一页 —— 长会话/多图会话首屏不用再建几百个气泡，
   输入框不再等 2~3 秒。_winFrom 是已渲染窗口的起始序号（0 = 已经到第一条），
   _winTotal 是服务端总数，两者的差就是顶上那条「载入更早」要取的量。 */
var _winFrom = {}, _winTotal = {}, _winBusy = {};
var CHAT_PAGE = 60;   // 与 MAX_VISIBLE_MSGS 对齐：反正超过 60 条也要折叠
function _winUrl(sid){
  /* 2026-12-01：chan: 只是标签栏的键，后端会话文件叫 <id>.json。带前缀直接问服务端会撞
     safeId 校验，回 400「无效的记录标识」，控制台一屏红。 */
  var _rid = _channelRealSid(sid);
  if(_winFrom[sid] === undefined) return '/api/sessions/'+encodeURIComponent(_rid)+'?tail='+CHAT_PAGE;
  return '/api/sessions/'+encodeURIComponent(_rid)+'?from='+_winFrom[sid];
}
function _winTake(sid, win, count){
  if(win && typeof win.total === 'number'){ _winTotal[sid] = win.total; _winFrom[sid] = win.from; return; }
  if(_winFrom[sid] === undefined){ _winFrom[sid] = 0; _winTotal[sid] = count || 0; }
}
/* 【2026-10-09 修复】流式渲染节流。
   根因：onDelta 每收到一个 delta 就执行「全量 renderMarkdown + mdEl.innerHTML 重建 +
   强制 reflow 滚动 + body.innerHTML 全序列化」，回复越长单次开销越大；长回复时浏览器
   主线程饱和 → 视觉上「不出字 / 看不到连续输出」，等生成结束后才一次性显示完整。
   方案：合并高频 delta（默认最多约 10 次/秒渲染），收尾时 onDone 仍做全量渲染兜底。 */
var _streamRenderSt = {};
function _throttledRender(key, fn, minGap){
  minGap = minGap || 100;
  var st = _streamRenderSt[key] || (_streamRenderSt[key] = {timer:null, last:0, pending:null});
  st.pending = fn;
  if(st.timer) return;
  var wait = Math.max(0, minGap - (Date.now() - st.last));
  if(wait === 0){
    st.last = Date.now();
    var f0 = st.pending; st.pending = null;
    try{ f0(); }catch(e){}
    return;
  }
  st.timer = setTimeout(function(){
    st.timer = null; st.last = Date.now();
    var f = st.pending; st.pending = null;
    if(f){ try{ f(); }catch(e){} }
  }, wait);
}
function _flushStreamRender(key){
  var st = _streamRenderSt[key];
  if(!st) return;
  if(st.timer){ clearTimeout(st.timer); st.timer = null; }
  var f = st.pending; st.pending = null;
  if(f){ try{ f(); }catch(e){} }  _pushRead();
}  // sid → chatBody.innerHTML 快照（流式后台继续时保留最新内容，切回时从缓存恢复）

/* 未读清账（2026-11-20）：只有「当前会话 + 滚到底 + 页面可见」才算看过。
   规则由用户定：滚到底才算清掉一个，跨端共享同一份计数。 */
var _pushReadTimer = null;
function _pushRead() {
  clearTimeout(_pushReadTimer);
  _pushReadTimer = setTimeout(function () {
    try {
      if (document.visibilityState !== 'visible') return;
      if (!currentSession) return;
      var body = document.getElementById('chatBody');
      if (!body || !chatAtBottom(body)) return;
      if (typeof window.__pwReadSession === 'function') window.__pwReadSession(currentSession);
    } catch (e) {}
  }, 300);
}
try { _openTabs = JSON.parse(localStorage.getItem('hermes_open_tabs') || '[]'); } catch (e) { _openTabs = []; }
function persistTabs() { try { localStorage.setItem('hermes_open_tabs', JSON.stringify(_openTabs)); } catch (e) {} }

/* 渲染顶部标签栏 */
function renderSessionTabs() {
  var scroll = document.getElementById('tabsScroll');
  if (!scroll) return;
  /* 拖动排序期间不许重绘：renderSessionTabs 会整块重建 innerHTML，
     把正在拖的节点换掉，拖到一半突然断手。改为记一个待办，松手后再补。 */
  if (_tabDrag && _tabDrag.active) { _tabsRenderPending = true; return; }
  _tabsRenderPending = false;
  var html = '';
  _openTabs.forEach(function (sid) {
    var s = _sessions.find(function (x) { return x.id === sid; });
    /* 2026-11-29：渠道会话不在 _sessions 里，原来是 `if(!s) return` 直接跳过 ——
       这就是用户说的「也没有进入多会话标签栏」。认 chan: 前缀，标题用 _channelSessionTitle。 */
    var _isChan = _isChannelSid(sid);
    if (!s && !_isChan) return;
    var active = (sid === currentSession);
    var rawTitle = _isChan ? (_channelTabTitles[sid] || _channelSessionTitle || '渠道会话')
      : ((s.title && s.title !== 'New Chat' && s.title !== '未命名会话') ? s.title : '新会话');
    var streaming = !_isChan && !!_tabStreaming[sid];
    var _ren = _isChan ? '' : (' ondblclick="renameSession(\'' + esc(sid) + '\',event)"');
    html += '<div class="session-tab' + (active ? ' active' : '') + (streaming ? ' streaming' : '') + (_isChan ? ' channel-tab' : '') + '" data-tab-sid="' + DOM.escAttr(sid) + '" title="' + DOM.escAttr(rawTitle) + '">' +
      '<button type="button" class="tab-select" data-session-id="' + DOM.escAttr(sid) + '" aria-current="' + (active?'page':'false') + '" aria-label="切换到会话：' + esc(rawTitle) + '" title="' + (_isChan ? '渠道会话只读预览' : '双击可编辑名称与归类') + '" onclick="switchTab(\'' + esc(sid) + '\')"' + _ren + '><span class="tab-dot"></span><span class="tab-title">' + esc(rawTitle) + '</span></button>' +
      '<button type="button" class="tab-action tab-close" title="关闭标签" aria-label="关闭会话标签：' + esc(rawTitle) + '" onclick="closeTab(\'' + esc(sid) + '\')">×</button>' +
      '</div>';
  });
  scroll.innerHTML = html;
  var activeEl = scroll.querySelector('.session-tab.active');
  if (activeEl && activeEl.scrollIntoView) { try { activeEl.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e) {} }
  var btn = document.getElementById('tabNewBtn');
  if (btn) btn.style.display = 'inline-flex';
  syncSessionTabsVisibility();
}

/* 标签的焦点框比本体四边各多伸 4px（2px outline + 2px offset），.tabs-scroll 是
   overflow:auto 滚动容器 —— 标签贴着容器边缘时，这 4px 外框就被裁掉了。
   容器 padding:6px 只保住「滚到两端」的情形；用户滚到中间任意位置停下时，
   贴边那只标签按下仍然被切（2026-11-23 主人指出：最左边标签左边被压盖）。
   修法：按下/聚焦时把该标签滚进安全区，让外框四周永远有 6px 余量。 */
var TAB_RING_PAD = 6;
function ensureTabRingVisible(tab) {
  var sc = document.getElementById('tabsScroll');
  if (!tab || !sc) return;
  var tr = tab.getBoundingClientRect(), sr = sc.getBoundingClientRect();
  var dl = (sr.left + TAB_RING_PAD) - tr.left;        // >0 表示左边余量不够
  var dr = tr.right - (sr.right - TAB_RING_PAD);      // >0 表示右边余量不够
  if (dl > 0) sc.scrollLeft -= dl;
  else if (dr > 0) sc.scrollLeft += dr;
}
document.addEventListener('mousedown', function (e) {
  var tab = e.target && e.target.closest ? e.target.closest('.session-tab') : null;
  if (tab) ensureTabRingVisible(tab);
}, true);
document.addEventListener('focusin', function (e) {
  var tab = e.target && e.target.closest ? e.target.closest('.session-tab') : null;
  if (tab) ensureTabRingVisible(tab);
}, true);

/* ── 标签拖动排序 ────────────────────────────────────────────────────────────
   顺序真源仍是 _openTabs（持久化在 localStorage.hermes_open_tabs）。
   默认顺序 = 打开先后：openTabCore / 新建会话一律 push 到末尾，closeTab 抽走后
   后面的自动前移，syncTabs 只过滤已删除的会话、不重排。
   这一层只做一件事：拖动时实时换 DOM 兄弟顺序，松手时把 DOM 顺序回写数组。
   · 鼠标：按住移动 ≥4px 起拖；竖向位移明显更大时放手（让位给页面别的手势）
   · 触屏：直接横向拖动就起拖（水平位移 >6px 且大于竖向位移），不需要长按。
     长按不再是起拖条件，改由 CSS .tabs-scroll 的 touch-action 接管左右手势：
     浏览器不再抢横滑滚动，所以我们能第一时间收到 pointermove；
     竖向仍归页面滚动（pan-y），手指上下滑标签栏照样滚页面。
   · 键盘：焦点在标签上时 Alt+← / Alt+→ 换位
   · 取消：Esc 或 pointercancel → 按 _openTabs 原顺序重新渲染还原
   一次拖动只在松手时写一次盘，中间态不落 localStorage。 */

/* 触屏判定：pointerdown 的 pointerType 是准的，但个别老 WebView 会丢，
   补一层能力位兜底 —— 标成触屏不会误伤鼠标，反过来会。 */
function _tabIsTouchPointer(e) {
  if (e && e.pointerType) return e.pointerType === 'touch' || e.pointerType === 'pen';
  return (navigator.maxTouchPoints || 0) > 0 && !window.matchMedia('(hover: hover)').matches;
}
var _tabDrag = null;
var _tabsRenderPending = false;
var _tabDragClickGuard = 0;   // 拖完到这个时间戳之前的 click 一律当误触

function _tabDragEls(sc) {
  return Array.prototype.slice.call(sc.querySelectorAll('.session-tab[data-tab-sid]'));
}

/* 按 sid 找回当前 DOM 里的那只标签。
   为什么要找而不是直接用手上这个节点：起拖前 loadSessions/syncTabs/流式状态
   都会 renderSessionTabs 整块重建，手按下的那个节点可能已经被换掉了；
   继续操作孤立节点的话，拖到松手都没动过（2026-12-05 实测栽过）。 */
function _tabDragFind(sc, sid) {
  if (!sc || !sid) return null;
  var els = _tabDragEls(sc);
  for (var i = 0; i < els.length; i++) {
    if (els[i].getAttribute('data-tab-sid') === sid) return els[i];
  }
  return null;
}

/* DOM 顺序 → _openTabs。没渲染出来的 sid（理论上没有）留在末尾，不丢标签 */
function _tabDragCommit() {
  var sc = document.getElementById('tabsScroll');
  if (!sc) return;
  var order = _tabDragEls(sc).map(function (el) { return el.getAttribute('data-tab-sid'); });
  if (!order.length) return;
  var rest = _openTabs.filter(function (sid) { return order.indexOf(sid) === -1; });
  _openTabs = order.concat(rest);
  persistTabs();
}

/* 按指针 x 与每个标签中线比较，决定插在谁前面；落点没变就不动 DOM，避免抖动 */
function _tabDragPlace(st, x) {
  var sc = st.sc;
  if (!sc || !st.tab.parentNode) return;
  var els = _tabDragEls(sc);
  var target = null;
  for (var i = 0; i < els.length; i++) {
    if (els[i] === st.tab) continue;
    var r = els[i].getBoundingClientRect();
    if (x < r.left + r.width / 2) { target = els[i]; break; }
  }
  if (target) {
    if (st.tab.nextElementSibling !== target) sc.insertBefore(st.tab, target);
  } else if (sc.lastElementChild !== st.tab) {
    sc.appendChild(st.tab);
  }
}

/* 拖到两端时自动横滚（标签多了才用得上），滚动后要重算一次落点 */
function _tabDragAutoScroll(st) {
  if (!_tabDrag || _tabDrag !== st || !st.active) { st.raf = 0; return; }
  var sc = st.sc;
  if (sc) {
    var sr = sc.getBoundingClientRect(), edge = 30, max = 12, v = 0;
    if (st.x < sr.left + edge) v = -Math.ceil(Math.min(1, (sr.left + edge - st.x) / edge) * max);
    else if (st.x > sr.right - edge) v = Math.ceil(Math.min(1, (st.x - (sr.right - edge)) / edge) * max);
    if (v) {
      var before = sc.scrollLeft;
      sc.scrollLeft = before + v;
      if (sc.scrollLeft !== before) _tabDragPlace(st, st.x);
    }
  }
  st.raf = requestAnimationFrame(function () { _tabDragAutoScroll(st); });
}

function _tabDragActivate(st) {
  if (!st || st.active) return;
  st.sc = st.sc || document.getElementById('tabsScroll');
  if (!st.sc) return;
  var live = _tabDragFind(st.sc, st.sid);
  if (!live) return;                 // 标签在起拖前就被关掉了，什么都不做
  st.tab = live;                     // 可能和 pointerdown 时那只不是同一个节点
  st.active = true;
  if (st.timer) { clearTimeout(st.timer); st.timer = null; }
  st.tab.classList.add('tab-dragging');
  st.sc.classList.add('tabs-dragging');
  document.body.classList.add('tab-drag-active');
  /* 触屏起拖之后必须自己吃掉原生滚动/选择，否则一移就变成横滑或选中文字 */
  if (st.touch) {
    st.tm = function (ev) { if (ev.cancelable) ev.preventDefault(); };
    window.addEventListener('touchmove', st.tm, { passive: false });
  }
  /* 选择可能已经先一步开始了（触屏不需要长按，按下就把字选上了）：清掉，
     并在拖完之前不让新的选择留下痕迹。非拖拽的普通点按不受影响。 */
  try {
    document.documentElement.classList.add('tab-drag-active');
    if (window.getSelection) {
      var sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.removeAllRanges) sel.removeAllRanges();
    }
  } catch (e) {}
  /* 起拖之后才抢指针：在 pointerdown 就 setPointerCapture 会让 click 目标
     变成整个 .session-tab，按钮上的 onclick 就不再触发（点标签切不过去）。 */
  try { st.tab.setPointerCapture(st.id); } catch (e) {}
  st.x = st.x0;
  st.raf = requestAnimationFrame(function () { _tabDragAutoScroll(st); });
}

function _tabDragDown(e) {
  if (e.button !== undefined && e.button !== 0) return;
  if (e.isPrimary === false) return;
  var t = e.target;
  if (!t || !t.closest) return;
  var tab = t.closest('.session-tab[data-tab-sid]');
  if (!tab) return;
  if (t.closest('.tab-action')) return;          // 关闭按钮不是拖拽起点
  _tabDrag = {
    tab: tab, sid: tab.getAttribute('data-tab-sid'), id: e.pointerId,
    x0: e.clientX, y0: e.clientY, x: e.clientX,
    touch: _tabIsTouchPointer(e),
    active: false, timer: null, tm: null, raf: 0, sc: null
  };
  var st = _tabDrag;
  /* 触屏不再长按起拖，不需要定时器；保留字段是为了 _tabDragUp 里的清理语义一致 */
  st.x = st.x0;
  window.addEventListener('pointermove', _tabDragMove, true);
  window.addEventListener('pointerup', _tabDragUp, true);
  window.addEventListener('pointercancel', _tabDragUp, true);
  window.addEventListener('keydown', _tabDragKey, true);
}

function _tabDragMove(e) {
  var st = _tabDrag;
  if (!st) return;
  if (e.pointerId !== undefined && e.pointerId !== st.id) return;
  st.x = e.clientX;
  if (!st.active) {
    var dx = e.clientX - st.x0, dy = e.clientY - st.y0;
    if (st.touch) {
      /* 触屏：横向一拖就起拖。竖向不是拖标签，直接退出让页面滚（不 preventDefault，
         否则页面就被锁住了）；轻微抖动不算。 */
      if (Math.abs(dx) > 6 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        _tabDragActivate(st);
        if (!st.active) return;
      } else if (Math.abs(dy) > 8 && Math.abs(dy) >= Math.abs(dx)) {
        _tabDragUp(e, true);
        return;
      } else {
        return;
      }
    } else {
      if (Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
      if (Math.abs(dy) > Math.abs(dx) * 1.4) { _tabDragUp(e, true); return; }
      _tabDragActivate(st);
      if (!st.active) return;
    }
  }
  if (e.cancelable) e.preventDefault();
  /* 拖到一半被一次重绘换掉了节点：按 sid 重新认领，别对着孤立节点拖 */
  if (!st.tab || !st.tab.parentNode) {
    var live = _tabDragFind(st.sc || document.getElementById('tabsScroll'), st.sid);
    if (!live) { _tabDragUp(e, true); return; }
    st.tab = live;
    st.tab.classList.add('tab-dragging');
    try { st.tab.setPointerCapture(st.id); } catch (err) {}
  }
  _tabDragPlace(st, e.clientX);
}

function _tabDragKey(e) {
  if (e.key === 'Escape' && _tabDrag) {
    e.preventDefault(); e.stopPropagation();
    _tabDragUp(null, true);            // 取消：按数组原顺序还原
  }
}

function _tabDragUp(e, silent) {
  var st = _tabDrag;
  if (!st) return;
  if (e && e.pointerId !== undefined && e.pointerId !== st.id) return;
  window.removeEventListener('pointermove', _tabDragMove, true);
  window.removeEventListener('pointerup', _tabDragUp, true);
  window.removeEventListener('pointercancel', _tabDragUp, true);
  window.removeEventListener('keydown', _tabDragKey, true);
  if (st.timer) { clearTimeout(st.timer); st.timer = null; }
  if (st.tm) window.removeEventListener('touchmove', st.tm);
  if (st.raf) cancelAnimationFrame(st.raf);
  try { st.tab.releasePointerCapture(st.id); } catch (err) {}
  var wasActive = st.active;
  _tabDrag = null;
  if (!wasActive) return;              // 没真拖起来：让 click 照常发生（切会话/点关闭）
  st.tab.classList.remove('tab-dragging');
  if (st.sc) st.sc.classList.remove('tabs-dragging');
  document.body.classList.remove('tab-drag-active');
  document.documentElement.classList.remove('tab-drag-active');
  if (silent) renderSessionTabs();
  else _tabDragCommit();
  if (_tabsRenderPending) { _tabsRenderPending = false; renderSessionTabs(); }
  /* 拖完松手这一次不许当点击（否则顺手切换/收起会话）。
     不用一次性的临时监听：click 什么时候派发取决于浏览器，用时间窗更稳。 */
  _tabDragClickGuard = Date.now() + 400;
}

/* 拖动结束后的 400ms 内，任何 click 都按「拖拽残留」吞掉 */
document.addEventListener('click', function (ev) {
  if (Date.now() < _tabDragClickGuard) {
    _tabDragClickGuard = 0;
    ev.stopPropagation(); ev.preventDefault();
  }
}, true);

document.addEventListener('pointerdown', _tabDragDown, true);

/* 键盘换位：焦点在标签按钮上时 Alt+← / Alt+→，顺带保证焦点框在安全区里 */
document.addEventListener('keydown', function (e) {
  if (!e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
  var tab = e.target && e.target.closest ? e.target.closest('.session-tab[data-tab-sid]') : null;
  if (!tab || !tab.parentNode) return;
  var sib = e.key === 'ArrowLeft' ? tab.previousElementSibling : tab.nextElementSibling;
  if (!sib || !sib.classList || !sib.classList.contains('session-tab')) return;
  e.preventDefault();
  if (e.key === 'ArrowLeft') tab.parentNode.insertBefore(tab, sib);
  else tab.parentNode.insertBefore(sib, tab);
  _tabDragCommit();
  var sel = tab.querySelector('.tab-select');
  if (sel) { try { sel.focus(); } catch (err) {} }
  ensureTabRingVisible(tab);
});

/* 保存/恢复指定标签的输入框草稿 */
function saveDraft(sid) {
  var ta = document.getElementById('chatInput');
  if (ta && sid) _tabDrafts[sid] = ta.value;
}
function restoreDraft(sid) {
  var ta = document.getElementById('chatInput');
  if (!ta) return;
  ta.value = _tabDrafts[sid] || '';
  try { autoResize(ta); } catch (e) {}
  var send = document.getElementById('sendBtn');
  if (send && !_msgState.streaming) send.disabled = !ta.value.trim();
}

/* 打开（或激活）一个会话标签 */
function openTabCore(sid) {
  if (!sid) return;
  if (_openTabs.indexOf(sid) === -1) { _openTabs.push(sid); persistTabs(); }
  switchTab(sid);
}

/* 切换激活标签：流式后台继续（并行多会话）。切换前保存当前 chatBody → _chatHTML[currentSession]，切回时仍优先用缓存（流式最新） */
function switchTabCore(sid) {
  if (!sid) return;
  /* 通道会话返回修复（2026-11-25）：从「通道会话只读预览」点回面板自己的会话时，
     打开通道会话并没有改 currentSession，于是这里 sid===currentSession 成立、
     直接 return，updateHeader() 不执行 —— 顶部标题就卡在「xxx 通道会话」不动。
     判据是 _channelViewActive：通道视图下不算「已在当前会话」，必须走完整流程刷标题。 */
  if (sid === currentSession && !_channelViewActive) {
    /* 点左树上的当前会话（2026-11-16 修）：原本这里直接 return，
       画板会话在对话视图下点它毫无反应，看着像功能没生效。
       是画板就把呈现切回画布，别的什么都不动。 */
    if (window.CanvasMode) {
      var _selfType = 'chat';
      try { if (typeof window.pwSessionType === 'function') _selfType = window.pwSessionType(sid) || 'chat'; } catch (e) {}
      if (_selfType === 'canvas') {
        try {
          if (!CanvasMode.isOn() || CanvasMode.currentSession() !== sid) CanvasMode.enter(sid);
          CanvasMode.showCanvas();
        } catch (e) {}
      }
    }
    // 点击当前激活标签：收起标签栏（省出聊天空间），再点按钮可重新展开
    var _tabs = document.querySelector('.page-container .session-tabs');
    if (_tabs && _tabs.classList.contains('visible')) {
      _tabsManuallyHidden = true;
      _multiTabsForced = false;
      _saveTabsPref();
      syncSessionTabsVisibility();
    }
    return;
  }
  var body = document.getElementById('chatBody');
  if (body && currentSession && _cacheSane(currentSession, body)) {
    _chatHTML[currentSession] = _clarifyCapture(currentSession, body);
    /* 光存 HTML 字符串不够（2026-11-20 第六次）：切回来要 innerHTML 重写一遍，
       189 个 img 全部重新解码，高度从 0 一档档撑开 —— 用户说的「切过去一两秒才开始跳」。
       这里把节点本身搬进文档片段存着，切回来直接 append，图片位图还在，一次解码都不用。 */
    try{
      var _keepFrag = document.createDocumentFragment();
      while(body.firstChild) _keepFrag.appendChild(body.firstChild);
      _domCachePut(currentSession, _keepFrag);
    }catch(e){}
  }
  else if (currentSession) {
    /* 还在加载（或加载失败）就切走了：别把半截 DOM 存成快照，
       否则切回来先画出那两个气泡，fetch 回来又被「指纹一致」挡在门外，永远只有两个。 */
    _domCacheDrop(currentSession);
  }
  saveDraft(currentSession, true);   // 切换只抓取实际内容，不把尚未加载的默认选项当编辑
  var _fromChannel = _isChannelSid(currentSession);
  var _toChannel = _isChannelSid(sid);
  currentSession = sid;
  /* 2026-11-29：切进/切出渠道会话时，输入区和返回按钮要跟着走。
     渠道会话只读 → 输入栏整个隐藏（用户要求）；切回面板会话 → 放回来。 */
  if (_toChannel) {
    _channelViewActive = true;
    _channelSessionId = sid;
    _channelSessionTitle = _channelTabTitles[sid] || _channelSessionTitle || '渠道会话';
    var _cmpc = document.getElementById('chatComposer'); if (_cmpc) _cmpc.hidden = true;
    var _rbc = document.getElementById('chReturnBtn'); if (_rbc) _rbc.style.display = 'inline-flex';
    window.dispatchEvent(new Event('panel-session-changed'));
    renderSessionTabs();
    updateHeader();
    restoreDraft(sid);
    _follow = true;
    /* 内存里有这个渠道会话的快照就直接贴回来（切走切回不闪空）；
       没有（比如刷新过页面）就按 chan: 后面的真实 id 重新拉一遍只读正文。 */
    var _cb = document.getElementById('chatBody');
    if (_cb) {
      if (_chatHTML[sid]) {
        _cb.innerHTML = _chatHTML[sid];
        if (window.ToolUI) ToolUI.paintAll(_cb);
      } else {
        _cb.innerHTML = '<div class="system-tip">正在读取渠道会话…</div>';
        fetch(apiUrl('/api/workspace-ui/channel-context?id=' + encodeURIComponent(_channelRealSid(sid)) + '&message=0'), {
          headers: { 'X-Monitor-Token': (window.monitorToken || '') }
        }).then(function (r) { return r.json(); }).then(function (data) {
          if (currentSession !== sid) return;
          var _b2 = document.getElementById('chatBody');
          if (!_b2 || !data || !data.messages) return;
          _b2.innerHTML = '<div class="system-tip">' + esc(_channelSessionTitle) + ' · 渠道会话只读预览</div>' +
            channelMessagesHTML(data.messages);
          _chatHTML[sid] = _b2.innerHTML;
        }).catch(function () {
          var _b3 = document.getElementById('chatBody');
          if (_b3 && currentSession === sid) _b3.innerHTML = '<div class="system-tip">渠道会话读取失败，点标签重试。</div>';
        });
      }
    }
    return;                     /* 渠道会话没有后端会话可拉，别往下走 loadSessionMessages */
  }
  if (_fromChannel || _channelViewActive) {
    _channelViewActive = false;
    var _rb2 = document.getElementById('chReturnBtn'); if(_rb2) _rb2.style.display = 'none';
    var _cmp = document.getElementById('chatComposer'); if(_cmp) _cmp.hidden = false;
    window.dispatchEvent(new Event('panel-session-changed'));
  }
  /* 2026-11-20 修闪动：以前这里对「旧会话」调用 scrollChatToBottom()，紧接着内容被换掉，
     浏览器来不及画就被覆盖；真正让画面上下跳的是下一步的清空。这里只打开跟随，不动 DOM。 */
  _follow = true;
  renderSessionTabs();
  renderRail(); updateHeader();
  restoreDraft(sid);
  _pushRead();
  _syncModelBtn();
  if(typeof _syncReasoningBtn==='function') _syncReasoningBtn();   // 思考强度按钮的档位徽标跟会话走
  _syncGenBarToTab(sid);   // 按当前会话恢复 genBar 状态（多会话并行不互相覆盖）
  _checkActiveGen(sid);    // 后端仍在生成 → 恢复「正在继续生成…」提示
  // 工作区大纲 tab 激活时，切换会话后同步刷新大纲
  var _ws = document.getElementById('workspacePanel');
  if (_ws && _ws.classList.contains('open')) {
    var _wt = _ws.querySelector('.ws-tab.active');
    if (_wt && _wt.textContent.indexOf('大纲') !== -1) loadOutline();
  }
  if (body) {
    var cached = _chatHTML[sid];
    var _fragBack = _domCacheTake(sid);
    /* 2026-12-03：切回「已经打开过」的会话，必须有东西可画。
       以前三条路都空着就落进 else 里的「正在加载…」，只要后端没立刻回，屏幕就是空的。 */
    if (_fragBack && _fragBack.firstChild) {
      /* 节点级还原：不重排、不解码，位置也在原样 */
      while (body.firstChild) body.removeChild(body.firstChild);
      body.appendChild(_fragBack);
      // 节点缓存已包含原卡片：保留节点及其事件，只挂切走期间新增的卡。
      _fragBack = null;
      var _buf = _clarifyBuffer(sid);
      var _mounted = new Set(Array.from(body.querySelectorAll('.pw-clarify-group[data-clarify-id], .pw-clarify[data-clarify-id]'), function (card) {
        return card.getAttribute('data-clarify-id');
      }));
      Array.from(_buf.children).forEach(function (card) {
        var id = card.getAttribute('data-clarify-id');
        if (!id || _mounted.has(id) || window.pwClarifyIsAnswered?.(id)) return;
        if (_placeClarifyCard(body, (_clarifyOriginal.get(card) || card))) _mounted.add(id);
      });
      body.setAttribute('data-sid', sid);
      _markReshaped();
      if(window.ToolUI) ToolUI.paintAll(body);
      followChatBottom(true);
      loadSessionMessages(sid, true);
    } else if (cached) {
      // 命中内存快照：立即恢复渲染（0 延迟），后台静默拉取最新消息覆盖，避免显示过期内容
      _restoreClarifyBody(body, sid, cached);
      body.setAttribute('data-sid', sid);
      _markReshaped();
      _settleUntil = Date.now() + 1600;   /* 快照图重新解码也要沉降，别一张一贴 */
      if(window.ToolUI) ToolUI.paintAll(body);
      followChatBottom(true);
      loadSessionMessages(sid, true);
    } else {
      /* 2026-12-03 兜底（第三次）：切换/打开会话时三条路都空 —— 内存快照没有、节点缓存没有，
         上一屏还挂在别的会话上。此时必须**立刻清空并将 data-sid 设成本会话**，
         否则卡片插入时按 data-sid 找不到归属，就会写进别处；等 fetch 回来再整片重绘。
         同时把 loading 标记立起来，供 _clarifyJoin 判定"还没内容"而不是"内容为空"。 */
      if (body.getAttribute('data-sid') !== sid) {
        body.innerHTML = '';
        body.setAttribute('data-sid', sid);
      }
      body.setAttribute('data-loading', '1');
      loadSessionMessages(sid);
    }
  }
  /* 画板模式（2026-11-16）：类型为 canvas 的会话把正文区换成画布。
     类型从 window.pwSessionType 取 —— panel-workspace-ui 是 IIFE，
     state 私有，之前直接读 window.state 恒为 undefined，分流永远走 chat。
     读不到按普通对话处理，绝不因为查不到类型就卡住会话打开。 */
  if (window.CanvasMode) {
    var _cvType = 'chat';
    try { if (typeof window.pwSessionType === 'function') _cvType = window.pwSessionType(sid) || 'chat'; } catch (e) {}
    if (_cvType === 'canvas') { try { CanvasMode.enter(sid); } catch (e) { try { CanvasMode.leave(); } catch (e2) {} } }
    else { try { CanvasMode.leave(); } catch (e) {} }
  }
}
document.addEventListener('keydown', function(event){
  if(event.key!=='Enter'&&event.key!==' ')return;
  var button=event.target&&event.target.closest&&event.target.closest('.session-tab .tab-select');
  if(!button)return;
  event.preventDefault();
  event.stopImmediatePropagation();
  window.switchTab(button.getAttribute('data-session-id'));
}, true);
// 从 _cfg 中查找当前真实生效的默认模型名（/status 与模型按钮兜底共用）
// 2026-11-21 修：原来只按「provider.model → models 里 default:true → 第一个 enabled」
// 猜，结果 ZeroAPI 那个 provider 有两个 enabled 模型（v4-pro / v4.1-flash-1017），
// 猜到了第一个 v4-pro，跟 config.yaml 真正在跑的 model.default 完全不是一回事。
// 真正的路由只有一处：/api/config 的 primary = {provider, model}，直接读它。
function _getActiveModelName(){
  var prim = _cfg.primary;
  if(prim && prim.model) return prim.model;
  // 老接口兼容：万一 primary 缺失，才回落到 active_provider 的清单猜测
  var ap = _cfg.active_provider;
  if(!ap) return '自动';
  var p = (_cfg.providers||[]).find(function(p){ return (p.name||p.id)===ap; });
  if(!p) return '自动';
  var model = p.model || '';
  if(model) return model;
  var models = p.models || [];
  var def = models.find(function(m){ return m.default===true; });
  if(def) return def.id || def.name || '';
  var en = models.find(function(m){ return m.enabled!==false; });
  return en ? (en.id || en.name || '') : '自动';
}
function _syncModelBtn(){
  var bm=document.getElementById('btnModel'); if(!bm) return;
  // 移除旧徽章
  var oldBadge = bm.querySelector('.model-badge'); if(oldBadge) oldBadge.remove();
  var sm=_getSessionModel();
  if(sm){
    var mName=(typeof sm==='object'&&sm.model)?sm.model:sm;
    var _smProv = (typeof sm==='object' && sm.provider && typeof _cfgProvName==='function')
      ? _cfgProvName(sm.provider, mName) : '';
    bm.setAttribute('data-tip',(_smProv?_smProv+' · ':'')+mName); bm.classList.add('active');
    // 添加小徽章显示模型名
    var badge=document.createElement('span');
    badge.className='model-badge';
    badge.textContent=mName.length>8?mName.slice(0,8)+'…':mName;
    bm.appendChild(badge);
  } else {
    // 无会话级选择时，兜底显示全局默认模型（修复：切换 Provider/模型后首页与按钮无反映）
    var globalModel = _getActiveModelName();
    /* 2026-11-29 主人要求：这个气泡的内容必须和 miniPopup 里的 prov-tip 一致。
       以前这里直接用 _cfg.active_provider 当名字（那个字段存显示名），
       prov-tip 那边用 _cfg.primary.provider（内部 id）反查 —— 两个口径。
       现在两边都走 _cfgProvName()，从同一个 primary.provider 出发。 */
    var _gPrim = (_cfg && _cfg.primary) || {};
    var globalProv = (typeof _cfgProvName === 'function')
      ? _cfgProvName(_gPrim.provider || _cfg.active_provider || '', globalModel)
      : (_cfg.active_provider || '');
    if(globalModel && globalModel !== '自动'){
      // 2026-11-29 主人要求：只写「来源 · 模型」，与 miniPopup 的 prov-tip 逐字一致
      bm.setAttribute('data-tip',(globalProv?globalProv+' · ':'')+globalModel);
      bm.classList.add('active');
      var label = globalProv ? globalProv.slice(0,4)+'…' : globalModel;
      var badge2 = document.createElement('span');
      badge2.className='model-badge';
      badge2.textContent = label.length>8 ? label.slice(0,8)+'…' : label;
      bm.appendChild(badge2);
    } else {
      bm.setAttribute('data-tip','选择模型（尚未指定）'); bm.classList.remove('active');
    }
  }
}

/* 关闭一个会话标签（会话本身保留在左侧树）；流式中允许关闭（后台流式继续，不影响其他会话） */
function closeTab(sid) {
  var i = _openTabs.indexOf(sid);
  if (i === -1) return;
  // Closing a view does not cancel a server-owned task or erase its draft.
  if (currentSession === sid) saveDraft(sid, true);
  _openTabs.splice(i, 1); persistTabs();
  _domCacheDrop(sid);   /* 关掉就删缓存，别让没开的会话一直占内存 */
  /* 2026-11-29：关掉的是渠道会话标签 —— 渠道视图痕迹要一起收，
     否则返回按钮留着、输入栏还是隐藏的，切回面板会话也发不了消息。 */
  var _closedChannel = _isChannelSid(sid);
  if (_closedChannel) {
    _channelSessionId = ''; _channelSessionTitle = '';
    if (currentSession === sid) _channelViewActive = false;
  }
  if (currentSession === sid) {
    currentSession = _openTabs.length ? _openTabs[Math.min(i, _openTabs.length - 1)] : '';
    /* 落到渠道会话上（理论上不会）或没会话了，都要把输入栏放回来 */
    if (_isChannelSid(currentSession)) {
      renderRail(); renderSessionTabs(); updateHeader();
      _syncModelBtn();
      return;
    }
    var _cmpc2 = document.getElementById('chatComposer'); if (_cmpc2) _cmpc2.hidden = false;
    var _rbc2 = document.getElementById('chReturnBtn'); if (_rbc2) _rbc2.style.display = 'none';
    if (currentSession) {
      renderRail(); updateHeader();
      restoreDraft(currentSession);
      loadSessionMessages(currentSession);
      _syncModelBtn();
    } else {
      var body = document.getElementById('chatBody');
      if (body) body.innerHTML = '<div class="system-tip">没有打开的会话，点击右上角 + 新建</div>';
      updateHeader();
      _syncModelBtn();
    }
  } else if (_closedChannel) {
    /* 关的是后台的渠道标签：当前面板会话不受影响，只把残留痕迹清掉 */
    var _cmpc3 = document.getElementById('chatComposer'); if (_cmpc3) _cmpc3.hidden = false;
    var _rbc3 = document.getElementById('chReturnBtn'); if (_rbc3) _rbc3.style.display = 'none';
  }
  renderSessionTabs(); renderRail();
}

/* 新建会话并打开为标签 */
function newTabCore() {
  // profilefix v4（模型 A）：会话不分 agent 分组，新建会话直接入全局树
  fetch(apiUrl('/api/sessions'), { method: 'POST', headers: monitorToken ? { 'X-Monitor-Token': monitorToken } : {} })
    .then(function (r) { return r.json(); })
    .then(function (s) {
      _sessions.unshift(s);
      currentSession = s.id;
      _applyPendingModel(s.id);
      _openTabs.push(s.id); persistTabs();
      saveDraft(currentSession);   // 新建前保存当前会话草稿
      var ta = document.getElementById('chatInput'); if (ta) ta.value = '';
      renderSessionTabs(); renderRail(); updateHeader();
      if (window.innerWidth <= 768) closeRailDrawer();
      var body = document.getElementById('chatBody');
      if (body) body.innerHTML = '<div class="system-tip">新会话已创建</div>';
    })
    .catch(function () { toast('创建会话失败'); });
}

/* 与后端会话列表同步标签（删除会话后清理、首次加载默认打开一个） */
function syncTabs() {
  var valid = _sessions.map(function (s) { return s.id; });
  /* 2026-11-29：渠道会话（chan: 前缀）不在后端会话表里，不能被这里当"已删除"清掉，
     否则打开渠道会话后只要一轮会话列表刷新，标签就自动消失了。 */
  _openTabs = _openTabs.filter(function (sid) { return _isChannelSid(sid) || valid.indexOf(sid) !== -1; });
  if (!_openTabs.length && _sessions.length) { _openTabs.push(_sessions[0].id); }
  persistTabs();
  if (currentSession && !_isChannelSid(currentSession) && valid.indexOf(currentSession) === -1) {
    currentSession = _openTabs.length ? _openTabs[0] : '';
  }
  renderSessionTabs();
}

/* 同步标签栏可见性：多会话按钮强制开启 > 移动端始终显示 > 桌面端仅 rail 折叠时显示 */
var _TABS_PREF_KEY = 'hermes_multi_tabs_pref';
function _loadTabsPref(){ try{ var v=JSON.parse(localStorage.getItem(_TABS_PREF_KEY)||'null'); if(v){ _multiTabsForced=!!v.forced; _tabsManuallyHidden=!!v.hidden; } }catch(e){} }
function _saveTabsPref(){ try{ localStorage.setItem(_TABS_PREF_KEY, JSON.stringify({forced:!!_multiTabsForced,hidden:!!_tabsManuallyHidden})); }catch(e){} }
var _multiTabsForced = false;
var _tabsManuallyHidden = false;   // 用户手动收起过标签栏（刷新后保持，直到再次点击按钮）
_loadTabsPref();
function toggleSessionTabsBar(){
  // 以"当前实际可见"为真相：可见 → 收起；不可见 → 展开。状态立即落盘，刷新后保持。
  var tabs = document.querySelector('.page-container .session-tabs');
  var visible = !!(tabs && tabs.classList.contains('visible'));
  if(visible){ _multiTabsForced=false; _tabsManuallyHidden=true; }
  else { _multiTabsForced=true; _tabsManuallyHidden=false; }
  _saveTabsPref();
  syncSessionTabsVisibility();
}
function updateSessionTabsToggle(){
  var tabs=document.querySelector('.page-container .session-tabs');
  var btn=document.getElementById('multiTabsBtn');
  if(!tabs||!btn) return;
  var visible=tabs.classList.contains('visible');
  var label=visible?'隐藏多会话标签':'显示多会话标签';
  btn.classList.toggle('active', visible);      // 图标点亮 = 标签栏真的在显示
  btn.setAttribute('aria-pressed', String(visible));
  btn.setAttribute('aria-expanded',String(visible));
  btn.setAttribute('aria-label',label);
  /* title 不再写：这个按钮的悬停文案归 data-tip（panel-tooltip 单例层），
     两处都写会互相摘除、闪一下原生气泡。2026-11-24 */
}
function syncSessionTabsVisibility() {
  var tabs = document.querySelector('.page-container .session-tabs');
  if (!tabs) return;
  var rail = document.getElementById('chatRail');
  if (!rail) return;
  if (_multiTabsForced) {
    tabs.classList.add('visible');  // 多会话按钮强制开启
  } else if (_tabsManuallyHidden) {
    tabs.classList.remove('visible');  // 用户手动收起后保持收起（移动端与桌面端一致）
  } else if (window.innerWidth <= 768) {
    tabs.classList.toggle('visible', _openTabs.length > 1);  // 单会话时收起冗余标签，多会话时直接切换
  } else if (rail.classList.contains('hidden')) {
    tabs.classList.add('visible');  // 桌面端：仅 rail 折叠时显示
  } else {
    tabs.classList.remove('visible');
  }
  updateSessionTabsToggle();
}

function loadSessions(initial){
  var previous=currentSession;
  return fetch(apiUrl('/api/sessions'), { cache:'no-store', headers: monitorToken?{'X-Monitor-Token':monitorToken}:{} })
    .then(function(r){ if(!r.ok) throw new Error('sessions'); return r.json(); })
    .then(function(d){
      _sessions = (d && d.sessions) || [];
      if(!currentSession && _sessions.length){ currentSession = _sessions[0].id; }
      else if(currentSession && !_sessions.some(function(s){ return s.id===currentSession; })){ currentSession = _sessions.length?_sessions[0].id:''; }
      syncTabs();
      // profilefix v3（模型 A）：rail 高亮跟随全局 active profile，
      // 不从会话归属恢复（角色是全局单激活的，与会话无关）
      try {
        currentAgent = _activeRailAgentId();
      } catch(e){ currentAgent = 'default'; }
      renderRail(); updateHeader();
      _syncModelBtn();
      if(currentSession && typeof pullReasoningFromServer==='function') pullReasoningFromServer(currentSession);
      if(currentSession) return loadSessionMessages(currentSession,!initial&&currentSession===previous);
      if(initial) window.bootMaskMark?.('read',true);
    })
    .catch(function(){
      if(initial) window.bootMaskMark?.('read',true);
      toast('加载会话失败，无法连接后端'); renderRail();
    });
}
function fmtDateTime(ts){
  if(!ts) return '';
  var n = Number(ts);
  if(isNaN(n)) return '';
  // 秒级时间戳（10位）自动转毫秒；毫秒级（13位）直接用（升级 0.21.149 后重打 2026-08-24）
  if(n > 0 && n < 1e12) n = n * 1000;
  var d = new Date(n);
  if(isNaN(d.getTime())) return '';
  var pad = function(n){ return (n<10?'0':'')+n; };
  var now = new Date();
  var hm = pad(d.getHours())+':'+pad(d.getMinutes());
  var sameDay = d.getFullYear()===now.getFullYear() && d.getMonth()===now.getMonth() && d.getDate()===now.getDate();
  if(sameDay) return '今天 '+hm;
  var y = new Date(now); y.setDate(now.getDate()-1);
  var isYest = d.getFullYear()===y.getFullYear() && d.getMonth()===y.getMonth() && d.getDate()===y.getDate();
  if(isYest) return '昨天 '+hm;
  return (d.getMonth()+1)+'月'+d.getDate()+'日 '+hm;
}
function renderRail(){
  var el = document.getElementById('railScroll');
  if(!el) return;
  // 一次性清理 v0.20.66 期间 localStorage 存的旧 'true' 值（让默认折叠生效）
  if (!_state._railOpenCleaned) {
    try {
      var keys = Object.keys(localStorage);
      for (var i = 0; i < keys.length; i++) {
        if (keys[i].indexOf('hermes_rail_open_') === 0) localStorage.removeItem(keys[i]);
      }
      _state._railOpenCleaned = true;
      try { localStorage.setItem('hermes_ui_flags', JSON.stringify({ railOpenCleaned: true })); } catch(e){}
    } catch(e){ _state._railOpenCleaned = true; }
  }
  var html = typeof pwRailHTML === 'function' ? pwRailHTML() : '';
  el.innerHTML = html;
  var cnt = document.getElementById('railCount');
  if (cnt) cnt.textContent = ((_sessions && _sessions.length) || 0) + ' 个';
  renderRailChannels();
  _paintRailState();   // 列表重建后把在跑的会话状态补回去
}
/* 通道会话：独立容器，固定在侧栏底部，不随会话列表滚动 */
function renderRailChannels(){
  /* 渠道组图标：与文件夹组统一用内联 SVG（2026-11-29 主人指「图标和其他渠道会话图标风格不一样」）。
     原来这里输出 def.icon || '📨' —— 线上 defs 全只有 name 没有 icon，所以整整一排渠道
     全是同一个 📨 emoji，跟文件夹的彩色 SVG 底座、会话行的圆点三种风格糊在一起。
     panel-tree.css:125 早就写过「治本是把图标全换成内联 SVG（已换）」，渠道这处漏了。
     每个渠道给一个能认出来的形状；认不出的走 _default 的纸飞机，仍是同一套线条风格。 */
  var CH_ICONS = (function(){
    function svg(d){ return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + d + '</svg>'; }
    return {
      /* 纸飞机：通用/未知渠道 */
      _default: svg('<path d="M21.5 3.5 2.5 10.6l6.4 2.4 2.4 6.4z"/><path d="M21.5 3.5 8.9 13"/>'),
      telegram: svg('<path d="M21.5 3.5 2.5 10.6l6.4 2.4 2.4 6.4z"/><path d="M21.5 3.5 8.9 13"/>'),
      discord: svg('<path d="M8 6.5C6 7 4.5 8 4.5 8 3 11 2.6 14 2.8 17c1.6 1.4 3.4 2.2 3.4 2.2l.9-1.6"/><path d="M16 6.5c2 .5 3.5 1.5 3.5 1.5 1.5 3 1.9 6 1.7 9-1.6 1.4-3.4 2.2-3.4 2.2l-.9-1.6"/><circle cx="9.5" cy="13" r="1.2" fill="currentColor" stroke="none"/><circle cx="14.5" cy="13" r="1.2" fill="currentColor" stroke="none"/>'),
      slack: svg('<path d="M9 3.5v6M15 14.5v6M3.5 15h6M14.5 9h6"/><circle cx="9" cy="12" r="2.2"/><circle cx="15" cy="12" r="2.2"/>'),
      whatsapp: svg('<path d="M3.5 20.5l1.4-4A8 8 0 1 1 8 19.2z"/><path d="M9 9.5c0 3 2.5 5.5 5.5 5.5"/>'),
      matrix: svg('<path d="M5 3.5v17M19 3.5v17"/><path d="M8.5 8.5c.6-1 1.6-1.5 2.7-1.5 1 0 2 .6 2.8.6s1.7-.6 2.7-.6"/>'),
      feishu: svg('<path d="M4 12c4-5 12-5 16 0-4 5-12 5-16 0z"/><path d="M8 12h8"/>'),
      dingtalk: svg('<path d="M19.5 4.5C13 5 7 9 5 15c2.5-1 4.5-1.5 6-1.5-1 1.5-2 3-3 5 3-2.5 6-4 9-4 1.5 0 2.5-.5 2.5-2 0-2.5 0-5.5 0-8z"/>'),
      qqbot: svg('<path d="M12 3.5c-3 0-4.5 2.4-4.5 5 0 1-.5 1.8-1.2 2.6C5.4 12 5 13 5 14c0 1.5 2 2.5 3.5 2.5h7c1.5 0 3.5-1 3.5-2.5 0-1-.4-2-1.3-2.9-.7-.8-1.2-1.6-1.2-2.6 0-2.6-1.5-5-4.5-5z"/><circle cx="10" cy="10" r=".9" fill="currentColor" stroke="none"/><circle cx="14" cy="10" r=".9" fill="currentColor" stroke="none"/>'),
      weixin: svg('<path d="M9 4.5c-3.6 0-6.5 2.2-6.5 5 0 1.6 1 3 2.5 3.9L4.3 15.5l2.4-1.2c.7.2 1.5.3 2.3.3"/><path d="M21.5 13.2c0-2.5-2.5-4.5-5.5-4.5s-5.5 2-5.5 4.5 2.5 4.5 5.5 4.5c.7 0 1.4-.1 2-.3l2 1-.6-1.8c1.3-.8 2.1-2 2.1-3.4z"/>'),
      wecom: svg('<path d="M8 4.5c-3 0-5.5 1.9-5.5 4.3 0 1.4.9 2.6 2.2 3.4l-.5 1.7 2-1c.6.2 1.2.2 1.8.2"/><path d="M21.5 13.5c0-2.4-2.3-4.3-5-4.3s-5 1.9-5 4.3 2.3 4.3 5 4.3c.6 0 1.2-.1 1.7-.2l1.9.9-.5-1.6c1.2-.8 1.9-2 1.9-3.4z"/>'),
      signal: svg('<path d="M12 3.5l7 3.5v5c0 4-3 7.5-7 8.5-4-1-7-4.5-7-8.5v-5z"/><path d="M9 12l2 2 4-4"/>'),
      yuanbao: svg('<circle cx="12" cy="12" r="8"/><path d="M8.5 14c1 1.3 2 2 3.5 2s2.5-.7 3.5-2"/><circle cx="9.5" cy="10" r=".9" fill="currentColor" stroke="none"/><circle cx="14.5" cy="10" r=".9" fill="currentColor" stroke="none"/>'),
      bluebubbles: svg('<path d="M21 11.5c0 4-4 7-9 7-1 0-2-.1-2.9-.4L4 20l1.2-3.3C3.8 15.4 3 13.6 3 11.5c0-4 4-7 9-7s9 3 9 7z"/>'),
      google_chat: svg('<path d="M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17z"/><path d="M8 12h8"/><path d="M12 8v8"/>'),
      sms: svg('<path d="M3.5 7.5h17v11h-17z"/><path d="M3.5 8.5l8.5 6 8.5-6"/>'),
      email: svg('<rect x="3.5" y="5.5" width="17" height="13" rx="2"/><path d="M3.5 7l8.5 6 8.5-6"/>'),
      mattermost: svg('<path d="M4 10v4M20 10v4"/><path d="M7 7.5h10M7 16.5h10"/>'),
      teams: svg('<rect x="9.5" y="7.5" width="10" height="9" rx="1.5"/><path d="M9.5 10.5H4.5v4h2"/><circle cx="7" cy="6.5" r="2"/><circle cx="16.5" cy="5.5" r="1.8"/>'),
      homeassistant: svg('<path d="M4 10.5L12 4l8 6.5V20h-6v-5H10v5H4z"/>'),
      webhook: svg('<path d="M9.5 8.5a3.5 3.5 0 1 1 0 7"/><path d="M14.5 15.5a3.5 3.5 0 1 1 0-7"/><path d="M12 12h.01"/>'),
      /* 定时任务不是真渠道：后端 monitor.js:8142 把它塞进 defs（{name:'定时任务运行记录', icon:'⏰'}），
         所以它会出现在渠道列表里。给它一个钟表图标，别再回落成纸飞机。 */
      cron: svg('<circle cx="12" cy="12" r="8"/><path d="M12 7.5V12l3 2"/>')
    };
  })();

  var box = document.getElementById('railChannels');
  if(!box) return;
  var chGroups = _channelSessions || {};
  var chIds = Object.keys(chGroups).filter(function(k){ return k !== 'api_server'; });
  if(!chIds.length){ box.innerHTML = ''; box.classList.remove('has'); return; }
  var html = '';
  chIds.forEach(function(chId){
    var sessions = chGroups[chId];
    var def = (_chState.defs && _chState.defs[chId]) || {};
    var lbl = (_chGroupLabels && _chGroupLabels[chId]) || {};
    var chName = def.name || lbl.name || chId;
    var chIcon = CH_ICONS[chId] || CH_ICONS._default;
    // 树目录统一模板：与文件夹组共用同一套箭头/动画/热区/缩进/记忆
    var kids = sessions.length ? sessions.slice(0,20).map(function(s){
      var title = (s.title && s.title!=='未命名会话') ? s.title : '新会话';
      var meta = s.model ? esc(s.model) : '';
      return '<div class="session-item" onclick="openChannelSession(\''+esc(chId)+'\',\''+esc(s.id)+'\')">' +
        '<span class="dot"></span>'+
        '<span class="si-body"><span class="title">'+esc(title)+'</span>'+(meta?'<span class="meta">'+meta+'</span>':'')+'</span>'+
        '<span class="del" title="删除该通道会话" onclick="delChannelSession(\''+esc(chId)+'\',\''+esc(s.id)+'\',event)">×</span></div>';
    }).join('') : '<div class="empty-sess">暂无会话</div>';
    /* 不转义：icon 是内联 SVG，esc 会把尖括号转成文本照样显示出来（文件夹那边也一样直接传）。 */
    html += PwTree.node({ key:'ch:'+chId, def:false, icon:chIcon, label:chName,
      meta:sessions.length+' 个', body:kids });
  });
  box.innerHTML = html;
  box.classList.add('has');
}
var _channelSessions = null;
var _chGroupLabels = {};
/* 侧栏内联筛选：只动 display，不重建 DOM，所以输入框不丢焦点。
   文件夹名命中时，其下所有会话一并放行。 */
window.pwRailFilter = function(q){
  q = (q || '').trim().toLowerCase();
  var el = document.getElementById('railScroll');
  if(!el) return;
  /* 未读筛选走同一条筛选链（2026-11-20 用户要求）：开关只置一个标记，显隐还是这里算，
     文件夹自展开/收起、空态提示全部复用原有逻辑，不再另写一套遍历。 */
  var unreadOnly = !!window.__pwUnreadOnly;
  var active = !!q || unreadOnly;
  var unreadOk = function(it){
    if(!unreadOnly) return true;
    return !!(window.__pwUnreadCount && window.__pwUnreadCount(it.getAttribute('data-sid')) > 0);
  };
  var hadHit = false;
  // 树结构（pw-tree-node）：文件夹比名称、会话比标题；子项命中则保留祖先并临时展开，
  // 清空后按 data-f-old 还原用户原来的开合状态。
  function walk(node){
    var key = node.getAttribute('data-tree-key') || '';
    var isFolder = key.indexOf('folder:') === 0;
    var head = node.querySelector(':scope > .pw-tree-head');
    var lab = head ? head.querySelector('.pw-tree-label') : null;
    var name = (lab ? lab.textContent : '').toLowerCase();
    var selfHit = !!q && isFolder && name.indexOf(q) >= 0;
    var kidHit = false;
    node.querySelectorAll(':scope > .pw-tree-body > .pw-tree-inner > .pw-tree-kids > .pw-tree-node').forEach(function(k){
      if(walk(k)) kidHit = true;
    });
    node.querySelectorAll(':scope > .pw-tree-body > .pw-tree-inner > .pw-tree-kids > .session-item').forEach(function(it){
      var tn = it.querySelector('.title');
      var txt = (tn ? tn.textContent : it.textContent).toLowerCase();
      var hit = (!q || selfHit || txt.indexOf(q) >= 0) && unreadOk(it);
      it.style.display = hit ? '' : 'none';
      if(hit) kidHit = true;
    });
    var show = !active || selfHit || kidHit;
    node.style.display = show ? '' : 'none';
    if(active && show) hadHit = true;
    var toggle = head ? head.querySelector('.pw-tree-toggle') : null;
    if(active && show){
      if(node.getAttribute('data-f-old') === null) node.setAttribute('data-f-old', node.classList.contains('is-open') ? '1' : '0');
      node.classList.add('is-open');
      if(toggle) toggle.setAttribute('aria-expanded', 'true');
    } else if(!active && node.getAttribute('data-f-old') !== null){
      var old = node.getAttribute('data-f-old') === '1';
      node.classList.toggle('is-open', old);
      if(toggle) toggle.setAttribute('aria-expanded', old ? 'true' : 'false');
      node.removeAttribute('data-f-old');
    }
    return show;
  }
  var tops = el.querySelectorAll(':scope > .pw-tree-node');
  if(tops.length){
    tops.forEach(walk);
  } else {
    el.querySelectorAll('.session-item').forEach(function(it){
      var tn = it.querySelector('.title');
      var txt = (tn ? tn.textContent : it.textContent).toLowerCase();
      var hit = (!q || txt.indexOf(q) >= 0) && unreadOk(it);
      it.style.display = hit ? '' : 'none';
      if(hit) hadHit = true;
    });
  }
  var empty = document.getElementById('railFilterEmpty');
  if(!empty){
    empty = document.createElement('div');
    empty.id = 'railFilterEmpty';
    empty.className = 'pw-hint';
    empty.style.cssText = 'padding:12px 14px;font-size:12px;color:var(--muted)';
    el.appendChild(empty);
  }
  empty.textContent = unreadOnly && !q ? '没有未读会话' : '没有匹配的会话或文件夹';
  empty.style.display = (active && !hadHit) ? '' : 'none';
};
function railGlobalSearchGo(){
  var inp = document.getElementById('railFilterInput');
  var v = inp ? inp.value.trim() : '';
  if(window.pwSearch) window.pwSearch(v);
}
var _channelViewActive = false;   // 通道会话只读视图状态（聊天页标题显示返回按钮，切页自动退出）
/* 2026-11-29：渠道会话现在是一个「真会话」——占自己的多会话标签位、有自己的标题，
   不再借用当前面板会话的壳子去覆写 chatBody。
   id 用 `chan:<session_id>` 前缀，和面板会话 id 不可能撞；_sessions 里当然没有它，
   所以 updateHeader / renderSessionTabs 都得认这个前缀，否则标题会被冲掉、标签不出现。 */
var _channelSessionId = '';       // 当前只读预览的渠道会话 id，形如 chan:xxx
var _channelSessionTitle = '';    // 它的显示标题（后端没收录时用它兜标题）
/* 每个渠道标签各自的标题：只用一个 _channelSessionTitle 的话，同时开两个渠道会话时
   标签栏里两个都显示最后打开那个的名字。键是 chan:<id>，值是标题。 */
var _channelTabTitles = (function(){ try{ return JSON.parse(localStorage.getItem('hermes_chan_tab_titles')||'{}')||{}; }catch(e){ return {}; } })();
function _saveChannelTabTitles(){ try{ localStorage.setItem('hermes_chan_tab_titles', JSON.stringify(_channelTabTitles)); }catch(e){} }
function _isChannelSid(sid){ return typeof sid === 'string' && sid.indexOf('chan:') === 0; }
function _channelRealSid(sid){ return _isChannelSid(sid) ? sid.slice(5) : sid; }
function exitChannelView(){
  /* 2026-11-29：渠道会话现在是真标签，返回 = 切回最近一个面板会话，
     而不是把正文刷成一句提示（那样会留下一个空壳，用户以为会话被覆盖了）。 */
  var back = '';
  for (var i = 0; i < _openTabs.length; i++) {
    if (!_isChannelSid(_openTabs[i])) { back = _openTabs[i]; break; }
  }
  if (!back) back = (_sessions && _sessions.length) ? _sessions[0].id : '';
  if (back) { switchTab(back); return; }
  /* 一个面板会话都没有：退回空态 */
  _channelViewActive = false;
  _channelSessionId = ''; _channelSessionTitle = '';
  window.dispatchEvent(new Event('panel-session-changed'));
  var composer = document.getElementById('chatComposer'); if(composer) composer.hidden = false;
  var rb = document.getElementById('chReturnBtn'); if(rb) rb.style.display='none';
  var body = document.getElementById('chatBody');
  if(body) body.innerHTML = '<div class="system-tip">已退出通道会话。在左侧选择会话继续。</div>';
  updateHeader();
  loadSessions();
}
function fetchChannelSessions(){
  if(_authWallShown) return;   // 授权失效后停掉 30 秒轮询，别对着 401 空转
  apiGet('/api/channel-sessions').then(function(res){
    if(res && res.ok && res.groups){ _channelSessions = res.groups; _chGroupLabels = res.labels || {}; renderRail(); }
  }).catch(function(){});
}
function toggleChannelGroup(chId){
  // 兼容入口：外部若还按旧函数名调用，转交给统一树模板
  var btn = document.querySelector('.pw-tree-node[data-tree-key="ch:'+chId+'"] .pw-tree-toggle');
  if(btn) PwTree.toggle(btn);
}
/* 2026-11-29 主人报「微信渠道会话里有大量空白气泡」。
   实测那条会话 56 条消息：20 条 assistant 的 content 是空串（真正的内容在
   tool_calls 里），23 条 role='tool' 是工具返回。以前只把 role/content 丢给
   msgHTML —— tool_calls 被扔掉，于是空正文画成一个 28×24 的空气泡；
   tool 返回没有对应角色分支，被当成「你」的紫色气泡甩出来。
   正确做法：把「空正文 + tool_calls」的 assistant 和它后面的 tool 返回配成一组，
   交给 ToolCard.groupHTML 渲染成可折叠的工具卡片，和活会话里长得一样。 */
function _chToolArgs(tc){
  try {
    var a = (tc.function && tc.function.arguments) || tc.arguments || '';
    if (typeof a === 'string') { var o = JSON.parse(a); return o; }
    return a || {};
  } catch (e) { return {}; }
}
function _chToolLabel(name, args){
  if (!args) return '';
  if (typeof args === 'string') return args;
  return args.command || args.path || args.query || args.pattern ||
         args.text || args.code || args.url || '';
}

function channelMessagesHTML(msgs){
  msgs = msgs || [];
  var out = [];
  var batch = [];                 /* 待合并的工具调用 + 结果 */
  var batchBox = '';
  function flush(){
    if (!batch.length) return;
    var html = (window.ToolCard && ToolCard.groupHTML)
      ? ToolCard.groupHTML(batch, true, batchBox, '')
      : '';
    if (html) out.push(html);
    batch = []; batchBox = '';
  }
  for (var i = 0; i < msgs.length; i++) {
    var m = msgs[i] || {};
    var role = m.role || '';
    var text = (m.content || '');
    var hasText = !!String(text).trim();
    /* 工具返回：配到上一组里，不单独出气泡 */
    if (role === 'tool') {
      var pend = batch.filter(function (t) { return !t.result; });
      var target = pend.length ? pend[pend.length - 1] : batch[batch.length - 1];
      if (target) { target.result = String(text).slice(0, 4000); target.status = 'done'; }
      continue;
    }
    var tcs = m.tool_calls || [];
    /* assistant 只带 tool_calls、正文为空 → 收进工具组，绝不出空气泡 */
    if (role === 'assistant' && !hasText && tcs.length) {
      if (!batchBox) batchBox = 'ch' + i + '_' + Math.random().toString(36).slice(2, 8);
      tcs.forEach(function (tc) {
        var fn = (tc.function || {});
        var args = _chToolArgs(tc);
        batch.push({
          tool: fn.name || 'tool',
          toolCallId: tc.id || tc.call_id || '',
          label: _chToolLabel(fn.name, args),
          args: args,
          status: 'running'
        });
      });
      continue;
    }
    /* 有正文的 assistant：先把攒着的工具组吐出来，保持时间顺序 */
    if (role === 'assistant') {
      flush();
      if (!hasText) continue;     /* 既没正文也没工具调用：真·空消息，不出气泡 */
      var d = document.createElement('div');
      d.innerHTML = msgHTML({ role: 'assistant', content: text, ts: (m.timestamp || 0) * 1000 });
      out.push(d.innerHTML);
      continue;
    }
    /* user 等其它角色 */
    flush();
    if (!hasText) continue;
    var du = document.createElement('div');
    du.innerHTML = msgHTML({ role: role, content: text, ts: (m.timestamp || 0) * 1000 });
    out.push(du.innerHTML);
  }
  flush();
  return out.join('');
}
function openChannelSession(chId, sessionId){
  /* 2026-11-29 主人报「要点两次才打开、标题不变、不进标签栏、还把当前会话覆盖掉」。
     根因：这里以前自己改 chatBody.innerHTML 和 chatTitle，完全绕过 openTab ——
     于是不进多会话、标题被下一次 updateHeader 冲掉、还把面板会话的 DOM 覆写掉。
     switchTabCore 里 chan: 分支（标签/标题/隐藏输入栏/只读正文/缓存）早就写全了，
     只是一直没人调用。这里只负责把标题记下来，剩下交给统一入口。 */
  var key = 'chan:' + sessionId;
  var def = (_chState.defs && _chState.defs[chId]) || {};
  var lbl = (_chGroupLabels && _chGroupLabels[chId]) || {};
  var chName = def.name || lbl.name || chId;
  var s = null;
  try {
    var arr = (_channelSessions && _channelSessions[chId]) || [];
    for (var i = 0; i < arr.length; i++) { if (arr[i] && arr[i].id === sessionId) { s = arr[i]; break; } }
  } catch (e) {}
  var title = (s && s.title && s.title !== '未命名会话') ? s.title : '新会话';
  _channelTabTitles[key] = title;
  _saveChannelTabTitles();
  switchPage('chat');
  closeRailIfMobile();
  openTab(key);
}
function toggleAgent(id){
  currentAgent = id;
  var list = document.getElementById('sess-'+id);
  if(list){ var open = list.classList.toggle('open');
    // 折叠三角方向同步：expanded 类必须加到 agent-row，chevron 才会旋转（▶→▼）
    var row = list.parentNode.querySelector('.agent-row'); if(row) row.classList.toggle('expanded', open);
    localStorage.setItem('hermes_rail_open_'+id, open ? 'true' : 'false'); }
}
function switchSession(aid, sid, e){
  if(e) e.stopPropagation();
  openTab(sid);
  closeRailIfMobile();
}
/* profilefix v4：agent 分组概念已移除（会话树单一平铺），deleteAgentGroup 不再需要 */
async function delSession(sid, e){
  if(e) e.stopPropagation();
  if(!(await ui.confirm('归档该会话？聊天记录、归类和会话文件会一起保留，可从“已归档”恢复。'))) return;
  /* 渠道会话是只读预览，不在后端会话表里，归档请求一律不发（2026-12-01，原来会吃 400） */
  if(_isChannelSid(sid)) { closeTab(sid); return; }
  fetch(apiUrl('/api/sessions/'+encodeURIComponent(sid)), { method:'DELETE', headers: monitorToken?{'X-Monitor-Token':monitorToken}:{} })
    .then(function(r){
      if(!r.ok) return r.json().catch(function(){return {};}).then(function(j){ throw new Error(j.error||'归档失败'); });
      _sessions = _sessions.filter(function(s){ return s.id!==sid; });
      var ti = _openTabs.indexOf(sid);
      if(ti!==-1){ _openTabs.splice(ti,1); persistTabs(); }
      delete _tabDrafts[sid]; delete _tabStreaming[sid]; delete _chatHTML[sid]; delete _syncSigCache[sid]; delete _foldedBySid[sid];
      if(currentSession===sid) currentSession = _openTabs.length?_openTabs[0]:(_sessions.length?_sessions[0].id:'');
      renderSessionTabs(); renderRail(); updateHeader();
      if(currentSession) loadSessionMessages(currentSession);
      // 工作区大纲 tab 激活时，删除会话后同步刷新大纲
      var _ws2 = document.getElementById('workspacePanel');
      if (_ws2 && _ws2.classList.contains('open')) {
        var _wt2 = _ws2.querySelector('.ws-tab.active');
        if (_wt2 && _wt2.textContent.indexOf('大纲') !== -1) loadOutline();
      }
      else { var b = document.getElementById('chatBody'); if(b) b.innerHTML = '<div class="system-tip">没有打开的会话，点击右上角 + 新建</div>'; }
    })
    .catch(function(e){ toast(e.message||'归档失败'); });
}
/* 删除通道会话（cron/微信/QQ 等）：调 monitor 删除 API（gateway 优先，dashboard 兜底），成功后本地移除 */
async function delChannelSession(chId, sid, e){
  if(e && e.stopPropagation) e.stopPropagation();
  if(!(await ui.confirm('确定删除该通道会话？将删除 Hermes 中的该会话记录。', {danger:true}))) return;
  var hd = monitorToken ? { 'X-Monitor-Token': monitorToken } : {};
  fetch(apiUrl('/api/channel-sessions/'+encodeURIComponent(sid)), { method:'DELETE', headers:hd })
    .then(function(r){ return r.json().catch(function(){ return {}; }); })
    .then(function(j){
      if(j && j.ok){
        toast('已删除通道会话');
        if(_channelSessions && _channelSessions[chId]){
          _channelSessions[chId] = _channelSessions[chId].filter(function(s){ return String(s.id)!==String(sid); });
          renderRail();
        }
      } else {
        toast('删除失败: '+((j&&j.error)||'服务器没有返回删除原因'),'error');
      }
    })
    .catch(function(){ toast('删除失败','error'); });
}
/* 会话重命名：列表项 ✎ / 标签页 ✎ → prompt → POST /api/sessions/rename → 刷新列表与标签 */
/* 会话列表点击：单击切换会话，420ms 内再点同一项 → 打开「会话名称与归类」面板。
 * 不用 ondblclick：openTab() 里 renderRail() 会重建列表 DOM，双击第二下落在新节点上，
 * 事件配不成一对（实测 dblclick 不触发）。 */
var _railLastClick = { sid: null, t: 0 };
/* 移动端：会话既然已经开出来了，会话树抽屉还挡着就是纯碍事（2026-11-17 用户）。
 * 原来只有 switchSession 那条老路径关了抽屉，railSessionClick（现在的会话列表项）
 * 和 openChannelSession（通道会话）两条新路径都漏了 —— 同一个动作散成三条路径、
 * 只堵了一条，用户点了半天列表还杵在那儿。统一收到这里。 */
function closeRailIfMobile(){
  if(window.innerWidth<=768 && typeof closeRailDrawer==='function') closeRailDrawer();
}
function railSessionClick(sid, e){
  if(e && e.stopPropagation) e.stopPropagation();
  var now = Date.now();
  if(_railLastClick.sid === sid && now - _railLastClick.t < 420){
    _railLastClick.sid = null; _railLastClick.t = 0;
    return renameSession(sid, e);
  }
  _railLastClick.sid = sid; _railLastClick.t = now;
  openTab(sid);
  closeRailIfMobile();
}
function renameSession(sid, e){
  if(e && e.stopPropagation) e.stopPropagation();
  // 真实现是 panel-workspace-ui.js 的「会话名称与归类」弹窗；原生 prompt 只在它没加载时兜底
  if (typeof window.__pwRenameSession === 'function') return window.__pwRenameSession(sid, e);
  var s = _sessions.find(function(x){ return x.id===sid; });
  if(!s) return;
  var old = (s.title && s.title!=='New Chat' && s.title!=='未命名会话') ? s.title : '';
  var title = prompt('重命名会话：', old);
  if(title===null) return;
  title = title.trim();
  if(!title || title===old) return;
  apiPost('/api/sessions/rename', { id: sid, title: title }).then(function(r){
    if(r && r.ok){
      s.title = r.title;
      renderRail(); renderSessionTabs(); updateHeader();
      if(sid===currentSession){ var t=document.getElementById('chatTitle'); if(t) t.textContent=r.title; }
      toast('已重命名为「'+r.title+'」');
    } else {
      toast((r && r.error) || '重命名失败');
    }
  }).catch(function(){ toast('重命名失败'); });
}
/* 两个加号统一走同一个弹窗（2026-11-11 用户第 6 条）：
 * 侧栏「会话」标题旁那个加号原本直接塞一个空会话（newTab），
 * 标签栏那个却是弹窗选表达风格/模型/工作区（openNewSessionModal）——
 * 同一个动作两套行为，用的人根本不知道该按哪个。现在都走弹窗，
 * 不想选就什么都别选，直接点「创建」= 默认风格 + 当前模型 + 默认工作区。 */
function newSession(){
  openNewSessionModal();
}
/* ── 重渲染后的阅读位置（2026-11-20 真机取证）
   真机数据：用户停在离底 1100px 处读历史，轮询 4s 到点 → loadSessionMessages 整片重绘 →
   `body.scrollTop = prevTop` 把位置还原成「4 秒前那个数字」。这中间图片解码让内容长了 718px，
   同一个数字对应的画面早就不是原来那段 —— 于是画面上下来回跳，每轮一次。
   数字不可靠，锚在「当时视口顶端那条消息」上才可靠。消息只追加不重排，所以用
   「倒数第几条」当键：前面被 MAX_VISIBLE_MSGS 裁掉不影响，后面追加也不影响。 */
function captureScrollAnchor(body){
  try{
    var bt=body.getBoundingClientRect().top, els=body.querySelectorAll('.msg'), n=els.length;
    for(var i=0;i<n;i++){
      var r=els[i].getBoundingClientRect();
      if(r.bottom > bt+1){
        /* 键用「内容前 48 字」，不用索引：折叠「查看更早 N 条」会让 .msg 数量从 4 变 80，
           索引一换就锚到别的消息上（实测偏 123px）。 */
        /* 【2026-11-29】再补一个「离底部多少像素」的兜底键。正文前 48 字在下面两种
           情况下会失效：①流式回复中助手气泡内容每秒都在变，48 字对不上；②工具卡/
           思考块折展开导致同一段文字出现两次。对不上就走 fallbackTop（4 秒前的旧数字），
           那是把用户送到旧位置，画面来回跳。存一份 fromBottom，内容变了也还认得。 */
        return {
          txt:(els[i].textContent||'').trim().slice(0,48),
          off:Math.round(r.top-bt),
          h:Math.round(r.height),
          idx:i,
          fromBottom:Math.round(body.scrollHeight - body.scrollTop)
        };
      }
    }
  }catch(e){}
  return null;
}
function restoreScrollAnchor(body, a, fallbackTop){
  var done=false;
  if(a && a.txt){
    try{
      var bt=body.getBoundingClientRect().top, els=body.querySelectorAll('.msg');
      var hit=null;
      for(var i=0;i<els.length;i++){
        if((els[i].textContent||'').trim().slice(0,48)===a.txt){ hit=els[i]; break; }
      }
      if(hit){
        var hr=hit.getBoundingClientRect();
        var d=(hr.top-bt)-a.off;
        /* 同一条消息、高度也一样 → 匹配可信，多远都照直补（展开/折叠能让位置差两万像素）。
           高度对不上说明找错了同文异位的节点，这时才用 600px 上限兜底。 */
        var sameEl = (a.h === undefined) || Math.abs(Math.round(hr.height) - a.h) <= 4;
        if(sameEl || Math.abs(d) <= 600){ body.scrollTop += d; }
        else { body.scrollTop = fallbackTop; }
        done=true;
      }
    }catch(e){}
  }
  /* 【2026-11-29 修「回复中偶发跳到最顶部」】
     整片重绘（body.innerHTML = newHtml）那一刻容器高度归零，浏览器会把 scrollTop
     钳到 0；紧接着 condenseChatBody 又把顶部若干条塞进折叠，高度再变一次。
     这段时间里如果走 body.scrollTop = fallbackTop，而 fallbackTop 是「重绘开始前
     记下的旧数字」，它对应的画面早就不是原来那段了 —— 内容比那时长（流式回复就是
     一直在变长），同一个旧数字就落到很靠上的位置，看上去就是「一下跳到最顶部」。
     文本锚点对不上时（流式正文每次都在变，必然对不上），改用「离底部多少像素」
     还原：用户的阅读位置相对底部的距离，在内容只追加的情况下是不变量。 */
  if(!done){
    var _fb = Number(a && a.fromBottom);
    if(isFinite(_fb) && _fb >= 0){
      body.scrollTop = Math.max(0, body.scrollHeight - _fb);
    } else {
      body.scrollTop = fallbackTop;
    }
  }
  _chatScroll.lastTop=body.scrollTop;
}

var _renderedCount = {};   /* sid → 上次渲染进 DOM 的消息条数，用于「只追加新消息」 */
var _renderedKeys  = {};   /* sid → 上次渲染的消息指纹数组，内容没变就一个节点都不碰 */
var _chatDOM = {};   /* sid → 存着节点本身的文档片段；进过的会话都留着，关标签才丢 */
function _domCachePut(sid, frag){ if(sid) _chatDOM[sid] = frag; }
function _domCacheDrop(sid){ delete _chatDOM[sid]; delete _chatHTML[sid]; delete _renderedKeys[sid]; delete _renderedCount[sid]; delete _foldedBySid[sid]; delete _winFrom[sid]; delete _winTotal[sid]; }
function _domCacheTake(sid){
  var f = _chatDOM[sid]; if(!f) return null;
  delete _chatDOM[sid];
  return f;
}
function _msgKey(m){
  var c = String(m && m.content != null ? m.content : '');
  return (m && m.role || '') + '|' + ((m && (m.ts || m.timestamp || m.created_at)) || '') + '|' +
         c.length + '|' + JSON.stringify(c.slice(0,80)).replace(/\|/g,'%7C') + '|' + JSON.stringify([c.slice(-40),m?.request_id,m?.turn,m?.queue_status,m?._streaming,m?.steering]).replace(/\|/g,'%7C');
}
/* A saved checkpoint cannot replace an already received queue completion. */
function _historyHasEnd(m){
  var phase = (window.ChatesTurnCompat?.withTurn(m) || m).turn?.phase;
  return !m._streaming && !!phase && !/^(queued|running|unknown)$/.test(phase);
}
/* 会话读取期间挡输入（2026-11-20 用户）：正文还在路上就能打字，发出去接的是旧状态。
   轮询（silent）不挡——那不是用户动作；切换/首屏才挡，且 180ms 内的快加载不弹。 */
function loadSessionMessages(sid, silent, keepScroll, appendOnly){
  var finishRead = !silent && window.bootMaskBusy?.();
  var endRead = function(ok){ if(finishRead) finishRead(ok); };
  var result;
  try { result = _loadSessionMessagesCore(sid, silent, keepScroll, appendOnly); }
  catch(e){ endRead(false); throw e; }
  if(result && typeof result.then === 'function') result.then(function(value){ endRead(value !== false); }, function(){ endRead(false); });
  else endRead(result !== false);
  return result;
}
function _loadSessionMessagesCore(sid, silent, keepScroll, appendOnly){
  var body = document.getElementById('chatBody');
  if(!body) return false;
  /* 渠道会话的正文只走 /api/workspace-ui/channel-context，通用会话接口里没有这条记录
     （它在 data/sessions/<归类>/<id>，不在 chat/sessions）——2026-12-01 起直接让出。 */
  if(_isChannelSid(sid)) return Promise.resolve(false);
  return fetch(apiUrl(_winUrl(sid)), { cache:'no-store', headers: monitorToken?{'X-Monitor-Token':monitorToken}:{} })
    .then(function(r){ if(!r.ok) throw new Error('load'); return r.json(); })
    .then(async function(s){
      if(sid!==currentSession) return false;
      var msgs = dedupeGhostMsgs(s.messages || []);
      if(!_renderedKeys[sid] && !_dimTried[sid]){
        _dimTried[sid] = 1;
        var urls = msgs.flatMap(_msgImgUrls).filter(function(u){ return !_dimFor(u); }).slice(0,40);
        if(urls.length) await _prefetchDims(urls,800);
      }
      if(sid!==currentSession) return false;
      var finished = body.dataset.sid===sid ? body.querySelectorAll('.msg.assistant[data-queue-finished]') : [];
      var openEnds = [];
      if(finished.length){
        var savedById = new Map(msgs.filter(m=>m.role==='assistant' && m.request_id).map(m=>[m.request_id,m]));
        for(var node of finished){
          var id=node.dataset.requestId, saved=savedById.get(id);
          if(!saved || !_historyHasEnd(saved)) return false;
          if(node.querySelector('details.msg-statusbar[open]')) openEnds.push(id);
        }
      }
      _winTake(sid, s._win, (s.messages||[]).length);
      var prevTop=body.scrollTop;
      var anchor=captureScrollAnchor(body);
      var following=autoScrollActive();
      if(!msgs.length){ _restoreClarifyBody(body, sid, welcomeHTML()); body.setAttribute('data-sid', sid); _markReshaped(); _renderOlderBar(sid); return; }
      /* 只追加，不重绘（2026-11-20 第四次校准）。
         原来只要多一条消息就整片 innerHTML 重写：iPhone 上 16 张图的会话，每来一条回复
         所有 img 节点重建、高度归零再一档档撑回来，七秒钟内容上下抽动一遍。位置算得再准
         也救不了画面本身在塌。这里改成把新增那几条接在末尾，老节点（含已解码的图）原地不动。 */
      var keys = msgs.map(_msgKey);
      var oldKeys = _renderedKeys[sid] || [];
      /* 内容一模一样就一个节点都别碰（2026-11-20 第六次校准）。
         切会话是「先用快照秒画，1~2 秒后 fetch 回来」：以前 fetch 回来无条件整片重写，
         于是刚画好的列表被拆掉重建，图片高度归零再一档档撑开 —— 用户看到的就是
         「切过去一两秒才开始跳」。同一份消息没必要画第二遍。 */
      if(oldKeys.length && keys.length === oldKeys.length && keys.every(function(k,i){ return k === oldKeys[i]; }) && _cacheSane(sid, body)){
        _renderedCount[sid] = msgs.length;
      _renderedKeys[sid] = keys;
        if(!following) restoreScrollAnchor(body, anchor, prevTop); else followChatBottom();
        scheduleChatFollow();
        return;
      }
      /* 只有最后一条变了（流式 checkpoint）→ 增量换那一个气泡，别整片重画。
         但只在「变长了」时换：工具卡片重绘、时间戳补写也会让最后一条的指纹变，
         那不是新内容，换一次就白抖一下（实测内容没变也删掉 2 个节点）。 */
      var _kp = function(k){ return String(k).split('|'); };
      var _klen = function(k){ return parseInt(_kp(k)[2], 10) || 0; };
      if(oldKeys.length && keys.length === oldKeys.length && keys.length > 0 && _cacheSane(sid, body) &&
         keys.slice(0, -1).every(function(k,i){ return k === oldKeys[i]; })){
        var _nl = _kp(keys[keys.length-1]), _ol = _kp(oldKeys[oldKeys.length-1]);
        if(_nl[3] === _ol[3] && _nl[4] === _ol[4] && _nl[2] === _ol[2]){
          /* 只有时间戳在变（后端每次读都重写最后一条的 ts）：正文一模一样，
             当没变化处理。否则会掉进整片重绘 → 展开折叠 → 高度来回两万五。 */
          _renderedKeys[sid] = keys; _renderedCount[sid] = msgs.length;
          if(!following) restoreScrollAnchor(body, anchor, prevTop); else scheduleChatFollow();
          return;
        }
        var patched=patchLastMessage(sid).then(function(ok){ if(ok!==false){ _renderedKeys[sid] = keys; _renderedCount[sid] = msgs.length; } return ok; });
        if(!following) restoreScrollAnchor(body, anchor, prevTop); else followChatBottom();
        return patched;
      }
      var _prevN = oldKeys.length || _renderedCount[sid] || 0;
      var _prefixSame = oldKeys.length && keys.length > oldKeys.length &&
        oldKeys.every(function(k,i){ return k === keys[i]; });
      if(appendOnly && !finished.length && _prevN && _prefixSame && msgs.length - _prevN <= 8 && _cacheSane(sid, body)){
        try{
          var tmp=document.createElement('div');
          tmp.innerHTML = msgs.slice(_prevN).map(function(m){ return msgHTML(m); }).join('');
          while(tmp.firstChild) body.appendChild(tmp.firstChild);
          body.setAttribute('data-sid', sid);
          lazyMountDetails(body);
          _renderedCount[sid] = msgs.length;
          _renderedKeys[sid] = keys;
          if(window.ToolUI) ToolUI.paintAll(body);
          _chatHTML[sid] = _clarifyCapture(sid, body);
          condenseChatBody();
          _renderOlderBar(sid);
          if(!following) restoreScrollAnchor(body, anchor, prevTop); else followChatBottom();
          scheduleChatFollow();
          try{ window.pwResyncQueueFx && window.pwResyncQueueFx(); }catch(e){}
          return;
        }catch(e){ /* 出岔子就走下面整片重绘的老路，宁可慢也不能白屏 */ }
      }
      /* 排队/运行中的气泡连 DOM 一起留住（2026-11-13 用户第 44 条）。
         以前重绘是把它们删掉再让 refreshQueue 画回来：动画从第一帧重来，
         看上去就是「闪一下」；中间那几秒更是空的。这里把旧节点整对搬到新树里，
         CSS 动画不断、计时不归零。 */
      var keepLive=[];
      var _liveIds=(window.pwLiveQueueIds&&window.pwLiveQueueIds())||[];
      body.querySelectorAll('.msg[data-request-id]').forEach(function(el){
        var _id=el.getAttribute('data-request-id');
        if(_liveIds.indexOf(_id)>=0||el.classList.contains('queued')||el.classList.contains('running')) keepLive.push(el);
      });
      /* 整片重绘期间立个牌子（2026-11-13 用户第 56 条）：resyncQueueFx 一看见它就让位。
         以前重绘刚写进 innerHTML、还没把活着的节点搬回来，resync 已经冲进来补占位了 ——
         补出来的占位转眼变成重复节点被删，删完下一轮又补，用户看到的就是气泡抽个不停。 */
      var newHtml = msgs.map(function(m){ return msgHTML(m); }).join('');
      window._pwHistoryRendering = true;
      try{
        /* 2026-11-20 修闪动：快照先渲染过一遍，fetch 回来内容相同就没必要再整片重写。
           重写会让高度瞬间归零再撑开，看起来就是二次跳动。 */
        if(!keepLive.length && body.innerHTML === newHtml){
          if(!following) restoreScrollAnchor(body, anchor, prevTop);
          else followChatBottom();
          scheduleChatFollow();
          return;
        }
        _restoreClarifyBody(body, sid, newHtml);
        body.setAttribute('data-sid', sid);
        for(var id of openEnds){
          var end=body.querySelector('.msg.assistant[data-request-id="'+CSS.escape(id)+'"] details.msg-statusbar');
          if(end) end.open=true;
        }
        /* 2026-12-03 白屏/空卡：整片重绘会把卡片表单换成缓存版（可能是「已答完」），
           刚提交的信息就丢了。这里是权威渲染，重画完立刻以这一屏为准拍快照。 */
        try { window.pwClarifySnapshot && window.pwClarifySnapshot(sid); } catch (e) {}
        _markReshaped();
        lazyMountDetails(body);   /* 折叠卡先只留标题，内容等展开再建 */
        /* 整片新建的这 2.6 秒内，图片一张张解码会把内容一档档撑长；这段里别逐张贴底，
           等安静下来贴最后一次（见 body load 里的 _settleFollow）。 */
        _applyImgSizing(body);   /* 已知尺寸的图先占位，别等解码撑开 */
        _settleUntil = Date.now() + 2600;
        /* 搬回来的顺序必须成对（2026-11-13 用户第 56 条）：以前照捕获时的 DOM 顺序逐个 append，
           只要捕获那一刻用户气泡还没画出来（占位是后补的），搬回来就先出现一串「只有助手卡」
           的孤儿节点，过 200ms 用户气泡才补上 —— 用户看到的就是队列卡在抽。 */
        keepLive.sort(function(x,y){
          var ix=_liveIds.indexOf(x.getAttribute('data-request-id'));
          var iy=_liveIds.indexOf(y.getAttribute('data-request-id'));
          if(ix!==iy) return ix-iy;
          var ux=x.classList.contains('user')?0:1, uy=y.classList.contains('user')?0:1;
          return ux-uy;
        });
        keepLive.forEach(function(el){
          var _id = el.getAttribute('data-request-id');
          var role = el.classList.contains('user') ? 'user' : 'assistant';
          body.querySelectorAll('.msg.'+role+'[data-request-id="'+CSS.escape(_id)+'"]').forEach(function(n){ n.remove(); });
          body.appendChild(el);
        });
      } finally { window._pwHistoryRendering = false; }
      if(window.ToolUI) ToolUI.paintAll(body);
      _chatHTML[sid] = _clarifyCapture(sid, body);  // 回写快照缓存，下次切换 0 延迟（卡片一起带上）
      _renderedCount[sid] = msgs.length;
      _renderedKeys[sid] = keys;        /* 整片重绘完也要记指纹，否则下次轮询又会重画一遍 */
      /* 顺序反了会白算：折叠「查看更早 N 条」本身会改高度，必须先把折叠做完再还原阅读位置，
         否则刚锚好的位置又被折叠推走（实测差 47px，元素高度没变、总高也没变，就是折叠挪的）。 */
      condenseChatBody();
      _renderOlderBar(sid);
      if(!following) restoreScrollAnchor(body, anchor, prevTop); else followChatBottom(true);
      /* 【2026-12-02 修「回复完跳到最顶部」】
         重绘刚写完的那一刻，容器高度往往还没撑开（实测 scrollHeight 只有 6646，
         真正渲染完是 18960）。followChatBottom 老老实实把 scrollTop 写成"当时的底部"，
         等图片/折叠把高度撑回去，位置就停在半途，而且紧接着的 scroll 事件里
         chatAtBottom 为 false、_follow 被打死 —— 于是永久停在中间偏上。
         所以归位不能只做一次，要在接下来几帧里反复对齐，直到高度稳定。 */
      if(_follow){
        var _pinSid=sid, _pinN=0;
        var _pin=function(){
          var _b=document.getElementById('chatBody');
          if(!_b || !_follow || userBusy() || currentSession!==_pinSid) return;
          /* 【2026-12-03 修「切会话后往上滚被拽回底部，4 秒后才能自由滚」】
             这段钉底原本只看 _follow、不看用户有没有动手。实测（headless + 内置 scrollTop
             闸门记录，会话 06cbbca1）：切换后用户立刻往上一滚，120ms 内 followChatBottom
             写回底部、紧接着 _pin 每 120ms 再写一次 scrollHeight，连写 24 次 ≈ 2.9 秒，
             就是主人说的「4 秒内滚不动」。
             判据改成位置：用户一滚，当前 scrollTop 就偏离 _pinTop，说明这段位移不是我们钉的
             （_follow 此刻仍是 true，因为 scroll 事件里的重算被「重绘后 5 秒豁免」挡掉了）——
             停手，把 _follow 交还滚动逻辑。 */
          var _cur=_b.scrollTop;
          if(_pinTop!==null && Math.abs(_cur-_pinTop)>2){ return; }
          _b.scrollTop = _b.scrollHeight;
          _pinState();
          if(++_pinN < 24) setTimeout(_pin, 120);   /* 约 2.9 秒，覆盖图片解码沉降期 */
        };
        _pinState();
        setTimeout(_pin, 60);
      }
      scheduleChatFollow();
      /* 整片重绘会连排队那一层的 DOM 一起换掉：呼吸灯、取消按钮、只在本地的占位气泡、
         正在跑那条的状态栏全没了，只能等下一轮 refreshQueue（4s）才回来——用户看到的
         就是「先一个气泡在处理，过几秒又闪出两条排队」。同一帧补回来（2026-11-13 第 44 条）。 */
      try{ window.pwResyncQueueFx && window.pwResyncQueueFx(); }catch(e){}
    })
    .catch(function(){
      if(sid===currentSession && !(silent && body.dataset.sid===sid && body.querySelector('.msg'))){
        body.innerHTML = '<div class="chat-load-error"><span role="alert">加载消息失败，请确认后端已连接后重试。</span><button type="button" onclick="loadSessionMessages(currentSession)">重新加载消息</button></div>';
      }
      return false;
    });
}

/* ── 幽灵修复：仅更新会话最后一条消息的 DOM（增量），不整页重渲染 ──
   与 loadSessionMessages 的区别：不清空 body、不重排所有消息，只替换最后一个 .msg 节点。
   用于 pollSessionSync 检测到「消息条数没变但最后一条内容变了」（另一窗口流式 checkpoint）。
   升级 0.21.149 后重打（2026-08-24） */
function patchLastMessage(sid){
  var body = document.getElementById('chatBody');
  if(!body) return;
  if(_isChannelSid(sid)) return;   /* 渠道会话只读，正文走 channel-context（2026-12-01） */
  return fetch(apiUrl('/api/sessions/'+encodeURIComponent(sid)+'?tail=1'), { cache:'no-store', headers: monitorToken?{'X-Monitor-Token':monitorToken}:{} })
    .then(function(r){ return r.ok ? r.json() : null; })
    .then(function(s){
      if(sid!==currentSession || !s || !s.messages || !s.messages.length) return false;
      var msgs = dedupeGhostMsgs(s.messages || []);
      var last = msgs[msgs.length - 1];
      if(!last) return;
      var all = body.querySelectorAll('.msg');
      var lastEl = all[all.length - 1];
      if(!lastEl) return;
      var html = msgHTML(last);
      if(lastEl.outerHTML === html) return;   // 无变化不重写
      /* 正在排队/正在跑的那条不许被增量替换（2026-11-13 用户第 44 条）：
         历史版没有 data-request-id、没有环、没有状态栏，一换就成了「气泡凭空消失 2 秒」。 */
      var _lastId = lastEl.getAttribute('data-request-id') || '';
      var _live = (window.pwLiveQueueIds && window.pwLiveQueueIds()) || [];
      if(_lastId && _live.indexOf(_lastId) >= 0) return false;
      if(lastEl.dataset.queueFinished && (last.request_id!==_lastId || !_historyHasEnd(last))) return false;
      var expanded=lastEl.querySelector('details.msg-statusbar[open]');
      var keepScroll = autoScrollActive();
      lastEl.outerHTML = html;
      if(expanded && last.request_id===_lastId){
        var end=body.querySelector('.msg.assistant[data-request-id="'+CSS.escape(_lastId)+'"] details.msg-statusbar');
        if(end) end.open=true;
      }
      body.setAttribute('data-sid', sid);
      if(window.ToolUI) ToolUI.paintAll(body);
      _chatHTML[sid] = _clarifyCapture(sid, body);   /* 走到 capture，卡片才不会从缓存里丢 */
      if(keepScroll){ followChatBottom(); }
      scheduleChatFollow();
      condenseChatBody();
    })
    .catch(function(){return false;});
}

/* ── 幽灵消息去重：同一用户消息后的多条完整 assistant 只保留最后一条 ──
   背景：WS 断线降级 SSE + 双流并发时，后端可能把同一条回复写成多条 assistant 消息。
   渲染前按「连续 assistant 之间没有 user 分隔」规则折叠，只留最后一条，消灭幽灵回复。 */
function dedupeGhostMsgs(msgs){
  if(!Array.isArray(msgs) || msgs.length < 2) return msgs;
  var out = [];
  for(var i = 0; i < msgs.length; i++){
    var m = msgs[i];
    if(m && m.role === 'assistant'){
      var prev = out[out.length - 1];
      if(prev && prev.role === 'assistant' && !(prev.request_id && m.request_id && prev.request_id !== m.request_id) &&
         !(prev.turn?.id && m.turn?.id && prev.turn.id !== m.turn.id)){
        // 仅合并同一回合的副本；独立请求可以没有相邻的用户消息。
        // 两条连续 assistant（中间无 user）：保留内容更长/更新的那一条
        var prevLen = (typeof prev.content === 'string' ? prev.content : JSON.stringify(prev.content||'')).length;
        var curLen = (typeof m.content === 'string' ? m.content : JSON.stringify(m.content||'')).length;
        if(curLen >= prevLen) out[out.length - 1] = m;
        continue;
      }
    }
    out.push(m);
  }
  return out;
}

/* ── 聊天 DOM 治理：消息超过阈值自动折叠最早消息，防长会话/圆桌 DOM 膨胀卡死 ──
   DOM 节点数有上限后，即使几百条消息的会话滚动、渲染、markdown 布局都保持流畅。
   折叠条只保留一份 HTML 字符串，不占 DOM；点击展开恢复（60 秒保护期内不自动重折叠）。 */
var MAX_VISIBLE_MSGS = 60;
var _foldedBySid = {};        // sid → 被折叠消息的 outerHTML 数组
                              /* 必须按会话存（2026-11-20）：全局一份时，在 A 折叠了 30 条，
                                 切到 B 点「查看更早」会把 A 的消息插进 B 的气泡流里。 */
var _foldHoldUntil = 0;       // 用户展开后的保护截止时间
function _foldedOf(sid){ return _foldedBySid[sid || currentSession] || null; }
function _foldedCount(sid){ var a=_foldedOf(sid); return a ? a.length : 0; }
/* 这份 DOM 能不能当缓存用：消息数（含折叠掉的）必须够得上指纹。
   不够就是「还在加载时被抓下来的半截」——以前把它存成快照，切回来只显示两个气泡（用户 2026-11-20 报）。 */
function _domMsgCount(body, sid){
  if(!body) return 0;
  return body.querySelectorAll('.msg').length + _foldedCount(sid || currentSession);
}
function _cacheSane(sid, body){
  var keys=_renderedKeys[sid]||[];
  if(!keys.length) return false;
  /* 正文必须确实是这个会话的：切到一个没缓存的会话时，旧会话的内容会留在屏幕上
     直到 fetch 回来（有意为之，避免闪白）。这期间切走，如果把 body 存成新会话的快照，
     就等于把别人的正文记在它名下——用户看到「只剩两个气泡」就是这么来的。 */
  if(body && body.getAttribute('data-sid') && body.getAttribute('data-sid') !== sid) return false;
  return _domMsgCount(body, sid) >= keys.length;
}
/* ── 窗口化：顶部「载入更早」条 + 往前取一页（2026-11-20）──
   进会话只画最后一页（CHAT_PAGE 条）。_winFrom>0 说明上面还有，画一条可点的条；
   用户滚到顶或点这条时取上一页插到最前面，并按高度差把滚动位置顶回去 —— 阅读位置不跳。 */
function _renderOlderBar(sid){
  var body = document.getElementById('chatBody');
  if(!body) return;
  var from = _winFrom[sid] || 0;
  var bar = document.getElementById('chatOlderBar');
  if(!from){ if(bar) bar.remove(); return; }
  if(!bar){
    bar = document.createElement('div');
    bar.id = 'chatOlderBar';
    bar.className = 'chat-older-bar';
    var first = body.querySelector('.msg');
    if(first) body.insertBefore(bar, first); else body.appendChild(bar);
  }
  if(bar.getAttribute('data-from') === String(from)) return;
  bar.setAttribute('data-from', String(from));
  bar.innerHTML = '<button type="button">↑ 载入更早的 ' + from + ' 条</button>';
  bar.querySelector('button').onclick = function(){ loadOlderMessages(sid); };
}
function loadOlderMessages(sid){
  sid = sid || currentSession;
  var from = _winFrom[sid] || 0;
  var body = document.getElementById('chatBody');
  if(!from || !body || _winBusy[sid] || _isChannelSid(sid)) return Promise.resolve(false);
  var take = Math.min(CHAT_PAGE, from), start = from - take;
  _winBusy[sid] = 1;
  var bar = document.getElementById('chatOlderBar');
  if(bar) bar.classList.add('loading');
  return fetch(apiUrl('/api/sessions/'+encodeURIComponent(sid)+'?from='+start+'&limit='+take), { cache:'no-store', headers: monitorToken?{'X-Monitor-Token':monitorToken}:{} })
    .then(function(r){ if(!r.ok) throw new Error('older'); return r.json(); })
    .then(function(s){
      if(sid !== currentSession){ return false; }
      if(s && s._win && typeof s._win.total === 'number') _winTotal[sid] = s._win.total;
      var older = dedupeGhostMsgs((s && s.messages) || []);
      if(!older.length){ _winFrom[sid] = 0; _renderOlderBar(sid); return false; }
      var oldH = body.scrollHeight, oldTop = body.scrollTop;
      var tmp = document.createElement('div');
      tmp.innerHTML = older.map(function(m){ return msgHTML(m); }).join('');
      var first = body.querySelector('.msg');
      while(tmp.firstChild){ body.insertBefore(tmp.firstChild, first); }
      _winFrom[sid] = start;
      _renderedKeys[sid] = older.map(_msgKey).concat(_renderedKeys[sid] || []);
      _renderedCount[sid] = (_renderedCount[sid] || 0) + older.length;
      if(window.ToolUI) ToolUI.paintAll(body);
      _applyImgSizing(body);
      _chatHTML[sid] = _clarifyCapture(sid, body);
      body.scrollTop = oldTop + (body.scrollHeight - oldH);
      _chatScroll.lastTop = body.scrollTop;
      _renderOlderBar(sid);
      return true;
    })
    .catch(function(){ return false; })
    .then(function(v){ _winBusy[sid] = 0; var b = document.getElementById('chatOlderBar'); if(b) b.classList.remove('loading'); return v; });
}

/* 从「文件」面板点一张图 → 滚到聊天里发这张图的那条消息（2026-11-20 用户要求）。
   会话消息已经窗口化了，首屏只有最后一页，目标消息很可能还没进 DOM，
   所以找不到就沿窗口往前翻，翻到顶仍没有才认输 —— 返回 false，由调用方退化成打开预览。 */
function _stemOf(name){
  return String(name||'').split('?')[0].split('/').pop()
    .replace(/\.thumb\.webp$/i,'').replace(/\.[a-z0-9]+$/i,'').toLowerCase();
}
function _findMsgWithImage(body, name){
  if(!body) return null;
  var stem = _stemOf(name), imgs = body.querySelectorAll('.msg img');
  for(var i=0;i<imgs.length;i++){
    if(_stemOf(imgs[i].getAttribute('data-full')||imgs[i].getAttribute('src')||'') === stem) return imgs[i].closest('.msg');
  }
  return null;
}
function _flashMsg(msg){
  if(!msg) return false;
  try{ msg.scrollIntoView({ block:'center', behavior:'smooth' }); }catch(e){ msg.scrollIntoView(); }
  msg.classList.remove('msg-hit');
  void msg.offsetWidth;
  msg.classList.add('msg-hit');
  setTimeout(function(){ msg.classList.remove('msg-hit'); }, 2200);
  return true;
}
function focusFileInChat(name){
  var sid = currentSession;
  if(!sid || !name) return Promise.resolve(false);
  var body = document.getElementById('chatBody');
  if(!body) return Promise.resolve(false);
  var hit = _findMsgWithImage(body, name);
  if(hit) return Promise.resolve(_flashMsg(hit));
  var guard = 0;
  function step(){
    if(guard++ > 40) return false;
    if(!((_winFrom[sid]||0) > 0)) return false;
    return loadOlderMessages(sid).then(function(ok){
      if(!ok) return false;
      var found = _findMsgWithImage(document.getElementById('chatBody'), name);
      if(found){ _flashMsg(found); return true; }
      return step();
    });
  }
  return Promise.resolve().then(step);
}
window.focusFileInChat = focusFileInChat;

/* ── 折叠卡惰性挂载（2026-12-03 手机发热根因）─────────────────────────
   实测：一个 218 条消息的长会话渲染出 31.5 万个 DOM 节点，单条助手消息就
   1.3 万节点——里面 241 个 <details> 全是折叠着的，内容却整棵建了出来。
   折叠态只需要 <summary>；内容推迟到第一次展开再挂回 DOM。
   节点一离开文档树就不再参与样式重算/布局/绘制，滚动的代价随之掉一个量级。
   注意：只用 removeChild 摘下来、引用存在 d.__lazy 里，不是销毁，展开时原样挂回。 */
function lazyMountDetails(root){
  if(!root || !root.querySelectorAll) return;
  // HTML snapshots cannot preserve detached __lazy nodes. Keep status details in the DOM.
  var ds = root.querySelectorAll('details:not(.msg-statusbar):not([data-lazy-ready])');
  for(var i=0;i<ds.length;i++){
    var d = ds[i];
    d.setAttribute('data-lazy-ready','1');
    if(d.open) continue;
    var body = [];
    for(var j=0;j<d.children.length;j++){
      if(d.children[j].tagName !== 'SUMMARY') body.push(d.children[j]);
    }
    if(!body.length) continue;
    /* 2026-12-07：只有「标题以外真有大块内容」的折叠卡才值得摘。状态条的明细是一段
       几十字的说明，摘走再挂回来毫无收益，却让三个点开路径各有一套还原时机 ——
       点开看不到原因就是从这里来的。这里给个下限，别再把状态条明细当重内容摘。 */
    var bulk = 0;
    for(var b=0;b<body.length;b++){ bulk += (body[b].textContent || '').length; }
    if(bulk < 600) continue;
    d.__lazy = body;
    for(var k=0;k<body.length;k++){ d.removeChild(body[k]); }
  }
}
function lazyRestoreDetails(d){
  if(!d || !d.__lazy) return;
  var nodes = d.__lazy; d.__lazy = null;
  for(var i=0;i<nodes.length;i++) d.appendChild(nodes[i]);
  try{ if(window.ToolUI && ToolUI.paintAll) ToolUI.paintAll(d); }catch(e){}
  /* 2026-12-07（主人：「完成状态下有的能展开，有的不能展开」）：这里原先还调了一次
     lazyMountDetails(d)，而它只跳过 d.open===true 的节点 —— 展开事件派发时 d.open 已经
     是 true，所以那一版靠这个侥幸没被摘回去。但退出重进/整片重绘时 d.open 还是 false，
     刚挂回去的明细又被摘进 __lazy，用户点开看到的就是空壳。
     明细已经挂回来了就是这次展开的目的，不许再摘。 */
}
document.addEventListener('toggle', function(ev){
  var d = ev.target;
  if(!d || d.tagName !== 'DETAILS') return;
  if(d.open) lazyRestoreDetails(d);
}, true);

function condenseChatBody(){
  if(!autoScrollActive()) return; // 阅读历史时不移除上方消息，避免位置跳动
  var body = document.getElementById('chatBody');
  if(!body) return;
  if(Date.now() < _foldHoldUntil) return;   // 用户刚展开查看旧记录：不重新折叠
  if(body.querySelector('#rtCondenseBar')) return;
  var msgs = body.querySelectorAll('.msg');
  var extra = msgs.length - MAX_VISIBLE_MSGS;
  if(extra <= 0) return;
  var hidden = [];
  for(var i = 0; i < extra; i++){ hidden.push(msgs[i].outerHTML); msgs[i].remove(); }
  if(!hidden.length) return;
  var sid = currentSession;
  var folded = (_foldedOf(sid) || []).concat(hidden);
  _foldedBySid[sid] = folded;
  var bar = document.createElement('div');
  bar.id = 'rtCondenseBar'; bar.className = 'rt-condense';
  bar.innerHTML = '<span>↕ 查看更早的 ' + folded.length + ' 条消息</span>';
  bar.onclick = function(){
    pauseChatFollow();
    var oldHeight=body.scrollHeight, oldTop=body.scrollTop;
    _foldHoldUntil = Date.now() + 60000;
    var tmp = document.createElement('div'); tmp.style.display = 'none';
    tmp.innerHTML = (_foldedOf(sid) || []).join('');
    delete _foldedBySid[sid];
    var firstMsg = body.querySelector('.msg');
    while(tmp.firstChild){ body.insertBefore(tmp.firstChild, firstMsg); }
    lazyMountDetails(body);
    var b2 = document.getElementById('rtCondenseBar'); if(b2) b2.remove();
    body.scrollTop=oldTop+body.scrollHeight-oldHeight;
    _chatScroll.lastTop=body.scrollTop;
  };
  var firstMsg = body.querySelector('.msg');
  if(firstMsg) body.insertBefore(bar, firstMsg); else body.appendChild(bar);
}

/* ── 多端消息同步：轮询会话签名，另一窗口有新消息/流式进度时自动拉取渲染 ──
   后端 /api/sessions/:id/sync 返回几十字节签名（消息数+最后消息时间/长度/流式标记），
   变化才拉全量消息重渲染；本窗口自己流式或圆桌运行中跳过，防止打断本地实时 DOM。 */
var _syncSigCache = {};   // sid → 上次签名
var _syncTimer = null;
function startSessionSync(){
  if(_syncTimer) return;
  _syncTimer = setInterval(pollSessionSync, 4000);
  /* 状态条自愈：每 15 秒核对一次「条子还该不该亮」（别处取消的任务不会发终态事件）。
     挂在 session sync 启动处，保证只启一次；页面从后台回来时立刻补一次。 */
  if(!window.__genSweepTimer){
    window.__genSweepTimer = setInterval(function(){ if(!document.hidden) _genBarSweep(); }, 15000);
    document.addEventListener('visibilitychange', function(){ if(document.visibilityState==='visible') _genBarSweep(); });
  }
  document.addEventListener('visibilitychange', function(){ if(document.visibilityState==='visible') pollSessionSync(); });
  window.addEventListener('focus', pollSessionSync);
}
function pollSessionSync(){
  if(document.hidden) return;
  /* 渠道记录预览是只读的，别拿当前会话去覆盖它（原来是 panel-workspace 包一层拦） */
  if(_channelViewActive) return;
  var sid = currentSession;
  if(!sid) return;
  if(_isChannelSid(sid)) return;   /* 渠道会话没有 /sync 可言，原来每 3 秒吃一次 400（2026-12-01） */
  // 本窗口正在流式 / 圆桌运行中：DOM 已实时，跳过
  if(_tabStreaming[sid] || (_rtState && _rtState.active && _rtState.sessionId === sid)) return;
  fetch(apiUrl('/api/sessions/'+encodeURIComponent(sid)+'/sync'), { cache:'no-store', headers: monitorToken?{'X-Monitor-Token':monitorToken}:{} })
    .then(function(r){ return r.ok ? r.json() : null; })
    .then(function(d){
      if(!d || !d.sig) return;
      var prevSig = _syncSigCache[sid];
      if(prevSig === undefined){ _syncSigCache[sid] = d.sig; return; }  // 首次：只建基线不重渲染
      if(prevSig === d.sig) return;
      _syncSigCache[sid] = d.sig;
      var prevCount = parseInt(prevSig.split('|')[0], 10) || 0;
      var newCount = parseInt(d.sig.split('|')[0], 10) || 0;
      var prevLast = prevSig.split('|')[1] || '';
      var newLast = d.sig.split('|')[1] || '';
      // 幽灵修复：消息条数没变（仅最后一条内容/流式状态变化）→ 只增量更新最后一条 DOM，不全量重渲染（消灭横跳）
      if(newCount === prevCount){
        patchLastMessage(sid);
      } else {
        /* 2026-11-29 修：这里是 4 秒轮询，不是用户动作，必须走 silent。
           上一版传 false 会在用户打字时弹出「正在读取会话」蒙版，把输入区顶掉。
           违反 tabs.js:853 自己写的「轮询（silent）不挡」。 */
        loadSessionMessages(sid, true, true, true);   // 拉最新消息，只追加新气泡，保持阅读位置
      }
      // 另一窗口刚发来新用户消息且回复尚未落盘 → 显示「正在回复」提示
      var body = document.getElementById('chatBody');
      if(body && newLast.indexOf('user:') === 0 && prevLast.indexOf('user:') !== 0){
        var tip = document.getElementById('rtRemoteTip');
        if(!tip){ tip = document.createElement('div'); tip.id='rtRemoteTip'; tip.className='system-tip'; body.appendChild(tip); }
        tip.textContent = '⏳ ' + BubbleStatus.NOTE.otherWindow;
        if(autoScrollActive()) followChatBottom();
      }
    })
    .catch(function(){});
}
function _savedPathToUrl(p){
  /* 历史消息里只存了「已保存到本机路径: /volN/@apphome/<app>/data/...」这种盘上路径，
     而聊天气泡要的是能被 nginx 直取的 URL。把 data 前缀剥掉即可：
     <任意前缀>/data/uploads/files/x → /uploads/files/x（再补 BASE）。
     不写死应用名和卷号 —— 同一个面板会装在 fnOS(/volN/@apphome/<app>)、
     Windows(%APPDATA%\<app>) 等不同位置，认死一个路径就会静默丢图。 */
  if(!p) return '';
  p = String(p).trim();
  var m = p.match(/^(?:\/[^\/]+)*\/data(\/.*)$/);
  if(m) p = m[1];
  if(p.charAt(0) !== '/') return '';
  if(/^\/vol\d+\//.test(p)) return '';   // 仍是裸卷路径，浏览器取不到，别给空播放器
  return p;
}
/* 同一条消息里同一张图出现多次时只留第一处（2026-11-13 用户报「表情重复在发送」）。
   实际成因是模型在不同位置贴了同一个文件，两次 alt 文案还不一样，肉眼看着就是同一张图发了两遍。
   比对前先解码 URI：同一文件常一处写成 /data/tmp/a.gif、另一处写成 %E7%89%B9... 编码形式，
   不归一的话会被当成两张。丢掉的只是重复的同一张图，不影响正文。 */
function dedupeMarkdownImages(text){
  if(!text || text.indexOf('![') < 0) return text;
  var seen = {};
  return text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, function(all, alt, src){
    var key;
    try { key = decodeURIComponent(src); } catch(e){ key = src; }
    key = String(key).replace(/^https?:\/\/[^/]+/i, '');   // 换域名/端口视为同一张
    if(seen[key]) return '';
    seen[key] = 1;
    return all;
  });
}
function splitContent(content){
  if(typeof content === 'string') {
    var files=[], furls=[];
    var filePattern=/\n\n### 文件: ([^\n]+?) \[[^\]]+\]\n已保存到本机路径: ([^\n]+)\n你读取此文件并分析/g;
    var text=content.replace(filePattern,function(_,name,p){
      files.push(name.replace(/^\d+_[0-9a-f]{8,}_/i,''));
      furls.push(_savedPathToUrl(p));
      return '';
    }).trimEnd();
    return { text:text, images:[], files:files, fileUrls:furls };
  }
  if(Array.isArray(content)){
    var text = '', images = [];
    content.forEach(function(p){
      if(!p) return;
      if(p.type === 'text' && p.text) text += (text ? '\n' : '') + p.text;
      else if(p.type === 'image_url' && p.image_url && p.image_url.url) images.push(p.image_url.url);
    });
    var parsed=splitContent(text);
    return { text:parsed.text, images:images, files:parsed.files||[], fileUrls:parsed.fileUrls||[] };
  }
  if(content && typeof content === 'object'){
    return { text: content.text || '', images: Array.isArray(content.images) ? content.images : [], files:Array.isArray(content.file_names)?content.file_names:[], fileUrls: Array.isArray(content.files)?content.files:[] };
  }
  return { text: '', images: [], files:[], fileUrls:[] };
}
/* 系统注入文本剥离（2026-11-17 用户要求："这些提示词显式注入的格式能不能隐藏，
   现在在会话气泡显示出来不好看"）。
   ──────────────────────────────────────────────────────────────
   服务端为了让我看懂上下文，会往 user 消息正文里拼几段机器话：
     （语音消息，转写没成功，请直接听附件）
     【画板生图】请直接调用 image_generate…提示词：xxx
     【本轮参考上下文】 / 本轮可用的本机能力：…
   这些话是给我读的，用户看到的就是一大坨不像自己说的话。
   **只在渲染层剥掉**，服务端存的原文一个字不动：
     · data-content 必须保留全文 —— 画板认父靠里面的【画板生图】提示词
       和引用块，剥了它历史图的父子关系就重建不出来（extractImages 读的就是它）；
     · 剥完如果空了但还挂着附件（语音条 / 文件卡），气泡留空是正确的，
       播放器和文件名本身就在附件区。
   剥完真的一无所有时退回原文，宁可难看也别把用户的话吞了。 */
function stripInjections(t){
  var orig = String(t || '');
  var s = orig;
  // 尾部能力清单：从【本轮参考上下文】一直到结尾
  s = s.replace(/【本轮参考上下文】[\s\S]*$/, '');
  // 有的版本没带小标题，直接是这一行
  s = s.replace(/本轮可用的本机能力：[\s\S]*$/, '');
  /* 画板生图指令段（2026-11-29 修空气泡）：整段删掉会让纯画板消息剥成空，
     气泡只剩 28×24 空壳。改为保留「提示词：」后面的正文 —— 那才是用户
     在画板里真正想画的那句话，本来就该出现在气泡里。 */
  s = s.replace(/【画板生图】[\s\S]*?提示词：/g, '');
  // 语音转写失败提示（全角/半角括号都算）
  s = s.replace(/[（(]语音消息，转写没成功，请直接听附件[）)]/g, '');
  /* 长期目标（2026-11-19）：sendRaw 把 localStorage 里的目标拼在正文末尾，
     以前只保证「当次发送」的气泡用 askText 显示不脏；一旦刷新走历史渲染，
     这段就整段露出来。扫 96 个会话确认有 2 条真被用户看见过。 */
  s = s.replace(/\n+【长期目标】[\s\S]*$/, '');
  s = s.replace(/\n{3,}/g, '\n\n').trim();
  /* 全剥光时退回原文（2026-11-29 落实上面注释；以前 return s || '' 会把画板消息
     剥成空串，气泡只剩 28×24 空壳。宁可难看也别把用户的话吞了。） */
  return s || orig.trim();
}
/* 调度器注入的长文不再做第二层折叠（2026-12-01 主人第 1 条）：
   以前是 max-height:96px + 「展开全部 N 字」按钮，展开后不限高、整段铺满一屏。
   现在固定高度 + 框内细滚动，和工具输出同一套 —— 展开/收起按钮一并删掉。 */

function _audioSrc(u){
  if(!u) return '';
  if(/^\/vol1\//.test(u)) u = _savedPathToUrl(u);
  if(!u) return '';
  if(/^data:|^blob:/i.test(u)) return u;
  /* 绝对地址但换了个域名（比如历史消息里存过的旧域名 /app/hermes-agent/...）
     在本机和外网都取不到 —— 同应用内的音频一律折回相对路径，跟着页面自己的 origin 走。 */
  if(/^https?:/i.test(u)){
    try{
      var abs = new URL(u, location.href);
      if(abs.origin !== location.origin && /^\/(app\/hermes-agent|uploads|tmp|data)\//.test(abs.pathname)){
        return abs.pathname + abs.search;
      }
    }catch(e){}
    return u;
  }
  if(/^\/app\//.test(u)) return u;
  return (typeof chatImgSrc === 'function') ? chatImgSrc(u) : u;
}
/* 附件 → 卡片内容：音频一律给带进度条的播放器，别再只丢一个文件名。
   用户的语音、助手的 TTS、历史消息里的附件块都走这一条。 */
function fileChipsHTML(names, urls){
  names = names || []; urls = urls || [];
  return names.map(function(name, i){
    var u = urls[i] || '';
    if(u && AUDIO_EXT_RE.test(u)) return voicePlayerHTML(u, name);
    return '<span class="chat-file-chip">📎 '+esc(name)+'</span>';
  }).join('');
}
/* MediaRecorder 录出来的 webm 头部没有时长，浏览器算出来是 Infinity：
   进度条就永远是空的、时间显示 ∞。经典做法——先 seek 到极大值把索引逼出来，再回到 0。 */
document.addEventListener('loadedmetadata', function(e){
  var au = e.target;
  if(!au || au.tagName !== 'AUDIO' || !au.classList.contains('voice-attach')) return;
  if(au._durFixed) return;
  if(au.duration === Infinity || isNaN(au.duration)){
    au._durFixed = true;
    try{ au.currentTime = 1e6; }catch(err){}
    var onUpd = function(){
      if(isFinite(au.duration) && au.duration > 0){
        au.removeEventListener('timeupdate', onUpd);
        try{ au.currentTime = 0; }catch(err){}
      }
    };
    au.addEventListener('timeupdate', onUpd);
  }
}, true);
/* ── 气泡内三层信息带（2026-11-12 用户第 32 条）────────────────────────
   ① 状态栏   = 现在进行时。live 事件驱动，这一轮结束就淡出。
   ② flag chip = 已经发生的事实，跟消息一起永久留着。
   ③ .chat-info = 真提示通道（连接中断/正在恢复），不被 transient 过滤吞掉。

   两种标记以前是「正文里的一行字」，所以永远挂在气泡最底下：
     · （执行已中断）              monitor.js:2546 / 8743 拼进回复正文
     · 📦 **本会话已自动压缩**…     conversation_loop.py:2232、6641 拼进正文
   现在渲染前把它们抽出来收成 chip，正文只留真正的内容。两类都算「已发生」，
   同归 chip 层；差别是压缩属于会话级、可能重复多次，所以带 ×N，原句放 title。 */
var SYS_MARKER_PATTERNS = [
  /* 逐字对齐服务端原文，别凭印象写 —— 压缩那条必须带「（更早对话已归档…」整段才算数，
     否则回复里聊到这句话也会被折成 chip。 */
  /* 只能整行独立命中：服务端是「正文 + \n\n + 标记」拼进回复的，真标记永远独占一行。
     2026-11-13 的误伤：回复正文里引用「（执行已中断）」解释这个 bug，被裸正则当场抽成
     chip，一条完整回复凭空挂上「已中断」。所以下面三条必须锚 ^…$（/m），
     跟压缩那两条一个标准。 */
  { key:'interrupted', re:/^[ \t]*[（(]执行已中断[）)][ \t]*$/gm },
  { key:'muted',       re:/^[ \t]*[（(]已中断[）)][ \t]*$/gm },
  { key:'stopped',     re:/^[ \t]*[（(]已停止[）)][ \t]*$/gm },
  /* panel-chat-recovery.js:59 落在正文里的那句「> *（这条回复在生成过程中被打断，内容不完整）*」
     —— 以前不带任何模式，正文留一行斜体、状态条再写一遍，同一条气泡两个「中断」。 */
  { key:'recovered',   re:/^[ \t]*>?[ \t]*\*?[（(]这条回复在生成过程中被打断，内容不完整[）)][ \t]*\*?[ \t]*$/gm },
  /* 2026-12-07（主人：这个胶囊也不要了，放到记录里）：压缩标记不再折成 chip。
     内核改成发隐藏标记 `<!--hermes-compaction {...}-->`，monitor 收尾时摘进
     turn.compactions 并从正文剥掉 —— 到这里的正文里不该再有那行字。
     保留这两条正则只为洗历史遗留的旧文本（升级前落盘的会话），命中即整段删除，
     不再产生 flag，所以气泡上不会再有「已压缩」胶囊。 */
  { key:'_drop',  re:/^[ \t]*>?[ \t]*(?:📦[ \t]*)?\*\*本会话已自动压缩\*\*（更早对话已归档[^）\n]*）[ \t]*$/gm, drop:true },
  { key:'_drop',  re:/^[ \t]*>?[ \t]*(?:📦[ \t]*)?本会话已自动压缩（更早对话已归档[^）\n]*）[ \t]*$/gm, drop:true }
];
function splitSysMarkers(text){
  var out = { text: String(text==null ? '' : text), flags: [] };
  /* 2026-12-05：上游 502 会把错误页拼进正文流（实测一条 800 字回答从第 457 字节起
     接了一整页「AI provider temporarily unavailable / UpstreamResponseCode: 502」）。
     流式过程中它已经逐字进了气泡，所以这里也要洗 —— 这是三条渲染路径（实时/历史/
     搜索）唯一都会经过的地方。截掉错误页，留一行说明，不静默吞掉。
     判据用机器字段：模型自己不会写 UpstreamResponseCode 这个键名。 */
  /* 2026-12-05（主人要求）：失败原因只放状态条，不许留在正文里。
     主人原话「你的状态不应该留在正文中，我不是有一个地方放状态吗」。
     原来 monitor 会把「(请求失败: 模型1 分钟没有返回任何数据（没有更多备选，本轮中断）)」
     直接写进 content，于是气泡里一句、状态条里又一句，同一件事说两遍。
     状态条已经有图标+标签+时长+title 里的完整原因，正文这行纯属重复。
     只删「整行就是一句失败说明」的行，不动正文里正常的括号内容。 */
  out.text = out.text.split('\n').filter(function(ln){
    var t = String(ln || '').trim();
    return !/^[（(]\s*(请求失败|本轮中断)\s*[:：]/.test(t);
  }).join('\n');

  /* 2026-12-06（主人：「太暴力了吧」「这种东西就不该入库」）：
     ① 只砍真正的错误页尾巴 —— 必须带 UpstreamResponseCode / Request ID 机器字段，
        不能再拿一句话把后半篇全切掉；
     ② 不再往正文塞「已剔除…」说明 —— 状态只进状态条，正文不许出现。
     新消息在 monitor 流式阶段就被吞掉了，这里只管历史遗留消息。 */
  var _inj = out.text.match(/\n*\s*(?:-{2,}\s*\n)?\s*(?:AI provider temporarily unavailable|UpstreamResponseCode\s*[:=]\s*\d+)/i);
  if(_inj && _inj.index > 0){
    var _injTail = out.text.slice(_inj.index);
    if(_injTail.length <= 4000 && /(?:UpstreamResponseCode\s*[:=]\s*\d+|Request ID\s*:\s*req_)/i.test(_injTail)){
      var _kept = out.text.slice(0, _inj.index).replace(/\s+$/, '');
      if(_kept) out.text = _kept;
    }
  }
  // Old assistant footers feed the expanded status record, never the chip layer.
  var legacy = window.ChatesTurnCompat?.splitLegacyFallback?.(out.text);
  if(legacy){ out.text = legacy.text; out.fallback = legacy.fallback; }
  for(var i=0;i<SYS_MARKER_PATTERNS.length;i++){
    var p = SYS_MARKER_PATTERNS[i], n = 0;
    out.text = out.text.replace(p.re, function(){ n++; return ''; });
    if(!n) continue;
    /* 2026-12-07：drop 型只删不记 —— 压缩标记已经从「chip」降级成
       「turn.compactions 里的一条账」，气泡上不再出现任何胶囊。 */
    if(p.drop) continue;
    var d = BubbleStatus.FLAG[p.key] || {};
    var same = null;
    for(var j=0;j<out.flags.length;j++) if(out.flags[j].key===p.key) same = out.flags[j];
    if(same) same.count += n;
    else out.flags.push({ key:p.key, tone:d.tone, icon:d.icon, label:d.label, hint:d.hint, count: p.count?n:0 });
  }
  /* 2026-12-05（主人要求）：这一轮试过哪几条路、每条为什么没成，原来只有日志里有，
     界面上完全看不到。monitor 现在把它们写成一行 ⟦链路:名=原因;名=原因⟧ 藏在正文末尾，
     这里抽出来放进 out.chain，由状态条渲染 —— 正文里不留。 */
  out.chain = null;
  var _cm = out.text.match(/\n*\s*⟦链路:([\s\S]*?)⟧\s*$/);
  if(_cm){
    out.chain = _cm[1].split(';').map(function(seg){
      var i = seg.indexOf('=');
      return i < 0 ? { n: seg.trim(), r: '' } : { n: seg.slice(0, i).trim(), r: seg.slice(i + 1).trim() };
    }).filter(function(x){ return x.n; });
    out.text = out.text.slice(0, _cm.index);
  }
  /* 抽掉标记后可能留下空行；正文内部的单个换行不动 */
  out.text = out.text.replace(/[ \t]+\n/g,'\n').replace(/\n{3,}/g,'\n\n').replace(/^\s+|\s+$/g,'');
  return out;
}
/* 2026-11-13（用户第 43 条）：一轮是怎么结束的，只在一处说。
   以前「执行已中断」有两个来源各说一遍 —— 状态条读 queue_status，chip 读正文里那句（执行已中断）。
   同一条气泡上下两个一模一样的提示，纯重复。
   现在：结束状态一律由 .msg-statusbar 表达，chip 层只留「上下文已压缩」这种
   跟「这轮怎么结束」无关的事实。定性顺序：结构化字段优先，没有结构化信息才退回正文标记。 */
function _isEndFlag(f){ var d = BubbleStatus.FLAG[(f && f.key) || '']; return !!(d && d.end); }
function flagsHTML(flags){
  return BubbleStatus.flagsHTML(flags);
}
function setBubbleFlags(root, flags){
  if(!root) return;
  var bub = root.querySelector('.msg-bubble') || root;
  /* 2026-12-06（主人第三次贴出 div.msg-flags > div.msg-flags）：双层嵌套的真实成因是
     「先建空容器、再往里填 chip」这套写法 —— bub.querySelector('.msg-flags') 会命中
     历史渲染 flagsHTML() 已经画好的那一层，于是新容器被塞进旧容器里，套成两层。
     chip 属于「已发生的事实」，只能有一层。改成整块替换：有旧块直接换掉，
     没有就追加一整块 flagsHTML 的结果，永远不出现容器套容器。 */
  var box = bub.querySelector(':scope > .msg-flags') || bub.querySelector('.msg-flags');
  var block = flagsHTML(flags);
  if(!block){ if(box) box.remove(); return; }
  if(box) box.outerHTML = block;
  else bub.insertAdjacentHTML('beforeend', block);
}
function _sbElapsed(start){
  var s = Math.max(0, Math.round((Date.now()-start)/1000));
  return s < 60 ? (s+'s') : (Math.floor(s/60)+'m'+(s%60)+'s');
}
/* 毫秒 → 人话耗时（历史气泡用；流式那条走 _sbElapsed 秒表） */
function fmtDurMs(ms){
  var s = Math.max(0, Math.round(Number(ms||0)/1000));
  return s < 60 ? (s+'s') : (Math.floor(s/60)+'m'+(s%60)+'s');
}
function _sbTickNow(bar){
  if(!bar || bar.hidden) return;
  /* 【2026-11-29 修「本轮已结束，计时器还在走」】
     1s 心跳只认 data-start，不看这条生命是不是已经终结。收尾路径（clearBubbleStatus
     淡出 190ms 期间、或状态条被切成 sb-done 之后）只要 data-start 还在，心跳就一直
     往里写新耗时 —— 用户看到的正是「气泡任务早结束了，右边计时器还在跳」。
     终态一律停止计时并把耗时定格在结束时那一刻（data-end-ms 由收尾方写入）。 */
  if(bar.classList.contains('sb-done')) return;
  var st = Number(bar.getAttribute('data-start')||0); if(!st) return;
  var t = bar.querySelector('.sb-time'); if(!t) return;
  var _end = Number(bar.getAttribute('data-end-ms')||0);
  if(_end > 0){ t.textContent = '🕒 '+fmtDurMs(_end); return; }
  t.textContent = '🕒 '+_sbElapsed(st);
}
/* 状态条落位（2026-11-13 用户第 40 条）：气泡正文之下、工具调用之上。
   历史/流式/durable 三条渲染路径的模板都已按这个顺序拼节点，这里再兜一次——
   旧 DOM 或别处补插的状态条会被拎回去，不用各路径各改一遍。 */
function _sbPlace(root, bar){
  if(!root || !bar) return;
  /* 锚点必须和状态栏挂在同一个父节点下，否则 insertBefore 直接抛 NotFoundError。
     刷新页面后 root 是 .msg，而 .tool-calls 在 .msg-bubble 里面——两者不同父，
     以前一 insertBefore 就抛，异常被 renderTurn 外层的 try 吞掉，状态栏永远停在
     hidden 加空内容：表现就是「跑着的那条没有状态栏，结束了才看到一个完成」（2026-11-13 用户第 55 条）。 */
  /* anchor 可能埋在容器里面（流式路径的 .tool-calls 是 .durable-tools 的子节点），
     而状态栏必须挂在气泡这一层。挂在工具卡内部的话，patchToolBox 每次重建都把它
     连根删掉，要等下一次 setBubbleStatus 才插回来——中间那段状态栏是消失的，
     回来时 sbIn 又从头播一遍。用户看到的「消失又出现、气泡闪一下」就是这个
     （2026-11-14 实测：10550ms 被摘、13433ms 才插回）。 */
  var box = root.querySelector('.msg-bubble') || root;
  var anchor = box.querySelector('.tool-calls') || box.querySelector('.durable-tools')
            || box.querySelector('.chat-info') || box.querySelector('.msg-flags');
  var kid = anchor;
  while(kid && kid.parentNode !== box) kid = kid.parentNode || null;
  if(bar.parentNode !== box){ box.insertBefore(bar, kid); return; }
  if(kid && bar.nextElementSibling !== kid) box.insertBefore(bar, kid);
}
/* 状态栏：一个气泡只留一条，再调就是更新；不传 icon 时按 mode 取顶栏那套图标 */
/* 哪些状态不该走秒表：排队/等待态还没轮到，计时会骗人（2026-11-13 用户第 44 条：
   「队列里的消息怎么能上来就开始计时呢？明明都还没有轮到他」）。 */
var _SB_NOTIMED = { queued:1, pending:1, waiting:1, idle:1 };
/* 开始时间按 data-request-id 记一份：历史重绘会整片重建气泡 DOM，
   只靠 data-start 会被清零，于是「下一秒计时又从 0s 开始」。 */
function _sbStamp(root, bar, mode){
  var timed = !_SB_NOTIMED[mode];
  if(!timed){ bar.removeAttribute('data-start'); return false; }
  var k = ''; try{ k = root.getAttribute('data-request-id') || ''; }catch(e){}
  var m = (window._sbStarts = window._sbStarts || {});
  /* 真基准：队列 job 的 started_at（服务端落盘）。刷新后内存表是空的，
     只靠 Date.now() 盖章 = 从刷新那一刻从零开始计时，而这一轮其实已经跑了 41s
     （2026-11-19 用户实测）。队列给的时间晚于本机盖章时一律以它为起点。 */
  var run = (window._sbRunStarts = window._sbRunStarts || {});
  var rs = 0; try{ rs = Number(root.getAttribute('data-run-start') || (k && run[k]) || 0) || 0; }catch(e){}
  var s0 = bar.getAttribute('data-start') || (k && m[k] ? String(m[k]) : '');
  if(!s0) s0 = String(rs || Date.now());
  else if(rs && Number(s0) - rs > 2000) s0 = String(rs);
  bar.setAttribute('data-start', s0);
  if(k){ if(Object.keys(m).length > 400) window._sbStarts = m = {}; m[k] = Number(s0); }
  return true;
}
function paintBubbleTurn(root, turn, activity){
  if(!root || !turn) return;
  var box = root.querySelector('.msg-bubble') || root;
  var old = box.querySelector(':scope > .msg-statusbar');
  var html = BubbleStatus.barHTML(turn, activity);
  if(!html || (old && old._turnHTML === html)) return;
  var t = document.createElement('template'); t.innerHTML = html;
  var bar = t.content.firstElementChild;
  if(old && old.tagName === bar.tagName){
    // Keep the native summary node/focus and the user's open state across updates.
    old.className = bar.className; old.hidden = false; old._sbGen=(old._sbGen||0)+1;
    old.setAttribute('data-sb',bar.getAttribute('data-sb'));
    if(bar.hasAttribute('data-start')) old.setAttribute('data-start',bar.getAttribute('data-start')); else old.removeAttribute('data-start');
    if(bar.tagName === 'DETAILS'){
      /* 2026-12-07（根因）：折叠卡惰性挂载（lazyMountDetails）为了省节点，把折叠着的
         details 里除 summary 以外的子节点摘进 __lazy —— .sb-detail 因此不在树里。
         以前这里直接读 detail.innerHTML 会抛 TypeError（detail 是 null），异常上抛后
         这条气泡再也不会更新：运行中看不到换线记录，点开只有摘走的旧内容。
         先挂回来再原地补写，顺带保住用户已经展开的那一格。 */
      if(old.__lazy) lazyRestoreDetails(old);
      var summary=old.querySelector('summary'), detail=old.querySelector('.sb-detail');
      if(!summary || !detail || !bar.querySelector('summary') || !bar.querySelector('.sb-detail')){
        old.replaceWith(bar); bar._turnHTML=html; _sbPlace(root,bar); return;
      }
      var next=bar.querySelector('summary').innerHTML;
      if(summary.innerHTML!==next) summary.innerHTML=next;
      next=bar.querySelector('.sb-detail').innerHTML;
      if(detail.innerHTML!==next) detail.innerHTML=next;
    }else old.innerHTML=bar.innerHTML;
    bar=old;
  }else if(old) old.replaceWith(bar); else box.appendChild(bar);
  bar._turnHTML=html; _sbPlace(root,bar);
}
function setBubbleStatus(root, mode, text, ico){
  if(!root) return;
  var turn=root._bubbleTurn || {phase:_SB_NOTIMED[mode]?'queued':'running',startedAt:Number(root.getAttribute('data-run-start')) || (root._turnStartTime ||= Date.now()),attempts:[]};
  var activity={mode:mode,text:text || BubbleStatus.text(mode),icon:ico || BubbleStatus.icon(mode)};
  root._bubbleActivity=activity;
  paintBubbleTurn(root, turn, activity);
}
function clearBubbleStatus(root, delay){
  if(!root) return;
  var bar = root.querySelector('.msg-statusbar');
  if(!bar || bar.hidden) return;
  /* 【2026-11-29】sb-done 是「这一轮怎么结束的」定格卡（✅ 完成 🕒12s / ⏹ 已停止），
     属于历史内容，只能由重绘替换，不能被「收掉实时状态」的逻辑清掉。
     上一版 refreshQueue 的兜底不问类型一律 clear，把已经跑完的结束卡全抹了 ——
     主人看到的就是「气泡最后没有完成状态卡」。 */
  if(bar.classList.contains('sb-done')) return;
  /* 收尾时把耗时定格：1s 心跳会一直往 .sb-time 里写，
     不在这里把终点钉住，淡出那 190ms 里数字还在涨，用户看到的就是
     「明明已经结束了，计时器还在走」。定格值写进 data-end-ms，_sbTickNow 认它。 */
  try{
    var _st0 = Number(bar.getAttribute('data-start')||0);
    if(_st0 > 0 && !Number(bar.getAttribute('data-end-ms')||0)){
      var _ms0 = Math.max(0, Date.now() - _st0);
      bar.setAttribute('data-end-ms', String(_ms0));
      var _t0 = bar.querySelector('.sb-time');
      if(_t0) _t0.textContent = '🕒 ' + fmtDurMs(_ms0);
    }
  }catch(_){}
  /* 代次令牌：淡出过程中来了新动作，旧定时器必须自己作废。
     没有这道闸，clear(190ms) 与 set 相邻触发时会出现「新文案刚出来就被隐藏、
     下一个事件又点亮」的闪动（2026-11-14 实测量到 clear 后 5ms 又来一次 clear）。 */
  var gen = (bar._sbGen = (bar._sbGen||0) + 1);
  setTimeout(function(){
    if(gen !== bar._sbGen) return;
    if(!bar.isConnected || bar.hidden) return;
    bar.classList.add('sb-out');
    setTimeout(function(){
      if(gen !== bar._sbGen){ bar.classList.remove('sb-out'); return; }
      bar.hidden = true; bar.innerHTML = ''; bar.className = 'msg-statusbar';
      bar.removeAttribute('data-start');
      bar.classList.remove('sb-out');
    }, 190);
  }, delay==null ? 0 : delay);
}
/* 1s 心跳：一个工具跑很久、期间没有事件时，耗时也要继续走。
   页面切后台直接跳过，不白查 DOM（2026-11-21 手机发热收敛） */
if(!window._sbTickTimer){
  window._sbTickTimer = setInterval(function(){
    if(document.hidden) return;
    var list = document.querySelectorAll('.msg-statusbar:not([hidden])');
    for(var i=0;i<list.length;i++) _sbTickNow(list[i]);
  }, 1000);
}
// One list for both live steering and saved history. The first item uses the
// already escaped original message; every follow-up is plain text.
function turnSteeringHTML(originalHTML, steering){
  const entries = Object.values(steering || {}).sort((a,b) => a.at - b.at);
  if (!entries.length) return originalHTML;
  return '<ul class="turn-steering" data-signature="'+DOM.escAttr(JSON.stringify(entries))+'">'
    + '<li class="turn-steering-original">'+originalHTML+'</li>'
    + entries.map(entry => {
      const status = entry.status;
      const text = escapeHtml(stripInjections(entry.text));
      const note = status === 'applied' ? '' : '<small>'+(status === 'pending' ? '待本轮读取' : '本轮未收到')+'</small>';
      const retry = status === 'undelivered'
        ? '<button type="button" class="msg-act-btn turn-steering-retry" data-text="'+DOM.escAttr(entry.text)+'">排队重发</button>' : '';
      return '<li class="turn-steering-item" data-status="'+DOM.escAttr(status)+'">'+text+note+retry+'</li>';
    }).join('')+'</ul>';
}
function msgHTMLBase(m){
  if (window.ChatesTurnCompat) m = window.ChatesTurnCompat.withTurn(m);
  var parts = splitContent(m.content);
  var text = parts.text, imgs = parts.images;
  /* system / notice 类 role（2026-12-01 主人第 4 条）：以前只有「user」和「其余都算 assistant」
     两条路，服务端塞进来的系统消息会被画成完整助手气泡 —— 有头像、有复制/播放/引用/Fork，
     看着像鲸鱼娘本人说的话。现在单独一条窄幅提示行：灰字、无头像、无操作按钮。 */
  var _role0 = String(m.role || '');
  if(_role0 === 'system' || _role0 === 'notice' || _role0 === 'event' || m.kind === 'notice'){
    var _nt = (splitSysMarkers(text).text || text || '').trim();
    if(!_nt) return '';
    return '<div class="msg notice" role="note" data-content="'+DOM.escAttr(_nt).replace(/\"/g,'&quot;')+'">'
      + '<div class="notice-body"><span class="notice-ico" aria-hidden="true">ⓘ</span><span class="notice-text">'
      + escapeHtml(_nt).replace(/\n/g,'<br>') + '</span></div>'
      + '<div class="msg-meta">系统提示 · '+fmtDateTime(m.ts||m.created_at||Date.now())+'</div></div>';
  }
  /* 引用消息在服务端存的是一整段「【引用上下文】…【用户追问】…」。
     历史渲染时拆回「引用卡片 + 用户原话」，否则刷新后气泡里会把引用全文再复述一遍。 */
  var quoteHtmlHist = '';
  if(m.role === 'user' && text.indexOf('【引用上下文】') === 0){
    var _qi = text.indexOf('【用户追问】');
    if(_qi > 0){
      var _q = text.slice('【引用上下文】'.length, _qi).trim();
      var _a = text.slice(_qi + '【用户追问】'.length).trim();
      /* 引用块里的「[图片] 提示词：xxx」是服务端存的字面格式（2026-11-17）。
         直接显示等于把内部格式摊给用户看，只留提示词本身。
         引用类型不止图片（文本/文件/视频/音频都可能），所以要按已知类型整类剥，
         不能只写死 [图片]；但仍要求后面紧跟「提示词：」，避免误伤用户自己写的方括号开头。 */
      _q = _q.replace(/^\[(?:图片|文本|文件|视频|音频)\]\s*提示词：/, '').trim();
      if(_q){ quoteHtmlHist = '<div class="quote-block"><div class="quote-label">引用</div>' + escapeHtml(_q) + '</div>'; text = _a; }
    }
  }
  var imgHtml = imgStackHTML(imgs);
  if(m.role === 'user'){
    var fileHtml = fileChipsHTML(parts.files, parts.fileUrls);
    /* 定时任务会话的第一条 user 消息是调度器注入的任务说明（2000+ 字），
       按普通气泡渲染就是整屏紫色、什么都看不见。折叠成灰色小字，点开才看全文。 */
    var _isCronLead = text.indexOf('[IMPORTANT: You are running as a scheduled cron job') === 0;
    if(_isCronLead){
      return '<div class="msg user cron-lead" data-content="'+DOM.escAttr(text).replace(/\"/g,'&quot;').replace(/\n/g,'&#10;')+'"><div class="chat-sender">调度器注入</div><div class="msg-bubble"><div class="cron-lead-body">'+escapeHtml(text).replace(/\n/g,'<br>')+'</div></div><div class="msg-actions"><button class="msg-act-btn" onclick="copyMsg(this)" title="复制"><svg viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>复制</button></div><div class="msg-meta">定时任务注入 · '+fmtDateTime(m.ts||m.created_at||Date.now())+'</div></div>';
    }
    /* 2026-11-13：气泡必须带 request_id——跑马灯/呼吸灯/取消按钮全靠 data-request-id 定位，
       以前渲染时把它吞了，于是「排队中的那条」永远找不到自己的气泡。 */
    /* 2026-11-13：user 气泡以前不抽系统标记，压缩摘要尾部那行「📦 本会话已自动压缩」
       原样怼在正文里，chip 永远出不来（/compress 只能靠弹框提示，刷新即失忆）。
       现在和 assistant 同一条路：抽标记 → 弹 chip，正文只剩真内容。 */
    var _umk = splitSysMarkers(text), _uText = dedupeMarkdownImages(_umk.text);
    /* 可见正文剥掉系统注入（2026-11-17 用户要求「这些提示词显式注入的格式能不能隐藏」）：
       （语音消息，转写没成功…）、【画板生图】指令、尾部【本轮参考上下文】/本轮可用的本机能力清单，
       全部不再显示在气泡里。data-content 仍写 _uText 全量 —— 画板 extractImages 从它里面
       抠【画板生图】提示词重建父子关系，剥了画板就认不出谁接谁。 */
    var _uShow = stripInjections(_uText);
    return '<div class="msg user"'+(m.request_id?' data-request-id="'+DOM.escAttr(m.request_id)+'"':'')+(m.ts?' data-ts="'+DOM.escAttr(String(m.ts))+'"':'')+' data-content="'+DOM.escAttr(_uText).replace(/\"/g,'&quot;').replace(/\n/g,'&#10;')+'"><div class="chat-sender">你</div><div class="msg-bubble">'+quoteHtmlHist+turnSteeringHTML(escapeHtml(_uShow||'').replace(/\n/g,'<br>'),m.steering)+imgHtml+(fileHtml?'<div class="chat-file-list">'+fileHtml+'</div>':'')+flagsHTML(_umk.flags)+'</div><div class="msg-actions"><button class="msg-act-btn" onclick="copyMsg(this)" title="复制"><svg viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 0-2-2V4a2 2 0 0 0 2-2h9a2 2 0 0 0 2 2v1"/></svg>复制</button><button class="msg-act-btn" onclick="quoteMsg(this)" title="引用回复"><svg viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>引用</button></div><div class="msg-meta">你 · '+fmtDateTime(m.ts||m.created_at||Date.now())+'</div></div>';
  }
  var aFileHtml = fileChipsHTML(parts.files, parts.fileUrls);
  /* 历史渲染走三层：标记抽成 chip，正文只剩真正的内容。
    结束状态（完成/中断/失败/超时/额度/连接）一律进状态条，中断类标记不再进 chip——见 turnEndState。 */
  var _mk = splitSysMarkers(text), _mkText = dedupeMarkdownImages(_mk.text);
  var _flags = _mk.flags.filter(function(f){ return !_isEndFlag(f) && f.key !== 'degraded'; });
  var _endState = BubbleStatus.buildModel(m.turn);
  var toolsHtml = toolCallsHTML(m.tools, true, _endState ? _endState.label : '');
  var _noBody = !_mkText && !!(toolsHtml || _flags.length);
  var _sbHtml = BubbleStatus.barHTML(m.turn);
  var msgText = esc(text).replace(/'/g,"\\'").replace(/\n/g,' ');
  var actionsHtml = '<div class="msg-actions">' +
    '<button class="msg-act-btn" onclick="copyMsg(this)" title="复制"><svg viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>复制</button>' +
    '<button class="msg-act-btn" onclick="speakMsg(this)" title="语音播放"><svg viewBox="0 0 24 24"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>播放</button>' +
    '<button class="msg-act-btn" onclick="quoteMsg(this)" title="引用回复"><svg viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>引用</button>' +
    '<button class="msg-act-btn" onclick="forkMsg(this)" title="Fork 新话题"><svg viewBox="0 0 24 24"><circle cx="12" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><circle cx="18" cy="6" r="3"/><path d="M18 9v1a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V9"/><path d="M12 12v3"/></svg>Fork</button>' +
    '</div>';
  /* 正文被中断吃掉时别装哑巴（2026-11-13 用户第 33 条）：只剩一排工具卡的气泡，
     看起来就像「你说你干了，可我什么都没看到」。历史渲染能看到 tools/flags
     就说明这一轮真跑过东西，正文空就补一行说明，别让气泡变成空壳。 */
  var _emptyNote = (_noBody && !_endState) ? BubbleStatus.emptyNoteHTML() : '';
  /* 2026-11-13 修正：.msg-actions / .msg-meta 必须是 .msg 的直接子节点。
     panel-chat-avatar.css 用 grid 给四个子节点指派格子（bubble=row1 / meta=row2 / actions=row3），
     上一版把两者写进了 .msg-bubble 里，结果 grid-row 全落空、footer 被当成气泡正文的一部分，
     表现为「顺序不对、被包在气泡里面」。结构必须与 user 分支一致。 */
  return '<div class="msg assistant"'+(m.request_id?' data-request-id="'+DOM.escAttr(m.request_id)+'"':'')+(m.ts?' data-ts="'+DOM.escAttr(String(m.ts))+'"':'')+' data-content="'+DOM.escAttr(_mkText).replace(/\n/g,'&#10;')+'"><div class="chat-sender">'+(m.sender||m.persona_name||chatSenderName())+'</div><div class="msg-bubble">'+renderMarkdown(_mkText)+_emptyNote+imgHtml+aFileHtml+_sbHtml+toolsHtml+flagsHTML(_flags)+'</div>'+actionsHtml+'<div class="msg-meta">'+(m.sender||m.persona_name||chatSenderName())+' · '+fmtDateTime(m.ts||m.created_at||Date.now())+'</div></div>';
}

/* 唯一入口。以前这里被 panel-workspace 用 window.msgHTML=... 整个替换掉，
   「谁最后加载谁赢」，改个气泡要翻三个文件才知道哪份在跑。
   现在固定成两步：本文件负责渲染，pwDecorateMsg 只做后处理（头像/身份/时间），
   拿不到就不挂，渲染照样出。 */
function msgHTML(m){
  var html = msgHTMLBase(m);
  if (typeof window.pwDecorateMsg === 'function') {
    try { html = window.pwDecorateMsg(html, m) || html; } catch (e) {}
  }
  return html;
}

/* ── 聊天图片：卡片式堆叠 + 灯箱大图（点击任意卡片查看，←/→ 上下页切换，Esc 关闭）── */
var _lbImgs = [], _lbIdx = 0;
function chatImgSrc(u){
  if(!u) return '';
  if(/^(https?:|data:|blob:)/i.test(u)) return u;
  /* 2026-12-04：历史消息里存过「老应用名 + 接口路径」的图片地址，比如
     /app/hermes-agent/api/workspace-ui/session-file/... —— 应用改名成 chates 之后
     网关只认 /app/chates 前缀，这类地址一律 404（浏览器控制台一片红）。
     凡是 /app/<任意应用名>/api/workspace-ui/... 都先把前缀剥掉，交给下面统一补
     BASE，不认死应用名，改名/多实例都不会再裂。 */
  var apiM = u.match(/^\/app\/[^\/]+(\/api\/workspace-ui\/.*)$/);
  if(apiM) u = apiM[1];
  /* 宿主机绝对路径必须映射到应用前缀，否则 BASE + '/vol1/...' 拼出
     /app/<app>/vol1/@apphome/... 必 404（2026-11-16 生图裂图根因：
     image_generate 返回的是宿主机 data 下的绝对路径，
     面板这里直接当相对路径补前缀，图就全裂了）。
     匹配任意 "<前缀>/data/..."，不认死应用名和卷号。 */
  var m = u.match(/^(?:\/[^\/]+)*\/data(\/.*)$/);
  if(m) u = '/data' + m[1];
  // Session image links survive category changes and archive/restore.
  var artifact = u.replace(/^\/app\/[^\/]+(?=\/data\/)/,'').match(/^\/data\/sessions\/(?:[^/]+\/)+([A-Za-z0-9_-]+)\/artifacts\/([^/?#]+)([?#].*)?$/);
  if(artifact)return BASE+'/api/workspace-ui/session-file/'+artifact[1]+'/artifacts/'+artifact[2]+(artifact[3]||'');
  if(BASE&&u.startsWith(BASE+'/'))return u;
  return BASE + u; // 相对路径（/tmp /uploads /workspace /data）补 BASE 前缀
}
function chatImgPreviewSrc(u){
  if(!/^\/(?:app\/[^/]+\/)?api\/workspace-ui\/session-sticker\/[\w-]+\/(?:stickers\/)?[a-f0-9]{64}\.(?:gif|webp|jpe?g|png)$/i.test(u)) return u;
  return chatImgSrc(u)+'?preview=1';
}

/* 卡片位只有 220px，原图却是 4416×2420 的 1.7 MB PNG —— 切一次会话就要为
   一张缩略图解码几百万像素。磁盘上有同名 `.thumb.webp`（480px，十几 KB）就用它，
   点击看大图仍走原图。远程图和 data/blob 本来就没有本地缩略图，原样返回。 */
function chatThumbSrc(u){
  if(!u) return '';
  if(/^(https?:|data:|blob:)/i.test(u)) return u;
  var full = chatImgSrc(u);
  return /\.thumb\.webp(?:[?#]|$)/i.test(full)?full:full.replace(/\.(png|jpe?g|webp|gif)(?=[?#]|$)/i, '.thumb.webp');
}
/* 缩略图缺失（老图/外部图）时无声回落到原图：用捕获阶段的 error 委托，
   比给每个 <img> 内联 onerror 省事，也不会因为引号转义写坏一个属性。 */
document.addEventListener('error', function(ev){
  var img = ev.target;
  if(!img || img.tagName !== 'IMG') return;
  var full = img.getAttribute('data-full');
  if(full && img.src.indexOf('.thumb.webp') >= 0){ img.removeAttribute('data-full'); img.src = full; }
}, true);
/* 图片高度记忆（2026-11-20）：第一次看到的图没法预知高度，解码完才撑开，那一撑就是「跳」。
   解码过一次就把 真实宽高 记进 localStorage，下次渲染直接用 aspect-ratio 占好位置，
   框在那儿、图后到，高度不变。键取 URL 尾部 120 字，够区分又不会把表撑爆。 */
var _imgDims = (function(){ try{ return JSON.parse(localStorage.getItem('hermes-img-dims')||'{}'); }catch(e){ return {}; } })();
var _imgDimT = null;
function _dimKey(src){
  /* 用「文件名」当键：渲染时拿到的是裸文件名（chatThumbSrc 的结果），
     解码时 img.src 是绝对 URL，两者尾巴都不一样长，必须归一到同一个键。 */
  src = String(src||'').split('?')[0];
  var i = src.lastIndexOf('/');
  return (i >= 0 ? src.slice(i+1) : src).slice(-80);
}
function _dimFor(src){ return _imgDims[_dimKey(src)] || ''; }
function _rememberImgDim(src, w, h){
  if(!src || !w || !h) return;
  var k = _dimKey(src), v = Math.round(w)+'x'+Math.round(h);
  if(_imgDims[k] === v) return;
  _imgDims[k] = v;
  clearTimeout(_imgDimT);
  _imgDimT = setTimeout(function(){ try{ localStorage.setItem('hermes-img-dims', JSON.stringify(_imgDims)); }catch(e){} }, 800);
}
/* 等比框（2026-11-20 用户报「对话里的图片被纵向压缩」）：
   以前是把自然宽高直接写死，再由 CSS 的 max-height:70vh 去裁 —— 裁的只有高度，
   宽度不动，竖图就被压扁（实测 564x718 渲染成 564x630，纵向差 14%）。
   现在先在 JS 里算出「按比例缩到框内」的尺寸，写进去的宽高本身就是等比的，
   CSS 的 max-* 永远不生效，也就不会裁掉高度。 */
function _imgViewportCap(){
  /* base.css 里手机端 max-height 是 44vh，桌面 70vh，跟着走 */
  return (window.innerWidth <= 768 ? 0.44 : 0.7) * window.innerHeight;
}
function _fitDims(w, h, maxW, maxH){
  if(!w || !h || !(maxW > 0)) return null;
  var s = Math.min(1, maxW / w, maxH / h);
  if(!(s > 0)) return null;
  return [Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s))];
}
function _imgSizing(src){
  var d = _dimFor(src); if(!d) return '';
  var p = d.split('x'), fit = _fitDims(+p[0], +p[1], 220, 220);
  if(!fit) return '';
  return 'width:'+fit[0]+'px;height:'+fit[1]+'px;aspect-ratio:'+p[0]+'/'+p[1]+';';
}
/* 首屏前先量尺寸（2026-11-20）：服务端消息里只有文件名、没有宽高，
   第一次打开这个会话时浏览器只能等图解码才知道多高 —— 那就是「第一次加载还是跳」。
   渲染前把没量过的缩略图用离屏 Image 先量一遍（最多 40 张、最多等 800ms），
   量到就把框占好再画，画面从第一帧起就不动。 */
var _dimTried = {};
/* 2026-12-01：这里也从原文扒 `![](...)`，但**不经过 markdown 的 src 守卫**——占位写法
   `![图](图片地址)` 会被当成相对路径拿去离屏 new Image() 预量，于是每次进会话都 GET
   /app/chates/%E5%9B%BE%E7%89%87%E5%9C%B0%E5%9D%80 → 404（渲染那条早降级成文字了，请求却照发）。
   放行规则与 markdown.js 的守卫保持同一套：http(s)/data:/blob:/绝对路径/相对 ./ ../。 */
function _imgSrcOk(u){ return /^(?:https?:|data:|blob:|\/|\.\.?\/)/i.test(String(u || '')); }
function _msgImgUrls(m){
  /* 图片不是独立字段：贴纸/图片是正文里的 markdown，老附件走 splitContent。
     两条都要扒，否则量尺寸的量一批、渲染的渲染另一批，等于白量。 */
  var out = [], c = (m && m.content) || '', re = /!\[[^\]]*\]\(([^)\s]+)\)/g, mm;
  while((mm = re.exec(c))) { if(mm[1] && _imgSrcOk(mm[1])) out.push(chatImgPreviewSrc(mm[1])); }
  try{
    var p = splitContent(c);
    (p.images || []).forEach(function(u){ if(u && _imgSrcOk(u)) out.push(chatThumbSrc(u)); });
  }catch(e){}
  var seen = {}, uniq = [];
  out.forEach(function(u){ if(u && !seen[u]){ seen[u] = 1; uniq.push(u); } });
  return uniq;
}
/* 正文里的图片（不是头像、不是表情）把尺寸先写死：max-width 是 none 的说明它有自己的 CSS，
   一律不碰——头像 40px、表情 40px 都靠类名，给它们塞 220px 会把气泡撑爆。 */
function _applyImgSizing(root){
  if(!root || !root.querySelectorAll) return;
  var imgs = root.querySelectorAll('img');
  for(var i = 0; i < imgs.length; i++){
    var im = imgs[i];
    if(im.getAttribute('data-sized')) continue;
    var d = _dimFor(im.getAttribute('src') || '');
    if(!d) continue;
    var cs = window.getComputedStyle(im);
    if(!cs || cs.maxWidth === 'none') continue;
    var q = d.split('x');
    /* 容器宽度要现取：气泡在侧栏展开/窗口缩放时会变，写死就会漏出边界或压扁 */
    var host = im.parentElement, maxW = host ? host.clientWidth : 0;
    if(!maxW) maxW = Math.min(window.innerWidth - 80, 720);
    var fit = _fitDims(+q[0], +q[1], maxW, _imgViewportCap());
    if(!fit) continue;
    im.style.width = fit[0] + 'px'; im.style.height = fit[1] + 'px';
    im.style.aspectRatio = q[0] + ' / ' + q[1];
    /* 兜底：真被 max-* 卡到时用 contain 留白，绝不拉变形 */
    im.style.objectFit = 'contain';
    im.setAttribute('data-sized', '1');
  }
}
function _prefetchDims(urls, budget){
  return new Promise(function(res){
    var left = urls.length, done = false;
    var timer = setTimeout(fin, budget);
    function fin(){ if(done) return; done = true; clearTimeout(timer); res(); }
    urls.forEach(function(u){
      var im = new Image();
      im.onload = function(){ _rememberImgDim(u, im.naturalWidth, im.naturalHeight); if(--left <= 0) fin(); };
      im.onerror = function(){ if(--left <= 0) fin(); };
      im.src = u;
    });
  });
}
function imgStackHTML(imgs){
  if(!imgs || !imgs.length) return '';
  var list = imgs.map(chatImgSrc);
  var arg = esc(JSON.stringify(list));
  if(list.length === 1){
    return '<img src="'+DOM.escAttr(chatThumbSrc(imgs[0]))+'" data-full="'+DOM.escAttr(list[0])+'" alt="图片" loading="lazy" style="'+_imgSizing(chatThumbSrc(imgs[0]))+'max-width:220px;max-height:220px;border-radius:var(--radius-md);display:block;margin-top:6px;cursor:zoom-in;object-fit:cover" onclick="openImgLightbox(\''+arg+'\',0)">';
  }
  var n = Math.min(list.length, 5);
  var off = 9;
  var html = '<div class="img-stack" style="width:'+(150+(n-1)*off)+'px;height:'+(150+(n-1)*off)+'px" onclick="openImgLightbox(\''+arg+'\',0)" title="点击查看 '+list.length+' 张图片">';
  for(var i=0;i<n;i++){
    html += '<img class="img-stack-item" src="'+DOM.escAttr(chatThumbSrc(imgs[i]))+'" data-full="'+DOM.escAttr(list[i])+'" alt="图片'+(i+1)+'" loading="lazy" style="left:'+(i*off)+'px;top:'+(i*off)+'px;z-index:'+(i+1)+'">';
  }
  /* 2026-11-18（用户手机实测「对话视图格式很怪」）：这张角标原来写成
     left:(n-1)*9+156px —— 容器总宽就是 150+(n-1)*9，156 已经越过右边界，
     整个「2 张 ▸」被甩到气泡外面，手机上一眼就是「一个孤零零的标签贴着气泡」。
     改成压在最后一张图右下角（容器内部），不再溢出。 */
  html += '<span style="position:absolute;right:6px;bottom:6px;font-size:11px;color:#fff;background:rgba(0,0,0,.55);border-radius:12px;padding:2px 9px;font-weight:600;z-index:'+(n+1)+';pointer-events:none">'+list.length+' 张 ▸</span></div>';
  return html;
}
function openImgLightbox(jsonList, idx){
  var arr = [];
  try { arr = JSON.parse(jsonList); } catch(e){ return; }
  if(!arr.length) return;
  _lbImgs = arr;
  _lbIdx = Math.max(0, Math.min(idx||0, arr.length-1));
  renderImgLightbox();
}
function renderImgLightbox(){
  var o = document.getElementById('imgLightbox');
  if(!o){
    o = document.createElement('div');
    o.id = 'imgLightbox';
    o.innerHTML = '<div class="lb-bg" onclick="closeImgLightbox()"></div>' +
      '<button class="lb-btn lb-close" onclick="closeImgLightbox()" title="关闭 (Esc)">✕</button>' +
      '<button class="lb-btn lb-prev" onclick="imgLbNav(-1)" title="上一张 (←)">‹</button>' +
      '<button class="lb-btn lb-next" onclick="imgLbNav(1)" title="下一张 (→)">›</button>' +
      '<div class="lb-count"></div>' +
      '<img class="lb-img" alt="大图预览">';
    document.body.appendChild(o);
  }
  o.querySelector('.lb-img').src = _lbImgs[_lbIdx];
  o.querySelector('.lb-count').textContent = (_lbIdx+1) + ' / ' + _lbImgs.length;
  o.style.display = 'flex';
  // 预载相邻图片，翻页不闪烁
  [1,-1].forEach(function(d){
    var i = _lbIdx + d;
    if(i>=0 && i<_lbImgs.length){ var im = new Image(); im.src = _lbImgs[i]; }
  });
}
function imgLbNav(d){
  if(!_lbImgs.length) return;
  _lbIdx = (_lbIdx + d + _lbImgs.length) % _lbImgs.length;
  renderImgLightbox();
}
function closeImgLightbox(){
  var o = document.getElementById('imgLightbox');
  if(o) o.style.display = 'none';
}
/* 消息内 Markdown 图片点击放大：复用 imgLightbox，同一条消息里的图可左右翻 */
document.addEventListener('click', function(e){
  var t = e.target;
  if(!t || t.tagName !== 'IMG') return;
  var bubble = t.closest && t.closest('.msg-bubble');
  if(!bubble) return;
  var imgs = Array.prototype.slice.call(bubble.querySelectorAll('img'));
  if(!imgs.length) return;
  var srcs = imgs.map(function(im){ return im.getAttribute('data-full') || im.getAttribute('src'); });
  var idx = imgs.indexOf(t);
  openImgLightbox(JSON.stringify(srcs), idx < 0 ? 0 : idx);
});
document.addEventListener('keydown', function(e){
  var o = document.getElementById('imgLightbox');
  if(!o || o.style.display==='none') return;
  if(e.key==='Escape') closeImgLightbox();
  else if(e.key==='ArrowLeft'||e.key==='ArrowUp') imgLbNav(-1);
  else if(e.key==='ArrowRight'||e.key==='ArrowDown') imgLbNav(1);
});

/* 工具调用映射（对齐 Hermes 消息网关规范：terminal=💻 / web=🔍 / execute_code=🐍 等） */
var TOOL_EMOJI = {
  terminal: '💻', execute_code: '🐍', run_code: '🐍',
  read_file: '📄', write_file: '📝', edit_file: '✏️',
  search_files: '🔎', web: '🔍', web_search: '🔍', web_extract: '📄',
  delegate_task: '🤖', delegation: '🤖', session_search: '💬',
  browser: '🌐', image_gen: '🎨', file_ops: '📂', memory: '🧠',
  shell: '💻', bash: '💻', cmd: '💻',
};
/* 工具中文名：唯一一份在 js/shared/tool-names.js（2026-12-01），这里不再自建表。
   以前这张表只有 15 条，和 toolcard.js 的 50 条、服务端 7 条三份并存。 */
var TOOL_NAME_ZH = (typeof window !== 'undefined' && window.TOOL_NAME_ZH) || {};
/* 工具类型 → 生成状态条（图标 mode / 文案）映射：对齐 hermes 0.20 全部内置工具
 * 规则按顺序匹配，先具体后宽泛；未知工具回退「正在调用 XX…」 */
var GEN_TOOL_STATES = [
  { re: /delegate_task|delegation|agent/i,            icon: 'agent',  text: '正在调用 Agent…' },
  { re: /execute_code|run_code|terminal|shell|bash|cmd|patch|python|jupyter|process|close_terminal|read_terminal|computer_use/i, icon: 'writing', text: '正在写代码…' },
  { re: /image_generate|image_gen/i,                  icon: 'image',  text: '正在生成图片…' },
  { re: /video_generate|video_edit|video_extend|flux/i, icon: 'video', text: '正在生成视频…' },
  { re: /vision_analyze|video_analyze|text_to_speech|tts|transcrib/i, icon: 'media', text: '正在处理媒体…' },
  { re: /web_search|^web$|search_files|session_search|search/i, icon: 'search', text: '正在搜索…' },
  { re: /web_extract|read_file|read_extract/i,        icon: 'extract', text: '正在读取内容…' },
  { re: /browser/i,                                   icon: 'browse', text: '正在浏览网页…' },
  { re: /write_file|edit_file|file_ops|file/i,        icon: 'file',   text: '正在处理文件…' },
  { re: /memory/i,                                    icon: 'memory', text: '正在读写记忆…' },
  { re: /skill/i,                                     icon: 'skill',  text: '正在调用技能…' },
  { re: /cronjob|todo|kanban/i,                       icon: 'task',   text: '正在处理任务…' },
  { re: /^ha_/i,                                      icon: 'home',   text: '正在控制设备…' },
  { re: /clarify/i,                                   icon: 'ask',    text: '正在向你确认…' },
  { re: /feishu|discord|react_to_message|send_message|remove_reaction|yuanbao|^yb_/i, icon: 'chat', text: '正在处理消息…' },
];
function genToolState(tool){
  var t = String(tool || '');
  for(var i=0;i<GEN_TOOL_STATES.length;i++){
    var m = GEN_TOOL_STATES[i];
    if(m.re.test(t)) return m;
  }
  return { icon:'tool', text:'正在调用 '+(TOOL_NAME_ZH[tool] || (window.ToolCard && ToolCard.nameOf ? ToolCard.nameOf(tool) : '') || tool || '工具')+'…' };
}
function isToolDone(status){
  return status==='done'||status==='completed'||status==='finish'||status==='finished';
}

/* ── 折叠门面（2026-11-13 第 39 条）：真实实现已迁到 js/chat/toolcard.js
   ────────────────────────────────────────────────────────────────────────
   旧版在这里维护「盒子开着没 / 每张卡开着没」的一套私有状态，另在 document 上
   挂 capture 监听、durable 侧再存一份，一次点击被两次翻转抵掉 —— 用户实测
   「展开要点两下才能关闭」「三角小」。现在开合交给浏览器原生 <details>，
   这里只留旧调用点（compose.js / panel-durable.js）还能用的门面。 */
var ToolUI = (function(){
  function paint(box){ if(window.ToolCard) ToolCard.paint(box); }
  function paintAll(root){ if(window.ToolCard && root) ToolCard.paint(root); }
  function toggleBox(box){ if(box) box.open = !box.open; }
  function toggleCard(head){
    var box = head && head.parentNode;
    if(box && box.tagName==='DETAILS') box.open = !box.open;
  }
  function forget(){}
  function defaultClosed(box){
    if(!box || !window.ToolCard) return;
    var k = box.getAttribute && box.getAttribute('data-box');
    if(k && ToolCard.state.box[k]===undefined) box.open = false;
  }
  return { paint:paint, paintAll:paintAll, toggleBox:toggleBox, toggleCard:toggleCard, forget:forget, defaultClosed:defaultClosed };
})();
window.ToolUI = ToolUI;

function toolCardHTML(tp, hist){
  /* 2026-11-13 第 39 条：markup 全部迁到 js/chat/toolcard.js（原生 <details>），
     这里只做转发，「历史」与「流式」从此共用一份实现。 */
  return (window.ToolCard ? ToolCard.cardHTML(tp, hist) : '');
}
function toolCallsHTML(tools, hist, turn, boxId){
  if(!tools || !tools.length) return '';
  if(window.ToolCard && ToolCard.cfg().hidden) return '';   // 设置：隐藏工具调用区
  return (window.ToolCard ? ToolCard.groupHTML(tools, hist, boxId||null, turn) : '');
}
function toggleToolCalls(box){ if(window.ToolUI) ToolUI.toggleBox(box); }
/* 单张工具卡的开关（2026-11-13 重写）
   以前这里既写 class 又写 data-user-collapse，body 上还有一个 capture 监听也在写，
   durable 侧再存一份 open Set —— 三处各记一份，谁后写谁赢。
   现在只调 ToolUI：状态挂在盒子上，paint 是唯一出口。 */
function toolHeadToggle(head){ if(window.ToolUI) ToolUI.toggleCard(head); }
window.toolHeadToggle = toolHeadToggle;
/* 回到底部按钮（Issue #10） */
function copyMsg(btn){
  var msg = btn.closest('.msg');
  if(!msg) return;
  var text = msg.getAttribute('data-content') || msg.textContent || '';
  text = text.replace(/&#10;/g,'\n').replace(/&quot;/g,'"').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/<br\s*\/?>/gi,'\n');
  function done(){ var old=btn.innerHTML; btn.innerHTML='✓'; setTimeout(function(){ btn.innerHTML=old; }, 1200); }
  if(navigator.clipboard && navigator.clipboard.writeText){
    navigator.clipboard.writeText(text).then(done).catch(function(){
      try{ var ta=document.createElement('textarea'); ta.value=text; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); document.body.removeChild(ta); done(); }catch(e){}
    });
  } else {
    try{ var ta=document.createElement('textarea'); ta.value=text; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); document.body.removeChild(ta); done(); }catch(e){}
  }
}

/* ── 选中气泡文字 → 悬浮复制按钮（2026-11-27）──
   只对 .msg 气泡内的文本选区生效；选区末尾下方弹出按钮，点击复制选中文字到剪贴板。 */
function _copyTextToClipboard(text, done){
  if(navigator.clipboard && navigator.clipboard.writeText){
    navigator.clipboard.writeText(text).then(done).catch(function(){ _execCopyFallback(text, done); });
  } else {
    _execCopyFallback(text, done);
  }
}
function _execCopyFallback(text, done){
  try{
    var ta=document.createElement('textarea'); ta.value=text;
    ta.style.position='fixed'; ta.style.left='-9999px';
    document.body.appendChild(ta); ta.select();
    document.execCommand('copy'); document.body.removeChild(ta);
    done();
  }catch(e){ done(); }
}
var _selCopyBtn = null;
var _selCopyText = '';
function _hideSelCopy(){ if(_selCopyBtn){ _selCopyBtn.remove(); _selCopyBtn = null; } }
function _selCopyTarget(){
  var sel = window.getSelection();
  if(!sel || sel.isCollapsed || !sel.rangeCount) return null;
  var text = sel.toString();
  if(!text || !text.trim()) return null;
  var range = sel.getRangeAt(0);
  var node = range.commonAncestorContainer;
  var el = (node.nodeType === 1) ? node : node.parentElement;
  if(!el || !el.closest) return null;
  var msg = el.closest('.msg');
  if(!msg) return null;
  return { sel:sel, text:text, range:range, msg:msg };
}
function _showSelCopy(){
  var hit = _selCopyTarget();
  if(!hit){ _hideSelCopy(); return; }
  var endRange = hit.range.cloneRange();
  endRange.collapse(false);
  var rect = endRange.getBoundingClientRect();
  if(!rect || (rect.left===0 && rect.top===0 && rect.right===0 && rect.bottom===0)){ _hideSelCopy(); return; }
  if(!_selCopyBtn){
    _selCopyBtn = document.createElement('button');
    _selCopyBtn.type = 'button';
    _selCopyBtn.className = 'sel-copy-btn';
    _selCopyBtn.innerHTML = '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>复制';
    /* mousedown 时选区还在（preventDefault 拦住焦点转移、保住这一刻的选区），先把文字存成快照；
       mouseup 时浏览器照样清选区（preventDefault 只拦 mousedown 那一拍），click 里再读 getSelection 就空了
       —— 所以复制必须用 mousedown 存的快照，不能临时读。 */
    _selCopyBtn.addEventListener('mousedown', function(e){
      e.preventDefault(); e.stopPropagation();
      _selCopyText = (window.getSelection() || {}).toString() || '';
    });
    /* mouseup 也要 stopPropagation：否则冒泡到 document 的 mouseup 监听，_showSelCopy 一看选区已空
       （mouseup 时浏览器已清掉选区）就把按钮删了，click 还没轮到就没了。 */
    _selCopyBtn.addEventListener('mouseup', function(e){ e.stopPropagation(); });
    _selCopyBtn.addEventListener('click', function(e){
      e.preventDefault(); e.stopPropagation();
      var t = _selCopyText || (window.getSelection() || {}).toString() || '';
      var btn = _selCopyBtn;
      _copyTextToClipboard(t, function(){
        if(btn){ btn.innerHTML = '✓ 已复制'; setTimeout(_hideSelCopy, 800); }
      });
      var s = window.getSelection();
      if(s) s.removeAllRanges();
    });
    document.body.appendChild(_selCopyBtn);
  }
  var bw = _selCopyBtn.offsetWidth || 60;
  var left = rect.left + rect.width/2 - bw/2;
  var top = rect.bottom + 8;
  var vw = window.innerWidth;
  if(left < 8) left = 8;
  if(left + bw > vw - 8) left = vw - bw - 8;
  _selCopyBtn.style.left = left + 'px';
  _selCopyBtn.style.top = top + 'px';
  _selCopyBtn.style.display = 'inline-flex';
}
document.addEventListener('mouseup', function(){ setTimeout(_showSelCopy, 0); });
document.addEventListener('keyup', function(e){ if(e.shiftKey) setTimeout(_showSelCopy, 0); });
document.addEventListener('mousedown', function(e){
  if(_selCopyBtn && !_selCopyBtn.contains(e.target)) _hideSelCopy();
});
window.addEventListener('scroll', _hideSelCopy, true);

/* ── 滚动跟随：唯一判据「现在是不是贴着底部」（2026-11-13 第 39 条整体重写）
   ─────────────────────────────────────────────────────────────────────────
   用户原话：只有滚动到底部才触发自动跟随；消息已经停止、没有变化，不该自己跳。

   旧实现违反这条：它维护 inputAt 时间窗、downSince 像素阈值、suppressUntil 抑制窗口，
   还在 MutationObserver 里监听 class/style 变化 —— 于是「点开一张工具卡」这种不改文字、
   只改属性的动作也会触发 followChatBottom()，画面被拽到底部，用户看到的就是
   「消息明明静止，自己往下跳」。

   新逻辑只有一条式子：
     _follow ← 用户最后一次滚动之后，是否还有 ≤8px 就到底
     内容长高时 _follow 为真才跟，否则一个像素都不动；属性变化一律不跟。
   scroll 事件每次都按几何位置重算 _follow，所以程序自己拉到底部不会误判成「用户意图」：
   拉完就在底部 → _follow 自然还是 true。没有必要再设抑制窗口。 */
var _follow = true;
var _chatScroll = { body:null, lastTop:0, frame:0 };
function autoScrollActive(){ return _follow; }
function chatAtBottom(body){ return body.scrollHeight - body.clientHeight - body.scrollTop <= 24; }
function hideScrollBtn(){ var b=document.getElementById('chatJumpBottom'); if(b) b.hidden=true; }
function positionChatJump(){
  var body=_chatScroll.body, button=document.getElementById('chatJumpBottom');
  if(!body || !button) return;
  /* 2026-11-16：输入框是浮层，按钮原来按 body 底边 -52 定位就正好压在输入框底下了。
     往上再让一个输入框高度，落在消息区可见底部之上。 */
  /* 52 是按钮离消息区底边的距离；再往上让 8px，别跟浮起的输入框贴成 0 间隙（实测正好贴住）。 */
  button.style.top=(body.offsetTop + body.clientHeight - 60 - composerH())+'px';
}
function showScrollBtn(){
  var body=_chatScroll.body, b=document.getElementById('chatJumpBottom');
  if(!body || !b) return;
  positionChatJump(); b.hidden=false;
}
/* 手指在屏幕上时，任何自动贴底都停手（2026-11-20 第三次校准）。
   真机抓包里 chatBody 在高度完全不变的一段里 ±400px 来回摆，页面上别的容器一动不动 ——
   这个形状是「iOS 回弹 + 我们贴底」在抢同一个滚动条：在底部继续上滑时 iOS 先给出
   scrollTop > max 的回弹值，`scrollHeight-clientHeight-scrollTop` 仍 ≤8 → _follow 又变 true
   → 下一帧被拉回底部 → 手指再拽上去，来回一次就是一屏闪动。
   桌面无头浏览器没有回弹，所以复现不出来，只能按形状定规矩：用户手在动，就不许自动滚。 */
var _touchActive = false, _touchUntil = 0, _lastScrollAt = 0;
var _blockedWrites = [];   /* 手指在屏上时被闸掉的滚动写入，随探针回传 */
function userBusy(){
  return _touchActive || (Date.now() < _touchUntil);
}
function followChatBottom(force){
  var body=document.getElementById('chatBody');
  /* force=true 是「重绘归位」专用：body.innerHTML=... 那一刻容器高度归零，
     浏览器把 scrollTop 钳到 0，这不是用户在滚，是我们在搬 DOM。
     这时如果因为 userBusy()（手指刚离开 400ms 内）直接 return，就等于把用户
     扔在顶部不管了 —— 之后 endTouch 里 chatAtBottom 又是 false，_follow 被打死，
     于是永久停在最上面。所以这一路必须允许越过 userBusy，把位置补回来。
     用户真在滚的时候不会有 innerHTML 整片重写，所以这个口子不会被手指抢滚动。 */
  if(!body || !_follow) return;
  if(!force && userBusy()) return;
  /* 【2026-12-03 修「切会话后往上滚被拽回底部，4 秒后才能自由滚」】
     真机 + headless 取证（tabs.js 内置 scrollTop 闸门记录）：切会话后 0.7s 内容渲染出来，
     这时用户已经往上滚到 1057，rAF 的 scheduleChatFollow → followChatBottom 直接
     `scrollTop = scrollHeight`（12118）把人拽回底部；紧接着 _pin 每 120ms 再钉一次，
     连写 3 秒 —— 手感就是「4 秒内滚不动」。
     _follow 为 true 是切换时主动设的，只说明「进去时在底部」，不能证明「用户现在还想贴底」。
     判据改用位置：当前值已经不等于我们自己上次钉的值，就是用户在滚，放手。 */
  if(!force && _pinTop!==null && Math.abs(body.scrollTop-_pinTop)>2) return;
  body.scrollTop=body.scrollHeight;
  _chatScroll.lastTop=body.scrollTop;
  hideScrollBtn();
}
var _settleUntil = 0, _settleT = null;
/* 【2026-12-02】整片重绘（innerHTML=）会让容器高度瞬间归零、scrollTop 被钳到 0。
   记一下「刚刚搬过 DOM」，供 endTouch 判断这次的位移是谁造成的。 */
var _reshapedAt = 0;
function _markReshaped(){ _reshapedAt = Date.now(); }
function _reshapedRecently(){ return Date.now() - _reshapedAt < 5000; }
/* 【2026-12-03】重绘/切会话后的「沉降钉底」最后一次写下的位置。
   后面所有自动贴底（followChatBottom 非 force、_settleFollow、rAF 跟随）都拿它当凭据：
   当前位置已经不等于我们自己钉的那个值 → 用户滚走了，谁都不许再把他拽回底部。 */
var _pinTop = null;
function _pinState(){ _pinTop = document.getElementById('chatBody') ? document.getElementById('chatBody').scrollTop : null; }

/* ── clarify 卡片的会话归属（2026-12-03 主人四条要求）
 *
 * 病根：卡片以前是「append 到当前显示的 chatBody」，而 chatBody 是整片重绘的
 * （innerHTML = newHtml），一重绘卡片就没了，只能等 4 秒轮询补回来 ——
 * 看起来就是「选完之后停在会话面板上」「切个会话它跑到别的会话里」。
 *
 * 治法：卡片放进「它自己会话」的 HTML 缓存 _chatHTML[sid] 里（带 data-pos 记位置），
 * 重绘时由 msgHTML 之后的注入步骤原样搬回来。这样：
 *   ① 归属会话 —— 存在哪个 sid 的缓存里就是谁的，切会话各看各的；
 *   ② 一气泡多卡 —— 每个卡按自己的 clarify_id 存，互不覆盖；
 *   ③ 答完 —— 卡片自己变成静态记录（panel-clarify.js finishCard），缓存跟着更新。
 * 时间顺序：data-pos="flow" 跟在最后一条消息后面（来的时候正流着），
 *           data-pos="history" 来自已存消息，也接在末尾（它本来就是历史的一部分）。
 */
window.pwChatDomCache = function (sid) { return _clarifyBuffers[sid] || null; };
/* 会话还没挂过缓存时也要能拿到（拿到就是空容器，卡片先存进去，切过去由 _clarifyJoin 带出来）。
   没有这个入口，没打开的会话推来的卡片会被直接丢掉——等于「卡不属于它的会话」。 */
window.pwChatDomCacheEnsure = function (sid) { return sid ? _clarifyBuffer(sid) : null; };

var _clarifyBuffers = {};
var _clarifyOriginal = new WeakMap();
function _clarifyBuffer(sid) {
  if (!_clarifyBuffers[sid]) {
    var d = document.createElement('div');
    d.setAttribute('data-clarify-host', sid);
    _clarifyBuffers[sid] = d;
  }
  return _clarifyBuffers[sid];
}

/* 重绘 / 快照回写都要走这里。两条不可违反的规矩：
   ① 缓冲区只存副本（cloneNode），绝不把屏幕上的节点搬走 —— 搬走等于当场把卡片从屏幕上抹掉；
   ② 返回的 HTML 里剔掉卡片本身，卡片只活在缓冲区这一份，否则「HTML 一份 + 缓冲区一份」切回来就成两张。 */
function _clarifyCapture(sid, body) {
  /* body 没传时必须先确认「这一屏就是这个会话」，否则会把当前屏幕的卡片拍进别人的缓存
     —— 那是 2026-12-03 探针实测到的串会话根因（capture(sidA, null) 把 B 的卡写进了 A）。 */
  if (!body) {
    if (!sid || sid !== currentSession) return '';
    body = document.getElementById('chatBody');
  }
  if (!body) return '';
  var buf = _clarifyBuffer(sid);
  /* 2026-12-04 主人：「刷新页面选择再提交，提交按钮就用不了了」。
     真凶：这里原来查的是 `.pw-clarify`，而组内的每一道题也是 `.pw-clarify.pwc-q`——
     于是**整组的子题目被逐个当成独立卡片 clone 进缓冲区**，
     组容器本身反而没存。缓冲区里攒了一堆高度 0 的孤儿题卡，
     下次切回来把它们贴出来的是孤儿、不是组 → 提交按钮当然点不了。

     修：同时收「组容器」和「顶层单卡」，且**排除组内的 .pwc-q**（它们是组的一部分，不单独存）。 */
  var _topCards = body.querySelectorAll('.pw-clarify-group, .pw-clarify:not(.pwc-q)');
  Array.prototype.slice.call(_topCards).forEach(function (c) {
    var id = c.getAttribute('data-clarify-id') || '';
    var isGroup = c.classList.contains('pw-clarify-group');
    var sel = isGroup
      ? '.pw-clarify-group[data-clarify-id="' + id + '"]'
      : '.pw-clarify[data-clarify-id="' + id + '"]:not(.pwc-q)';
    var ex = id ? buf.querySelector(sel) : null;
    var copy = c.cloneNode(true);
    _clarifyOriginal.set(copy, c);
    copy.hidden = false;
    if (ex) buf.replaceChild(copy, ex); else buf.appendChild(copy);
  });
  var holder = document.createElement('div');
  holder.innerHTML = body.innerHTML;
  /* 拼 HTML 时把卡片整块剔掉（组容器 + 顶层单卡），卡片只活在缓冲区那一份 */
  Array.prototype.slice.call(holder.querySelectorAll('.pw-clarify-group, .pw-clarify:not(.pwc-q)')).forEach(function (c) {
    c.parentNode && c.parentNode.removeChild(c);
  });
  /* 兜底：万一还有漏网的 pwc-q（脱离了组的散装题卡），一并清掉 */
  Array.prototype.slice.call(holder.querySelectorAll('.pw-clarify.pwc-q')).forEach(function (c) {
    c.parentNode && c.parentNode.removeChild(c);
  });
  return holder.innerHTML;
}
window.pwClarifyCapture = _clarifyCapture;
/* 2026-12-06：验收脚本要能独立驱动「缓存复原」这条路径（刷新/切会话时卡片复活就是它）。
   不暴露的话只能靠 pwClarifyAsk 造卡，测不到 _placeClarifyCard 的兜底，
   变异测试实测会漏（改坏代码仍然全绿）。只读入口，不改变任何行为。 */
window._clarifyJoinForTest = _clarifyJoin;

/* 把一个会话的 HTML 拆成「消息段 + 卡片段」，卡片段按 data-pos 插回去 */
function _clarifySplit(html) {
  var holder = document.createElement('div');
  holder.innerHTML = html || '';
  var cards = [];
  holder.querySelectorAll('.pw-clarify').forEach(function (c) {
    var pos = c.getAttribute('data-pos') || 'flow';
    cards.push({ el: c, pos: pos });
    c.parentNode && c.parentNode.removeChild(c);
  });
  return { msgs: holder.innerHTML, cards: cards };
}
function _placeClarifyCard(holder, card) {
  var requestId = card.dataset.clarifyRequestId;
  if (requestId) {
    var owner = holder.querySelector('.msg.assistant[data-request-id="' + CSS.escape(requestId) + '"]');
    if (!owner) return false;
    if (card.parentNode !== owner) owner.insertBefore(card, owner.querySelector(':scope > .msg-meta'));
    return true;
  }
  var idx = card.getAttribute('data-msg');
  if (idx !== null && idx !== '') {
    var msgs = holder.querySelectorAll('.msg');
    var host = msgs[parseInt(idx, 10)];
    if (host) {
      var meta = host.querySelector(':scope > .msg-meta');
      if (meta) { host.insertBefore(card, meta); return true; }
      host.appendChild(card);
      return true;
    }
  }
  /* 2026-12-06 主人：「点了提交没有用」。
     根因：历史卡片没有 data-msg（旧版本存进缓存时还没这个字段），
     这里返回 false 后调用方把卡片 append 到容器末尾 —— 长会话里被推到
     三万像素以外（实测 y=40531、docH=1150），看不见也点不到，
     但倒计时还在走，用户以为「卡在那儿了」。
     现在兜底锚定到容器里最后一条 .msg，至少和对话在同一屏、能点到。 */
  var lastMsgs = holder.querySelectorAll('.msg.assistant, .msg.ai');
  var last = lastMsgs[lastMsgs.length - 1];
  if (last) {
    var lastMeta = last.querySelector(':scope > .msg-meta');
    if (lastMeta) { last.insertBefore(card, lastMeta); return true; }
    last.appendChild(card);
    return true;
  }
  return false;
}

function _restoreClarifyBody(body, sid, html) {
  body.innerHTML = html;
  window.pwClarifyMountPending(body, sid);
}

window.pwClarifyMountPending = function (body, sid) {
  if (!_clarifyBuffers[sid]) return;
  Array.from(_clarifyBuffer(sid).children).forEach(function (cached) {
    var card = _clarifyOriginal.get(cached) || cached;
    var id = card.getAttribute('data-clarify-id');
    if (!id || window.pwClarifyIsAnswered?.(id)) return;
    if (body.contains(card) && !card.dataset.clarifyRequestId) return;
    if (_placeClarifyCard(body, card) && card === cached) {
      var marker = card.cloneNode(true);
      _clarifyOriginal.set(marker, card);
      _clarifyBuffer(sid).appendChild(marker);
    }
  });
};

function _clarifyJoin(sid, html) {
  var buf = _clarifyBuffer(sid);
  if (!buf.children.length) return html;
  var holder = document.createElement('div');
  holder.innerHTML = html || '';
  /* 传进来的 HTML 里万一已经带了卡片，先剔掉，保证同一个 clarify_id 只出现一次。
     2026-12-04：组容器也要剔（原来只剔 .pw-clarify，组会重复贴出两份）。 */
  Array.prototype.slice.call(holder.querySelectorAll('.pw-clarify-group, .pw-clarify:not(.pwc-q)')).forEach(function (c) {
    c.parentNode && c.parentNode.removeChild(c);
  });
  Array.prototype.slice.call(holder.querySelectorAll('.pw-clarify.pwc-q')).forEach(function (c) {
    c.parentNode && c.parentNode.removeChild(c);
  });
  Array.prototype.slice.call(buf.children).forEach(function (c) {
    var clone = c.cloneNode(true);
    try { if (_placeClarifyCard(holder, clone)) return; } catch (e) { }
    holder.appendChild(clone);
  });
  return holder.innerHTML;
}

/* 卡片内容变了（插入 / 答完）→ 把当前显示的会话重算一遍缓存 */
window.pwClarifySnapshot = function (sid) {
  var body = document.getElementById('chatBody');
  if (!body) return;
  /* 以「屏幕上现在是哪个会话」为准：currentSession 可能还没同步到位，
     而按传入 sid 硬拍会把这一屏的卡片写进别人的缓存（串会话就是这么来的）。 */
  var shown = body.getAttribute('data-sid');
  /* 2026-12-03 白屏 bug：答卡片后 finishCard 会带上卡片自己的会话 id，
     此时 body 还没挂 data-sid（新会话首条消息、或 DOM 重绘后属性被清掉），
     旧代码直接 return —— 缓存里还是「没答完」的表单版，下一次重绘把它贴回来，
     屏幕上就只剩一张空卡。属性缺失时退回用传入 sid 兜底。 */
  if (!shown) shown = sid || currentSession || '';
  if (!shown) return;
  if (sid && shown !== sid) return;
  /* 2026-12-03 严重 bug（选完 chat-body 全空）：
     这里原来直接 _chatHTML[shown] = _clarifyCapture(...)。而 capture 在「缓存里只有卡片、
     消息还在加载」时会拿 body.innerHTML 拼串——只要那一瞬间 body 是空的/只有一张卡，
     就把 _chatHTML[shown] 写成空串，之后每次「切回会话 / 轮询重绘」都按这个空串重建，
     整屏消息就永久没了（刷新才回来，因为刷新会丢弃内存缓存重新拉）。 */
  var _hasMsg = !!body.querySelector('.msg');
  if (!_hasMsg) {
    /* 这一屏没有消息（正文还在加载 / 已经被清空）：只更新卡片缓冲区，
       绝不写 _chatHTML —— 否则一行空串就把整个会话的正文缓存抹了，切回来就是全空。 */
    return;
  }
  _chatHTML[shown] = _clarifyCapture(shown, body);
};

/* 2026-12-03：切走之前先把这一屏的 DOM 连同卡片拍进快照，
   否则「卡片在会话 A、切到 B 再切回 A」时 A 的缓存里没有卡片，看着像它跑到了 B。
   openTab 在切换前调一次（幂等，切的就是当前会话时无副作用）。 */
window.pwClarifyFreezeAll = function () {
  try {
    var body = document.getElementById('chatBody');
    var sid = currentSession || (body && body.getAttribute('data-sid'));
    if (sid) window.pwClarifySnapshot(sid);
  } catch (e) {}
};

/* 供 panel-clarify 判断「这个会话现在是不是开着」用。_openTabs 是文件级 var，
   不是 window 属性，跨文件读不到，所以在这里开一个只读入口。 */
window._getOpenTabs = function () { return _openTabs || []; };
window._setOpenTabsForProbe = function (a) { if (Array.isArray(a)) _openTabs = a; };
function _settleFollow(){
  clearTimeout(_settleT);
  /* 沉降期（重绘后图片一张张解码把高度撑开）这一次贴底同样不能受 userBusy 限制：
     它对应的场景是我们自己刚搬完 DOM，不是用户在滚。 */
  _settleT = setTimeout(function(){
    if(!_follow) return;
    var _b=document.getElementById('chatBody');
    if(!_b) return;
    /* 【2026-12-03】用户已经滚走（当前值 ≠ 我们钉的值）就别再把他拽回底部 */
    if(_pinTop!==null && Math.abs(_b.scrollTop-_pinTop)>2) return;
    followChatBottom(true);
    _pinState();
  }, 260);
}
function scheduleChatFollow(){
  if(_chatScroll.frame) return;
  _chatScroll.frame=requestAnimationFrame(function(){
    _chatScroll.frame=0;
    positionChatJump();
    followChatBottom();
    _pinState();
  });
}
function scrollChatToBottom(){
  _follow=true;
  followChatBottom();
}
function pauseChatFollow(){ _follow=false; }
function initChatScroll(){
  var body=document.getElementById('chatBody');
  if(!body || _chatScroll.body===body) return;
  _chatScroll.body=body;
  _chatScroll.lastTop=body.scrollTop;
  _follow=chatAtBottom(body);
  try{ body.style.overflowAnchor = _follow ? 'none' : 'auto'; }catch(e){}
  /* 唯一的「用户意图」来源：主容器自己的 scroll 事件。内层滚动（工具结果、代码块）
     的 scroll 不会冒泡到 body 的 target 判定里，因此天然不影响跟随。 */
  body.addEventListener('touchstart',function(){
    _touchActive=true; _touchUntil=Date.now()+1200;
    body.style.overflowAnchor='none';   /* 手指按着的时候也不许浏览器自己补偿位置 */
  },{passive:true});
  /* 手指在屏上时，谁都不许改滚动位置（2026-11-20 第五次校准）。
     前四轮都在改「改成什么位置」，用户那句一直是「我手指放在那里他都往上跳」——
     说明问题不是落点算得对不对，而是根本不该动。这里在 chatBody 上装一道闸：
     _touchActive 期间任何 scrollTop/scrollTo/scrollBy/scrollIntoView 一律丢弃并记账，
     账本挂在 window.__scrollBlocked，随真机探针一起回传，下次复现就能指名谁想动它。 */
  (function installScrollWriteGate(){
    var _b=document.getElementById('chatBody');
    if(!_b || _b.__writeGate) return;
    _b.__writeGate=true;
    /* scrollTop 定义在 Element.prototype 上，不是 HTMLDivElement.prototype ——
       只查一层原型拿不到描述符，闸门会静默不装（实测第一次就是这么白装的）。 */
    var _d=null,_p=Object.getPrototypeOf(_b);
    while(_p && !_d){ _d=Object.getOwnPropertyDescriptor(_p,'scrollTop'); _p=Object.getPrototypeOf(_p); }
    if(!_d || !_d.set){ window.__gateErr='no-scrollTop-descriptor'; return; }
    function note(api,to,cur){
      try{
        var st=''; try{ throw new Error('x'); }catch(e){ st=((e.stack||'').split('\n')[2]||'').trim(); }
        if(_blockedWrites.length>=20) _blockedWrites.shift();
        _blockedWrites.push({api:api,to:Math.round(to||0),cur:Math.round(cur||0),at:Date.now(),st:st.slice(0,150)});
        window.__scrollBlocked=_blockedWrites;
      }catch(e){}
    }
    Object.defineProperty(_b,'scrollTop',{
      configurable:true, enumerable:true,
      get:function(){ return _d.get.call(_b); },
      set:function(v){
        var cur=_d.get.call(_b);
        if(_touchActive && Math.abs(v-cur)>2){ note('scrollTop',v,cur); return; }
        _d.set.call(_b,v);
      }
    });
    ['scrollTo','scrollBy'].forEach(function(m){
      var orig=_b[m]&&_b[m].bind(_b); if(!orig) return;
      _b[m]=function(){
        if(_touchActive){ note(m,(arguments[1]!==undefined?arguments[1]:arguments[0]),_d.get.call(_b)); return; }
        return orig.apply(null,arguments);
      };
    });
    var sii=_b.scrollIntoView&&_b.scrollIntoView.bind(_b);
    if(sii) _b.scrollIntoView=function(){ if(_touchActive){ note('scrollIntoView',0,_d.get.call(_b)); return; } return sii.apply(null,arguments); };
  })();
  function endTouch(){
    _touchActive=false; _touchUntil=Date.now()+400;
    body.style.overflowAnchor = _follow ? 'none' : 'auto';
    /* 松手后确实停在底部 → 恢复自动跟随，不然流式回复再也不跟着走了 */
    /* 【2026-12-02】判据补一条：松手时如果离底部还很远，但「这一屏的位移是我们自己
       重绘钳出来的」（重绘中 _follow 一直为 true，scrollTop 被浏览器打到 0），
       也应当回到跟随。否则 _follow 被下面的 scroll 事件打死，用户永久停在顶部。
       真往上翻历史时 _follow 早就是 false，不会走到这一支。 */
    setTimeout(function(){
      if(_touchActive || !body) return;
      if(chatAtBottom(body)){ _follow=true; followChatBottom(true); return; }
      if(_follow && _reshapedRecently()){ followChatBottom(true); }
    },430);
  }
  body.addEventListener('touchend',endTouch,{passive:true});
  body.addEventListener('touchcancel',endTouch,{passive:true});
  body.addEventListener('scroll',function(e){
    if(e.target!==body) return;
    _chatScroll.lastTop=body.scrollTop;
    _lastScrollAt=Date.now();
    /* 滚到顶附近自动往前取一页（2026-11-20 窗口化）。取数中是 _winBusy 挡着，不会连发。 */
    if(body.scrollTop < 120 && (_winFrom[currentSession]||0) > 0) loadOlderMessages(currentSession);
    var at=chatAtBottom(body);
    /* 回弹期间不认「到底了」：手还在动的时候 at 会反复为 true，认了就是抢滚动。
       松手 400ms 后如果确实停在底部，下一次滚动/渲染自然会把它设回 true。 */
    /* 【2026-12-03 修「切会话后上滚被拽回底部」】这段豁免原本是「重绘后 5 秒内一律不重算
       _follow」，于是切会话（每次切换都 _markReshaped）后 5 秒里用户怎么往上滚，_follow
       都赖在 true 上，followChatBottom 每次 rAF 都往底部写 —— 手感就是滚不动。
       豁免只为挡「高度缩回撑开的假 scroll」，而那种 scroll 的位置与用户滚到的地方不同：
       只要本次 scroll 的位置不是我们自己钉的 _pinTop，就是人在滚，照常重算。 */
    if(_follow && !userBusy() && _reshapedRecently() && (_pinTop===null || Math.abs(body.scrollTop-_pinTop)<=2)){
      /* 只跳过 _follow 的重算，滚动锚定与按钮状态照旧维护 */
      body.style.overflowAnchor = 'none';
      hideScrollBtn(); _pushRead();
      return;
    }
    _follow = at && !userBusy();
    /* 2026-11-20 闪动根因：Safari 的滚动锚定（overflow-anchor 默认 auto）和我们的
       「贴底跟随」抢同一件事 —— 一张图解码出来把高度顶高 239px，锚定先把 scrollTop
       往回拽 239，下一帧我们又设回底部，来回拉几次就是用户说的「上下闪、闪七八秒」。
       贴底时关掉锚定，由我们独占；在读历史时（_follow=false）重新打开，让浏览器
       自己保住阅读位置，不用我们算。 */
    body.style.overflowAnchor = at ? 'none' : 'auto';
    if(at){ hideScrollBtn(); _pushRead(); } else showScrollBtn();
  },{passive:true});
  /* 只有「内容真的长出来」才跟：流式追加的文字、新挂上去的节点。
     展开一张工具卡改的是几何、不是内容，但 ResizeObserver 分不出来，
     于是你点开的那张卡被自己撑高的 199px 顶出视口 —— 你看到的「闪一下」就是它。
     （2026-11-13 第 41 条实测：贴底 scrollTop 2014 → 点开 → 2213，卡顶 -1670 → -1869。）
     所以 ResizeObserver 整个删掉，跟随只看 childList 的新增节点与 characterData。 */
  new MutationObserver(function(records){
    for(var i=0;i<records.length;i++){
      var r=records[i];
      if(r.type==='characterData'){ scheduleChatFollow(); return; }
      if(r.addedNodes && r.addedNodes.length){ scheduleChatFollow(); return; }
    }
  }).observe(body,{childList:true,subtree:true,characterData:true});
  /* 图片解码完就立刻贴底，不等下一帧：真机抓到的序列是「高度 +239 → 视口先上移 233
     → 再一帧一帧爬回底部」，每张图一次，16 张图正好闪七秒多。同步贴底能把这中间的
     位移压到同一帧里，看得见的高度变化只剩图片本身出现那一下。 */
  body.addEventListener('load',function(e){
    /* 189 张图各写一次 scrollTop 就是那条「图片解码完一档档往上跳」的阶梯（2026-11-20）。
       合并到一帧里只贴一次，中间过程根本不进屏。 */
    var t=e.target;
    if(!t || t.tagName!=='IMG'){ scheduleChatFollow(); return; }
    _rememberImgDim(t.currentSrc || t.src, t.naturalWidth, t.naturalHeight);
    /* 首屏沉降期：图一张张到、高度一档档长，这时候每来一张就贴一次底 = 连续往上抽。
       改成「安静 260ms 再贴一次」，整段加载只动最后那一下。 */
    if(!_follow) return;
    if(Date.now() < _settleUntil) _settleFollow();
    else scheduleChatFollow();
  },true);
  window.addEventListener('resize',scheduleChatFollow);
  /* 窗口/侧栏一变，已占好位的图要按新宽度重算，否则等比框会漏出边界（2026-11-20） */
  var _imgRsT = null;
  window.addEventListener('resize', function(){
    clearTimeout(_imgRsT);
    _imgRsT = setTimeout(function(){
      if(!body) return;
      var sized = body.querySelectorAll('img[data-sized]');
      for(var i=0;i<sized.length;i++){ sized[i].removeAttribute('data-sized'); sized[i].style.width=''; sized[i].style.height=''; }
      _applyImgSizing(body);
    }, 180);
  });
  scheduleChatFollow();
  watchComposerHeight();
}

/* ── 输入框让位（2026-11-16 用户第 42 条） ────────────────────────────
   原话：「现在最下面的气泡会被遮盖，滚动到最下方你看怎么处理一下多滚动一下，
           往上走点不要让输入框盖住气泡」。

   根因是布局：输入框改成绝对定位浮层之后就不吃文档流了，#chatBody 一路撑到
   容器底部，最后一条气泡正好落在浮层底下 —— 滚到底 = scrollTop 拉满，
   而可视区底部那 100 多像素被浮层占着，看上去就是「盖住了」。

   解法不是改滚动算法，是让消息区自己在底部留出这段高度：
   把输入框实测高度写进 --composer-h，CSS 用它算 #chatBody 的 padding-bottom。
   留白算在 scrollHeight 里，所以 scrollTop 拉满时最后一条气泡自然停在浮层上方，
   chatAtBottom() 的 8px 判据也依然成立（滚到底确实就是到底）。

   为什么要 ResizeObserver 而不是初始化量一次：textarea 随行数长高（上限 140px）、
   工具条展开收起、切会话时 chips 增减，高度都会变。量一次就是刻舟求剑。 */
function composerH(){
  var w=document.getElementById('chatComposer');
  return w ? (w.offsetHeight||0) : 0;
}
/* 取「输入框浮层里最靠上的可见块」。浮层 #composerOverlays 是附件条 + 能力 chip +
   技能 chip 的 flex 列，谁在最上面不固定（附件条只在有附件时才出现），所以只量
   chip 顶会让附件条压住最后一条气泡里的按钮（2026-11-18）。这里先取第一个有高度的
   子元素，没有再退回能力 chip / 技能 chip。 */
function firstComposerOverlay(){
  var ov=document.getElementById('composerOverlays');
  if(ov){
    for(var i=0;i<ov.children.length;i++){ if(ov.children[i].offsetHeight) return ov.children[i]; }
  }
  var chips=document.getElementById('capabilityChips');
  if(chips && chips.offsetHeight) return chips;
  var all=document.querySelectorAll('.skill-chips');
  for(var j=0;j<all.length;j++){ if(all[j].offsetHeight) return all[j]; }
  return null;
}
function watchComposerHeight(){
  var wrap=document.getElementById('chatComposer');
  if(!wrap) return;
  /* 高度动画与留白已解耦（2026-11-21 第三轮）：toolbar 的 height/margin 改为瞬时切换、
     transform/opacity 走合成层，wrap.offsetHeight 只在切换瞬间变一次，ResizeObserver
     只触发一次、写一次 --composer-h。不再需要过渡期冻结。 */
  /* measure() 是「该写多少」的唯一来源：wrap 高度与浮层跨度取大。
     2026-11-17：能力 chip 挂在输入框外的 .input-outer 里、绝对定位贴在框上沿，
     不属于 #chatComposer 的子节点（原写法 wrap.querySelector 永远是 null），
     也不算进 offsetHeight，于是留白少了整整一行，最后一条气泡里的按钮被 chip 盖住。
     直接量「chip 顶端 → 输入框底端」的真实跨度，比累加各自高度准（还含中间的间距）。

     抽出来是因为 settle() 必须拿它判断收敛：早先 settle 只看 wrap.offsetHeight，
     判稳在 112px，写下去的时候浮层跨度已经到 113px，于是白多一次写入。 */
  var measure=function(){
    var h=wrap.offsetHeight||0;
    if(!h) return 0;
    var topEl=firstComposerOverlay();
    if(topEl){
      var cr=topEl.getBoundingClientRect(), wr=wrap.getBoundingClientRect();
      var span=Math.round(wr.bottom-cr.top);
      if(span>h) h=span;
    }
    return h;
  };
  var apply=function(){
    if(!measure()) return;               /* 画板/隐藏态读到 0，跳过别把留白写成 0 */
    applyNow();
  };
  var applyNow=function(){
    var h=measure();
    if(!h) return;
    var cur=document.documentElement.style.getPropertyValue('--composer-h');
    if(cur===h+'px') return;
    document.documentElement.style.setProperty('--composer-h',h+'px');
    /* 高度变了而用户正贴着底部 → 重新贴一次，否则留白变化会把气泡顶出视野 */
    if(_follow) scheduleChatFollow();
  };
  if(window.ResizeObserver) new ResizeObserver(apply).observe(wrap);
  window.addEventListener('resize',apply);
  /* chip 是绝对定位、重建在 #capabilityChips 里，不会改变上面的 wrap 高度，
     ResizeObserver 收不到通知 —— 必须由 renderChips() 反过来喊一声。
     这条不是动画，不该冻结：chip 增减是离散事件，写一次就够，包一层拆冻。 */
  window.__recalcComposerH=apply;
  apply();
}

/* ── 侧边栏搜索过滤：按关键词实时过滤专家分组与会话（不重建 DOM，仅显隐）── */
function filterRail(kw){
  kw = (kw||'').trim().toLowerCase();
  var rail = document.getElementById('railScroll');
  if(!rail) return;
  if(!kw){
    rail.querySelectorAll('.agent-group').forEach(function(g){ g.style.display=''; });
    rail.querySelectorAll('.session-item').forEach(function(s){ s.style.display=''; });
    rail.querySelectorAll('.rail-divider').forEach(function(d){ d.style.display=''; });
    return;
  }
  var any = false;
  rail.querySelectorAll('.agent-group').forEach(function(g){
    var nameEl = g.querySelector('.agent-row .name');
    var groupMatch = nameEl && nameEl.textContent && nameEl.textContent.toLowerCase().indexOf(kw) >= 0;
    var sessMatch = false;
    g.querySelectorAll('.session-item').forEach(function(s){
      var t = ((s.querySelector('.title')||{}).textContent || '') + ' ' + ((s.querySelector('.sess-preview')||{}).textContent || '') + ' ' + ((s.querySelector('.sess-time')||{}).textContent || '');
      var m = t.toLowerCase().indexOf(kw) >= 0;
      s.style.display = m ? '' : 'none';
      if(m) sessMatch = true;
    });
    g.style.display = (groupMatch || sessMatch) ? '' : 'none';
    if(g.style.display !== 'none') any = true;
  });
  rail.querySelectorAll('.rail-divider').forEach(function(d){ d.style.display = any ? '' : 'none'; });
}

/* ── 会话切换单层收口 ────────────────────────────────────────────────
   渠道记录预览态是 panel-workspace 的功能，它以前用 window.switchTab=…
   /window.openTab=… /window.newTab=… 三个覆盖去拦，加上 sendRaw 共四处。
   覆盖谁后加载谁赢，排查时得先数加载顺序。
   现在基础实现改成 *Core，这里只留一层外壳，接口是 window.chatChannel：
   { active, leave(), afterSwitch(id) }。没有这个对象时行为与原来完全一致。 */
function switchTab(sid){
  var ch = window.chatChannel, was = ch ? !!ch.active : false;
  if (ch) ch.leave();
  var r = switchTabCore(sid);
  if (was && ch) {ch.afterSwitch(sid); window.dispatchEvent(new Event('panel-session-changed'));}
  return r;
}
function openTab(sid){
  var ch = window.chatChannel, was = ch ? !!ch.active : false;
  /* 切走前把当前会话（含卡片）拍进快照，切回来才原样还在 */
  try { if (sid !== currentSession) window.pwClarifyFreezeAll && window.pwClarifyFreezeAll(); } catch (e) {}
  if (ch) ch.leave();
  var r = openTabCore(sid);
  if (was && ch) {ch.afterSwitch(sid); window.dispatchEvent(new Event('panel-session-changed'));}
  return r;
}
function newTab(){
  var ch = window.chatChannel;
  if (ch) ch.leave();
  return newTabCore();
}
