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

  /* 图标表：进行时、工具族、结束态共用一表，禁止各处再写 emoji 字面量 */
  var ICON = {
    thinking:'🤔', generating:'✍️', reasoning:'💭', writing:'💻', tool:'🛠',
    queued:'⏳', pending:'⏳', agent:'🤖', search:'🔍', browse:'🌐', extract:'📄', file:'📝',
    image:'🎨', video:'🎬', media:'🎤', memory:'🧠', skill:'🧩', task:'📋', chat:'💬',
    retry:'🔄', resume:'✍️', blocked:'⛔', home:'🏠', pc:'🖥', ask:'❓',
    done:'✅', error:'⚠️', stopped:'⏹', cancelled:'⏹', timeout:'⏱', quota:'💳', network:'🌐', failed:'⚠'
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
    interrupted:{tone:'warn',  end:1, icon:'⚠', label:'执行已中断', hint:'这一轮回复被中断，正文可能不完整'},
    stopped:    {tone:'muted', end:1, icon:'⏹', label:'已停止',    hint:'这一轮由你手动停止'},
    muted:      {tone:'muted', end:1, icon:'⏹', label:'已中断',    hint:'这一轮被中断，正文可能不完整'},
    recovered:  {tone:'muted', end:1, icon:'⏹', label:'已中断',    hint:'这一轮回复在生成过程中被打断，内容不完整'},
    compressed: {tone:'info',  icon:'📦', label:'上下文已压缩', hint:'更早的对话已归档为摘要，会话可以继续', count:true},
    /* 2026-12-01：内核切备选模型后正文末尾那行「本轮已降级到 X（provider）」抽成的 chip。
       它不是「这轮怎么结束的」，是发生过的事实，所以不带 end。label 由正文里的模型名动态给。 */
    degraded:   {tone:'info',  icon:'🔀', label:'本轮降级',    hint:'主模型连续失败，这一轮由备选模型接的'},
    failed:     {tone:'err',   icon:'⚠', label:'回复失败', hint:'这一轮回复失败，没有正常产出'}
  };

  /* 结束态定性 → data-sb 键（只用于标记与排查，不决定文案） */
  var END_KEY = {
    '完成':'done', '已停止':'stopped', '已取消':'cancelled', '执行已中断':'interrupted',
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
  function text(k, fallback){
    var t = TEXT[k];
    return t == null ? (fallback == null ? '' : String(fallback)) : t;
  }

  /* ① 结束定格状态条。e = {icon,label,alert,ms,hint,key}，来自 turnEndState */
  function barHTML(e){
    if(!e) return '';
    var key = e.key || END_KEY[e.label] || 'end';
    var cls = 'msg-statusbar sb-done' + (e.alert ? ' sb-alert' : '');
    var tm = e.ms ? '<span class="sb-time">🕒 ' + dur(e.ms) + '</span>' : '';
    return '<div class="' + cls + '" data-sb="end:' + key + '"' +
      (e.hint ? ' title="' + esc(e.hint) + '"' : '') + '>' +
      '<span class="sb-icon">' + (e.icon || icon('done')) + '</span>' +
      '<span class="sb-text">' + esc(e.label) + '</span>' + tm + '</div>';
  }

  /* ② 标记 chip。f = {key|type,icon,label,hint,count} */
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
    return '<div class="msg-flags">' + list.map(chipHTML).join('') + '</div>';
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
    barHTML:barHTML, chipHTML:chipHTML, flagsHTML:flagsHTML,
    emptyNoteHTML:emptyNoteHTML, qNoteHTML:qNoteHTML,
    registry:function(){
      return REGISTRY.map(function(r){
        return r.sel + '  ← ' + r.layer + ' · 文案 ' + r.keys + ' · 生成 ' + r.built;
      });
    }
  };
  if(typeof window !== 'undefined' && window.BubbleStatus) window.BubbleStatus.ready = true;
})();