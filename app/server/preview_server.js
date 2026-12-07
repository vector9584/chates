// preview_server.js — 单实例本地预览服务（2026-12-01）
//
// 需求（主人原话）：文件预览时如果是 HTML，能不能在这个面板右边开一个 127.0.0.1 这种的
// 预览服务，方便边改边看；工作区「文件」里给文件夹加一个「启动服务」按钮；无论点多少个，
// 只有一个实例用于预览；上面有可编辑地址栏、内嵌浏览器；右边能切代码状态和预览状态。
//
// 为什么不能沿用 /api/preview：monitor.js 对 /api/preview 返回的 HTML 强制加了
// CSP `sandbox; default-src 'none'`，页面里的 JS 和资源全被掐掉，只能看源码不能当网页跑。
// 所以这里单开一条 /pf/<token>/ 直出静态文件，不加沙箱头，让页面真的能跑起来。
//
// 单实例语义：再次「启动服务」只换目录、不换 token。已打开的 iframe 地址不变，
// 刷新就看到新目录的内容，不会在浏览器里堆出第二个预览实例。
import { existsSync, statSync, readFileSync, createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { join, extname, resolve as pathResolve, sep } from "node:path";
import { randomBytes } from "node:crypto";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".wasm": "application/wasm",
};

let current = null; // { token, dir, startedAt }

export function previewState() {
  return current ? { token: current.token, dir: current.dir, startedAt: current.startedAt } : null;
}

export function startPreview(dir) {
  if (!dir || typeof dir !== "string") throw new Error("缺少目录");
  const abs = pathResolve(dir);
  if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new Error(`目录不存在: ${dir}`);
  if (!current) current = { token: randomBytes(16).toString("hex"), dir: abs, startedAt: Date.now() };
  else {
    current.dir = abs;
    current.startedAt = Date.now();
  }
  return { token: current.token, dir: current.dir, url: `/pf/${current.token}/`, startedAt: current.startedAt };
}

export function stopPreview() {
  const token = current ? current.token : null;
  current = null;
  return token;
}

// Both the page and the authenticated editor resolve the same directory index.
export function previewTarget(pathname, expectedDir) {
  if (!current) return null;
  /* 2026-12-01（主人第 5 条）：NAS 走 /app/chates/ 门户前缀时，路径可能带着前缀进来。
     不再要求 pathname 以 /pf/ 开头，而是就地定位 "<任意前缀>/pf/<token>/"，再切出相对路径。
     token 不匹配（别的实例/旧地址）直接交回上游。 */
  const m = new RegExp("/pf/" + current.token + "/").exec(pathname);
  if (!m) return null;
  if (expectedDir !== undefined && expectedDir !== current.dir) return null;
  let rel = pathname.slice(m.index + m[0].length);
  try {
    rel = decodeURIComponent(rel);
  } catch {
    throw Object.assign(new Error("预览路径不正确"), {status: 400});
  }
  if (rel.includes('\\') || rel.includes('\0') || rel.split('/').some(part=>part.startsWith('.'))) {
    throw Object.assign(new Error("预览路径不正确"), {status: 403});
  }
  if (!rel || rel.endsWith("/")) rel += "index.html";
  const base = pathResolve(current.dir);
  const full = pathResolve(base, rel);
  if (!(full === base || full.startsWith(base + sep))) {
    throw Object.assign(new Error("预览路径越界"), {status: 403});
  }
  return existsSync(full) && statSync(full).isDirectory() ? join(full, "index.html") : full;
}

// 返回 Response 表示已处理；返回 null 表示不是预览路由，交回上游。
export async function servePreview(pathname) {
  try {
    const file = previewTarget(pathname);
    if (!file) return null;
    const st = statSync(file);
    if (!st.isFile()) return new Response('not found', {status: 404});
    /* 2026-12-01（主人第 6 条·内存）：以前一律 readFileSync 整份进内存再 new Response，
       视频/大图/几十 MB 的 HTML 一次就把 RSS 顶上去。>1MB 改成流式直出。 */
    const body = st.size > 1024 * 1024
      ? Readable.toWeb(createReadStream(file))
      : readFileSync(file);
    return new Response(body, {
      status: 200,
      headers: {
        "content-type": MIME[extname(file).toLowerCase()] || "application/octet-stream",
        // 边改边看：不留缓存，否则保存后刷新还是旧页面
        "cache-control": "no-store, must-revalidate",
        "content-length": String(st.size),
        /* 原实现这里塞了 "x-preview-root": 绝对路径 —— 路径里有中文（未命名文件夹）
           就撞上 HTTP header 只接受 ByteString 的硬限制，整条请求 500：
           "character at index 51 has a value of 26410"（26410 = 未）。前端没读这个头，删掉。 */
      },
    });
  } catch (e) {
    return new Response(e.status ? e.message : e.code === 'ENOENT' ? 'not found' : 'read error', {
      status: e.status || (e.code === 'ENOENT' ? 404 : 500), headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
}
