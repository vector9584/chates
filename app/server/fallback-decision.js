// 判定函数单独成文件，便于用 node 直接跑断言（不需要起 monitor）。
// 背景见 knowledge/项目/chates/2026-12-02-中断链取证与切路判据.md

/**
 * 这一路失败后，能不能换下一路？
 *
 * 判据（顺序即优先级，第一个不满足的原因就是文案）：
 *   providerRejected — 供应商主动拒（内容审核/请求形状），换一路照样被拒 → 不换
 *   cancelled        — 已取消（用户停/连接断/execution 被 abort）→ 不换
 *   hasMore          — 没有下一路 → 不换
 *   realReply        — 已经吐了可见文字，换路会整段重写 → 不换
 *   toolsRunning     — 工具还在跑，换路留半截 → 不换
 */
export function decideSwitch({ hasMore, providerRejected, cancelled, realReply, toolsRunning }) {
  if (providerRejected) return { switch: false, why: 'rejected' };
  if (cancelled) return { switch: false, why: 'cancelled' };
  if (!hasMore) return { switch: false, why: 'no_more' };
  if (realReply) return { switch: false, why: 'real_reply' };
  if (toolsRunning) return { switch: false, why: 'tools_running' };
  return { switch: true, why: 'switched' };
}

const WHY_TEXT = {
  switched: '（已切换下一路）',
  rejected: '（供应商拒绝，不换路）',
  cancelled: '（已取消，不换路）',
  no_more: '（没有更多备选，本轮中断）',
  real_reply: '（已输出部分内容，换路会整段重写，本轮中断）',
  tools_running: '（工具仍在执行，本轮中断）',
};

export function switchWhyText(why) {
  return WHY_TEXT[why] || WHY_TEXT.no_more;
}

/** 「被取消」也包含 execution 被 abort 的情况（面板停用/接管/断开）。 */
export function isCancelled(stopSignal, executionSignal) {
  return !!(stopSignal && stopSignal.aborted) || !!(executionSignal && executionSignal.aborted);
}
