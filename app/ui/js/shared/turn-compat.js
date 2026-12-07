// Old kernels appended route metadata to the assistant text.
export function splitLegacyFallback(text) {
  let fallback;
  const clean = text.replace(/^[ \t]*(?:🔄[ \t]*)?本轮已降级到[ \t]*(\S[^\r\n]*?)[ \t]*（([^）\r\n]*)）[ \t]*\r?$/gm,
    (_, model, provider) => {
      fallback = {model: model.trim(), provider: provider.trim()};
      return '';
    });
  return {text: clean, fallback};
}

export function withReportedFallback(turn, fallback) {
  if (!turn || !fallback || turn.reportedFallback || turn.attempts?.some(a => a.status !== 'historical' && (a.route?.startsWith?.('kernel:') || a.name === fallback.model))) return turn;
  return {...turn, reportedFallback: fallback};
}

// Read projection only. Never rewrite the transcript to invent old attempts.
export function withTurn(message) {
  if (message.role !== 'assistant') return message;
  const text = typeof message.content === 'string' ? message.content : Array.isArray(message.content)
    ? message.content.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n') : '';
  const {fallback} = splitLegacyFallback(text);
  if (message.turn) {
    const turn = withReportedFallback(message.turn, fallback);
    return turn === message.turn ? message : {...message, turn};
  }
  const marker = text.match(/⟦链路:([^⟧]+)⟧\s*$/);
  const chain = Array.isArray(message.chain) && message.chain.length ? message.chain :
    (marker ? marker[1].split(';').map(s => { const [n,...rest] = s.split('='); return {n,r:rest.join('=')}; }) : []);
  const route = message.degraded?.label || fallback?.model;
  const status = message.queue_status;
  const stopped = ['cancelled','interrupted'].includes(status) || (!status && /[（(](?:执行已中断|已中断|已停止|这条回复在生成过程中被打断)/.test(text));
  const phase = stopped ? 'stopped' : status === 'failed' || message.error_code ? 'failed' : message._streaming ? 'running' : status === 'done' ? 'done' : 'unknown';
  if (!status && !message._streaming && !message.duration_ms && !route && !chain.length && !stopped && !message.error_code && !message.error_detail) return message;
  const attempts = chain.filter(x => x?.n).map(x => ({name:x.n, status:'historical', reasons:x.r ? [String(x.r)] : []}));
  const notes = [message.error_detail || message.error_code];
  if (!fallback && route && !attempts.some(a => a.name === route)) notes.push('已记录换路至 ' + route);
  if (!chain.length && route) notes.push('旧消息未保存逐次尝试明细');
  if (stopped && !message.error_detail) notes.unshift(status === 'cancelled' ? '这一轮已取消' : '这一轮被中途停止');
  return {...message, turn:withReportedFallback({version:1, phase, attempts, reportedRoute:fallback ? '' : route || '', ms:message.duration_ms || 0, detail:notes.filter(Boolean).join('。')}, fallback)};
}

// Also expose the same read projection to the deferred classic chat scripts.
if (typeof window !== 'undefined') window.ChatesTurnCompat = {withTurn, splitLegacyFallback, withReportedFallback};
