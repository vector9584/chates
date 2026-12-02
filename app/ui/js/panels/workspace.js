/* 工作区面板 + 文件管理器
 * 来源：index.html 内联 app.js 第 2092-2196 行（共 105 行）
 * 2026-11-13 按原分区纯搬运外移，逻辑零改动。全局作用域与执行顺序与原内联块一致。 */

/* ============================ 通用竖线拖拽 ============================
   2026-12-02：工作区/预览两条竖线原来各写一套（预览那条根本没人写），抽成一份。
   2026-12-02 二次修正（主人三条实测）：
     ① 方向反了：「往左拖、线往右走」——根因不在 dir，而是 --pf-w 变大时预览栏
        往左长（竖线左移），--ws-w 变大时工作区往左长（竖线左移），
        所以「手柄跟着鼠标走」要求 变量变化 = -(鼠标位移)。
     ② 快拖失焦：只在 window 上挂 mousemove，鼠标快速移出窗口/进入 iframe/弹窗
        就断流。改用 setPointerCapture，指针被捕获后事件永远回到手柄。
     ③ 卡顿：每个 mousemove 都写 CSS 变量 → 整条 flex 链重排 + iframe 回流。
        改成 rAF 合帧（一帧最多算一次）+ dragging 期间给 iframe 盖一层遮罩
        吃掉指针事件、并加 col-resizing 类关掉过渡与阴影。
   方向约定（唯一真源）：拖左 = 变窄（竖线跟着手走），拖右 = 变宽。 */
