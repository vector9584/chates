/* 头像裁剪框 2026-12-03
 * 起因：GIF 头像不过 canvas（会丢动画），以前整张长图直接上传，
 * 显示时被 -s.webp 缩略图裁成方形，用户无法决定裁到哪，脸经常被切掉。
 * 本模块给静态图做 canvas 交互裁剪（拖动 + 缩放，512 方图输出）；
 * GIF 走另一条路：只算裁切参数(crop_x/crop_y/crop_size 归一化 0~1)交给服务端
 * Pillow 裁方后再缩略，动画不丢。
 *
 * 依赖：宿主页面提供 E()、apiUrl()、monitorToken、fail()、ui.toast()
 * 用法：window.pwCropAvatar(file, {aspect:1, output:512}).then(function(result){
 *         result.blob   静态图裁剪后的 PNG Blob（GIF/需要服务端裁时是原 file）
 *         result.crop   {x,y,size} 0~1 归一化正方形区域，静态图也为 null 更省事
 *         result.animated 是否动图
 *       });  用户取消时 resolve(null)
 */
(function () {
  'use strict';

  var MIN_ZOOM = 1, MAX_ZOOM = 4;

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

  /* 读图片尺寸：GIF 只取首帧定尺寸，动画靠服务端保 */
  function loadImage(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () { resolve({ img: img, url: url }); };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('这张图片解不开，换一张或转成 PNG 再传')); };
      img.src = url;
    });
  }

  /* 裁剪框：容器固定方形边长 BOX，图按 cover 摆放，可拖动可缩放。
     状态用归一化坐标保存，输出时按原图尺寸换算，避免 DPR 误差。 */
  function buildCropUI(loaded, file, opts) {
    var img = loaded.img, BOX = opts.box || 280, OUT = opts.output || 512;

    var wrap = document.createElement('div');
    wrap.className = 'pwc-wrap';
    wrap.innerHTML =
      '<div class="pwc-box" style="width:' + BOX + 'px;height:' + BOX + 'px">' +
        '<img class="pwc-img" alt="" draggable="false">' +
        '<div class="pwc-mask"><span></span></div>' +
        '<div class="pwc-frame"></div>' +
      '</div>' +
      '<div class="pwc-ctrls">' +
        '<label class="pwc-zoom"><span>缩放</span>' +
          '<input type="range" min="' + MIN_ZOOM + '" max="' + MAX_ZOOM + '" step="0.01" value="1">' +
        '</label>' +
        '<button type="button" class="btn sm pwc-reset">居中</button>' +
      '</div>' +
      '<p class="pwc-tip"></p>';

    var imgEl = wrap.querySelector('.pwc-img');
    var rangeEl = wrap.querySelector('input[type=range]');
    var tipEl = wrap.querySelector('.pwc-tip');
    imgEl.src = loaded.url;

    /* 归一化状态：size = 裁切边长占原图短边的比例（1 = 整张短边），cx/cy = 裁切中心（0~1） */
    var st = { size: 1, cx: 0.5, cy: 0.5 };

    /* 缩放倍数只影响 size：1 倍 = 尽可能大（短边全用），4 倍 = 只取 1/4 */
    function sizeFromZoom(z) { return 1 / z; }
    function zoomFromSize(s) { return 1 / s; }

    /* 把归一化状态画到 DOM：先算图上裁切框的像素位置，再反推 img 的位移和缩放 */
    function render() {
      var natW = img.naturalWidth || img.width, natH = img.naturalHeight || img.height;
      var cropSide = Math.min(natW, natH) * st.size;      // 裁切边长（原图像素）
      // 裁切中心不能越界，保证裁切框完全落在图内
      var halfX = cropSide / 2 / natW, halfY = cropSide / 2 / natH;
      st.cx = clamp(st.cx, halfX, 1 - halfX);
      st.cy = clamp(st.cy, halfY, 1 - halfY);

      // 图在 BOX 里的显示尺寸：让「裁切边长」正好铺满 BOX
      var scale = BOX / cropSide;
      var dispW = natW * scale, dispH = natH * scale;
      // 让裁切中心对齐 BOX 中心
      var offX = BOX / 2 - st.cx * dispW;
      var offY = BOX / 2 - st.cy * dispH;

      imgEl.style.width = dispW + 'px';
      imgEl.style.height = dispH + 'px';
      imgEl.style.left = offX + 'px';
      imgEl.style.top = offY + 'px';
      rangeEl.value = zoomFromSize(st.size);
    }

    /* 拖动：pointer events，鼠标和触摸统一 */
    var drag = null;
    function onDown(ev) {
      ev.preventDefault();
      drag = { x: ev.clientX, y: ev.clientY, cx: st.cx, cy: st.cy };
      wrap.querySelector('.pwc-box').setPointerCapture && wrap.querySelector('.pwc-box').setPointerCapture(ev.pointerId);
    }
    function onMove(ev) {
      if (!drag) return;
      var natW = img.naturalWidth || img.width, natH = img.naturalHeight || img.height;
      var cropSide = Math.min(natW, natH) * st.size;
      var scale = BOX / cropSide;
      // 像素位移换算成归一化位移
      st.cx = drag.cx - (ev.clientX - drag.x) / (natW * scale);
      st.cy = drag.cy - (ev.clientY - drag.y) / (natH * scale);
      render();
    }
    function onUp() { drag = null; }

    var boxEl = wrap.querySelector('.pwc-box');
    boxEl.addEventListener('pointerdown', onDown);
    boxEl.addEventListener('pointermove', onMove);
    boxEl.addEventListener('pointerup', onUp);
    boxEl.addEventListener('pointercancel', onUp);
    /* 滚轮缩放：桌面顺手 */
    boxEl.addEventListener('wheel', function (ev) {
      ev.preventDefault();
      var z = zoomFromSize(st.size) * (ev.deltaY > 0 ? 0.94 : 1.06);
      st.size = sizeFromZoom(clamp(z, MIN_ZOOM, MAX_ZOOM));
      render();
    }, { passive: false });

    rangeEl.addEventListener('input', function () {
      st.size = sizeFromZoom(Number(rangeEl.value));
      render();
    });
    wrap.querySelector('.pwc-reset').onclick = function () {
      st.size = 1; st.cx = 0.5; st.cy = 0.5; render();
    };

    render();

    /* GIF：不裁，只把参数交给服务端 */
    if (opts.animated) {
      tipEl.textContent = '拖动选择动图的中心区域。GIF 在服务端裁切，动画会保留。';
    } else {
      tipEl.textContent = '拖动调整位置，滚轮或滑块缩放。输出为 ' + OUT + '×' + OUT + ' 方图。';
    }

    wrap._read = function () {
      var natW = img.naturalWidth || img.width, natH = img.naturalHeight || img.height;
      var cropSide = Math.min(natW, natH) * st.size;
      var halfX = cropSide / 2 / natW, halfY = cropSide / 2 / natH;
      var cx = clamp(st.cx, halfX, 1 - halfX), cy = clamp(st.cy, halfY, 1 - halfY);
      // 归一化到 0~1：size 相对短边，x/y 是裁切框左上角相对整图的比例。
      // 再夹一道像素级边界——归一化来回换算有浮点误差，直接在这里保证不越界。
      var sx = clamp(cx * natW - cropSide / 2, 0, Math.max(0, natW - cropSide));
      var sy = clamp(cy * natH - cropSide / 2, 0, Math.max(0, natH - cropSide));
      return {
        size: st.size,
        x: sx / natW,
        y: sy / natH,
        natW: natW, natH: natH
      };
    };
    wrap._canvas = function () {
      var c = wrap._read();
      var canvas = document.createElement('canvas');
      canvas.width = canvas.height = OUT;
      var ctx = canvas.getContext('2d');
      var sx = c.x * c.natW, sy = c.y * c.natH, side = Math.min(c.natW, c.natH) * c.size;
      ctx.drawImage(img, sx, sy, side, side, 0, 0, OUT, OUT);
      return canvas;
    };
    return wrap;
  }

  /**
   * 打开裁剪框。返回 Promise：
   *   静态图 → {blob: 裁剪后的 PNG, crop: null, animated:false}
   *   GIF    → {blob: 原 file,  crop: {x,y,size}, animated:true}
   *   取消   → null
   */
  window.pwCropAvatar = function (file, options) {
    options = options || {};
    var animated = file.type === 'image/gif';
    return loadImage(file).then(function (loaded) {
      return new Promise(function (resolve) {
        var overlay = document.createElement('div');
        overlay.className = 'pwc-overlay';
        overlay.innerHTML =
          '<div class="pwc-dialog" role="dialog" aria-label="裁剪头像">' +
            '<div class="pwc-head">裁剪头像</div>' +
            '<div class="pwc-body"></div>' +
            '<div class="pwc-foot">' +
              '<button type="button" class="btn pwc-cancel">取消</button>' +
              '<button type="button" class="btn primary pwc-ok">使用这张</button>' +
            '</div>' +
          '</div>';
        var cropUI = buildCropUI(loaded, file, {
          animated: animated,
          output: options.output || 512,
          box: Math.min(280, Math.max(180, window.innerWidth - 140))
        });
        overlay.querySelector('.pwc-body').appendChild(cropUI);
        document.body.appendChild(overlay);

        function done(result) {
          URL.revokeObjectURL(loaded.url);
          overlay.remove();
          document.removeEventListener('keydown', onKey);
          resolve(result);
        }
        function onKey(ev) {
          if (ev.key === 'Escape') { ev.preventDefault(); done(null); }
        }
        document.addEventListener('keydown', onKey);
        overlay.querySelector('.pwc-cancel').onclick = function () { done(null); };
        overlay.addEventListener('mousedown', function (ev) {
          if (ev.target === overlay) done(null);
        });

        overlay.querySelector('.pwc-ok').onclick = function () {
          var btn = this;
          btn.disabled = true;
          try {
            if (animated) {
              var c = cropUI._read();
              done({
                blob: file,
                animated: true,
                crop: {
                  x: +c.x.toFixed(6),
                  y: +c.y.toFixed(6),
                  size: +c.size.toFixed(6)
                }
              });
              return;
            }
            var canvas = cropUI._canvas();
            canvas.toBlob(function (blob) {
              btn.disabled = false;
              if (!blob) { btn.textContent = '使用这张'; fail(new Error('裁剪失败，换一张试试')); return; }
              done({ blob: blob, animated: false, crop: null });
            }, 'image/png');
          } catch (e) {
            btn.disabled = false;
            fail(e);
          }
        };
      });
    });
  };
})();
