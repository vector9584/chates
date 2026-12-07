// Exercise monitor's real WS/SSE loops, parser, checkpoint and finalize functions.
// Only the upstream, timer infrastructure and external environment are fixtures.
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {createTurnLedger} from '../app/server/panel-turn.js';
import {interruptAssistantMessage} from '../app/server/panel-chat-recovery.js';
import * as fallback from '../app/server/fallback-decision.js';
const src=readFileSync(new URL('../app/server/monitor.js',import.meta.url),'utf8');
function fn(name){const start=src.search(new RegExp('^(?:async )?function '+name+'\\(','m'));assert.ok(start>=0,name);return src.slice(start,src.indexOf('\n}',start)+2);}
const code=['createSSEParser','streamLedger','runChatWS','createChatStream','finalizeAssistantMessage','interruptPendingTools','checkpointAssistantMessage','_hasRealReply','_extractCompactions','_stripSysNotes','_visibleDelta','sweepStaleStreaming','stripInjectedUpstreamError','couldBeUpstreamErrorHead','isRejectedByProvider','looksLikeStorageError'].map(fn).join('\n');
/* 2026-12-07：finalize 现在依赖压缩标记正则/解析函数；切片只带函数体会在 VM 里
   报 COMPACTION_MARK_RE is not defined，被 catch 吞掉 → turn.compactions 静默丢失。 */