function makeColResizer(opts){
  var rz=opts.resizer;
  if(!rz||rz.__bound) return null;
  rz.__bound=true;
  var hostSel=opts.hostSel||'#page-chat';
  var varName=opts.varName;
  function hostEl(){
    /* 2026-12-02：变量宿主由 opts.varHost 指定（选择器或 'self'）。
       历史实现一律取 parentElement —— 工作区那条靠的是 #page-chat 的父级，
       预览那条的宿主就是 .page-container 本身，混用会写到 body 上、拖了等于没拖。 */
    if(opts.varHost==='self') return document.querySelector(hostSel)||null;
    var h=document.querySelector(hostSel);
    return (h&&h.parentElement)||h||null;
  }
  function apply(px){
    if(opts.clampFn){ px=opts.clampFn(px); }
    var h=hostEl();
    if(h) h.style.setProperty(varName,Math.round(px)+'px');
    if(opts.applyFn) return opts.applyFn(px);
  }
  function widthNow(){
    /* 2026-12-02：起点宽度要读「这一栏当前的真实宽度」，不能只读 CSS 变量。
       预览栏的变量是 flex 里被压缩后的值，读变量会和肉眼看到的宽度不符。
       顺序：target 元素的实际渲染宽度 → 变量 → 默认值。 */
    var v=0;
    try{ v=parseFloat(getComputedStyle(hostEl()||document.body).getPropertyValue(varName))||0; }catch(e){}
    if(!v&&opts.target){ var t=document.querySelector(opts.target); v=t?t.getBoundingClientRect().width:0; }
    return v||opts.defaultW||340;
  }
  function remember(){ if(opts.storageKey){ try{ localStorage.setItem(opts.storageKey,String(Math.round(widthNow()))); }catch(e){} } }
  if(opts.storageKey){
    var saved=0;
    try{ saved=parseInt(localStorage.getItem(opts.storageKey)||'0',10)||0; }catch(e){}
    if(saved) apply(saved);
  }
  var dragging=false,startX=0,startW=0,pending=null,raf=0,pid=null;
  function flush(){
    raf=0;
    if(pending==null) return;
    var v=pending; pending=null;
    apply(v);
  }
  function onMove(ev){
    if(!dragging) return;
    var x=(ev.touches?ev.touches[0].clientX:ev.clientX);
    /* 手柄右侧那栏，宽度变大 = 竖线左移 ⇒ 宽度 = 起始宽 - 鼠标位移 */
    pending=startW-(x-startX);
    if(!raf) raf=requestAnimationFrame(flush);
    if(ev.cancelable) ev.preventDefault();
  }
  function setBusy(on){
    document.documentElement.classList.toggle('col-resizing',on);
    document.body.style.cursor=on?'col-resize':'';
  }
  function onUp(ev){
    if(!dragging) return;
    /* 2026-12-02：pointerup 的 clientX 才是真正的落点。之前最后一帧 rAF 可能还没跑（或
       pointerup 早于下一次 pointermove），于是宽度停在半路，松手瞬间被"弹回"一截。
       这里用 up 事件坐标补最后一次 apply，保证松手位置 == 最终位置。 */
    try{
      var ux=(ev&&ev.clientX!=null)?ev.clientX:(ev&&ev.changedTouches&&ev.changedTouches[0]?ev.changedTouches[0].clientX:null);
      if(ux!=null) pending=startW-(ux-startX);
    }catch(e){}
    dragging=false;rz.classList.remove('dragging');
    if(raf){ cancelAnimationFrame(raf); raf=0; }
    flush();
    setBusy(false);
    try{ if(pid!=null&&rz.hasPointerCapture&&rz.hasPointerCapture(pid)) rz.releasePointerCapture(pid); }catch(e){}
    pid=null;
    var doc=rz.ownerDocument||document;
    doc.removeEventListener('pointermove',onMove,{capture:true});
    doc.removeEventListener('pointerup',onUp,true);
    doc.removeEventListener('pointercancel',onUp,true);
    remember();
    try{ window.dispatchEvent(new CustomEvent('col-resize-end',{detail:{varName:varName}})); }catch(e){}
  }
  function start(x,ev){
    if(dragging) return;
    dragging=true;rz.classList.add('dragging');
    startX=x;startW=widthNow();pending=null;
    setBusy(true);
    try{ if(ev&&ev.pointerId!=null){ pid=ev.pointerId; rz.setPointerCapture(pid); } }catch(e){}
    /* 事件不挂 window 而挂文档 + 捕获阶段 + pointer capture：
       window 上的 pointermove 在鼠标快速移出视口/进 iframe/被遮罩吃掉时会断流。 */
    var doc=rz.ownerDocument||document;
    doc.addEventListener('pointermove',onMove,{passive:false,capture:true});
    doc.addEventListener('pointerup',onUp,true);
    doc.addEventListener('pointercancel',onUp,true);
    /* 极端兜底：系统吞掉 pointerup（切窗口/出全屏）时，靠 blur 收尾，别让 col-resizing 卡住 */
    window.addEventListener('blur',onUp,{once:true});
  }
  rz.addEventListener('pointerdown',function(ev){
    if(ev.button!=null&&ev.button!==0) return;
    if(ev.cancelable) ev.preventDefault();
    start(ev.clientX,ev);
  });
  /* 老浏览器/被合成的 touch 事件兜底：真 PointerEvent 已处理过就不重复开 */
  rz.addEventListener('touchstart',function(ev){
    if(window.PointerEvent) return;
    if(ev.cancelable) ev.preventDefault();
    start(ev.touches[0].clientX,ev);
    window.addEventListener('touchmove',onMove,{passive:false});
    window.addEventListener('touchend',onUp);
  },{passive:false});
  rz.addEventListener('keydown',function(ev){
    var w=widthNow();
    /* 左箭头 = 竖线左移 = 这一栏变宽 */
    if(ev.key==='ArrowLeft'){ apply(w+24); remember(); ev.preventDefault(); }
    else if(ev.key==='ArrowRight'){ apply(w-24); remember(); ev.preventDefault(); }
    else if(ev.key==='Home'){ apply(opts.defaultW||340); remember(); ev.preventDefault(); }
  });
  rz.addEventListener('dblclick',function(){ apply(opts.defaultW||340); remember(); });
  window.addEventListener('resize',function(){
    if(opts.storageKey){
      var want=0;
      try{ want=parseInt(localStorage.getItem(opts.storageKey)||'0',10)||0; }catch(e){}
      if(want) apply(want);
    }
  });
  return { apply:apply, widthNow:widthNow };
}

