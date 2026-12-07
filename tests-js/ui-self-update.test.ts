import fs from 'node:fs';
import vm from 'node:vm';

import {describe,expect,it} from 'vitest';

/* 2026-12-07：陈旧的标签页不会自己发现服务端换了前端 —— 主人重启了 chates，
   浏览器里跑的还是几天前的 JS，于是「处理中没有换线信息」「展开是空的」
   在新代码上线后依旧。这里只验判据本身：版本表怎么比、新增文件算不算陈旧。 */
function load() {
  const sandbox: any = {
    window: {},
    document: {querySelectorAll: () => [], addEventListener: () => {}, hidden: false},
    setTimeout: () => 0,
    setInterval: () => 0,
    fetch: () => Promise.reject(new Error('no network in test')),
    location: {reload: () => {}},
    sessionStorage: {getItem: () => null, setItem: () => {}},
  };

  sandbox.window.__uiSelfUpdate = undefined;

  vm.runInNewContext(
    fs.readFileSync(new URL('../app/ui/js/panel-self-update.js', import.meta.url), 'utf8'),
    sandbox,
  );

  return sandbox.window.__uiSelfUpdate;
}

const html = (...tags: string[]) => tags.map(t => `<script src="${t}" defer></script>`).join('\n');

describe('陈旧前端自愈', () => {
  const api = load();

  it('从 index.html 里抽出每个脚本的版本号', () => {
    const v = api.fromHtml(html('js/a.js?v=aaaaaaaaaa', 'js/b.js?v=bbbbbbbbbb'));
    expect(v['js/a.js']).toBe('aaaaaaaaaa');
    expect(v['js/b.js']).toBe('bbbbbbbbbb');
  });

  it('版本号不同 = 陈旧', () => {
    const fresh = api.fromHtml(html('js/a.js?v=newnewnew', 'js/b.js?v=same'));
    expect(api.diff(fresh, {'js/a.js': 'oldoldold', 'js/b.js': 'same'})).toEqual(['js/a.js']);
  });

  it('服务端新增了文件 = 陈旧（否则新模块永远不加载）', () => {
    const fresh = api.fromHtml(html('js/a.js?v=same', 'js/panel-self-update.js?v=cccccc'));
    expect(api.diff(fresh, {'js/a.js': 'same'})).toEqual(['js/panel-self-update.js']);
  });

  it('页面动态加载的额外脚本不算陈旧', () => {
    const fresh = api.fromHtml(html('js/a.js?v=same'));
    expect(api.diff(fresh, {'js/a.js': 'same', 'js/lazy-chunk.js': 'zzz'})).toEqual([]);
  });

  it('一致时不触发刷新', () => {
    const fresh = api.fromHtml(html('js/a.js?v=same'));
    expect(api.diff(fresh, {'js/a.js': 'same'})).toEqual([]);
  });
});
