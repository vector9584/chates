/* 2026-12-07（主人第 13 条）：「我把 chates 重启了」——重启只换服务端进程，
   浏览器标签页里跑的还是几天前加载的 JS。旧版的 barHTML 只认结束态、根本不产出
   .sb-detail，于是「处理中没有换线信息」「展开是空的」在新代码上线后依然不变。
   主人不会为这个手动刷新，所以让页面自己发现、自己换。
   判据：抓一份新的 index.html，把里面每个 <script src="...?v=xxx"> 的版本号和本页
   已加载的比对，对不上（含新增文件）就是陈旧页。
   动作：空闲时直接 reload；正在处理/正在打字就往后拖，绝不打断。 */
(function () {
  if (window.__UI_SELF_UPDATE_OFF__) return;
  var CHECK_MS = 60000;
  var RETRY_MS = 180000;
  var LAST = 'ui-self-update-at';
  var RE = /<script[^>]*src="([^"]+\.js)(?:\?v=([^"&]+))?"/g;

  function versionsFromHtml(html) {
    var out = {}, m;
    RE.lastIndex = 0;
    while ((m = RE.exec(html))) out[m[1].replace(/^\.?\//, '')] = m[2] || '';
    return out;
  }

  function versionsInPage() {
    var out = {};
    var list = document.querySelectorAll('script[src]');
    for (var i = 0; i < list.length; i++) {
      var src = list[i].getAttribute('src') || '';
      var path = src.split('?')[0].replace(/^\.?\//, '');
      if (!/\.js$/.test(path)) continue;
      var v = (src.match(/[?&]v=([^&]+)/) || [])[1] || '';
      out[path] = v;
    }
    return out;
  }

  /* 只比 fresh 里有的文件：本页动态加载的模块不在 index.html 里，不能算差异；
     但 fresh 里有、本页没有 = 新增文件，必须刷。 */
  function diffVersions(fresh, cur) {
    var out = [];
    for (var k in fresh) {
      if (!(k in cur)) out.push(k);
      else if (cur[k] !== fresh[k]) out.push(k);
    }
    return out;
  }

  function busy() {
    /* 正在跑回合：状态条带 sb-tool，刷新会打断他正在看的换线过程 */
    if (document.querySelector('.msg-statusbar.sb-tool')) return true;
    if (document.querySelector('.msg-statusbar[data-sb^="live"]')) return true;
    var input = document.getElementById('chatInput');
    if (input && String(input.value || '').trim()) return true;
    /* 询问卡没答完、或者有打开的面板/对话框时不动 */
    if (document.querySelector('.clarify-card')) return true;
    if (document.querySelector('dialog[open], .modal.show, .sheet.show')) return true;
    return false;
  }

  function reloadSoon() {
    try {
      var last = Number(sessionStorage.getItem(LAST) || 0);
      /* 防止「刷完还是旧版本」导致反复重载 */
      if (Date.now() - last < 120000) return;
      sessionStorage.setItem(LAST, String(Date.now()));
    } catch (e) {}
    location.reload();
  }

  function check() {
    fetch('index.html?ts=' + Date.now(), { cache: 'no-store', credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.text() : ''; })
      .then(function (html) {
        if (!html || html.indexOf('<script') < 0) return;
        var stale = diffVersions(versionsFromHtml(html), versionsInPage());
        if (!stale.length) return;
        window.__uiStale = stale;
        if (busy()) { setTimeout(check, RETRY_MS); return; }
        reloadSoon();
      })
      .catch(function () {});
  }

  window.__uiSelfUpdate = { check: check, diff: diffVersions, fromHtml: versionsFromHtml };
  setTimeout(check, 15000);
  setInterval(check, CHECK_MS);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) check(); });
})();