/* ============================ 工作区面板 ============================ */
function syncWorkspaceEdge(){
  var panel=document.getElementById('workspacePanel');
  var chat=panel.parentElement, header=chat.querySelector('.chat-header'), tabs=chat.querySelector('.session-tabs');
  var edge=tabs.classList.contains('visible')?tabs:header;
  panel.style.setProperty('--ws-top',Math.max(0,edge.getBoundingClientRect().bottom-chat.getBoundingClientRect().top)+'px');
}
{
  let chat=document.getElementById('page-chat');
  if(chat){
    let observer=new ResizeObserver(syncWorkspaceEdge);
    for(let element of chat.querySelectorAll('.chat-header, .session-tabs')) observer.observe(element);
  }
}
function wsPanelOpen(){
  var panel=document.getElementById('workspacePanel');
  return !!(panel&&panel.classList.contains('open'));
}
function openWorkspace(){
  var panel=document.getElementById('workspacePanel');
  if(!panel) return;
  panel.classList.add('open');
  syncWorkspaceEdge();
  if(panel.querySelector('#ws-files.active')) fmRefresh();
  else if(panel.querySelector('#ws-outline.active')) loadOutline();
  else if(panel.querySelector('#ws-terminal.active')&&typeof termEnsureBottom==='function') termEnsureBottom();
  if(typeof wsSyncResizer==='function') wsSyncResizer();
  syncWsToggleState();
}
function closeWorkspace(){
  var panel=document.getElementById('workspacePanel');
  if(!panel) return;
  panel.classList.remove('open');
  if(typeof wsSyncResizer==='function') wsSyncResizer();
  syncWsToggleState();
}
function toggleWorkspace(){
  if(wsPanelOpen()) closeWorkspace(); else openWorkspace();
}
/* 折叠按钮的三态显示（2026-12-01 主人第 7 条）：
   data-ws-state 0=全收 1=只剩工作区 2=只剩预览 3=工作区+预览 */
function syncWsToggleState(){
  var btn=document.getElementById('wsPanelToggle');
  if(!btn) return;
  var ws=wsPanelOpen();
  var pv=(typeof pfIsOpen==='function')&&pfIsOpen();
  btn.classList.toggle('active',ws||pv);
  var s=ws&&pv?3:(pv?2:(ws?1:0));
  btn.setAttribute('data-ws-state',String(s));
  btn.setAttribute('data-tip',s===3?'工作区 + 预览都开着 · 点击折叠工作区'
    :s===2?'只剩预览 · 点击折叠预览'
    :s===1?'只剩工作区 · 点击折叠工作区'
    :'全部收起 · 点击打开工作区');
}
/* 三态循环（主人原话）：点一下折叠工作区 → 再点一下折叠预览（如果有页面打开）
   → 再点一下工作区和预览都打开。没有预览时退化成开/关。 */
async function cycleWorkspacePanels(){
  var ws=wsPanelOpen();
  var pv=(typeof pfIsOpen==='function')&&pfIsOpen();
  if(ws&&pv){ closeWorkspace(); return; }
  if(pv){ if(typeof pfClose==='function') pfClose(); return; }
  if(!ws){
    openWorkspace();
    if(typeof pfHasPage==='function'&&pfHasPage()&&typeof pfReopen==='function') await pfReopen();
    return;
  }
  closeWorkspace();
}

/* ── 拖拽分栏（2026-12-01）──
   主人要：page-chat 与 workspacePanel 平级，顶上一条 global-topbar，
   中间一根竖线可拖，把消息框和预览框分开调宽；移动端整屏堆叠不并排。
   实现：宽度写在 #page-chat 父容器的 --ws-w 变量上（CSS 里面板 width 读它），
   拖动时只改变量，不改内联 width，这样移动端 @media 的 100% 覆盖仍然有效。
   宽度夹在 [280, 容器宽 - 360] 之间：右边留够聊天区，左边不让面板瘦成一条。 */
