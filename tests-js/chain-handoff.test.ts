import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { describe, it } from 'vitest'

describe('换路记录在推送、落盘和历史回放之间交接', () => {
  it.each([
    ['停止不覆盖已保存的正文，WS/SSE 末帧与会话记录一致', 'turn-transports.mjs'],
    ['订阅与刷新保留每次尝试，不把换路当作成功', 'run-statusbar-model.mjs'],
    ['停止/失败收尾必须落 turn 且正文不掺内部异常', 'stop-fail-statusbar.mjs'],
    ['停止分支经真实 finalize 落盘后可展开', 'stop-turn-persisted.mjs'],
    ['失败/停止在缺 turn 时也能展开并写明原因', 'failed-statusbar-expand.mjs'],
    ['完成态一律可展开：终止态无明细也给 details，还原后不再摘走', 'done-statusbar-expandable.mjs'],
    ['压缩改账：正文无胶囊 / 记录写清模型 / 展开区可读', 'compaction-record.mjs']
  ])('%s', (_contract, script) => {
    // 执行共用的行为验收；不再要求源码出现旧字段或 slice(0, 12)。
    execFileSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url))], { timeout: 10_000 })
  })
})
