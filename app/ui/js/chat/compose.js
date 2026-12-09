/* 对话输入 / 发送
 * 来源：index.html 内联 app.js 第 3907-4889 行（共 983 行）
 * 2026-11-13 按原分区纯搬运外移，逻辑零改动。全局作用域与执行顺序与原内联块一致。 */

/* ============================ 对话输入 / 发送 ============================ */
/* ── 千问式生成状态条 ────────────────────────────────────────────────
 * genBar：AI 工作时出现的状态条，半嵌入输入框上方（空闲时完全隐藏）。
 * 左侧状态文案（🤔 正在思考 → ✍️ 正在回复 → 🛠 工具执行中）+ 右侧实时计时器。
 * 麦克风/发送按钮位于输入框内右侧（.input-btns）；生成中 sendBtn 变红色
 * 「停止」按钮，点击 onSendOrStop → chatStop()
 * （POST /api/chat/stop 通知网关中断 + ws.close + AbortController.abort 全链路停止）。 */
var _genTimerInt = null, _genTimerStart = 0, _genLastEventTs = 0; // 长静默「仍在工作」提示：最后一次内容/工具事件时间
var _tabGenState = {};   // 按会话区分 genBar 状态：sid -> {mode,text,icon,ts,done}，切 tab 恢复 / 多会话并行互不覆盖
var _tabGenDoneAt = {};  // sid -> 完成时刻：完成后的迟到事件不许把状态复活（「任务结束了还写正在输入」的根因）
/* 2026-12-06：流式过程中的「已发生事实」标记（降级/压缩…）按会话暂存。
   以前这类标记只在收尾时由 splitSysMarkers 从正文里抽，流式途中没有落脚点；
   而 monitor 认到换路是在流中间发的（info + fallback_to / auth_failed），
   不等正文写标记，先记这儿，收尾时与正文抽出来的合并。 */
/* 发送/停止按钮模式切换：send=发送（回复中发的会入队），stop=停止生成 */
function _setSendBtnMode(btn, mode){
  if(!btn) return;
  if(mode==='send'){
    btn.classList.remove('stop');
    btn.title='发送（回复中补充当前回合）';
    btn.disabled=false;
    btn.innerHTML='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2 11 13"/><path d="M22 2 15 22 11 13 2 9z"/></svg>';
  } else {
    btn.classList.add('stop');
    btn.title='停止生成（直接中断当前进度）';
    btn.disabled=false;
    btn.innerHTML='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2.5"/></svg>';
  }
}
function _imeStillComposing(){
  /* 【2026-11-29】移动端「发出去的中文被挤进英文单词中间」的根因就在这里。
     点发送键时若 IME 还在组字（拼音/候选未提交），Safari/Chrome 的执行序是
     click → blur → compositionend → input：sendChat 在 click 这一步就读了
     ta.value，拿到的是「英文 + 未提交拼音串」或者缺了正在组的那一个中文字，
     而随后 compositionend 又把它补回 DOM —— 于是提交的文本和看到的顺序错位。
     判据只能靠 message-ops.js 维护的这两个全局开关，不能看 ta.value 猜。 */
  try{
    if(typeof _imeComposingNow !== 'undefined' && _imeComposingNow) return true;
    if(typeof _imeComposeUntil !== 'undefined' && _imeComposeUntil && Date.now() < _imeComposeUntil) return true;
    var ta = document.getElementById('chatInput');
    if(ta && ta.__imeComposing) return true;
  }catch(_){}
  return false;
}
function onSendOrStop(){
  if(_imeStillComposing()){
    /* 【2026-11-29 v3】上一版一进来就 blur() 催 IME 落地 —— 但移动端有一类 IME
       （iOS 微信输入法、部分安卓搜狗）在 blur 时**直接丢弃未提交的组合串**，
       用户点发送，正在拼的那个中文首字就这么没了，正是「第一个字被吞」。
       现在改成先不动文本框，只等 value 静默（IME 自己会提交）；等到静默再发。
       只有在等太久（12 帧 × 25ms = 300ms）还静不下来时才 blur 兜底，
       而且 blur 之后仍要再看一眼 value 有没有变，按最新值发。 */
    var _ta = document.getElementById('chatInput');
    var _waited = 0, _last = null, _stable = 0, _blurred = false;
    (function waitThenSend(){
      var v = _ta ? _ta.value : '';
      if(v === _last){ _stable++; } else { _stable = 0; _last = v; }
      _waited++;
      /* 连续 3 帧（≈75ms）没变，且 IME 自己已经退出组字 → 真正落地了 */
      if(_stable >= 3 && !_imeStillComposing()){
        if(_ta && _ta.value.trim()) sendChat();
        return;
      }
      if(_waited >= 12 && !_blurred){
        /* 兜底：不动的 IME 才催一把，且只催一次 */
        _blurred = true;
        try{ _ta && _ta.blur(); }catch(_){}
      }
      if(_waited >= 24){
        /* 死活不交也把当前看到的发出去，绝不吞消息 */
        if(_ta && _ta.value.trim()) sendChat();
        return;
      }
      setTimeout(waitThenSend, 25);
    })();
    return;
  }
  if(_msgState.streaming){
    // 流式回复中：已输入内容 = 发送本轮补充；未输入 = 停止生成
    var ta=document.getElementById('chatInput');
    if(ta && ta.value.trim()){ sendChat(); return; }
    chatStop();
    return;
  }
  sendChat();
}
function setSendState(streaming){
  /* 生成中标记挂在 #chatComposer 上，供 CSS 三态互斥把右侧槽位让给停止键
     （2026-11-17 用户报：空输入框时停止键被麦克风顶掉，没法中断）。
     必须放在下面那个 return 之前——「已经是 stop 态且无输入就提前返回」那条路径
     会把类漏掉，生成中该出现的停止键就还是不出现。 */
  var _cc=document.getElementById('chatComposer');
  if(_cc) _cc.classList.toggle('streaming', !!streaming);
  window.syncComposerOptionLocks?.();
  var btn=document.getElementById('sendBtn'); if(!btn) return;
  var ta=document.getElementById('chatInput');
  if(streaming){
    if(btn.classList.contains('stop') && !(ta && ta.value.trim())) return;
    if(ta && ta.value.trim()){
      _setSendBtnMode(btn, 'send');   // 已有输入 → 发送本轮补充
    } else {
      _setSendBtnMode(btn, 'stop');   // 未输入 → 停止
    }
    if(ta && !ta.getAttribute('data-ph')){ ta.setAttribute('data-ph', ta.placeholder); ta.placeholder='回复中，发送补充当前回合；/queue 排到下一轮'; }
  } else {
    btn.classList.remove('stop');
    btn.title='发送';
    btn.innerHTML='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2 11 13"/><path d="M22 2 15 22 11 13 2 9z"/></svg>';
    if(ta && ta.getAttribute('data-ph')){ ta.placeholder = ta.getAttribute('data-ph'); ta.removeAttribute('data-ph'); }
    btn.disabled=!((ta && ta.value.trim()) || _pendingAttachments.length);
  }
}
function genBarShow(mode, text, sid, icon){
  sid = sid || currentSession;
  /* ④ 结束即终态（2026-11-11）：之前用「结束 4 秒内不许复活」的窗口挡迟到事件，
   * 治不了 PC 端——那边的 WebSocket 一直挂着，几秒后重连回放一批旧 delta，窗口早过了，
   * 状态就重新点亮成「正在输入」，永远不灭。现在改成单调状态：done 之后任何 show 都不生效，
   * 只有显式 genBarReset(sid)（发新消息 / 起新流）才清掉 done。 */
  if(sid && _tabGenState[sid] && _tabGenState[sid].done && mode !== 'done' && mode !== 'idle') return;
  if(sid){ var _pv=_tabGenState[sid]; _tabGenState[sid] = { mode: mode, text: text || BubbleStatus.text(mode) || '', icon: icon || '', ts: Date.now(), start: (_pv&&!_pv.done&&_pv.start)?_pv.start:Date.now(), done: false }; }
  _paintStateBadge(); _paintRailState();
  if(sid && sid !== currentSession) return;  // 后台会话：只记状态，不碰前台 DOM（多会话并行互不覆盖）
  /* 气泡状态环不归这里管（2026-11-13 用户第 39 条）。本函数是**会话级**状态条，
     手上没有消息 id，以前 _markRunningMsg(true, mode) 只能靠「最后一条」兜底，
     连发三条时最后那条还没执行的排队消息被标成彩色跑马灯、呼吸灯还被清理逻辑一起抹掉。
     环的唯一入口 = js/panel-durable.js 的 refreshQueue（它有 runJob.id 和 qids，是真源）。 */
  var bar=document.getElementById('genBar'); if(!bar) return;
  bar.classList.add('streaming');
  var ic=document.getElementById('genIcon'), tx=document.getElementById('genText'), tm=document.getElementById('genTimer');
  if(ic) ic.textContent=BubbleStatus.icon(mode);
  if(tx){ var _txt=text||BubbleStatus.text(mode); tx.innerHTML=escapeHtml(_txt)+'<span class="gen-dots"><i></i><i></i><i></i></span>'; tx.dataset.base=_txt; tx.dataset.silent='0'; }
  if(tm) tm.style.display='';
  _genLastEventTs = Date.now(); // 有事件活动：重置长静默计时
  if(!_genTimerInt){
    _genTimerStart=Date.now();
    _genTimerInt=setInterval(function(){
      var el=document.getElementById('genTimer');
      if(el) el.textContent=((Date.now()-_genTimerStart)/1000).toFixed(1)+'s';
      // 长静默提示：45 秒无任何内容/工具事件时，追加「仍在思考 · 已持续 Xs」，
      // 让用户明确知道连接未断、模型仍在工作（防误判为断流）
      var txEl=document.getElementById('genText');
      if(txEl && txEl.dataset && _genLastEventTs){
        var silent=Date.now()-_genLastEventTs;
        var note=txEl.querySelector('.gen-silent-note');
        if(silent>45000 && txEl.dataset.silent==='0'){
          txEl.dataset.silent='1';
          txEl.innerHTML=escapeHtml(txEl.dataset.base||'')+'<span class="gen-dots"><i></i><i></i><i></i></span><span class="gen-silent-note">仍在思考 · 已持续 '+Math.round(silent/1000)+'s</span>';
        } else if(silent>45000 && txEl.dataset.silent==='1' && note){
          var sec=Math.round(silent/1000);
          if(txEl.dataset.sec !== String(sec)){ txEl.dataset.sec=String(sec); note.textContent='仍在思考 · 已持续 '+sec+'s'; }
        } else if(silent<=45000 && txEl.dataset.silent==='1'){
          txEl.dataset.silent='0';
          txEl.innerHTML=escapeHtml(txEl.dataset.base||'')+'<span class="gen-dots"><i></i><i></i><i></i></span>';
        }
      }
    },500);  // 100ms→500ms：流式时 10 次/s 的 DOM 轮询是发热帮凶，计时显示与 45s 长静默判断都不需要 100ms 精度
  }
}
/* 显式复位：只有「用户又发了一条 / 新的一轮流开始了」才允许状态重新点亮。
 * 4 秒窗口是时间猜测，这个是状态机，不靠猜。 */
