// 2026-12-07 线上故障的整轮回归：停止/失败之后，
//   ① 会话里不许落下半截正文 + 「(流式处理异常中断: …)」；
//   ② 落盘的失败/停止消息必须带 turn（否则气泡展开区永远空）；
//   ③ 收尾异常只准写日志，不准被拼进用户看得见的正文。
//
// 直接跑 monitor.js 里真实的停止分支 + 真实 finalizeAssistantMessage（VM 里切函数，
// 与 turn-transports.mjs 同一套做法），只把存储和日志换成内存。
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createTurnLedger} from '../app/server/panel-turn.js';

const src = readFileSync(new URL('../app/server/monitor.js', import.meta.url), 'utf8');

function fn(name) {
  const start = src.search(new RegExp('^(?:async )?function ' + name + '\\(', 'm'));
  assert.ok(start >= 0, '找不到函数 ' + name);
  return src.slice(start, src.indexOf('\n}', start) + 2);
}

const failStart = src.indexOf('} else if (requestError !== null) {');
const stopStart = src.lastIndexOf('if (stopCtrl.signal.aborted) {', failStart);
// 切片到失败分支起点时，片段还差它自己那层 if 的收尾 `}`；补上再当函数体用。
const stopBranch = src.slice(stopStart, failStart) + '\n}';

const code = ['finalizeAssistantMessage', 'interruptPendingTools', '_extractCompactions', '_stripSysNotes'].map(fn).join('\n');

/* 2026-12-07：finalize 现在会调 _extractCompactions / _stripSysNotes 摘压缩标记，
   这两个函数依赖模块级正则常量。切片只拿函数体不带常量 → 运行时就报
   "COMPACTION_MARK_RE is not defined"，被 finalize 的 catch 吞成一行日志，
   turn.compactions 静默丢失。所以常量必须一起进 VM。 */
const consts = ['SYS_NOTE_RE', 'COMPACTION_MARK_RE'].map(name => {
  const m = src.match(new RegExp('^const ' + name + ' = .*?;$', 'ms'));
  assert.ok(m, '找不到常量 ' + name);
  return m[0];
}).join('\n');

let session = {id: 's', title: 'New Chat', messages: []};
const saved = [];
const logs = [];
const ctx = vm.createContext({
  structuredClone,
  sessionId: 's',
  streamId: 'stream-1',
  getSession: () => session,
  saveSession: s => { saved.push(JSON.parse(JSON.stringify(s))); session = JSON.parse(JSON.stringify(s)); },
  log: m => logs.push(String(m)),
  _userStopped: new Set(),
  _turnStart: new Map([['s', Date.now() - 5000]]),
  cacheEntry: {},
});

vm.runInContext(consts + '\n' + code, ctx);

// 准备一条正在流式输出的助手消息（与真实流中途一致）
session.messages.push({role: 'user', request_id: 'req-1', content: '跑个任务'});
session.messages.push({role: 'assistant', request_id: 'req-1', content: '', _streaming: true, _streamId: 'stream-1'});

const ledger = createTurnLedger('stream-1', () => {});
ledger.start('GPT-1月30日 · GPT', 0);
ledger.problem('HTTP 402: insufficient balance');

// 在 VM 里执行真实停止分支（把分支需要的名字都挂到上下文）
Object.assign(ctx, {
  stopCtrl: {signal: {aborted: true}},
  execution: {signal: {aborted: false}},
  fullReply: '前半段正常回复',
  responseTools: [],
  replyIdentity: {sender: 'Hermes', request_id: 'req-1'},
  systemOverride: '',
  ledger,
});
// 分支片段自带一层 if {}，本身完整；函数体只需要在它后面补换行（不能补成 `})`）。
new Function('with(this){\n' + stopBranch + '\n\n}').call(ctx);

const msg = session.messages.find(m => m.role === 'assistant' && m.request_id === 'req-1');
assert.ok(msg, '收尾后必须还能找到那条助手消息');
assert.equal(msg.queue_status, 'interrupted', '停止要落 interrupted');
assert.ok(msg.turn, '停止必须落 turn（否则气泡展开区永远是空的）');
assert.equal(msg.turn.phase, 'stopped');
assert.match(String(msg.content), /前半段正常回复/, '已生成正文不能丢');
assert.doesNotMatch(String(msg.content), /流式处理异常中断|is not defined/, '正文里不许出现内部异常文案：' + msg.content);
assert.match(String(msg.turn.detail), /停止请求或客户端断开/, '展开区要说清是谁停的：' + msg.turn.detail);
assert.ok(saved.length >= 1, '必须真的落盘一次');

console.log('停止分支（真实 finalize）：正文保留、turn 落盘、展开区写明停止原因、无内部异常文案');
console.log('  落盘 queue_status =', msg.queue_status, '｜ turn.phase =', msg.turn.phase);
console.log('  展开区原文 =', msg.turn.detail);
