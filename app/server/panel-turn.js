/** @typedef {{name: string, route: string, status: 'requested' | 'received', reasons: string[]}} TurnAttempt */
/** @typedef {{version: number, id: string, startedAt: number, phase: string, attempts: TurnAttempt[], ms?: number, detail?: string, compactions: object[]}} Turn */

/** One row per request; repeated observations update the same attempt.
 * @param {string} id
 * @param {(turn: Turn) => void} publish
 */
export function createTurnLedger(id, publish, startedAt = Date.now()) {
  /** @type {Turn} */
  const turn = {version: 1, id, startedAt, phase: 'running', attempts: [], compactions: []};
  /** @type {TurnAttempt | undefined} */
  let current;
  function changed() { publish(structuredClone(turn)); }
  function start(name, route = name) {
    if (turn.phase !== 'running') return;
    current = {name: String(name || '模型'), route: String(route ?? name ?? ''), status: 'requested', reasons: []};
    turn.attempts.push(current);
    changed();
  }
  function problem(reason) {
    if (turn.phase !== 'running' || !current || !reason) return;
    const text = String(reason).trim();
    if (!text || current.reasons.includes(text)) return;
    current.reasons.push(text);
    changed();
  }
  function received() {
    if (turn.phase !== 'running' || !current || current.status !== 'requested') return;
    current.status = 'received';
    changed();
  }
  // A compression result is a turn event, never assistant output.
  function compact(info) {
    const clean = value => typeof value === 'string' ? value.trim().slice(0, 240) : '';
    const id = clean(info?.id);
    if (turn.phase !== 'running' || !id || turn.compactions.some(row => row.id === id)) return;
    const row = {id, at: Date.now()};
    for (const k of ['provider', 'model', 'why', 'status', 'storage', 'method', 'failureClass']) {
      const value = clean(info[k]);
      if (value) row[k] = value;
    }
    for (const k of ['beforeTokens', 'afterTokens', 'threshold', 'contextLimit', 'durationMs', 'summaryMs']) {
      const value = info[k];
      if (Number.isFinite(value) && value >= 0) row[k] = Math.round(value);
    }
    if (Array.isArray(info.routes)) row.routes = info.routes.slice(0, 16)
      .map(route => ({provider:clean(route?.provider), model:clean(route?.model)}))
      .filter(route => route.provider || route.model);
    if (info.fallback === true) row.fallback = true;
    turn.compactions.push(row);
    changed();
  }
  function finish(status, detail) {
    if (turn.phase !== 'running') return turn;
    turn.phase = ({interrupted: 'stopped', cancelled: 'stopped'})[status] || status;
    turn.ms = Math.max(0, Date.now() - startedAt);
    if (detail) turn.detail = String(detail);
    changed();
    return turn;
  }
  return {turn, start, problem, received, compact, finish};
}

export {withTurn} from '../ui/js/shared/turn-compat.js';