function genBarReset(sid){
  sid = sid || currentSession;
  if(!sid) return;
  delete _tabGenState[sid];
  delete _tabGenDoneAt[sid];
  _paintStateBadge(); _paintRailState();
}
/* 2026-11-11：按"真实还活着"的会话列表对账。队列里没有活任务的会话，状态一律清掉。
   只进不出的状态是 iPad 上「任务停了还显示正在思考」的另一半原因（另一半是 CSS 把 [hidden] 压掉了）。 */
function genBarReconcile(liveSids){
  var live = {};
  (liveSids||[]).forEach(function(s){ if(s) live[s]=1; });
  var changed = false;
  Object.keys(_tabGenState||{}).forEach(function(sid){
    if(!live[sid]){ delete _tabGenState[sid]; delete _tabGenDoneAt[sid]; changed = true; }
  });
  if(changed){ _paintStateBadge(); _paintRailState(); }
}
function genBarDone(mode, text, holdMs, sid){
  sid = sid || currentSession;
  if(sid){ _tabGenState[sid] = { mode: mode, text: text || '', ts: Date.now(), done: true }; _tabGenDoneAt[sid] = Date.now(); }
  if(sid) _hdrMetricCache[sid] = null;   // 一轮结束：下次刷新副标题拿到最新的上下文占用
  _paintStateBadge(); _paintRailState();
  if(sid && sid !== currentSession) return;  // 后台会话：只记状态，前台 DOM/按钮不受影响
  /* 同理不再清环（2026-11-13）：这里一清会把还没执行的 queue 呼吸灯一起抹掉。
     本轮结束由 durable 的 finishBar → refreshQueue() 按队列真源摘环。 */
  var bar=document.getElementById('genBar'); if(!bar) return;
  var ic=document.getElementById('genIcon'), tx=document.getElementById('genText');
  var icons={done:'✅',error:'⚠️',stopped:'⏹'};
  if(ic) ic.textContent=icons[mode]||'✅';
  if(tx) tx.textContent=text||'';
  if(_genTimerInt){ clearInterval(_genTimerInt); _genTimerInt=null; }
  _genLastEventTs = 0; // 完成/停止：结束长静默提示
  setSendState(false);
  // 完成状态停留 holdMs 后整条隐藏（AI 空闲时状态条不出现）
  setTimeout(function(){
    if(_msgState.streaming) return;
    var b2=document.getElementById('genBar'); if(!b2) return;
    b2.classList.remove('streaming');
    var tm2=document.getElementById('genTimer'); if(tm2) tm2.style.display='none';
    var ic2=document.getElementById('genIcon'), tx2=document.getElementById('genText');
    if(ic2) ic2.textContent='🤖';
    if(tx2) tx2.textContent='';
  }, holdMs!=null?holdMs:2200);
}
/* ── genBar 按会话恢复：切 tab / 刷新后，把状态条对齐到当前前台会话 ── */
function _syncGenBarToTab(sid){
  var bar = document.getElementById('genBar');
  if(!bar) return;
  var st = _tabGenState[sid];
  if(st && !st.done){
    // 该会话仍在流式（running 态）→ 恢复状态条（此时 sid===currentSession，会真正更新 DOM）
    genBarShow(st.mode, st.text, sid);
  } else {
    // done 或无状态 → 隐藏状态条，清掉上一个会话残留的 running 显示
    bar.classList.remove('streaming');
    var tm = document.getElementById('genTimer'); if(tm) tm.style.display='none';
    var ic = document.getElementById('genIcon'), tx = document.getElementById('genText');
    if(ic) ic.textContent='🤖';
    if(tx) tx.textContent='';
    if(_genTimerInt){ clearInterval(_genTimerInt); _genTimerInt=null; _genTimerStart=0; _genLastEventTs=0; }
  }
  _paintStateBadge(); _paintRailState();
}
/* ── 查询后端某会话是否仍在生成：刷新/切 tab 后恢复「正在继续生成…」提示 ── */
function _checkActiveGen(sid){
  if(!sid) return;
  fetch(apiUrl('/api/chat/active?session_id='+encodeURIComponent(sid)), { cache:'no-store', headers: monitorToken?{'X-Monitor-Token':monitorToken}:{} })
    .then(function(r){ return r.ok ? r.json() : null; })
    .then(function(d){
      if(!d || !d.active) return;
      // 后端仍在生成，但本地无流式状态（刷新/切 tab 丢失）→ 恢复提示；内容滚动由 pollSessionSync 轮询兜底
      if(!_tabStreaming[sid] && !(_tabGenState[sid] && !_tabGenState[sid].done)){
        genBarShow('resume', '', sid);
      }
    })
    .catch(function(){});
}
/* ── 状态条自愈（2026-11-12）────────────────────────────────────────
 * 任务在别处被取消（另一台设备点了停止、后台巡检清队、进程重启丢事件）时，
 * 生成状态条收不到终态事件，会永远挂在输入框上方——用户看到的就是「输入框顶上
 * 多一条绿线，怎么也消不掉」。这里每 15 秒对一次账：
 *   后端 /api/chat/active 说没在跑，队列里也没有该会话的 pending/running
 *   → 收掉条子（把该会话状态置成 done，避免迟到的旧事件又点亮）。
 * 真流式（_msgState.streaming 为真）一律不动，避免把正在跑的轮次误杀。
 */
function _genBarSweep(){
  var sid = currentSession; if(!sid) return;
  if(_msgState.streaming) return;
  var bar = document.getElementById('genBar');
  var st = _tabGenState[sid];
  var spinning = (bar && bar.classList.contains('streaming')) || (st && !st.done);
  if(!spinning) return;                       // 本来没亮，不用查网
  function hdr(){ return monitorToken ? {'X-Monitor-Token':monitorToken} : {}; }
  Promise.all([
    fetch(apiUrl('/api/chat/active?session_id='+encodeURIComponent(sid)), {cache:'no-store', headers:hdr()})
      .then(function(r){ return r.ok ? r.json() : null; }).catch(function(){ return null; }),
    fetch(apiUrl('/api/chat/queue'), {cache:'no-store', headers:hdr()})
      .then(function(r){ return r.ok ? r.json() : null; }).catch(function(){ return null; })
  ]).then(function(res){
    var act = res[0], q = res[1];
    if(act === null && q === null) return;    // 两端都拿不到：不做判断，宁可留着
    var live = !!(act && act.active);
    var jobs = (q && q.jobs) || [];
    if(!live && jobs.some(function(j){ return j && j.session_id===sid && (j.status==='pending' || j.status==='running'); })) live = true;
    if(live) return;
    if(_msgState.streaming) return;
    _genBarHideStale(sid);
  }).catch(function(){});
}
function _genBarHideStale(sid){
  sid = sid || currentSession; if(!sid) return;
  _tabGenState[sid] = { mode:'done', text:'', ts:Date.now(), done:true };
  _paintStateBadge(); _paintRailState();
  /* 陈旧自清也只管状态条，不碰气泡环（2026-11-13）：环归队列真源，
     这里清会把仍排在队里的 pending 呼吸灯一起抹掉。下一轮 refreshQueue 会按真相重标。 */
  if(_genTimerInt){ clearInterval(_genTimerInt); _genTimerInt=null; }
  _genLastEventTs = 0; _genTimerStart = 0;
  var bar=document.getElementById('genBar'); if(bar) bar.classList.remove('streaming');
  var tm=document.getElementById('genTimer'); if(tm) tm.style.display='none';
  var ic=document.getElementById('genIcon'), tx=document.getElementById('genText');
  if(ic) ic.textContent='🤖';
  if(tx) tx.textContent='';
  try{ setSendState(false); }catch(e){}
}
function autoResize(t){
  window.syncComposerOptionLocks?.();
  t.style.height='auto'; t.style.height=t.scrollHeight+'px';
  /* 2026-11-17 四态：右侧「麦 ⟷ 飞机」互斥靠 #chatInput.has-text 切。
     程序化写 value（转写回填、恢复草稿、插模板）不触发 input 事件，类会僵在原地，
     结果就是发完了麦回不来。autoResize 是所有「内容变了」路径的必经之地，在这里统同步。 */
  if(typeof _syncInputHasText==='function') _syncInputHasText();
  var btn=document.getElementById('sendBtn'); if(!btn) return;
  if(_msgState.streaming){
    _setSendBtnMode(btn, t.value.trim() ? 'send' : 'stop');   // 流式：有输入=发送本轮补充，无输入=停止
  } else {
    btn.disabled=!t.value.trim() && _pendingAttachments.length===0;
  }
}
/* 手机端工具条加号折叠：＋ 展开 / − 收起（桌面端隐藏按钮不受影响）。
   动画全在 CSS 侧（panel-navigation.css 的 .toolbar height/margin 平滑过渡），
   JS 只翻 class 和 aria。 */
