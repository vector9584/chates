/* 验证 avatar-crop.js 的裁切框数学：把 _read() 的逻辑单独复现并断言。
 * 关键不变量：裁切框永远是正方形（宽高相等），且完全落在图内。 */
import assert from 'node:assert';

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

// 复刻 avatar-crop.js 里 _read 的逻辑
function readCrop(natW, natH, size, cx, cy) {
  const cropSide = Math.min(natW, natH) * size;
  const halfX = cropSide / 2 / natW, halfY = cropSide / 2 / natH;
  const _cx = clamp(cx, halfX, 1 - halfX), _cy = clamp(cy, halfY, 1 - halfY);
  // 复刻修复后的像素级夹取
  const sx = clamp(_cx * natW - cropSide / 2, 0, Math.max(0, natW - cropSide));
  const sy = clamp(_cy * natH - cropSide / 2, 0, Math.max(0, natH - cropSide));
  return { size, x: sx / natW, y: sy / natH, cropSide, natW, natH };
}

// 按 _read 输出换算回像素框，验不变量
function toPixels(c) {
  const side = Math.min(c.natW, c.natH) * c.size;
  const sx = c.x * c.natW, sy = c.y * c.natH;
  return { sx, sy, w: side, h: side, right: sx + side, bottom: sy + side };
}

const cases = [
  { name: '800x400 居中 size=1',     natW: 800, natH: 400, size: 1,    cx: .5,  cy: .5 },
  { name: '800x400 只看左半',        natW: 800, natH: 400, size: 1,    cx: .1,  cy: .5 },
  { name: '800x400 只看右半',        natW: 800, natH: 400, size: 1,    cx: .9,  cy: .5 },
  { name: '800x400 缩放 2 倍',       natW: 800, natH: 400, size: .5,   cx: .5,  cy: .5 },
  { name: '800x400 缩放 4 倍取左上', natW: 800, natH: 400, size: .25,  cx: 0,   cy: 0 },
  { name: '竖图 400x800',            natW: 400, natH: 800, size: 1,    cx: .5,  cy: .5 },
  { name: '正方 500x500',            natW: 500, natH: 500, size: 1,    cx: .5,  cy: .5 },
  { name: '极端 1000x100 size=1',    natW: 1000, natH: 100, size: 1,   cx: .5,  cy: .5 },
];

let pass = 0, fail = 0;
for (const t of cases) {
  const c = readCrop(t.natW, t.natH, t.size, t.cx, t.cy);
  const p = toPixels(c);
  const square = Math.abs(p.w - p.h) < 1e-9;
  const inBounds = p.sx >= -1e-6 && p.sy >= -1e-6 &&
                   p.right <= t.natW + 1e-6 && p.bottom <= t.natH + 1e-6;
  const ok = square && inBounds;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${t.name}: 框 ${p.w.toFixed(1)}x${p.h.toFixed(1)} @(${p.sx.toFixed(1)},${p.sy.toFixed(1)}) 方=${square} 在图内=${inBounds}`);
  if (ok) pass++; else fail++;
}

// 决定性断言：800x400 缩放到 size=1 时，框必须是 400x400（短边），而不是 800x800
const c = readCrop(800, 400, 1, .5, .5);
const p = toPixels(c);
assert.strictEqual(p.w, 400, '裁切边长应等于短边 400');
console.log(`\n短边口径: 800x400 → 裁 ${p.w}px（应 400）✓`);

// 缩放必须等比：size=.5 只改边长，不改比例
const c2 = readCrop(800, 400, .5, .5, .5);
const p2 = toPixels(c2);
assert.strictEqual(p2.w, 200, 'size=.5 边长应 200');
console.log(`缩放口径: size=.5 → 裁 ${p2.w}px（应 200）✓`);

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
