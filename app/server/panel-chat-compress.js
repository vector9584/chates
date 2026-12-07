import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { atomicWriteJSON, safeId } from './panel-state.js';
import { pythonPath } from './python-runtime.js';

const QUOTE_TTL = 5 * 60 * 1000;
const response = (status, json) => ({ status, json });
const failure = (status, error) => response(status, { ok: false, error });

// The worker only plans and summarizes. The panel owns the revision check and
// session commit, in the same event loop as the other panel session writers.
export function createChatCompress({ sessionsDir, dataDir, serverDir, getHome = () => dataDir, blocked, active = blocked, commit, log, worker }) {
  const jobs = new Map();
  const quotes = new Map();
  const root = join(dirname(sessionsDir), 'compressed');
  const source = sid => join(sessionsDir, `${sid}.json`);
  const stateFile = sid => join(root, sid, 'task.json');
  const revision = raw => createHash('sha256').update(raw).digest('hex');
  const run = worker || ((args, snapshot, progress, timeout) => new Promise((resolve, reject) => {
    const child = execFile(pythonPath(), [join(serverDir, 'panel-chat-compress.py'), ...args], {
      timeout, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, HERMES_HOME: getHome(), PYTHONIOENCODING: 'utf-8' },
    }, (err, stdout) => {
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new Error(err?.killed ? '压缩任务超时' : '摘要进程未返回有效结果')); }
    });
    createInterface({ input: child.stderr }).on('line', line => {
      if (!line.startsWith('progress:')) return;
      try { progress(JSON.parse(line.slice(9))); }
      catch (e) { log?.(`[compress] progress: ${e.message}`); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(snapshot);
  }));

  function state(sid) {
    if (jobs.has(sid)) return jobs.get(sid);
    try {
      const task = JSON.parse(readFileSync(stateFile(sid), 'utf8'));
      if (task.status !== 'running') return task;
      const session = JSON.parse(readFileSync(source(sid), 'utf8'));
      if (session.compression?.task_id === task.id) {
        return { ...task, status: 'done', stage: 'committed', result: session.compression };
      }
      return { ...task, status: 'error', error: '服务重启中断了压缩任务' };
    } catch { return null; }
  }

  function persist(sid, task) {
    mkdirSync(dirname(stateFile(sid)), { recursive: true, mode: 0o700 });
    atomicWriteJSON(stateFile(sid), task);
  }

  async function execute(sid, snapshot, quote, task) {
    try {
      const result = await run([...quote.args, '--execute', '--policy', quote.policy], snapshot, event => {
        Object.assign(task, event);
        // The running receipt was persisted at acceptance. Progress is live.
      }, 360_000);
      if (!result.ok) throw new Error(result.error);
      if (active(sid) || revision(readFileSync(source(sid))) !== quote.revision) {
        throw new Error('会话在压缩期间发生变化。摘要未应用，请重新预览');
      }
      task.result = commit(sid, JSON.parse(snapshot), result, task.id);
      task.status = 'done';
      task.stage = 'committed';
    } catch (e) {
      task.status = 'error';
      task.error = e.message;
    } finally {
      task.finished_at = Date.now();
      try { persist(sid, task); }
      catch (e) { log?.(`[compress] task receipt: ${e.message}`); }
      jobs.delete(sid);
    }
  }

  async function handle(body) {
    const sid = String(body?.session_id || '').trim();
    try { safeId(sid); } catch { return failure(400, '会话 ID 不合法'); }
    if (body.action === 'status') return response(200, { ok: true, task: state(sid) });
    let snapshot;
    try { snapshot = readFileSync(source(sid)); }
    catch { return failure(404, '活动会话不存在'); }
    if (jobs.has(sid)) return failure(409, '会话正在压缩');
    const now = Date.now();
    for (const [id, quote] of quotes) if (quote.expires < now) quotes.delete(id);
    if (body.preview === true) {
      const keep = Math.min(2000, Math.max(0, Math.trunc(Number(body.keep_last) || 0)));
      const args = ['--keep-last', String(keep), '--focus', String(body.focus || '').slice(0, 500)];
      try {
        const result = await run(args, snapshot, () => {}, 30_000);
        if (!result.ok) return response(422, result);
        const id = randomUUID();
        if (quotes.size >= 256) quotes.delete(quotes.keys().next().value);
        quotes.set(id, { sid, args, policy: result.policy, revision: revision(snapshot), expires: now + QUOTE_TTL });
        const { policy, ...preview } = result;
        return response(200, { ...preview, quote_id: id, blocked: blocked(sid) });
      } catch (e) { return failure(502, e.message); }
    }
    if (blocked(sid)) return failure(409, '会话正在回复或有排队消息');
    const quote = quotes.get(body.quote_id);
    if (!quote || quote.sid !== sid || quote.revision !== revision(snapshot)) {
      return failure(409, '压缩预览已过期或会话已变化，请重新预览');
    }
    const task = { id: randomUUID(), status: 'running', stage: 'starting', started_at: now };
    try { persist(sid, task); }
    catch { return failure(500, '无法保存压缩任务'); }
    quotes.delete(body.quote_id);
    jobs.set(sid, task);
    void execute(sid, snapshot, quote, task);
    return response(202, { ok: true, task: { ...task } });
  }

  return { handle, isRunning: sid => jobs.has(sid), busy: () => jobs.size > 0 };
}
