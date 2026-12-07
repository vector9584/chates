import {execFile} from 'node:child_process';
import {readPanelUsageAsync} from './panel-usage-extra.js';
import {join, dirname} from 'node:path';
import {existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, statSync} from 'node:fs';

/* 2026-12-05：用量页从「每次现算」改成「缓存 + 后台刷新」。
 *
 * 为什么必须缓存：冷启动时那条 GROUP BY date 要扫 80 万行消息（库 4.4 GB），
 * 实测 15 秒以上；热了 0.4 秒。前端等不住，页面就卡在「加载中…」——
 * 主人说的「不够直观」，很大一部分是根本等不到数字出来。
 *
 * 规则：
 *   · 有缓存就立刻返回，并在响应里带 cache_age 秒数，前端可以说「几分钟前的数」
 *   · 缓存超过 TTL（默认 120 秒）就在后台起一次刷新，不阻塞本次响应
 *   · 没有缓存（第一次、或缓存文件坏了）才同步算，给足 60 秒
 *   · 同时只允许一个刷新在跑：并发请求共用同一个 pending，不会把磁盘打死
 *   · 刷新失败保留旧缓存并记下错误，绝不把上一次的好数据冲成空
 */

const DEFAULT_TTL_MS = 120 * 1000;
const COLD_TIMEOUT_MS = 60 * 1000;

export function createUsageHandler({
  python, serverRoot, dataRoot, panelRoot = null,
  readExtra = readPanelUsageAsync, run = execFile,
  ttlMs = DEFAULT_TTL_MS,
  cachePath = panelRoot ? join(panelRoot, 'usage-cache.json') : null,
}) {
  let pending = null;      // 正在跑的那一次
  let memo = null;         // 内存里的最后一份好数据 {body, at}
  let lastError = '';      // 最近一次刷新失败的原因，附在响应里备查

  function cacheRead() {
    if (memo) return memo;
    if (!cachePath || !existsSync(cachePath)) return null;
    try {
      const raw = JSON.parse(readFileSync(cachePath, 'utf8'));
      if (!raw || !raw.body || !raw.body.usage || !raw.at) return null;
      memo = raw;
      return memo;
    } catch {
      return null;   // 坏了就当没有，下一轮重建
    }
  }

  function cacheWrite(entry) {
    memo = entry;
    if (!cachePath) return;
    try {
      /* 目录从 cachePath 推，不要用 panelRoot —— 两者只是碰巧同一个父目录。
         只传 cachePath、不传 panelRoot 时（测试、或将来换位置办），
         mkdirSync(null) 会抛错被下面 catch 吞掉，缓存静默不落盘。 */
      mkdirSync(dirname(cachePath), {recursive: true});
      const tmp = `${cachePath}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(entry), {mode: 0o600});
      renameSync(tmp, cachePath);       // 原子换：读的人不会看到写一半
    } catch (err) {
      lastError = `缓存落盘失败：${err && err.message || err}`;
    }
  }

  /* 真去算一次。成功返回 {body, at}，失败抛错。 */
  function compute() {
    return new Promise((resolve, reject) => {
      run(python, ['-B', join(serverRoot, 'panel-usage.py'), join(dataRoot, 'state.db')],
        {timeout: COLD_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024},
        async (error, stdout) => {
          try {
            const result = JSON.parse(stdout);
            if (!result.ok || error) throw new Error(result.error || '用量读取进程未完成');
            if (panelRoot) {
              try { result.usage.panel_requests = await readExtra(panelRoot); }
              catch { /* 附加统计读不到不影响主数据 */ }
            }
            resolve({body: result, at: Date.now()});
          } catch (failure) {
            reject(new Error(error?.killed ? '读取用量超时' : failure.message));
          }
        });
    });
  }

  /* 起一次刷新；已有在跑就复用，不叠加。 */
  function refresh() {
    if (pending) return pending;
    pending = compute()
      .then((entry) => { cacheWrite(entry); lastError = ''; return entry; })
      .catch((err) => { lastError = err.message || String(err); return null; })
      .finally(() => { pending = null; });
    return pending;
  }

  return async function handleUsage(req, path) {
    if (path !== '/api/usage' || req.method !== 'GET') return null;

    const cached = cacheRead();
    if (cached) {
      const age = Math.max(0, Math.round((Date.now() - cached.at) / 1000));
      if (age * 1000 >= ttlMs) refresh();          // 过期就在后台换，不等人
      const body = {...cached.body, cache_age: age, stale: age * 1000 >= ttlMs};
      if (lastError) body.cache_error = lastError;
      return json(body, 200);
    }

    // 没有缓存：第一次访问，只能等
    const entry = await refresh();
    if (!entry) {
      return json({ok: false, error: lastError || '读取用量失败'}, 503);
    }
    return json({...entry.body, cache_age: 0, stale: false}, 200);
  };
}

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}