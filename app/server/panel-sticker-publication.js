const sticker = /^(?:\/app\/[\w-]+)?\/api\/workspace-ui\/session-sticker\/([\w-]+)\/(?:stickers\/)?([a-f0-9]{64}\.(?:gif|png|webp|jpe?g))$/;
const image = /^!\[([^\]\n]*)\]\([ \t]*<?([^\s<>()]+)>?(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?[ \t]*\)$/;
const managed = /^(?:\/app\/[\w-]+)?\/(?:api\/workspace-ui\/session-sticker(?:\/|$)|data\/(?:xxx\.png(?:$|[?#])|assets\/(?:nekowhale-stickers|whale-stickers|sticker-sent)\/|tmp\/sticker_text\/))/i;

export function createStickerPublication({sessionId, basePath, readable}) {
  let pending = '';
  const issued = new Set();
  let published = false;
  const markdown = (filename, alt = '表情') => `![${alt}](${basePath}/api/workspace-ui/session-sticker/${sessionId}/${filename})`;
  const key = url => {
    const match = sticker.exec(url);
    return match?.[1] === sessionId ? match[2] : null;
  };
  function observeTool(event) {
    if (event.tool !== 'terminal' || event.status !== 'completed') return;
    try {
      const args = typeof event.args === 'string' ? JSON.parse(event.args) : event.args;
      if (!/(?:^|[\s/])sticker_send\.py(?:\s|$)/.test(args?.command || '')) return;
      const result = typeof event.result === 'string' ? JSON.parse(event.result) : event.result;
      if (result?.exit_code !== 0 || typeof result.output !== 'string') return;
      const receipt = /^\[STICKER-SENT\] ([\w-]+) ([a-f0-9]{64}\.(?:gif|png|webp|jpe?g))$/m.exec(result.output);
      if (receipt) { if (receipt[1] === sessionId) issued.add(receipt[2]); return; }
      if (!/^\[VERIFY\].*\b200\b.*\bimage\//m.test(result.output)) return;
      for (const line of result.output.split('\n')) {
        if (!line.startsWith('[USE] ')) continue;
        const filename = key(image.exec(line.slice(6).trim())?.[2] || '');
        if (filename) issued.add(filename);
      }
    } catch { /* An incomplete tool payload is not a publication receipt. */ }
  }
  function publish(raw) {
    const match = image.exec(raw);
    if (!match || !managed.test(match[2])) return raw;
    const filename = key(match[2]);
    if (filename && issued.has(filename) && readable(filename)) {
      if (published) return '';
      published = true;
      return markdown(filename, match[1]);
    }
    return '（图片未发布：没有可核验的发送记录）';
  }
  return {
    observeTool,
    push(delta, end = false) {
      pending += delta;
      let out = '';
      while (pending) {
        const start = pending.indexOf('![');
        if (start < 0) {
          const keep = !end && pending.endsWith('!') ? 1 : 0;
          out += pending.slice(0, pending.length - keep);
          pending = keep ? '!' : '';
          break;
        }
        out += pending.slice(0, start);
        pending = pending.slice(start);
        const stop = pending.search(/[\n)]/);
        if (stop < 0 && !end && pending.length < 2048) break;
        if (stop < 0) {
          out += '\\!';
          pending = pending.slice(1);
        } else {
          out += publish(pending.slice(0, stop + 1));
          pending = pending.slice(stop + 1);
        }
      }
      if (end && !published) {
        const filename = [...issued].find(readable);
        if (filename) { published = true; out += '\n\n' + markdown(filename); }
      }
      return out;
    },
  };
}