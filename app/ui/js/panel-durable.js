/* Durable execution transport and per-session drafts. No model request is owned by a tab. */
(function () {
  'use strict';
  const subscriptions = new Map(), localDrafts = new Map(), draftTimers = new Map(), draftRetryTimers = new Map(), draftDurability = new Map(), acceptedOutbox = new Set();
  const terminal = new Set(['done', 'failed', 'cancelled', 'interrupted']);
  const draftEdits = new Map(), draftSyncing = new Set(), preparingDraftSends = new Map();
  const editVersion = sid => draftEdits.get(sid) || 0;
  const markDraftEdit = sid => draftEdits.set(sid,editVersion(sid)+1);
  /* 判「流死了」的静默窗口。服务端每 15s 发一条 keepalive，取 2.6 倍余量；
     12s 会跟 keepalive 打架，把「模型在思考」误判成断线。 */
  const STALL_MS = 40000;
  const labels = {pending:'等待执行',running:'正在执行',done:'已完成',failed:'执行失败',cancelled:'已取消',interrupted:'等待恢复确认'};
  let jobs = [], refreshing = false, clientId, queueTimer, currentDraft = 'new', applyingDraft = false;
  const E = window.escapeHtml;
  function uuid() { return crypto.randomUUID ? crypto.randomUUID() : 'r'+Date.now().toString(36)+Math.random().toString(36).slice(2); }
  function read(key, fallback) { try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch { return fallback; } }
  function write(key, value) { localStorage.setItem(key, JSON.stringify(value)); }
  clientId = read('panel-client-id', null) || uuid(); try{write('panel-client-id', clientId);}catch{}
  const outboxKey = 'panel-message-outbox-v2';
  function remember(payload) { const items = read(outboxKey, {}); items[payload.request_id] = payload; write(outboxKey, items); }
  function forget(id) { const items = read(outboxKey, {}); delete items[id]; write(outboxKey, items); }
  function forgetAccepted(id){acceptedOutbox.add(id);try{forget(id);acceptedOutbox.delete(id);}catch{/* Retry local cleanup separately from the acknowledged execution. */}}
  async function request(path, method, body, signal) {
    const response = await fetch(apiUrl(path), {method:method || 'GET',cache:'no-store',signal,
      headers:{'Content-Type':'application/json','X-Monitor-Token':monitorToken || ''},body:body === undefined ? undefined : JSON.stringify(body)});
    /* 2026-11-18（用户手机实测「一直在排队」）：网关/反代偶尔回一整页 HTML
       （配对页、502 页、路由没匹配上的 SPA 页）。以前直接 response.json() 抛 SyntaxError，
       这个异常不带 status，被 submit 的 `!e.status` 分支当成「网络不确定」塞进 outbox
       静默重试 —— 没有报错、没有超时、输入框也不还原，界面就永远停在「排队中」。
       现在非 JSON 一律带 status 抛出，让上层走真报错那条路。 */
    const _ct = String(response.headers.get('content-type') || '');
    if (_ct.indexOf('json') < 0) {
      const raw = await response.text().catch(() => '');
      const status = response.status >= 400 ? response.status : 502;
      throw Object.assign(new Error('服务端返回了非 JSON 响应（HTTP ' + response.status + '）'), {status, result:{raw:String(raw).slice(0, 200)}});
    }
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error || '操作失败（'+response.status+'）'), {status:response.status, result});
    return result;
  }
  function sessionBusy(sid) { return jobs.some(j => j.session_id === sid && j.status === 'running'); }
  function updateSend() {
    const active = [...subscriptions.values()].some(s => s.sid === currentSession && !s.finished && s.status === 'running') || sessionBusy(currentSession);
    _msgState.streaming = active; setSendState(active);
    const input=document.getElementById('chatInput');if(input)autoResize(input);
  }
  function finish(state, status, error) {
    if (state.finished) return;
    state.finished = true; state.controller?.abort(); clearTimeout(state.retry); clearInterval(state.stall); clearTimeout(state.watchdog);
    subscriptions.delete(state.id);
    jobs = jobs.filter(j => j.id !== state.id || terminal.has(j.status));
    if (error && status === 'failed') state.cb.onError?.(error);
    state.cb.onDone?.(status === 'cancelled' || status === 'interrupted',status);
    _tabStreaming[state.sid] = [...subscriptions.values()].some(s => s.sid === state.sid && !s.finished);
    renderSessionTabs(); updateSend(); refreshQueue();
  }
  function event(state, packet) {
    if (state.finished || packet.keepalive) return;
    if (packet.storage_error) { state.cb.onInfo?.(packet.storage_error); return; }
    /* snapshot 是服务端权威全量态，不是增量，必须绕过 seq 判重。
       重连后服务端可能从 seq 1 重新发，而 state.seq 还停在断线前的高位，
       原来这条会把它整包丢掉 —— 于是永远收不到终态，finish() 不执行，
       _tabStreaming 一直为 true，会话列表那个绿点永不熄灭（2026-11-29 修）。 */
    if (!packet.snapshot && packet.seq && packet.seq <= state.seq) return;
    if (packet.seq) state.seq = Math.max(state.seq, packet.seq);
    if (packet.snapshot) {
      const j=packet.snapshot,r=j.result||{};state.status=j.status;
      state.cb.onSnapshot?.(j);
      if(r.turn)state.cb.onTurn?.(r.turn);
      const text=r.reply||'';
      if (text.startsWith(state.text)) { const delta=text.slice(state.text.length);if(delta)state.cb.onDelta?.(delta); }
      else if (state.cb.onReplace) state.cb.onReplace(text);
      state.text=text;
      if (r.reasoning?.startsWith(state.reasoning)) { const d=r.reasoning.slice(state.reasoning.length);if(d)state.cb.onReasoning?.(d); }
      state.reasoning=r.reasoning||'';
      (r.tools||[]).forEach(t=>state.cb.onTool?.(t));
      if(r.usage)state.cb.onUsage?.(r.usage);
      // 2026-11-12：刷新/重连后把还挂着的确认卡补回来（服务端 job.pending_clarify 落盘）。
      // 只在没结束的状态下补，已完结的执行记录里那张卡已经作废。
      if(!terminal.has(j.status)&&j.pending_clarify){
        /* 2026-12-06 一数一源：恢复执行进度时也不能把已答的卡补回来 */
        const _pc=j.pending_clarify&&j.pending_clarify.clarify_id;
        if(!(_pc&&window.pwClarifyIsAnswered&&window.pwClarifyIsAnswered(_pc))){
          try{window.pwClarifyAsk?.({...j.pending_clarify,request_id:j.id},(j.pending_clarify&&j.pending_clarify.session_id)||state.sid);}catch(e){}
        }
      }
      if(terminal.has(j.status)){finish(state,j.status,r.error);return;}
      /* 排队那句不写正文（2026-11-13 用户第 44 条）：状态条已经写着「⏳排队中，轮到它会自动开始」，
         底下再挂一行「消息已保存，轮到时会自动执行」就是同一句话说两遍。 */
      if(j.status!=='pending') state.cb.onInfo?.(r.info||'已恢复执行进度');
      updateSend();return;
    }
    if(packet.status)state.status=packet.status;
    if (packet.steering) state.cb.onSteering?.(packet.steering);
    for(const p of packet.events||[]){
      if(p.delta){state.text+=p.delta;state.cb.onDelta?.(p.delta);}
      if(p.reasoning){state.reasoning+=p.reasoning;state.cb.onReasoning?.(p.reasoning);}
      if(p.tool_progress)state.cb.onTool?.(p.tool_progress);
      if(p.usage)state.cb.onUsage?.(p.usage);
      if(p.turn)state.cb.onTurn?.(p.turn);
      if(p.info)state.cb.onInfo?.(p.info, p);
      // clarify：agent 停下来等选择 → 排队链路里也要出卡片（持久化队列是面板的真实通道，
      // 不走 streamChat/streamChatSSE，所以这里必须单独接一次）
      if(p.clarify){try{window.pwClarifyAsk?.({...p.clarify,request_id:state.id},(p.clarify&&p.clarify.session_id)||state.sid);}catch(e){}}
    }
    if(packet.done)finish(state,packet.status,packet.error);
    updateSend();
  }
  async function subscribe(state) {
    if(state.finished)return;
    const controller=new AbortController();state.controller=controller;
    state.lastFrame=Date.now();state.stalled=false;
    /* 手机切网/休眠会把 SSE 的 TCP 挂死：fetch 不抛错，流只是不再来数据。
       不主动掐掉的话 driven 会一直是 true（挡住下面 4s 队列轮询补状态），
       顶栏就永远停在「排队中」，clarify 卡片也永远等不到（2026-11-12 用户手机实测）。 */
    clearInterval(state.stall);
    state.stall=setInterval(function(){
      if(state.finished){clearInterval(state.stall);return;}
      if(Date.now()-(state.lastFrame||0)<=STALL_MS)return;
      clearInterval(state.stall);
      state.stalled=true;state.failures=0;
      /* 静默重连：服务端 queue 事件流每 15s 一条 keepalive，真挂死时重连一帧快照就把状态补齐，
         没必要拿「连接卡住了」吓人（2026-11-12：clarify 选完模型要想十几秒，12s 阈值天天误报）。 */
      try{controller.abort();}catch(e){}
    },5000);
    try {
      const r=await fetch(apiUrl('/api/chat/queue/'+state.id+'/events'),{headers:{'X-Monitor-Token':monitorToken||''},cache:'no-store',signal:controller.signal});
      if(!r.ok)throw Object.assign(Error('执行进度连接失败（'+r.status+'）'),{status:r.status});
      const reader=r.body.getReader(),dec=new TextDecoder();let buffer='';state.failures=0;
      try{
        while(!state.finished){const chunk=await reader.read();if(chunk.done)break;state.lastFrame=Date.now();buffer+=dec.decode(chunk.value,{stream:true});
          let boundary;while((boundary=buffer.indexOf('\n\n'))>=0){const frame=buffer.slice(0,boundary);buffer=buffer.slice(boundary+2);
            for(const line of frame.split('\n'))if(line.startsWith('data: '))event(state,JSON.parse(line.slice(6)));
          }
        }
      }finally{reader.releaseLock();}
      if(!state.finished)throw Error('连接已断开');
    }catch(e){
      if(state.finished)return;
      clearInterval(state.stall);
      /* 404 = 服务端已经没有这个任务（被清理/重启丢失）。再重连也是白等，
         直接当终结处理，否则 _tabStreaming 永远为 true、列表绿点不灭。 */
      if(e && e.status===404){ finish(state,'interrupted'); return; }
      const stalled=state.stalled;state.stalled=false;
      if(!stalled)state.cb.onInfo?.('连接中断，正在恢复进度。消息已保存在服务端。');
      if(e.status===401)await fetchToken().catch(()=>{});
      state.failures=stalled?0:state.failures+1;
      state.retry=setTimeout(()=>subscribe(state),stalled?300:Math.min(15000,1000*2**Math.min(state.failures,4)));
    }
  }
  async function submit(payload, cb) {
    const id=payload.request_id,existing=subscriptions.get(id);
    if(existing)return;
    const state={id,sid:payload.session_id,cb,text:'',reasoning:'',seq:0,status:'pending',finished:false,failures:0};
    subscriptions.set(id,state);
    if (!payload.delivery && !sessionBusy(state.sid)) {try{window.genBarReset?.(state.sid);}catch{}}
    try{
      const result=await request('/api/chat/queue','POST',payload);
      forgetAccepted(id);
      if (result.steered) {
        subscriptions.delete(id);
        views.delete(id);
        const entry = result.steering;
        const target = views.get(result.turn_id);
        if (target) {
          mergeSteering(target, entry);
          renderSteering(target);
        } else if (entry.status === 'undelivered') {
          restoreUnsent(payload);
          toast('本轮未收到补充，可用 /queue 重发');
        }
        refreshQueue(); updateSend();
        return;
      }
      const view = views.get(id);
      if (view) view.awaitingDelivery = false;
      state.status=result.job.status;
      cb.onAccepted?.(result.job);
      refreshQueue();subscribe(state);
      /* 2026-11-18（用户手机实测「一直在排队」）：POST 返回 202 只代表服务端接下了这条，
         不代表任务真在队列里 —— 反代吞包、进程刚重启、存储写失败都可能让它凭空消失，
         而前端不会再收到任何事件，view.status 永远停在 'pending'。
         20 秒后回查一次：还挂着排队态、服务端却查不到这个 id → 明确报错并还原输入。 */
      clearTimeout(state.watchdog);
      state.watchdog = setTimeout(async function(){
        if(state.finished || state.status !== 'pending') return;
        try{
          const j = await request('/api/chat/queue/' + encodeURIComponent(id));
          if(j && j.id) return;                 // 确实还排在服务端，接着等
        }catch(e){ /* 404/非 JSON 都算「服务端没有这条」 */ }
        if(state.finished) return;
        state.finished = true;
        clearTimeout(state.watchdog); clearInterval(state.stall);
        subscriptions.delete(id);
        try{forget(id);}catch{}
        cb.onError?.('消息没有送达服务器（排队超时），已还原到输入框，请重发');
        cb.onDone?.(false);
        restoreUnsent(payload);
        refreshQueue(); updateSend();
      }, 20000);
    }catch(e){
      subscriptions.delete(id);
      _tabStreaming[state.sid]=[...subscriptions.values()].some(s=>s.sid===state.sid&&!s.finished);renderSessionTabs();updateSend();
      // Uncertain network result stays in the browser outbox and is retried with the same ID.
      if(!e.status||e.status>=500){
        if (payload.delivery) toast('暂时无法确认接收，连接恢复后会核对这条消息');
        else cb.onInfo?.('暂时无法确认接收，消息已保存在本机，连接恢复后会继续核对。');
        pendingCallbacks.set(id,cb);
      } else {
        try{forget(id);}catch{}
        if (payload.delivery) {views.delete(id);toast(e.message);}
        else {cb.onError?.(e.message);cb.onDone?.(false);}
        restoreUnsent(payload);
      }
      refreshQueue();
    }
  }
  function restoreUnsent(payload){
    const sid=payload.session_id;
    const original=typeof payload.message==='string'?payload.message:payload.message?.text||'';
    const text=payload.goal?.action==='start'?'/goal -- '+payload.goal.text:payload.plan?'/plan '+original:payload.delivery==='steer'?'/steer '+original:original;
    const message=payload.message;
    const attachments=[
      ...(message?.images||[]).map(url=>({url,type:'image/*',name:'图片'})),
      ...(message?.files||[]).map((url,i)=>({url,type:'application/octet-stream',name:message.file_names?.[i]||'附件'})),
    ];
    const draft=getDraft(sid);if(!draft.text&&!(draft.attachments||[]).length){markDraftEdit(sid);saveLocal(sid,{...draft,text,attachments,dirty:true,sentClear:false,local_updated_at:Date.now()});if(sid===currentSession)restoreDraft(sid);else syncDraft(sid);}
  }
  window.streamChat=function(payload,cb){
    /* 思考强度兜底（2026-11-21）：本函数覆盖了 compose.js 的同名实现，是所有发送的
       真入口。档位在这里挂「请求体没有才补」，调用方显式传了就尊重。 */
    try{
      if(payload && !payload.model_options){
        const _rsid = payload.session_id || payload.session || currentSession;
        const _rlv = (typeof _getSessionReasoning==='function') ? _getSessionReasoning(_rsid) : 'off';
        if(_rlv){
          payload = {...payload, model_options:{reasoning:(_rlv==='off'?{enabled:false}:{enabled:true,effort:_rlv})}};
        }
      }
    }catch(e){}
    payload={...payload,request_id:payload.request_id||uuid()};
    try{remember(payload);}catch(e){restoreUnsent(payload);cb.onError?.('浏览器存储已满，消息未发送。请保留输入后清理空间。');cb.onDone?.(false);return;}
    submit(payload,cb);
  };
  // Legacy fallback functions used by older integrations now enter the same queue.
  window.streamChatSSE=window.streamChat;window.streamChatXhr=window.streamChat;
  window.chatStop=async function(opts){
    try{
      const sid = currentSession;
      const matches = job => job.session_id === sid && (!opts?.goalOnly || job.goal_action);
      const running = opts?.goalOnly
        ? (await request('/api/chat/queue?session_id=' + encodeURIComponent(sid))).jobs.find(matches)
        : jobs.find(j=>matches(j)&&j.status==='running')||[...subscriptions.values()].find(s=>s.sid===sid&&s.status==='running');
      if (opts?.goalOnly && !running) { toast('当前没有正在执行或排队的目标'); return; }
      if(running)await request('/api/chat/queue/'+running.id+'/cancel','POST',{});
      else await request('/api/chat/stop','POST',{session_id:currentSession});
      if (opts?.goalOnly) toast('已请求暂停当前目标');
      refreshQueue();
    }catch(e){toast('停止未确认：'+e.message);}
    /* 2026-12-04 主人：「会话中断的时候，那个卡片就不会消失」。
       根因有两层：
         ① 中断只做了 cancel/stop + refreshQueue，**完全没管屏幕上挂着的 clarify 卡片**。
            中断后这一轮 agent 已经结束，卡片永远不会有人来答（队列里也没 pending 了），
            但 DOM 里还挂着 → 一直留在会话里。
         ② 我一开始改在 compose.js 的 `function chatStop()` 里 —— 那个函数被
            本文件第 207 行的 `window.chatStop` **覆盖**掉了（ARCHITECTURE.md 讲的覆盖链），
            所以改了等于没改。真正生效的是这里。

       做法：收掉**当前会话**的待答卡片并记账（pwClarifyDismiss 内部做 rememberAnswered），
       防止队列快照回来又贴一张。别的会话的卡归它们自己，不动。 */
    try{
      var _stopSid = (typeof currentSession !== 'undefined') ? currentSession : '';
      var _body = document.getElementById('chatBody');
      if(_body && window.pwClarifyDismiss){
        var _shown = _body.getAttribute('data-sid');
        /* 只清当前会话的：body 上挂着 data-sid，不匹配就说明这一屏不是它 */
        if(!_stopSid || !_shown || _shown === _stopSid){
          var _killed = window.pwClarifyDismiss(_body) || 0;
          if(_killed){ try{ console.warn('[clarify] 中断清理待答卡片', _killed, '张'); }catch(e2){} }
        }
      }
      if(window.pwClarifySnapshot && _stopSid){ try{ window.pwClarifySnapshot(_stopSid); }catch(e3){} }
    }catch(e4){}
  };
  /* 单条取消：给「还没执行」的气泡下方那个「取消」按钮用（不是全停）。
     /api/chat/queue/:id/cancel 对 pending 是直接从队列摘掉，对 running 才是中断，
     所以这里允许点 running 的也没关系，行为等同 chatStop 的单条版。 */
  window.cancelQueueJob=async function(id){
    if(!id)return;
    try{
      await request('/api/chat/queue/'+id+'/cancel','POST',{});
      toast('已取消这条');
      /* 取消后把这条对应的气泡一并摘掉，否则留一个空气泡（2026-11-21 用户实测）：
         占位气泡由 syncPendingBubbles 管，但已 renderTurn 画出的真实 user+assistant 气泡
         没有任何清理路径 —— 后端只把 job 标 cancelled，前端刷新队列不删已渲染气泡。 */
      document.querySelectorAll('.msg[data-request-id="'+id+'"]').forEach(function(n){ n.remove(); });
      if(views) views.delete(id);              /* 清 view，防止后续 renderTurn 把空气泡画回来 */
      if(subscriptions) subscriptions.delete(id);  /* 清订阅，防止 reconcile 复活它 */
      refreshQueue();
    }catch(e){toast('取消失败：'+e.message);}
  };
  function messageText(j){const m=j.message;return typeof m==='string'?m:m?.text||'含附件的消息';}
  /* 2026-11-13（用户第 5 条后半）：刷新后只看得见「一条在跑 + 一条排队」。
     不是队列丢数据——服务端 jobs 是全的——而是还没执行的消息只存在队列里，
     会话消息文件里根本没有它，重绘历史时自然画不出来。
     这里按队列给还没执行的每条补一个占位气泡（data-request-id = job.id），
     真消息落盘后由 renderTurn/重绘接管，占位自己退出。 */
  function syncPendingBubbles(live){
    const body=document.getElementById('chatBody');if(!body)return;
    /* 2026-12-03（主人实测「消息气泡怎么重复了」）：同一个 data-request-id 在 chatBody
       里出现了两个 .msg.user，一个带 running、一个不带，尺寸位置一模一样叠着。
       不管是谁插进来的（占位/重建/快照还原/并发两次 renderTurn），这里统一收口：
       同 id 只留最后一个，多余的摘掉。顺手清掉同 id 的重复助手侧。 */
    ['user','assistant'].forEach(function(_role){
      const _seen={};
      [...body.querySelectorAll('.msg.'+_role+'[data-request-id]')].forEach(function(n){
        const _id=n.getAttribute('data-request-id');
        if(_seen[_id]) { try{n.remove();}catch(e){} } else _seen[_id]=1;
      });
    });
    const alive={};(live||[]).forEach(j=>{alive[j.id]=j.status==='running'?'running':'queued';});
    [...body.querySelectorAll('.msg.user.pw-queue-ph')].forEach(el=>{
      const id=el.getAttribute('data-request-id');
      const dup=id?body.querySelectorAll('.msg.user[data-request-id="'+id+'"]').length:0;
      if(!alive[id]||dup>1)el.remove();
    });
    (live||[]).forEach((j,i)=>{
      if(body.querySelector('.msg.user[data-request-id="'+j.id+'"]'))return;
      const running=j.status==='running';
      const el=document.createElement('div');
      /* 正在跑那条也可能只剩助手侧（历史里还没写用户消息）：占位要跟着换成"正在处理"，
         不能再挂"排队中"，否则明明是它在跑，文案却说还在等（2026-11-13 第 44 条）。 */
      el.className='msg user pw-queue-ph '+(running?'running':'queued');
      el.setAttribute('data-request-id',j.id);
      /* 2026-11-13（用户第 52 条）：占位气泡以前只有一个「取消」，正常气泡是「复制 / 引用」两个，
         用户看到的就是「队列消息框只剩一个按钮」。这里把复制/引用补齐，取消由 _markRunningMsg
         追加到同一个 .msg-actions 里，最终三个。
         data-content 必须写：copyMsg/quoteMsg 优先读它，读不到会退 textContent，
         那样「排队中，前面还有 N 条」会被一起复制进去。 */
      const _txt=messageText(j);
      el.setAttribute('data-content',escapeHtml(_txt).replace(/"/g,'&quot;').replace(/\n/g,'&#10;'));
      el.innerHTML='<div class="chat-sender">你</div><div class="msg-bubble">'+escapeHtml(_txt).replace(/\n/g,'<br>')+
        BubbleStatus.qNoteHTML({running:running,ahead:i})+'</div>'+
        '<div class="msg-actions">'+
          '<button class="msg-act-btn" onclick="copyMsg(this)" title="复制"><svg viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 0-2-2V4a2 2 0 0 0 2-2h9a2 2 0 0 0 2 2v1"/></svg>复制</button>'+
          '<button class="msg-act-btn" onclick="quoteMsg(this)" title="引用回复"><svg viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>引用</button>'+
        '</div>'+
        '<div class="msg-meta">你 · '+fmtDateTime(Date.now())+'</div>';
      /* 助手侧已经在场就贴在它前面插（2026-11-13 用户第 56 条）：append 到末尾再靠
         orderQueuePairs 搬回来是两次「移除+插入」，动画重播、看上去一抽。 */
      const _aSame=body.querySelector('.msg.assistant[data-request-id="'+j.id+'"]');
      if(_aSame && _aSame.parentNode===body) body.insertBefore(el,_aSame); else body.appendChild(el);
      try{window.hpDrawTail&&window.hpDrawTail(el);}catch(e){}
    });
    /* 建完立刻成对重排（2026-11-13 第 54 条）：以前只靠 refreshQueue 每 4s 调一次
       resyncQueueFx 才排，用户连发五条会先看到「我的五条一堆、助手卡一堆」，约 7 秒后才恢复。 */
    try{orderQueuePairs((live||[]).map(j=>j.id));}catch(e){}
  }
  window.pwSyncPendingBubbles=syncPendingBubbles;
  /* 队列回来后把「已经在跑」的气泡计时起点纠正成服务端 started_at。
     刷新那一刻状态条先按本机时间盖了章，不纠正就一直是「从刷新开始算」。 */
  window.pwSyncRunStarts=function(){
    const run=window._sbRunStarts||{};
    document.querySelectorAll('.msg-statusbar[data-start]').forEach(function(bar){
      const root=bar.closest('[data-request-id]');if(!root)return;
      const rs=Number(run[root.getAttribute('data-request-id')]||0);if(!rs)return;
      if(Number(bar.getAttribute('data-start')||0)-rs>2000){
        bar.setAttribute('data-start',String(rs));
        if(typeof _sbTickNow==='function')_sbTickNow(bar);
      }
    });
  };
  /* 一次把「排队/运行」这一层效果补全（2026-11-13 用户第 44 条）。
     为什么要单独抽一个：refreshQueue 每 4s 才跑一次，而 chatBody 会被整片重绘
     （本轮结束前 100ms 的 loadSessionMessages、切会话、pollSessionSync 都会）。
     重绘后排队气泡、呼吸灯、取消按钮、正在跑那条的状态栏一起消失，用户看到的就是
     「先一个气泡在处理，过几秒又闪出两条排队」。所以重绘完必须同一帧补回来。
     另外一个用途：刚 POST 出去那几条还没进服务端快照，靠本地 views 先标成排队，
     否则「连发三条」的头几秒后两条既没呼吸灯也没取消按钮。 */
  /* 抽搐的源头（2026-11-13 用户第 56 条）：这个函数在「切会话 / 历史重绘 / 每 4s 轮询 /
     每条 accepted 事件」里都会被调，切一次会话能在一个 tick 里连调好几次，
     每次都把排队气泡重画、把成对节点重新 append 到尾部 —— 实测 147 次 childList 抖动。
     对策：同一帧只跑一次（rAF 合并）；历史整片重绘期间直接让位，等画完再来。 */
  let _resyncPending=false,_resyncBusy=false;
  function resyncQueueFx(){
    if(!currentSession) return;
    if(window._pwHistoryRendering) return;
    if(_resyncPending||_resyncBusy) return;
    _resyncPending=true;
    const run=function(){
      _resyncPending=false;
      if(_resyncBusy) return;
      _resyncBusy=true;
      try{_resyncApply();}catch(e){}finally{_resyncBusy=false;}
    };
    if(window.requestAnimationFrame) requestAnimationFrame(run); else setTimeout(run,0);
  }
  function _resyncApply(){
    const body=document.getElementById('chatBody'); if(!body) return;
    /* 服务端 /api/chat/queue 的 list() 按 created_at 倒序返回（panel-queue.js:66），
       直接用就是「最新那条排最前」，用户连发 1~5 看到的是 1 5 4 3 2（2026-11-13 第 54 条）。
       队列顺序在这里统一升序：先按入队序号 order，再退回 created_at。 */
    const mine=jobs.filter(j=>j.session_id===currentSession)
      .sort((a,b)=>((a.order||a.created_at||0)-(b.order||b.created_at||0)));
    const runJob=mine.find(j=>j.status==='running');
    const pend=mine.filter(j=>j.status==='pending');
    const known=new Set(jobs.map(j=>j.id));
    const _locals=[...views.values()].filter(v=>v.sid===currentSession&&!v.awaitingDelivery&&!terminal.has(v.status)&&!known.has(v.id));
    const localRun=_locals.find(v=>v.status==='running');
    const localPend=_locals.filter(v=>v.status!=='running');
    const runId=runJob?runJob.id:(localRun?localRun.id:null);
    const allPend=pend.concat(localPend.map(v=>({id:v.id,session_id:v.sid,message:v.message,status:'pending'})));
    if(!runId&&!allPend.length){
      /* 队列真空 = 这一批全跑完了：把环和「取消」收干净。历史重绘保住的是旧节点，
         .running/.queued 类不会自己掉，留着就是完成态还挂着跑马灯（第 44 条）。 */
      try{window._markRunningMsg&&window._markRunningMsg(false);}catch(e){}
      return;
    }
    const runObj=runJob||(localRun?{id:localRun.id,session_id:localRun.sid,message:localRun.message,status:'running'}:null);
    /* 先补订阅气泡，再补占位：顺序反了 renderTurn 只补助手侧，用户侧会停在占位壳上 */
    for(const st of subscriptions.values()){
      if(st.finished||st.sid!==currentSession||views.get(st.id)?.awaitingDelivery)continue;
      const v=views.get(st.id);if(!v)continue;
      const node=document.querySelector('.msg.assistant[data-request-id="'+v.id+'"]');
      const unode=document.querySelector('.msg.user[data-request-id="'+v.id+'"]');
      /* 两侧都要在：只剩助手侧的时候，用户那条会在历史重绘后整段消失几秒，
         看上去就是「排队消息闪一下不见了」（2026-11-13 用户第 44 条）。 */
      if(!node||!unode){try{renderTurn(v);}catch(e){}}
    }
    try{syncPendingBubbles(runObj?[runObj].concat(allPend):allPend);}catch(e){}
    try{renderAlarms();}catch(e){}   /* 占位气泡重建后，失败/中断蒙版要跟着补回来 */
    /* 状态以服务端队列为真源回填（2026-11-13 用户第 44 条）：那条已经开始跑了，
       气泡上还挂着「⏳排队中」——因为订阅是接手之后才建的，onSnapshot 的翻转没人收。
       这里按 jobs 把 status/live 对齐，再让 renderTurn 重画一次。 */
    for(const j of mine){
      const v=views.get(j.id);if(!v)continue;
      if(j.status==='running'){
        v.status='running';
        if(!v.live||v.live.mode==='queued'){var _m2=v.text?'generating':'thinking';v.live={mode:_m2,text:BubbleStatus.text(_m2),icon:BubbleStatus.icon(_m2)};}
      }else if(j.status==='pending'){
        v.status='pending';
        if(!v.live||v.live.mode!=='queued')v.live={mode:'queued',text:BubbleStatus.text('queued'),icon:BubbleStatus.icon('queued')};
      }else continue;
      /* 状态和文案都没变就别重画：resync 每轮都走一遍，无条件 renderTurn 等于把每张卡
         重建一次（innerHTML 重写、动画重播），4s 一次的闪烁/重排就是这么来的。 */
      const _a=document.querySelector('.msg.assistant[data-request-id="'+j.id+'"]');
      const _u=document.querySelector('.msg.user[data-request-id="'+j.id+'"]');
      const _sig=j.status+'|'+(v.live?(v.live.mode+'|'+(v.live.text||'')):'');
      if(_a&&_u&&v._rsSig===_sig) continue;
      v._rsSig=_sig;
      try{renderTurn(v);}catch(e){}
    }
    try{window._markRunningMsg&&window._markRunningMsg(true,runId?'running':'queued',runId,allPend.map(j=>j.id));}catch(e){}
    /* 2026-11-13（用户第 52 条）：连发三条刷新后是「我的三条在最上、助手三张排队卡在最下」。
       原因是占位气泡和助手卡各自 append 到尾部，谁先谁后取决于哪条路径先跑，
       于是两组各自成块。这里按队列顺序把成对的节点重排一遍：u1,a1,u2,a2,u3,a3。
       只搬 id 在活队列里的节点，历史已完成的消息不动。 */
    try{orderQueuePairs([runId].concat(allPend.map(j=>j.id)));}catch(e){}
  }
  /* 按队列顺序把「用户气泡 + 对应助手气泡」成对搬到尾部；缺一侧就只搬有的那一侧，
     后补出来的另一侧自然接在后面（appendChild 不会把已有节点留在旧位置）。 */
  window.pwOrderQueuePairs=orderQueuePairs;   /* 供自检/回归用：输入 id 序列，把成对节点重排 */
  function orderQueuePairs(ids){
    const body=document.getElementById('chatBody'); if(!body||!ids||!ids.length) return;
    const seq=[];
    ids.forEach(id=>{
      if(!id) return;
      const u=body.querySelector('.msg.user[data-request-id="'+id+'"]'); if(u) seq.push(u);
      const a=body.querySelector('.msg.assistant[data-request-id="'+id+'"]'); if(a) seq.push(a);
    });
    if(seq.length<2) return;
    /* 顺序已经对了就一个节点都别动：appendChild 即便位置不变也是一次「移除+插入」，
       节点的 CSS 动画会从头播、秒表跟着跳 —— 每 4s 一次的抽搐就是这么来的。 */
    const kids=[...body.children];
    let prev=-1, ordered=true;
    for(const n of seq){ const i=kids.indexOf(n); if(i<0) continue; if(i<prev){ordered=false;break;} prev=i; }
    if(ordered) return;
    seq.forEach(n=>body.appendChild(n));
  }
  window.pwResyncQueueFx=resyncQueueFx;
  /* 自检出口：刷新后状态栏没画出来时，先看数据层到底有没有这条、status/live 是什么。
     只读，不改任何状态。 */
  window.pwQueueDebug=function(){
    return {
      session: currentSession,
      jobs: jobs.filter(j=>j.session_id===currentSession).map(j=>({id:j.id,status:j.status,order:j.order,created_at:j.created_at})),
      views: [...views.values()].map(v=>({id:v.id,sid:v.sid,status:v.status,live:v.live||null,textLen:(v.text||'').length})),
      subs: [...subscriptions.keys()],
      channel: !!_channelViewActive
    };
  };
  /* 历史重绘前要知道「哪些气泡正活着」，好把它们连 DOM 搬过去（见 tabs.js loadSessionMessages） */
  window.pwLiveQueueIds=function(){
    const out=new Set();
    jobs.forEach(j=>{if(j.session_id===currentSession&&(j.status==='pending'||j.status==='running'))out.add(j.id);});
    views.forEach(v=>{if(v.sid===currentSession&&!terminal.has(v.status))out.add(v.id);});
    return [...out];
  };
  // Failed and unconfirmed sends retain their per-message retry controls.
  function _alarmDesired(){
    const mine=jobs.filter(j=>j.session_id===currentSession);
    const ids=new Set(mine.map(j=>j.id));
    const want=[];
    for(const j of mine){
      if(j.status!=='failed')continue;
      want.push({id:j.id,sig:j.status,label:labels[j.status]||j.status,tone:j.status,
        btn:'<button class="ma-btn" data-queue-cancel="'+j.id+'">取消</button>'});
    }
    Object.values(read(outboxKey,{})).forEach(p=>{
      if(p.session_id!==currentSession||acceptedOutbox.has(p.request_id)||ids.has(p.request_id))return;
      want.push({id:p.request_id,sig:'unconfirmed',label:'等待连接确认',tone:'pending',
        btn:'<button class="ma-btn" data-outbox-retry="'+p.request_id+'">重试</button>'});
    });
    return want;
  }
  function renderAlarms(){
    const blocked=jobs.find(j=>j.session_id===currentSession&&j.status==='interrupted'&&!j.resolved_at);
    window.bootMaskRecovery?.(blocked?.id || '');
    const body=document.getElementById('chatBody');if(!body)return;
    const want=_alarmDesired(),keep=new Set();
    want.forEach(w=>keep.add(w.id+'|'+w.sig));
    /* 已经解决的先从气泡上抹掉：状态一旦翻成 done，蒙版不能赖在那儿 */
    body.querySelectorAll('.msg-alarm').forEach(el=>{
      const host=el.closest('[data-request-id]');
      const k=(host?host.getAttribute('data-request-id'):'')+'|'+(el.getAttribute('data-sig')||'');
      if(!keep.has(k))el.remove();
    });
    for(const w of want){
      const host=body.querySelector('.msg.user[data-request-id="'+w.id+'"]')||body.querySelector('.msg[data-request-id="'+w.id+'"]');
      if(!host)continue;              /* 消息还没进 DOM 就先不画，等下一轮；绝不再建第二条浮条 */
      if(host.querySelector('.msg-alarm[data-sig="'+w.sig+'"]'))continue;
      host.querySelectorAll('.msg-alarm').forEach(n=>n.remove());
      const bub=host.querySelector('.msg-bubble')||host;
      if(!bub.classList.contains('ma-host'))bub.classList.add('ma-host');
      const el=document.createElement('div');
      el.className='msg-alarm ma-'+w.tone;
      el.setAttribute('data-sig',w.sig);
      el.innerHTML='<span class="ma-label">'+E(w.label)+'</span>'+w.btn;
      bub.appendChild(el);
    }
  }
  window.pwRenderAlarms=renderAlarms;
  const pendingCallbacks=new Map();
  async function resumeOutbox(){
    for(const p of Object.values(read(outboxKey,{}))){
      if(acceptedOutbox.has(p.request_id)){forgetAccepted(p.request_id);continue;}
      if(subscriptions.has(p.request_id))continue;
      // After reload, the normal session sync renders the authoritative messages.
      let view=views.get(p.request_id);if(!view){view={id:p.request_id,sid:p.session_id,message:p.message,created_at:Date.now(),text:'',reasoning:'',tools:[],status:'pending',awaitingDelivery:!!p.delivery};views.set(view.id,view);}
      const cb=pendingCallbacks.get(p.request_id)||callbacks(view);
      pendingCallbacks.delete(p.request_id);await submit(p,cb);
    }
  }
  async function refreshQueue(){
    if(refreshing||!monitorToken)return;refreshing=true;
    try{const data=await request('/api/chat/queue');
      // A list request started before the terminal frame can return afterwards.
      jobs=(data.jobs||[]).filter(j=>terminal.has(j.status)||!views.get(j.id)?.finishedAt);
      /* 2026-12-06 一数一源：服务端 answered_clarify_ids 是「答没答完」的唯一真源，
         每次拿到队列都灌进前端镜像，后面所有已答判断只认它。 */
      try{window.pwClarifySyncAnswered?.(jobs);}catch(e){}
      /* clarify 卡片兜底（2026-11-12 用户手机实测：刷新后只有「叫了 clarify」的工具卡，
         选择面板根本不出现）。三种失效路径都靠这一步救：
           ① panel-clarify.js 还没加载完，快照先到，window.pwClarifyAsk 是 undefined；
           ② 卡片已经画好，又被某次 chatBody 重绘冲掉；
           ③ 事件流没把 clarify 那帧送到。
         队列每 4 秒就带着 pending_clarify 回来，以它为准补一次，ask() 自己按 clarify_id 去重。
         【2026-12-03 主人第 1 条】原来这里只要 j.session_id===currentSession，
         别的会话挂着的提问永远补不回来（切过去也没有）。现在凡已打开的标签都补，
         ask() 自己会把卡片挂进对应会话的 DOM / 缓存里，不会串到当前屏幕。 */
      for(const j of jobs){
        if(!j.pending_clarify)continue;
        if(j.status==='done'||j.status==='failed'||j.status==='cancelled')continue;
        /* 2026-12-06 一数一源：服务端说这题答过了就绝不补卡。
           answered_clarify_ids 是落盘的唯一真源，不信前端任何本地副本。 */
        const _cid = j.pending_clarify && j.pending_clarify.clarify_id;
        if(_cid && window.pwClarifyIsAnswered && window.pwClarifyIsAnswered(_cid))continue;
        try{window.pwClarifyAsk?.({...j.pending_clarify,request_id:j.id},j.session_id);}catch(e){}
      }
      /* 顶栏状态先从队列补，再画消息蒙版 —— 顺序反过来的话 renderAlarms 一抛异常，
         补状态这段就被 catch 吞掉，刷新后顶栏永远是空的。 */
      try{      /* 2026-11-11（用户实测：刷新后「输入框状态还有，顶上的消息状态没了」）：
       * 顶栏状态原来只存在内存 _tabGenState 里，一刷新就归零，而输入框那套是从服务端队列
       * 重新长出来的 —— 所以刷新后两处必然不同步。这里反过来：队列里真有 pending/running，
       * 就按队列把顶栏状态和跑马灯补出来，不需要等下一个 stream 事件。
       * 只在「没有活跃订阅」时补，避免把正在流动的工具文案盖成通用文案。 */
        if(currentSession&&typeof window.genBarShow==='function'){
        var mine=jobs.filter(function(j){return j.session_id===currentSession;});
        var runJob=mine.find(function(j){return j.status==='running';});
        var pendJobs=mine.filter(function(j){return j.status==='pending';});
        var qids=pendJobs.map(function(j){return j.id;});
        var driven=[...subscriptions.values()].some(function(s){return !s.finished&&s.sid===currentSession&&Date.now()-(s.lastFrame||0)<STALL_MS;});
        var st=(window._tabGenState||{})[currentSession];
        if(!driven&&(runJob||pendJobs.length)){
          if(runJob){
            /* 每轮都刷一次 ts：_paintStateBadge 有 25s 陈旧自清，只补一次会被自己清掉。 */
            try{window.genBarShow('generating','',currentSession);}catch{}
          }else if(pendJobs.length){
            var n=pendJobs.length;
            try{window.genBarShow('queued',n>1?BubbleStatus.NOTE.queuedAhead(n-1):BubbleStatus.NOTE.queued,currentSession);}catch{}
          }
        }
        /* 气泡特效与顶栏状态分开维护（2026-11-11 用户第 29 条）：
         *   正在执行那条 → 彩色跑马灯；还没执行的每一条 → 呼吸灯 + 「取消」按钮。
         * 不能塞进上面 `!driven` 里：有活跃订阅时也要把排队那几条标出来，
         * 否则「连发三条」只能看见第一条在转，后两条排队完全没提示。 */
        /* 2026-11-13（用户第 41 条）：先把订阅建起来再补占位。顺序反了会先画一个
           没有操作栏的裸气泡，等 renderTurn 再画一个真的，中间这几秒能看见两条。 */
        for(const j of jobs)if(j.session_id===currentSession&&!subscriptions.has(j.id)&&j.status!=='interrupted')watchJob(j);
        /* 刷新后「只剩我的气泡 + 一颗按钮」的真凶在这里：历史重绘（loadSessionMessages
           或切会话）整片换掉 chatBody，队列气泡跟着消失；而订阅还在 subscriptions 里，
           下一轮 refreshQueue 判定「已订阅」直接跳过 watchJob，于是助手侧的「回答窗口」
           再也不会被画回来，占位气泡又只有用户一侧。
           顺序必须是「先补画、再补占位」：反过来的话 renderTurn 看见占位气泡已经占了
           user 这一侧，就只补助手气泡，用户侧永远停在没有复制/引用按钮的占位壳上。 */
        for(const st of subscriptions.values()){
          if(st.finished||st.sid!==currentSession||views.get(st.id)?.awaitingDelivery)continue;
          const v=views.get(st.id);if(!v)continue;
          const node=document.querySelector('.msg.assistant[data-request-id="'+v.id+'"]');
          const sb=node&&node.querySelector('.msg-statusbar');
          /* DOM 没了 → 整对重建；DOM 在但状态栏被历史重绘抹平了 → 重画一次状态栏 */
          if(!node||(!terminal.has(v.status)&&(!sb||sb.hidden))){try{renderTurn(v);}catch(e){}}
        }
        try{resyncQueueFx();}catch(e){}
      }
      /* 同会话有未处理的 interrupted 会把后面所有 pending 一直挡在队列里（panel-queue.js:132），
       * 这时显示「正在思考」就是骗人，直接说清楚。 */
      const blocked=[...jobs].some(j=>j.session_id===currentSession&&j.status==='interrupted'&&!j.resolved_at);
      if(blocked&&jobs.some(j=>j.session_id===currentSession&&j.status==='pending')){
        try{window.genBarShow?.('queued','排队卡住：上一轮被中断，先处理',currentSession);}catch{}
      }
      }catch{}
      renderAlarms();updateSend();
      for(const j of jobs)if(j.session_id===currentSession&&!subscriptions.has(j.id)&&j.status!=='interrupted')watchJob(j);
      /* 状态条计时基准（2026-11-19 用户实测：刷新后从 0s 重新计时，结束才正确）。
         刷新把页面内存清空了，能说明「这一轮什么时候开始的」只有队列 job 落盘的 started_at。
         这里先把它挂到 window 上给 setBubbleStatus 取，再纠正已经盖章盖晚了的运行中气泡。 */
      try{
        const run=(window._sbRunStarts=window._sbRunStarts||{});
        for(const j of jobs)if(j.started_at)run[j.id]=j.started_at;
        if(typeof window.pwSyncRunStarts==='function')window.pwSyncRunStarts();
      }catch(e){}
      /* 2026-11-11：状态必须以服务端队列为准，不能再只进不出。
       * 之前的毛病：标题行的「正在思考」一旦点亮就没人关；iPad 刷新后本地状态没了，
       * 但队列里留下的 pending 又把它点回来，于是任务早就停了、界面还在思考。
       * 这里每次 refreshQueue（4s）比对一次：本会话既没有活的 queue job、也没有没跑完的本地订阅，
       * 就清状态 + 摘掉气泡跑马灯。 */
      const live=new Set();
      for(const j of jobs) if(j.status==='pending'||j.status==='running') live.add(j.session_id);
      /* 本地订阅不再无限期算「活」：队列里没有它、又超过 12 秒没进队列，
         就当它已经死了。否则一个卡住/被丢掉订阅会永远把顶栏点亮成「正在回复」。 */
      for(const s of subscriptions.values()){
        if(s.finished) continue;
        if(Date.now()-(s.startedAt||0) < STALL_MS) live.add(s.sid);
      }
      if(typeof window.genBarReconcile==='function') window.genBarReconcile([...live]);
      else for(const sid of Object.keys(window._tabGenState||{})) if(!live.has(sid)) { try{window.genBarReset?.(sid);}catch{} }
      /* 队列空了就把环收干净：历史重绘保住的是旧节点，.running/.queued 类不会自己掉。
         只看 jobs+views 的真实活跃 id，不拿订阅 12s 窗口当活——那会让完成态一直带跑马灯。 */
      const _aliveIds=new Set();
      for(const j of jobs) if(j.status==='pending'||j.status==='running') _aliveIds.add(j.id);
      for(const v of views.values()) if(!terminal.has(v.status)) _aliveIds.add(v.id);
      if(!live.has(currentSession) || !_aliveIds.size) { try{window._markRunningMsg&&window._markRunningMsg(false);}catch{} }
      /* 2026-11-29 主人报：对话已经停了，气泡底下还挂着「正在回复」。
         顶栏（genBarReconcile）和左侧列表都在上面清干净了，唯独气泡里的
         .msg-statusbar 没人管 —— 它只在 renderTurn 里按 view.live 写，
         而 view.live 被清掉时不一定有重绘，于是这一行就永远留在 DOM 上。
         会话已经不在活跃集合里、气泡也没在跑题时，直接把状态条收掉。 */
      try{
        for(const view of views.values()){
          if(_aliveIds.has(view.id)) continue;
          view.live=null;
          const node=document.querySelector('.msg.assistant[data-request-id="'+view.id+'"]');
          if(node&&typeof clearBubbleStatus==='function') clearBubbleStatus(node,0);
        }
        /* 兜底：服务端已经没有任何活任务，页面上残留的状态条一律收掉
           （覆盖刷新后 views 里没有记录、节点却还在的情况）。 */
        if(!_aliveIds.size){
          /* 只收实时状态条（正在回复/跑工具），sb-done 是历史定格卡，不许动。 */
          document.querySelectorAll('#chatBody .msg.assistant .msg-statusbar:not([hidden]):not(.sb-done):not(.sb-alert)')
            .forEach(function(bar){
              const root=bar.closest('.msg.assistant');
              if(root&&typeof clearBubbleStatus==='function') clearBubbleStatus(root,0);
              else bar.hidden=true;
            });
        }
      }catch(e){}

    }
    catch{ /* The connection banner owns the offline state. Keep the last durable view. */ }
    finally{refreshing=false;}
  }
  document.addEventListener('click',async e=>{
    const b=e.target.closest('[data-queue-cancel],[data-queue-resolve],[data-outbox-retry]');if(!b)return;b.disabled=true;
    try{if(b.dataset.queueCancel)await request('/api/chat/queue/'+b.dataset.queueCancel+'/cancel','POST',{});
      if(b.dataset.queueResolve){
        const result=await request('/api/chat/queue/'+encodeURIComponent(b.dataset.queueResolve)+'/resolve','POST',{});
        if(!result.ok) throw new Error(result.error||'恢复确认失败');
        jobs=jobs.filter(j=>j.id!==b.dataset.queueResolve);
        renderAlarms();
      }
      if(b.dataset.outboxRetry)await resumeOutbox();await refreshQueue();
    }catch(err){toast(err.message);}finally{b.disabled=false;}
  });

  function getDraft(sid){sid=sid||'new';if(!localDrafts.has(sid))localDrafts.set(sid,{...read('panel-draft-v2:'+sid,{revision:0,text:'',attachments:[],options:{},conflicts:[],dirty:false}),saving:false});return localDrafts.get(sid);}
  function saveLocal(sid,d){localDrafts.set(sid,d);_tabDrafts[sid]=d.text;try{write('panel-draft-v2:'+sid,{...d,saving:false});setDraftDurability(sid,'local',true);return true;}catch{setDraftDurability(sid,'local',false);return false;}}
  function setDraftDurability(sid,kind,value){const state=draftDurability.get(sid)||{local:true,server:false,pending:false};state[kind]=value;draftDurability.set(sid,state);renderDraftDurability(sid);}
  function scheduleDraftRetry(sid){clearTimeout(draftRetryTimers.get(sid));draftRetryTimers.set(sid,setTimeout(()=>{if(navigator.onLine)syncDraft(sid);},5000));}
  function renderDraftDurability(sid){
    const composer=document.getElementById('chatComposer');if(!composer||sid!==currentSession)return;
    let box=document.getElementById('draftDurabilityStatus');if(!box){box=document.createElement('p');box.id='draftDurabilityStatus';box.className='draft-durability-status';box.setAttribute('role','status');box.setAttribute('aria-live','polite');box.hidden=true;composer.prepend(box);}
    const state=draftDurability.get(sid)||{local:true,server:false,pending:false};
    const d=localDrafts.get(sid);const changed=!!d?.dirty;
    const protectedCopy=state.local||state.server;
    // 2026-11-11：用户明确说这个条「时不时跳出来影响使用」。所以只保留「真的会丢字」这一种情况：
    // 本机和服务器都没存上。其余（正在保存 / 只在服务器 / 服务器稍后重试）全部闭嘴。
    box.textContent=(changed&&!protectedCopy)?'草稿未保存（本机与服务器都失败），别关页面。':'';
    box.hidden=!box.textContent;
  }
  function draftOptions(sid){return {model:typeof _getSessionModel==='function'?_getSessionModel(sid==='new'?'':sid):null,skills:typeof _activeSkills!=='undefined'?_activeSkills:[],connector:typeof _selectedConnector!=='undefined'?_selectedConnector:null};}
  function captureDraft(sid,contentOnly=false){
    if(applyingDraft)return;
    sid=sid||'new';if(sid!==currentDraft)return;
    const ta=document.getElementById('chatInput');if(!ta)return;
    const d=getDraft(sid);const text=ta.value,attachments=JSON.parse(JSON.stringify(_pendingAttachments||[])),options=draftOptions(sid);
    if(d.text===text&&JSON.stringify(d.attachments)===JSON.stringify(attachments)&&(contentOnly||JSON.stringify(d.options)===JSON.stringify(options)))return;
    markDraftEdit(sid);
    const next={...d,text,attachments,options,dirty:true,local_updated_at:Date.now()};
    if(!saveLocal(sid,next))toast('草稿本机保存失败，正在尝试同步。');
    clearTimeout(draftTimers.get(sid));draftTimers.set(sid,setTimeout(()=>syncDraft(sid),600));
  }
  async function syncDraft(sid){
/* 渠道会话是只读预览，没有输入框，也就不存在草稿。原来照发 /api/workspace-ui/draft，
       服务端 safeId 不认 chan: 前缀，每打开一次渠道会话就两三条 400（2026-12-01）。 */
    if(/^chan:/.test(String(sid||'')))return;
    const d=getDraft(sid);if(draftSyncing.has(sid))return;draftSyncing.add(sid);
    const edit=editVersion(sid);
    const isEmpty=!(d.text||'').trim()&&!(d.attachments||[]).length;
    try{
      // revision=0 does not prove that the server has no draft.
      if(d.dirty&&isEmpty&&sid==='new'&&!d.revision&&!d.sentClear){saveLocal(sid,{...d,dirty:false});setDraftDurability(sid,'server',true);return;}
      if(d.dirty){setDraftDurability(sid,'pending',true);
        const result=await request('/api/workspace-ui/draft?session_id='+encodeURIComponent(sid),'PUT',{...d,client_id:clientId});
        const latest=getDraft(sid);
        setDraftDurability(sid,'server',true);
        if(editVersion(sid)===edit){saveLocal(sid,{...result.draft,dirty:false});setDraftDurability(sid,'server',true);clearTimeout(draftRetryTimers.get(sid));}
        else{saveLocal(sid,{...latest,revision:result.draft.revision});setDraftDurability(sid,'server',false);}
      }else{
        const remote=await request('/api/workspace-ui/draft?session_id='+encodeURIComponent(sid),undefined,undefined,AbortSignal.timeout?.(8000));
        // A response started before a local edit or send must not restore the old draft.
        if(remote.revision>getDraft(sid).revision&&editVersion(sid)===edit&&!getDraft(sid).dirty&&!preparingDraftSends.has(sid)){
          saveLocal(sid,{...remote,dirty:false});
          if(currentDraft===sid)applyDraft(sid);
        }
      }
    }catch(e){
      if(d.dirty)setDraftDurability(sid,'server',false);
      if(e.status===409&&e.result?.draft){
        const remote=e.result.draft||{};
        const latest=getDraft(sid);
        const remoteText=remote.text||'',remoteEmpty=!remoteText.trim()&&!(remote.attachments||[]).length;
        // 对方那份是空的，或两边内容其实一样 → 不是冲突，只是版本号过期（另一台设备打开过会话、
        // 发过一条空内容，就把 revision 顶上去了）。认领新版本静默重推，不要把空内容摆成"冲突"。
        const same=remoteText===latest.text&&JSON.stringify(remote.attachments||[])===JSON.stringify(latest.attachments||[])&&JSON.stringify(remote.options||{})===JSON.stringify(latest.options||{});
        if(editVersion(sid)===edit&&(same||(remoteEmpty&&edit===0&&!latest.sentClear))){
          // Ignore a stale dirty cache from a previous page, but never drop typing in this page.
          saveLocal(sid,{...remote,dirty:false});setDraftDurability(sid,'server',true);
          if(currentDraft===sid)applyDraft(sid);
        }else{
          /* 2026-11-13 第39条：草稿不再做「两份对比、你挑一份」——那是在拿用户的时间
             替程序擦屁股。谁正在打字谁赢：认领服务端版本号，把本机内容重新推上去。 */
          setDraftDurability(sid,'server',true);latest.revision=remote.revision;latest.conflicts=[];
          latest.conflict_remote=null;latest.dirty=true;
          saveLocal(sid,latest);setTimeout(()=>syncDraft(sid),0);
        }
      }
      else if(d.dirty)scheduleDraftRetry(sid);
    }finally{draftSyncing.delete(sid);setDraftDurability(sid,'pending',false);if(getDraft(sid).dirty&&editVersion(sid)!==edit)setTimeout(()=>syncDraft(sid),0);}
  }
  function applyDraft(sid){
    const d=getDraft(sid),ta=document.getElementById('chatInput');if(!ta||sid!==currentDraft)return;
    applyingDraft=true;
    try {
      ta.value=d.text||'';_pendingAttachments=(d.attachments||[]).slice();renderAttachChips();
      if(d.options&&'model'in d.options&&sid!=='new'){_setSessionModel(sid,d.options.model||'');if(typeof _syncModelBtn==='function')_syncModelBtn();}
      _activeSkills=(d.options?.skills||[]).slice();
      _selectedConnector=d.options?.connector||'';
      if(window.panelConnectorRestore)panelConnectorRestore();
      autoResize(ta);renderDraftConflict(sid);renderDraftDurability(sid);
    } finally { applyingDraft=false; }
  }
  function renderDraftConflict(sid){
    /* 2026-11-13 第39条：草稿箱改「简洁无感」——没有比对弹窗、没有「查看两份草稿」、
       没有「稍后处理」。旧版本残留在 localStorage 的 conflict_remote 顺手清掉，
       输入框上方那条提示条永久隐藏。 */
    const d=getDraft(sid);
    if(d&&d.conflict_remote){d.conflict_remote=null;saveLocal(sid,d);}
    const box=document.getElementById('draftConflict');
    if(box){box.hidden=true;box.innerHTML='';}
  }
  function clearSentDraft(sid){
    markDraftEdit(sid);
    // Keep one request in flight per session; its finally schedules this newer edit.
    saveLocal(sid,{...getDraft(sid),text:'',attachments:[],dirty:true,sentClear:true,local_updated_at:Date.now()});
    if(currentDraft===sid)applyDraft(sid);
    syncDraft(sid);
  }
  window.panelClearSentDraft=sid=>clearSentDraft(sid||'new');
  window.saveDraft=function(sid,contentOnly){captureDraft(sid,contentOnly);};
  window.restoreDraft=function(sid){
    sid=sid||'new';if(sid!==(currentSession||'new'))return;
    currentDraft=sid;applyDraft(sid);syncDraft(sid);renderAlarms();updateSend();
  };
  // The setter runs before the old textarea can be replaced by the new session's draft.
  window.panelDraftSessionChanged=function(prev,sid){
    captureDraft(prev,true);
    restoreDraft(sid);
  };
  const previousRenderAttachments=renderAttachChips;
  window.renderAttachChips=function(){const value=previousRenderAttachments();captureDraft(currentSession);return value;};
  const previousSetModel=_setSessionModel;
  window._setSessionModel=function(sid,model){const result=previousSetModel(sid,model);if(sid===currentSession)captureDraft(sid);return result;};
  // Render by stable request ID, never through a closure that holds another tab's DOM.
  const views=new Map();
  // ── 工具看板：增量渲染（2026-11-13 重写）
  // 折叠状态不再在这里存第二份：ToolUI 把意愿挂在 .tool-calls 盒子自己身上，
  // 本函数只负责把内容增量补进去，然后调一次 ToolUI.paint 上色。
  // 以前这里存 {collapsed, open:Set}，按 data-tid 或 #索引 还原 —— 索引在卡片增删后
  // 会错位；盒子的折叠态还只写 aria-expanded，而 CSS 根本不看这个属性。
  function patchToolBox(area,tools,viewId){
    if(!area)return;
    const tpl=document.createElement('div');tpl.innerHTML=toolCallsHTML(tools,true,null,'view-'+viewId);
    const fresh=tpl.firstElementChild;
    /* 2026-11-30 专题整合：这里原本是 90 行手写的增量对账 —— 补 summary、补 .tool-list、
       按 data-tk 插卡、摘掉本轮不再存在的卡、逐张 replaceWith。四条渲染路径
       (流式 compose / 历史 msgHTML / 渠道频道 / 这里) 各写一份对账，就是
       「运行中的气泡和跑完的气泡长得不一样」的来源。现在只有一份真源
       ToolCard.groupHTML：整盒重建，开合意愿存在 ToolCard.state、按 data-box 还原。 */
    if(!fresh){
      const _hiddenMode=(window.ToolCard ? ToolCard.cfg().hidden : (window.panelToolsMode && panelToolsMode()==='hidden'));
      /* 隐藏模式：设置说不要就清空。空 tools：只在本来就没内容时清 —— 分不清
         「这轮真没调工具」还是「数据还没下发」，宁可多显示一会儿，也不抹掉在看的状态。 */
      if(_hiddenMode || !area.firstElementChild) area.replaceChildren();
      return;
    }
    const oldBox=area.firstElementChild && area.firstElementChild.classList && area.firstElementChild.classList.contains('tool-calls') ? area.firstElementChild : null;
    if(oldBox){
      const k=oldBox.getAttribute('data-box');
      if(k) fresh.setAttribute('data-box',k);
      if(oldBox.open) fresh.open=true;      /* 他当场点开过，重建时别收回去 */
    }
    area.replaceChildren(fresh);
    if(window.ToolUI)window.ToolUI.paint(fresh);
  }
  // 兼容旧调用点：折叠状态已由 ToolUI 自己维护，这里不再收集第二份。
  window.__durableToolState={save(){}};
  function mergeSteering(view, entry) {
    view.steering ||= {};
    const previous = view.steering[entry.id];
    if (previous?.status === 'applied' || (previous?.status === 'undelivered' && entry.status === 'pending')) return;
    view.steering[entry.id] = entry;
  }

  function renderSteering(view) {
    if (view.sid !== currentSession || _channelViewActive) return;
    const entries = Object.values(view.steering || {}).sort((a,b) => a.at - b.at);
    if (!entries.length) return;
    const bubble = document.querySelector('#chatBody .msg.user[data-request-id="' + CSS.escape(view.id) + '"] .msg-bubble');
    if (!bubble) return;
    const signature = JSON.stringify(entries);
    const previous = bubble.querySelector('.turn-steering');
    if (previous?.dataset.signature === signature && previous.querySelector(':scope > .turn-steering-original')) return;
    const original = document.createElement('div');
    const originalItem = previous?.querySelector('.turn-steering-original') || bubble.querySelector(':scope > .turn-steering-original');
    if (originalItem) {
      original.innerHTML = originalItem.innerHTML;
    } else {
      for (const child of [...bubble.childNodes]) {
        if (child.nodeType === Node.TEXT_NODE || child.nodeName === 'BR') original.append(child);
      }
    }
    const html = turnSteeringHTML(original.innerHTML, view.steering);
    if (previous && previous.contains(originalItem)) previous.outerHTML = html;
    else {
      previous?.remove();
      originalItem?.remove();
      const quote = bubble.querySelector(':scope > .quote-block');
      if (quote) quote.insertAdjacentHTML('afterend', html);
      else bubble.insertAdjacentHTML('afterbegin', html);
    }
  }

  function renderTurn(view){
    if(view.sid!==currentSession||_channelViewActive)return;
    const body=document.getElementById('chatBody');if(!body)return;
    let node=body.querySelector('.msg.assistant[data-request-id="'+view.id+'"]');
    if(!node){
      if(!body.querySelector('.msg'))body.innerHTML='';
      if(!body.querySelector('.msg.user[data-request-id="'+view.id+'"]')){
        /* 气泡正文用 ask（用户自己打的话），附件必须从 message 里拿——
           以前只传 ask 字符串，发出去的语音/文件在气泡里根本不显示。 */
        let userContent = view.ask!==undefined ? view.ask : view.message;
        if(view.ask!==undefined && view.message && typeof view.message==='object' && ((view.message.files||[]).length || (view.message.images||[]).length)){
          userContent = {...view.message, text: view.ask};
        }
        body.insertAdjacentHTML('beforeend',msgHTML({role:'user',content:userContent,ts:view.created_at,request_id:view.id,...view.user_identity}));
      }
      if(view.quote){const ub=body.querySelector('.msg.user[data-request-id="'+view.id+'"] .msg-bubble');if(ub&&!ub.querySelector('.quote-block'))ub.insertAdjacentHTML('afterbegin','<div class="quote-block"><div class="quote-label">引用</div>'+escapeHtml(view.quote)+'</div>');}
      body.insertAdjacentHTML('beforeend',msgHTML({role:'assistant',content:'',ts:view.created_at,request_id:view.id,...view.identity}));
      node=body.querySelector('.msg.assistant[data-request-id="'+view.id+'"]');
    }
    renderSteering(view);
    window.pwClarifyMountPending?.(body, view.sid);
    const bubble=node.querySelector('.msg-bubble');let text=bubble.querySelector('.durable-reply');
    // History reloads replace the DOM without changing the tool data.
    // A new tool container must always be painted at least once.
    /* 三层信息带（2026-11-12 用户第 32 条）：
       ① .msg-statusbar 在正文之下、工具调用之上 = 现在进行时（2026-11-13 第 40 条从顶部移下来）；② .msg-flags 在底部 = 已发生的事实。
       历史气泡由 msgHTML 渲染、本来就带这两个容器；这里只补缺，不重建。 */
    if(!bubble.querySelector('.msg-statusbar')){
      var _sb=document.createElement('div');_sb.className='msg-statusbar';_sb.hidden=true;
      var _tbox=bubble.querySelector('.durable-tools')||bubble.querySelector('.chat-info');
      if(_tbox)bubble.insertBefore(_sb,_tbox);else bubble.append(_sb);
    }
    if(!bubble.querySelector('.msg-flags'))bubble.insertAdjacentHTML('beforeend','<div class="msg-flags" hidden></div>');
    /* 2026-11-13：重建骨架前先把装饰节点摘下来。以前直接 innerHTML=骨架 会把
       .msg-actions / .msg-meta 一起删掉，下面 535 行再给它们设 hidden 就是
       「给 null 设属性」→ 抛错 → 整轮发送在 renderTurn 里中断、submit 根本没跑，
       用户看到的是：气泡出来了、字回到输入框、弹一句「消息未发送」。 */
    /* 2026-11-13 修正：.msg-actions / .msg-meta 已回到 .msg 直接子节点（与 user 分支、CSS grid 一致），
       重建 bubble.innerHTML 只动气泡自己的子节点，天然碰不到 footer，不再需要「先摘下来再塞回去」。
       以前那段摘挂逻辑基于「footer 在气泡内」的错误结构，现在保留只会把 footer 又拖回气泡里。 */
    if(!text){view.toolSignature=null;bubble.innerHTML='<div class="durable-reply md-text"></div><div class="durable-reasoning"></div><div class="msg-statusbar" hidden></div><div class="durable-tools"></div><div class="chat-info"></div><div class="msg-flags" hidden></div>';text=bubble.querySelector('.durable-reply');}
    /* 服务端拼进正文的「（执行已中断）」「📦 已自动压缩」渲染前抽成 chip：不改后端、不用重启 monitor */
    const _mk=(typeof splitSysMarkers==='function')?splitSysMarkers(view.text||''):{text:view.text||'',flags:[]};
    /* 本轮发生的「切到备选」由 onInfo 折成 chip 存这里，和正文抽出来的标记合成一排。
       2026-12-01（主人第 9 条）：持久化之后正文里会带同一行标记，按 key 去重 ——
       否则同一次降级会摆出两张一模一样的胶囊。 */
    if(view.sysFlags&&view.sysFlags.length){
      const _have={};(_mk.flags||[]).forEach(function(f){if(f&&f.key)_have[f.key]=1;});
      const _extra=view.sysFlags.filter(function(f){return !(f&&f.key&&_have[f.key]);});
      if(_extra.length)_mk.flags=_extra.concat(_mk.flags||[]);
    }
    /* 流式这条路径也要去重：否则同一张图在生成过程中先闪两次，跑完重渲染才变成一次。 */
    const _mkBody=(typeof dedupeMarkdownImages==='function')?dedupeMarkdownImages(_mk.text):_mk.text;
    text.innerHTML=renderMarkdown(_mkBody,!terminal.has(view.status));
    if(view.reasoning){const reasoning=bubble.querySelector('.durable-reasoning');let details=reasoning.querySelector('details');if(!details){reasoning.innerHTML='<details><summary>思考过程</summary><div></div></details>';details=reasoning.querySelector('details');}details.querySelector('div').textContent=view.reasoning;}
    const signature=JSON.stringify(view.tools||[]);
    if(signature!==view.toolSignature){patchToolBox(bubble.querySelector('.durable-tools'),view.tools||[],view.id);view.toolSignature=signature;}
    /* 2026-11-12（用户第 31 条）：服务端流头那句「正在思考…」写进 view.info 后没人清，
       整轮回复里（工具在跑、正文都在写了）气泡底下还一直挂着它。
       现在：纯进度类文案在已经有正文或工具卡时退场；「连接中断，正在恢复进度」
       这类真提示照旧显示，不跟着一起吞掉。 */
    const info=bubble.querySelector('.chat-info');
    const hasBody=!!((view.text||'').trim())||!!((view.tools||[]).length);
    /* labels 兜底一并去掉（2026-11-13 用户第 44 条）：排队态会兜出「等待执行」、
       运行态兜出「正在执行」，而气泡顶上的状态条正在写同一件事。底部只留真提示和报错。 */
    const _info=view.error||(!terminal.has(view.status)?(view.info||''):'');
    const _transient=new RegExp('^('+BubbleStatus.NOTE.progressPrefixes.join('|')+')').test(_info);
    /* 状态栏 alert 档已经把这句放在气泡顶部，底部 .chat-info 不再复读 */
    const _liveAlert=!!(view.live&&view.live.mode==='alert');
    /* 2026-11-13：进度类文案一律不进底部 —— 气泡顶部状态栏（🤔 正在思考 · 6s）已经在写同一件事，
       以前只在「有正文/工具后才藏」，所以在流头那几秒会出现上下两个「正在思考」。 */
    info.textContent=(_transient||_liveAlert||terminal.has(view.status))?'':_info;info.style.display=info.textContent?'flex':'none';
    /* 状态栏只活在本轮里，本轮一结束（done/interrupted/failed）就淡出；chip 相反，跟消息留着 */
    const flagsBox=bubble.querySelector(':scope > .msg-flags');
    {
      /* 结束类标记不进 chip 层：历史渲染由 turnEndState 收进状态条，流式这条路径也不能
         先闪一个「⚠ 执行已中断」再被重载换掉（同一句话上下两处，用户第 43 条）。 */
      const _fl=(typeof TURN_END_LABELS!=='undefined')?_mk.flags.filter(f=>!TURN_END_LABELS[f.label]):(_mk.flags||[]);
      const fh=(typeof flagsHTML==='function')?flagsHTML(_fl):'';
      /* 2026-12-07（主人第 6/9 条）：flagsHTML() 自带 <div class="msg-flags"> 外壳，
         往已经是 .msg-flags 的容器里 innerHTML 就是套两层（div.msg-flags > div.msg-flags）。
         改成整块替换：有就换掉外层，没有就补一个，空了就摘掉。 */
      if(!fh){ if(flagsBox) flagsBox.remove(); }
      else if(flagsBox){ if(flagsBox.outerHTML!==fh) flagsBox.outerHTML=fh; }
      else bubble.insertAdjacentHTML('beforeend',fh);
    }
    /* 刷新回来时 view.live 是空的：onAccepted/onSnapshot 只在状态翻转时写它。
       于是排队中的那条连「排队中」都画不出来，助手气泡就是纯空壳（用户第 41 条）。 */
    if(!terminal.has(view.status)&&!view.live){
      if(view.status==='pending')view.live={mode:'queued',text:BubbleStatus.text('queued'),icon:BubbleStatus.icon('queued')};
      else if(view.status==='running'){var _m=view.text?'generating':'thinking';view.live={mode:_m,text:BubbleStatus.text(_m),icon:BubbleStatus.icon(_m)};}
    }
    /* 真实起点随节点走：setBubbleStatus 的 _sbStamp 优先读它，刷新后不再从 0s 起算。 */
    if(view.started_at)node.setAttribute('data-run-start',String(view.started_at));
    /* 2026-12-07（主人第 9 条）：本轮换过路就必须留下一张可展开的结束卡 ——
       chip 层已经不画「降级」了（flagsHTML 拒绘），状态条再被 clear 掉，
       这件事在实时气泡里就彻底没有出口。结构、文案与历史渲染
       （tabs.js → turnEndState → barHTML）完全同一句话，刷新前后不换脸。 */
    var phase=({pending:'queued',running:'running',cancelled:'stopped',interrupted:'stopped'})[view.status] || view.status;
    /* 2026-12-07：没有 turn（旧轮次 / 收尾被中断）时，也要让状态条能展开说清原因 ——
       以前 detail 只取 view.error，失败但没 error 字段时就退化成点不开的一行。 */
    var _turnFallback=view.error || (view.status==='failed' ? ('这一轮失败了'+(view.info?('：'+view.info):'，没有拿到可读的错误原文')) : '');
    var turn=view.turn || {startedAt:view.started_at,detail:_turnFallback,attempts:[]};
    if(!turn.phase || (terminal.has(view.status) && /^(running|queued|unknown)$/.test(turn.phase))){
      const ms=view.started_at&&view.finishedAt ? Math.max(0,view.finishedAt-view.started_at) : 0;
      turn={...turn,phase,ms:turn.ms||ms,detail:view.error || turn.detail};
    }
    turn=window.ChatesTurnCompat?.withReportedFallback?.(turn,_mk.fallback) || turn;
    paintBubbleTurn(node,turn,view.live);
    if(view.finishedAt) node.dataset.queueFinished=turn.phase;
    node.dataset.content=_mkBody;const _actBar=node.querySelector('.msg-actions');if(_actBar)_actBar.hidden=!terminal.has(view.status);
    if(view.usage){const meta=node.querySelector('.msg-meta');if(meta)meta.textContent=(view.identity?.sender||'Hermes')+' · '+fmtDateTime(view.created_at)+' · '+(view.usage.total_tokens??(view.usage.prompt_tokens||0)+(view.usage.completion_tokens||0))+' tokens';}
    /* 2026-12-01（主人第 6 条·卡顿）：这里是流式每一拍都会走的路径，以前每拍都
       body.innerHTML 序列化整段聊天记录再按会话存一份字符串 —— 消息越长越贵，
       PC 上和手机上都在为「切换会话能立刻显示」付 CPU 和内存。改成同一会话
       1s 最多快照一次；收尾/切会话那几处仍然强制写，切走再回来不会丢内容。 */
    if(autoScrollActive())followChatBottom();
    var _now=Date.now();
    if(view.finishedAt||!_chatSnapAt[view.sid]||_now-_chatSnapAt[view.sid]>1000){_chatHTML[view.sid]=(window.pwClarifyCapture?window.pwClarifyCapture(view.sid,body):body.innerHTML);_chatSnapAt[view.sid]=_now;}
  }
  document.addEventListener('hermes:display',function(){views.forEach(view=>{view.toolSignature=null;var node=document.querySelector('.msg.assistant[data-request-id="'+view.id+'"] .durable-tools');if(node)node.replaceChildren();renderTurn(view);});});
  // Discord 式状态文案：动词 + 目标（"读取 index.html" / "运行代码 import subprocess…"）
  const TOOL_VERB={read_file:'读取',write_file:'写入',patch:'编辑',terminal:'运行终端',execute_code:'运行代码',
    vision_analyze:'看图',search_files:'搜索文件',todo:'更新任务',web_search:'搜索网页',web_extract:'抓取网页',
    skill_view:'读技能',delegate_task:'派子代理',memory:'记入记忆',text_to_speech:'合成语音',clarify:'询问',
    browser:'浏览网页',cronjob:'排定时任务',session_search:'翻历史'};
  function callbacks(view){const paint=()=>_throttledRender('queue:'+view.id,()=>renderTurn(view),100);
    const seenTools=new Map();
    // 状态源：genBar 一套（按会话记 mode/text/start）→ 会话标题旁徽标 + 左侧列表同步。
    // 队列这条路以前完全没有接 genBar，只有底部队列条的「正在执行」，所以状态提示像是消失了。
    const say=(mode,text,icon)=>{try{genBarShow(mode,text,view.sid,icon);}catch{}
      /* 同一条状态同时写进气泡状态栏：标题旁是会话级，气泡里是「这一轮回复」级 */
      view.live={mode:mode,text:text||BubbleStatus.text(mode),icon:icon||BubbleStatus.icon(mode)};};
    /* 本轮一结束立刻同步队列：气泡环只认队列真源，不能等 4s 轮询（2026-11-13 用户第 39 条）。
       以前 genBarDone 里直接 _markRunningMsg(false) 清环，会把同会话还排在队里的
       pending 呼吸灯一起抹掉——所以清环的权限收到这里，按服务端 jobs 说话。 */
    const finishBar=(mode,text)=>{try{genBarDone(mode,text,2200,view.sid);}catch{}try{refreshQueue();}catch{}};
    _tabStreaming[view.sid]=true;try{renderSessionTabs();}catch{}
    return {
    onSteering:entry=>{mergeSteering(view, entry);renderSteering(view);},
    onAccepted:j=>{Object.assign(view,{identity:j.identity,user_identity:j.user_identity,status:j.status});say(j.status==='pending'?'queued':'thinking');paint();try{resyncQueueFx();}catch(e){}},
    onSnapshot:j=>{const was=view.status;Object.assign(view,{identity:j.identity,user_identity:j.user_identity,status:j.status});
      Object.values(j.steering || {}).forEach(entry => mergeSteering(view, entry));
      if(j.started_at)view.started_at=j.started_at;
      if(terminal.has(j.status) && j.finished_at)view.finishedAt=j.finished_at;
      /* 快照就是「服务端现在到底在干嘛」：状态从 pending 翻到 running 时顶栏必须跟着翻。
         以前只 Object.assign 不 say()，于是 POST 那一刻写的「排队中，轮到会自动执行」再没人改，
         任务早跑起来了顶栏还在排队（2026-11-12 用户手机实测：排队中一直挂到 clarify 卡刷出来）。 */
      if(j.status!==was&&j.status==='running')say('thinking');
      /* 刷新回来接着看：快照说还在跑就把状态栏点起来；说已经完了就清掉 */
      if(terminal.has(j.status))view.live=null;else if(!view.live&&j.status==='running')say('thinking');
      paint();
      /* 状态翻转就是环该换位置的时候：排队呼吸灯 → 彩色跑马灯，别等 4s 轮询 */
      if(j.status!==was){try{resyncQueueFx();}catch(e){}}},
    onDelta:d=>{view.text+=d;view.status='running';view.info='';if(!view._sawText){view._sawText=true;}say('generating');paint();},onReplace:t=>{view.text=t;paint();},
    onReasoning:d=>{view.reasoning+=d;view.info='';say('reasoning');paint();},
    onTool:t=>{const key=t.toolCallId||t.tool,index=view.tools.findIndex(x=>(x.toolCallId||x.tool)===key);const now=Date.now();
      if(index<0){t._t0=now;t._ms=0;view.tools.push(t);}
      else{const prev=view.tools[index],merged={...prev,...t};
        if(prev._t0)merged._t0=prev._t0;
        /* 记一次耗时：工具再快也留得下「已完成 · 0.4s」，不会只剩「一闪而过」 */
        if(!merged._ms&&merged._t0&&/^(done|completed|finished|ok|error|failed|cancelled|interrupted)$/i.test(merged.status||''))merged._ms=now-merged._t0;
        view.tools[index]=merged;}
      view.info='';
      // 「图标 + 动作 + 目标 ×N」：图标用工具自己的 emoji（🐍/📖/🔧/💻/✍️…），和 Discord 那套一致
      const zh=TOOL_VERB[t.tool]||t.toolZh||t.tool||'工具';
      const lbl=String(t.label||'').replace(/\s+/g,' ').trim();
      const sig=zh+'\u0000'+lbl;
      seenTools.set(sig,(seenTools.get(sig)||0)+1);
      const nth=seenTools.get(sig);
      const txt=(lbl?zh+' '+lbl.slice(0,44):zh)+(nth>1?' (×'+nth+')':'');
      say('tool',txt,t.emoji||BubbleStatus.icon('tool'));paint();},
    onUsage:u=>{view.usage=u;paint();},
    onTurn:turn=>{view.turn=turn;paint();},
    onInfo:(i,pkt)=>{const s=String(i||'');
      if(pkt?.turn_progress && view.turn) return;
      view.info=s;
      /* 真提示（连接中断/正在恢复）转成状态栏 alert 档，不再既占状态栏又占底部一行 */
      if(/重连|连接中断|恢复进度/.test(s))view.live={mode:'alert',text:s,icon:'🔄'};
      paint();},
    onError:e=>{view.error=e;view.status='failed';view.info='';view.live=null;finishBar('error','出错');paint();},
    onDone:(stopped,status)=>{
      view.status=status || (stopped?'interrupted':view.error?'failed':'done');
      view.info='';
      view.live=null;
      if(status) view.finishedAt ||= Date.now();
      _tabStreaming[view.sid]=false;
      _flushStreamRender('queue:'+view.id);
      renderTurn(view);
      finishBar(stopped?'stopped':view.status==='failed'?'error':'done',stopped?'已停止':view.status==='failed'?'失败':'完成');
      loadSessions();
      if(!stopped&&view.text&&localStorage.getItem('fnos-voice-autoplay')==='1'&&view.sid===currentSession)setTimeout(()=>{const button=document.querySelector('.msg.assistant[data-request-id="'+view.id+'"] [onclick="speakMsg(this)"]');if(button)speakMsg(button);},250);
    },
  };}
  function watchJob(job){
    let view=views.get(job.id);if(!view){view={id:job.id,sid:job.session_id,message:job.message,created_at:job.created_at,started_at:job.started_at,identity:job.identity,user_identity:job.user_identity,turn:job.result?.turn,text:String(job.result?.reply||''),reasoning:String(job.result?.reasoning||''),tools:Array.isArray(job.result?.tools)?job.result.tools.slice():[],status:job.status,steering:job.steering};views.set(job.id,view);}
    const state={id:job.id,sid:job.session_id,cb:callbacks(view),text:view.text,reasoning:view.reasoning,seq:0,status:job.status,finished:false,failures:0,startedAt:Date.now()};subscriptions.set(job.id,state);subscribe(state);
  }
  window.panelGoalState = (sid, clear) => request('/api/chat/goal/' + encodeURIComponent(sid), clear ? 'DELETE' : 'GET');
  window.sendRaw=async function(text,opts){
    if(_channelViewActive){toast('当前是渠道记录预览，请先返回面板会话');return;}
    const attachments=JSON.parse(JSON.stringify(opts?.textOnly ? [] : _pendingAttachments||[])),selectedSkills=_activeSkills.slice(),selectedConnector=_selectedConnector,selectedModel=_getSessionModel(currentSession);
    // 引用：带【引用上下文】的那份只发给模型；气泡显示用户自己打的话 + 一条 quote-block
    const askText=text;let quoteForView=null;
    if(_currentQuote&&!opts?.textOnly){quoteForView=_currentQuote;text='【引用上下文】\n'+_currentQuote+'\n\n【用户追问】\n'+text;clearQuote();}
    // Keep a recovery copy before any asynchronous session creation or network request.
    const recoverable = opts?.goal?.action === 'start' ? '/goal -- '+opts.goal.text : opts?.command ? opts.command + ' ' + askText : askText;
    const recovery={text:recoverable,attachments,at:Date.now()};
    let sid=currentSession;
    const source=sid||'new';
    if(opts?.fromComposer){
      // Detach the submitted attachments before the first await, not after the queue payload is ready.
      _pendingAttachments=[];applyingDraft=true;
      try{renderAttachChips();}finally{applyingDraft=false;}
    }
    let submittedEdit=editVersion(source);
    try{
      write('panel-send-recovery',recovery);
      if(opts?.fromComposer){
        // Keep the composer empty across quick tab switches while preparing the send.
        markDraftEdit(source);submittedEdit=editVersion(source);
        preparingDraftSends.set(source,submittedEdit);
        localDrafts.set(source,{...getDraft(source),text:'',attachments:[],options:draftOptions(source),dirty:false});
      }
      if(!sid){const s=await request('/api/sessions','POST',{});if(!s.id)throw Error('创建会话失败');sid=s.id;if(!currentSession)currentSession=sid;_sessions.unshift(s);_openTabs.push(sid);persistTabs();renderRail();renderSessionTabs();updateHeader();}
      if (opts?.goal) {
        const state = await window.panelGoalState(sid, false);
        if (!['none', 'active', 'paused', 'done'].includes(state.status) || typeof state.running !== 'boolean') {
          throw Error('当前服务尚未加载长期目标功能');
        }
        if (state.running) throw Error('当前会话已有目标在执行');
        if (opts.goal.action === 'resume' && !['active', 'paused'].includes(state.status)) {
          throw Error('当前会话没有可继续的目标');
        }
      }
      const context=await pwSessionContext(sid),turn=[];
      if(!opts?.textOnly&&selectedSkills.length)turn.push('本轮希望参考的已安装技能：'+selectedSkills.join('、')+'。请先确认实际可用。');
      if(!opts?.textOnly&&selectedConnector){const c=await panelConnectorContext(selectedConnector);turn.push('本轮涉及已配置的连接器：'+c.name+'。只使用实际工具定义中存在的对应能力。');}
      /* 2026-11-16：这条 sendRaw 是「真的发出去」的那一条 —— 它覆盖了 compose.js 里
         同名的 sendRaw，所以 compose.js 的 doStream 整段都不会跑到，在那儿拼 system
         是白拼（第一次实测就是这样：system 抓到的是空串）。要注入就注入这里。 */
      if(!opts?.textOnly&&typeof window.capabilityTurnContext==='function'){const _cc=window.capabilityTurnContext();if(_cc)turn.push(_cc);}
      const _sysOverride=(typeof webNetOn==='function'&&!webNetOn()&&typeof WEB_OFF_RULE!=='undefined')?WEB_OFF_RULE:'';
      const model=selectedModel,payload={session_id:sid,request_id:uuid(),message:buildMessageContent(text+(turn.length?'\n\n【本轮参考上下文】\n'+turn.join('\n'):''),attachments),system:_sysOverride};
      if(opts?.goal) payload.goal=opts.goal;
      if(opts?.plan) payload.plan=true;
      if(opts?.delivery) payload.delivery=opts.delivery;
      if(opts?.delivery === 'steer' && attachments.length) throw Error('本轮补充只支持文字。附件请用 /queue。');
      if(typeof model==='object'&&model?.model){payload.model=model.model;if(model.provider)payload.provider=model.provider;}else if(model)payload.model=model;
      /* provider 提示（2026-11-16）：生图模型往往只挂在某个中转 provider 上，
         只给模型名会拿默认 provider 去调，模型根本不存在。画板通过 _cvProviderHint 传。 */
      if(payload.model&&!payload.provider&&window._cvProviderHint&&window._cvProviderHint[sid])payload.provider=window._cvProviderHint[sid];
      /* 思考强度（2026-11-21）：本函数是面板的真发送入口 —— 它直接 submit 进队列，
         既不走 compose 的 streamChat，也不往上冒泡，所以档位只能在这里挂。
         默认关（off）也发 {enabled:false}，好让日志/用量页说清这一轮思没思考。 */
      try{
        const _rlv=(typeof _getSessionReasoning==='function')?_getSessionReasoning(sid):'off';
        if(_rlv)payload.model_options={reasoning:(_rlv==='off'?{enabled:false}:{enabled:true,effort:_rlv})};
      }catch(e){}
      remember(payload);try{localStorage.removeItem('panel-send-recovery');}catch{}
      if(opts?.fromComposer&&editVersion(source)===submittedEdit)clearSentDraft(source);
      const view={id:payload.request_id,sid,message:buildMessageContent(text,attachments),ask:askText,quote:quoteForView,created_at:Date.now(),...context,text:'',reasoning:'',tools:[],status:'pending',awaitingDelivery:!!payload.delivery};views.set(view.id,view);if(!payload.delivery) renderTurn(view);return submit(payload,callbacks(view));
    }catch(e){
      try{localStorage.removeItem('panel-send-recovery');}catch{}
      const d=getDraft(source);if(editVersion(source)===submittedEdit&&(opts?.fromComposer||!d.text)){markDraftEdit(source);saveLocal(source,{...d,text:recoverable,attachments,dirty:true,local_updated_at:Date.now()});if(currentDraft===source)applyDraft(source);syncDraft(source);}
      toast('消息未发送，输入已保留：'+e.message);
    }finally{
      if(opts?.fromComposer&&preparingDraftSends.get(source)===submittedEdit)preparingDraftSends.delete(source);
      if(opts?.goal)updateSend();
    }
  };
  /* 2026-11-13（用户第 10 条）：队列跑下一条时报文/草稿会重建输入框，用户正在打的字被冲掉。
     这里记一笔「用户最近真敲过键盘」，applyDraft 遇到这种情况就不许回填（只存本地草稿）。 */
  const _composerEditAt={};
  window._pwComposerEditAt=_composerEditAt;
  document.addEventListener('click', e => {
    const retry = e.target.closest('.turn-steering-retry');
    if (!retry || retry.disabled) return;
    retry.disabled = true;
    Promise.resolve(window.sendRaw(retry.dataset.text, {command:'/queue', textOnly:true}))
      .finally(() => { retry.disabled = false; });
  });
  document.addEventListener('input',e=>{
    if(e.target&&e.target.id==='chatInput'){_composerEditAt[currentSession||'new']=Date.now();captureDraft(currentSession||'new');}
  });
  window.addEventListener('beforeunload',e=>{for(const [sid,d] of localDrafts){const state=draftDurability.get(sid)||{local:true,server:false};if(d.dirty&&!state.local&&!state.server){e.preventDefault();e.returnValue='';return;}}});
  window.addEventListener('pagehide',()=>captureDraft(currentSession,true));
  window.addEventListener('online',()=>{fetchToken().then(()=>{resumeOutbox();refreshQueue();for(const [sid,d] of localDrafts)if(d.dirty)syncDraft(sid);});});
  document.addEventListener('visibilitychange',()=>{if(document.hidden)captureDraft(currentSession,true);else{refreshQueue();resumeOutbox();}});
  async function init(){
    await fetchToken();
    /* 2026-12-01：勾只在真拿到数据时打。不许「试过了就绿」—— 主人原话：状态必须是真的。
       2026-12-06：队列和草稿合并成启动面板的第一格「本地数据」（主人第 43 条）。
       这两件事同一次 init 里串行做完就几毫秒，拆两行等于瞬间连跳两个绿勾，
       不反映任何用户能感知的等待；合成一格只报一次。任一抛错就画灰杠。 */
    var _localOk=true;
    try{await refreshQueue();}catch(e){_localOk=false;}
    try{restoreDraft(currentSession||'new');}catch(e){_localOk=false;}
    try{window.bootMaskMark&&window.bootMaskMark('local', !_localOk);}catch(e){}
    resumeOutbox();
    /* 2026-12-01（主人第 6 条·手机烫）：页面在后台时这条 4s 轮询也在跑，网络+解析
       一直烧电。隐藏就跳过（切回来时 visibilitychange 已经会立刻刷一次）。 */
    queueTimer=setInterval(()=>{if(document.hidden)return;refreshQueue();if(navigator.onLine)resumeOutbox();},4000);
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',()=>init().catch(()=>{}));else init().catch(()=>{});
})();
