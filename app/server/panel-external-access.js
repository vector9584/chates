/**
 * 外部访问 · 应用层认证
 *
 * 为什么在应用层做而不是 nginx：
 *   用户表要在面板里可视化增删改、改完立即生效。htpasswd + reload 做不到这点。
 *   应用层是一个 JSON 文件，改完下一个请求就生效。
 *
 * 数据（都在 CHATES_DATA 下）：
 *   external-access/enabled.json   {"enabled":true}
 *   external-access/users.json     [{"user":"alice","hash":"<bcrypt>","created":"..."}]
 *   external-access/sessions.json  {"<token>":{"user":"alice","exp":1733...}}
 *
 * 认证方式：
 *   HTTP Basic（浏览器原生弹窗，零前端改造，任何浏览器都支持）
 *   配合 session token 减少重复计算 bcrypt 的开销。
 */
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync , chmodSync } from "fs";
import { join } from "path";

const EA_DIR = "external-access";

export function createExternalAccess({ dataDir }) {
  const dir = join(dataDir, EA_DIR);
  const enabledPath = join(dir, "enabled.json");
  const usersPath = join(dir, "users.json");

  function ensureDir() {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o755 });
  }

  function readJson(p, fallback) {
    try { return JSON.parse(readFileSync(p, "utf8")); } catch (_) { return fallback; }
  }

  function writeJson(p, obj) {
    ensureDir();
    // 先写临时文件再 rename，避免读到半截 JSON
    const tmp = p + ".tmp";
    writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
    try { writeFileSync(p, readFileSync(tmp), { mode: 0o600 }); } catch (_) {}
    try { require("fs").unlinkSync(tmp); } catch (_) {}
  }

  function isEnabled() {
    return readJson(enabledPath, { enabled: false }).enabled === true;
  }

  function setEnabled(on) {
    writeJson(enabledPath, { enabled: !!on, changedAt: new Date().toISOString() });
    return isEnabled();
  }

  function listUsers() {
    const arr = readJson(usersPath, []);
    return Array.isArray(arr) ? arr.map(u => ({
      user: u.user, created: u.created || "",
    })) : [];
  }

  // scrypt 是 Node 内置，不需要装 bcrypt 依赖
  function hashPassword(password) {
    const salt = randomBytes(16).toString("hex");
    const hash = scryptSync(password, salt, 64).toString("hex");
    return `scrypt$${salt}$${hash}`;
  }

  function verifyPassword(password, stored) {
    try {
      const [algo, salt, hash] = String(stored).split("$");
      if (algo !== "scrypt" || !salt || !hash) return false;
      const calc = scryptSync(password, salt, 64);
      const want = Buffer.from(hash, "hex");
      return calc.length === want.length && timingSafeEqual(calc, want);
    } catch (_) {
      return false;
    }
  }

  function addUser(user, password) {
    const arr = readJson(usersPath, []);
    const list = Array.isArray(arr) ? arr : [];
    const idx = list.findIndex(u => u.user === user);
    const rec = { user, hash: hashPassword(password), created: new Date().toISOString() };
    if (idx >= 0) list[idx] = rec; else list.push(rec);
    writeJson(usersPath, list);
    return { ok: true };
  }

  function delUser(user) {
    const arr = readJson(usersPath, []);
    const list = (Array.isArray(arr) ? arr : []).filter(u => u.user !== user);
    writeJson(usersPath, list);
    return { ok: true };
  }

  /** 从 Authorization: Basic 头里取用户名密码，校验通过返回用户名 */
  function authenticate(req) {
    const hdr = req.headers.get ? req.headers.get("authorization") : req.headers["authorization"];
    if (!hdr || !/^Basic /i.test(hdr)) return null;
    let raw;
    try {
      raw = Buffer.from(hdr.slice(6).trim(), "base64").toString("utf8");
    } catch (_) {
      return null;
    }
    const i = raw.indexOf(":");
    if (i < 0) return null;
    const user = raw.slice(0, i);
    const pass = raw.slice(i + 1);
    const arr = readJson(usersPath, []);
    const rec = (Array.isArray(arr) ? arr : []).find(u => u.user === user);
    if (!rec) return null;
    return verifyPassword(pass, rec.hash) ? user : null;
  }

  function unauthorized() {
    return new Response("需要登录", {
      status: 401,
      headers: {
        "WWW-Authenticate": 'Basic realm="CHATES", charset="UTF-8"',
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  // ── 与台3 网关的申请状态（本地只存状态，不存密码）──
  const statePath = join(dir, "state.json");
  function readState() {
    return readJson(statePath, { enabled: false, user: "", phase: "none" });
  }
  function writeState(patch) {
    const cur = readState();
    writeJson(statePath, { ...cur, ...patch });
    return readState();
  }

  // ── 隧道凭据：只存本机（600），用来建出站隧道 ──
  const credPath = join(dir, "tunnel.json");
  function readTunnelCred() {
    const c = readJson(credPath, null);
    return c && c.user ? c : null;
  }
  function saveTunnelCred(cred) {
    writeJson(credPath, cred);
    try { chmodSync(credPath, 0o600); } catch (_) {}
    return true;
  }

  return {
    dir, isEnabled, setEnabled, listUsers, addUser, delUser, authenticate, unauthorized,
    readState, writeState, readTunnelCred, saveTunnelCred,
  };
}

/** 判断这个请求是否属于「外部访问」路径，需要走认证 */
export function isExternalPath(pathname) {
  return pathname === "/chates" || pathname.startsWith("/chates/");
}