function toggleToolbar(){
  var tb=document.getElementById('toolbar'), tg=document.getElementById('toolbarToggle');
  if(!tb) return;
  var showing=tb.classList.contains('visible');
  /* 2026-11-21 第四轮：占位切换与视觉动画解耦。
     展开 = height 瞬时 0→46（占位一次到位）+ transform/opacity 合成层淡入；
     收起 = 加 .hiding 淡出下沉，.hiding 是 position:absolute 脱离文档流，
            占位立即释放（composer 变矮、消息区同步下落），transitionend 后
            移除 .hiding 恢复 static。不再喊 freeze——占位切换瞬时，ResizeObserver 只触发一次。 */
  if(showing){
    tb.classList.remove('visible');
    tb.classList.add('hiding');
    if(tg){tg.setAttribute('aria-expanded','false');tg.setAttribute('aria-label','展开输入工具');}
  }else{
    tb.classList.remove('hiding');
    tb.classList.add('visible');
    if(tg){tg.setAttribute('aria-expanded','true');tg.setAttribute('aria-label','收起输入工具');}
    if(typeof window.__recalcComposerH==='function') window.__recalcComposerH();
  }
}
/* 收起淡出完成（opacity transitionend）→ 移除 .hiding 恢复 static 折叠态，再重算留白。
   只认 opacity：transform 也会触发 transitionend，但它和占位无关。 */
(function(){
  function onTbEnd(e){
    if(e.target && e.target.id!=='toolbar') return;
    if(e.propertyName!=='opacity') return;
    var tb=document.getElementById('toolbar');
    if(tb && tb.classList.contains('hiding') && !tb.classList.contains('visible')){
      tb.classList.remove('hiding');
      if(typeof window.__recalcComposerH==='function') window.__recalcComposerH();
    }
  }
  function hook(){
    var tb=document.getElementById('toolbar');
    if(tb) tb.addEventListener('transitionend', onTbEnd);
  }
  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded', hook);
  else hook();
})();
/* 桌面工具条历来是常开的，现在由 .visible 控高度，得在进页面时补上这个类；
   窄屏保持折叠，等拇指去点。放在 DOMContentLoaded 里，脚本加载时机不确定。 */
(function(){
  function seed(){
    if(window.innerWidth<=820) return;
    var tb=document.getElementById('toolbar'), tg=document.getElementById('toolbarToggle');
    if(!tb || tb.classList.contains('visible')) return;
    tb.classList.add('visible');
    if(tg){tg.setAttribute('aria-expanded','true');tg.setAttribute('aria-label','收起输入工具');}
  }
  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded', seed);
  else seed();
})();
/* 回车行为：桌面回车=发送；手机（触屏/窄屏）回车=换行，发送只交给小飞机按钮 */
/* 触屏判定只管「UI 要不要放大」；回车键行为必须只按屏幕宽度分 —— 带触摸屏的笔记本
 * (pointer:coarse 为真) 曾被当成手机，于是 PC 上回车换行不发送。 */
function _isTouchNarrow(){ return window.matchMedia('(pointer:coarse)').matches || window.innerWidth<=820; }
function _isNarrowScreen(){ return window.innerWidth<=820; }
function onKey(e){
  if(e.key!=='Enter' || e.isComposing || e.keyCode===229) return;
  if(window.__forceNewlineOnEnter) { return; }          // 调试/特殊场景强制换行
  if(_isNarrowScreen()){ return; }                       // 窄屏（手机）：默认插入换行，发送交给小飞机
  // PC：Enter 发送，Shift+Enter 换行（走浏览器默认）
  if(!e.shiftKey){ e.preventDefault(); sendChat(); }
}
/* ── 联网开关（webnet）───────────────────────────────────────────────
 * 控制「本轮是否允许调用联网工具」。
 * 默认开；状态存 localStorage `fnos_webnet`（'0' = 关，其余 = 开）。
 * 微信等通道侧无此开关 → 始终联网（hermes-weixin 核心工具集自带 web_search/web_extract）。
 *
 * 实现说明：面板聊天走网关 /v1/chat/completions，该端点按 config.yaml 的
 * platform_toolsets 统一装配工具集，**不支持按请求禁用某个工具集**。因此关闭
 * 联网时用 system 注入硬约束实现 —— 与面板现有的 persona / 技能 / 连接器注入
 * 由各自会话快照和后端能力承载；这里不再拼接全局团队/工作流提示词。
 */
var _webNetOn = (localStorage.getItem('fnos_webnet') !== '0');
var WEB_OFF_RULE = '\n\n【联网搜索已关闭 · 用户手动关闭】本轮不要调用 web_search 和 web_extract 去检索或抓取网络内容。可以直接用本地文件、记忆、已装技能和自身知识回答；其他工具（读写文件、代码执行、图像生成、语音、MCP 服务等）都不受此限制，照常用。如果判断必须上网搜索才能准确回答，直接说「联网搜索已关闭，要我打开吗？」然后停下，不要硬编。不要假装搜索过，不要编造链接和来源。';

function webNetOn(){ return _webNetOn; }
/* 2026-11-16：输入框右侧那个联网小球删了，联网并进了工具栏「能力」面板。
   这里保留函数名（别处可能还在调），但动作换成刷新能力 chip ——
   关联网时 chip 会顶在最前面提醒「联网已关」，比一个小圆球显眼。
   旧页面上如果还留着 #btnWebNet（浏览器缓存），顺手也更新一下，不至于两边不一致。 */
function renderWebNet(){
  var b = document.getElementById('btnWebNet');
  if(b){
    b.style.color = _webNetOn ? 'var(--accent,#4f8cff)' : 'var(--muted,#999)';
    b.style.opacity = _webNetOn ? '1' : '0.4';
    var label = _webNetOn ? '联网搜索：开（点击关闭）' : '联网搜索：关（点击开启）';
    b.setAttribute('data-tip', label);
    b.setAttribute('aria-label', label);
    b.title = label;
  }
  if(window.capabilityChipRefresh) window.capabilityChipRefresh();
}
function toggleWebNet(){
  _webNetOn = !_webNetOn;
  try { localStorage.setItem('fnos_webnet', _webNetOn ? '1' : '0'); } catch(e){}
  renderWebNet();
  toast(_webNetOn ? '🌐 联网搜索已开：本轮可以上网找资料' : '🚫 联网搜索已关：本轮不搜网，其他工具照用');
}

function sendChat(){
  var ta=document.getElementById('chatInput');
  var text=ta.value.trim();
  // 命令 chip：带上 /cmd 前缀再走分发
  if(window.__slashPending && window.__slashPending.n){
    text='/'+window.__slashPending.n+(text?' '+text:'');
    if(window.slashClearChip) window.slashClearChip();
  }
  if(!text && _pendingAttachments.length===0) return;
  if (!_msgState.streaming) genBarReset(currentSession);
  ta.value=''; ta.style.height='auto'; if(typeof _syncInputHasText==='function') _syncInputHasText();
  window.syncComposerOptionLocks?.();   // 清空后麦必须立刻回来（这条路径不走 autoResize）
  var btn=document.getElementById('sendBtn'); if(btn && !_msgState.streaming) btn.disabled=true;
  if(text.charAt(0)==='/'){ handleSlashCommand(text); return; }
  // 圆桌讨论模式
  if(_rtState.active && currentSession===_rtState.sessionId){ rtSend(text); window.panelClearSentDraft?.(currentSession); return; }
  sendRaw(text, {fromComposer:true, delivery:'auto'});
}

/* 真实发送：流式对话（SSE / XHR 降级） */
/* Compatibility hook retained for older extensions; session roles and plans are server-owned. */
function injectExpertSystem(sys){ return sys||''; }

