import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 降级胶囊：本轮换过路时，气泡上必须出现「本轮降级 · X」。
 *
 * 背景（2026-12-06）：主人问「按理来说你这个回我的消息应该是降级处理了吧，
 * 为什么气泡没有胶囊提醒」。查出来两头都断：
 *
 *   1. 适配层 compose.js 三处 `cb.onInfo(p.info)` 只传字符串，
 *      monitor 发的 fallback_to / auth_failed 到不了前端；
 *   2. 判定靠正则从中文文案里抠，只认「切换备选」「已切到」，
 *      而凭证失效（401/403）那句是「「X」凭证失效（HTTP 403），立刻切下一路」，
 *      一个字都对不上 —— 欠费换路这种最常见的降级，界面上永远是空的。
 *
 * 本文件直接加载 app/ui/js/chat/tabs.js 里的真实函数，不复制逻辑。
 */
import { describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TABS = path.resolve(__dirname, '../app/ui/js/chat/tabs.js');

/** 从源文件里切出一个顶层函数的完整源码（按大括号配对）。 */
function cutFunction(src: string, name: string): string {
  const start = src.indexOf(name);

  if (start < 0) {throw new Error(`源文件里找不到 ${name}`);}
  const open = src.indexOf('{', start);
  let depth = 0;
  let end = -1;

  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') {depth++;}
    else if (src[i] === '}') {
      depth--;

      if (depth === 0) { end = i + 1;

 break; }
    }
  }

  if (end < 0) {throw new Error(`${name} 大括号没配对`);}

  return src.slice(start, end);
}

const src = fs.readFileSync(TABS, 'utf8');
const bsSource=fs.readFileSync(path.resolve(__dirname,'../app/ui/js/chat/bubble-status.js'),'utf8');
const w:any={}; new Function('window',bsSource)(w);
const load = new Function('BubbleStatus', `${cutFunction(src,'function flagsHTML(')}
${cutFunction(src,'function setBubbleFlags(')}
return {setBubbleFlags};`);
const stubStatus=w.BubbleStatus;
describe('setBubbleFlags —— 端到端写进 DOM', () => {
  /* 2026-12-06：setBubbleFlags 已改成「整块 outerHTML 替换」来根除双层嵌套，
     所以桩也要按真实 DOM 语义工作 —— 旧的 insertAdjacentHTML 桩只认
     html.includes('msg-flags')，而 flagsHTML() 产出的是 <div class="msg-flags">，
     能命中；但保留它会把「写法一旦变回 append 就假绿」。这里改用最小 DOM 树：
     节点有 className / outerHTML / parentNode / remove()，容器识别走 className。 */
  function makeRoot() {
    const kids: any[] = [];

    const bub: any = {
      className: 'msg-bubble',
      parentNode: null,
      get children() { return kids; },
      insertAdjacentHTML(_pos: string, html: string) {
        kids.push(mkNode(html));
      },
      querySelector(sel: string) {
        const want = sel.replace(':scope > ', '');
        const hit = kids.find((k) => k.className.split(/\s+/).includes(want.replace(/^\./, '')));

        return hit || null;
      },
    };

    bub.parentNode = { removeChild() {} };

    function mkNode(html: string) {
      const cls = /class="([^"]+)"/.exec(html)?.[1] || '';

      const node: any = {
        className: cls,
        _html: html,
        parentNode: bub,
        get outerHTML() { return node._html; },
        set outerHTML(v: string) {
          node._html = v;
          node.className = /class="([^"]+)"/.exec(v)?.[1] || '';
        },
        remove() {
          const i = kids.indexOf(node);

          if (i >= 0) {kids.splice(i, 1);}
        },
      };

      return node;
    }

    return {
      querySelector(sel: string) {
        if (sel === '.msg-bubble') {return bub;}

        return bub.querySelector(sel);
      },
      _bub: bub,
      _kids: kids,
    };
  }

  const {setBubbleFlags}=load(stubStatus);
  it('凭证错误与含斜杠、间隔号的线路名进状态条，不再创建换路胶囊',()=>{
    const name='8YES/国模 · 0.13x', root=makeRoot();
    const t={phase:'stopped',attempts:[{name:'甲',status:'requested',reasons:['凭证失效 403']},{name,status:'requested',reasons:[]}]};
    const html=w.BubbleStatus.barHTML(t);expect(html).toContain(name);expect(html).toContain('403');expect(html).not.toMatch(/成功|已收到正文/);
    setBubbleFlags(root,[{key:'degraded',label:name}]);expect(root._kids).toHaveLength(0);
  });
  it('重复渲染只留下一个胶囊容器',()=>{const root=makeRoot(),flags=[{key:'failed'}];setBubbleFlags(root,flags);setBubbleFlags(root,flags);expect(root._kids).toHaveLength(1);expect(root._kids[0].outerHTML.match(/msg-flags/g)).toHaveLength(1);});
  it('空 flags 不建容器（不留空壳）', () => {
    const root = makeRoot();
    setBubbleFlags(root, []);
    expect((root as any)._kids.length).toBe(0);
  });
});

/* ── 2026-12-07（主人第 6/9 条）：降级只能住在状态条里 ──────────────────
   以前靠每条渲染路径自己记得删：tabs.js 删过一次，panel-durable.js 的流式那条
   压根没删 —— 于是气泡底下挂一枚「🔀本轮降级」，刷一次才消失。现在收口到唯一
   出口 BubbleStatus.flagsHTML 拒绘，谁漏都画不出来。 */
