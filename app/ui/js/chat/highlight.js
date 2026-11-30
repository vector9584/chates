/* 轻量语法高亮（2026-11-30）：仓库没有构建链、没有 npm，不能引 highlight.js/prism。
   这里只做「VSCode 观感」够用的分词：注释 / 字符串 / 关键字 / 内置函数 / 数字 / 装饰器。
   配色不走硬编码，全部取 CSS 变量 --hl-*（浅色、深色各一套，见 base.css）。

   入口：
     CodeHL.html(code, lang) → 已转义的 HTML 片段（span.hl-*）
     CodeHL.detect(code)     → 'python' | 'shell' | 'js' | 'json' | 'text'
     CodeHL.langFor(key, code) → 按字段名给语言提示（code/script → 猜，command → shell）
   语言不认识就原样转义返回，不影响排版。 */
window.CodeHL = (function(){
  var KW = {
    python: ['False','None','True','and','as','assert','async','await','break','class','continue',
             'def','del','elif','else','except','finally','for','from','global','if','import','in',
             'is','lambda','nonlocal','not','or','pass','raise','return','try','while','with','yield'],
    shell: ['if','then','else','elif','fi','for','while','do','done','case','esac','in','function',
            'return','export','local','readonly','set','unset','shift','source','echo','printf',
            'cd','exit','test','sudo','fi'],
    js: ['const','let','var','function','return','if','else','for','while','do','switch','case',
         'break','continue','class','new','try','catch','finally','throw','async','await','import',
         'export','from','default','typeof','instanceof','delete','void','yield','of','in','this','null','true','false']
  };
  var BI = {
    python: ['print','len','range','str','int','float','list','dict','set','tuple','open','enumerate',
             'zip','map','filter','sum','min','max','sorted','type','isinstance','super','object','bool',
             'bytes','json','os','sys','time','re','subprocess','Path','Exception','ValueError',
             'KeyError','TypeError','RuntimeError','getattr','setattr','hasattr','format','join']
  };
  function esc(s){ return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
  function alt(list){ return (list||[]).join('|'); }

  /* 一遍扫过去：先命中注释/字符串的整段，剩下的才轮到关键字，避免把字符串里的 def 染色 */
  function scan(code, re, render){
    var out='', last=0, m;
    re.lastIndex = 0;
    while((m = re.exec(code))){
      if(m[0]===''){ re.lastIndex++; continue; }
      out += esc(code.slice(last, m.index));
      var h = render(m);
      out += (h==null ? esc(m[0]) : h);
      last = m.index + m[0].length;
    }
    return out + esc(code.slice(last));
  }
  function sp(cls, txt){ return '<span class="hl-'+cls+'">'+esc(txt)+'</span>'; }

  var PY = new RegExp(
    '(#[^\\n]*)' +                                              // 1 注释
    '|(\'\'\'[\\s\\S]*?\'\'\'|"""[\\s\\S]*?"""|\'(?:\\\\.|[^\'\\\\\\n])*\'|"(?:\\\\.|[^"\\\\\\n])*")' + // 2 字符串
    '|\\b(def|class)\\s+([A-Za-z_]\\w*)' +                      // 3/4 定义
    '|\\b(import|from)\\s+([\\w.]+)' +                          // 5/6 模块
    '|(@[\\w.]+)' +                                            // 7 装饰器
    '|\\b(' + alt(KW.python) + ')\\b' +                         // 8 关键字
    '|\\b(' + alt(BI.python) + ')\\b(?=\\s*\\()' +               // 9 内置调用
    '|\\b(\\d[\\d_]*\\.?\\d*(?:[eE][+-]?\\d+)?)\\b',            // 10 数字
    'g');
  function renderPy(m){
    if(m[1]) return sp('com', m[1]);
    if(m[2]) return sp('str', m[2]);
    if(m[3]) return sp('kw', m[3]) + ' ' + sp('fn', m[4]);
    if(m[5]) return sp('kw', m[5]) + ' ' + sp('mod', m[6]);
    if(m[7]) return sp('dec', m[7]);
    if(m[8]) return sp('kw', m[8]);
    if(m[9]) return sp('bi', m[9]);
    if(m[10]) return sp('num', m[10]);
    return null;
  }

  var SH = new RegExp(
    '(#[^\\n]*)' +
    '|(\'(?:\\\\.|[^\'\\\\])*\'|"(?:\\\\.|[^"\\\\])*"|`(?:\\\\.|[^`\\\\])*`)' +
    '|(\\$\\{[^}]*\\}|\\$[A-Za-z_]\\w*|\\$[0-9@*#?$!])' +
    '|\\b(' + alt(KW.shell) + ')\\b' +
    '|(^|[\\s|&;(])(--?[A-Za-z][\\w-]*)' +   // 参数
    '|\\b(\\d+)\\b',
    'gm');
  function renderSh(m){
    if(m[1]) return sp('com', m[1]);
    if(m[2]) return sp('str', m[2]);
    if(m[3]) return sp('var', m[3]);
    if(m[4]) return sp('kw', m[4]);
    if(m[5]) return esc(m[5]) + sp('flag', m[6]);
    if(m[6]) return sp('flag', m[6]);
    if(m[7]) return sp('num', m[7]);
    return null;
  }

  var JS = new RegExp(
    '(//[^\\n]*|/\\*[\\s\\S]*?\\*/)' +
    '|(\'(?:\\\\.|[^\'\\\\\\n])*\'|"(?:\\\\.|[^"\\\\\\n])*"|`(?:\\\\.|[^`\\\\])*`)' +
    '|\\b(' + alt(KW.js) + ')\\b' +
    '|\\b(\\d+\\.?\\d*)\\b',
    'g');
  function renderJs(m){
    if(m[1]) return sp('com', m[1]);
    if(m[2]) return sp('str', m[2]);
    if(m[3]) return sp('kw', m[3]);
    if(m[4]) return sp('num', m[4]);
    return null;
  }

  var JN = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+\.?\d*(?:[eE][+-]?\d+)?)/g;
  function renderJn(m){
    if(m[1]) return sp('str', m[1]) + (m[2] ? esc(m[2]) : '');
    if(m[3]) return sp('kw', m[3]);
    if(m[4]) return sp('num', m[4]);
    return null;
  }

  function detect(code){
    var s = String(code||'').replace(/^\s+/,'');
    if(!s) return 'text';
    if(/^#!.*\b(bash|sh|zsh)\b/.test(s)) return 'shell';
    if(/(^|\n)\s*(def\s+\w+\s*\(|class\s+\w+|import\s+[\w.]+|from\s+[\w.]+\s+import)/.test(s)) return 'python';
    if(/^\s*[\{\[]/.test(s) && /("\s*:|"\s*,)/.test(s)){
      try{ JSON.parse(s); return 'json'; }catch(err){}
    }
    if(/(^|\n)\s*(const|let|var|function)\s/.test(s) || /=>\s*\{/.test(s)) return 'js';
    if(/(^|\n)\s*(sudo\s+)?(cd|ls|cat|grep|rg|sed|awk|git|python3?|node|npm|curl|docker|systemctl|chmod|mkdir|rm|cp|mv|tar|ssh)\b/.test(s)) return 'shell';
    if(/(^|\n)[$#>]\s+\S/.test(s)) return 'shell';
    return 'text';
  }

  /* 字段名 → 语言。code/script 这类得猜，command/cmd 基本就是 shell。 */
  function langFor(key, code){
    var k = String(key||'').toLowerCase();
    if(/^(command|cmd|shell|bash|sh|shellcommand|terminalcommand)$/.test(k)) return 'shell';
    if(/^(code|script|source|body|python|py)$/.test(k)) return detect(code);
    return detect(code);
  }

  function html(code, lang){
    var s = String(code==null?'':code);
    if(lang==='diff') return esc(s);
    if(lang==='python') return scan(s, PY, renderPy);
    if(lang==='shell')  return scan(s, SH, renderSh);
    if(lang==='js')     return scan(s, JS, renderJs);
    if(lang==='json')   return scan(s, JN, renderJn);
    var d = detect(s);
    if(d!=='text' && d!==lang) {
      if(d==='python') return scan(s, PY, renderPy);
      if(d==='shell')  return scan(s, SH, renderSh);
      if(d==='js')     return scan(s, JS, renderJs);
      if(d==='json')   return scan(s, JN, renderJn);
    }
    return esc(s);
  }

  return { html:html, detect:detect, langFor:langFor };
})();