var WS_W_KEY='hermes_ws_panel_width';
function wsClampWidth(px){
  var host=document.getElementById('page-chat');
  var box=host&&host.parentElement?host.parentElement.getBoundingClientRect().width:window.innerWidth;
  /* 2026-12-02：预览栏开着时，右边要给聊天区 + 预览栏都留地方，
     否则把工作区拖到最大会把预览挤成一条缝。预留 = 360(聊天区最小) + 预览栏当前宽度。 */
  var pv=document.querySelector('.page-container>.pf-browser:not([hidden])');
  var reserve=360+(pv?pv.getBoundingClientRect().width:0);
  var max=Math.max(280,Math.round(box-reserve));
  return Math.min(max,Math.max(280,Math.round(px)));
}
function wsApplyWidth(px){
  var host=document.getElementById('page-chat');
  if(host&&host.parentElement) host.parentElement.style.setProperty('--ws-w',wsClampWidth(px)+'px');
}
function wsSyncResizer(){
  var rz=document.getElementById('wsResizer'),panel=document.getElementById('workspacePanel');
  if(!rz||!panel) return;
  /* 面板关着 / 窄屏（竖线被 CSS 隐藏）时不占位 */
  rz.hidden=!panel.classList.contains('open');
}
/* 2026-12-02：拖拽逻辑抽到 makeColResizer（本文件顶部），工作区和预览共用同一套。
   这里只做绑定 + 复用 previewResizer 的 clamp 能力，不再各写一份 mousedown。 */
var wsResizerCtl=null;
function wsInitResizer(){
  var rz=document.getElementById('wsResizer');
  if(!rz) return;
  wsResizerCtl=makeColResizer({
    resizer:rz,
    hostSel:'#page-chat',
    varName:'--ws-w',
    minW:280,
    /* reserve 由 widthNow/clamp 内部按「容器 - 360 - 预览栏」动态算，
       这里的静态值只在预览关着时生效 */
    reserve:360,
    storageKey:WS_W_KEY,
    target:'#workspacePanel',
    defaultW:340
  });
  /* 用外面的 wsApplyWidth 覆盖内部 apply：它多算了预览栏宽度（预览开着时工作区不能吃满） */
  if(wsResizerCtl) wsResizerCtl.apply=wsApplyWidth;
  wsSyncResizer();
}
if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',wsInitResizer);
else wsInitResizer();
function wsSwitchTab(btn, key){
  document.querySelectorAll('.ws-tab').forEach(function(t){ t.classList.remove('active'); });
  btn.classList.add('active');
  document.querySelectorAll('.ws-pane').forEach(function(p){ p.classList.remove('active'); });
  var pane=document.getElementById('ws-'+key); if(pane) pane.classList.add('active');
  /* 2026-12-01（主人第 1 条）：切到终端这一下才真正有高度，必须补一次贴底，
     否则打开就看到缓冲区顶上的空白，要自己往下拖。 */
  if(key==='terminal'&&typeof termEnsureBottom==='function') termEnsureBottom();
  if(key==='files') fmRefresh();
  if(key==='outline') loadOutline();
}

/* ── 会话大纲 + 记忆面板（右侧工作区）──
   拉取当前会话全部消息，提取用户问题为大纲要点；点击要点滚动定位到聊天区对应消息。
   记忆区展示当前 MEMORY/USER 摘要（截断预览）。 */
