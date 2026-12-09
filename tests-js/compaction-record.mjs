/* 2026-12-07（主人：「这个胶囊也不要了，放到你的记录里面去，写清楚用什么模型压缩的」）
 *
 * 锁四件事，全部跑真实代码，不抄副本（抄副本必假绿）：
 *  1. 正文里不再出现「📦 本会话已自动压缩」胶囊；
 *  2. 压缩标记落进 turn.compactions，带 provider / model / 压前 token；
 *  3. 状态条展开区真的把这行渲染出来 —— 调用真实 barHTML，断言 HTML 里有模型名；
 *  4. monitor 的 finalize 真的接了 _extractCompactions（源码调用链断言，
 *     防止「函数写了但没人调」这种看着绿其实断链的假绿）。
 *
 * 变异判据（每条都实测过会变红）：
 *  · _stripSysNotes 不摘标记      → 用例 1 红
 *  · finalize 不调 _extractCompactions → 用例 2b 红
 *  · barHTML 不读 turn.compactions     → 用例 3 红
 */
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import assert from 'node:assert';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const MON = readFileSync(join(ROOT, 'app/server/monitor.js'), 'utf8');
const BS_SRC = readFileSync(join(ROOT, 'app/ui/js/chat/bubble-status.js'), 'utf8');

/* ── 从 monitor.js 切真实函数体求值 ───────────────────────────────── */
function sliceFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `源码里找不到 function ${name}`);
  let depth = 0, i = src.indexOf('{', start);
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  return src.slice(start, i);
}
const helperSrc = [
  sliceFn(MON, '_extractCompactions'),
  sliceFn(MON, '_stripSysNotes'),
  sliceFn(MON, '_hasRealReply'),
  sliceFn(MON, '_visibleDelta'),
  MON.match(/const SYS_NOTE_RE = .*?;/s)?.[0] || '',
  MON.match(/const COMPACTION_MARK_RE = .*?;/s)?.[0] || '',
  MON.match(/const _COMPACTION_OPEN_RE = .*?;/s)?.[0] || '',
].join('\n');
const {_extractCompactions, _stripSysNotes, _hasRealReply, _visibleDelta} =
  new Function(`${helperSrc}; return {_extractCompactions,_stripSysNotes,_hasRealReply,_visibleDelta};`)();

const mark = '<!--hermes-compaction {"provider":"deepseek","model":"deepseek-v4.1-flash","beforeTokens":45200,"contextLimit":200000,"durationMs":8200,"why":"会话消息数超限自动触发"}-->';
const reply = '好的，我把这件事做完了。\n\n' + mark + '\n\n';

/* ── 用例 1：正文无胶囊 ──────────────────────────────────────────── */
assert.ok(!_hasRealReply(mark), '只有压缩标记不算「真回复」（否则不换路，重演 456 秒空回复）');
assert.ok(_hasRealReply(reply), '正文真话仍算真回复');
assert.strictEqual(_stripSysNotes(reply), '好的，我把这件事做完了。', '正文必须只剩真话');
const legacy = '正文内容。\n\n> 📦 **本会话已自动压缩**（更早对话已归档为摘要，可继续对话）\n\n';
assert.strictEqual(_stripSysNotes(legacy), '正文内容。', '旧格式提示也要剥干净');

/* ── 用例 2：记录里带模型 ────────────────────────────────────────── */
const rows = _extractCompactions(reply);
assert.strictEqual(rows.length, 1, '必须摘出 1 条压缩记录');
assert.strictEqual(rows[0].model, 'deepseek-v4.1-flash', '记录里要写清用什么模型压的');
assert.strictEqual(rows[0].provider, 'deepseek', '记录里要写清 provider');
assert.strictEqual(rows[0].beforeTokens, 45200, '记录里要有压前 token');
assert.strictEqual(rows[0].why, '会话消息数超限自动触发', '记录里要写清为什么触发');
assert.strictEqual(_extractCompactions('正<!--hermes-compaction {oops}-->').length, 1, '坏标记也要留账');

/* ── 用例 2b：finalize 真接了这条链（防「函数写了没人调」）───────── */
assert.ok(/const _compactions = _extractCompactions\(content\);/.test(MON),
  'finalize 必须调 _extractCompactions，否则压缩账永远写不进会话');
assert.ok(/target\.turn\.compactions|turn\.compactions = /.test(MON),
  'turn.compactions 必须落进消息对象');

/* ── 用例 3：真跑 barHTML，断言展开区里有模型名 ──────────────────── */
const sandbox = {window: {}, document: undefined, console};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(BS_SRC, sandbox);
const BubbleStatus = sandbox.BubbleStatus;
assert.ok(BubbleStatus && typeof BubbleStatus.barHTML === 'function', 'barHTML 可用');

const turn = {
  version: 1, id: 's:1:x', startedAt: Date.now() - 9000, phase: 'done', ms: 9000,
  attempts: [{name: '8YES · gpt特惠分组', route: '0', status: 'received', reasons: []}],
  compactions: [{at: Date.now(), provider: 'deepseek', model: 'deepseek-v4.1-flash',
    beforeTokens: 45200, contextLimit: 200000, durationMs: 8200, why: '会话消息数超限自动触发'},
    {at: Date.now(), durationMs: 1500}],
};
const html = BubbleStatus.barHTML(turn, null);
assert.ok(/<details/.test(html), '完成态必须可展开');
assert.deepStrictEqual([...html.matchAll(/class="sb-hop-n">(第\d+次上下文压缩)<\/span>/g)].map(m => m[1]),
  ['第1次上下文压缩', '第2次上下文压缩'], '同轮压缩逐条编号，编号放入标题');
assert.ok(/未记录模型/.test(html), '旧记录缺模型时不要猜');
assert.ok(/deepseek-v4\.1-flash/.test(html), '展开区必须写明用什么模型压缩的');
assert.ok(/45\.2k/.test(html), '展开区要显示压前 token（k 缩写）');
assert.ok(/8\.2s/.test(html), '展开区要有压缩耗时');
assert.ok(/会话消息数超限自动触发/.test(html), '展开区要写清触发原因');
/* 反向：压缩信息不许出现在可见的那一行（summary 之前的胶囊区） */
const summary = html.slice(0, html.indexOf('<span class="sb-detail"'));
assert.ok(!/压缩/.test(summary), '胶囊区不许有「压缩」字样 —— 主人明确说这个胶囊不要了');

/* ── 用例 4：流式过程中标记不外泄 ────────────────────────────────── */
assert.strictEqual(_visibleDelta('', '<!--hermes-comp'), '', '未闭合标记不许外泄');
assert.strictEqual(_visibleDelta('正文', '<!--hermes-compaction {"a":1}-->继续'), '继续', '闭合后要摘掉');

console.log('✅ 压缩改账：正文无胶囊 / turn.compactions 带模型 / 真实 barHTML 渲染出模型名');
