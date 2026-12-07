// 停止/失败之后，气泡上的状态条必须还能更新成可展开的真实结构。
//
// 2026-12-07 线上事故：停止分支最后一行用到 `_stoppedBy`，但它上面那行 throw 之后
// 的控制流把它带进 TDZ —— ReferenceError: _stoppedBy is not defined。
// 整条收尾（含 finalizeAssistantMessage）被跳过，会话里落下一句半截正文 +
// 「(流式处理异常中断: _stoppedBy is not defined)」，queue_status=failed、turn=null，
// 于是气泡只能是那个不可展开的 div.msg-statusbar.sb-done.sb-ph-failed。
//
// 这个脚本只做静态取证 + 渲染契约，不去切源码里的 if/else 片段（那样对缩进太脆）：
//   ① 停止/失败分支必须把 ledger 交给 finalize（否则 turn 不落盘，气泡展开区永远空）；
//   ② 分支代码里不许残留会抛 ReferenceError 的裸变量；
//   ③ 落盘的 stopped/failed turn 画出来必须是 <details> 且带真实原因。
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createTurnLedger} from '../app/server/panel-turn.js';

const src = readFileSync(new URL('../app/server/monitor.js', import.meta.url), 'utf8');

// 停止分支：从最后一次 `if (stopCtrl.signal.aborted) {` 到失败分支起点。
const failStart = src.indexOf('} else if (requestError !== null) {');
assert.ok(failStart > 0, '找不到失败分支');
const stopStart = src.lastIndexOf('if (stopCtrl.signal.aborted) {', failStart);
assert.ok(stopStart > 0, '找不到停止分支');
const stopBranch = src.slice(stopStart, failStart);

// 失败分支：从失败分支起点到收口那句 sendJSON 结束。
const anchor = src.indexOf('未切换备选', failStart);
assert.ok(anchor > failStart, '找不到失败分支的收口语句');
const failBranch = src.slice(failStart, src.indexOf('\n', src.indexOf(';', anchor)) + 1);

// ── ① 两条收尾必须把 ledger 和停止原因交出去 ────────────────
assert.match(stopBranch, /finalizeAssistantMessage\(/, '停止分支必须收尾落盘');
assert.match(stopBranch, /ledger\b/, '停止分支必须把 turn 账本交给 finalize，否则展开区没有内容');
assert.match(stopBranch, /errorDetail/, '停止分支必须写停止原因');
// 事故形态：`const _stoppedBy` 声明在 try 里，catch 里再用 → ReferenceError，整条收尾被跳过。
// 判据：既然已经有 try/catch 兜底，这条分支里就不许再依赖只在别处存在的裸变量。
// 注释里可以出现旧名字讲故事，代码行里不行。
const stopCode = stopBranch.split('\n').filter(l => !/^\s*(\/\*|\*|\/\/)/.test(l)).join('\n');
assert.doesNotMatch(stopCode, /\b_stoppedBy\b/, '停止分支的代码行不许读作用域外的裸变量（2026-12-07 事故根因）');
assert.match(stopBranch, /const _stopReason\s*=/, '停止原因必须是这一层自己声明的局部常量（不是借用别处的变量）');
assert.match(failBranch, /finalizeAssistantMessage\(/, '失败分支必须收尾落盘');
assert.match(failBranch, /ledger\b/, '失败分支必须把 turn 账本交给 finalize');
assert.match(failBranch, /errorDetail:\s*_failReason/, '失败分支必须写真实失败原因');
console.log('静态取证：停止/失败两条分支都把 ledger 与原因交给 finalize');

// ── ② 不许出现只在某分支内声明、却在别处读取的裸变量 ─────────
// 事故形态：`const _stoppedBy` 在 try 内，catch 里再读 → ReferenceError。
assert.doesNotMatch(src, /流式处理异常中断: '\s*\+\s*e\.message/, 'catch 里不许把内部异常拼进正文');
assert.doesNotMatch(src, /\b_stoppedBy\b/, '整个 monitor.js 不许再引用 _stoppedBy（2026-12-07 事故根因）');
console.log('静态取证：正文里没有内部异常文案拼接点');

// ── ③ 落盘的 stopped / failed turn 必须是可展开的 details ────
const bctx = {window: {}};
vm.runInNewContext(readFileSync(new URL('../app/ui/js/chat/bubble-status.js', import.meta.url), 'utf8'), bctx);
const {barHTML} = bctx.window.BubbleStatus;

const stopLedger = createTurnLedger('stream-1', () => {});
stopLedger.start('GPT-1月30日 · GPT', 0);
stopLedger.problem('HTTP 402: insufficient balance');
const stopped = stopLedger.finish('stopped', '停止请求或客户端断开；停止时线路：GPT-1月30日 · GPT；已收到 12 字');
const stopHTML = barHTML(stopped);
assert.match(stopHTML, /^<details/, '停止态必须是可展开的 details：' + stopHTML.slice(0, 60));
assert.match(stopHTML, /sb-detail/, '停止态必须带明细区');
assert.match(stopHTML, /end:stopped/);
assert.match(stopHTML, /停止请求或客户端断开/, '展开区必须写清是谁停的');
assert.match(stopHTML, /402/, '展开区必须带每路的失败原因');
console.log('停止态：details + 明细（谁停的、每路原因）');

const failLedger = createTurnLedger('stream-2', () => {});
failLedger.start('GPT-1月30日 · GPT', 0);
failLedger.problem('HTTP 402: insufficient balance');
const failed = failLedger.finish('failed', 'HTTP 402: insufficient balance');
const failHTML = barHTML(failed);
assert.match(failHTML, /^<details/, '失败态必须是可展开的 details：' + failHTML.slice(0, 60));
assert.match(failHTML, /sb-detail/, '失败态必须带明细区');
assert.match(failHTML, /end:failed/);
assert.match(failHTML, /402/, '失败态展开区必须带真实原因');
console.log('失败态：details + 明细（真实原因）');

console.log('通过：停止/失败都落 turn、状态条可展开、正文无内部异常文案。');