function loadOutline(){
  var wrap = document.getElementById('wsOutlineContent');
  if(!wrap) return;
  var sid = currentSession;
  if(!sid){ wrap.innerHTML = '<div class="empty-state">暂无会话</div>'; return; }
  wrap.innerHTML = '<div class="empty-state" style="opacity:.6">加载大纲…</div>';
  return fetch(apiUrl('/api/sessions/'+encodeURIComponent(sid)), { cache:'no-store', headers: monitorToken?{'X-Monitor-Token':monitorToken}:{} })
    .then(function(r){ return r.ok ? r.json() : null; })
    .then(function(s){
      var msgs = (s && s.messages) || [];
      if(!msgs.length){ wrap.innerHTML = '<div class="empty-state">发送消息后自动生成大纲</div>'; return; }
      var html = '';
      var uMsgs = msgs.filter(function(m){ return m.role==='user'; });
      var aMsgs = msgs.filter(function(m){ return m.role==='assistant'; });
      var toolN = 0;
      msgs.forEach(function(m){ if(m.tools && m.tools.length) toolN += m.tools.length; });
      html += '<div class="ws-outline-summary" style="padding:10px 4px 8px;border-bottom:1px solid var(--border);margin-bottom:8px;font-size:12px;color:var(--text3);line-height:1.7">' +
        '<div>💬 用户提问 <b>'+uMsgs.length+'</b> 条 · 回复 <b>'+aMsgs.length+'</b> 条 · 工具调用 <b>'+toolN+'</b> 次</div></div>';
      var idx = 0;
      msgs.forEach(function(m){
        if(m.role !== 'user') return;
        var text = '';
        if(typeof m.content === 'string') text = m.content;
        else if(Array.isArray(m.content)) text = m.content.map(function(p){ return (p&&p.text)||''; }).join(' ');
        text = (text||'').replace(/\s+/g,' ').trim();
        if(!text) return;
        var title = text.length > 48 ? text.slice(0,48)+'…' : text;
        /* 文本指纹：空文本的 user 消息（纯图片/文件）照样渲染成 .msg.user，
           按序号取第 idx 个会整体偏一位，所以跳转优先按指纹找（见 outlineJump）。 */
        var head = encodeURIComponent(text.slice(0,24));
        var ts = fmtDateTime(m.ts||m.created_at||Date.now());
        html += '<div class="ws-outline-item" data-msgidx="'+idx+'" data-head="'+head+'" style="padding:7px 8px;border-radius:var(--radius-sm);cursor:pointer;font-size:12px;line-height:1.55;color:var(--text2);border-left:2px solid transparent;margin-bottom:2px" onclick="outlineJump(this)">' +
          '<div style="color:var(--text)">'+esc(title)+'</div>' +
          '<div style="font-size:11px;color:var(--text3);margin-top:2px">'+ts+'</div></div>';
        idx++;
      });
      wrap.innerHTML = html;
      applyOutlineFilter();
    })
    .catch(function(){ wrap.innerHTML = '<div class="empty-state">大纲加载失败</div>'; });
}
/* 大纲要点点击 → 滚动到聊天区对应消息 */
function outlineJump(item){
  var idx = parseInt(item.getAttribute('data-msgidx')||'0', 10);
  var body = document.getElementById('chatBody');
  if(!body) return;
  var sid = currentSession;
  var head = '';
  try { head = decodeURIComponent(item.getAttribute('data-head')||''); } catch(e){ head = ''; }
  /* 两条对齐规则，缺一条就跳错：
     1) 大纲只收「有文本」的 user 消息，而聊天区连纯图片/文件的气泡也占一个 .msg.user，
        按序号取第 idx 个会整体偏位 —— 所以按文本指纹找。
     2) 聊天区只画最后一页（CHAT_PAGE 条），大纲却列全部消息：更早的项在 DOM 里根本不存在。
        这时不能退回序号（那是别人的消息），得先 loadOlderMessages 把更早的翻出来再找。 */
  var find = function(){
    var targets = body.querySelectorAll('.msg.user');
    if(!head) return targets[idx] || null;
    var norm = function(t){ return (t||'').replace(/\s+/g,' ').trim(); };
    var texts = [];
    for(var i=0;i<targets.length;i++) texts.push(norm(targets[i].getAttribute('data-content')||''));
    var cand = [];
    for(var j=0;j<texts.length;j++){
      if(texts[j] && texts[j].indexOf(head) !== -1) cand.push(j);
    }
    if(cand.length){
      /* 同一句话被说过两次时，取离序号最近的那个，别跳去很远的地方 */
      var pick = cand[0];
      for(var k=1;k<cand.length;k++){
        if(Math.abs(cand[k]-idx) < Math.abs(pick-idx)) pick = cand[k];
      }
      return targets[pick];
    }
    /* 整串对不上：引用块一类标记在渲染时被改写，开头的字对不齐，改按片段投票 */
    var parts = [];
    for(var p=0;p<head.length;p+=8) parts.push(head.slice(p, p+8));
    if(!parts.length) return null;
    var need = parts.length >= 3 ? 2 : 1, bi = -1, bs = 0;
    for(var m=0;m<texts.length;m++){
      if(!texts[m]) continue;
      var sc = 0;
      for(var q=0;q<parts.length;q++) if(texts[m].indexOf(parts[q]) !== -1) sc++;
      if(sc > bs || (sc === bs && sc > 0 && (bi < 0 || Math.abs(m-idx) < Math.abs(bi-idx)))){
        bs = sc; bi = m;
      }
    }
    return (bi >= 0 && bs >= need) ? targets[bi] : null;
  };
  var to = function(el){
    pauseChatFollow();
    el.scrollIntoView({ behavior:'smooth', block:'center' });
    el.style.outline = '2px solid var(--accent)';
    setTimeout(function(){ el.style.outline = ''; }, 1500);
  };
  var el = find();
  if(el){ to(el); return; }
  if(head && typeof loadOlderMessages === 'function'
     && typeof _winFrom !== 'undefined' && _winFrom[sid]){
    var tries = 0;
    var step = function(){
      tries++;
      loadOlderMessages(sid).then(function(more){
        var e2 = find();
        if(e2){ to(e2); return; }
        if(more && tries < 15) step();
        else toast('这条消息在更早的历史里，往上滚动可继续加载');
      }, function(){ toast('这条消息在更早的历史里，加载失败'); });
    };
    step();
    return;
  }
  toast(head ? '这条消息在更早的历史里，往上滚动可继续加载' : '未找到对应消息');
}
/* 大纲筛选：只切 display，不动 data-msgidx —— 隐藏项仍占原序号，跳转照旧对得上。
   loadOutline 重建列表后必须重放一次，否则切 tab / 换会话回来筛选态就丢了。 */