const BS = path.resolve(__dirname, '../app/ui/js/chat/bubble-status.js');
const bsSrc = fs.readFileSync(BS, 'utf8');

const realFlagsHTML = new Function('chipHTML', `
  ${cutFunction(bsSrc, 'function flagsHTML(')}
  return flagsHTML;
`)((f: any) => `<span class="chip">${f.label}</span>`);

describe('BubbleStatus.flagsHTML —— 降级不进胶囊层', () => {
  it('只有降级 → 一个 chip 都不生成', () => {
    expect(realFlagsHTML([{ key: 'degraded', label: '本轮降级 · 8YES' }])).toBe('');
    expect(realFlagsHTML([{ type: 'degraded', label: '降级 · GPT' }])).toBe('');
  });

  it('混合 → 压缩和降级均剔除，普通胶囊外壳只有一层', () => {
    const html = realFlagsHTML([
      { key: 'degraded', label: '本轮降级 · 8YES' },
      { key: 'compressed', label: '已压缩' },
      { key: 'failed', label: '回复失败' },
    ]);

    expect(html).toContain('回复失败');
    expect(html).not.toContain('已压缩');
    expect(realFlagsHTML([{ type: 'compressed', label: '已压缩' }])).toBe('');
    expect(html).not.toContain('降级');
    expect(html.match(/msg-flags/g)?.length).toBe(1);
  });
});

/* ── 流式收尾：整块替换，不再 div.msg-flags > div.msg-flags ─────────────
   flagsHTML() 自带外壳，往已存在的 .msg-flags 里 innerHTML 就是套两层。
   这里直接跑 panel-durable.js 里那段真实代码，用最小 DOM 影子验层数。 */
const PD = path.resolve(__dirname, '../app/ui/js/panel-durable.js');
const pdSrc = fs.readFileSync(PD, 'utf8');

const paintSrc = pdSrc.slice(
  pdSrc.indexOf("const flagsBox=bubble.querySelector(':scope > .msg-flags');"),
  pdSrc.indexOf('/* 刷新回来时 view.live 是空的'),
);

function makeBubble() {
  const kids: any[] = [];

  return {
    kids,
    querySelector: (sel: string) => (sel === ':scope > .msg-flags'
      ? kids.find((k) => k.cls === 'msg-flags' && k.alive) || null
      : null),
    insertAdjacentHTML: (_pos: string, html: string) => {
      const cls = /class="([^"]+)"/.exec(html)?.[1] || '';

      kids.push({
        cls, html, alive: true,
        get outerHTML() { return this.html; },
        set outerHTML(v: string) {
          this.html = v;
          this.cls = /class="([^"]+)"/.exec(v)?.[1] || '';
          this.alive = !!this.html.trim();
        },
        remove() { this.alive = false; this.html = ''; },
      });
    },
  };
}

const paint = new Function('bubble', 'TURN_END_LABELS', 'flagsHTML', '_mk', paintSrc);

function render(flags: any[]) {
  const bubble = makeBubble();

  paint(bubble, { 执行已中断: 1 }, realFlagsHTML, { flags });

  return bubble;
}

describe('流式收尾 —— chip 层永远只有一层', () => {
  it('只有降级时不建容器', () => {
    expect(render([{ key: 'degraded', label: '本轮降级 · 8YES' }]).kids.length).toBe(0);
  });

  it('重复绘制不叠层，且新 chip 生效', () => {
    const bubble = render([{ key: 'compressed', label: '已压缩' }]);

    paint(bubble, { 执行已中断: 1 }, realFlagsHTML, { flags: [{ key: 'compressed', label: '已压缩' }, { key: 'task', label: '任务' }] });
    const html = bubble.kids.filter((k) => k.alive).map((k) => k.html).join('');

    expect(html.match(/msg-flags/g)?.length).toBe(1);
    expect(html).toContain('任务');
  });
});

/* ── 2026-12-07（主人第 10 条）：第四档是 xhigh，不是空档 high ──────────
   实测 gpt-6.2-sol 上 medium/high 连 reasoning_tokens 字段都没有，只有 xhigh
   真思考。老会话存的 high/max/ultra 必须归一，否则滑块掉回「关」。 */
const MP = path.resolve(__dirname, '../app/ui/js/core/mini-popup.js');
const mpSrc = fs.readFileSync(MP, 'utf8');
const levelsSrc = mpSrc.slice(mpSrc.indexOf('var REASONING_LEVELS = ['), mpSrc.indexOf('];', mpSrc.indexOf('var REASONING_LEVELS = [')) + 2);

const lv = new Function(`
  ${levelsSrc}
  ${cutFunction(mpSrc, 'function _lvAlias(')}
  ${cutFunction(mpSrc, 'function reasoningIndexOf(')}
  return { REASONING_LEVELS, _lvAlias, reasoningIndexOf };
`)() as any;

describe('思考强度四档 —— 顶档是 xhigh', () => {
  it('四格滑块，第四格 = 极致 / xhigh', () => {
    expect(lv.REASONING_LEVELS).toHaveLength(4);
    expect(lv.REASONING_LEVELS[3].id).toBe('xhigh');
    expect(lv.REASONING_LEVELS[3].t).toBe('极致');
  });

  it('老值 high/max/ultra 归一到同一格（不掉回「关」）', () => {
    for (const old of ['high', 'max', 'ultra']) {
      expect(lv._lvAlias(old)).toBe('xhigh');
      expect(lv.reasoningIndexOf(old)).toBe(3);
    }
  });
});
