(function () {
  'use strict';
  if (window.__compressInit) return;
  window.__compressInit = 1;

  const endpoint = '/api/chat/compress';
  const request = (sid, body) => api(endpoint, 'POST', {session_id:sid, ...body});
  const list = sid => api('/api/sessions/compressed?id=' + encodeURIComponent(sid), 'GET');
  const number = n => Number(n || 0).toLocaleString();
  const node = (tag, text, cls) => {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    if (cls) el.className = cls;
    return el;
  };
  function refresh(sid) {
    if (typeof _hdrMetricCache === 'object') delete _hdrMetricCache[sid];
    if (typeof _hdrArchiveCache === 'object') delete _hdrArchiveCache[sid];
    if (currentSession === sid) {
      loadSessionMessages(sid, true);
      if (typeof updateHeader === 'function') updateHeader();
    }
  }
  function args(raw) {
    const s = String(raw || '').trim();
    const keep = s.match(/(?:^|\s)(?:here|--keep|保留)\s+(\d+)(?=\s|$)/);
    return {preview:true, keep_last:keep ? Number(keep[1]) : 0,
      focus:s.replace(keep?.[0] || /^$/, '').replace(/(?:^|\s)(?:--preview|-p|预览)(?=\s|$)/g, '').trim()};
  }
  const stages = {starting:'准备压缩', summarizing:'分段摘要', merging:'合并摘要', saving:'写入会话'};
  function renderTask(sid, box, status, task) {
    if (!box.el.isConnected) return;
    const result = task?.result;
    if (task?.status === 'done') {
      status.textContent = `已完成 · ${number(result.before_tokens)} → ${number(result.after_tokens)} tokens${result.model ? ' · ' + result.model : ''}`;
      refresh(sid);
    } else if (task?.status === 'error') {
      status.textContent = task.error || '压缩失败';
    } else if (task?.status === 'running') {
      status.textContent = (stages[task.stage] || '正在压缩') + (task.total ? ` · ${task.completed || 0}/${task.total}` : '');
      setTimeout(async () => {
        if (!box.el.isConnected) return;
        try { renderTask(sid, box, status, (await request(sid, {action:'status'})).task); }
        catch (e) { status.textContent = e.message; }
      }, 1200);
    }
  }
  async function open(sid, raw, recordsOnly) {
    const body = node('div');
    const status = node('p', '正在读取…', 'muted');
    status.setAttribute('aria-live', 'polite');
    body.append(status);
    const box = ui.modal({title:recordsOnly ? '压缩记录' : '会话上下文', body, className:'context-panel', width:560,
      actions:recordsOnly ? [{text:'关闭'}] : [{text:'压缩记录', onClick(close) {close(); window.openCompressArchive(sid);}}, {text:'关闭'}]});
    try {
      if (recordsOnly) {
        const {batches} = await list(sid);
        if (!box.el.isConnected) return;
        status.textContent = batches.length ? `${batches.length} 批手动压缩原文` : '暂无手动压缩原文';
        const search = node('input');
        search.type = 'search';
        search.placeholder = '搜索已展开的原文';
        search.setAttribute('aria-label', search.placeholder);
        search.oninput = () => {
          const query = search.value.trim().toLocaleLowerCase();
          body.querySelectorAll('pre').forEach(el => { el.hidden = !el.textContent.toLocaleLowerCase().includes(query); });
        };
        if (batches.length) body.append(search);
        for (const entry of batches) {
          const batch = node('details');
          batch.append(node('summary', `${new Date(entry.at).toLocaleString()} · ${entry.removed} 条 · ${number(entry.before_tokens)} → ${number(entry.after_tokens)} tokens`));
          batch.addEventListener('toggle', async () => {
            if (!batch.open || batch.dataset.loaded) return;
            batch.dataset.loaded = 'yes';
            try {
              const {batch:data} = await api('/api/sessions/compressed/batch?' + new URLSearchParams({id:sid, file:entry.file}), 'GET');
              if (data.summary) batch.append(node('pre', data.summary, 'compress-summary'));
              for (const message of data.messages || []) batch.append(node('pre', `${message.role}\n${typeof message.content === 'string' ? message.content : JSON.stringify(message.content)}`, 'compress-summary'));
              search.oninput();
            } catch (e) { delete batch.dataset.loaded; status.textContent = e.message; }
          });
          body.append(batch);
        }
        return;
      }
      const {task} = await request(sid, {action:'status'});
      if (!box.el.isConnected) return;
      if (task?.status === 'running') return renderTask(sid, box, status, task);
      if (task?.status === 'done' || task?.status === 'error') renderTask(sid, box, status, task);
      const quote = await request(sid, args(raw));
      if (!box.el.isConnected) return;
      if (!task) status.textContent = '';
      const details = node('dl');
      const row = (name, value) => details.append(node('dt', name, 'muted'), node('dd', value));
      row('上下文估算', `${number(quote.before_tokens)} → 约 ${number(quote.estimate_after_tokens)} tokens`);
      row('会话原文', `压缩 ${quote.removed} 条 · 保留最近 ${quote.kept} 条`);
      row('摘要配置', [quote.auxiliary.provider, quote.auxiliary.model].filter(Boolean).join(' / '));
      row('费用估算', quote.cost.amount_usd != null ? `约 US$${quote.cost.amount_usd}（首选线路）` : quote.cost.status === 'included' ? '首选线路含在订阅内；备用线路费用另计' : '未知（没有可信报价；备用线路费用可能不同）');
      row('模型用量估算', `约 ${number(quote.estimated_input_tokens)} 输入 / ${number(quote.estimated_output_tokens)} 输出 tokens · ${quote.calls} 次，不含重试`);
      body.append(details);
      const button = node('button', '确认压缩', 'btn primary');
      button.type = 'button';
      button.disabled = quote.blocked;
      if (quote.blocked) status.textContent = '会话正在回复或有排队消息。';
      button.onclick = async () => {
        button.disabled = true;
        try {
          const {task:started} = await request(sid, {quote_id:quote.quote_id});
          button.remove();
          renderTask(sid, box, status, started);
        } catch (e) { status.textContent = e.message; }
      };
      body.append(button);
    } catch (e) { body.append(node('p', e.message, 'muted')); if (status.textContent === '正在读取…') status.remove(); }
  }
  window.runCompress = (raw, sid = currentSession) => {
    if (!sid) return;
    const detail = /^(?:详情|--detail|detail)$/.test(String(raw || '').trim());
    return open(sid, raw, detail);
  };
  window.openCompressArchive = sid => open(sid || currentSession, '', true);
  window.compressArchiveChip = async sid => (await list(sid)).batches.length;
})();
