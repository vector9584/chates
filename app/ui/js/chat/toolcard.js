/* 工具卡 / 工具集合：全站唯一实现（2026-11-13 第 39 条整体重写）
   ────────────────────────────────────────────────────────────────
   之前的问题（用户实测）：
     · 三角小得看不清，头部还挤着别的字；
     · 「展开要点两下才能关闭」——外层 div 上挂 onclick、文档级又挂一个 capture 监听、
       durable 侧再存一份 open Set，三处各写一份状态，一次点击被两次翻转抵掉；
     · 历史（tabs.js）和流式（compose.js）两套 markup、两套折叠逻辑，改一边另一边就歪。

   本次做法：改用浏览器原生的 <details>/<summary>。
     · 一次点击 = 浏览器自己 toggle，不存在双写、不存在「点两下才关」；
     · 键盘可聚焦/回车展开，无需额外 JS；
     · 我们不写 open 属性，只在「重绘」时按用户意愿恢复一次（paint）；
     · 用户手动开合由 capture 阶段的 toggle 事件记录到 st 里，重绘后照样保持。

   入口：
     ToolCard.cardHTML(tp, hist, turn)      → 单张卡（turn=这一轮怎么结束的，用于染色）
     ToolCard.groupHTML(tools, hist, boxId, turn) → 「已调用 N 个工具」+ 卡列表
     ToolCard.upsert(cardEl, tp)      → 流式增量更新一张卡（原地改，不重建）
     ToolCard.paint(root)             → 把意愿/默认值写回 open
     ToolCard.bind()                  → 文档级 toggle 记录（自动装一次）
*/
window.ToolCard = (function(){
  var CHEV = '<svg class="tc-chev" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
  var st = { box:{}, card:{} };   // 用户意愿：data-box / data-tk → true=展开
  var bound = false;

  /* 工具中文名：只有一张表，在 js/shared/tool-names.js（2026-12-01 主人第 3 条）。
     这里以前是私有 TOOL_ZH（约 50 条），tabs.js 另有一份 TOOL_NAME_ZH（15 条），
     monitor.js 还有一份 7 条的服务端表 —— 三份各改各的，同一屏能混出两套名字。
     现在统一查 window.TOOL_NAME_ZH；表里没有、也不是 mcp 前缀 → 返回空串，调用方退回原名。 */
  function tn(){ return (typeof window !== 'undefined' && window.TOOL_NAME_ZH) || {}; }
  /* tp.toolZh（服务端给的）优先；表里没有、也不是 mcp 前缀 → 返回空串，由调用方退回原名 */
  function nameOf(tool){
    var t = tool == null ? '' : String(tool);
    if(!t) return '';
    var T = tn();
    if(T[t]) return T[t];
    if(/^mcp__/.test(t)){
      var p = t.slice(5).split('__');
      var srv = p[0] || '', fn = p.slice(1).join('·');
      return 'MCP·' + srv + (fn ? ('·' + fn) : '');
    }
    if(/^mcp_/.test(t)) return 'MCP·' + t.replace(/^mcp_/, '').replace(/_/g, '·');
    if(/_tool$/.test(t) && T[t.replace(/_tool$/, '')]) return T[t.replace(/_tool$/, '')];
    return '';
  }

  /* 三种模式的语义（2026-11-29 主人「我看不懂三个模式是干啥的」之后重定）：
       collapsed 摘要折叠 —— 只留「已调用 N 个工具」一行，点开才看明细（默认）
       expanded  直接展开 —— 所有卡默认铺开，不用点
       hidden    完全隐藏 —— 整块不出现
     2026-11-13 那句「默认全部关闭」只针对 collapsed；当时把 expanded 缩成
     「仅执行中的卡自动跟开」，结果三个选项里两个在历史里毫无区别，
     名字也叫人看不懂 —— 这次改回「所见即所得」。 */
  function autoOpen(){ return cfg().expanded; }
  /* 盒子（「已调用 N 个工具」那一层）要不要默认摊开 */
  function boxOpen(){ return cfg().expanded; }

  /* 显示参数的唯一入口（2026-11-30 专题整合）。
     设置面板里「工具调用」那一行写什么，全站就只从这一处读：
       mode    collapsed | expanded | hidden
       maxH    展开区高度上限（px）—— 超出在框里滚，不再出现第二层「展开全部」
     以前 mode 从 localStorage 读、每条渲染路径自己判一遍、高度写死在 CSS 340px，
     于是「设置成展开、流式里却收着」「历史 340px、别处另一副样子」这类事反复出现。 */
  function cfg(){
    var chat = {};
    try{ chat = (window.PV && PV.Store && PV.Store.load().chat) || {}; }catch(_){}
    var mode = (window.panelToolsMode && panelToolsMode()) ||
               (chat.tools_hidden ? 'hidden' : (chat.tools_collapse===false ? 'expanded' : 'collapsed'));
    var h = parseInt(chat.tools_max_h, 10);
    if(!(h>=120 && h<=1200)) h = 340;
    return { mode:mode, expanded:mode==='expanded', hidden:mode==='hidden', maxH:h };
  }

  function e(s){ return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
  function keyCard(el){ return el.getAttribute('data-tk') || el.getAttribute('data-tid') || ''; }

  function bind(){
    if(bound) return; bound = true;
    /* toggle 不冒泡，只能在捕获阶段听；这一处是全站唯一的「记住用户开合」的写入点 */
    document.addEventListener('toggle', function(ev){
      var el = ev.target;
      if(!el || el.tagName!=='DETAILS') return;
      if(el.classList.contains('tool-call')){ var k=keyCard(el); if(k) st.card[k]=el.open; }
      else if(el.classList.contains('tool-calls')){ var b=el.getAttribute('data-box'); if(b) st.box[b]=el.open; }
    }, true);

    /* 2026-12-04：留档（工具详情里）的 clarify 多题翻页。
       主人要的是「展开工具详情也能左右翻页」，和活卡片组一个样子。
       这里用事件委托，因为留档 HTML 是批量 innerHTML 插进来的。 */
    document.addEventListener('click', function(ev){
      var btn = ev.target && ev.target.closest ? ev.target.closest('.tcq-nav-prev, .tcq-nav-next') : null;
      if(!btn) return;
      var bar = btn.closest('.tcq-nav-bar');
      var list = btn.closest('.tcq-list');
      if(!bar || !list) return;
      var items = list.querySelectorAll(':scope > .tcq[data-tcq-idx]');
      if(!items.length) return;
      var cur = 0;
      for(var i=0;i<items.length;i++){ if(!items[i].hidden){ cur = i; break; } }
      var nxt = cur + (btn.classList.contains('tcq-nav-next') ? 1 : -1);
      if(nxt < 0 || nxt >= items.length) return;
      for(var j=0;j<items.length;j++) items[j].hidden = (j !== nxt);
      var prog = bar.querySelector('.tcq-nav-prog');
      if(prog) prog.textContent = (nxt+1) + '/' + items.length;
      var prev = bar.querySelector('.tcq-nav-prev');
      var next = bar.querySelector('.tcq-nav-next');
      if(prev) prev.disabled = (nxt <= 0);
      if(next) next.disabled = (nxt >= items.length - 1);
      ev.preventDefault();
      ev.stopPropagation();
    }, true);
  }

  function statusOf(tp, hist, turn, isLast){
    var stt = tp.status || ((tp.result || hist) ? 'done' : 'running');
    /* 第 49 条（2026-11-13）：这一轮是被停止/中断收场的 —— 最后那张卡就是「正跑到一半被打断」
       的那张，标橙。服务端若明确写了状态（tp.status）就以服务端为准，不猜。
       为什么只认最后一张：前面几张是真跑完了，染橙等于把它们也说成没跑完。 */
    /* 服务端对每张卡都写 status='done'（它只知道「这一步返回了」），所以不能靠 tp.status 区分
       「跑完的」和「被打断的」。判据换成位置：这一轮既然是被停/中断收场，最后那张就是断点。 */
    if(isLast && stt!=='running' && /停止|中断|取消/.test(String(turn||''))) stt='interrupted';
    var interrupted = stt==='interrupted'||stt==='cancelled'||stt==='canceled';
    var failed = stt==='error'||stt==='failed';
    var running = !(stt==='done'||stt==='completed'||stt==='finish'||stt==='finished') && !interrupted && !failed;
    return { running:running, interrupted:interrupted, failed:failed, status:stt };
  }

  function headHTML(tp, S){
    /* 2026-12-04 主人第 3 条：「这个问题应该是普遍问题，要不就不分家，弄成统一的」。
       图标现在只由工具名决定，一份表在 js/shared/tool-names.js 的 TOOL_ICON 里。
       不再读 tp.emoji（它只在执行完成后才落盘 —— 正是「跑着是扳手 🔧、跑完变问号 ❓」
       的根因），也不再各处各写兜底。三种状态同一张脸。 */
    var emoji = (typeof window !== 'undefined' && window.toolIconOf)
      ? window.toolIconOf(tp.tool || tp.name)
      : '🔧';
    var name  = tp.toolZh || (window.TOOL_NAME_ZH && TOOL_NAME_ZH[tp.tool]) || nameOf(tp.tool) || tp.tool || '工具';
    /* todo 的标题带上进度：光写「todos」看不出这次动了哪几条，任务清单本身才是要点。 */
    if(tp.tool === 'todo' || tp.tool === 'todo_tool' || tp.tool === 'todos'){
      var prog = todoProgress(tp);
      name = prog ? ('待办清单 ' + prog) : '待办清单';
    }
    /* 2026-12-01：历史消息里没有 _ms（它只活在流式内存里），但服务端从今天起会把
       duration_ms 一起落盘 —— 两处都读，刷新/换设备后卡的右上角照样有耗时。 */
    var ms = tp._ms || tp.duration_ms || 0;
    /* 完成态不再印「已完成 · 0.4s」那串绿字（第 43 条）：标题整行变绿就够了，
       耗时留成右侧一枚灰字，信息不丢、也不再多一列彩色标签。 */
    /* 第 47 条（用户原话）：「不要再写那三个字了，把标题的颜色改一下就行」。
       标题颜色即状态：绿=完成、橙=运行中、红=失败。
       2026-11-29 用户再次点名「执行中三个字」：连运行中那枚也不印了，纯靠橙色标题表达。
       右侧只留耗时灰字，运行中还没有耗时 → 什么都不留。 */
    var tail = (ms>0 && !S.running) ? ('<span class="tool-time">'+(ms<1000?Math.round(ms)+'ms':(ms/1000).toFixed(1)+'s')+'</span>') : '';
    return '<span class="tool-icon">'+emoji+'</span>'+
           '<span class="tool-name">'+e(name)+'</span>'+
           tail+
           CHEV;
  }

  /* 状态落到 details 上，CSS 才知道该给标题上什么颜色（done=绿，其余保持原色） */
  function stateName(S){
    return S.running ? 'running' : (S.interrupted ? 'interrupted' : (S.failed ? 'failed' : 'done'));
  }

  /* todo 工具专用渲染（2026-11-29）。
     它没有 label —— build_tool_preview 的 primary_args 表里没有 todo，
     也没有 query/text/command/path 之类的兜底键，于是 preview 返回 None，
     标题就退回成单词「todos」，展开只是一坨 JSON。
     这里按 todos[] 渲染成清单：☐ 待办 / ▸ 进行中 / ✓ 完成。 */
  function todoProgress(tp){
    /* args 优先，老会话只有 result，同样兜底一次 */
    var a = tp.args;
    if(!a) a = tp.result;
    if(!a) return '';
    if(typeof a === 'string'){
      var _s = a.trim();
      /* "{}" / "[]" / 空串 = 没有明细，别再往下 JSON.parse 出个空对象 */
      if(!_s || _s === '{}' || _s === '[]') return '';
      try{ a = JSON.parse(_s); }catch(err){ return ''; }
    }
    var list = a && a.todos;
    if(!Array.isArray(list) || !list.length) return '';
    var done = list.filter(function(it){ return (it.status||'') === 'completed'; }).length;
    return done + '/' + list.length;
  }

  /* 状态只靠图标区分（2026-11-29 用户原话「文字不用写了，你用图标区分就够了，图标大一点」）。
     形状本身就够表意：空心圈=未开始、实心圆=进行中、对勾=完成、叉=取消。
     颜色再叠一层，色弱/暗色主题下也分得开。 */
  var TODO_MARK = { pending:'\u25cb', in_progress:'\u25cf', completed:'\u2713', cancelled:'\u2715' };

  function todoHTML(tp){
    /* args 优先；老会话/历史消息里 args 可能没存，但 result 就是同一份 todos 的
       回显 JSON，从那儿兜底解析，避免「有清单却不显示」。 */
    var a = tp.args;
    if(!a) a = tp.result;
    /* 2026-12-04 主人：「工具调用详情里面待办清单展开后也看不到内容了」。
       真查到的现场：一部分历史会话里 todo 的 args 是 "{}"（空对象）或 null、
       result 是空串 —— 数据在落盘时就没了，渲染层再怎么也画不出清单。
       以前这里直接 return ''，于是回退成那行没信息量的「planning 4 task(s)」，
       用户看到的就是「展开是空的」。

       现在：明确告诉用户这张卡没有内容可显示，而不是留一行看不懂的英文摘要。 */
    if(!a){ return ''; }
    if(typeof a === 'string'){
      var _s = a.trim();
      if(!_s || _s === '{}' || _s === '[]'){ return '<div class="tool-todo todo-empty">这条待办没有记录明细（历史数据未保存）</div>'; }
      try{ a = JSON.parse(_s); }catch(err){ return ''; }
    }
    if(!a || typeof a !== 'object'){ return ''; }
    var list = a && a.todos;
    if(!Array.isArray(list)){ return '<div class="tool-todo todo-empty">这条待办没有记录明细（历史数据未保存）</div>'; }
    if(!list.length){ return '<div class="tool-todo todo-empty">待办清单是空的</div>'; }
    var rows = list.map(function(it){
      var st = it.status || 'pending';
      var mark = TODO_MARK[st] || '\u25cb';
      return '<div class="todo-row" data-status="'+e(st)+'">'+
               '<span class="todo-mark">'+mark+'</span>'+
               '<span class="todo-text">'+e(String(it.content||''))+'</span>'+
             '</div>';
    }).join('');
    var head = a.merge ? '<span class="tool-cmd-label">合并写入</span>' : '';
    return '<div class="tool-todo">'+head+rows+'</div>';
  }

  /* ── 结构化渲染（2026-11-30 主人：「所有工具调用都是 json 格式，就是一排字」）──
     原来 args 一律 JSON.stringify(args,null,2)、result 一律原文倒进 .tool-cmd/.tool-out，
     所以「参数」是一坨括号和引号。现在按值的形状分开画：
       · 命令/脚本 → 单独一块等宽代码区（带行数、长内容折叠）
       · 参数 → 键值表（键灰、值按类型上色：数字蓝、真值绿、数组成 chip、对象再降一层）
       · 结果 → 能解析成对象就是键值表，纯文本就是代码块；diff 单独着色；失败整块染红
     数据协议一个字没改：还是 tp.args / tp.result，只是不再原样输出。 */
  var ANSI = /\u001b\[[0-9;]*m/g;

  function parseAny(v){
    if(v==null) return null;
    if(typeof v!=='string') return v;
    var s=v.replace(ANSI,'').trim();
    if(!s || (s.charAt(0)!=='{' && s.charAt(0)!=='[')) return null;
    try{ var o=JSON.parse(s); return (o && typeof o==='object') ? o : null; }catch(err){ return null; }
  }
  function isPlainObj(v){ return v && typeof v==='object' && !Array.isArray(v); }
  function lines(s){ return String(s==null?'':s).split('\n'); }

  /* 长文本块：不折叠、不截断（2026-11-30 主人原话：「本来工具就折叠，展开工具实际
     情况又折叠，结果你又来一个折叠，我不是给你控制了上下的高度吗，滚动就行了」）。
     本体只有 <pre>，高度上限由 CSS var(--tool-out-h) 控制，超出在框里滚。
     lang 给了就上语法高亮（CodeHL，见 highlight.js）；没给就纯转义。 */
  function blockText(s, cls, lang, key){
    var t = String(s==null?'':s).replace(ANSI,'').replace(/\s+$/,'');
    if(!t.trim()) return '';
    var HL = window.CodeHL;
    var lg = lang || (HL ? HL.langFor(key||'', t) : '');
    var paint = function(txt){
      return (HL && lg && lg!=='text') ? HL.html(txt, lg) : e(txt);
    };
    var clsAll = 'tool-code ' + (cls||'') + (lg && lg!=='text' ? (' hl-'+lg) : '');
    return '<pre class="'+clsAll.trim()+'">'+paint(t)+'</pre>';
  }

  function valHTML(v, depth, keyHint){
    depth = depth||0;
    /* 太深就别再往下拆了，否则一张 3 层嵌套的 JSON 会把卡撑成一棵树 */
    if(depth>=3 && (typeof v==='object' && v!==null)) return blockText(JSON.stringify(v,null,2));
    if(v===null || v===undefined) return '<span class="tool-v-null">空</span>';
    if(typeof v==='boolean') return '<span class="tool-v-bool'+(v?' is-true':'')+'">'+(v?'真':'假')+'</span>';
    if(typeof v==='number') return '<span class="tool-v-num">'+e(String(v))+'</span>';
    if(typeof v==='string'){
      var s=v.replace(ANSI,'');
      if(!s.trim()) return '<span class="tool-v-null">空</span>';
      var inner = parseAny(s);
      if(inner) return valHTML(inner, depth, keyHint);  // 老会话里字符串套 JSON
      /* 命令/代码类字段：单行也照样进代码块。以前只有多行/超 240 字才进
         blockText，单行命令就退化成一串灰字，看着像普通文本。 */
      if(isCmdKey(keyHint)){
        var _sh = /^(command|cmd|shell)$/i.test(String(keyHint).trim());
        return blockText(s, _sh ? 'is-shell' : 'is-code', null, keyHint);
      }
      if(/\n/.test(s)) return blockText(s);
      if(s.length>240) return blockText(s);
      return '<span class="tool-v-str">'+e(s)+'</span>';
    }
    if(Array.isArray(v)){
      if(!v.length) return '<span class="tool-v-null">空列表</span>';
      var scalars = v.every(function(x){ return x===null || typeof x!=='object'; });
      if(scalars && v.length<=12){
        return '<span class="tool-chips">'+v.map(function(x){
          var t = (x===null)? '空' : String(x).replace(ANSI,'');
          if(t.length>40) t = t.slice(0,40)+'…';
          return '<span class="tool-chip">'+e(t)+'</span>';
        }).join('')+'</span>';
      }
      if(scalars) return '<div class="tool-rows">'+v.map(function(x){
        return '<div class="tool-row"><span class="tool-v-str">'+e(String(x).replace(ANSI,''))+'</span></div>';
      }).join('')+'</div>';
      /* 对象数组：每项一行小卡；嵌套数组不再套「N 项」折叠，交给高度上限滚 */
      var rows = v.map(function(x,i){
        if(isPlainObj(x)) return '<div class="tool-item"><span class="tool-item-idx">'+(i+1)+'</span>'+
          '<div class="tool-item-body">'+kvList(x, depth+1)+'</div></div>';
        return '<div class="tool-item"><span class="tool-item-idx">'+(i+1)+'</span><div class="tool-item-body">'+valHTML(x,depth+1)+'</div></div>';
      }).join('');
      if(depth>=1) return '<div class="tool-items tool-scroll">'+rows+'</div>';
      return '<div class="tool-items">'+rows+'</div>';
    }
    if(isPlainObj(v)) return kvList(v, depth+1);
    return e(String(v));
  }

  /* 这个值该不该独占一行。判据是「它画出来是不是一块」：
     多行文本 / 超长文本 / 对象 / 对象数组 → 一块；标量、小数组 chips → 一行。
     不这么分，代码块会被摆进两列布局的右列，左列只剩一个键名 —— 
     就是主人说的「黑窗口被挤到右边，左边一撮莫名其妙的字」。 */
  function isBlockVal(v){
    if(v===null || v===undefined) return false;
    if(typeof v==='string'){
      var s = v.replace(ANSI,'');
      if(!s.trim()) return false;
      var inner = parseAny(s);
      if(inner) return isBlockVal(inner);
      return /\n/.test(s) || s.length>240;
    }
    if(typeof v==='boolean' || typeof v==='number') return false;
    if(Array.isArray(v)){
      if(!v.length) return false;
      var scalars = v.every(function(x){ return x===null || typeof x!=='object'; });
      return scalars ? v.length>12 : true;
    }
    return isPlainObj(v);
  }

  /* 「这值属于哪一类」的标签，不是数据：主人点名不要显示
     （command / code / analysis）。值本身已经把话说完，标题留着只是噪音。
     2026-12-01 再收紧：命令类字段名无条件不显示 —— 以前只在值是块级时才藏，
     单行命令仍会顶着「command：」露出来，然后右边跟着一行灰字。 */
  function isCmdKey(k){
    return /^(command|cmd|shell|code|script|source|analysis)$/i.test(String(k||'').trim());
  }
  function isTypeKey(k){
    return isCmdKey(k) || /^(args?|input|params?)$/i.test(String(k||'').trim());
  }

  /* 字段列表：短值一行（键左值右），块值竖排（键当小标题，块占满整宽）。
     两列 grid 不行 —— 块级内容一进右列就变成窄条黑窗。 */
  function kvList(obj, depth){
    var ks = Object.keys(obj||{});
    if(!ks.length) return '<span class="tool-v-null">空</span>';
    var rows = ks.map(function(k){
      var v = obj[k];
      /* 命令类字段一律当块：单行命令也不跟键挤在一行（主人 2026-12-01） */
      var blk = isBlockVal(v) || isCmdKey(k);
      var hideK = isCmdKey(k) || (isTypeKey(k) && blk);   // 命令类无条件省标题
      return '<div class="tool-f'+(blk?' is-block':'')+(hideK?' no-k':'')+'">'+
               (hideK ? '' : '<span class="tool-f-k">'+e(k)+'</span>')+
               '<div class="tool-f-v">'+valHTML(v, depth||0, k)+'</div>'+
             '</div>';
    }).join('');
    return '<div class="tool-fields'+(depth>1?' is-nested':'')+'">'+rows+'</div>';
  }

  /* 命令行：整块等宽，不挂行号栏（行号和代码分两个滚动容器，滚起来必错位）*/
  function cmdHTML(cmd){
    var t = String(cmd||'').replace(ANSI,'').replace(/\s+$/,'');
    if(!t) return '';
    return '<div class="tool-cmd is-cmd">'+blockText(t,'is-shell','shell')+'</div>';
  }

  /* diff：+ 绿 / - 红 / @@ 主题色，别的保持灰 —— 一眼看出改了哪几行 */
  function diffHTML(txt){
    var ls = String(txt).replace(ANSI,'').split('\n');
    var body = ls.map(function(l){
      var cls = /^\+\+\+|^---|^diff --git/.test(l) ? 'is-meta'
              : /^@@/.test(l) ? 'is-hunk'
              : /^\+/.test(l) ? 'is-add'
              : /^-/.test(l) ? 'is-del'
              : '';
      return '<div class="tool-diff-line '+cls+'">'+e(l||' ')+'</div>';
    }).join('');
    return '<div class="tool-diff">'+body+'</div>';
  }
  function looksDiff(t){
    var ls = String(t).split('\n'), plus=0, minus=0, hunk=false;
    for(var i=0;i<ls.length;i++){
      if(/^@@/.test(ls[i])) hunk=true;
      else if(/^\+[^+]/.test(ls[i])) plus++;
      else if(/^-[^-]/.test(ls[i])) minus++;
    }
    return hunk && (plus+minus)>=2;
  }
  function looksError(t, S){
    if(S && S.failed) return true;
    var s = String(t||'');
    return /(^|\n)\s*(Traceback \(most recent call last\)|Error:|ERROR [A-Z]|E: )/.test(s) ||
           /(^|\n)\s*exit (code|status)\s*[:=]?\s*[1-9]/.test(s);
  }
  /* 结果对象里常见的「正文键」单独放大成块，剩下的当元数据 */
  var BODY_KEYS = ['stdout','stderr','output','content','text','result','body','diff','patch','message'];

  /* 工具产物下载入口（2026-12-01 主人第 5 条：不要缩略图，留下载入口）。
     ────────────────────────────────────────────────────────────────
     以前工具落盘的文件（图片、表格、压缩包、exe）在卡里只剩一行路径文字，
     用户要自己去文件面板里翻。现在扫结果里的绝对路径/URL，命中已知扩展名就在
     结果底部列一排下载 chip —— 只列名字和 ⬇，不做预览图。
     路径合法性与 403 判定交给服务端 /api/download（fileReference 会核 roots），
     这里只负责不把明显不是文件的东西列出来。 */
  var FILE_EXT = /^(png|jpe?g|gif|webp|bmp|svg|pdf|zip|7z|rar|t?gz|mp3|wav|m4a|flac|mp4|mov|webm|mkv|csv|xlsx|xls|docx|pptx|md|txt|json|log|fpk|exe|apk|ipynb)$/i;
  function filesOf(obj){
    var out = [], seen = {};
    var push = function(v){
      if(typeof v!=='string' || v.length<6 || v.length>400) return;
      if(/\s/.test(v)) return;
      var isUrl = /^https?:\/\//i.test(v);
      if(!isUrl && !/^\/(vol\d|data|workspace|tmp|uploads)\//i.test(v)) return;
      var base = v.split('?')[0].split('/').pop() || '';
      var m = base.match(/\.([a-z0-9]{1,6})$/i);
      if(!m || !FILE_EXT.test(m[1])) return;
      if(seen[v]) return; seen[v]=1;
      out.push({path:v, name:base, url:isUrl});
    };
    var walk = function(o, d){
      if(d>3 || o==null) return;
      if(typeof o==='string'){ push(o); return; }
      if(Array.isArray(o)){ o.forEach(function(x){ walk(x, d+1); }); return; }
      if(typeof o==='object'){ Object.keys(o).forEach(function(k){ walk(o[k], d+1); }); }
    };
    walk(obj,0);
    return out.slice(0,6);
  }
  function filesHTML(res){
    var obj = parseAny(res);
    if(!obj) return '';
    var list = filesOf(obj);
    if(!list.length) return '';
    return '<div class="tool-files"><span class="tool-cmd-label">产物</span>'+list.map(function(f){
      var href = f.url ? f.path : apiUrl('/api/download?path='+encodeURIComponent(f.path));
      return '<a class="tool-file" href="'+e(href)+'" target="_blank" rel="noopener" download title="'+e(f.path)+'"><span class="tool-file-name">'+e(f.name)+'</span><span class="tool-file-dl">⬇</span></a>';
    }).join('')+'</div>';
  }

  /* 结果里的元数据不再逐行铺开（2026-12-01 主人：「这一堆东西你应该控制到样式里面吧」）。
     execute_code 的返回带 status / exit_code / tool_calls_made / duration_seconds /
     stdout_bytes_captured / total / omitted / truncated —— 平铺就是九行灰字，
     信息量其实只有一句「成功，用了 2 秒，输出 886 字节」。
     收成一枚小字条（.tool-meta），剩下的键才进字段表。
     只认「形状对得上」的：status 是字符串且属于已知状态集、字节数是数字……
     形状不符就照旧进字段表，宁可多一行，也不吞掉不认识的字段。 */
  var OK_SET = /^(success|ok|completed|done|finished|succeeded|passed|true)$/i;
  var NG_SET = /^(error|failed|fail|failure|timeout|timed_out|cancelled|canceled|interrupted|false)$/i;
  function isMeta(k, v){
    if(typeof v==='boolean') return /^(success|ok|stdout_truncated|stderr_truncated)$/.test(k);
    if(typeof v!=='number' && typeof v!=='string') return false;
    if(k==='status') return typeof v==='string' && (OK_SET.test(v) || NG_SET.test(v));
    if(k==='exit_code' || k==='returncode' || k==='tool_calls_made') return typeof v==='number';
    if(/^(duration_seconds|duration_ms|elapsed_ms|stdout_bytes_captured|stdout_bytes_total|stdout_bytes_omitted|stderr_bytes_captured|stderr_bytes_total)$/.test(k)) return typeof v==='number';
    return false;
  }
  function humanBytes(n){
    n = +n || 0;
    if(n < 1024) return n + ' B';
    if(n < 1048576) return (n/1024).toFixed(1) + ' KB';
    return (n/1048576).toFixed(1) + ' MB';
  }
  function metaOf(obj){
    var chips = [], ok = null;
    if(typeof obj.success === 'boolean') ok = obj.success;
    else if(typeof obj.ok === 'boolean') ok = obj.ok;
    else if(typeof obj.status === 'string'){
      if(OK_SET.test(obj.status)) ok = true;
      else if(NG_SET.test(obj.status)) ok = false;
    }
    if(ok !== null) chips.push(ok ? '成功' : '失败');
    var ec = (typeof obj.exit_code==='number') ? obj.exit_code
           : (typeof obj.returncode==='number') ? obj.returncode : null;
    if(ec !== null) chips.push('退出码 ' + ec);
    if(typeof obj.tool_calls_made==='number') chips.push('调用 ' + obj.tool_calls_made + ' 次');
    var dur = null;
    if(typeof obj.duration_ms==='number') dur = obj.duration_ms/1000;
    else if(typeof obj.duration_seconds==='number') dur = obj.duration_seconds;
    else if(typeof obj.elapsed_ms==='number') dur = obj.elapsed_ms/1000;
    if(dur !== null && isFinite(dur)) chips.push(dur < 1 ? Math.round(dur*1000)+'ms' : dur.toFixed(1)+'s');
    var bc = (typeof obj.stdout_bytes_captured==='number') ? obj.stdout_bytes_captured
           : (typeof obj.stdout_bytes_total==='number') ? obj.stdout_bytes_total : null;
    if(bc !== null) chips.push('输出 ' + humanBytes(bc));
    if(typeof obj.stdout_bytes_omitted==='number' && obj.stdout_bytes_omitted>0) chips.push('省略 ' + humanBytes(obj.stdout_bytes_omitted));
    if(obj.stdout_truncated === true) chips.push('已截断');
    if(typeof obj.stderr_bytes_captured==='number' && obj.stderr_bytes_captured>0) chips.push('错误输出 ' + humanBytes(obj.stderr_bytes_captured));
    return chips.length ? '<div class="tool-meta">'+chips.map(e).join('<i>·</i>')+'</div>' : '';
  }

  function resultHTML(res, S){
    if(res==null || res==='') return '';
    var obj = parseAny(res);
    var err = looksError(typeof res==='string'?res:JSON.stringify(res), S);
    var cls = 'tool-out'+(err?' is-error':'');
    var wrap = function(inner){ return '<div class="'+cls+'"><span class="tool-cmd-label">'+(err?'错误':'结果')+'</span>'+inner+'</div>'; };
    if(!obj){
      var txt = typeof res==='string' ? res : JSON.stringify(res);
      return wrap(looksDiff(txt) ? diffHTML(txt) : blockText(txt));
    }
    if(Array.isArray(obj)) return wrap(valHTML(obj,0));
    var bodyKey = null;
    for(var i=0;i<BODY_KEYS.length && !bodyKey;i++){
      var k = BODY_KEYS[i];
      if(typeof obj[k]==='string' && (obj[k].length>160 || /\n/.test(obj[k]))) bodyKey = k;
    }
    var rest = {}, hasRest=false;
    Object.keys(obj).forEach(function(k){
      if(k===bodyKey) return;
      if(typeof obj[k]==='string' && obj[k]==='') return;   // 空的 stderr 之类不占位
      if(isMeta(k, obj[k])) return;                        // 元数据进小字条，不再铺行
      rest[k]=obj[k]; hasRest=true;
    });
    var h = metaOf(obj);
    if(hasRest) h += kvList(rest,1);
    if(bodyKey) h += '<div class="tool-sub">'+blockText(obj[bodyKey], err?'is-err':'', null, bodyKey)+'</div>';
    return wrap((h || valHTML(obj,0)) + filesHTML(obj));
  }

  function argsHTML(tp, raw){
    if(!tp.args) return '';
    var obj = parseAny(tp.args);
    if(!obj){
      var s = (typeof tp.args==='string') ? tp.args : String(tp.args);
      if(!s.trim() || s.trim()===String(raw||'').trim()) return '';
      return '<div class="tool-cmd"><span class="tool-cmd-label">参数</span>'+blockText(s)+'</div>';
    }
    /* 只有 command/cmd/script 一个键时不用再贴「参数」标签，它已经被上面当命令行画过了 */
    return '<div class="tool-cmd is-args"><span class="tool-cmd-label">参数</span>'+valHTML(obj,0)+'</div>';
  }

  /* 同一段话被画两遍（2026-11-30 主人点名「执行代码」处上下两个同构元素）。
     来源：label/command 是服务端从参数里摘出来的预览，args 里本来就有原文。
     判据不是「结构像」，是「文字是不是同一段」：拿预览去 args 各值里找，
     找到就认定重复，保留下面那份（带完整参数与高亮的那份）。 */
  function labelDupes(label, obj){
    var t = String(label==null?'':label).trim().replace(/…$/,'');
    if(t.length < 8) return false;               // 太短的词容易误伤
    var hit = false;
    (function walk(o){
      if(hit || !o || typeof o!=='object') return;
      Object.keys(o).forEach(function(k){
        if(hit) return;
        var v = o[k];
        if(typeof v==='string'){
          var s = v.trim();
          if(s.indexOf(t) === 0 || s.indexOf(t) >= 0) hit = true;
        } else if(v && typeof v==='object') walk(v);
      });
    })(obj);
    return hit;
  }

  /* ── clarify（确认提问）专用渲染 ────────────────────────────────────────
     2026-12-04 主人：不要单独做卡片，就渲染在工具调用详情里。
     三种情况都要照顾到：
       · 单选：只高亮一个
       · 多选：高亮多个
       · 用户自填：答案不在 options 里（「其他」框 / 补充说明），单独标出来
     数据来源：tp.args（问题+选项+多选标志）与 tp.result（用户最终回答）。 */

  function isClarifyTool(tp){
    return !!tp && /^(clarify|clarify_tool)$/i.test(String(tp.tool || tp.name || ''));
  }

  function clarifyData(tp){
    var a = parseAny(tp.args) || {};
    var r = parseAny(tp.result) || {};
    var q = r.question || a.question || tp.label || '';
    var opts = r.choices_offered || a.choices || [];
    if (!Array.isArray(opts)) opts = [];
    var multi = !!a.multi_select;
    var ans = r.user_response;
    /* 2026-12-04：一次问多题时 result 里是 answers[]，每项自带 question/choices。
       这里优先用 answers[i] 的字段，保证历史记录里每题都按自己的选项渲染。 */
    if (Array.isArray(r.answers) && r.answers.length) {
      var one = r.answers[0] || {};
      q = one.question || q;
      opts = Array.isArray(one.choices_offered) ? one.choices_offered : opts;
      ans = one.user_response;
      var qa = (Array.isArray(a.questions) ? a.questions[0] : null);
      if (qa && typeof qa === 'object') multi = !!qa.multi_select;
    }
    if (ans === undefined || ans === null) ans = '';
    var picked = {};
    var list = [];
    if (Array.isArray(ans)) {
      ans.forEach(function (x) { var s = String(x).trim(); if (s) { picked[s] = 1; list.push(s); } });
    } else {
      var s1 = String(ans).trim();
      if (s1) { picked[s1] = 1; list.push(s1); }
    }
    /* 单选会以「甲：补充内容」保存（选项+补充说明合并），选项高亮要拆出来认 */
    var optSet = {};
    opts.forEach(function (o) { optSet[String(o)] = 1; });
    if (list.length === 1 && list[0].indexOf('：') > 0) {
      var head = list[0].split('：')[0];
      if (optSet[head]) picked[String(head)] = 1;
    }
    var extra = list.filter(function (x) {
      return !optSet[x] && !(x.indexOf('：') > 0 && optSet[x.split('：')[0]]);
    });
    return { q: String(q), opts: opts.map(String), multi: multi, answers: list, picked: picked, extra: extra };
  }

  /* 2026-12-04 主人：「左右按钮翻页的，它是在我输入完之后，你留档存下去的时候，
     我在展开工具详情里面看到的，也要是这样的效果」「这卡片组你还没有弄好，
     里面现在还是排列的1234纵向下来的，没有那种翻页的功能」。
     —— 留档（工具详情展开后）也改成左右翻页：一次只露一题，
        顶部「1/N」+ 底部「‹ 上一题 / 下一题 ›」，和活卡片组一个样子。
     多题时由一个微型控制器管翻页；单题时不显示翻页条。 */
  function clarifyBodyHTML(tp, S){
    var r = parseAny(tp.result) || {};
    var a = parseAny(tp.args) || {};
    var rows = [];
    if (Array.isArray(r.answers) && r.answers.length) {
      var qmeta = Array.isArray(a.questions) ? a.questions : [];
      r.answers.forEach(function (item, i) {
        var meta = qmeta[i] || {};
        rows.push({
          q: String(item.question || meta.question || ''),
          opts: Array.isArray(item.choices_offered) ? item.choices_offered
                : (Array.isArray(meta.choices) ? meta.choices : []),
          multi: !!(item.multi_select || meta.multi_select),
          ans: item.user_response
        });
      });
    } else {
      var d0 = clarifyData(tp);
      rows.push({ q: d0.q, opts: d0.opts, multi: d0.multi, ans: d0.answers });
    }

    var multiQ = rows.length > 1;
    var h = '<div class="tcq-list"' + (multiQ ? ' data-tcq-paged="1"' : '') + '>';

    if (multiQ) {
      /* 2026-12-04：历史记录里的多题卡明确标出「已答完」，
         免得跟还挂在那儿的待答卡混在一起看，像是又问了一遍。 */
      var answeredCount = 0;
      rows.forEach(function (row) {
        var a = row.ans;
        if (Array.isArray(a) ? a.length : (a != null && String(a).trim())) answeredCount++;
      });
      var doneAll = answeredCount >= rows.length;
      h += '<div class="tcq-nav-bar">' +
             '<span class="tcq-nav-prog">1/' + rows.length + '</span>' +
             (doneAll
               ? '<span class="tcq-done-tag">已回答 ' + answeredCount + '/' + rows.length + '</span>'
               : '<span class="tcq-done-tag is-partial">已答 ' + answeredCount + '/' + rows.length + '</span>') +
             '<button type="button" class="tcq-nav-prev" disabled>‹ 上一题</button>' +
             '<button type="button" class="tcq-nav-next">下一题 ›</button>' +
           '</div>';
    }

    rows.forEach(function (row, idx) {
      var opts = (row.opts || []).map(String);
      var optSet = {};
      opts.forEach(function (o) { optSet[o] = 1; });

      var answers = [];
      if (Array.isArray(row.ans)) row.ans.forEach(function (x) { if (String(x).trim()) answers.push(String(x)); });
      else if (row.ans != null && String(row.ans).trim()) answers.push(String(row.ans));

      var picked = {};
      answers.forEach(function (x) {
        if (optSet[x]) picked[x] = 1;
        else if (x.indexOf('：') > 0 && optSet[x.split('：')[0]]) picked[x.split('：')[0]] = 1;
      });
      var extras = answers.filter(function (x) {
        return !optSet[x] && !(x.indexOf('：') > 0 && optSet[x.split('：')[0]]);
      });

      h += '<div class="tcq' + (row.multi ? ' tcq-multi' : ' tcq-single') +
           '" data-tcq-idx="' + idx + '"' + (multiQ && idx > 0 ? ' hidden' : '') + '>';
      h += '<div class="tcq-q">' + e(row.q) + '</div>';

      if (opts.length) {
        /* 单选多选靠标记形状区分（圆/方），不再额外挂「可多选」标签 */
        h += '<div class="tcq-opts">';
        opts.forEach(function (o) {
          var on = !!picked[o];
          h += '<span class="tcq-opt' + (on ? ' is-picked' : '') + '">' +
               '<span class="tcq-mark"></span>' + e(o) + '</span>';
        });
        h += '</div>';
      }

      /* 选项已用 ✓ 高亮表达选择，不再复述；只显示选不中的部分（自填/补充） */
      if (extras.length) {
        h += '<div class="tcq-ans tcq-ans-extra"><span class="tcq-ans-cap">补充</span>' +
             '<span class="tcq-ans-val">' + e(extras.join('、')) + '</span></div>';
      } else if (!opts.length && answers.length) {
        h += '<div class="tcq-ans"><span class="tcq-ans-cap">回答</span>' +
             '<span class="tcq-ans-val">' + e(answers.join('、')) + '</span></div>';
      } else if (!answers.length) {
        h += '<div class="tcq-wait is-muted">' + (S && S.running ? '等你选择…' : '未回答') + '</div>';
      }

      h += '</div>';
    });
    h += '</div>';
    return h;
  }

  function bodyHTML(tp, S){
    var label = tp.label || tp.command || tp.summary || '';
    var raw = String(label||'');
    var h = '';
    var isTodo = (tp.tool === 'todo' || tp.tool === 'todo_tool' || tp.tool === 'todos');
    /* 2026-12-04 主人：「我看得到你这个工具调用的详情，你把这个渲染改一下就行了，不要单独做卡片了」。
       clarify 不再另做气泡卡，就在这张工具卡的展开区里画问题 / 选项 / 我的选择。
       样式要照顾三种情况：单选、多选、用户自填（不在选项里的回答）。 */
    if (isClarifyTool(tp)) return clarifyBodyHTML(tp, S);
    var th = isTodo ? todoHTML(tp) : '';
    var argsObj = isTodo ? null : parseAny(tp.args);
    if(th) h += th;
    /* todo 的英文摘要（"planning 3 task(s)"）有清单时就是噪音，不印 */
    /* 2026-12-01 收紧：args 能解析成对象时，下面 argsHTML 一定会把原文画出来
       （命令按 shell 块、其余按字段表），这里再画预览就是同内容的第二遍 ——
       主人点名的那条 `is-line` 正是它：上面一行灰字代码，下面一整块高亮代码。
       预览只保留给「没有 args / args 解析不出对象」的老会话。 */
    if(!argsObj){
      if(tp.command && !th){
        if(!labelDupes(tp.command, argsObj)) h += cmdHTML(tp.command);
      }
      else if(raw.trim() && !th && !isTypeKey(raw) && !labelDupes(raw, argsObj)){
        /* isTypeKey：command/code/analysis 是「这值属于哪一类」的标签，不是内容，不印 */
        h += '<div class="tool-cmd is-line">'+e(raw)+'</div>';
      }
    }
    if(!isTodo) h += argsHTML(tp, raw);
    if(!isTodo) h += resultHTML(tp.result, S);
    return h;
  }

  function cardHTML(tp, hist, turn, isLast){
    if(!tp) return '';
    /* 技能调用渲染成 chip，不占整卡（Issue #9） */
    if(tp.skill || (tp.tool && /skill/i.test(tp.tool))){
      return '<span class="skill-invoke-chip">🧩 '+e(tp.toolZh||tp.name||nameOf(tp.tool)||tp.tool||'技能')+'</span>';
    }
    var S = statusOf(tp, hist, turn, isLast);
    var tk = tp._tk || tp.toolCallId || (String(tp.tool||'tool')+':'+String(tp.label||tp.command||tp.summary||'').slice(0,40));
    /* 用户手动开合过就以他为准；没碰过才走设置。
       2026-11-29 修：这里原本还挂着 `|| S.running`，是「expanded 仅指执行中自动跟开」
       那版留下的半条逻辑 —— 结果选「摘要折叠」时，正在跑的那张卡照样自动摊开，
       参数和结果糊一屏。折叠就该是折叠，运行中也只留一行。 */
    var open = (st.card[tk]===true) ? true
             : (st.card[tk]===false ? false
             : autoOpen());
    var tid = tp.toolCallId ? ' data-tid="'+e(tp.toolCallId)+'"' : '';
    return '<details class="tool-call'+(S.running?' running':'')+'" data-state="'+stateName(S)+'" data-tk="'+e(tk)+'"'+tid+(open?' open':'')+'>'+
             '<summary class="tool-head">'+headHTML(tp,S)+'</summary>'+
             '<div class="tool-body">'+bodyHTML(tp,S)+'</div>'+
           '</details>';
  }

  function merge(tools){
    var out=[], idx={};
    for(var i=0;i<tools.length;i++){
      var t=tools[i]||{};
      var k=t.toolCallId||(String(t.tool||'tool')+'#'+i);
      if(Object.prototype.hasOwnProperty.call(idx,k)){
        var x=out[idx[k]];
        if(statusOf(t,false).running===false && statusOf(x,false).running===true) x.status=t.status;
        if(!x.emoji&&t.emoji) x.emoji=t.emoji;
        if(!x.toolZh&&t.toolZh) x.toolZh=t.toolZh;
        if(!(x.label||x.command||x.summary)){ var l=t.label||t.command||t.summary; if(l) x.label=l; }
        if(!x.result&&t.result) x.result=t.result;
      } else {
        idx[k]=out.length; var c={}; for(var kk in t) c[kk]=t[kk]; out.push(c);
      }
    }
    for(var mi=0;mi<out.length;mi++){ if(!out[mi]._tk) out[mi]._tk = out[mi].toolCallId || ('k'+mi); }
    return out;
  }

  /* 盒子标题（「已调用 N 个工具 · 1 个执行中」）—— 全站唯一一份。
     以前流式（compose.js updateToolSummary）和历史（groupHTML）各写各的：
     流式先显示「工具调用」再改成「已调用 N 个工具」，历史一上来就是后者；
     流式还从不写「执行中」，于是同一轮在跑和跑完长得不一样。 */
  function boxText(list, runningCount){
    var n = (typeof list==='number') ? list : (list||[]).length;
    var r = (typeof runningCount==='number') ? runningCount
          : (list||[]).filter(function(t){ return statusOf(t,false).running; }).length;
    return '已调用 '+n+' 个工具' + (r>0 ? (' · '+r+' 个执行中') : '');
  }

  function groupHTML(tools, hist, boxId, turn){
    if(!tools || !tools.length) return '';
    if(cfg().hidden) return '';
    var list = merge(tools);
    var box = boxId || ('b'+Math.random().toString(36).slice(2,9));
    /* 用户手动点过就照用户的（st.box 有值即为准），没点过才看设置：
       expanded 默认摊开，其余收起（2026-11-29）。 */
    var open = (st.box[box]===true) || (st.box[box]!==false && boxOpen());
    return '<details class="tool-calls" data-box="'+e(box)+'"'+(open?' open':'')+'>'+
             '<summary class="tool-summary"><span class="tc-ico">🛠</span>'+
             '<span class="tc-text">'+e(boxText(list))+'</span>'+CHEV+'</summary>'+
             '<div class="tool-list">'+list.map(function(t,i){ return cardHTML(t,hist,turn,i===list.length-1); }).join('')+'</div>'+
           '</details>';
  }

  /* 流式增量：卡片元素已存在，原地改内容，不重建 <details>（重建会丢用户的 open 状态） */
  function upsert(cardEl, tp){
    if(!cardEl) return;
    var S = statusOf(tp, false);
    cardEl.classList.toggle('running', S.running);
    cardEl.setAttribute('data-state', stateName(S));
    /* 完成事件只带 tool 不带 label/toolZh：合并到卡上已记的内容，别让标题变回裸工具名、
       也别把上一轮已有的 args 覆盖成空。2026-11-29 修「处理中展开是空的」。 */
    var cur = cardEl._tp ? cardEl._tp : {};
    var merged = {};
    for(var k in cur) merged[k]=cur[k];
    for(var k2 in tp){ if(tp[k2]!=='' && tp[k2]!=null) merged[k2]=tp[k2]; }
    cardEl._tp = merged;
    var head = cardEl.querySelector('.tool-head');
    if(head) head.innerHTML = headHTML(merged, S);
    var body = cardEl.querySelector('.tool-body');
    if(body) body.innerHTML = bodyHTML(merged, S);
    /* 完成事件才带 toolCallId 的情况：补上 data-tid，历史/流式两边的键才对得上 */
    if(tp.toolCallId && !cardEl.getAttribute('data-tid')) cardEl.setAttribute('data-tid', tp.toolCallId);
    if(st.card[keyCard(cardEl)]===undefined){        // 用户没点过才跟状态走
      if(S.running && autoOpen()) cardEl.open = true;
    }
  }

  function paint(root){
    if(!root || !root.querySelectorAll) return;
    var boxes = [];
    if(root.tagName==='DETAILS' && root.classList.contains('tool-calls')) boxes.push(root);
    Array.prototype.forEach.call(root.querySelectorAll('details.tool-calls'), function(b){ boxes.push(b); });
    boxes.forEach(function(box){
      var bk = box.getAttribute('data-box');
      if(bk && st.box[bk]!==undefined) box.open = st.box[bk];
      Array.prototype.forEach.call(box.querySelectorAll('details.tool-call'), function(c){
        var ck = keyCard(c);
        if(ck && st.card[ck]!==undefined) c.open = st.card[ck];
      });
    });
  }

  /* 流式骨架用：summary 的 markup 也收进来，compose.js 不再手抄一份 SVG
     （2026-11-13 第 40 条：那份手抄的 width/height 写的是 18，靠 CSS 才拉到 20，两处已经在分叉） */
  function summaryHTML(text){
    return '<summary class="tool-summary"><span class="tc-ico">🛠</span>'+
           '<span class="tc-text">'+e(text||'工具调用')+'</span>'+CHEV+'</summary>';
  }

  bind();
  return { summaryHTML:summaryHTML, cardHTML:cardHTML, groupHTML:groupHTML, upsert:upsert, paint:paint, bind:bind, state:st,
           cfg:cfg, boxText:boxText, nameOf:nameOf, TOOL_ZH:tn(), setHeight:function(px){
             var h=parseInt(px,10); if(!(h>=120&&h<=1200)) return;
             document.documentElement.style.setProperty('--tool-out-h', h+'px');
           },
           openOf:function(k){ return st.card[k]; } };
})();
