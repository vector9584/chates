import {setTimeout as delay} from 'node:timers/promises';
import {TERMINAL} from './panel-queue.js';
import {safeId, stateError} from './panel-state.js';

const json = (body, status = 200) => new Response(JSON.stringify(body), {status,
  headers: {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}});

export function queueEvents(queue, id, signal) {
  const encoder = new TextEncoder();
  let cleanup = () => {};
  return new ReadableStream({
    start(controller) {
      let unsubscribe, timer, closed = false;
      cleanup = () => {
        if (closed) return;
        closed = true; clearInterval(timer); unsubscribe?.();
        signal?.removeEventListener('abort', cleanup);
        try { controller.close(); } catch {}
      };
      const send = event => {
        if (closed) return;
        try { controller.enqueue(encoder.encode('data: ' + JSON.stringify(event) + '\n\n')); }
        catch { cleanup(); return; }
        if (event.storage_error || event.done || (event.snapshot && TERMINAL.has(event.snapshot.status))) cleanup();
      };
      unsubscribe = queue.subscribe(id, send);
      // A completed snapshot can close synchronously during subscribe().
      if (closed) { unsubscribe(); return; }
      timer = setInterval(() => send({keepalive: true}), 15000);
      signal?.addEventListener('abort', cleanup, {once: true});
      if (signal?.aborted) cleanup();
    },
    cancel() { cleanup(); },
  });
}

export function createQueueHandler({queue, checkToken, sessionExists, capture = () => ({}), guard = () => null, noteReasoning = () => {}, forwardSteering}) {
  async function deliverSteering(sid, turnId, entry) {
    // The queue marks a job running before the gateway opens its turn mailbox.
    // Keep retrying the same message and turn ID so a fast follow-up is not lost.
    const deadline = performance.now() + 20000;
    do {
      const job = queue.jobs.get(turnId);
      if (!job || TERMINAL.has(job.status) || job.cancel_requested_at) return 410;
      if (job.status === 'running') {
        const status = await forwardSteering(sid, turnId, entry.id, entry.text);
        if (status !== 404) return status;
      }
      await delay(150);
    } while (performance.now() < deadline);
    return 408;
  }
  return async (req, path = new URL(req.url).pathname) => {
    if (!path.startsWith('/api/chat/queue')) return null;
    if (!checkToken(req)) return json({error: '请重新连接面板', code: 'unauthorized'}, 401);
    try {
      const url = new URL(req.url);
      if (path === '/api/chat/queue' && req.method === 'POST') {
        const body = await req.json();
        safeId(body.session_id); safeId(body.request_id);
        if (!sessionExists(body.session_id)) throw stateError('会话不存在', 404);
        if (body.plan !== undefined && (body.plan !== true || body.goal || body.delivery)) throw stateError('无效的规划请求');
        if (body.delivery !== undefined && (!['auto', 'steer'].includes(body.delivery) || body.goal)) throw stateError('无效的投递方式');
        if (body.goal !== undefined && (!body.goal || !['start', 'resume'].includes(body.goal.action)
            || (body.goal.action === 'start' && (typeof body.goal.text !== 'string'
                || !body.goal.text.trim() || Array.from(body.goal.text).length > 16000)))) {
          throw stateError('无效的长期目标');
        }
        const blocked = guard(body.message); if (blocked) return blocked;
        if (body.delivery && forwardSteering) {
          const sid = body.session_id, id = body.request_id;
          const plain = typeof body.message === 'string' ? body.message : body.message?.text;
          const receipt = queue.steeringReceipt(sid, id);
          if (receipt) {
            if (receipt.entry.text !== plain?.trim?.()) throw stateError('同一个发送编号对应了不同消息', 409);
            return json({ok: true, steered: true, steering: receipt.entry, turn_id: receipt.job.id}, receipt.entry.status === 'pending' ? 202 : 200);
          }
          const existing = queue.jobs.get(id);
          const turn = !existing && queue.steeringTurn(sid);
          if (turn && !turn.payload.plan) {
            const attachments = body.message?.images?.length || body.message?.files?.length;
            if (typeof plain !== 'string' || !plain.trim() || plain.length > 16000 || attachments) {
              throw stateError('本轮补充限 16000 字纯文本。附件或长文请用 /queue。', 422);
            }
            const entry = {id, text: plain.trim(), status: 'pending', at: Date.now()};
            queue.recordSteering(turn.id, entry);
            const status = await deliverSteering(sid, turn.id, entry);
            if (status !== 202) {
              queue.recordSteering(turn.id, {...entry, status: 'undelivered'});
            }
            const steering = queue.steeringReceipt(sid, id).entry;
            return json({ok: true, steered: true, steering, turn_id: turn.id}, status === 202 ? 202 : 200);
          }
          if (body.delivery === 'steer' || (turn && turn.payload.plan)) throw stateError('当前没有可接收补充的回合，请用 /queue 排队。', 409);
        }
        /* 思考强度（2026-11-21 修）：面板默认就发这条 queue 接口，档位全靠这一步
           写进 monitor 的 Map；漏了它后台日志一律 reason=-，用量页也就全哑。
           放在 enqueue 之前 —— 任务可能立刻被 worker 取走执行。 */
        noteReasoning(body.session_id, body.model_options);
        const result = queue.enqueue(body, capture(body));
        return json({ok: true, ...result}, result.duplicate ? 200 : 202);
      }
      if (path === '/api/chat/queue' && req.method === 'GET') {
        return json({jobs: queue.list(url.searchParams.get('session_id'), {
          all: url.searchParams.get('all') === '1',
          limit: Math.max(1, Number(url.searchParams.get('limit')) || 50),
          before: Number(url.searchParams.get('before')) || Infinity,
        }), storage_ok: !queue.fault});
      }
      const match = path.match(/^\/api\/chat\/queue\/([a-zA-Z0-9_-]+)(?:\/(events|cancel|resolve))?$/);
      if (!match) throw stateError('没有这个队列操作', 404);
      const [, id, action] = match;
      if (!action && req.method === 'GET') return json(queue.get(id, true));
      if (action === 'events' && req.method === 'GET') {
        queue.get(id);
        return new Response(queueEvents(queue, id, req.signal), {headers: {
          'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
          'X-Accel-Buffering': 'no', 'Connection': 'keep-alive',
        }});
      }
      if (action === 'cancel' && req.method === 'POST') return json({ok: true, job: queue.cancel(id)});
      if (action === 'resolve' && req.method === 'POST') return json({ok: true, job: queue.resolve(id)});
      throw stateError('不支持这个操作', 405);
    } catch (e) {
      return json({error: e.message || '队列操作失败', code: e.code}, e.status || 500);
    }
  };
}
