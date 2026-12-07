const TERMINAL_TOOL_STATES = new Set([
  'done', 'completed', 'finish', 'finished', 'error', 'failed',
  'interrupted', 'cancelled', 'canceled',
]);

// 调用方可能把时间戳（数字）当 now 传进来 —— monitor.js 的 sweepZombieStreams
// 就传过 `{now}`，导致 message.ts = now() 抛 "now is not a function"（2026-11-12）。
// 这里统一归一化成函数，数字按固定时间戳处理，非法值退回 Date.now。
const toClock = now => {
  if (typeof now === 'function') return now;
  const fixed = Number(now);
  return Number.isFinite(fixed) ? () => fixed : Date.now;
};

/**
 * Finish a persisted assistant turn after its stream is interrupted.
 * Tool history is retained; only calls without a terminal state are marked
 * interrupted so a reload can show exactly what happened.
 */
function mergeTools(existing, incoming) {
  const merged = Array.isArray(existing) ? existing.map(tool => tool && {...tool}) : [];
  for (const tool of Array.isArray(incoming) ? incoming : []) {
    if (!tool) continue;
    const key = tool.toolCallId || tool.tool;
    const index = key ? merged.findIndex(item => item && (item.toolCallId || item.tool) === key) : -1;
    if (index < 0) merged.push({...tool});
    else {
      const previous = merged[index];
      // A queue checkpoint can be older than the transcript checkpoint. Never
      // downgrade a terminal transcript result back to a live tool, and do not
      // erase an existing result when the older checkpoint has no result.
      if (TERMINAL_TOOL_STATES.has(previous?.status) && !TERMINAL_TOOL_STATES.has(tool.status)) continue;
      const next = {...previous, ...tool};
      if (previous?.result && !tool.result) next.result = previous.result;
      merged[index] = next;
    }
  }
  return merged;
}

export function interruptAssistantMessage(message, {now = Date.now, phrase = '（这条回复在生成过程中被打断，内容不完整）', tools, degraded} = {}) {
  if (!message || message.role !== 'assistant') return false;
  now = toClock(now);
  if (Array.isArray(tools) && tools.length) message.tools = mergeTools(message.tools, tools);
  if (Array.isArray(message.tools)) {
    message.tools = message.tools.map(tool => {
      if (!tool || TERMINAL_TOOL_STATES.has(tool.status)) return tool;
      return {...tool, status: 'interrupted', running: false};
    });
  }
  delete message._streaming;
  delete message._streamId;
  message.queue_status = 'interrupted';
  /* 2026-12-06（主人：「停止后连状态胶囊都没有了」）：
     降级事实由调用方传进来。以前这个函数只写 queue_status，完全不碰 degraded，
     于是「主模型挂了、已经切到备选、答到一半被点停止」这一轮，刷新后既没有
     回复也没有胶囊。传 null 就把字段清掉，避免上一轮的胶囊粘到这一轮。 */
  if (degraded && degraded.label) message.degraded = degraded;
  else delete message.degraded;
  message.ts = now();
  if (message.turn) {
    message.turn = {...message.turn, phase:'stopped', detail:message.turn.detail || phrase,
      ms:message.turn.ms ?? Math.max(0,message.ts - (message.turn.startedAt || message.ts))};
    message.duration_ms = message.turn.ms;
  }
  const text = String(message.content || '').trim();
  if (!text || text === '开始处理…' || text === '开始处理...') {
    message.content = phrase;
  } else if (!/被打断|已中断/.test(text)) {
    message.content = text + '\n\n> *' + phrase + '*';
  }
  return true;
}

export function recoverInterruptedAssistantMessage(session, job, {now = Date.now, degraded = null} = {}) {
  if (!session || !Array.isArray(session.messages) || !job?.id) return null;
  now = toClock(now);
  let message = session.messages.find(item => item.role === 'assistant' && item.request_id === job.id);
  if (!message) {
    const userIndex = session.messages.findIndex(item => item.role === 'user' && item.request_id === job.id);
    if (userIndex < 0) return null;
    message = {role:'assistant', request_id:job.id, content:job.result?.reply || '', ts:now()};
    session.messages.splice(userIndex + 1, 0, message);
  } else if (job.result?.reply && (!message.content || message.content === '开始处理…' || message.content === '开始处理...')) {
    message.content = job.result.reply;
  }
  if (!message.turn && job.result?.turn) message.turn = structuredClone(job.result.turn);
  interruptAssistantMessage(message, {now, tools:job.result?.tools, degraded});
  return message;
}
