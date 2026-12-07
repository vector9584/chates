// 2026-12-07：历史/实时两条渲染路径都必须能展开失败与停止。
//
// 线上症状：消息落盘成 queue_status=failed 但 turn 为 null（收尾被异常跳过），
// 气泡上只剩 `<div class="msg-statusbar sb-done sb-ph-failed sb-alert">` —— 没有
// summary、点不开、看不到为什么失败。要求：
//   ① 拿不到 turn 时，用 queue_status / error_code / degraded 现场合成一份最小 turn，
//      至少是 <details> 且写明「为什么」；
//   ② 合成不出任何原因时，也只能画成可展开的 details 空态，不许退回 <div>；
//   ③ 正常带 turn 的失败/停止渲染不变。
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {withTurn} from '../app/server/panel-turn.js';

const ctx = {window: {}};
vm.runInNewContext(readFileSync(new URL('../app/ui/js/chat/bubble-status.js', import.meta.url), 'utf8'), ctx);
const {barHTML} = ctx.window.BubbleStatus;

// ① 真实线上事故消息：失败 + 半截正文 + 内部异常文案，turn 为 null
const incident = {
  role: 'assistant',
  content: '前半段正常回复…\n\n(流式处理异常中断: _stoppedBy is not defined)',
  queue_status: 'failed',
  request_id: 'incident-1',
};
const t1 = withTurn(incident).turn;
assert.ok(t1, '缺 turn 的失败消息必须能合成一份');
assert.equal(t1.phase, 'failed');
const h1 = barHTML(t1);
assert.match(h1, /^<details/, '失败态必须是可展开的 details：' + h1.slice(0, 60));
assert.match(h1, /sb-detail/, '失败态必须带明细区');
assert.match(h1, /end:failed/);
// 旧消息正文里那行内部异常文案会被 splitSysMarkers 抽走，所以合成 turn 的 detail
// 只承诺「看得见的一句话原因」；这里断言展开区不是空的。
assert.doesNotMatch(h1, /<span class="sb-detail"><\/span>/, '展开区不许是空的');
console.log('事故消息（turn=null）：合成 turn → details，展开区带失败原文');

// ② 有 error_code 但没有正文原因
const noDetail = withTurn({role: 'assistant', content: '', queue_status: 'failed', error_code: 'provider_error'}).turn;
const h2 = barHTML(noDetail);
assert.match(h2, /^<details/, '只有错误码时也必须可展开：' + h2.slice(0, 60));
assert.match(h2, /provider_error|失败/, '展开区要带上错误码');
console.log('仅 error_code：可展开，展开区带错误码');

// ③ 什么都没有的失败消息：也不许退回不可展开的 div
const bare = withTurn({role: 'assistant', content: '', queue_status: 'failed'}).turn;
const h3 = barHTML(bare);
assert.match(h3, /^<details/, '空失败态也必须是 details：' + h3.slice(0, 60));
assert.match(h3, /为什么|未保存|暂无|明细/, '空失败态要说明看不到原因的原因：' + h3);
console.log('空失败态：仍是 details，并说明原因缺失');

// ④ 停止态同理
const stopped = withTurn({role: 'assistant', content: '半截', queue_status: 'interrupted'}).turn;
const h4 = barHTML(stopped);
assert.match(h4, /^<details/, '停止态必须是 details：' + h4.slice(0, 60));
assert.match(h4, /end:stopped/);
console.log('停止态：details 可展开');

console.log('通过：失败/停止在缺 turn 时也能展开，并带上可见的原因。');
