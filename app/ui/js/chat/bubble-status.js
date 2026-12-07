/* ── 气泡内状态：唯一真源（2026-11-30）─────────────────────────────────
   背景：进度条、结束态、排队短句、标记 chip、空气泡说明，以前分散在
   tabs.js / compose.js / new-dialog.js / panel-durable.js 五个地方各自拼字符串，
   同一句话有四五种写法（「正在回复」和「撰写回复」并存，
   「排队中，轮到会自动执行」和「排队中，轮到它会自动开始」并存）。
   现在：文案、图标、色调、HTML 结构全在本文件；别的文件只许调用 BubbleStatus，
   不许再往气泡里拼状态字符串。

   气泡里从上到下的四层（REGISTRY 是这张表本身）：
     ① .msg-statusbar   进行时 → 结束定格      barHTML(e) / setBubbleStatus()
     ② .msg-flags       已发生的事实（chip）    flagsHTML(list) / chipHTML(f)
     ③ .msg-empty-note  只剩执行记录时的说明    emptyNoteHTML()
     ④ .msg-q-note      排队中那条下面的短句    qNoteHTML({i,running})

   改文案：只改 TEXT / FLAG / NOTE。
   改结构：只改 barHTML / chipHTML / emptyNoteHTML / qNoteHTML。
   改样式：只改 css/base.css 的「气泡内四层」那一段。
   找不到某句话从哪来时：BubbleStatus.registry() 打出全部元素、选择器与文案键。 */
