#!/usr/bin/env node
// 验证降级提示只有一个出口，其他胶囊照常显示。
(async()=>{
  const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
  const ctx={window:{}};vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../app/ui/js/chat/bubble-status.js'),'utf8'),ctx);
  const b=ctx.window.BubbleStatus;
  assert.equal(b.flagsHTML([{key:'degraded',label:'备选'}]),'');
  const flags=b.flagsHTML([{key:'degraded',label:'备选'},{key:'compressed',count:3}]);
  assert.doesNotMatch(flags,/备选/);assert.match(flags,/上下文已压缩/);assert.match(flags,/×3/);assert.equal((flags.match(/msg-flags/g)||[]).length,1);
  console.log('通过：降级不重复，压缩提示与次数保留。');
})().catch(error=>{console.error(error);process.exitCode=1;});