function sendRaw(text){
  var attachments = _pendingAttachments.slice();
  _pendingAttachments = [];
  renderAttachChips();
  var body = document.getElementById('chatBody');
  if(!body) return;

  // 注入引用上下文
  var quoteHtml = '';
  /* 气泡只显示用户自己打的话；带【引用上下文】的那份只发给模型。
     2026-11-29：画板发消息时 ta.value 是【画板生图】注入文，当次气泡直接显示
     就是一大坨机械话，所以这里也过一遍 stripInjections —— 剥成「提示词：」后面
     用户真正想画的那句话，和历史渲染保持一致。 */
  var askText = (typeof stripInjections === 'function') ? stripInjections(text) : text;
  if(!askText) askText = text;
  if(_currentQuote){
    quoteHtml = '<div class="quote-block"><div class="quote-label">引用</div>' + escapeHtml(_currentQuote) + '</div>';
    text = '【引用上下文】\n' + _currentQuote + '\n\n【用户追问】\n' + text;
    clearQuote();
  }

  var userDiv = document.createElement('div'); userDiv.className='msg user';
  var chips = attachments.map(function(a){
    if(a.type && /^audio\//.test(a.type)){
      return voicePlayerHTML(chatImgSrc(a.url), '');
    }
    return '<span class="attach-chip">📎 '+esc(a.name||'附件')+'</span>';
  }).join(' ');
  /* 2026-11-20：这里原来有个「🎯 纠偏」小标，靠 _pendingRedirect 点亮。
     但那个变量全仓没有一处置 true，标永远不出现；而且回复中发的消息现在
     走持久队列（后端返回 queued），不是改写当前这一轮，叫纠偏是错的。已删。 */
  var liveUserName=typeof chatUserName==='function'?chatUserName():'你';
  userDiv.innerHTML = '<div class="chat-sender">'+liveUserName+'</div><div class="msg-bubble">'+quoteHtml+escapeHtml(askText).replace(/\n/g,'<br>')+(chips?'<div style="margin-top:6px">'+chips+'</div>':'')+'</div><div class="msg-actions"><button class="msg-act-btn" onclick="copyMsg(this)" title="复制"><svg viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 0-2-2V4a2 2 0 0 0 2-2h9a2 2 0 0 0 2 2v1"/></svg>复制</button><button class="msg-act-btn" onclick="quoteMsg(this)" title="引用回复"><svg viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>引用</button></div><div class="msg-meta">'+liveUserName+' · '+fmtDateTime(Date.now())+'</div>';
  body.appendChild(userDiv); followChatBottom();
  condenseChatBody();

  var asst = document.createElement('div'); asst.className='msg assistant';
  var _tcHidden = (PV.Store.load().chat || {}).tools_hidden;
  var _tcStyle = _tcHidden ? ' style="display:none"' : '';
  asst.innerHTML = '<div class="chat-sender">'+chatSenderName()+'</div>'+
    '<div class="msg-bubble">'+
      '<div class="md-text"><span class="cursor-blink">|</span></div>'+
      /* 状态条：正文之下、工具调用之上（2026-11-13 第 40 条） */
      '<div class="msg-statusbar" hidden></div>'+
      '<details class="tool-calls" data-box="live-'+Date.now().toString(36)+'"'+(_tcStyle?'' : ((window.ToolCard && ToolCard.cfg().expanded) ? ' open':''))+_tcStyle+'>'+
        (window.ToolCard ? ToolCard.summaryHTML('工具调用')
                         : '<summary class="tool-summary"><span class="tc-ico">🛠</span><span class="tc-text">工具调用</span></summary>')+
        '<div class="tool-list"></div></details>'+
      '<div class="chat-info"></div>'+
    '</div>'+
    '<div class="msg-meta">'+chatSenderName()+' · '+fmtDateTime(Date.now())+'</div>';
  body.appendChild(asst); followChatBottom();
  var mdEl = asst.querySelector('.md-text');
  var toolBox = asst.querySelector('.tool-calls');
  var toolList = asst.querySelector('.tool-list');
  var toolSummary = asst.querySelector('.tool-summary');
  var infoEl = asst.querySelector('.chat-info');
  var fullText = '';
  /* 2026-12-02：clarify 卡片插进正文中间后，气泡只画「卡片之后那一段」。
     fullText 仍是整轮全文（复制/Fork/data-content 要用），_tailFrom 是切点。 */
  var _tailFrom = 0;
  /* 2026-12-06（主人第 7 条）：这一轮从流里收到的错误原文。onError 写进正文后
     onDone 会用空正文盖掉，所以必须自己留一份，收尾时交给状态条的折叠区。 */
  var _liveErr = '';
  var _genToolUsed = [];   // 本轮使用的工具/技能（自动沉淀到知识库）
  var _genDeltaSeen = false;   // 首个内容块标记（状态条 thinking→generating 只切一次）
  var _genToolRunningIds = {}; // 运行中的工具集合：状态条与工具执行实时同步（调用中/写代码）
  var _genToolResumeTimer = null; // 工具全部结束后延迟恢复“思考/回复”状态，避免连发工具时闪烁
  var toolCards = {};
  var toolCount = 0;
  function updateToolSummary(){
    if(!toolSummary) return;
    var txt = toolSummary.querySelector('.tc-text');
    /* 标题文字全站只用 ToolCard.boxText：历史、流式、durable 增量同一个句式，
       「已调用 N 个工具 · k 个执行中」。以前这里自己拼，和历史对不上。 */
    if(txt){
      var running = 0;
      for(var k in _genToolRunningIds){ if(_genToolRunningIds[k]) running++; }
      txt.textContent = (window.ToolCard ? ToolCard.boxText(toolCount, running) : ('已调用 '+toolCount+' 个工具'));
    }
    /* 开合状态完全交给 <details>（2026-11-13 第 39 条），这里不再维护第二份 */
  }

  if(!currentSession){
    // 团队模式或工作流启用时，自动创建的会话归入 team 分组
    var _ext = _cfg.extensions || {};
    var _aid = currentAgent || 'default';
    fetch(apiUrl('/api/sessions'), { method:'POST', headers: monitorToken?{'X-Monitor-Token':monitorToken}:{} })
      .then(function(r){ return r.json(); })
      .then(function(s){ _sessions.unshift(s); currentSession=s.id; _applyPendingModel(s.id); _openTabs.push(s.id); persistTabs(); renderSessionTabs(); renderRail(); updateHeader(); doStream(); })
      .catch(function(){ toast('创建会话失败'); mdEl.textContent='⚠ 无法创建会话'; });
  } else {
    doStream();
  }

  function doStream(){
    var sid = currentSession;  // 捕获：本会话的 sid（后台流式继续时切换不影响这里的 sid）
    /* 2026-12-02：把这轮对话的气泡切成「卡片前 / 卡片后」两段。
       panel-clarify.js 挂卡片前先调它：已有正文留在上面一条新气泡里，
       返回当前气泡当锚点（卡片插在它前面），后续 delta 从空正文接着画。
       以前卡片 append 在整轮回复末尾，流式期间一直占着屏幕最底部，
       新正文只能往上长，用户怎么滚都到不了底。 */
    var _clarifyHook = function(sid2){
      if(sid2 && sid2 !== sid) return null;
      if(!fullText) return asst;          // 还没出正文：卡片直接放气泡前面
      var pre = document.createElement('div');
      pre.className = 'msg assistant pw-clarify-pre';
      pre.innerHTML = '<div class="chat-sender">' + chatSenderName() + '</div>' +
        '<div class="msg-bubble"><div class="md-text">' +
        mdEl.innerHTML.replace(/<span class="cursor-blink">\|?<\/span>/g, '') +
        '</div></div>';
      asst.parentNode.insertBefore(pre, asst);
      _tailFrom = fullText.length;
      mdEl.innerHTML = '<span class="cursor-blink">|</span>';
      followChatBottom();
      return asst;
    };
    window.pwClarifyAnchor = _clarifyHook;
    _chatHTML[sid] = _chatHTML[sid] || '';  // 初始化缓存（防止首次流式就被清空）
    _tabStreaming[sid] = true; renderSessionTabs();
    genBarShow('thinking','', sid);
    setBubbleStatus(asst,'thinking');
    // Expert and expression snapshots come from the server. Turn-specific context
    // belongs to the current user message, preserving the stable system prefix.
    var sys = '';
    /* 联网关闭 → 硬约束进 system prompt（不污染对话历史，只作用于本轮）。
       2026-11-16 之前 WEB_OFF_RULE 定义了却从没被任何地方引用：输入框右侧那个
       小球点得动、toast 也弹、localStorage 也存，但请求里一个字都没带 —— 用户
       关了半天以为不联网了，其实照样联网。这里把它真正接上线。 */
    if (!_webNetOn) sys += WEB_OFF_RULE;
    var turnContext = [];
    if(_activeSkills.length)turnContext.push('本轮希望参考的已安装技能：'+_activeSkills.join('、')+'。请先确认实际可用。');

    if(_selectedConnector){var selectedConnection=(_connState.list||[]).find(c=>c.kind===_selectedConnector&&c.configured);if(selectedConnection)turnContext.push('本轮涉及已配置的连接器：'+selectedConnection.name+'。只使用实际工具定义里存在的对应能力。');}
    /* 本轮在「能力」面板里勾的能力 —— 告诉模型这台机器上真配了什么，别答「我没有生图能力」 */
    if(window.capabilityTurnContext){var _capCtx=window.capabilityTurnContext();if(_capCtx)turnContext.push(_capCtx);}
    var messageText=text+(turnContext.length?'\n\n【本轮参考上下文】\n'+turnContext.join('\n'):'');
    var payload = {
      session_id: sid,
      message: buildMessageContent(messageText, attachments),
      system: sys
    };
    var _sessModel = _getSessionModel(sid);
    if(_sessModel){
      if(typeof _sessModel === 'object' && _sessModel.model){
        payload.model = _sessModel.model;
        if(_sessModel.provider) payload.provider = _sessModel.provider;
      } else {
        payload.model = _sessModel;
      }
    }
    /* provider 提示（2026-11-16）：生图模型往往只挂在某个中转 provider 上，
       光给模型名不带 provider，网关会拿默认 provider 去调，直接找不到模型。
       画板通过 _cvProviderHint[sid] 传进来，不改 _selectedModelMap 的类型，
       免得模型按钮那套把对象当字符串显示。 */
    if(payload.model && !payload.provider && window._cvProviderHint && window._cvProviderHint[sid]){
      payload.provider = window._cvProviderHint[sid];
    }
    /* 思考强度（2026-11-20 建，2026-11-21 改为「每个会话都显式带档位」）：
       面板这边不再有「跟随服务商默认」这一档 —— 不发 model_options 时后台日志只能
       记 reason=-、用量页只能写「未记」，谁也说不清这一轮到底思没思考。
       现在默认关（off）也会发 {enabled:false}，日志里永远是真实档位。 */
    var _rLevel = (typeof _getSessionReasoning==='function') ? _getSessionReasoning(sid) : 'off';
    if(_rLevel){
      payload.model_options = { reasoning: (_rLevel==='off' ? { enabled:false } : { enabled:true, effort:_rLevel }) };
    }
    /* 新一轮开始：上一轮遗留的流式标记清零，别把上一轮的降级贴到这一轮气泡上 */
    streamChat(payload, {
      onTurn: function(turn){ asst._bubbleTurn=turn; paintBubbleTurn(asst,turn,asst._bubbleActivity); },
      onDelta: function(d){
        fullText += d;
        _genLastEventTs = Date.now();
        // 第一次收到内容：若无运行中工具则状态条切到“正在回复”（工具执行中保持工具状态）
        if(!_genDeltaSeen && !Object.keys(_genToolRunningIds).length){ _genDeltaSeen=true; genBarShow('generating','', sid); }
        else _genDeltaSeen = true;
        /* 气泡状态栏与标题旁徽标同源：工具在跑就别抢，正文一到就换成「正在回复」 */
        if(!Object.keys(_genToolRunningIds).length) setBubbleStatus(asst,'generating');
        /* 流式期间就把标记抽掉，别等 onDone —— 流被硬掐断时 onDone 根本不来，
           标记会原样留在正文底部（2026-11-13 用户实测）。chip 同步补上。 */
        _throttledRender(sid, function(){
          var parsed = splitSysMarkers(fullText.slice(_tailFrom));
          mdEl.innerHTML = renderMarkdown(parsed.text, true);
          if(parsed.fallback){
            var reading = asst._bubbleTurn || {phase:'running', startedAt:asst._turnStartTime, attempts:[]};
            paintBubbleTurn(asst, window.ChatesTurnCompat.withReportedFallback(reading, parsed.fallback), asst._bubbleActivity);
          }
          setBubbleFlags(asst, parsed.flags);
          if(autoScrollActive()) followChatBottom();
          _chatHTML[sid] = (window.pwClarifyCapture ? window.pwClarifyCapture(sid, body) : body.innerHTML);
        }, 100);
        // 流式语音朗读：自动朗读开启时边生成边逐句朗读（首个 delta 打开 WS，增量持续喂给服务端按句合成）
        if(localStorage.getItem('fnos-voice-autoplay') === '1'){
          if(!_voiceStream.active){ _voiceStreamOpen(); }
          _voiceStreamFeed(d);
        }
      },
      onReasoning: function(r){
        _genLastEventTs = Date.now();
        // 推理模型思考过程：无运行中工具时显示思考中（工具执行中保持工具状态）
        if(!Object.keys(_genToolRunningIds).length) genBarShow('reasoning','', sid);
        if(!Object.keys(_genToolRunningIds).length) setBubbleStatus(asst,'reasoning');
        var rb = asst.querySelector('.reasoning-block');
        if(!rb){
          rb = document.createElement('div');
          rb.className = 'reasoning-block';
          rb.innerHTML = '<div class="reasoning-head">💭 思考过程</div><div class="reasoning-text"></div>';
          mdEl.parentNode.insertBefore(rb, mdEl);
        }
        rb.querySelector('.reasoning-text').textContent += r;
        rb.scrollTop = rb.scrollHeight;
        _throttledRender(sid + '::reason', function(){ if(autoScrollActive()) followChatBottom(); _chatHTML[sid] = (window.pwClarifyCapture ? window.pwClarifyCapture(sid, body) : body.innerHTML); }, 150);
      },
      onTool: function(tp){
        // 状态条与工具执行实时同步：按工具类型显示（Agent/写代码/搜索/浏览…），全部完成→恢复思考/回复
        _genLastEventTs = Date.now();
        if(tp.tool && _genToolUsed.indexOf(tp.tool) < 0) _genToolUsed.push(tp.tool);   // 收集技能/工具（自动沉淀）
        var _running = !(tp.status==='done'||tp.status==='completed'||tp.status==='finish'||tp.status==='finished');
        var _tid = tp.toolCallId || tp.tool || 'tool';
        if(_running){
          if(_genToolResumeTimer){ clearTimeout(_genToolResumeTimer); _genToolResumeTimer=null; }
          _genToolRunningIds[_tid] = true;
          var _gs = genToolState(tp.tool);
          genBarShow(_gs.icon, _gs.text, sid);
          setBubbleStatus(asst,'tool', _gs.text, BubbleStatus.icon(_gs.icon));
        } else {
          delete _genToolRunningIds[_tid];
          if(!Object.keys(_genToolRunningIds).length && !_genToolResumeTimer){
            // 全部工具完成：延迟恢复，避免连续工具间闪烁
            _genToolResumeTimer = setTimeout(function(){
              _genToolResumeTimer = null;
              if(!_msgState.streaming) return;  // 已停止/结束：不重新显示
              if(Object.keys(_genToolRunningIds).length) return;  // 期间又有新工具启动
              if(_genDeltaSeen) genBarShow('generating','', sid);
              else genBarShow('thinking','', sid);
              if(_genDeltaSeen) setBubbleStatus(asst,'generating');
              else setBubbleStatus(asst,'thinking');
            }, 300);
          }
        }
        // 技能调用渲染为 chip（Issue #9），不占完整工具卡片
        if(tp.skill || (tp.tool && /skill/i.test(tp.tool))){
          var sName = tp.toolZh || tp.name || tp.tool || '技能';
          var chip = document.createElement('span');
          chip.className = 'skill-invoke-chip';
          chip.textContent = '🧩 ' + sName;
          toolList.appendChild(chip);
          updateToolSummary();
          if(autoScrollActive()) followChatBottom();
          _chatHTML[sid] = (window.pwClarifyCapture ? window.pwClarifyCapture(sid, body) : body.innerHTML);
          return;
        }
        var id = tp.toolCallId || tp.tool || 'tool';
        var card = toolCards[id];
        if(!card){
          /* 原生 <details>：开合由浏览器负责，一次点击就切，不存在双写反转 */
          card = document.createElement('details');
          card.className = 'tool-call';
          card.setAttribute('data-tk', id);
          if(tp.toolCallId) card.setAttribute('data-tid', tp.toolCallId);
          card.innerHTML = '<summary class="tool-head"></summary><div class="tool-body"></div>';
          toolList.appendChild(card);
          toolCards[id] = card;
          toolCount++;
        }
        /* 同一工具会多次推送事件（start → done → result）：原地改内容，不重建元素，
           否则用户刚点开的卡片会被重建回默认收起。markup 全站唯一实现见 js/chat/toolcard.js */
        if(window.ToolCard) ToolCard.upsert(card, tp);
        if(window.ToolUI) ToolUI.paint(toolBox);
        updateToolSummary();
        // 流式进行中（有运行中的工具）保持展开；全部完成后折叠
        // 尊重设置：tools_collapse 开启时始终折叠，tools_hidden 开启时保持隐藏
        var _chat = (PV.Store.load().chat) || {};
        if(_chat.tools_collapse && window.ToolUI) ToolUI.defaultClosed(toolBox); // 强制折叠只在用户没点过时生效
        if(_chat.tools_hidden) toolBox.style.display='none';
        if(autoScrollActive()) followChatBottom();
        _chatHTML[sid] = (window.pwClarifyCapture ? window.pwClarifyCapture(sid, body) : body.innerHTML);
      },
      onInfo: function(i, pkt){
        if(!i || (asst._bubbleTurn && pkt?.turn_progress)) return;
        _genLastEventTs=Date.now();
        // 重连等信息同步到状态条（图标 🔄）
        if(/重连/i.test(String(i)) && !Object.keys(_genToolRunningIds).length) genBarShow('retry','', sid);
        /* 「连接中断，正在重连(1/5)…」这类真提示归状态栏 alert 档：气泡里只出现一次 */
        if(/重连|连接中断|恢复进度/i.test(String(i))){
          setBubbleStatus(asst,'alert',String(i),BubbleStatus.icon('retry'));
          infoEl.style.display = 'none'; infoEl.innerHTML = '';
        } else if(String(i)){
          /* 纯进度类 info（正在思考 / 正在执行 / 正在等待…）气泡顶部状态栏已经在写，
             底部 .chat-info 再写一遍就是两个「正在思考」（2026-11-13 用户截图）。
             这里只放状态栏表达不了的提示。 */
          var _prog = new RegExp('^('+BubbleStatus.NOTE.progressPrefixes.join('|')+')').test(String(i).trim());
          if(_prog){
            infoEl.style.display = 'none'; infoEl.innerHTML = '';
          } else {
            infoEl.innerHTML = '<span class="info-dot"></span>'+escapeHtml(i);
            infoEl.style.display = 'flex';
          }
        }
        followChatBottom();
        _chatHTML[sid] = (window.pwClarifyCapture ? window.pwClarifyCapture(sid, body) : body.innerHTML);
      },
      onUsage: function(u){
        if(!u) return;
        var meta = asst.querySelector('.msg-meta');
        if(meta){
          var t = (u.total_tokens!=null) ? u.total_tokens
                : ((u.prompt_tokens||0) + (u.completion_tokens||0));
          meta.textContent = chatSenderName()+' · '+fmtDateTime(Date.now())+' · ' + t + ' tokens';
        }
      },
      onError: function(err){ var _raw = String(err||''); _liveErr = _raw; var _needCfg = /No inference provider configured/i.test(_raw); var _html = _needCfg ? '⚠ 尚未配置模型服务：请先到「模型」页添加模型供应商并填写 API Key。<br><span style="font-size:11px;opacity:.8">（网关返回：'+esc(_raw)+'）</span>' : '⚠ '+esc(_raw); mdEl.innerHTML = '<span class="error-text">'+_html+'</span>' + (_needCfg ? '<div style="margin-top:8px"><button onclick="gotoProviderConfig()" style="padding:5px 12px;border-radius:8px;border:1px solid var(--red);background:transparent;color:var(--red);cursor:pointer;font-size:12px">去配置模型 →</button></div>' : ''); if(_needCfg) renderConfigBanner(); genBarDone('error','回复出错', null, sid); _tabStreaming[sid]=false; renderSessionTabs(); clearBubbleStatus(asst,0); _chatHTML[sid] = (window.pwClarifyCapture ? window.pwClarifyCapture(sid, body) : body.innerHTML); _voiceStreamStop(); },
      onDone: function(aborted){
        _flushStreamRender(sid); _flushStreamRender(sid + '::reason');
        _tabStreaming[sid]=false; renderSessionTabs();
        if(aborted) _voiceStreamStop();
        /* 收尾：正文里的「（执行已中断）」「📦 已自动压缩」抽成 chip，手动停止也折成 chip，
           气泡状态栏同时退场 —— 不留一行活的状态挂在最底下。 */
        var _fin = splitSysMarkers(fullText.slice(_tailFrom)), _finalText = _fin.text;
        mdEl.innerHTML = renderMarkdown(_finalText);
        /* 这轮的补问钩子只对「正在流的这一轮」有效，收尾即摘，别让下一轮
           的卡片误切一条已经画完的气泡。 */
        if(window.pwClarifyAnchor === _clarifyHook) window.pwClarifyAnchor = null;
        /* 正文空、工具跑过：别把气泡留成一条光秃秃的「已调用 N 个工具」（2026-11-13）。 */
        /* 2026-11-13 用户第 45 条：这句并进下面那枚「已停止」标记，不再单独占一行。
           以前气泡里上头「⏹已停止」、底下「这一轮没有产出正文…」，同一件事说两遍。 */
        var _en = asst.querySelector('.msg-empty-note');
        if(_en) _en.remove();
        var turn=asst._bubbleTurn;
        if(!turn || turn.phase==='running') turn=Object.assign({},turn,{phase:aborted?'stopped':_liveErr?'failed':'done',detail:_liveErr || (turn && turn.detail) || ''});
        turn=window.ChatesTurnCompat?.withReportedFallback?.(turn,_fin.fallback) || turn;
        asst._bubbleTurn=turn;
        paintBubbleTurn(asst,turn);
        setBubbleFlags(asst,_fin.flags.filter(function(f){return !_isEndFlag(f) && f.key!=='degraded';}));
        fullText = fullText.slice(0, _tailFrom) + _finalText;
        infoEl.style.display = 'none';
        // 生成状态条：显示“回答完成 / 已停止”，短暂停留后恢复默认
        genBarDone(turn.phase==='stopped'?'stopped':turn.phase==='failed'?'error':'done', BubbleStatus.buildModel(turn).label, null, sid);
        // 完成后折叠工具区（Issue #8）；若仍有运行中的工具则保持展开（除非「始终折叠」开启）
        if(toolBox){
          /* 收尾时把还挂着「执行中…」的卡片结清（2026-11-13）：流被掐断后
             done 事件不会再来，那些卡片会永远展开、永远印「执行中…」，
             同一屏里就成了有的开着有的闭着。 */
          var _stale = toolList.querySelectorAll('.tool-call.running');
          for(var _si=0;_si<_stale.length;_si++){
            var _sc=_stale[_si];
            _sc.classList.remove('running');
            /* 用户没手动开过才收起来；开过的保留（意愿记在 ToolCard.state） */
            if(_sc.tagName==='DETAILS' && !(window.ToolCard && ToolCard.state.card[_sc.getAttribute('data-tk')]!==undefined)) _sc.open=false;
            /* 第 43 条：完成态的「已完成」绿字删掉，只留标题变绿（data-state 驱动）。
               第 49 条（2026-11-13）：「已中断」这三个字也删了——中断靠标题变橙表达，
               文字与颜色是同一件事，印两遍就是啰嗦。 */
            var _ss=_sc.querySelector('.tool-status');
            if(_ss) _ss.remove();
            _sc.setAttribute('data-state', aborted ? 'interrupted' : 'done');
          }
          var anyRunning = toolList.querySelector('.tool-call.running');
          var _ch2 = (PV.Store.load().chat) || {};
          if(_ch2.tools_collapse && window.ToolUI) ToolUI.defaultClosed(toolBox);
          if(window.ToolUI) ToolUI.paint(toolBox);   // 收尾重绘：折叠态以用户意愿为准
          updateToolSummary();
        }
        scheduleChatFollow();
        _msgState.streaming=false; _msgState.abortCtrl=null;
        // 添加操作按钮（播放/引用/Fork）
        asst.setAttribute('data-content', fullText.replace(/\n/g,'&#10;').replace(/"/g,'&quot;'));
        var actBar=document.createElement('div'); actBar.className='msg-actions';
        actBar.innerHTML='<button class="msg-act-btn" onclick="speakMsg(this)" title="语音播放"><svg viewBox="0 0 24 24"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>播放</button>' +
          '<button class="msg-act-btn" onclick="quoteMsg(this)" title="引用回复"><svg viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>引用</button>' +
          '<button class="msg-act-btn" onclick="forkMsg(this)" title="Fork 新话题"><svg viewBox="0 0 24 24"><circle cx="12" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><circle cx="18" cy="6" r="3"/><path d="M18 9v1a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V9"/><path d="M12 12v3"/></svg>Fork</button>';
        asst.insertBefore(actBar, asst.querySelector('.msg-meta'));
        // 自动朗读：流式朗读已激活则发 done 收尾（边生成已边朗读完，不重复整段）；未激活回退整段朗读
        if(!aborted && fullText && localStorage.getItem('fnos-voice-autoplay') === '1'){
          if(_voiceStream.active){ _voiceStreamDone(); }
          else {
            var _spkBtn = actBar.querySelector('.msg-act-btn');
            if(_spkBtn){ setTimeout(function(){ try{ speakMsg(_spkBtn); }catch(e){} }, 350); }
          }
        }
        /* 卡片之后一个字都没再出、也没跑工具：这条续接气泡就是空壳，撤掉。
           卡片自己已经落在正文末尾，留着空壳等于凭空多一条「助手」空泡。 */
        if(_tailFrom > 0 && !_finalText.trim() && !toolCount && asst.parentNode){
          asst.parentNode.removeChild(asst);
        }
        _chatHTML[sid] = (window.pwClarifyCapture ? window.pwClarifyCapture(sid, body) : body.innerHTML);  // 完成后同步缓存
        condenseChatBody();
        loadSessions();

      }
    });
  }
}
function buildMessageContent(text, attachments){
  var imgs=[], files=[], fileNames=[];
  (attachments||[]).forEach(function(a){ if(a.type && a.type.indexOf('image/')===0) imgs.push(a.url); else {files.push(a.url);fileNames.push(a.name||'附件');} });
  return { text: text||'', images: imgs, files: files, file_names:fileNames };
}

/* 流式聊天：WebSocket 主通道（抗代理超时 + 自动重连），SSE/XHR 降级 */
function wsChatUrl(sid){
  var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return proto + '//' + location.host + apiUrl('/api/chat/ws') + '?session_id=' + encodeURIComponent(sid) + '&token=' + encodeURIComponent(monitorToken || '');
}
function streamChat(payload, cb){
  /* 思考强度兜底（2026-11-21）：面板真正的发送入口是这里，不是上面 doStream
     —— doStream 只在页面首次加载 / 新建会话时跑一次，日常每条消息都走本函数。
     所以档位必须在这里挂，且必须「请求体没有才补」，不覆盖调用方显式传的。 */
  try{
    if(payload && !payload.model_options){
      var _rsid = payload.session_id || payload.session || currentSession;
      var _rlv = (typeof _getSessionReasoning==='function') ? _getSessionReasoning(_rsid) : 'off';
      if(_rlv){
        payload.model_options = { reasoning: (_rlv==='off' ? { enabled:false } : { enabled:true, effort:_rlv }) };
      }
    }
  }catch(e){}
  genBarReset((payload && (payload.session_id||payload.session)) || currentSession);
  _msgState.streaming = true;
  setSendState(true);   // 发送按钮 → 红色「停止」按钮（点击 onSendOrStop → chatStop 全链路中断）
  var done = false;
  var ws = null;
  var fallbackTimer = null;
  var wsOpened = false;
  var reconnectAttempts = 0;
  var maxReconnects = 3;  // 最多自动重连 3 次
  var reconnectDelay = 2000; // 首次重连延迟 2s

  function finish(){
    if(done) return; done = true;
    clearTimeout(fallbackTimer);
    chatIdleStop();
    _msgState.streaming = false; _msgState.abortCtrl = null; _msgState.ws = null;
    setSendState(false);   // 无论何种路径收尾，按钮都复位为发送态（幂等）
  }
  function handleMsg(p){
    /* 【2026-11-29】工具执行期的心跳：服务端在工具跑的时候每 20s 推一条，
       前端收到就当「还活着」重置 6 分钟看门狗，同时把气泡的计时基准保住
       （bubble 的 data-start 不因为心跳被重置，只是别被看门狗判成断了）。 */
    if(p.keepalive){
      chatIdleArm();
      /* tool_running 里是当前在跑的工具名；不刷到界面上（每 20s 一条会吵），
         只用来证明连接还活着。真要看工具进度，tool_progress 事件已经够了。 */
      return;
    }
    chatIdleArm();   // 任何业务事件都算「还活着」，把看门狗往后推
    if(p.delta) cb.onDelta(p.delta);
    else if(p.reasoning && cb.onReasoning) cb.onReasoning(p.reasoning);
    else if(p.tool_progress) cb.onTool(p.tool_progress);
    else if(p.clarify){ if(window.pwClarifyAsk) window.pwClarifyAsk(p.clarify,currentSession); }
    else if(p.error) cb.onError(p.error);
    else if(p.turn) cb.onTurn?.(p.turn);
    else if(p.info) cb.onInfo(p.info, p);
    else if(p.usage && cb.onUsage) cb.onUsage(p.usage);
  }
  function doFallback(){
    if(done) return;
    console.warn('[Chat] WS fallback to SSE after ' + reconnectAttempts + ' reconnect attempts');
    streamChatSSE(payload, cb);
    finish();
  }

  function tryReconnect(){
    if(done || reconnectAttempts >= maxReconnects){ doFallback(); return; }
    reconnectAttempts++;
    var delay = reconnectDelay * Math.pow(2, reconnectAttempts - 1); // 2s, 4s, 8s
    console.log('[Chat] WS reconnect attempt ' + reconnectAttempts + '/' + maxReconnects + ' in ' + delay + 'ms');
    cb.onInfo && cb.onInfo(BubbleStatus.NOTE.reconnect(reconnectAttempts, maxReconnects));
    setTimeout(function(){
      if(done) return;
      try { ws = new WebSocket(wsChatUrl(payload.session_id)); } catch(e){ doFallback(); return; }
      _msgState.ws = ws;
      var reconnectTimer = setTimeout(function(){
        if(ws && ws.readyState !== WebSocket.OPEN){ try{ ws.close(); }catch(e){} tryReconnect(); }
      }, 10000);
      ws.onopen = function(){
        clearTimeout(reconnectTimer);
        console.log('[Chat] WS reconnected successfully');
        cb.onInfo && cb.onInfo('重连成功，继续接收回复…');
        // 重连后服务器会从缓存返回完整结果
      };
      ws.onmessage = function(e){
        try {
          var p = JSON.parse(e.data);
          if(p.done){ finish(); cb.onDone(false); try{ ws.close(); }catch(ex){} return; }
          handleMsg(p);
        } catch(ex){}
      };
      ws.onerror = function(){
        if(done) return;
        clearTimeout(reconnectTimer);
        tryReconnect();
      };
      ws.onclose = function(ev){
        if(done) return;
        clearTimeout(reconnectTimer);
        if(ev.code !== 1000){ tryReconnect(); }
        else { finish(); cb.onDone(ev.reason === 'user stop'); }
      };
    }, delay);
  }

  // 1) POST 消息入队
  fetch(apiUrl('/api/chat/ws-send'), {
    method: 'POST',
    headers: { 'Content-Type':'application/json', 'X-Monitor-Token': monitorToken||'' },
    body: JSON.stringify(payload)
  }).then(function(r){
    if(!r.ok){
      // 403 = 安全网关拦截（tool_guard）→ 携带 blocked 标记走专门兜底
      return r.json().catch(function(){ return {}; }).then(function(j){
        if(j && j.blocked){ var e = new Error(j.error || '消息被安全网关拦截'); e.noFallback = true; throw e; }
        throw new Error('ws-send ' + r.status);
      });
    }
    return r.json();
  }).then(function(j){
    if(done) return;
    // ②治中断（2026-09-22）：后端返回 queued（旧流在跑）→ 轮询 active 直到旧流完成再重发本条消息
    if(j && j.queued){
      cb.onInfo && cb.onInfo('上一轮还在跑，你的消息已排队，它跑完会自动接上…');
      var _retries = 0, _errs = 0;
      var _poll = setInterval(function(){
        fetch(apiUrl('/api/chat/active?session_id='+encodeURIComponent(payload.session_id)), { cache:'no-store', headers:{'X-Monitor-Token':monitorToken||''} })
          .then(function(r){ return r.json(); })
          .then(function(a){
            _errs = 0;
            _retries++;
            if(!a.active){ clearInterval(_poll); streamChat(payload, cb); return; }
            if(_retries > 3600){
              clearInterval(_poll);
              // 故意不 doFallback()：SSE 路径 monitor.js:10733-10736 对 running 流仍会
              // _prevCtrl2.abort() 硬中断，会把 ② 修掉的 bug 从后门引回来。改为提示用户手动重发。
              cb.onInfo && cb.onInfo('上一轮仍在运行，已等待 30 分钟，请稍后手动重发本条消息。');
            }
          })
          .catch(function(){
            _errs++;
            if(_errs > 10){
              clearInterval(_poll);
              cb.onInfo && cb.onInfo('无法确认上一轮状态（网络异常），请稍后手动重发本条消息。');
            }
          });
      }, 500);
      return;
    }
    // 2) 建立 WS 连接取流
    try { ws = new WebSocket(wsChatUrl(payload.session_id)); } catch(e){ doFallback(); return; }
    _msgState.ws = ws;
    _msgState.abortCtrl = { abort: function(){ try{ ws.close(1000, 'user stop'); }catch(e){} } };

    // 30 秒内未 open 则降级（从 15s 延长到 30s，给慢网络更多时间）
    fallbackTimer = setTimeout(function(){
      if(ws && ws.readyState !== WebSocket.OPEN){ try{ ws.close(); }catch(e){} doFallback(); }
    }, 30000);

    ws.onopen = function(){ wsOpened = true; clearTimeout(fallbackTimer); };
    ws.onmessage = function(e){
      try {
        var p = JSON.parse(e.data);
        if(p.done){ finish(); cb.onDone(false); try{ ws.close(); }catch(ex){} return; }
        handleMsg(p);
      } catch(ex){}
    };
    ws.onerror = function(){
      if(done) return;
      clearTimeout(fallbackTimer);
      // 如果 WS 曾连接成功后断开，尝试重连而非直接降级
      if(wsOpened){ tryReconnect(); }
      else { doFallback(); }
    };
    ws.onclose = function(ev){
      if(done) return;
      clearTimeout(fallbackTimer);
      if(ev.code !== 1000){
        console.warn('[Chat] WS closed abnormally code=' + ev.code);
        // 如果 WS 曾连接成功后断开，尝试重连
        if(wsOpened){ tryReconnect(); }
        else { doFallback(); }
      } else {
        // 用户点停止按钮 → chatStop 发 ws.close(1000,'user stop') → 识别为主动停止
        finish(); cb.onDone(ev.reason === 'user stop');
      }
    };
  }).catch(function(err){
    // 安全网关拦截（tool_guard）：还原输入并提示，不降级 SSE 重发
    if(err && err.noFallback){
      try{
        var _body=document.getElementById('chatBody');
        var _ul=_body?_body.querySelector('.msg.user:last-child'):null;
        if(_ul) _ul.remove();
        var _restore = (typeof payload.message==='string') ? payload.message : ((payload.message && payload.message.text)||'');
        if(_restore){
          var ta=document.getElementById('chatInput');
          if(ta){ ta.value=_restore; autoResize(ta); try{ ta.focus(); }catch(e){} }
        }
      }catch(e){}
      toast(err.message || '消息被安全网关拦截');
      return;
    }
    // ws-send 失败 → 直接走 SSE
    doFallback();
  });
}

/* ── 全链路空闲看门狗（2026-11-29）───────────────────────────────
 * 病灶：收尾只认 p.done / onclose / res.done。中间任何一环把长连接吞掉
 * （反代空闲超时、网关重启、手机锁屏断网、运营商掐流），这些事件一个都不到，
 * 于是状态栏那条 🕒 一直往上跳，看着像任务还在跑，其实早死了。
 * 现在三条链路（WS / SSE / XHR）共用这一只表：任何业务事件都 reset 一次，
 * 超过 IDLE_LIMIT 没声就主动收尾并给出明确提示。
 * 6 分钟的理由：服务端 PROVIDER_TIMEOUT_MS 是 5 分钟，正常超时它会自己发 done；
 * 留 1 分钟吃掉网络抖动。工具在跑时服务端会持续推 tool_progress 并顺延自己的
 * 计时，所以真在干活不会被误杀。 */
var CHAT_IDLE_LIMIT = 360000;
var _chatIdleTimer = null;
function chatIdleArm(){
  clearTimeout(_chatIdleTimer);
  if(!_msgState.streaming) return;
  _chatIdleTimer = setTimeout(function(){
    if(!_msgState.streaming) return;
    console.warn('[Chat] idle watchdog: no event for ' + (CHAT_IDLE_LIMIT/1000) + 's');
    try{ toast('连接已超时（' + Math.round(CHAT_IDLE_LIMIT/60000) + ' 分钟没有收到任何数据），本轮已终止'); }catch(_){}
    try{ if(_msgState.abortCtrl) _msgState.abortCtrl.abort(); }catch(_){}
    try{ if(window.genBarDone) genBarDone('error', '连接超时已终止', null, currentSession); }catch(_){}
    /* 【2026-11-29 修「超时/终止后气泡计时器还在走」】
       以前这里写的是 document.querySelector('[data-request-id="'+(window._sbCurrentReq||'')+'"]')，
       而 _sbCurrentReq 全仓从来没有被赋过值 —— 拼出来是 [data-request-id=""]，
       永远查不到节点，clearBubbleStatus 等于没调。于是本轮早死了，气泡顶部那条
       状态栏还挂着 data-start 继续被 1s 心跳推进去。改成直接收当前前台会话里
       还在亮的那些状态条（正常情况下同时只有一条）。 */
    try{
      if(window.clearBubbleStatus){
        var _liveBars = document.querySelectorAll('.msg-statusbar:not([hidden])');
        for(var _bi=0; _bi<_liveBars.length; _bi++){
          var _broot = _liveBars[_bi].closest('.msg');
          if(_broot) clearBubbleStatus(_broot, 0);
        }
      }
    }catch(_){}
    _msgState.streaming = false;
    _chatIdleTimer = null;
    try{ setSendState(false); }catch(_){}
  }, CHAT_IDLE_LIMIT);
}
function chatIdleStop(){ clearTimeout(_chatIdleTimer); _chatIdleTimer = null; }

/* SSE 降级路径（fetch 优先，再降 XHR） */
function streamChatSSE(payload, cb){
  _msgState.streaming = true;
  chatIdleArm();
  var controller = new AbortController();
  _msgState.abortCtrl = { abort: function(){ try{ controller.abort(); }catch(e){} } };

  function handleEvent(p){
    chatIdleArm();
    if(p.keepalive) return;   // 工具执行期心跳，只续命不渲染
    if(p.tool_progress) cb.onTool(p.tool_progress);
    else if(p.clarify){ if(window.pwClarifyAsk) window.pwClarifyAsk(p.clarify,currentSession); }
    else if(p.delta) cb.onDelta(p.delta);
    else if(p.reasoning && cb.onReasoning) cb.onReasoning(p.reasoning);
    else if(p.error) cb.onError(p.error);
    else if(p.turn) cb.onTurn?.(p.turn);
    else if(p.info) cb.onInfo(p.info, p);
    else if(p.usage) cb.onUsage && cb.onUsage(p.usage);
  }

  fetch(apiUrl('/api/chat/stream'), {
    method:'POST',
    headers: { 'Content-Type':'application/json', 'X-Monitor-Token': monitorToken||'' },
    body: JSON.stringify(payload),
    signal: controller.signal
  }).then(function(r){
    if(!r.ok){ cb.onError('HTTP '+r.status); cb.onDone(false); return; }
    var reader = r.body.getReader();
    var dec = new TextDecoder();
    var buf = '';
    function pump(){
      reader.read().then(function(res){
        if(res.done){ cb.onDone(false); return; }
        buf += dec.decode(res.value, { stream:true });
        var events = buf.split('\n\n'); buf = events.pop() || '';
        events.forEach(function(ev){
          ev.split('\n').forEach(function(line){
            if(line.indexOf('data:')===0){
              var data = line.slice(5).trim();
              if(data==='[DONE]') return;
              try { handleEvent(JSON.parse(data)); } catch(e){}
            }
          });
        });
        pump();
      }).catch(function(){ cb.onDone(false); });
    }
    pump();
  }).catch(function(e){
    if(e && e.name==='AbortError'){ cb.onDone(true); return; }
    streamChatXhr(payload, cb);
  });
}
function streamChatXhr(payload, cb){
  var xhr = new XMLHttpRequest();
  chatIdleArm();
  _msgState.abortCtrl = { abort: function(){ try{ xhr.abort(); }catch(e){} } };
  var buf='', pos=0, done=false;
  function process(){
    var chunk = buf.slice(pos); pos = buf.length; buf += '';
    var rest = chunk; var events = rest.split('\n\n'); buf = events.pop() || '';
    events.forEach(function(ev){
      ev.split('\n').forEach(function(line){
        if(line.indexOf('data:')===0){
          var data = line.slice(5).trim();
          if(data==='[DONE]') return;
          try { var p=JSON.parse(data); handleXhr(p); } catch(e){}
        }
      });
    });
    function handleXhr(p){
      chatIdleArm();
      if(p.keepalive) return;   // 工具执行期心跳，只续命不渲染
      if(p.tool_progress) cb.onTool(p.tool_progress);
      else if(p.clarify){ if(window.pwClarifyAsk) window.pwClarifyAsk(p.clarify,currentSession); }
      else if(p.delta) cb.onDelta(p.delta);
      else if(p.reasoning && cb.onReasoning) cb.onReasoning(p.reasoning);
      else if(p.error) cb.onError(p.error);
      else if(p.turn) cb.onTurn?.(p.turn);
    else if(p.info) cb.onInfo(p.info, p);
    }
  }
  xhr.open('POST', apiUrl('/api/chat/stream'), true);
  xhr.setRequestHeader('Content-Type','application/json');
  if(monitorToken) xhr.setRequestHeader('X-Monitor-Token', monitorToken);
  xhr.onprogress = function(){ var t=xhr.responseText; var evs=t.slice(pos).split('\n\n'); buf = t; process(); };
  xhr.onload = function(){ if(done) return; done=true; process(); if(xhr.status>=400) cb.onError('HTTP '+xhr.status); cb.onDone(false); };
  xhr.onerror = function(){ if(done) return; done=true; cb.onError('网络错误'); cb.onDone(false); };
  xhr.onabort = function(){ if(done) return; done=true; cb.onDone(true); };
  xhr.send(JSON.stringify(payload));
}
function chatStop(){
  if(currentSession){
    fetch(apiUrl('/api/chat/stop'), { method:'POST', headers:{'Content-Type':'application/json','X-Monitor-Token':monitorToken||''}, body: JSON.stringify({ session_id: currentSession }) }).catch(function(){});
  }
  if(_msgState.ws){ try{ _msgState.ws.close(1000, 'user stop'); }catch(e){} _msgState.ws=null; }
  if(_msgState.abortCtrl) _msgState.abortCtrl.abort();
  /* ⚠️ 2026-12-04：这个函数**会被覆盖**。
     panel-durable.js 里有 `window.chatStop = async function(){...}`，
     它在后面加载，直接把本函数替换掉 —— 所以「中断时清理 clarify 卡片」的逻辑
     必须写在 panel-durable.js 那一份里（本文件改了等于没改）。
     这里保留原逻辑不动，只留这条提示，别再往这儿加东西。 */
}

/* 附件上传（Profile 隔离：profile=当前 Agent，存 profiles/<agent>/uploads/） */
function uploadAttachment(f, url){
  var profile = _activeProfileId();
  var session = typeof currentSession === 'undefined' ? null : currentSession;
  var imageUpload=url==='/api/chat/upload-image',maxBytes=(imageUpload?16:64)*1024*1024;
  if(f.size>maxBytes){toast(imageUpload?'图片超过16MB，请压缩后上传':'文件超过64MB，请放入工作区后附加到对话','error');return Promise.resolve(false);}
  var fd = new FormData();
  fd.append('file', f);
  fd.append('profile', profile);
  /* 会话隔离（2026-11-16）：带上当前会话 ID，后端就落 data/sessions/<归类>/<会话>/uploads，
   * 不再往全局 uploads 里堆。currentSession 为空（新会话还没落地）时后端自动退全局目录。 */
  if(session) fd.append('session_id', session);
  var hdrs = {}; if(monitorToken) hdrs['X-Monitor-Token']=monitorToken;
  return fetch(apiUrl(url), { method:'POST', body:fd, headers:hdrs })
    .then(function(r){ return r.json(); })
    .then(function(out){
      if(out && !out.error && out.url){
        if(profile !== _activeProfileId() || session !== (typeof currentSession === 'undefined' ? null : currentSession)){
          toast('上传已完成，但已切换会话，未附加到当前对话');
          return false;
        }
        _pendingAttachments.push({ url:out.url, type:f.type, name:(f.name || 'file') });
        renderAttachChips();
        autoResize(document.getElementById('chatInput'));
        return true;
      }
      toast('上传失败：'+(out && out.error || '服务器没有返回上传原因'));
      return false;
    })
    .catch(function(){ toast('上传失败，无法连接后端'); return false; });
}
function uploadComposerFile(f, notify){
  var isImg = /^image\//.test(f.type);
  return uploadAttachment(f, isImg ? '/api/chat/upload-image' : '/api/chat/upload-file').then(function(ok){
    if(ok && notify) toast('附件已添加：'+f.name);
  });
}
function attachFile(){
  var inp = document.createElement('input'); inp.type='file'; inp.style.display='none';
  document.body.appendChild(inp);
  inp.onchange = function(){
    var f = inp.files[0];
    if(!f){ document.body.removeChild(inp); return; }
    uploadComposerFile(f, true);
    document.body.removeChild(inp);
  };
  inp.click();
}
function renderAttachChips(){
  var comp = document.getElementById('chatComposer');
  if(!comp) return;
  /* 附件条住在 #composerOverlays 里（index.html 里的静态节点，2026-11-18）。
     原来用 comp.insertBefore(box, comp.firstChild) 插到 #chatComposer 首位，
     和两个 chip 行的 bottom:100% 抢同一块位置，一上传附件就三块叠在一起。
     兜底：老页面没有浮层容器时才自己建一个。 */
  var box = document.getElementById('attachChips');
  if(!box){
    var ov = document.getElementById('composerOverlays') || comp;
    box = document.createElement('div'); box.id='attachChips'; box.className='attach-chips';
    ov.insertBefore(box, ov.firstChild);
  }
  /* 浮层是绝对定位、不改变 #chatComposer 高度，ResizeObserver 收不到通知，
     留白必须自己喊一声，否则附件条会把最后一条气泡盖住。 */
  var recalc = function(){ if(typeof window.__recalcComposerH === 'function') window.__recalcComposerH(); };
  if(!_pendingAttachments.length){ box.style.display='none'; box.innerHTML=''; recalc(); return; }
  box.style.display='flex';
  box.innerHTML = _pendingAttachments.map(function(a,i){
    var isImg = a.type && /^image\//.test(a.type);
    var icon = isImg ? '🖼️' : '📎';
    var name = esc(a.name || (isImg ? '图片' : '附件'));
    return '<span class="attach-chip"><span class="file-icon">'+icon+'</span><span class="file-name" title="'+name+'">'+name+'</span><span class="x" onclick="removeAttach('+i+')" title="移除">×</span></span>';
  }).join('');
  recalc();
}
function removeAttach(i){
  _pendingAttachments.splice(i,1);
  renderAttachChips();
  autoResize(document.getElementById('chatInput'));
}

/* 聊天输入框粘贴图片/文件（Ctrl+V）
 * - 图片 → upload-image（Profile 隔离）
 * - 其他文件（如剪贴板文件复制）→ upload-file
 * - 纯文本不拦截，保持原样 */
function onChatPaste(e){
  var cd = (e && e.clipboardData) || window.clipboardData || null;
  if(!cd || !cd.items) return;            // 无剪贴板数据：交给浏览器默认行为
  // 先同步收集所有文件，避免 items 在异步回调中失效
  var files = [];
  for(var i=0;i<cd.items.length;i++){
    var it = cd.items[i];
    if(it.kind === 'file'){
      var f = it.getAsFile();
      if(f) files.push(f);
    }
  }
  if(!files.length) return;              // 纯文本：不拦截，允许默认粘贴
  e.preventDefault();                     // 检测到文件：阻止文本域写入原始数据
  files.forEach(function(f){ uploadComposerFile(f, false); });
}

/* Windows Electron and browsers both supply File objects; no local path or IPC is needed. */
(function bindComposerFileDrop(){
  var input = document.getElementById('chatInput');
  var target = input && input.closest('.input-outer');
  if(!target) return;
  function hasFiles(e){
    var dt = e.dataTransfer;
    return dt && ((dt.files && dt.files.length) || Array.prototype.includes.call(dt.types || [], 'Files'));
  }
  function clear(){ target.classList.remove('composer-file-over'); }
  function available(){ return !input.disabled && !input.readOnly && !target.classList.contains('bp-swapped'); }
  function hover(e){
    if(!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    var enabled = available();
    e.dataTransfer.dropEffect = enabled ? 'copy' : 'none';
    target.classList.toggle('composer-file-over', enabled);
  }
  target.addEventListener('dragenter', hover);
  target.addEventListener('dragover', hover);
  target.addEventListener('dragleave', function(e){
    if(!e.relatedTarget || !target.contains(e.relatedTarget)) clear();
  });
  target.addEventListener('drop', function(e){
    clear();
    if(!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    if(!available()) return;
    var files = Array.from(e.dataTransfer.files);
    // Directory entries are not uploads. File-only sources may have no items list.
    var dirs = new Set();
    var fileIndex = 0;
    Array.from(e.dataTransfer.items || []).forEach(function(item){
      if(item.kind !== 'file') return;
      var entry = item.webkitGetAsEntry && item.webkitGetAsEntry();
      if(entry && entry.isDirectory) dirs.add(fileIndex);
      fileIndex++;
    });
    if(dirs.size || !files.length) toast('请拖入文件，不支持上传文件夹');
    files.forEach(function(f, i){ if(!dirs.has(i)) uploadComposerFile(f, files.length === 1); });
  });
  // Don't let an accidental miss open the local file; other app drop zones still handle their own drops.
  document.addEventListener('drop', function(e){
    if(hasFiles(e)) e.preventDefault();
    clear();
  });
  window.addEventListener('blur', clear);
})();