(function(){
  'use strict';

  /* 展开标志：与工具卡 toolcard.js 的 CHEV 逐字同构 —— 同一个 viewBox、同一个
     path、同样 18x18 / stroke-width 2.6 / round 端点。收起 rotate(-90deg)、
     展开 0deg，角度与过渡都在 css 的 .sb-chev 里，和 .tc-chev 完全一套语义。
     主人原话：「箭头明明是 ... > summary.tool-summary > svg」——这里是那个 svg。 */
  var CHEV_SVG = '<svg class="sb-chev" viewBox="0 0 24 24" width="18" height="18" ' +
    'fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" ' +
    'stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';

  /* 图标表：进行时、工具族、结束态共用一表，禁止各处再写 emoji 字面量 */
  var ICON = {
    thinking:'🤔', generating:'✍️', reasoning:'💭', writing:'💻', tool:'🛠',
    queued:'⏳', pending:'⏳', agent:'🤖', search:'🔍', browse:'🌐', extract:'📄', file:'📝',
    image:'🎨', video:'🎬', media:'🎤', memory:'🧠', skill:'🧩', task:'📋', chat:'💬',
    retry:'🔄', resume:'✍️', blocked:'⛔', home:'🏠', pc:'🖥', ask:'❓',
    done:'✅', error:'❎', stopped:'🛑', cancelled:'🛑', timeout:'⏰', quota:'💳', network:'📡', failed:'❌'
  };

  /* 进行时文案：气泡状态条、输入框上方 genBar、标题徽标共用同一句 */
  var TEXT = {
    thinking:'正在思考', generating:'正在回复', reasoning:'正在思考', writing:'正在写',
    tool:'正在用工具', queued:'排队中，轮到会自动执行', pending:'排队中，轮到会自动执行', retry:'正在重连…', resume:'正在继续生成…',
    agent:'正在调度', search:'正在搜索', browse:'正在浏览', extract:'正在读页面', file:'正在读文件',
    image:'正在画图', video:'正在生成视频', media:'正在转语音', memory:'正在翻记忆',
    skill:'正在找技能', task:'正在排任务', chat:'正在回复', ask:'等你选一个'
  };

  /* 标记 chip：已经发生的事实，跟着消息永久留着。tone 对应 .flag-chip.<tone> */
  var FLAG = {
    /* end:1 = 「这一轮怎么结束的」，由状态条说，不再重复成 chip */
    interrupted:{tone:'warn',  end:1, icon:'🛑', label:'执行已中断', hint:'这一轮回复被中断，正文可能不完整'},
    stopped:    {tone:'muted', end:1, icon:'🛑', label:'已停止',    hint:'这一轮由你手动停止'},
    muted:      {tone:'muted', end:1, icon:'🛑', label:'已中断',    hint:'这一轮被中断，正文可能不完整'},
    recovered:  {tone:'muted', end:1, icon:'🛑', label:'已中断',    hint:'这一轮回复在生成过程中被打断，内容不完整'},
    /* 2026-12-01：内核切备选模型后正文末尾那行「本轮已降级到 X（provider）」抽成的 chip。
       它不是「这轮怎么结束的」，是发生过的事实，所以不带 end。label 由正文里的模型名动态给。 */
    degraded:   {tone:'info',  icon:'🔀', label:'本轮降级',    hint:'主模型连续失败，这一轮由备选模型接的'},
    failed:     {tone:'err',   icon:'❌', label:'回复失败', hint:'这一轮回复失败，没有正常产出'}
  };

  /* 结束态定性 → data-sb 键（只用于标记与排查，不决定文案） */
  var END_KEY = {
    '完成':'done', '已停止':'stopped', '停止':'stopped', '失败':'failed',
    '已取消':'cancelled', '执行已中断':'interrupted',
    '模型超时中断':'timeout', '模型额度不足':'quota', '连接失败':'network', '本轮失败':'failed'
  };

  var NOTE = {
    noBodySuffix:' · 这一轮没有产出正文，下面只剩执行记录',
    noBody:'这一轮没有产出正文（生成被中断），下面只剩执行记录。',
    queued:'排队中',
    queuedAhead:function(i){ return '排队中，前面还有 ' + i + ' 条'; },
    running:'正在处理',
    otherWindow:'另一窗口正在回复…',
    reconnect:function(a,b){ return '连接中断，正在重连(' + a + '/' + b + ')…'; },
    /* 侧栏/讨论区的状态词，跟气泡同一套口径 */
    idle:'空闲', needsInput:'等你决定', lastInterrupted:'上轮中断',
    /* 服务端 info 文本的进度前缀：用来判断「这句是进度、别进底部提示」 */
    progressPrefixes:['正在思考','正在执行','正在调用','正在等待','正在生成','正在回复','正在重连','正在加载']
  };

  function esc(s){
    return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;')
      .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }
  function dur(ms){
    var s = Math.max(0, Math.round(Number(ms || 0) / 1000));
    return s < 60 ? (s + 's') : (Math.floor(s / 60) + 'm' + (s % 60) + 's');
  }
  function icon(k){ return ICON[k] || '💭'; }
  /* token 数说人话：1.2k / 46k / 200k —— 展开区一行放得下才有人看 */
  function shortTok(n){
    var v = Number(n) || 0;
    if(v >= 1000000) return (v/1000000).toFixed(1).replace(/\.0$/,'') + 'M';
    if(v >= 1000) return (v/1000).toFixed(1).replace(/\.0$/,'') + 'k';
    return String(Math.round(v));
  }
  function text(k, fallback){
    var t = TEXT[k];
    return t == null ? (fallback == null ? '' : String(fallback)) : t;
  }

  /* ── 状态条唯一真源（2026-12-07 主人第 12 条第四轮）───────────────
     主人原话：「归拢所有模型尝试、切换、失败、终止、完成等所有信息放到工具调用详情
     上面那个条上去，那个条应该有多个状态，每个状态都要考虑好怎么展示，
     信息数据归拢到一起，从一处出」。

     以前历史 / 流式 / 结束卡三个出口各自判断要不要画展开区、尾巴写什么，
     判断必然分叉 —— 分叉的结果就是他连续三次看到「只有模型转换」。

     现在只有一个 buildModel(view)：吃一份原始事实，吐一份状态模型（phase / icon /
     label / sub / note / hops）；barHTML 和运行中的流式条都只调它。
     出口负责把事实喂进来，不许再自己拼状态字符串。 */

  /* 状态机：这一轮现在处于哪个阶段。顺序即优先级，取第一个命中的。
     每个阶段的展示规矩写在 transition 里 —— 谁也不用再在别处 if。 */
  var PHASES = [
    /* queued：还没轮到，只有队列短句，不画链路 */
    {id:'unknown',   icon:'◌', rank:0, label:'结束状态未记录'},
    {id:'queued',    icon:'⏳', rank:0, label:'排队中',   expand:'none'},
    /* running：模型在跑。有换路或重试才画展开区 —— 一路顺畅时不画，
       别没事给人点开看「只跑了一路」。 */
    {id:'running',   icon:null, rank:1, label:'正在思考', expand:'ifHops'},
    /* switching：正在换路那一刻。必须点得开，因为这一秒正是他最想知道「为什么换」的时候 */
    {id:'switching', icon:'🔀', rank:2, label:'正在换路', expand:'always'},
    /* degraded：换过路且已经接着跑。收起行写「谁接的」，展开区列全部尝试 */
    {id:'degraded',  icon:'🔀', rank:3, label:'降级接手', expand:'always'},
    {id:'stopped',   icon:'🛑', rank:4, label:'停止',     expand:'always'},
    {id:'failed',    icon:'❌', rank:5, label:'失败',     expand:'always'},
    {id:'timeout',   icon:'⏰', rank:5, label:'模型超时中断', expand:'always'},
    {id:'quota',     icon:'💳', rank:5, label:'模型额度不足', expand:'always'},
    {id:'network',   icon:'📡', rank:5, label:'连接失败', expand:'always'},
    {id:'done',      icon:'✅', rank:6, label:'完成',     expand:'ifHops'}
  ];
  var PHASE_BY_ID = {};
  for(var _pi = 0; _pi < PHASES.length; _pi++) PHASE_BY_ID[PHASES[_pi].id] = PHASES[_pi];

  /* 原因分类：服务端给的是各种原文/错误码，这里只做「归并键」，不改写原文。
     同一路连续同一种失败合并成一行 ×N —— 主人要的是「看得见的尝试」，
     不是把 12 次超时铺成 12 行把条撑爆。 */
  function reasonKind(r){
    var s = String(r == null ? '' : r);
    if(!s) return 'ok';
    /* 「成功 / 也失败」是 tabs 收尾时回填的占位，不是原因 —— 当 ok 处理，
       否则「三路都写成也失败」会被压成一行 ×3，看着像同一路重试三次。 */
    if(/^(成功|也失败|接的)$/.test(s)) return /^成功$/.test(s) ? 'ok' : 'other';
    if(/返回空内容|无正文|空回复|empty/i.test(s)) return 'empty';
    if(/upstream_error_page|错误页|已截断/i.test(s)) return 'errorpage';
    if(/401|403|凭证|未授权|auth/i.test(s)) return 'auth';
    if(/402|余额|额度|quota|billing/i.test(s)) return 'billing';
    if(/429|rate|限流/i.test(s)) return 'rate';
    if(/timeout|超时|ETIMEDOUT/i.test(s)) return 'timeout';
    if(/5\d\d|overload|过载|不可用/i.test(s)) return 'overload';
    return 'other';
  }

  /* 每个请求一行。同一路重试也是一次独立尝试。 */
  function buildModel(turn, activity){
    if(!turn) return null;
    var phase = turn.phase || 'running', live = phase === 'running' || phase === 'queued';
    var rows = (turn.attempts || []).map(function(a,i,list){
      var previous = list[i-1], same = previous && (a.route || a.name) === (previous.route || previous.name);
      var historical = a.status === 'historical';
      var stage = historical ? '历史记录' : !previous ? '首选' : same ? '重试' : '换路';
      var reasons = (a.reasons || []).slice();
      var evidence = a.status === 'received' ? '已收到正文' : historical ? '' : '已发起请求';
      return {name:a.name, stage:stage, evidence:evidence, reasons:reasons, kind:reasons.length ? reasonKind(reasons[reasons.length-1]) : 'neutral'};
    });
    var last = rows[rows.length-1], label = (PHASE_BY_ID[phase] || PHASE_BY_ID.running).label;
    var ico = (PHASE_BY_ID[phase] || PHASE_BY_ID.running).icon || icon('thinking');
    if(live && activity && phase !== 'queued'){ label = activity.text || label; ico = activity.icon || ico; }
    if(phase === 'running' && last && (!activity || !/^(tool|ask|alert)$/.test(activity.mode))){
      if(last.reasons.length) label = '本次请求遇到问题';
      else if(last.evidence === '已发起请求' && last.stage !== '首选') label = last.stage === '重试' ? '正在重试' : '已换路，等待回复';
      else if(last.evidence === '已收到正文' && (!activity || !activity.text)) label = '正在回复';
    }
    var sub = last ? last.name : (turn.reportedRoute || '');
    if(last && last.reasons.length && phase === 'running') sub += ' · ' + last.reasons[last.reasons.length-1];
    return {phase:phase, live:live, label:label, icon:ico, sub:sub, rows:rows, note:turn.detail || '', ms:turn.ms || 0, start:turn.startedAt || 0};
  }

  /* 终止态没留下逐次记录时的说明（不是借口，是把「看不到什么」讲清楚）。 */
  var END_NO_DETAIL = {
    failed: '这一轮失败了，但没有保存逐次尝试明细；具体原因见上方正文或服务端日志。',
    stopped: '这一轮被中途停止，没有保存逐次尝试明细。',
    timeout: '这一轮因模型长时间无响应被中断，没有保存逐次尝试明细。',
    quota: '这一轮因模型额度不足中断，没有保存逐次尝试明细。',
    network: '这一轮因连接失败中断，没有保存逐次尝试明细。'
  };

  function barHTML(turn, activity){
    var m = buildModel(turn, activity); if(!m) return '';
    var detail = m.rows.map(function(row,i){
      var info = [row.stage, row.evidence].concat(row.reasons).filter(Boolean).join(' · ');
      return '<span class="sb-hop sb-k-'+esc(row.kind)+'"><b>'+(i+1)+'</b><span class="sb-hop-n">'+esc(row.name)+'</span><i>'+esc(info)+'</i></span>';
    }).join('');
    if(m.note) detail += '<span class="sb-note">'+esc(m.note)+'</span>';
    if(turn.reportedFallback){
      var route = [turn.reportedFallback.model, turn.reportedFallback.provider].filter(Boolean).join(' / ');
      detail += '<span class="sb-note">'+esc('已记录换路至 '+route)+'</span>';
    }
    /* 2026-12-07（主人：胶囊不要了，放到记录里去，写清楚用什么模型压缩的）：
       压缩从「气泡上一个 📦 胶囊」改成状态条展开区里的一行账 —— 谁压的、哪个
       模型、压前多少 token、耗时多久、为什么触发。数据来自 monitor 落进
       会话 JSON 的 turn.compactions，所以刷新、重开会话都还在。 */
    var comps = (turn && turn.compactions) || [];
    if(comps.length){
      detail += comps.map(function(c,i){
        var who = (Array.isArray(c.routes) && c.routes.length ? c.routes : [c]).map(function(r){
          return [r.provider, r.model || '未记录模型'].filter(Boolean).join(' / ');
        }).join('；');
        if(c.method === 'static') who = '规则生成摘要（未采用模型输出）';
        else if(c.status === 'aborted') who = '未落库' + (who !== '未记录模型' ? ' · ' + who : '');
        var nums = [];
        if(Number.isFinite(c.beforeTokens)) {
          nums.push('约 ' + shortTok(c.beforeTokens) + (Number.isFinite(c.afterTokens) ? ' → ' + shortTok(c.afterTokens) : '') + ' tokens');
        }
        if(Number.isFinite(c.durationMs)) nums.push((c.durationMs/1000).toFixed(1) + 's');
        if(c.fallback && c.method !== 'static') nums.push('走过备用路径');
        if(c.why) nums.push(({auto:'自动触发',manual:'手动触发'})[c.why] || c.why);
        if(c.failureClass) nums.push(({no_progress:'上下文未缩短',lock_contended:'另一次压缩正在进行',summary_generation_aborted:'未生成可用摘要',session_split_failed:'会话写入失败',explicit_interrupt:'已停止',pool_saturated:'压缩队列已满',aux_model_fallback:'首选摘要模型失败'})[c.failureClass] || c.failureClass);
        var txt = '第' + (i+1) + '次 · ' + who + (nums.length ? ' · ' + nums.join(' · ') : '');
        return '<span class="sb-hop sb-hop-compaction"><b>📦</b><span class="sb-hop-n">上下文压缩</span><i>'+esc(txt)+'</i></span>';
      }).join('');
    }
    // The live disclosure belongs to the turn, not to the first arriving attempt.
    if(m.live && !detail) detail = '<span class="sb-note">'+(m.phase==='queued' ? '等待开始，尚无模型尝试记录。' : '尚未收到模型尝试记录。')+'</span>';
    /* 2026-12-07（主人：「失败状态下没办法展开，我本来还想看下为什么失败」）：
       以前明细为空就退回 <div> —— 于是失败/停止只剩一个点不开的胶囊，恰好是
       最需要看「为什么」的时候。终止态一律给可展开结构：没有逐次尝试就写说明，
       有原因就写原因。空态也不许再退回 <div>。 */
    if(!m.live && !detail){
      detail = '<span class="sb-note">'+(m.note ? esc(m.note) : END_NO_DETAIL[m.phase] || '这一轮没有留下可展开的记录。')+'</span>';
    }
    var cls = 'msg-statusbar '+(m.live?'sb-tool':'sb-done')+' sb-ph-'+esc(m.phase)+(/^(stopped|failed)$/.test(m.phase)?' sb-alert':'');
    var attrs = ' class="'+cls+'" data-sb="'+(m.live?'live:':'end:')+esc(m.phase)+'"'+(m.live && m.start ? ' data-start="'+Number(m.start)+'"' : '');
    var time = m.live && m.start ? Math.max(0,Date.now()-m.start) : m.ms;
    var line = '<span class="sb-icon">'+esc(m.icon)+'</span><span class="sb-text">'+esc(m.label)+(m.sub ? '<i class="sb-sub"> · '+esc(m.sub)+'</i>' : '')+'</span>'+(m.phase!=='queued'?'<span class="sb-time">'+(time?'🕒 '+dur(time):'')+'</span>':'');
    return detail ? '<details'+attrs+'><summary class="sb-sum">'+line+CHEV_SVG+'</summary><span class="sb-detail">'+detail+'</span></details>' : '<div'+attrs+'>'+line+'</div>';
  }

  function chipHTML(f){
    if(!f) return '';
    var d = FLAG[f.key] || null;
    var tone = d ? d.tone : (f.type || 'info');
    var ico = f.icon || (d ? d.icon : '');
    var label = f.label || (d ? d.label : '');
    var hint = f.hint || (d ? d.hint : '');
    var n = f.count > 1 ? ' ×' + f.count : '';
    return '<span class="flag-chip ' + tone + '" data-flag="' + esc(f.key || tone) + '"' +
      (hint ? ' title="' + esc(hint) + '"' : '') + '>' +
      '<span class="fc-ico">' + ico + '</span>' + esc(label) + n + '</span>';
  }
  function flagsHTML(list){
    if(!list || !list.length) return '';
    /* 2026-12-07（主人第 6/9 条，结构级收口）：降级/换路这份事实只允许出现在
       状态条的折叠区（barHTML 的 switched / chain），chip 层一律不渲染。
       以前靠每条渲染路径自己记得删（tabs.js 删过一次、流式 durable 那路没删），
       只要有一条路径漏了，气泡底下就多一枚「🔀降级」挂到刷新才消失。
       现在在唯一出口这里拒绝绘制 —— 不是 CSS 藏，是根本不生成这段 HTML。 */
    var _keep = list.filter(function(f){ return f && !['degraded', 'compressed'].includes(f.key) && !['degraded', 'compressed'].includes(f.type); });
    if(!_keep.length) return '';
    return '<div class="msg-flags">' + _keep.map(chipHTML).join('') + '</div>';
  }

  /* ③ 只剩执行记录时的说明行（没有结束态可归并时才出现） */
  function emptyNoteHTML(){ return '<div class="msg-empty-note">' + NOTE.noBody + '</div>'; }

  /* ④ 排队中那条下面的短句 */
  function qNoteHTML(o){
    o = o || {};
    var s = o.running ? NOTE.running : (o.ahead > 0 ? NOTE.queuedAhead(o.ahead) : NOTE.queued);
    return '<div class="msg-q-note">' + esc(s) + '</div>';
  }

  /* 元素台账：以后「气泡里某句话在哪改」先看这张表 */
  var REGISTRY = [
    {sel:'.msg-statusbar',        layer:'进行时/结束定格', keys:'TEXT.* / END_KEY', built:'tabs.setBubbleStatus, BubbleStatus.barHTML'},
    {sel:'.msg-flags',            layer:'已发生的事实',     keys:'FLAG.*',           built:'BubbleStatus.flagsHTML / setBubbleFlags'},
    {sel:'.flag-chip',            layer:'单个事实 chip',    keys:'FLAG.*',           built:'BubbleStatus.chipHTML'},
    {sel:'.msg-empty-note',       layer:'空气泡说明',       keys:'NOTE.noBody',      built:'BubbleStatus.emptyNoteHTML'},
    {sel:'.msg-q-note',           layer:'排队短句',         keys:'NOTE.queued*',     built:'BubbleStatus.qNoteHTML'},
    {sel:'.chat-info',            layer:'真提示通道',       keys:'服务端 info 原文',  built:'compose.onInfo'}
  ];

  window.BubbleStatus = {
    ICON:ICON, TEXT:TEXT, FLAG:FLAG, NOTE:NOTE,
    icon:icon, text:text,
    CHEV_SVG:CHEV_SVG,
    barHTML:barHTML, liveHTML:barHTML, buildModel:buildModel, PHASES:PHASES,
    reasonKind:reasonKind, chipHTML:chipHTML, flagsHTML:flagsHTML,
    emptyNoteHTML:emptyNoteHTML, qNoteHTML:qNoteHTML,
    registry:function(){
      return REGISTRY.map(function(r){
        return r.sel + '  ← ' + r.layer + ' · 文案 ' + r.keys + ' · 生成 ' + r.built;
      });
    }
  };
  if(typeof window !== 'undefined' && window.BubbleStatus) window.BubbleStatus.ready = true;
})();