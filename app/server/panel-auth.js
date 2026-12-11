import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {appendFileSync,statSync,renameSync,readFileSync} from 'node:fs';
import {StateFile,stateError} from './panel-state.js';

const COOKIE='hermes_panel_device';
const hash=value=>createHash('sha256').update(value).digest('hex');
const same=(a,b)=>{if(typeof a!=='string'||typeof b!=='string'||a.length!==b.length)return false;const left=Buffer.from(a),right=Buffer.from(b);return left.length===right.length&&timingSafeEqual(left,right);};
const safeMethods=new Set(['GET','HEAD','OPTIONS']);
const deviceTokenPattern = /^[A-Za-z0-9_-]{43}$/;

function readFnosGatewayPorts() {
 try {
  const {schema} = JSON.parse(readFileSync('/usr/trim/etc/network_gateway_setting.conf', 'utf8'));
  return {http: schema?.http?.port, https: schema?.https?.port};
 } catch {
  return {};
 }
}

function findDeviceByToken(devices, token) {
 if (!deviceTokenPattern.test(token)) return null;
 const tokenHash = hash(token);
 return devices.find(device => same(device.token_hash, tokenHash)) || null;
}

function isPublicAsset(req, path) {
 if (!['GET', 'HEAD'].includes(req.method)) return false;
 const pwaRoot = /^\/(?:manifest\.webmanifest|site\.webmanifest|favicon\.ico|sw\.js|apple-touch-icon[\w.\-]*\.png)$/.test(path);
 if (!pwaRoot && !/^\/(?:css|js|images|scripts)\//.test(path)) return false;
 try { return !decodeURIComponent(path).includes('..'); } catch { return false; }
}

// ── 鉴权取证日志 ──
// 401/403 全记（异常要留痕）；200 只在「首次见到这个设备/来源」时留一行——
// 前端每秒轮询 status/chat-queue/gateway-health/panel-runtime-status 四个接口，
// 逐条记会在请求路径上做同步写盘，实测 7 天灌到 14 MB / 44k 行，其中 97% 是正常流量。
const DEBUG_LOG=(process.env.TRIM_PKGVAR||'/vol1/@appdata/hermes-agent')+'/panel-auth-debug.log';
const DEBUG_LOG_MAX=5*1024*1024;
let debugLogSize=-1;
function rotateDebugLog(){
 try{
  if(debugLogSize<0){try{debugLogSize=statSync(DEBUG_LOG).size;}catch{debugLogSize=0;}}
  if(debugLogSize<DEBUG_LOG_MAX)return true;
  try{renameSync(DEBUG_LOG,DEBUG_LOG+'.1');}catch{}
  debugLogSize=0;
  return true;
 }catch{return true;}
}
// 200 去重：同一 note+来源只落一次，防止轮询把盘写满。
const seenOkNotes=new Set();
function dbgOk(req,context,note,id){
 try{
  const key=note+'|'+(id||(context&&context.remoteAddress)||'');
  if(seenOkNotes.has(key))return;
  if(seenOkNotes.size>200)seenOkNotes.clear();
  seenOkNotes.add(key);
  dbgAuth(req,context,200,note);
 }catch{}
}
function dbgAuth(req,context,code,note){
 if(!rotateDebugLog())return;
 try{
  const cookie=String(req.headers.get('cookie')||'');
  const line=JSON.stringify({t:new Date().toISOString(),code,note,m:req.method,
   path:new URL(req.url).pathname,unix:!!(context&&context.trustedUnix),remote:(context&&context.remoteAddress)||'',
   origin:req.headers.get('origin')||'',fs:req.headers.get('sec-fetch-site')||'',
   ck:cookie.includes(COOKIE),hdr:!!req.headers.get('x-monitor-token'),
   fh:req.headers.get('x-forwarded-host')||'',host:req.headers.get('host')||'',
   ua:String(req.headers.get('user-agent')||'').slice(0,70)});
  appendFileSync(DEBUG_LOG,line+'\n');debugLogSize+=Buffer.byteLength(line)+1;
 }catch{}
}
// 自动签发的设备名：以前一律写死「飞牛浏览器」，飞牛 App、各种浏览器、
// 局域网直连全都叫一个名，设备列表里几条一模一样，撤销时分不清哪台是自己的。
// 这里按 UA 认设备和系统，拼成「飞牛网关 · iPhone」这种能一眼认出的名字。
function deviceLabel(req,viaGateway){
 const ua=String((req&&req.headers&&req.headers.get('user-agent'))||'');
 const os=/iPhone|iPod/.test(ua)?'iPhone'
  :/iPad/.test(ua)?'iPad'
  :/Android/.test(ua)?'Android'
  :/Windows/.test(ua)?'Windows'
  :/Macintosh|Mac OS X/.test(ua)?'Mac'
  :/CrOS/.test(ua)?'Chromebook'
  :/Linux/.test(ua)?'Linux':'';
 // 飞牛 App 的 WebView 里带 FnOS/Flyfish 字样；飞牛自家浏览器同理
 const fnApp=/fnos|flyfish|feiniu/i.test(ua);
 const browser=fnApp?'飞牛'
  :/Edg\//.test(ua)?'Edge'
  :/OPR\/|Opera/.test(ua)?'Opera'
  :/Firefox\//.test(ua)?'Firefox'
  :/Chrome\/|CriOS/.test(ua)?'Chrome'
  :/Safari\//.test(ua)?'Safari':'浏览器';
 // 飞牛 App 自带身份，不论从网关还是局域网进来都叫它；普通浏览器才分通道
 const head=browser==='飞牛'?'飞牛 App':(viaGateway?'飞牛网关':'局域网');
 return [head,(browser!=='飞牛'&&browser!=='浏览器')?browser:'',os].filter(Boolean).join(' · ');
}

// 局域网/本机来源：没有飞牛网关签名也要能自助发设备，否则原生壳永远卡在 bootstrap 401。
function privateAddr(value){return !!value&&(/^10\./.test(value)||/^192\.168\./.test(value)||/^172\.(1[6-9]|2\d|3[01])\./.test(value)||/^f[cd][0-9a-f]{2}:/i.test(value));}
function localSource(context,req){
 const raw=String((context&&context.remoteAddress)||'').replace(/^::ffff:/,'');
 /* 2026-12-01 主人：「局域网不需要授权」，说了很多次。
    之前的判据只看 TCP 对端地址：127.0.0.1 一律不信（怕公网经 frp 隧道冒充内网）,
    结果是——他从局域网打开 <chates-relay-host>，隧道把对端变成 127.0.0.1，
    于是被当成外网挡住，日志里 1017 条 401 no-device 全是这个来源。
    现在先看 X-Forwarded-For 的**最后一跳**（自家 nginx/frpc 追加的那一段，
    客户端自己写的伪造项排在前面没用）：
      私网 → 内网，放行；
      公网 → 明确是外网访问，不放行（这条挡住了公网经隧道冒充）。
    没有 XFF 时（直连 8660、网关 unix socket）沿用原判据，
    并把 loopback 也认作自家门 —— 经隧道进来但没有 XFF 的情形，
    没有别的信号能区分内外网，只能按主人的要求放行。 */
 const forwarded=context&&context.trustedUnix
  ? String((req&&req.headers.get('x-forwarded-for'))||'').split(',').map(v=>v.trim().replace(/^::ffff:/,'')).filter(Boolean)
  : [];
 if(forwarded.length){
  const last=forwarded[forwarded.length-1];
  return privateAddr(last)||last==='127.0.0.1'||last==='::1';
 }
 if(!raw)return true;
 if(raw==='unix')return true;
 if(raw==='::1'||raw==='127.0.0.1')return true;
 return privateAddr(raw);
}
export function panelPath(url, base = '') {
 const path = new URL(url).pathname;
 if (path === '/remote' || path === base) return '/';
 if (path.startsWith('/remote/')) return path.slice('/remote'.length);
 if (base && path.startsWith(base + '/')) return path.slice(base.length);
 return path;
}
function cookieValue(req,name=COOKIE){const matches=String(req.headers.get('cookie')||'').split(';').map(v=>v.trim()).filter(v=>v.startsWith(name+'='));return matches.length===1?matches[0].slice(name.length+1):'';}
function authority(value){try{const url=new URL('http://'+value);return url.username||url.password||url.pathname!=='/'||url.search||url.hash?'':url.host.toLowerCase();}catch{return '';}}
// loopback 家族归一：localhost / 127.0.0.1 / [::1] / 0.0.0.0 在浏览器眼里是不同的源
// （协议+host+端口任一不同即跨源），但在自建/独立部署里常被混用 —— 书签用 localhost、
// 脚本用 127.0.0.1，于是从 A 打开的面板、由 B 发出的请求被自己判成跨站。
// 端口保留：不同端口仍是不同源，不开跨端口的口子。跨站攻击者的 Origin 永远不会是 loopback，
// 所以这叫「认自家门」，不是「开门」（2026-11-29）。
const LOOPBACK_HOSTS=new Set(['localhost','127.0.0.1','::1','[::1]','0.0.0.0']);
function normLoopback(hostWithPort){const m=/^(\[[^\]]+\]|[^:]+)(:\d+)?$/.exec(String(hostWithPort||'').toLowerCase());if(!m)return '';return (LOOPBACK_HOSTS.has(m[1])?'loopback':m[1])+(m[2]||'');}
// 本机自访：Origin 与 Host 归一后是同一个 loopback（含端口）。例如面板开在
// http://localhost:8660、页面里写的接口基址是 http://127.0.0.1:8660（或反之），
// 浏览器判跨源、sec-fetch-site=cross-site，连 POST 都被当 CSRF 拒 —— 自家人打自家人。
// 跨站攻击者的 Origin 不可能是 loopback（浏览器强制），所以这是认门不是开门。
function loopbackSelf(req,origin,trustedUnix){
 try{
  const o=new URL(origin);if(!['http:','https:'].includes(o.protocol))return false;
  const oh=normLoopback(o.host);if(!oh.startsWith('loopback'))return false;
  const hosts=[authority(req.headers.get('host')||new URL(req.url).host)];
  if(trustedUnix){const f=req.headers.get('x-forwarded-host');if(f&&!f.includes(','))hosts.push(authority(f));}
  return hosts.filter(Boolean).map(normLoopback).includes(oh);
 }catch{return false;}
}
export function sameOrigin(req,{trustedUnix=false,remoteTunnel=false}={},allowFnosGatewayOrigin){
 const origin=req.headers.get('origin'),fetchSite=req.headers.get('sec-fetch-site');
 // OAuth（GitHub 等）回跳的整条重定向链 sec-fetch-site 都是 cross-site：
 // 从 github.com 302 回来 → callback → 302 到面板首页/bootstrap，浏览器对整链
 // 都标 cross-site。若这里一刀切拒掉，用户授权成功也永远进不去（2026-11-29 实测：
 // 带有效登录 cookie 的 GET /app/chates/ 仍被 403「请从当前面板页面发起操作」）。
 // 安全方法按定义无副作用，且后续 valid() 仍会校验 cookie/token —— 所以与
 // origin:null、非 http 来源同等对待，只放行 GET/HEAD/OPTIONS；写操作
 // （POST/PUT/DELETE）仍一律拒绝，CSRF 防护不削弱。
 if(fetchSite==='cross-site'){
  if(safeMethods.has(req.method))return true;
  // 写操作跨源：只有 Origin 与 Host 归一为同一个 loopback 才放行（本机别名/端口互访）。
  return !!(origin&&loopbackSelf(req,origin,trustedUnix));
 }
 // Safari / WKWebView 对同源请求会明示 sec-fetch-site: same-origin 或 none，
 // 这比 Origin 更可靠 —— 原生壳里 Origin 常常是 null 而不是主机名。
 if(fetchSite==='same-origin'||fetchSite==='none')return true;
 if(!origin)return true;
 // Origin: null 是不透明来源（file:// / about:blank / 沙箱 WebView），
 // new URL('null') 会抛异常，旧逻辑直接判假 → 带着有效 cookie 也回 401。
 if(origin==='null')return safeMethods.has(req.method);
 let parsed;try{parsed=new URL(origin);}catch{return false;}
 // 原生壳 WebView（飞牛 App / Capacitor / file://）的 Origin 不是 http(s)，没有主机名
 // 可比，旧逻辑一律判假 —— 于是带着有效设备也只回「设备授权已失效」。这类来源只放行
 // 安全方法；写操作必须携带显式 x-monitor-token（见 valid / gate）。
 if(!['http:','https:'].includes(parsed.protocol))return safeMethods.has(req.method);
 if(parsed.origin!==origin)return false;
 const hosts=[authority(req.headers.get('host')||new URL(req.url).host)];
 if(trustedUnix){const forwarded=req.headers.get('x-forwarded-host');if(forwarded&&!forwarded.includes(','))hosts.push(authority(forwarded));}
 const target=normLoopback(parsed.host);
 if (target && hosts.filter(Boolean).map(normLoopback).includes(target)) return true;
 // fnOS 使用 Host $host 转发 /app/，会丢去监听端口。普通 HTTP 浏览器请求也可能没有
 // Fetch Metadata。唯有原 Host 确实无端口且主机名相同，才由面板核对监听端口和设备凭证。
 return trustedUnix && !remoteTunnel && !fetchSite && !!parsed.port
  && parsed.hostname === req.headers.get('host')?.toLowerCase()
  && Boolean(allowFnosGatewayOrigin?.(parsed));
}
export class PanelAuth{
 constructor({file,legacyToken,basePath='',now=Date.now,random=()=>randomBytes(32).toString('base64url'),fnosGatewayPorts=readFnosGatewayPorts()}){Object.assign(this,{legacyToken,basePath,now,random,fnosGatewayPorts});this.file=new StateFile(file,()=>({version:1,devices:[],pairs:[]}),{validate:d=>d&&d.version===1&&Array.isArray(d.devices)&&Array.isArray(d.pairs)});this.context=new WeakMap();this.failures=new Map();this.connections=new Map();this.autoIssued=new Map();this.decided=new WeakMap();}
 remember(req,context){this.context.set(req,context);return req;}
 contextOf(req){return this.context.get(req)||{};}
 // cookie 名不能依赖请求路径：旧逻辑按「路径是否以 basePath/ 开头」决定要不要 _fnos 后缀，
 // 于是 /app/hermes-agent（无尾斜杠）和 /app/hermes-agent/（有尾斜杠）算出两个不同的 cookie 名，
 // pair 时写一个、reload 后读另一个，用户在这两个 URL 间跳一次就永久 401。
 // 2026-11-17 example.com 实测：pair 成功建了设备（auth.json 里查得到），
 // 日志里 cookie 也确实发了，却一直判 no-device —— 就是名字对不上。
 // 只要配置了 basePath 就固定用带后缀的名字。
 cookieName(req){
  if(this.contextOf(req).remoteTunnel)return COOKIE+'_remote';
  const path=new URL(req.url).pathname;
  return COOKIE+(this.basePath&&path.startsWith(this.basePath+'/')?'_fnos':'');
 }
 track(req,connection){const device=this.valid(req);if(!device||device.service)return;let set=this.connections.get(device.id);if(!set){set=new Set();this.connections.set(device.id,set);}set.add(connection);const timer=setInterval(()=>{if(device.expires_at<=this.now())connection.destroy();},60000);timer.unref?.();const clean=()=>{clearInterval(timer);set.delete(connection);if(!set.size)this.connections.delete(device.id);};connection.once('close',clean);connection.once('finish',clean);}
 disconnect(id,except){for(const connection of this.connections.get(id)||[])if(connection!==except)connection.destroy();}
 valid(req){
  // gate() 已经放行的同一个请求：把结论记在 req 上，避免下游 handler 再跑一次
  // valid() 时因为 cookie 是失效/刚补发而第二次判 401（冷启动底部那条 Unauthorized (HTTP 401)）。
  const decided=this.decided.get(req);if(decided)return decided;
  const context = this.contextOf(req);
  return this.#originAllowed(req,context) ? this.#validCredentials(req,context) : null;
 }
 #originAllowed(req, context) {
  if (req.headers.get('origin')==='null' && panelPath(req.url,this.basePath)==='/api/chat/ws') return false;
  return sameOrigin(req, context, origin => {
   const configuredPort = this.fnosGatewayPorts[origin.protocol.slice(0,-1)];
   if (Number(origin.port) !== configuredPort) return false;
   if (!this.basePath || !new URL(req.url).pathname.startsWith(this.basePath+'/')) return false;
   // ES module requests carry Origin without a panel token.
   if (isPublicAsset(req, panelPath(req.url,this.basePath))) return true;
   // HTTP 与 HTTPS 共用同一个 Unix socket。恢复端口时额外要求显式的有效设备凭证，
   // 避免依赖浏览器自动附带的 Cookie 来区分入口。
   const token = req.headers.get('x-monitor-token') || '';
   return deviceTokenPattern.test(token) && Boolean(findDeviceByToken(this.#activeDevices(false), token));
  });
 }
 #activeDevices(remoteTunnel) {
  const now = this.now();
  return this.file.read().devices.filter(device => device.expires_at > now && Boolean(device.remotePaired) === Boolean(remoteTunnel));
 }
 #validCredentials(req, {remoteTunnel}) {
  const header = req.headers.get('x-monitor-token') || '';
  if (!remoteTunnel && this.legacyToken && same(header,this.legacyToken)) return {id:'local-service',name:'本机维护凭证',service:true};
  const devices = this.#activeDevices(remoteTunnel);
  // 普通同源请求可以用有效 Cookie 补偿前端持久化的旧头凭证。
  return findDeviceByToken(devices, header) || findDeviceByToken(devices, cookieValue(req,this.cookieName(req)));
 }
 cookie(token,req,remove=false){const secure=req.headers.get('origin')?.startsWith('https:')||req.headers.get('x-forwarded-proto')==='https';
 // Path 不能带尾斜杠：RFC 6265 里 Path=/app/hermes-agent/ 不匹配请求路径 /app/hermes-agent，
 // 用户少打一个斜杠浏览器就不发这个 cookie（2026-11-17 实测：带斜杠是主面板，去掉斜杠立刻回授权墙）。
 // 用不带尾斜杠的 basePath，/app/hermes-agent、/app/hermes-agent/、/app/hermes-agent/api/x 三者都匹配。
 // 统一 Path=/：根路径直连（https://example.com/）和子路径入口（/app/hermes-agent/）
 // 都要能读到同一个 cookie。按 basePath 设 Path 会让根路径场景永远读不到刚下发的 cookie
 // —— 用户输完授权码 reload 回 / 就又掉回授权墙（2026-11-17 实测）。
 // cookie 名带 _fnos 后缀已经足够独特，不会和同域其它应用撞。
 const remote=this.contextOf(req).remoteTunnel;
 const path=remote?'/remote':this.basePath&&new URL(req.url).pathname.startsWith(this.basePath+'/')?this.basePath+'/':'/';return this.cookieName(req)+'='+token+'; Path='+path+'; HttpOnly; SameSite=Strict; Max-Age='+(remove?0:30*86400)+((secure||remote)?'; Secure':'');}
 issue(req,name){const token=this.random(),now=this.now(),data=this.file.read();const device={id:randomBytes(12).toString('hex'),name:String(name||'此浏览器').trim().slice(0,60)||'此浏览器',token_hash:hash(token),remotePaired:Boolean(this.contextOf(req).remoteTunnel),created_at:now,expires_at:now+30*86400000};data.devices=data.devices.filter(d=>d.expires_at>now);const sameName=data.devices.filter(d=>d.name===device.name).sort((a,b)=>b.created_at-a.created_at);if(sameName.length>=5){const drop=new Set(sameName.slice(4).map(d=>d.id));data.devices=data.devices.filter(d=>!drop.has(d.id));}if(data.devices.length>=100){data.devices=data.devices.slice(data.devices.sort((a,b)=>a.created_at-b.created_at).length-99);}data.devices.push(device);this.file.write(data);return {token,device};}
 response(body,status=200,headers={}){return new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...headers}});}
 async gate(req){
  const context=this.contextOf(req),path=panelPath(req.url,this.basePath);
  // GitHub 登录的进出口必须免鉴权，否则死锁：
  //  - /api/auth/github/start    用户此刻还没登录面板设备，得先能跳出去
  //  - /api/auth/github/callback 从 github.com 302 回来，sec-fetch-site 是 cross-site，
  //    同源校验（下面那条）必然 403 —— 所以免鉴权判断必须放在同源拦截**之前**，
  //    否则 cross-site 的 callback 在到达这里之前就被「请从当前面板页面发起操作」误杀。
  //    2026-11-29 实测：点登录后 callback 被同源拦截 403，永远回不来。
  // 安全性不靠这道门，靠 state：回调必须携带 /start 当场生成的一次性 state
  // （10 分钟过期、用即销毁），伪造的 callback 过不了 handleCallback 的校验。
  if((path==='/api/auth/github/start'||path==='/api/auth/github/callback'||path==='/api/auth/github/poll')&&req.method==='GET')return null;
  // ↑ poll 必须一起免设备：中转模式下 callback 落地后前端立刻要 poll，
  //   那一刻 cookie 还没写进浏览器（授权是在另一个浏览器里点的，比如手机），
  //   用设备鉴权拦下来会让「授权成功但登录不上」变成死循环。
  //   poll 的安全性由 state 保证：state 只能由本机 startAuth 生成，一次性、10 分钟过期。
  let device;
  try {
   if (!this.#originAllowed(req,context)) {
    dbgAuth(req,context,403,'origin');
    return this.response({ok:false,error:'请从当前面板页面发起操作'},403);
   }
   if(req.method==='OPTIONS')return new Response(null,{status:204,headers:{'Cache-Control':'no-store'}});
   if(path==='/api/health'&&safeMethods.has(req.method))return this.response({ok:true,ts:this.now()});
   device=this.#validCredentials(req,context);
  } catch {
   return this.response({ok:false,error:'设备授权记录读取失败，请检查存储后重试'},503);
  }
  try{
   if(path==='/api/panel-auth/bootstrap'&&req.method==='GET'){
    if(device){const token=req.headers.get('x-monitor-token')||cookieValue(req,this.cookieName(req));return this.response({ok:true,token,device:this.view(device)});}
    if(context.remoteTunnel||(!context.trustedUnix&&!localSource(context,req))){dbgAuth(req,context,401,'boot-not-trusted');return this.response({ok:false,error:'请先授权此设备',pairing_required:true},401);}
    const issued=this.issue(req,deviceLabel(req,context.trustedUnix));return this.response({ok:true,token:issued.token,device:this.view(issued.device)},200,{'Set-Cookie':this.cookie(issued.token,req)});
   }
   if(path==='/api/panel-auth/pair'&&req.method==='POST'){
    const key=context.remoteAddress||'direct',attempt=this.failures.get(key);if(attempt&&attempt.until>this.now()&&attempt.count>=8)throw stateError('授权码尝试过多，请十分钟后重试',429);
    const body=await req.json(),code=String(body.code||'').trim(),data=this.file.read(),index=data.pairs.findIndex(p=>p.expires_at>this.now()&&same(p.hash,hash(code)));
    if(index<0){this.failures.set(key,{count:attempt&&attempt.until>this.now()?attempt.count+1:1,until:this.now()+600000});if(this.failures.size>1000)this.failures.delete(this.failures.keys().next().value);throw stateError('授权码无效或已过期，请在已登录的面板重新生成',401);}
    data.pairs.splice(index,1);this.file.write(data);const issued=this.issue(req,body.name||'独立面板浏览器');this.failures.delete(key);
    // 新设备接入是唯一的低频高价值事件：逐条审计，事后能查出哪台设备、从哪、何时被授权。
    dbgAuth(req,context,200,'device-paired:'+String(issued.device.name||'').slice(0,60));
    return this.response({ok:true},200,{'Set-Cookie':this.cookie(issued.token,req)});
   }
   if(path==='/api/panel-auth/code'&&req.method==='POST'){
    if(!device)throw stateError('请先通过飞牛登录面板',401);const data=this.file.read(),code=this.random().slice(0,24),now=this.now();data.pairs=data.pairs.filter(p=>p.expires_at>now);if(data.pairs.length>=10)data.pairs.shift();data.pairs.push({hash:hash(code),expires_at:now+600000,by:device.id});this.file.write(data);return this.response({ok:true,code,expires_at:now+600000});
   }
   if(path==='/api/panel-auth/devices'&&req.method==='GET'){
    if(!device)throw stateError('请先登录面板',401);return this.response({ok:true,current:device.id,devices:this.file.read().devices.filter(d=>d.expires_at>this.now()).map(d=>this.view(d))});
   }
   if(path==='/api/panel-auth/revoke'&&req.method==='POST'){
    if(!device)throw stateError('请先登录面板',401);const body=await req.json(),data=this.file.read();if(!data.devices.some(d=>d.id===body.id))throw stateError('设备授权不存在',404);data.devices=data.devices.filter(d=>d.id!==body.id);this.file.write(data);this.disconnect(body.id,context.response);return this.response({ok:true,current:body.id===device.id},200,body.id===device.id?{'Set-Cookie':this.cookie('',req,true)}:{});
   }
   // Static application assets contain no user data. Everything else, including
   // read APIs, file previews, custom routes and upstream proxies, needs a device.
   // PWA 根目录入口文件：iOS「添加到主屏幕」取 manifest / favicon 时不带 cookie，
// 若被 401 拦掉，standalone 管线拿不到 manifest，会退回 legacy 模式（顶部系统玻璃、底部不到头）。
// sw.js 必须免鉴权：浏览器注册 SW 时不带面板 token（2026-11-20 实测 /sw.js 回 401，
// SW 从来没注册上过 —— 推送、角标、点通知直达会话整条链路其实一直是死的）。
   if(isPublicAsset(req,path))return null;
   // 服务端自愈：cookie 指向的设备已被清理/过期时，旧前端不会再去 bootstrap，
   // 于是永远 401。可信来源（飞牛网关 unix 通道 / 局域网）在这里直接补发设备、
   // 把新 cookie 挂回本次响应，并照常放行 —— 不依赖前端版本。
   if(!device&&!context.remoteTunnel&&(context.trustedUnix||localSource(context,req))){
    const ua=String(req.headers.get('user-agent')||'').slice(0,60),key=(context.remoteAddress||'unix')+'|'+ua,last=this.autoIssued.get(key)||0;
    if(this.now()-last>30000){
     try{
      const issued=this.issue(req,deviceLabel(req,context.trustedUnix));
      if(context.response&&typeof context.response.setHeader==='function'&&!context.response.headersSent)context.response.setHeader('Set-Cookie',this.cookie(issued.token,req));
      device=issued.device;this.autoIssued.set(key,this.now());
      if(this.autoIssued.size>500)this.autoIssued.delete(this.autoIssued.keys().next().value);
      dbgOk(req,context,'auto-issued',device.id);
     }catch{}
    }
    // 补发被节流时也不能回 401：一页会并发十几条请求，只有第一条拿得到新 cookie，
    // 其余若被拦，前端照样弹授权墙。网关/局域网来源本身已通过飞牛登录，不再二次拦。
    if(!device){device={id:'fnos-gateway',name:'飞牛网关会话'+(deviceLabel(req,true).includes('·')?' · '+deviceLabel(req,true).split('·').pop().trim():''),service:true};dbgOk(req,context,'gateway-pass',device.id);}
   }
   if(!device){
    if((path==='/'||path==='/index.html')&&req.method==='GET'){
     if(!context.remoteTunnel&&context.trustedUnix)return null;
     return new Response(this.loginPage(req),{headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
    }
    dbgAuth(req,context,401,'no-device');return this.response({ok:false,error:'设备授权已失效，请重新登录面板',pairing_required:true},401);
   }
   this.decided.set(req,device);return null;
  }catch(error){return this.response({ok:false,error:error.status?error.message:'设备授权操作失败，请重试'},error.status||500);}
 }
 view(device){return {id:device.id,name:device.name,created_at:device.created_at,expires_at:device.expires_at,service:!!device.service};}
 loginPage(req){const path=new URL(req.url).pathname;const base=(this.contextOf(req).remoteTunnel||path.startsWith('/remote/'))?'/remote':path.startsWith(this.basePath+'/')?this.basePath:'';return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>授权设备 · Hermes</title><link rel="apple-touch-icon" sizes="180x180" href="${base}/images/favicon-app-180.png"><meta name="theme-color" content="#141518"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="black"><meta name="apple-mobile-web-app-title" content="Hermes"><link rel="icon" type="image/png" href="data:image/png;base64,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"><style>body{margin:0;background:#131b23;color:#e9eef3;font:16px/1.6 system-ui;min-height:100dvh;display:grid;place-items:center}main{box-sizing:border-box;width:min(460px,100%);padding:32px}h1{font-size:26px}p{color:#bac8d5}label{display:block;margin:18px 0}input,button{box-sizing:border-box;width:100%;padding:14px;border:1px solid #415361;border-radius:10px;font:inherit;background:#1d2b36;color:inherit}button{background:#6cd9bf;color:#122c27;cursor:pointer}#feedback{min-height:28px;color:#ffb5ad}</style><main><h1>授权此设备</h1><p>局域网自动认证。也可以在面板里生成授权码填进来，有效期 30 天。</p><form><label>设备名称<input name="name" maxlength="60" value="我的浏览器" autocomplete="off"></label><label>一次性授权码<input name="code" required autocomplete="off" autocapitalize="none" spellcheck="false"></label><button>连接面板</button><p id="feedback" role="status"></p></form></main><script>document.querySelector('form').onsubmit=async function(e){e.preventDefault();var b=this.querySelector('button'),f=document.getElementById('feedback');b.disabled=true;f.textContent='正在授权…';try{var r=await fetch(location.pathname.startsWith('/remote/')?'/remote/api/panel-auth/pair':${JSON.stringify(base+'/api/panel-auth/pair')},{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:this.name.value,code:this.code.value})});if(!(r.headers.get('content-type')||'').includes('application/json'))throw Error('授权服务未返回有效结果，请重新打开当前入口后重试');var d=await r.json();if(!r.ok||!d.ok)throw Error(d.error||'授权失败');location.reload();}catch(e){f.textContent=e.message;}finally{b.disabled=false;}};</script></html>`;}
}
