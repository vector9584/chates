#!/usr/bin/env node
// 运行中、换路、结束与磁盘快照的回归。
(async()=>{
  await import('./run-statusbar-model.mjs');
})().catch(error=>{console.error(error);process.exitCode=1;});