function applyOutlineFilter(){
  var box = document.getElementById('wsOutlineFilter');
  var wrap = document.getElementById('wsOutlineContent');
  if(!box || !wrap) return;
  var q = (box.value||'').trim().toLowerCase();
  var items = wrap.querySelectorAll('.ws-outline-item');
  var hit = 0;
  for(var i=0;i<items.length;i++){
    var ok = !q || (items[i].textContent||'').toLowerCase().indexOf(q) !== -1;
    items[i].style.display = ok ? '' : 'none';
    if(ok) hit++;
  }
  var tip = wrap.querySelector('.ws-outline-nomatch');
  if(q && items.length && !hit){
    if(!tip){
      tip = document.createElement('div');
      tip.className = 'ws-outline-nomatch';
      tip.textContent = '没有匹配的大纲要点';
      wrap.appendChild(tip);
    }
  } else if(tip){ tip.remove(); }
}

/* ============================ 文件管理器 ============================ */
var _fmCwd = '';
var _fmEditPath = '';
// 文件列表、编辑与版本恢复由 panel-files-ui.js 提供。
function fmAttachPath(path){
  var name=path.split('/').pop()||'file';
  // 以 /api/download?path= 形式引用，后端 normalizeMessage 时解析回真实路径，Agent 可直接读取分析
  _pendingAttachments.push({ url:'/api/download?path='+encodeURIComponent(path)+'&name='+encodeURIComponent(name), type:'application/octet-stream', name:name });
  toast('📎 已附加到对话：'+name);
  renderAttachChips();
  autoResize(document.getElementById('chatInput'));
}
function fmAttach(){ fmAttachPath(_fmEditPath); }