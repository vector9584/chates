// 跑：node --test server/tests/fallback-decision.test.mjs
// 或者 node server/tests/fallback-decision.test.mjs
import { decideSwitch, switchWhyText, isCancelled } from '../fallback-decision.js';
import assert from 'node:assert';

const cases = [
  // 工具跑完、没吐字、还有备选 → 必须切（2026-12-02 之前这里可能被「工具仍在执行」挡住）
  { in: { hasMore: true, providerRejected: false, cancelled: false, realReply: false, toolsRunning: false }, out: { switch: true, why: 'switched' } },
  // 工具还在跑 → 不切
  { in: { hasMore: true, providerRejected: false, cancelled: false, realReply: false, toolsRunning: true }, out: { switch: false, why: 'tools_running' } },
  // 已吐出可见文字 → 不切（换路整段重写）
  { in: { hasMore: true, providerRejected: false, cancelled: false, realReply: true, toolsRunning: false }, out: { switch: false, why: 'real_reply' } },
  // 取消优先于一切（即使还有备选、没文字）
  { in: { hasMore: true, providerRejected: false, cancelled: true, realReply: false, toolsRunning: true }, out: { switch: false, why: 'cancelled' } },
  // 供应商拒绝优先于取消
  { in: { hasMore: true, providerRejected: true, cancelled: true, realReply: false, toolsRunning: false }, out: { switch: false, why: 'rejected' } },
  // 没有下一路
  { in: { hasMore: false, providerRejected: false, cancelled: false, realReply: false, toolsRunning: false }, out: { switch: false, why: 'no_more' } },
];

let n = 0;
for (const c of cases) {
  const got = decideSwitch(c.in);
  assert.deepStrictEqual(got, c.out, `case#${n} ${JSON.stringify(c.in)} → ${JSON.stringify(got)}`);
  assert.ok(typeof switchWhyText(got.why) === 'string' && switchWhyText(got.why).length > 2);
  n++;
}

// isCancelled：stopCtrl 与 execution 任一 abort 都算取消
assert.equal(isCancelled({ aborted: true }, null), true);
assert.equal(isCancelled({ aborted: false }, { aborted: true }), true);
assert.equal(isCancelled({ aborted: false }, null), false);
assert.equal(isCancelled(null, undefined), false);

console.log(`fallback-decision: ${n} decision cases + 4 cancel cases OK`);
