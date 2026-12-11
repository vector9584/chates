/* 外部访问 · 面板侧（2026-12-06 精简版）
 *
 * 位置：维护 → 运行状态 → 运行服务 → 「外部访问」行
 *   齿轮 ⚙ → 填用户名 + 密码 → 提交 = 提交申请
 *   旁边「访问」链接由后端返回当前网关地址。
 *   开关：绿=已通过，橙=待审/连不上，灰=未开启
 */
(function () {

  function api(path) {
    // 三种入口都要拼对前缀：
    //   /app/chates/...   → 面板挂在子路径下
    //   /remote/...       → 经外部网关访问
    //   /                  → 直连
    var base = window.CHATES_BASE_PATH || '';
    if (!base) {
      var p = location.pathname;
      if (/^\/app\/chates/.test(p)) base = '/app/chates';
      else if (/^\/remote(\/|$)/.test(p)) base = '/remote';
    }
    return base + path;
  }
  function token() {
    return (window.monitorToken || localStorage.getItem('monitorToken') || '');
  }
  function $(id) { return document.getElementById(id); }

  async function call(path, body) {
    var r = await fetch(api(path), {
      method: body ? 'POST' : 'GET',
      cache: 'no-store',
      headers: Object.assign({ 'X-Monitor-Token': token() },
        body ? { 'Content-Type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined,
    });
    var d = null;
    try { d = await r.json(); } catch (_) {}
    if (!r.ok || (d && d.ok === false)) throw new Error((d && d.error) || ('HTTP ' + r.status));
    return d || {};
  }

  function paint(s) {
    var on = !!s.enabled;
    var warn = on && (s.phase === 'pending' || s.phase === 'error');
    var t = $('extAccessToggle');
    if (t) {
      t.setAttribute('aria-checked', on ? 'true' : 'false');
      // 与 Gateway/Dashboard 两个开关完全同一套：只 classList.toggle('on')，
      // 颜色由 .toggle.on{background:var(--accent)} 统一给。不写行内 style。
      t.classList.toggle('on', on);
      // 本行独有的第三种状态：开着但还没通过/连不上 → 橙色。这是唯一多出来的东西。
      t.classList.toggle('warn', warn);
      t.title = on ? (s.phase === 'active' ? '已通过，可以访问' : '等待管理员审核 / 连不上网关') : '未开启';
    }
    // 状态字：这是本行比 Gateway 行多出来的那个状态，橙色=待审核/连不上
    var se = $('extAccessStateText');
    if (se) {
      var ph = s.phase || '';
      var txt, cls;
      if (!on) { txt = '未开启'; cls = 'off'; }
      else if (ph === 'active') { txt = '已开通'; cls = ''; }
      else if (ph === 'pending') { txt = '待审核'; cls = 'pending'; }
      else if (ph === 'error') { txt = '连不上网关'; cls = 'error'; }
      else { txt = '未知'; cls = 'pending'; }
      se.textContent = txt;
      se.className = cls;
    }
    var st = $('extAccessUserCount');
    if (st) st.textContent = s.user ? '已设置账号' : '未设置账号';
    var go = $('extAccessOpen');
    if (go) {
      go.hidden = !s.url;
      if (s.url) go.href = s.url;
      else go.removeAttribute('href');
    }
  }

  // 流量使用情况：真实数据在网关（按用户累计字节，月度重置），面板登一次取回来。
  // 读不到就显示「流量 —」并注明原因，不编数字。
  function paintTraffic(t) {
    var el = $('extAccessTraffic');
    if (!el) return;
    if (!t || t.ok === false) {
      el.textContent = '流量 —';
      el.title = (t && t.error) ? ('读取失败：' + t.error) : '暂无数据';
      return;
    }
    var used = Number(t.used_gb || 0).toFixed(2);
    var cap = Number(t.quota_gb || 0);
    if (cap > 0) {
      var pct = Math.min(100, Math.round(used / cap * 100));
      el.textContent = '流量 ' + used + ' / ' + (cap % 1 ? cap : cap.toFixed(0)) + ' GB（' + pct + '%）';
      el.title = '本月已用 ' + used + ' GB，上限 ' + cap + ' GB；用满后网关返回 429，本月不可再访问';
      el.style.color = pct >= 90 ? '#e2555c' : '';
    } else {
      el.textContent = '流量 ' + used + ' GB（不限）';
      el.title = '本月已用 ' + used + ' GB，该账号未设上限';
      el.style.color = '';
    }
  }

  async function refreshTraffic() {
    try {
      paintTraffic(await call('/api/external-access/traffic'));
    } catch (e) {
      paintTraffic({ ok: false, error: String(e && e.message || e) });
    }
  }

  async function refresh() {
    try {
      paint(await call('/api/external-access/status'));
    } catch (e) {
      var st = $('extAccessUserCount');
      if (st) st.textContent = '读取失败';
    }
    refreshTraffic();
  }

  window.toggleExternalAccess = async function () {
    var t = $('extAccessToggle');
    var on = t && t.getAttribute('aria-checked') === 'true';
    if (!on) { window.openExtAccessSettings(); return; }
    if (!await window.ui.confirm('关闭后本面板将停止外部访问。', {
      title: '关闭外部访问', okText: '关闭外部访问', danger: true,
    })) return;
    try { await call('/api/external-access/toggle', { enabled: false }); await refresh(); }
    catch (e) { alert('操作失败：' + e.message); }
  };

  window.openExtAccessSettings = async function () {
    var old = document.getElementById('extAccessModal');
    if (old) { old.querySelector('#eaUser').focus(); return; }

    var mask = document.createElement('div');
    mask.id = 'extAccessModal';
    mask.className = 'ea-mask';
    mask.innerHTML = [
      '<div class="ea-dialog" role="dialog" aria-modal="true">',
      '  <div class="ea-head"><div>',
      '    <h3>外部访问</h3>',
      '    <p class="ea-sub">提交申请后，管理员审核通过即可使用外部访问入口。</p>',
      '  </div><button class="ea-x" aria-label="关闭">×</button></div>',
      '  <div class="ea-body">',
      '    <form class="ea-form" id="eaForm">',
      '      <div class="ea-fields">',
      '        <input class="ea-input" id="eaUser" placeholder="用户名" autocomplete="off" maxlength="32">',
      '        <input class="ea-input" id="eaPass" type="password" placeholder="密码（至少 6 位）" autocomplete="new-password">',
      '        <button class="ea-btn" type="submit">提交申请</button>',
      '      </div>',
      '      <div class="ea-msg" id="eaMsg"></div>',
      '    </form>',
      '  </div>',
      '</div>'
    ].join('');

    document.body.appendChild(mask);
    var username = mask.querySelector('#eaUser');
    var password = mask.querySelector('#eaPass');
    username.focus();
    call('/api/external-access/status').then(function (status) {
      if (mask.isConnected && !username.value && !username.dataset.edited) username.value = status.user || '';
    }).catch(function () {});
    username.addEventListener('input', function () { username.dataset.edited = '1'; });
    mask.querySelector('.ea-x').onclick = function () { mask.remove(); };
    mask.addEventListener('click', function (e) { if (e.target === mask) mask.remove(); });

    function msg(text, kind) {
      var m = mask.querySelector('#eaMsg');
      m.textContent = text || '';
      m.style.color = kind === 'err' ? '#ef4444' : (kind === 'warn' ? '#e2a03f' : '#10b981');
    }

    mask.querySelector('#eaForm').onsubmit = async function (e) {
      e.preventDefault();
      var u = mask.querySelector('#eaUser').value.trim();
      var p = mask.querySelector('#eaPass').value;
      if (!u || !p) { msg('用户名和密码都要填', 'err'); return; }
      if (p.length < 6) { msg('密码至少 6 位', 'err'); return; }
      msg('提交中…', 'warn');
      try {
        var r = await call('/api/external-access/apply', { user: u, password: p });
        if (r.phase === 'active') msg('提交成功，已通过审核。点标题旁的「访问」进去。');
        else msg('提交成功，等待管理员审核。通过后再点「访问」即可。', 'warn');
        if (password.value === p) password.value = '';
        void refresh();
      } catch (err) { msg(err.message, 'err'); }
    };
  };

  document.addEventListener('DOMContentLoaded', function () { setTimeout(refresh, 900); });
  window.addEventListener('hashchange', function () {
    if (/overview|maintenance/.test(location.hash)) setTimeout(refresh, 400);
  });
})();