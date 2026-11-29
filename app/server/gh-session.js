// gh-session.js —— GitHub 登录会话（加密 cookie）
//
// 为什么单独成模块：这个 cookie 原本定义在 custom_routes.js 里，但
// 「保存头像后自动同步」的钩子挂在 panel-workspace.js 上，两边都要读它。
// 复制一份解密逻辑迟早会漂（改一处忘另一处），所以抽出来共用。
//
// 设计：cookie 里放 AES-256-GCM 加密后的 {login,name,avatar,token,scope}，
// 密钥由 .env 的 GITHUB_OAUTH_CLIENT_SECRET 派生 —— 换 secret 会使所有会话失效，
// 这正好符合「secret 泄露就该重新授权」的直觉。
// 为什么不用服务器内存 Map：monitor 会重启（升级/守护），内存一清用户就掉登录；
// 而 cookie 方案重启后仍有效，且不需要额外落盘一个会话表。
// token 不进 localStorage、不出现在 URL、不写日志。

import { readFileSync, writeFileSync } from "node:fs";
import { createHash, createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const GH_COOKIE = "chates_gh";

export function cookieValue(req, name) {
  const c = req.headers.get("cookie") || "";
  const m = c.match(new RegExp("(?:^|;\\s*)" + name + "=([^;]*)"));
  return m ? m[1] : "";
}

export function ghKey(dataDir) {
  let secret = "";
  try {
    const t = readFileSync(`${dataDir}/.env`, "utf8");
    const m = t.match(/^GITHUB_OAUTH_CLIENT_SECRET\s*=\s*(.+)$/m);
    secret = m ? m[1].trim().replace(/^["']|["']$/g, "") : "";
  } catch { /* 没有 .env 就是公开包/裸装，走下面的本地密钥 */ }
  if (secret) return createHash("sha256").update("chates-gh-session-v1:" + secret).digest();

  /* 公开包（exe/fpk 分发版）不带 GITHUB_OAUTH_CLIENT_SECRET —— 那是服务端机密，
     绝不能进安装包。但登录会话的加密密钥必须有，否则 ghSession.issue() 直接返回
     空 cookie，用户填了 token 也登录不上（2026-11-29 主人实测「登录完全没有做」）。
     所以：没有 secret 时用本机随机密钥文件，首次使用时生成、0600 权限、只在本机。 */
  try {
    const p = `${dataDir}/.gh-session-key`;
    let k = "";
    try { k = readFileSync(p, "utf8").trim(); } catch { /* 首次 */ }
    if (!/^[0-9a-f]{64}$/i.test(k)) {
      k = randomBytes(32).toString("hex");
      writeFileSync(p, k + "\n", { mode: 0o600 });
    }
    return createHash("sha256").update("chates-gh-session-v1:" + k).digest();
  } catch {
    return null;
  }
}

/**
 * 建一个绑定 dataDir 的会话读写器。
 * 之所以是工厂而不是直接导出对象：密钥要从 dataDir/.env 读，
 * 而 dataDir 在不同模块里来源不同，交给调用方显式传入更不容易错。
 */
export function createGhSession(dataDir) {
  const key = () => ghKey(dataDir);

  return {
    issue(payload, req) {
      const k = key();
      if (!k) return `${GH_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`;
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", k, iv);
      const data = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      const val = Buffer.concat([iv, tag, data]).toString("base64url");
      const secure = (req.headers.get("origin") || "").startsWith("https:") ||
        req.headers.get("x-forwarded-proto") === "https";
      // 30 天；HttpOnly 防 XSS 取走 token；SameSite=Lax 兼容 OAuth 回调跳转
      return `${GH_COOKIE}=${val}; Path=/; Max-Age=${30 * 86400}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
    },

    read(req) {
      const k = key();
      if (!k) return null;
      const raw = cookieValue(req, GH_COOKIE);
      if (!raw) return null;
      try {
        const buf = Buffer.from(raw, "base64url");
        if (buf.length < 29) return null;
        const iv = buf.subarray(0, 12);
        const tag = buf.subarray(12, 28);
        const data = buf.subarray(28);
        const d = createDecipheriv("aes-256-gcm", k, iv);
        d.setAuthTag(tag);
        const out = Buffer.concat([d.update(data), d.final()]).toString("utf8");
        return JSON.parse(out);
      } catch {
        return null; // 伪造/密钥已换/损坏 → 当作未登录
      }
    },

    clear() {
      return `${GH_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`;
    },

    /** 是否已登录（且 token 非空） */
    tokenOf(req) {
      const s = this.read(req);
      return s && s.token ? s : null;
    },
  };
}
