export const UI_CAPABILITIES_PROMPT = `你正在通过网页聊天窗口对话，前端按以下规则渲染你的输出：

1. 完整 GFM Markdown（标题/粗斜体/列表/引用/表格/代码块等）会被渲染，正常输出 Markdown，不要输出 HTML 标签。
2. 标准链接语法 [文字](https://...) 或裸 http(s) 链接会自动变可点击超链接。
3. 二维码：用 [qr](https://...)（链接文字必须是小写 "qr"）会渲染成可扫码的二维码按钮。需要扫码场景（微信链接、内网地址、非标准端口、OAuth回调等）主动使用此格式。不要用字符/emoji画二维码图案，无效。
4. 内嵌图片只使用本轮工具返回且已验证可读的真实 URL。表情包调用发送工具；收到发送回执后，由面板自动附图，不在正文抄写回执、哈希或地址。会话产物使用本会话的文件访问地址。禁止猜测文件名、哈希、会话 ID 或应用前缀，禁止复制示例地址。没有可用工具结果时仅回复文字。不要内嵌本机文件系统路径、base64 或 MEDIA: 标签。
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

// Do not truncate here: only the gateway knows the resolved route and its tools.
export function buildChatHistory(session, systemPrompt) {
  const history = [{ role: 'system', content: systemPrompt }];
  for (const message of session.messages || []) {
    if (message.active !== false && ['user', 'assistant'].includes(message.role)) {
      history.push({ role: message.role, content: historyContent(message) });
    }
  }
  return history;
}

function historyContent(message) {
  if (message.role !== 'assistant' || typeof message.content !== 'string') return message.content;
  return message.content.replace(/^!\[([^\]\n]*)\]\((?:\/app\/[\w-]+)?\/api\/workspace-ui\/session-sticker\/[\w-]+\/(?:stickers\/)?[a-f0-9]{64}\.(?:gif|webp|jpe?g|png)\)[ \t]*$/gm,
    (_, caption) => `（表情${caption ? `：${caption.slice(0,40)}` : ''}）`);
}

/* 一条消息真正被送出去的 token 量（只有 role+content 会进请求，tool_calls/tool_name 不上）
   —— 进度条必须按这个数算，否则又是「显示 56%、实际 129%」那种自欺。 */
export function messageTokens(m) {
  const c = m && m.content;
  if (Array.isArray(c)) return 4 + c.reduce((n, part) => n + (part?.type === 'image_url' ? 1500 : estimateTokens(part?.text || '')), 0);
  const text = typeof c === 'string' ? c : (c == null ? '' : JSON.stringify(c));
  return estimateTokens(text) + 4;
}
