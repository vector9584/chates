/**
 * 出站隧道：面板自己连出去，用户零配置
 *
 * 流程：
 *   用户在面板填用户名密码 → 提交申请
 *   管理员审批通过（分配 72xx 端口）→ 面板用自己的账号密码建隧道
 *   隧道建立后，已配置的网关将访客流量转发给本机面板。
 *
 * 协议（与台3 /opt/gateway/tunnel_server.py 对应）：
 *   帧 = [1B type][4B id][4B len][payload]
 *   0 HELLO  客户端→服务端 {"user","password","localPort"}
 *   1 OPEN   服务端→客户端 让客户端连本机 localPort
 *   2 WELCOME服务端→客户端 {"port"}
 *   3 DATA   双向
 *   4 CLOSE  双向
 *   5 ERROR  服务端→客户端 {"error"}
 */
import net from "net";

const RETRY_MIN = 3000;
const RETRY_MAX = 60000;

function frame(type, id, payload) {
  const p = payload || Buffer.alloc(0);
  const buf = Buffer.alloc(9 + p.length);
  buf.writeUInt8(type, 0);
  buf.writeUInt32BE(id >>> 0, 1);
  buf.writeUInt32BE(p.length, 5);
  p.copy(buf, 9);
  return buf;
}

/**
 * @param {{user:string, password:string, host:string, port:number, localPort:number, log:Function, onChange:Function}} opts
 */
export function createTunnel(opts) {
  const { user, password, host, port, localPort, log } = opts;
  let socket = null, buf = Buffer.alloc(0);
  let retry = RETRY_MIN, timer = null, closed = true;
  const streams = new Map();

  function status(state, extra) {
    if (opts.onChange) { try { opts.onChange({ state, ...(extra || {}) }); } catch (_) {} }
  }

  function send(type, id, payload) {
    if (!socket || socket.destroyed) return false;
    try { socket.write(frame(type, id, payload)); return true; } catch (_) { return false; }
  }

  function onFrame(type, id, payload) {
    if (type === 1) {                          // OPEN
      const s = net.connect(localPort, "127.0.0.1");
      streams.set(id, s);
      s.on("data", (d) => send(3, id, d));
      s.on("end", () => { send(4, id); streams.delete(id); });
      s.on("close", () => streams.delete(id));
      s.on("error", () => { send(4, id); streams.delete(id); });
    } else if (type === 3) {                   // DATA
      const s = streams.get(id);
      if (s && !s.destroyed) s.write(payload);
    } else if (type === 4) {                   // CLOSE
      const s = streams.get(id);
      if (s) { s.destroy(); streams.delete(id); }
    } else if (type === 2) {                   // WELCOME
      let info = {};
      try { info = JSON.parse(payload.toString("utf8") || "{}"); } catch (_) {}
      retry = RETRY_MIN;
      log("隧道已建立，公网端口 " + (info.port || "?"));
      status("up", info);
    } else if (type === 5) {                   // ERROR
      let info = {};
      try { info = JSON.parse(payload.toString("utf8") || "{}"); } catch (_) {}
      log("隧道被拒绝：" + (info.error || "未知"));
      status("denied", info);
      closed = true;
      try { socket.destroy(); } catch (_) {}
    }
  }

  function connect() {
    if (closed) return;
    socket = net.connect(port, host);
    socket.setNoDelay(true);
    socket.on("connect", () => {
      buf = Buffer.alloc(0);
      const hello = Buffer.from(JSON.stringify({ user, password, localPort }), "utf8");
      socket.write(frame(0, 0, hello));
      status("connecting");
    });
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 9) {
        const type = buf.readUInt8(0);
        const id = buf.readUInt32BE(1);
        const len = buf.readUInt32BE(5);
        if (buf.length < 9 + len) break;
        const payload = buf.subarray(9, 9 + len);
        buf = buf.subarray(9 + len);
        try { onFrame(type, id, payload); } catch (e) { log("帧处理失败: " + e.message); }
      }
    });
    socket.on("error", (e) => log("隧道错误: " + e.message));
    socket.on("close", () => {
      for (const s of streams.values()) { try { s.destroy(); } catch (_) {} }
      streams.clear();
      status("down");
      if (closed) return;
      timer = setTimeout(connect, retry);
      retry = Math.min(retry * 2, RETRY_MAX);
    });
  }

  return {
    start() {
      if (!closed || !host || !Number.isInteger(port) || port < 1 || port > 65535) return;
      closed = false;
      retry = RETRY_MIN;
      connect();
    },
    stop() {
      closed = true;
      if (timer) clearTimeout(timer);
      for (const s of streams.values()) { try { s.destroy(); } catch (_) {} }
      streams.clear();
      if (socket) { try { socket.destroy(); } catch (_) {} }
      status("down");
    },
    isRunning: () => !closed,
  };
}
