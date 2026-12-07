import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import vm from 'node:vm';
import {createTurnLedger,withTurn} from '../app/server/panel-turn.js';
import {ChatQueue} from '../app/server/panel-queue.js';
import {recoverInterruptedAssistantMessage} from '../app/server/panel-chat-recovery.js';
const ctx={window:{}};
vm.runInNewContext(readFileSync(new URL('../app/ui/js/chat/bubble-status.js',import.meta.url),'utf8'),ctx);
const {barHTML,buildModel}=ctx.window.BubbleStatus;
const root=mkdtempSync(join(tmpdir(),'queue-turn-'));
try {
 let snapshot, events=[];
 const q=new ChatQueue({root,execute:async(job,{emit})=>{
   const ledger=createTurnLedger(job.id,turn=>{emit({turn});events.push(turn);});
   for(let i=1;i<=3;i++){ledger.start('GPT',0);ledger.problem('空回复 '+i);}
   ledger.start('8YES',1);
   q.subscribe(job.id,p=>{if(p.snapshot)snapshot=p.snapshot;})();
   assert.deepEqual(snapshot.result.turn,q.store(job.id).read().result.turn);
   const turn=ledger.finish('interrupted','用户停止');
   return {status:'interrupted',result:{turn}};
 }}).load();
 const {job}=q.enqueue({request_id:'test-turn',session_id:'test-session',message:'test'});
 await q.run(q.jobs.get(job.id),{controller:new AbortController()});
 const restored=new ChatQueue({root}).load().get(job.id).result.turn;
 assert.equal(snapshot.result.turn.phase,'running'); assert.equal(restored.phase,'stopped');
 assert.deepEqual(restored.attempts,snapshot.result.turn.attempts);
 assert.equal(restored.attempts.length,4);assert.deepEqual(restored.attempts.map(a=>a.reasons),[['空回复 1'],['空回复 2'],['空回复 3'],[]]);
 assert.equal(restored.attempts[3].status,'requested');assert.equal(events[0].attempts.length,1);
 const html=barHTML(restored);assert.match(html,/end:stopped/);assert.match(html,/用户停止/);assert.doesNotMatch(html,/成功|已收到正文|完成/);assert.equal((html.match(/class="sb-hop sb-k-/g)||[]).length,4);
 console.log('通过：队列订阅、运行中磁盘快照和重新加载：GPT 三次空回复，8YES 一次请求，四行；终态停止，无成功。');
 const recovered=recoverInterruptedAssistantMessage({messages:[{role:'user',request_id:job.id}]},{...job,result:{turn:snapshot.result.turn}});
 assert.equal(recovered.turn.phase,'stopped');assert.deepEqual(recovered.turn.attempts,restored.attempts);
 const many=createTurnLedger('long',()=>{});for(let i=0;i<16;i++){many.start('同路',0);many.problem('同因');}
 assert.equal(buildModel(many.turn).rows.length,16);
 const ok=createTurnLedger('good',()=>{});ok.start('线路甲');assert.doesNotMatch(barHTML(ok.turn),/成功|已收到正文/);ok.received();assert.match(barHTML(ok.finish('done')),/已收到正文/);assert.match(barHTML(ok.turn),/end:done/);
 const fail=createTurnLedger('failure',()=>{});fail.start('a');fail.problem('502');fail.finish('failed','上游错误');assert.match(barHTML(fail.turn),/end:failed/);assert.match(barHTML(fail.turn),/502/);
 const old=process.argv[2]?JSON.parse(readFileSync(process.argv[2])).messages.find(m=>m.role==='assistant'&&m.duration_ms===39112&&m.queue_status==='interrupted'):{role:'assistant',content:'（执行已中断）',duration_ms:39112,queue_status:'interrupted',degraded:{label:'8YES'}};
 assert.ok(old);const original=JSON.stringify(old);const turn=withTurn(old).turn;assert.equal(JSON.stringify(old),original);assert.equal(turn.attempts.length,0);assert.match(barHTML(turn),/停止/);assert.match(barHTML(turn),/39s/);assert.match(barHTML(turn),/8YES/);assert.match(barHTML(turn),/未保存逐次尝试明细/);assert.doesNotMatch(barHTML(turn),/成功|已收到正文|完成/);
 assert.equal(withTurn({role:'assistant',content:'普通正文'}).turn,undefined);
 console.log('通过：服务重启恢复、16 次同因重试、正常完成、全部失败、39 秒旧消息（未改写）。');
} finally {rmSync(root,{recursive:true,force:true});}
