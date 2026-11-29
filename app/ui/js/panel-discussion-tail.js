/*! panel-discussion-tail.js — 让「专家讨论」气泡复用「对话」面板的轮廓气泡
 *
 * 为什么要有这个文件：
 *   panel-chat-tail.js 是气泡轮廓的真源（一条闭合 path 同时管填充/描边/光晕/跑马灯，
 *   三角 14px 对准头像中线，RO=18 大圆角 / RT=5 小圆角）。但它把选择器写死成
 *   `.chat-body .msg`，讨论页是 `#page-rooms .discussion-message`，直接不生效。
 *
 *   不复制几何、不改那个文件，只在这里：
 *     ① 把讨论页消息临时映射成它认识的形状（借用 hpBuildTailPath / hpTailGeometry）
 *     ② 自己维护 ResizeObserver + MutationObserver，讨论页流式输出时重绘
 *
 *   一旦 panel-chat-tail.js 的几何常量变了，这里自动跟着变，不会走偏。
 */
(function () {
  var G = window.hpTailGeometry;
  var buildPath = window.hpBuildTailPath;
  if (!G || !buildPath) return;      /* 轮廓脚本没加载就不接管，退回 CSS 圆角 */

  var NS = 'http://www.w3.org/2000/svg';
  var PADX = G.PADX, PADY = G.PADY, RING_W = G.RING_W, TAIL = G.TAIL, RO = G.RO, RT = G.RT;

  var ROOT = '#page-rooms';
  var MSG = ROOT + ' .discussion-message';
  var BUB = '.discussion-bubble';

  function ensureDefs() {
    if (document.getElementById('hpSoftGlowSVG')) return;
    var host = document.createElement('div');
    host.id = 'hpSoftGlowSVG';
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
    host.innerHTML = '<svg xmlns="' + NS + '"><defs><filter id="hpSoftGlow" x="-60%" y="-60%" ' +
      'width="220%" height="220%" color-interpolation-filters="sRGB">' +
      '<feGaussianBlur id="hpSoftGlowBlur" stdDeviation="3"/></filter></defs></svg>';
    document.body.appendChild(host);
  }

  function ensureLayers(bub) {
    ensureDefs();
    var svg = bub.querySelector('svg.hp-frame');
    if (!svg) {
      svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('class', 'hp-frame');
      svg.setAttribute('aria-hidden', 'true');
      ['hp-shape', 'hp-halo', 'hp-line'].forEach(function (cls) {
        var p = document.createElementNS(NS, 'path');
        p.setAttribute('class', cls);
        if (cls === 'hp-halo') p.setAttribute('filter', 'url(#hpSoftGlow)');
        svg.appendChild(p);
      });
      bub.insertBefore(svg, bub.firstChild);
    }
    var ring = bub.querySelector('.hp-ring');
    if (!ring) {
      ring = document.createElement('span');
      ring.className = 'hp-ring';
      ring.setAttribute('aria-hidden', 'true');
      bub.insertBefore(ring, svg.nextSibling);
    }
    return { svg: svg, ring: ring };
  }

  function tailTop(H, center) {
    var tt = center - TAIL / 2;
    var lo = RT;
    var hi = H - RO - TAIL;
    if (hi < lo) return Math.max(0, Math.round((H - TAIL) / 2));
    return Math.max(lo, Math.min(hi, tt));
  }

  function draw(m) {
    if (!m || !m.querySelector) return;
    var bub = m.querySelector(BUB);
    if (!bub) return;
    var W = bub.offsetWidth, H = bub.offsetHeight;
    if (!W || !H) return;
    var layers = ensureLayers(bub), svg = layers.svg, ring = layers.ring;

    var side = m.classList.contains('user') ? 'me' : 'them';

    /* 三角中线对准头像垂直中线；讨论页头像在 discussion-message-head 里 */
    var center = 20;
    var av = m.querySelector('.discussion-message-head .pw-avatar') ||
             m.querySelector('.pw-avatar');
    if (av) {
      var ab = av.getBoundingClientRect(), bb = bub.getBoundingClientRect();
      if (ab.height) center = ab.top + ab.height / 2 - bb.top;
    }
    var tt = tailTop(H, center);

    var dPad = buildPath(W, H, side, PADX, tt);
    svg.querySelectorAll('path').forEach(function (p) { p.setAttribute('d', dPad); });
    var boxW = W + 2 * PADX;
    svg.setAttribute('width', boxW);
    svg.setAttribute('height', H);
    svg.setAttribute('viewBox', '0 0 ' + boxW + ' ' + H);

    var CW = W + 2 * PADX, CH = H + 2 * PADY;
    var dCore = buildPath(W, H, side, 0, tt);
    var maskSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + CW + '" height="' + CH +
      '" viewBox="0 0 ' + CW + ' ' + CH + '"><g transform="translate(' + PADX + ',' + PADY + ')">' +
      '<path d="' + dCore + '" fill="none" stroke="#fff" stroke-width="' + RING_W +
      '" stroke-linejoin="round" stroke-linecap="round"/></g></svg>';
    ring.style.setProperty('--hp-mask', 'url("data:image/svg+xml,' + encodeURIComponent(maskSvg) + '")');

    var blur = document.getElementById('hpSoftGlowBlur');
    if (blur) {
      var cs = getComputedStyle(m), v = parseFloat(cs.getPropertyValue('--hp-glow-blur'));
      blur.setAttribute('stdDeviation', (isNaN(v) ? 3 : v).toString());
    }
    m.dataset.hpW = W; m.dataset.hpH = H; m.dataset.hpTT = tt;
  }

  function drawAll(root) {
    (root || document).querySelectorAll(MSG).forEach(draw);
  }

  var ro = null;
  function observe() {
    var box = document.querySelector(ROOT + ' .discussion-history');
    if (!box || !window.ResizeObserver) return;
    if (ro) ro.disconnect();
    var pending = new Set(), raf = 0;
    ro = new ResizeObserver(function (entries) {
      entries.forEach(function (e) { pending.add(e.target); });
      if (raf) return;
      raf = requestAnimationFrame(function () {
        raf = 0;
        pending.forEach(function (el) {
          var m = el.closest ? el.closest('.discussion-message') : null;
          if (m) draw(m);
        });
        pending.clear();
      });
    });
    box.querySelectorAll('.discussion-message ' + BUB).forEach(function (b) { ro.observe(b); });
  }

  function watch() {
    var box = document.querySelector(ROOT + ' .discussion-history');
    if (!box || box.dataset.hpWatched === '1') return;
    box.dataset.hpWatched = '1';
    new MutationObserver(function (muts) {
      var hit = new Set();
      muts.forEach(function (mu) {
        mu.addedNodes.forEach(function (n) {
          if (n.nodeType !== 1) return;
          if (n.classList && n.classList.contains('discussion-message')) hit.add(n);
          n.querySelectorAll && n.querySelectorAll('.discussion-message').forEach(function (x) { hit.add(x); });
        });
      });
      if (!hit.size) return;
      hit.forEach(draw);
      observe();
    }).observe(box, { childList: true, subtree: true });
  }

  window.hpDiscussionTailWatch = function () {
    if (!document.querySelector(ROOT + ' .discussion-history')) return;
    watch(); drawAll(); observe();
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { setTimeout(window.hpDiscussionTailWatch, 300); });
  } else {
    setTimeout(window.hpDiscussionTailWatch, 300);
  }
})();
