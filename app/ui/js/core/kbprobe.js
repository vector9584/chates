/* kbprobe —— 临时诊断：只在 ?kbprobe=1 时启用，采键盘态真实数值。
   用完即删，不进版本库。 */
(function () {
  if (location.search.indexOf('kbprobe=1') < 0) return;

  var de = document.documentElement;
  var buf = [];

  function snap(tag) {
    var cp = document.querySelector('.chat-composer');
    var inp = document.getElementById('chatInput');
    var vv = window.visualViewport || {};
    var cr = cp ? cp.getBoundingClientRect() : null;
    var cs = cp ? getComputedStyle(cp) : null;
    buf.push({
      t: Math.round(performance.now()),
      tag: tag || '',
      vvH: Math.round(vv.height || 0),
      vvTop: Math.round(vv.offsetTop || 0),
      innerH: window.innerHeight,
      clientH: de.clientHeight,
      kbH: getComputedStyle(de).getPropertyValue('--kb-h').trim(),
      cpTop: cr ? Math.round(cr.top) : null,
      cpBottom: cr ? Math.round(cr.bottom) : null,
      cpH: cr ? Math.round(cr.height) : null,
      cpBottomCss: cs ? cs.bottom : null,
      valLen: inp ? inp.value.length : 0,
      active: (document.activeElement && document.activeElement.id) || '',
      kb: document.body.classList.contains('mobile-keyboard-open') ? 1 : 0,
      maxScroll: Math.max(0, de.scrollHeight - de.clientHeight),
      scY: Math.round(window.scrollY),
      memo: window.__kbMemo || 0,
      armed: window.__kbArmed ? 1 : 0
    });
    if (buf.length > 400) buf.shift();
  }

  var timer = setInterval(function () { snap(''); }, 120);

  ['focus', 'blur', 'input'].forEach(function (t) {
    document.addEventListener(t, function (e) {
      if (e.target && (e.target.id === 'chatInput' || e.target.closest && e.target.closest('.chat-composer')))
        snap(t);
    }, true);
  });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', function () { snap('vv-resize'); });
    window.visualViewport.addEventListener('scroll', function () { snap('vv-scroll'); });
  }
  window.addEventListener('resize', function () { snap('win-resize'); });

  function flush() {
    if (!buf.length) return;
    var payload = { kind: 'kbprobe', ua: navigator.userAgent, ts: new Date().toISOString(), frames: buf.slice(-200) };
    buf = [];
    var _u = (typeof window.apiUrl === 'function') ? window.apiUrl('/api/client-diag') : '/api/client-diag';
    fetch(_u, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).catch(function () {});
  }
  setInterval(flush, 5000);
  window.addEventListener('pagehide', function () { try { flush(); } catch (e) {} });
})();
