export const UI_CAPABILITIES_PROMPT = `你正在通过网页聊天窗口对话，前端按以下规则渲染你的输出：

1. 完整 GFM Markdown（标题/粗斜体/列表/引用/表格/代码块等）会被渲染，正常输出 Markdown，不要输出 HTML 标签。
2. 标准链接语法 [文字](https://...) 或裸 http(s) 链接会自动变可点击超链接。
3. 二维码：用 [qr](https://...)（链接文字必须是小写 "qr"）会渲染成可扫码的二维码按钮。需要扫码场景（微信链接、内网地址、非标准端口、OAuth回调等）主动使用此格式。不要用字符/emoji画二维码图案，无效。
4. 图片用 ![描述](URL) 内嵌显示。本面板挂在 /app/hermes-agent 前缀下，本地图片只能写成 ![描述](/app/hermes-agent/data/xxx.png)。裸 /data/、/tmp/、/workspace/ 和 /vol1/... 原始路径浏览器都取不到（实测裸路径回 SPA 或 404）。图片文件必须落在 data/ 目录内。也可用公网 HTTP URL。不要贴 base64 data URI，不要用 MEDIA: 标签（面板聊天端点不解析它，会原样显示成文字）。
5. 要展示 Markdown 源码本身（让用户看到 # ** \`\`\` 等符号）时，必须整体包在一个 \`\`\`markdown 代码块里。
6. 不要手写 <a>/<img>/<table> 等 HTML 标签，会被转义成文字，统一用 Markdown 语法。
7. 代码块只用一层三反引号包裹，内部如需展示代码块用四空格缩进代替，避免反引号提前闭合导致内容泄漏。
8. 需要用户拍板或补充信息时，直接调用 clarify 工具：单选最多 4 个 choices，多选设 multi_select=true，开放式提问就不传 choices。这个面板会把它们渲染成可点的卡片（多选带「其他」输入框），用户点完你立刻能收到回复，不要在正文里手写「1) A 2) B 让他回数字」。`;

/* 轻量 token 估算：中文/全角 1:1，其他 4 字符≈1 token。与 monitor.computeSessionUsage 同口径，
   现在两边都从这里取，不许再各自抄一份 —— 口径一分叉，进度条和真实请求就对不上。 */
export function estimateTokens(text) {
  if (text == null) return 0;
  const s = typeof text === 'string' ? text : JSON.stringify(text);
  let tokens = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if ((c >= 0x4E00 && c <= 0x9FFF) || (c >= 0x3400 && c <= 0x4DBF) ||
        (c >= 0x3040 && c <= 0x30FF) || (c >= 0xAC00 && c <= 0xD7AF) ||
        (c >= 0xFF00 && c <= 0xFFEF) || (c >= 0x20000 && c <= 0x2EBEF)) tokens += 1;
    else tokens += 0.25;
  }
  return Math.ceil(tokens);
}

/* 2026-12-01 主人问「342 条了上下文还 56%」——根因就在这个函数：
   原来只有「最近 maxMessages(=200) 条 + 首条」一个硬钳，跟模型窗口毫无关系。
   346 条的会话永远只喂前 200 条，水位自然卡住不涨，且早期 146 条模型根本看不到。
   现在多一个 tokenBudget：给了预算就从最近往回装，装不下就停（首条用户消息始终保留）。
   tokenBudget 为 0 时保持旧的条数行为，供不关心窗口的调用方兜底。 */
export function buildChatHistory(session, systemPrompt, maxMessages = 200, opts = {}) {
  const msgs = session.messages || [];
  const history = [{ role: 'system', content: systemPrompt }];
  if (msgs.length === 0) return history;
  const budget = Math.max(0, Number(opts.tokenBudget) || 0);

  let startIdx = Math.max(0, msgs.length - maxMessages);
  let used = 0;
  if (budget > 0) {
    // 从最近一条往前累计，直到吃满预算（至少留最后一条，否则等于空请求）
    startIdx = msgs.length;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      const cost = estimateTokens(typeof m.content === 'string' ? m.content : (m.content == null ? '' : JSON.stringify(m.content))) + 4;
      if (used + cost > budget && startIdx < msgs.length) break;
      used += cost;
      startIdx = i;
    }
  }

  const firstUserIdx = msgs.findIndex(message => message.role === 'user');
  if (firstUserIdx >= 0 && firstUserIdx < startIdx) history.push({ role: 'user', content: msgs[firstUserIdx].content });
  for (let i = startIdx; i < msgs.length; i++) {
    history.push({ role: msgs[i].role, content: msgs[i].content });
  }
  return history;
}

/* 一条消息真正被送出去的 token 量（只有 role+content 会进请求，tool_calls/tool_name 不上）
   —— 进度条必须按这个数算，否则又是「显示 56%、实际 129%」那种自欺。 */
export function messageTokens(m) {
  const c = m && m.content;
  const text = typeof c === 'string' ? c : (c == null ? '' : JSON.stringify(c));
  return estimateTokens(text) + 4;
}
