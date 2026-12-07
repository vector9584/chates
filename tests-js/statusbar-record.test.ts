import fs from 'node:fs';
import vm from 'node:vm';

import {describe,expect,it} from 'vitest';

import {createTurnLedger,withTurn} from '../app/server/panel-turn.js';

const sandbox = {window:{} as any};
vm.runInNewContext(fs.readFileSync(new URL('../app/ui/js/chat/bubble-status.js',import.meta.url),'utf8'),sandbox);
const bs=sandbox.window.BubbleStatus;
const ledger=()=>createTurnLedger('id',()=>{});
describe('逐次模型请求及其证据',()=>{
  it.each(['queued','running'])('%s 的首帧可展开，但不虚构模型请求',phase=>{
    const html=bs.barHTML({phase,attempts:[]},{mode:'tool',text:'读取文件'});
    expect(html).toMatch(/^<details[^>]*\bsb-tool\b/);
    expect(html).toContain('<summary class="sb-sum">');
    expect(html).toContain('class="sb-chev"');
    expect(html).toContain(phase==='queued'?'等待开始':'尚未收到模型尝试记录');
    expect(html).not.toContain('class="sb-hop ');
  });
  /* 2026-12-07：details 里必须有 .sb-detail。旧版前端留下的「只有 summary 的 details」
     展开永远空白，而且原地补写会抛错把后续更新全部卡死。 */
  it.each([
    ['running',{phase:'running',attempts:[{stage:'首选',label:'主路',at:1,evidence:'已发起请求'}]}],
    ['done',{phase:'done',attempts:[{stage:'首选',label:'主路',at:1,evidence:'已发起请求'},{stage:'备选',label:'备路',at:2,evidence:'已发起请求'}]}],
  ])('%s 的 details 一定带 sb-detail',(_name,turn:any)=>{
    const html=bs.barHTML(turn,{mode:'tool',text:'读取文件'});

    if(html.startsWith('<details')){ expect(html).toContain('class="sb-detail"'); }
  });
  it('首选请求已经发出，不等于收到正文',()=>{const l=ledger();l.start('主路',0);expect(bs.buildModel(l.turn).rows[0].evidence).toBe('已发起请求');expect(bs.barHTML(l.turn)).not.toMatch(/成功|已收到正文/);});
  it('同路同原因反复出现也保留每次请求',()=>{const l=ledger();for(let i=0;i<16;i++){l.start('主路',0);l.problem('超时');}const rows=bs.buildModel(l.turn).rows;expect(rows).toHaveLength(16);expect(rows[0].stage).toBe('首选');expect(rows[15].stage).toBe('重试');});
  it('同一次请求的不同原因均保留，重复观察不算重试',()=>{const l=ledger();l.start('甲');l.problem('超时');l.problem('超时');l.problem('502');expect(l.turn.attempts).toHaveLength(1);expect(l.turn.attempts[0].reasons).toEqual(['超时','502']);});
  it('换路当下即可展开，不标为成功',()=>{const l=ledger();l.start('甲');l.problem('401');l.start('乙');const html=bs.barHTML(l.turn);expect(html).toMatch(/^<details/);expect(html).toContain('已换路，等待回复');expect(html).toContain('401');expect(html).not.toContain('成功');});
  it('收到正文与回合完成是独立事实',()=>{const l=ledger();l.start('甲');l.received();expect(l.turn.phase).toBe('running');expect(bs.barHTML(l.turn)).toContain('已收到正文');expect(bs.barHTML(l.finish('done'))).toContain('end:done');});
  it('停止不能被后到的正文或完成覆盖',()=>{const l=ledger();l.start('甲');l.finish('interrupted','执行已撤销');l.received();l.finish('done');expect(bs.barHTML(l.turn)).toContain('end:stopped');expect(bs.barHTML(l.turn)).not.toMatch(/已收到正文|完成/);});
  it('错误原因与该轮结论同时显示，数据文本正确转义',()=>{const l=ledger();l.start('<线路>');l.problem('429');const html=bs.barHTML(l.finish('failed','额度不足'));expect(html).toContain('429');expect(html).toContain('额度不足');expect(html).toContain('&lt;线路&gt;');expect(html).toContain('end:failed');});
  it('没有结束证据的旧消息不能显示完成',()=>{expect(withTurn({role:'assistant',content:'正文'}).turn).toBeUndefined();expect(withTurn({role:'assistant',duration_ms:1000}).turn.phase).toBe('unknown');});
  it('旧回合的线路名不证明有逐次请求记录',()=>{const old={role:'assistant',queue_status:'interrupted',duration_ms:39112,degraded:{label:'8YES'}};const t=withTurn(old).turn;expect(t.attempts).toEqual([]);expect(bs.barHTML(t)).toContain('39s');expect(bs.barHTML(t)).toContain('未保存逐次尝试明细');expect('turn' in old).toBe(false);});
  it('老记录缺原因不能反推请求成功',()=>{const t=withTurn({role:'assistant',queue_status:'interrupted',chain:[{n:'乙',r:''}]}).turn;expect(bs.barHTML(t)).toContain('历史记录');expect(bs.barHTML(t)).not.toMatch(/成功|已收到正文/);});
  it('快照独立、当前结构优先于遗留字段',()=>{const frames:any[]=[];const l=createTurnLedger('id',(t:unknown)=>frames.push(t));l.start('甲');l.problem('错误');expect(frames[0].attempts[0].reasons).toEqual([]);const m={role:'assistant',turn:l.turn,chain:[{n:'错',r:'错'}]};expect(withTurn(m)).toBe(m);expect(bs.barHTML(m.turn)).not.toContain('>错<');});
});
