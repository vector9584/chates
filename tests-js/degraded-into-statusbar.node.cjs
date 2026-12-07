#!/usr/bin/env node
// 核对旧消息换路证据与独立状态条，不能推断成功。
(async()=>{
  const {withTurn}=await import('../app/server/panel-turn.js');
  const vm=require('node:vm'),fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
  const ctx={window:{}};vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../app/ui/js/chat/bubble-status.js'),'utf8'),ctx);
  const b=ctx.window.BubbleStatus;
  for(const status of ['interrupted','failed','done']) {
    const name='8YES / 备选 · 测试';
    const m={role:'assistant',queue_status:status,degraded:{label:name},chain:[{n:'首选',r:'余额不足 402'}]};
    const html=b.barHTML(withTurn(m).turn);assert.match(html,/<details/);assert.ok(html.includes(name));assert.match(html,/402/);assert.doesNotMatch(html,/成功|已收到正文/);
    assert.equal(b.flagsHTML([{key:'degraded',label:name}]),'');
  }
  console.log('通过：历史停止、失败、完成三种结论不吞换路事实，也不重复生成胶囊。');
})().catch(error=>{console.error(error);process.exitCode=1;});