const consts=['SYS_NOTE_RE','COMPACTION_MARK_RE','_COMPACTION_OPEN_RE'].map(n=>{const m=src.match(new RegExp('^const '+n+' = .*?;$','ms'));assert.ok(m,'常量 '+n);return m[0];}).join('\n');
const root=mkdtempSync(join(tmpdir(),'turn-transports-'));
try { for(const transport of ['WS','SSE'])for(const mode of ['stop','done','failed','recover']) {
 const file=join(root,'s.json'), getSession=()=>JSON.parse(readFileSync(file)),saveSession=s=>writeFileSync(file,JSON.stringify(s));saveSession({id:'s',title:'fixture',messages:[]});
 const controller=new AbortController(),activeChatStreams=new Map(),calls=[],events=[],logs=[];
 const ctx=vm.createContext({...fallback,createTurnLedger,structuredClone,TextEncoder,TextDecoder,ReadableStream,AbortController,
  _streamGenMap:new Map(),_streamResultCache:new Map(),activeChatStreams,wsClients:new Map(),_turnStart:new Map(),_userStopped:new Set(),
  _clearTurnDegraded(){},_takeTurnDegraded(){},_degradeFact(){},_isStale:()=>false,_msgFp:()=>'',_cacheCleanup(){},
  sessionIdentity:()=>({sender:'test'}),sessionSystem:()=>'',getSession,saveSession,log:x=>logs.push(x),normalizeMessage:async x=>x, getChatConfig:async()=>({}),resolveChatProviders:()=>[{name:'GPT'},{name:'8YES'}],recordGatewaySession:()=>false,
  contextWindowOf:()=>1000,_chatCompress:{isRunning:()=>false},buildChatHistory:()=>[],UI_CAPABILITIES_PROMPT:'',firstByteTimeoutMs:()=>1000,idleTimeoutMs:()=>1000,providerTimeoutMs:()=>1000,PROVIDER_TIMEOUT_MS:1000,apiMaxRetries:()=>2,stickerPublicationForSession:()=>null,
  _INJECT_MARK:/UpstreamResponseCode:/i,_UPSTREAM_HEADS:['upstreamresponsecode'],SYS_NOTE_RE:/^📦压缩$/gm,REJECT_STATUS:new Set([400]),isAuthError:()=>false,
  combineSignals:signals=>AbortSignal.any(signals),setTimeout:()=>1,clearTimeout(){},setInterval:()=>1,clearInterval(){},
  async chatRequest(p){calls.push(p.name);let data='';
   if(p.name==='8YES' && mode==='stop'){
    const saved=getSession(), message=saved.messages.at(-1);
    assert.ok(message._streamId);ctx._userStopped.add(message._streamId);
    interruptAssistantMessage(message,{phrase:'(已中断)'});saveSession(saved);
    if(transport==='WS')controller.abort();else activeChatStreams.get('s').abort();
   }
   if(p.name==='GPT' && calls.length===1){
    const row={id:'c1',provider:'summary-provider',model:'summary-model',status:'committed',beforeTokens:45200,afterTokens:12400,durationMs:8200,why:'auto'};
    const packet='event: hermes.compression\ndata: '+JSON.stringify(row)+'\n\n';
    const bytes=new TextEncoder();
    let reads=0;
    return new Response(new ReadableStream({start(stream){
      stream.enqueue(bytes.encode(packet.slice(0,19)));
      stream.enqueue(bytes.encode(packet.slice(19)+packet));
    },pull(stream){
      // Wait until a read after the event has run the real monitor checkpoint.
      const live=getSession().messages.at(-1);
      if(++reads===1){return;}
      assert.ok(live?.turn?.compactions?.length,'compression event must checkpoint before the reply ends');
      assert.equal(live._streaming,true);
      assert.equal(live.turn.compactions.length,1,'event replay must not duplicate a record');
      assert.equal(live.turn.compactions[0].model,'summary-model');
      const tail=mode==='recover'?'data: '+JSON.stringify({error:{message:'测试线路限流 429'}})+'\n\n':'';
      stream.enqueue(bytes.encode(tail+'data: [DONE]\n\n')); stream.close();
    }}));
   }
   if(p.name==='GPT' && mode==='recover')data='data: '+JSON.stringify({error:{message:'测试线路限流 429'}})+'\n\n';
   if(p.name==='8YES' && (mode==='done'||mode==='recover'))data='data: '+JSON.stringify({choices:[{delta:{content:'实际测试正文'}}]})+'\n\n';
   return new Response(data+'data: [DONE]\n\n');}
 });
 vm.runInContext(consts+'\n'+code,ctx);
 if(transport==='WS')await ctx.runChatWS({data:{},send:s=>events.push(JSON.parse(s)),close(){},ping(){}},'s','test','',null,{requestId:'req',signal:controller.signal});
 else {const res=new Response(ctx.createChatStream('s','test'));const out=await res.text();for(const line of out.split('\n'))if(line.startsWith('data: {'))events.push(JSON.parse(line.slice(6)));}
 const expected=({stop:'stopped',done:'done',recover:'done',failed:'failed'})[mode];const msg=getSession().messages.filter(m=>m.role==='assistant');assert.equal(msg.length,1,JSON.stringify({calls,logs}));const turn=msg[0].turn;
 assert.equal(turn?.phase,expected,JSON.stringify({calls,logs,detail:turn?.detail}));assert.deepEqual(turn.attempts.map(x=>x.name),calls);assert.equal(calls.filter(n=>n==='GPT').length,transport==='WS' && mode!=='recover'?3:1);
 assert.equal(turn.attempts.at(-1).status,expected==='done'?'received':'requested');assert.deepEqual(events.filter(e=>e.turn).at(-1)?.turn,turn);assert.ok(turn.attempts[0].reasons.length);if(expected==='done')assert.equal(msg[0].content,'实际测试正文');
 assert.equal(turn.compactions.length,1);
 assert.equal(turn.compactions[0].afterTokens,12400);
 assert.equal(events.find(e=>e.turn?.compactions?.length)?.turn.phase,'running');
 assert.ok(events.every(e=>!e.delta || !/summary-model|hermes.compression|上下文已压缩/.test(e.delta)));
 if(mode==='recover'){assert.match(turn.attempts[0].reasons.join(' '),/429/);assert.equal(events.filter(e=>e.error).length,0);}
 if(mode==='stop'){assert.equal(msg[0].content,'(已中断)');assert.equal(msg[0].queue_status,'interrupted');}
 console.log(`${transport} ${mode}: ${calls.join(' → ')}；实时终帧与会话文件一致`);
}}finally{rmSync(root,{recursive:true,force:true});}
