#!/usr/bin/env node
// 验证停止、完成、失败与换路恢复的真实 WS/SSE 收尾路径。
(async()=>{
  await import('./turn-transports.mjs');
})().catch(error=>{console.error(error);process.exitCode=1;});
