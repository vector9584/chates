/* 上游错误页定性回归：错误页进来了，本轮必须是 failed，不能冒充 ✅完成。
   跑真实源码切片（monitor.js / fallback-decision.js），不复制副本。
   背景：state.db 里堆了 32 条 940 字 502 错误页，finish_reason=stop；
        而「尾部截断」那条 statusbar 显示 ✅完成。 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'app/server/monitor.js');
const FB = path.join(ROOT, 'app/server/fallback-decision.js');
const src = fs.readFileSync(SRC, 'utf8');

let pass = 0, fail = 0;
const chk = (n, ok, extra) => {
  if (ok) { pass++; console.log('PASS  ' + n); }
  else { fail++; console.log('FAIL  ' + n + (extra ? '  -> ' + extra : '')); }
};

/* 按大括号配平取整段函数 */
function cut(source, name) {
  const a = source.indexOf(name);
  if (a < 0) throw new Error('找不到 ' + name);
  const b = source.indexOf('{', a);
  let d = 0, end = -1;
  for (let i = b; i < source.length; i++) {
    if (source[i] === '{') d++;
    else if (source[i] === '}') { d--; if (!d) { end = i + 1; break; } }
  }
  return source.slice(a, end);
}

/* ── 判定层：真实 fallback-decision.js（ESM → CJS 就地转）── */
const { looksLikeUpstreamErrorText: looksLike } = new Function(
  fs.readFileSync(FB, 'utf8').replace(/^export\s+/gm, '') + '\nreturn { looksLikeUpstreamErrorText };'
)();

const REAL_PAGE = `AI provider temporarily unavailable
----
Request ID: req_bf14270c
Ref: 69.1796531870905
UpstreamResponseCode: 502
Model: deepseek-v4.1-flash-1017
----
- The AI provider failed to process your request (temporary server issue or oversized prompt).`;

chk('真实 502 错误页 → 判为错误页', looksLike(REAL_PAGE) === true);
chk('正常回答提到 502 但开头不是 → 不误伤',
  looksLike('先解释一下：上游会返回 502，我们这边加了重试。') === false);
chk('带代码围栏 → 不误伤',
  looksLike('AI provider temporarily unavailable\n```js\nconst a=1;\n```') === false);

/* ── 裁剪层：stripInjectedUpstreamError 真实源码 ── */
const stripFn = cut(src, 'function stripInjectedUpstreamError(');
const strip = new Function('const _INJECT_MARK = ' + src.match(/const _INJECT_MARK = (\/.*\/i);/)[1] + ';\n' +
  stripFn.replace('function stripInjectedUpstreamError(', 'function f(') + '\nreturn f;')();

const tail = '好的，这是方案：\n第一，先改源码。\n第二，再部署。\n\n' + REAL_PAGE;
const r1 = strip(tail, false);
chk('尾部被拼错误页 → 保留真内容、剔掉错误页',
  r1.stripped === true && r1.text.includes('第一，先改源码') && !r1.text.includes('UpstreamResponseCode'));
chk('截掉字数 > 0', r1.cut > 0);
chk('整段就是错误页 → 不在这里剔（交给失败路径）', strip(REAL_PAGE, false).stripped === false);
chk('正文正常提到字段名 → 不误伤',
  strip('正文末尾我引用一句：UpstreamResponseCode 是上游的字段名。', false).stripped === false);

/* ── 定性层：三条收尾路径都必须落 failed ── */
const sse = src.slice(src.indexOf('const _tailCutText'), src.indexOf('sendJSON({ info: _tailCutText'));
chk('SSE 截尾 → requestError 置上', /requestError\s*=\s*_tailCutText/.test(sse));
chk('SSE 截尾 → 保留真内容', /fullReply\s*=\s*\(_bestTail/.test(sse));

chk('SSE 整段错误页 → 前置拦截（清正文 + 置 requestError）',
  /if \(looksLikeUpstreamErrorText\(fullReply\)\) \{[\s\S]{0,500}?fullReply = ''; cacheEntry\.reply = '';/.test(src));

const ws = src.slice(src.indexOf('if (_tailCut && !requestError)'), src.indexOf('if (_tailCut && !requestError)') + 600);
chk('WS 截尾 → requestError 置上（不绑死文案，断行为）',
  /requestError\s*=\s*`[^`]*\$\{provider\.name\}[^`]*502[^`]*`/.test(ws));
chk('WS 截尾 → 同时置 status 502', /status:\s*502/.test(ws));
chk('WS 截尾 → 记 chainTrail', /_chainTrail\.push\(\{ n: provider\.name, r: '尾部是上游错误页/.test(ws));

/* 收尾选择判据（与 monitor.js 收尾三分支同序：stop → failed → done） */
const branch = (stopped, reqErr) => stopped ? 'interrupted' : (reqErr !== null ? 'failed' : 'done');
chk('尾部被截（requestError 非 null）→ failed', branch(false, '上游在回复结尾返回了 502 错误页…') === 'failed');
chk('没出错 → done', branch(false, null) === 'done');
chk('用户停止 → interrupted', branch(true, null) === 'interrupted');

/* ── 变异：证明上面断言有牙 ── */
chk('变异[删 WS 定性] 被捕获',
  !/if \(_tailCut && !requestError\)/.test(src.replace(/if \(_tailCut && !requestError\) \{[\s\S]*?\n\s*\}\n/, '')));
chk('变异[删 SSE requestError] 被捕获',
  !/requestError\s*=\s*_tailCutText/.test(src.replace(/requestError = _tailCutText;/, '')));
chk('变异[删整段拦截] 被捕获',
  !/if \(looksLikeUpstreamErrorText\(fullReply\)\) \{[\s\S]{0,500}?fullReply = ''; cacheEntry\.reply = '';/
    .test(src.replace(/if \(looksLikeUpstreamErrorText\(fullReply\)\) \{[\s\S]*?fullReply = ''; cacheEntry\.reply = '';\n\s*\}/, '')));

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
