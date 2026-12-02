(function(){
 'use strict';
 var root=document.querySelector('#page-rooms .page-body'),rooms=[],room=null,messages=[],cursor=null,selected='',archived=false,loading=false,requestSeq=0,sendBusy=false,lastRevision=-1,follow=true,loadSeq=0,historyMode=false,draftVersions={},draftTimers={},draftBusy={},draftLoaded={},draftConflicts={};
 function el(tag,text,cls){var n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;}
 function uuid(){return crypto.randomUUID?crypto.randomUUID():'r-'+Date.now()+'-'+Math.random().toString(36).slice(2);}
 async function api(path,method,body){await fetchToken();var response=await fetch(apiUrl(path),{method:method||'GET',headers:{'Content-Type':'application/json','X-Monitor-Token':monitorToken||''},body:body?JSON.stringify(body):undefined});var data=await response.json();if(!response.ok||data.ok===false||data.error)throw Object.assign(Error(data.error||(data.conflict?'另一设备保存了不同的草稿':'讨论操作失败')),{data:data});return data;}
 function local(key,fallback){try{return JSON.parse(localStorage.getItem(key)||'null')||fallback;}catch(_){return fallback;}}
 function write(key,value){try{localStorage.setItem(key,JSON.stringify(value));}catch(_){status.textContent='浏览器无法保存草稿，请保持页面打开。';}}
 var header=document.querySelector('#page-rooms .page-header');header.replaceChildren();header.append(el('h1','专家讨论'));
 var fresh=el('button','新建讨论','btn primary'),refresh=el('button','刷新','btn');fresh.onclick=function(){createDialog();};refresh.onclick=function(){load();};var headerActs=el('div',undefined,'page-actions');headerActs.append(refresh,fresh);header.append(headerActs);
 root.replaceChildren();root.classList.add('is-discussion');var layout=el('div',undefined,'discussion-layout'),side=el('aside',undefined,'discussion-side'),list=el('div',undefined,'discussion-list');
var railHead=el('div',undefined,'discussion-rail-head'),searchWrap=el('div',undefined,'discussion-filter'),search=el('input');search.type='search';search.placeholder='搜索标题 / 专家 / 内容';search.className='discussion-search';search.setAttribute('aria-label','搜索讨论');searchWrap.append(search);/* 2026-11-29 第十二次：抽屉关不掉。
   移动端抽屉打开后铺满左侧 280px，把触发它的汉堡一起盖住了，
   侧栏里又没有任何关闭控件 —— 只能切页面才能关。
   加一个明确的关闭按钮（只在抽屉态显示），并把 railHead 变成两栏。 */
var railClose=el('button',undefined,'discussion-rail-close');
railClose.type='button';railClose.title='关闭列表';railClose.setAttribute('aria-label','关闭讨论列表');
railClose.innerHTML='<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
railClose.onclick=function(){layout.classList.remove('rail-open');};
railHead.append(searchWrap,railClose);/* 2026-11-29：筛选条——主人说筛选没做，这里补成真过滤。 */
var chips=el('div',undefined,'discussion-chips'),chipState={state:'all',expert:'all'};/* 2026-11-29：筛选项跟分组同一套口径，不再按人数切 */
/* 2026-11-29 第十二次：删掉底部 scope 下拉后，「已归档」的入口挪到这里，
   否则归档功能就没有地方能看到了。 */
[['all','全部'],['active','进行中'],['none','待邀请'],['archived','已归档']].forEach(function(def){
  var b=el('button',def[1],'discussion-chip'+(def[0]==='all'?' on':''));
  b.type='button';b.dataset.expert=def[0];
  b.onclick=function(){chipState.expert=def[0];
    [...chips.querySelectorAll('[data-expert]')].forEach(function(x){x.classList.toggle('on',x.dataset.expert===def[0]);});
    renderList();};
  chips.append(b);});railHead.append(chips);
var railScroll=el('div',undefined,'discussion-rail-scroll'),tree=el('nav',undefined,'discussion-tree');railScroll.append(tree);
/* 2026-11-29 第十二次：删掉右下角那个「全部」下拉。
   主人：「右下角那个全部也删了」——它是「正在使用 / 已归档」的切换，
   藏在侧栏底部、长得像按钮、实际是个 select，和顶部 chips 重复且难用。
   scope 保留成游离元素：load()/archive() 里还在同步它的 value，
   整个删掉会 ReferenceError，所以只解除它和 DOM 的关系。 */
var railFoot=el('div',undefined,'discussion-rail-foot'),footCount=el('span',''),scope=el('select');
railFoot.append(footCount);
side.append(railHead,railScroll,railFoot);
var railToggle=el('button',undefined,'btn discussion-rail-toggle');railToggle.type='button';railToggle.title='讨论列表';railToggle.setAttribute('aria-label','展开讨论列表');railToggle.innerHTML='<svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M3.4 5.4h13.2M3.4 10h9M3.4 14.6h13.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';railToggle.onclick=function(){layout.classList.toggle('rail-open');};
 var main=el('div',undefined,'discussion-main'),top=el('div',undefined,'discussion-head'),meta=el('div','','discussion-members'),dhPath=el('div','协作 / 专家讨论','discussion-dh-path'),actions=el('div',undefined,'discussion-actions');
 /* 2026-11-29：正文头部照 #page-kb 的 .arc-doc-head 重做——
    左图标块 / 中间 路径+标题+meta 三段 / 右侧图标按钮组，整块 --bg1 底 + 底边线。 */
 var dhIcon=el('div',undefined,'discussion-dh-icon');dhIcon.innerHTML='<svg width="17" height="17" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M3 5.5h6.5l1.6 2H17v7.5H3z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M6.5 12h7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
 var dhMain=el('div',undefined,'discussion-dh-main');
 var title=el('h2','选择或新建讨论');title.className='discussion-dh-title';
 var dhMeta=el('div',undefined,'discussion-dh-meta');dhMeta.append(meta);
 dhMain.append(dhPath,title,dhMeta);
 /* 2026-11-29 第四次：头部按钮改成「对话/知识库」那套 32x32 图标按钮。
    原来 5 个文字方块（11px、透明底、灰边框）挤在一行 293px 里，很丑。 */
 var ICON={
  settings:'<svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="2.6" stroke="currentColor" stroke-width="1.5"/><path d="M10 3.2v2M10 14.8v2M3.2 10h2M14.8 10h2M5.2 5.2l1.4 1.4M13.4 13.4l1.4 1.4M14.8 5.2l-1.4 1.4M6.6 13.4l-1.4 1.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  members:'<svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="8" cy="7.4" r="2.6" stroke="currentColor" stroke-width="1.5"/><path d="M3.4 15.2c.5-2.3 2.3-3.5 4.6-3.5s4.1 1.2 4.6 3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><path d="M14.4 6.2v3.6M12.6 8h3.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  notes:'<svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M4.6 3.6h7.2l3.6 3.6v9.2H4.6z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M11.6 3.8V7.4h3.6M7 10.4h5.4M7 13.2h3.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  export:'<svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M10 3.4v8.2M6.8 8.6L10 11.8l3.2-3.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M4.4 13.4v2.2h11.2v-2.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  archive:'<svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true"><rect x="3.4" y="4.4" width="13.2" height="3" rx="1" stroke="currentColor" stroke-width="1.5"/><path d="M4.8 7.4v8.2h10.4V7.4M8.2 10.6h3.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'
 };

var ICON_MAP={};
/* 2026-11-29 第十一次：改成图标 + 文字后，这里不能再用 innerHTML 整体重写，
   否则文字会被图标冲掉（第八次 notes/archive 就是这样把图标冲没的）。
   改为只更新内部的两个 span。 */
function setIconBtnLabel(btn,label,key,badge){
  ICON_MAP[key]=ICON_MAP[key]||ICON[key];
  btn.title=label;btn.setAttribute('aria-label',label);
  var glyph=btn.querySelector('.discussion-icon-glyph');
  if(glyph)glyph.innerHTML=ICON_MAP[key];
  var txt=btn.querySelector('.discussion-icon-text');
  if(txt)txt.textContent=label;
  var old=btn.querySelector('.discussion-icon-badge');
  if(old)old.remove();
  if(badge!==undefined&&badge!==null){
    var b=document.createElement('span');b.className='discussion-icon-badge';
    b.textContent=String(badge);btn.appendChild(b);
  }
}
 /* 2026-11-29 第八次：弹层改用站内现成组件
    主人：「你那个讨论设置面板咋做的啊，还是丑啊，你不知道弹出框有组件吗？」
    —— 确实有。base.css:1369-1370 定义了 .modal-backdrop / .modal-panel，
    ui-kit.css 开头也写明「弹窗骨架仍复用 .modal-backdrop/.modal-panel」。
    我之前自己写了一套 .navigation-dialog，把 dialog 元素当普通容器用，
    padding 0、控件全走浏览器默认，等于绕开组件重造。

    dialogShell 把 <dialog> 包成组件的三段结构：
      .modal-panel  >  .modal-head(h3 + 关闭) / .modal-body / .modal-foot
    依然用 <dialog> 元素装（保留 showModal 的原生遮罩与 Esc 关闭），
    但外观与骨架全部走 .modal-panel。 */
 var dialogShell=function(label){
   var d=el('dialog',undefined,'modal-dialog'),panel=el('div',undefined,'modal-panel');
   var head=el('div',undefined,'modal-head'),title=el('h3',label);
   var x=el('button',undefined,'modal-close');x.type='button';x.setAttribute('aria-label','关闭');x.innerHTML='&times;';
   head.append(title,x);
   var body=el('div',undefined,'modal-body'),foot=el('div',undefined,'modal-foot');
   panel.append(head,body,foot);d.append(panel);
   x.onclick=function(){d.close();};
   d.onclose=function(){d.remove();};
   return {dialog:d,body:body,foot:foot};
 };

 /* 2026-11-29 第十一次：按钮必须有可见文字。
     主人：「这一排按钮怎么没有文字说明，不要只弄一个图标」——
     之前只有 title，鼠标悬停才出提示，触屏等于没有说明。
     改成「图标 + 文字」，title 保留作补充。 */
 var mkIconBtn=function(label,key){
   var b=el('button',undefined,'btn discussion-icon-btn');
   b.type='button';b.title=label;b.setAttribute('aria-label',label);
   var ic=el('span',undefined,'discussion-icon-glyph');ic.innerHTML=ICON[key];
   var tx=el('span',undefined,'discussion-icon-text');tx.textContent=label;
   b.append(ic,tx);
   return b;
 };
 var settings=mkIconBtn('讨论设置','settings'),members=mkIconBtn('添加专家','members'),notes=mkIconBtn('讨论笔记','notes'),exportButton=mkIconBtn('导出','export'),archive=mkIconBtn('归档','archive');
 actions.append(settings,members,notes,exportButton,archive);
 top.append(dhIcon,dhMain,actions);
 /* 2026-11-29 第八次：删掉 discussion-compact。
     主人截图里「标题上面还有一个汉堡」就是它 —— 和 rail-toggle 功能重复（都是开讨论列表），
     CSS 里 display:none 和 display:inline-flex 两条同优先级规则打架，后者赢了。
     不从源头删掉，光改 CSS 永远会有一方压不住。头部本来也不折叠了，它没有存在理由。 */
 top.prepend(railToggle);
 var status=el('div','','discussion-status');status.setAttribute('role','status');var runs=el('div',undefined,'discussion-runs'),history=el('div',undefined,'discussion-history'),more=el('button','查看更早消息','btn'),body=el('div',undefined,'discussion-messages');var latest=el('button','返回最新讨论','btn');latest.hidden=true;latest.onclick=function(){historyMode=false;select(selected,true);};history.append(more,body,latest);
 var form=el('form',undefined,'discussion-compose'),choose=el('div',undefined,'discussion-choices'),rounds=el('select'),roundLabel=el('label','讨论轮次');rounds.setAttribute('aria-label','讨论轮次');[1,2,3].forEach(function(n){var o=el('option',n+' 轮');o.value=n;rounds.append(o);});roundLabel.append(rounds);var input=el('textarea');input.id='discussionInput';input.rows=2;input.placeholder='描述问题与目标；成员按顺序阅读前面的回复并继续讨论。';input.setAttribute('aria-label','讨论内容');var send=el('button','发送讨论','btn primary');send.type='submit';var toolbar=el('div',undefined,'discussion-compose-actions'),attach=el('button','添加附件','btn');attach.type='button';/* 2026-11-29：专家勾选/轮次/附件从底部折叠面板提到正文顶部常驻条——
   主人要求 discussion-choices 放到顶部，不再需要点「参与设置」才看见。 */
var topbar=el('div',undefined,'discussion-topbar'),topbarLead=el('div','参与专家','discussion-topbar-label');topbar.append(topbarLead,choose,roundLabel,attach);toolbar.append(send);form.append(input,toolbar);main.append(top,topbar,status,runs,history,form);layout.append(side,main);root.append(layout);
 archived=local('panel-discussion-archived',false);scope.value=archived?'archived':'active';selected=local('panel-selected-discussion','');scope.onchange=function(){saveDraft();archived=scope.value==='archived';write('panel-discussion-archived',archived);selected='';room=null;layout.classList.remove('rail-open');load();};search.oninput=function(){renderList();};
 function draftKey(){return 'panel-discussion-draft:'+(selected||'none');}
 function saveDraft(){if(!selected||!room||room.id!==selected)return;var id=selected;write(draftKey(),{text:input.value,members:[...choose.querySelectorAll('input:checked')].map(n=>n.value),rounds:Number(rounds.value),base_revision:draftVersions[id]||0,synced:false});clearTimeout(draftTimers[id]);draftTimers[id]=setTimeout(()=>pushDraft(id),350);}
 async function pushDraft(id){if(draftBusy[id]||!draftLoaded[id]||draftConflicts[id])return;var draft=local('panel-discussion-draft:'+id,{});draftBusy[id]=true;try{var result=await api('/api/panel-rooms/'+id+'/draft','PUT',{revision:draftVersions[id]||0,text:draft.text||'',options:{members:draft.members,rounds:draft.rounds||1}});draftVersions[id]=result.draft.revision;var current=local('panel-discussion-draft:'+id,{});if(JSON.stringify(current)!==JSON.stringify(draft))draftTimers[id]=setTimeout(()=>pushDraft(id),10);else write('panel-discussion-draft:'+id,{...current,base_revision:result.draft.revision,synced:true});}catch(error){if(error.data?.conflict){draftConflicts[id]=error.data.draft;if(id===selected)showDraftConflict(id);}else if(id===selected)status.textContent=error.message+'；草稿已保存在此浏览器。';}finally{draftBusy[id]=false;}}
 async function pullDraft(id){try{var result=await api('/api/panel-rooms/'+id+'/draft'),draft=result.draft;draftVersions[id]=draft.revision;draftLoaded[id]=true;var cached=local('panel-discussion-draft:'+id,null),remote={text:draft.text,members:draft.options.members,rounds:draft.options.rounds||1,base_revision:draft.revision,synced:true};if(!cached||cached.synced){write('panel-discussion-draft:'+id,remote);if(id===selected)restoreDraft();}else if(cached.text!==draft.text&&(cached.base_revision||0)!==draft.revision){draftConflicts[id]=draft;if(id===selected)showDraftConflict(id);}else{clearTimeout(draftTimers[id]);draftTimers[id]=setTimeout(()=>pushDraft(id),20);}if(draft.conflicts.length){draftConflicts[id]=draft;if(id===selected)showDraftConflict(id);}}catch(error){if(id===selected)status.textContent=error.message+'；本地草稿已保留。';}}
 function showDraftConflict(id){status.replaceChildren(el('span','另一设备保存了不同的讨论草稿。'));var resolve=el('button','查看并合并草稿','btn');resolve.onclick=function(){var remote=draftConflicts[id],d=el('dialog',undefined,'navigation-dialog');d.setAttribute('aria-label','合并讨论草稿');d.append(el('h2','合并讨论草稿'));var content=el('textarea');content.rows=8;content.setAttribute('aria-label','合并后的内容');var texts=[local('panel-discussion-draft:'+id,{}).text,remote.text,...remote.conflicts.map(c=>c.text)];content.value=[...new Set(texts.filter(Boolean))].join('\n\n');d.append(content);var save=el('button','保存合并草稿'),close=el('button','稍后处理'),feedback=el('p');close.onclick=()=>{d.close();d.remove();};save.onclick=async()=>{save.disabled=true;close.disabled=true;try{var result=await api('/api/panel-rooms/'+id+'/draft','PUT',{revision:remote.revision,text:content.value,options:remote.options,resolve_key:remote.conflicts[0]?.key});draftVersions[id]=result.draft.revision;delete draftConflicts[id];var cached=local('panel-discussion-draft:'+id,{});cached.text=content.value;cached.synced=true;write('panel-discussion-draft:'+id,cached);if(id===selected){restoreDraft();status.textContent='讨论草稿已合并保存';}d.close();d.remove();if(result.draft.conflicts.length){draftConflicts[id]=result.draft;if(id===selected)showDraftConflict(id);}}catch(error){feedback.textContent=error.message;if(error.data?.draft)remote=error.data.draft;}finally{save.disabled=false;close.disabled=false;}};d.append(feedback,save,close);document.body.append(d);d.showModal();};status.append(resolve);}

 function restoreDraft(){var draft=local(draftKey(),{});input.value=draft.text||'';rounds.value=String(draft.rounds||1);choose.querySelectorAll('input').forEach(n=>n.checked=draft.members?draft.members.includes(n.value):true);}
 /* 输入框行为对齐对话那条（compose.js 的 autoResize / onKey）：
    高度跟着内容长、桌面 Enter 发送 Shift+Enter 换行、窄屏回车换行、
    输入法组词期间的 Enter 是选字不是发送。原来只有 Ctrl+Enter，
    打字打一半想换行得先想起来按 Shift，跟对话那边手感对不上。 */
 function autoGrow(){input.style.height='auto';input.style.height=Math.min(input.scrollHeight,168)+'px';}
 input.oninput=function(){saveDraft();autoGrow();};
 rounds.onchange=saveDraft;
 input.onkeydown=function(event){
   if(event.isComposing||event.keyCode===229)return;
   if(event.key!=='Enter'||event.shiftKey)return;
   /* 窄屏回车留给换行，发送只认按钮；Ctrl/Cmd+Enter 在窄屏仍算发送 */
   if(window.innerWidth<=820&&!(event.ctrlKey||event.metaKey))return;
   event.preventDefault();form.requestSubmit();
 };
 autoGrow();
 history.onscroll=function(){follow=history.scrollHeight-history.scrollTop-history.clientHeight<60;};
 /* 2026-11-29 第九次：分组改成按真实状态分，不再按人数切
     主人：「专家讨论和多人讨论区别是什么？不要乱分类」

     原来：members>=6 叫「多人讨论」，1~5 叫「专家讨论」，0 叫「未邀请专家」。
     同一个东西（一个讨论房间）按人数起了三个名字，6 个人和 5 个人没有任何
     本质差别，纯粹是我拍脑袋分的。而且「专家讨论」既是页面名又是分组名，
     用户看到的标题和分组同名，但指向不同东西。

     改成两个真实状态：
       进行中   —— 有邀请成员、没归档
       待邀请   —— 还没邀任何专家
     归档单独一组。分组名不再和页面名重名。 */
 /* 真触屏才常显消息按钮。@media (hover:none) 在无头/部分桌面环境误判，
   一律走这里判断。 */
 (function(){try{if(window.matchMedia&&window.matchMedia('(pointer: coarse)').matches&&('ontouchstart' in window)){
   document.documentElement.classList.add('is-touch');}}catch(e){}})();
function groupOf(item){
   if(item.archived_at||archived)return '已归档';
   return (item.members&&item.members.length)?'进行中':'待邀请';
 }
function haystack(item){var parts=[item.title];(item.members||[]).forEach(function(m){parts.push(m.label||m.name||'');});if(item.summary)parts.push(item.summary);if(item.last_message)parts.push(item.last_message);return parts.join(' ').toLowerCase();}
function renderList(){tree.replaceChildren();var kw=(search.value||'').trim().toLowerCase();var shown=rooms.filter(function(item){if(kw&&haystack(item).indexOf(kw)<0)return false;var n=(item.members||[]).length;if(chipState.expert==='active')return n>=1;if(chipState.expert==='none')return n===0;return true;});footCount.textContent=shown.length+' / '+rooms.length+' 个讨论';
if(!rooms.length){tree.append(el('p',archived?'没有归档的讨论':'新建讨论，邀请专家一起分析问题。','discussion-empty'));return;}
if(!shown.length){var why=search.value?('没有匹配「'+search.value+'」的讨论'):'当前筛选下没有讨论';var reset=el('button','清除筛选','btn discussion-chip');reset.type='button';reset.onclick=function(){search.value='';chipState.expert='all';[...chips.querySelectorAll('[data-expert]')].forEach(function(x){x.classList.toggle('on',x.dataset.expert==='all');});renderList();};var wrap=el('div',undefined,'discussion-empty');wrap.append(el('p',why),reset);tree.append(wrap);return;}
var order=['进行中','待邀请','已归档'],groups={};shown.forEach(function(item){var g=groupOf(item);(groups[g]||(groups[g]=[])).push(item);});
order.forEach(function(name){var items=groups[name];if(!items||!items.length)return;var sec=el('section',undefined,'discussion-group'),head=el('button',undefined,'discussion-group-head'),caret=el('span',undefined,'discussion-caret'),nameEl=el('span',name,'discussion-group-name'),countEl=el('span',String(items.length),'discussion-group-n');caret.innerHTML='<svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true"><path d="M3 1.5L7 5l-4 3.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';head.type='button';head.append(caret,nameEl,countEl);var kids=el('div',undefined,'discussion-kids');caret.classList.add('is-open');head.onclick=function(){var closed=kids.hidden;kids.hidden=!closed;caret.classList.toggle('is-open',closed);head.setAttribute('aria-expanded',String(closed));};
items.forEach(function(item){var row=el('button',undefined,'discussion-item'+(item.id===selected?' on':''));row.type='button';var ico=el('span',undefined,'discussion-ti');ico.innerHTML='<svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M2 2.5h8M2 6h8M2 9.5h5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';var body=el('span',undefined,'discussion-item-body'),ti=el('span',item.title,'discussion-item-title'),mt=el('span',item.members.length+' 位专家 · '+item.message_count+' 条消息','discussion-item-meta');body.append(ti,mt);row.append(ico,body);row.onclick=function(){saveDraft();select(item.id);layout.classList.remove('rail-open');};kids.append(row);});
sec.append(head,kids);tree.append(sec);});}
 async function load(){
  var seq=++loadSeq,selection=requestSeq;try{var data=await api('/api/panel-rooms?archived='+(archived?'1':'0'));if(seq!==loadSeq||selection!==requestSeq)return;rooms=data.rooms;renderList();if(!data.storage_ok)status.textContent='讨论存储异常，执行已暂停。';if(!rooms.some(r=>r.id===selected))selected=rooms[0]?.id||'';if(selected)await select(selected,true);else empty();}
  catch(error){status.textContent=error.message;}
 }
 function empty(){room=null;title.textContent=archived?'没有归档的讨论':'创建一场专家讨论';meta.textContent='每位成员独立会话，使用选择时的专家设定。';body.replaceChildren();runs.replaceChildren();actions.hidden=true;form.hidden=true;more.hidden=true;}
 async function select(id,preserve){
  /* 2026-11-29 第十二次：移动端点了条目，抽屉要自动收起来，
     否则选完还挡着半屏，得手动关。桌面端 rail-open 不存在，无副作用。 */
  layout.classList.remove('rail-open');
  var restore=!room||room.id!==id||!preserve;var seq=++requestSeq;historyMode=false;latest.hidden=true;selected=id;currentRoom=id;write('panel-selected-discussion',id);lastRevision=-1;status.replaceChildren();
  try{var data=await api('/api/panel-rooms/'+encodeURIComponent(id));if(seq!==requestSeq)return;room=data.room;messages=data.messages;cursor=data.before;lastRevision=room.revision;renderList();renderRoom(restore);follow=true;history.scrollTop=history.scrollHeight;if(restore)await pullDraft(id);}
  catch(error){status.textContent=error.message;}
 }
 function renderRoom(restore){
  actions.hidden=false;form.hidden=!!room.archived_at;title.textContent=room.title;meta.textContent=room.members.map(m=>m.label).join(' · ')+(room.model?' · '+room.model:'');settings.hidden=!!room.archived_at;members.hidden=!!room.archived_at;
 /* 图标按钮不能被 textContent 覆写，文字/数字放进 .discussion-icon-badge */
 setIconBtnLabel(archive,room.archived_at?'恢复讨论':'归档','archive');
 setIconBtnLabel(notes,'讨论笔记','notes',(room.shared_memory||[]).filter(n=>!n.archived_at).length);
  var previous=[...choose.querySelectorAll('input:checked')].map(n=>n.value);choose.replaceChildren();room.members.forEach(function(member){var label=el('label'),checkbox=el('input');checkbox.type='checkbox';checkbox.value=member.key;checkbox.checked=restore||previous.includes(member.key);checkbox.onchange=saveDraft;label.append(checkbox,el('span',member.label));choose.append(label);});if(restore)restoreDraft();
  renderMessages();renderRuns();more.hidden=!cursor;send.disabled=sendBusy;
 }
 function renderMessages(){
  var opened=new Set([...body.querySelectorAll('details[open]')].map(n=>n.dataset.id));var oldTop=history.scrollTop,oldHeight=history.scrollHeight,existing=new Map([...body.children].filter(n=>n.dataset.messageId).map(n=>[n.dataset.messageId,n])),fragment=document.createDocumentFragment();
  messages.forEach(function(message){
   var signature=JSON.stringify(message),cached=existing.get(message.id);if(cached&&cached._signature===signature){fragment.append(cached);return;}
   var article=el('article',undefined,'discussion-message '+message.kind);article.dataset.messageId=message.id;article._signature=signature;var head=el('div',undefined,'discussion-message-head');
   /* 头像单一来源（2026-11-19）：自己发的消息实时读 workspace.identity，不再用消息里存的快照；
      专家/协调者仍用各自成员图标。 */
   var isMe=message.kind==='user',live=isMe&&window.pwLiveIdentity?window.pwLiveIdentity():null;
   var avSrc=(live&&live.user_avatar)||message.avatar||(isMe?'👤':'🤖');
   var avatar=el('span',undefined,'pw-avatar');if(/^\/api\/workspace-ui\/avatars\/[a-f0-9]{64}\.(png|jpg|gif|webp)$/.test(avSrc)){var img=el('img');img.src=apiUrl(avSrc);img.alt='';avatar.append(img);}else avatar.textContent=avSrc;
   /* 2026-11-29 结构对齐「对话」面板（主人第三次指出气泡只学了一半）：
   对话页是 grid 三行 —— 头像列占满三行、气泡 row1、meta row2、actions row3，
   名字和时间在气泡【下方】而不是上方。这里照抄同一套结构，类名沿用 msg-* 语义，
   样式复用 --hp-* token，让两处真的一样，而不是看起来像。
   用户名也不能显示「我」——对话页取的是真实用户名。 */
   var who=isMe?((live&&live.user_name)||(live&&live.name)||localStorage.getItem('pw.user.name')||'我'):(message.label||'Hermes');
   var meta=el('div',undefined,'discussion-meta');
   meta.append(el('strong',who),el('span',undefined,'discussion-dot'),el('time',new Date(message.ts||0).toLocaleString('zh-CN',{hour12:false})));
   article.append(avatar);
   var text=el('div',undefined,'md-text');text.innerHTML=renderMarkdown(message.text||'',message.status==='running');
   /* 2026-11-29：外面套一层气泡，和聊天区 .msg-bubble 同语义——
      讨论消息原来是一段裸文字顶在头像下面就完了，看着像文档不像对话。 */
   var bubble=el('div',undefined,'discussion-bubble');bubble.append(text);article.append(bubble);article.append(meta);
   /* 复制按钮放到气泡下方独立的 actions 行 —— 之前挂在 head 里，所以永远显示在气泡最上面，
   主人说「复制按钮还是在气泡最下面」指的就是它跟气泡不是一条线。 */
   /* 2026-11-29 第八次：复制/引用改用对话页的组件 .msg-actions + .msg-act-btn
       （base.css:555-560、compose.js:454 是标准写法）。
       原来 class 写的是 'btn' —— 那是头部工具条的大按钮皮肤；
       外层 div 又叫 'discussion-actions'，跟头部工具条同名，两套样式互相污染。 */
   var actions=el('div',undefined,'msg-actions');
   var copy=el('button',undefined,'msg-act-btn');copy.type='button';copy.title='复制';
   copy.innerHTML='<svg viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 0-2-2V4a2 2 0 0 0 2-2h9a2 2 0 0 0 2 2v1"/></svg><span>复制</span>';
   copy.setAttribute('aria-label','复制'+who+'的消息');
   copy.onclick=async()=>{try{await navigator.clipboard.writeText(message.text||'');var lb=copy.querySelector('span');lb.textContent='已复制';setTimeout(()=>{lb.textContent='复制';},1500);}catch(_){status.textContent='浏览器未允许复制，请选中消息文本复制。';}};
   var quote=el('button',undefined,'msg-act-btn');quote.type='button';quote.title='引用回复';
   quote.innerHTML='<svg viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg><span>引用</span>';
   quote.setAttribute('aria-label','引用'+who+'的消息');
   quote.onclick=function(){
     var input=document.querySelector('#page-rooms .discussion-compose textarea')||document.querySelector('#page-rooms textarea');
     if(!input){status.textContent='没有找到输入框。';return;}
     var shown=(message.label&&message.label!=='我')?message.label:who;
     var raww=String(message.text||'').replace(/\s+/g,' ').trim();
     var snippet=raww.length>120?raww.slice(0,120)+'…':raww;
     var prefix='> '+shown+'：'+snippet+'\n\n';
     input.value=prefix+(input.value||'');
     input.focus();
     try{input.setSelectionRange(prefix.length,prefix.length);}catch(_){}
     input.dispatchEvent(new Event('input',{bubbles:true}));
   };
   actions.append(copy,quote);article.append(actions);
   if(message.reasoning){var reasoning=el('details');reasoning.dataset.id=message.id+'-reasoning';reasoning.open=opened.has(reasoning.dataset.id);reasoning.append(el('summary','思考记录'),el('pre',message.reasoning));article.append(reasoning);}
   if(message.tools?.length){var details=el('details');details.dataset.id=message.id;details.open=opened.has(message.id);details.append(el('summary','工具记录 · '+message.tools.length));message.tools.forEach(function(tool){var item=el('pre',(tool.label||tool.tool||'工具')+' · '+(({completed:'已完成',done:'已完成',running:'执行中',failed:'失败',error:'失败',interrupted:'中断',cancelled:'已取消'})[tool.status]||'已记录')+'\n'+(typeof tool.result==='string'?tool.result:JSON.stringify(tool.result||tool.summary||tool.args||'')));details.append(item);});article.append(details);}
   if(message.status&&message.status!=='done'){var st=el('p',({running:BubbleStatus.text('generating'),failed:BubbleStatus.FLAG.failed.label,interrupted:BubbleStatus.FLAG.interrupted.label,cancelled:BubbleStatus.FLAG.stopped.label})[message.status]||message.status,'discussion-message-state');if(message.status==='running')st.prepend(el('span',undefined,'discussion-dot'));article.append(st);}
   if(message.error)article.append(el('p',message.error,'discussion-error'));fragment.append(article);
  });body.replaceChildren(fragment);
  if(!messages.length)body.append(el('p','写下问题，选择参与成员和轮次开始讨论。','page-subtitle'));
  if(follow)history.scrollTop=history.scrollHeight;else history.scrollTop=oldTop+(history.scrollHeight>oldHeight&&messages[0]?.id!==body.dataset.first?history.scrollHeight-oldHeight:0);body.dataset.first=messages[0]?.id||'';
 }
 function renderRuns(){
  runs.replaceChildren();(room.requests||[]).filter(r=>['pending','running','failed','interrupted'].includes(r.status)&&!r.resolved_at).forEach(function(run){var row=el('div',undefined,'discussion-run'),label={pending:'已排队',running:'正在讨论',failed:'执行失败',interrupted:'重启中断'};row.append(el('span',label[run.status]+' · 已完成 '+run.next_step+'/'+run.member_count*run.rounds+' 次回复'));
   /* 讨论过程状态（2026-11-29）：原来只有一句「已完成 3/8 次回复」，看不到轮到谁、
      第几轮、还要等多久。用后端已有的 next_step/active_step/rounds/members 算出来。 */
   var total=run.member_count*run.rounds,step=run.status==='running'?Math.max(run.next_step,run.active_step||0):run.next_step;
   var names=(room.members||[]).map(function(m){return m.label||'';}),who=names.length?names[step%names.length]:'';
   var round=names.length&&total?Math.min(run.rounds,Math.floor(step/names.length)+1):0;
   if(run.status==='running'&&who)row.append(el('span','第 '+round+'/'+run.rounds+' 轮 · '+who+' 正在发言','discussion-run-who'));
   if(total){var bar=el('div',undefined,'discussion-progress'),fill=el('div',undefined,'discussion-progress-fill');fill.style.width=Math.round(step/total*100)+'%';bar.append(fill);bar.setAttribute('role','progressbar');bar.setAttribute('aria-valuenow',String(step));bar.setAttribute('aria-valuemax',String(total));row.append(bar);}
   if(run.error)row.append(el('p',run.error));
   if(['failed','interrupted'].includes(run.status)){var resume=el('button','从中断处继续','btn');resume.onclick=async function(){if(!(await ui.confirm('将重新执行未完成的成员回复。已完成回复保留；请先检查中断前的工具记录，避免重复操作。')))return;await runAction(run.id,'resume');};row.append(resume);}
   var cancel=el('button',run.cancel_requested_at?'正在停止…':run.status==='pending'?'取消排队':'停止本次讨论','btn');cancel.disabled=!!run.cancel_requested_at;cancel.onclick=function(){runAction(run.id,'cancel');};row.append(cancel);runs.append(row);
  });
 }
 async function runAction(id,action){try{await api('/api/panel-rooms/'+selected+'/requests/'+id+'/'+action,'POST',{});await poll();}catch(error){status.textContent=error.message;}}
 async function poll(){
  // page-rooms 的 active 只管「页面是否切到前台」，不覆盖「浏览器窗口是否在后台」：
  // 手机锁屏/切到别的 App 时 active 仍是 true，1.2s 一次的 /api/panel-rooms（实测 618ms）照样在跑。
  if(document.hidden)return;
  if(loading||!selected||!document.getElementById('page-rooms').classList.contains('active'))return;loading=true;var id=selected,seq=requestSeq;
  try{var data=await api('/api/panel-rooms/'+id+'?limit='+Math.min(200,Math.max(messages.length,60)));if(id!==selected||seq!==requestSeq||data.room.revision===lastRevision)return;room=data.room;lastRevision=room.revision;
   if(historyMode){renderRuns();latest.hidden=false;return;}var fetched=new Map(data.messages.map(m=>[m.id,m]));messages=messages.filter(m=>!fetched.has(m.id)).concat(data.messages);if(messages.length<=data.messages.length)cursor=data.before;
   renderRoom(false);
  }catch(error){status.textContent=error.message;}finally{loading=false;}
 }
 more.onclick=async function(){if(!cursor)return;this.disabled=true;var id=selected,seq=requestSeq;try{var data=await api('/api/panel-rooms/'+id+'?before='+encodeURIComponent(cursor));if(id!==selected||seq!==requestSeq)return;messages=data.messages.concat(messages);cursor=data.before;follow=false;renderMessages();more.hidden=!cursor;}catch(error){status.textContent=error.message;}finally{this.disabled=false;}};
 form.onsubmit=async function(event){
  event.preventDefault();if(sendBusy||!room)return;saveDraft();var text=input.value.trim();if(!text){input.focus();return;}var selectedMembers=[...choose.querySelectorAll('input:checked')].map(n=>n.value);if(!selectedMembers.length){status.textContent='请选择至少一位参与专家';return;}
  var payload={text:text,members:selectedMembers,rounds:Number(rounds.value)},key='panel-discussion-pending:'+selected,old=local(key,null);if(old&&JSON.stringify(old.payload)===JSON.stringify(payload))payload={...payload,request_id:old.id};else{payload.request_id='turn-'+uuid();write(key,{id:payload.request_id,payload:{text:payload.text,members:payload.members,rounds:payload.rounds}});}
  var id=selected;sendBusy=true;send.disabled=true;status.textContent='正在提交讨论…';
  try{await api('/api/panel-rooms/'+id+'/send','POST',payload);localStorage.removeItem(key);if(selected===id&&input.value.trim()===text){input.value='';saveDraft();}historyMode=false;latest.hidden=true;form.classList.remove('options-open');optionsButton.setAttribute('aria-expanded','false');follow=true;status.textContent='讨论已接收，关闭页面后继续执行。';await poll();}
  catch(error){status.textContent=error.message+'；草稿已保留。';}finally{sendBusy=false;send.disabled=false;}
 };
 archive.onclick=async function(){if(!room)return;try{await api('/api/panel-rooms/'+selected+'/'+(room.archived_at?'restore':'archive'),'POST',{});selected='';await load();}catch(error){status.textContent=error.message;}};
 exportButton.onclick=async function(){try{await fetchToken();var r=await fetch(apiUrl('/api/panel-rooms/'+selected+'/export'),{headers:{'X-Monitor-Token':monitorToken||''}});if(!r.ok)throw Error('导出失败');var url=URL.createObjectURL(await r.blob()),a=el('a');a.href=url;a.download=room.title+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}catch(error){status.textContent=error.message;}};
 members.onclick=function(){createDialog(null,selected);};
 settings.onclick=function(){settingsDialog();};
 notes.onclick=function(){
   var id=selected;
   var shell=dialogShell('讨论笔记'),d=shell.dialog;
   var rows=el('div',undefined,'discussion-notes'),value=el('textarea'),feedback=el('p',undefined,'modal-error');
   var save=el('button','保存笔记','btn primary'),close=el('button','取消','btn'),noteId='note-'+uuid();
   shell.body.append(el('p','保存的笔记随下一次讨论一起提供给专家，归档后不再提供。','modal-hint'),rows,value,feedback);
   shell.foot.append(close,save);
   value.setAttribute('aria-label','新增讨论笔记');value.rows=4;value.setAttribute('aria-label','新增讨论笔记');value.value=local('panel-discussion-note:'+id,'');value.oninput=()=>write('panel-discussion-note:'+id,value.value);function renderNotes(items){rows.replaceChildren();items.forEach(note=>{var row=el('div',undefined,'discussion-note'),button=el('button',note.archived_at?'恢复笔记':'归档笔记');row.append(el('p',note.text),button);button.onclick=async()=>{button.disabled=true;try{var result=await api('/api/panel-rooms/'+id+'/note-state','POST',{note_id:note.id,archived:!note.archived_at});renderNotes(result.room.shared_memory);poll();}catch(error){feedback.textContent=error.message;button.disabled=false;}};rows.append(row);});}renderNotes(room.shared_memory||[]);save.onclick=async()=>{save.disabled=true;close.disabled=true;try{var result=await api('/api/panel-rooms/'+id+'/notes','POST',{request_id:noteId,text:value.value});value.value='';write('panel-discussion-note:'+id,'');noteId='note-'+uuid();renderNotes(result.room.shared_memory);feedback.textContent='笔记已保存';poll();}catch(error){feedback.textContent=error.message;}finally{save.disabled=false;close.disabled=false;}};close.onclick=()=>{d.close();};document.body.append(d);d.showModal();};
 async function fillModels(select,value){select.replaceChildren();var base=el('option','沿用当前默认模型');base.value='';select.append(base);var result=await api('/api/panel-models/catalog');result.providers.forEach(p=>p.models.forEach(model=>{var o=el('option',p.name+' / '+model);o.value=JSON.stringify({provider:p.id,model:model});select.append(o);}));if(value){if(![...select.options].some(o=>o.value===value)){var missing=el('option','原模型已不在配置中，请重新选择');missing.value=value;select.append(missing);}select.value=value;}}
 function settingsDialog(){
  var id=selected,revision=room.revision;
  var shell=dialogShell('讨论设置'),d=shell.dialog;
  var name=el('input'),nameLabel=el('label','讨论名称'),model=el('select'),modelLabel=el('label','默认模型');
  var feedback=el('p',undefined,'modal-error'),save=el('button','保存讨论设置','btn primary'),close=el('button','取消','btn');
  name.value=room.title;
  nameLabel.append(name);modelLabel.append(model);
  shell.body.append(nameLabel,modelLabel,el('p','修改模型仅影响之后提交的讨论；已排队的讨论保留原设定。','modal-hint'),feedback);
  shell.foot.append(close,save);
  save.disabled=true;fillModels(model,room.model?JSON.stringify({provider:room.provider||'',model:room.model}):'').then(()=>save.disabled=false).catch(error=>feedback.textContent=error.message);close.onclick=()=>{d.close();};save.onclick=async()=>{save.disabled=true;close.disabled=true;try{await api('/api/panel-rooms/'+id+'/settings','POST',{revision:revision,title:name.value,...(model.value?JSON.parse(model.value):{provider:'',model:''})});d.close();await load();}catch(error){feedback.textContent=error.message;}finally{save.disabled=false;close.disabled=false;}};document.body.append(d);d.showModal();}
 /* 附件：单文件上传抽成 uploadInto，选文件与粘贴图片共用。原来一次只能选一个、
    粘贴图片完全不管。上传是异步的，期间可能切走别的讨论，用 id 快照记住落点。 */
 async function uploadInto(file,id){
   var data=new FormData();data.append('file',file);
   await fetchToken();
   var r=await fetch(apiUrl(/^image\//.test(file.type)?'/api/chat/upload-image':'/api/chat/upload-file'),{method:'POST',headers:{'X-Monitor-Token':monitorToken||''},body:data});
   var result=await r.json();
   if(!r.ok||!result.url)throw Error(result.error||'附件上传失败');
   var link=(/^image\//.test(file.type)?'!':'')+'['+file.name.replace(/[\[\]]/g,'')+']('+result.url+')';
   if(selected===id){input.value+=(input.value?'\n':'')+link;saveDraft();autoGrow();}
   else{var draft=local('panel-discussion-draft:'+id,{});draft.text=(draft.text||'')+'\n'+link;write('panel-discussion-draft:'+id,draft);}
   return link;
 }
 attach.onclick=function(){
   var picker=el('input');picker.type='file';picker.multiple=true;
   picker.onchange=async function(){
     var files=[...this.files];if(!files.length)return;
     var id=selected;
     try{
       for(var i=0;i<files.length;i++)await uploadInto(files[i],id);
       status.textContent=files.length>1?('已加入 '+files.length+' 个附件到讨论草稿'):'附件已加入讨论草稿';
     }catch(error){status.textContent=error.message;}
   };
   picker.click();
 };
 /* 截图直接 Ctrl+V 是最高频的贴图方式，原来这里什么都不发生 */
 input.addEventListener('paste',function(event){
   var cd=event.clipboardData||window.clipboardData;if(!cd||!cd.items)return;
   var files=[];for(var i=0;i<cd.items.length;i++){var it=cd.items[i];if(it.kind==='file'){var f=it.getAsFile();if(f)files.push(f);}}
   if(!files.length)return;
   event.preventDefault();
   var id=selected;
   (async function(){
     try{
       for(var j=0;j<files.length;j++)await uploadInto(files[j],id);
       status.textContent='已粘贴 '+files.length+' 个附件到讨论草稿';
     }catch(error){status.textContent=error.message;}
   })();
 });
 async function createDialog(preselect,targetId){
  var canChoose=!!preselect&&!targetId,label=canChoose?'加入专家讨论':targetId?'添加讨论成员':'新建讨论';
  /* 补上 .modal-panel —— 站内弹窗骨架（base.css:1370）。
     原来只有 panel-connector-dialog / discussion-editor 两个自定义 class，
     没有骨架 class，所以 radius/阴影/最大宽度全靠我手写补。 */
  var d=el('dialog',undefined,'panel-connector-dialog discussion-editor modal-panel');d.setAttribute('aria-label',label);
  var head=el('div',undefined,'modal-head'),x=el('button','×','modal-close');x.setAttribute('aria-label','关闭');head.append(el('h3',label),x);
  var body=el('div',undefined,'modal-body'),destination=el('select'),newFields=el('div'),name=el('input'),model=el('select'),q=el('input'),targets=el('div',undefined,'discussion-expert-options'),summary=el('p'),count=el('p'),feedback=el('p'),retry=el('button','重新读取','btn'),foot=el('div',undefined,'modal-foot'),save=el('button','创建讨论','btn primary');
  destination.setAttribute('aria-label','目标讨论');name.placeholder='讨论名称';name.setAttribute('aria-label','讨论名称');model.setAttribute('aria-label','讨论默认模型');q.type='search';q.placeholder='搜索专家';q.setAttribute('aria-label','选择讨论专家');feedback.setAttribute('role','status');retry.hidden=true;
  var key=canChoose?'panel-discussion-join-draft:'+preselect:targetId?'panel-discussion-members-draft:'+targetId:'panel-discussion-create-draft',draft=local(key,{}),selection=new Set(draft.expert_ids||[]);
  if(preselect)selection.add(preselect);name.value=draft.title||'';
  var destinationId=targetId||draft.target_id||'',requestId=draft.request_id||'discussion-'+uuid(),debounce,querySeq=0,modeSeq=0,saving=false,revision,existing=new Set(),found=[],total=0,ready=false,modelsReady=false;
  function remember(){write(key,{title:name.value,expert_ids:[...selection],request_id:requestId,model:modelsReady?model.value:(draft.model||''),target_id:destinationId});}
  function close(){if(saving)return;remember();clearTimeout(debounce);d.close();d.remove();}
  function pendingIds(){return [...selection].filter(id=>!existing.has(id));}
  function availability(){save.disabled=saving||!ready||!pendingIds().length;destination.disabled=saving;x.disabled=saving;}
  function renderExperts(){
   targets.replaceChildren();found.forEach(expert=>{var present=existing.has(expert.id),row=el('label'),check=el('input');check.type='checkbox';check.value=expert.id;check.checked=present||selection.has(expert.id);check.disabled=present||saving;
    check.onchange=function(){if(check.checked)selection.add(expert.id);else selection.delete(expert.id);remember();renderExperts();};row.append(check,el('span',expert.name+' · '+(present?'已在讨论中':expert.scene)));targets.append(row);
   });count.textContent=(destinationId?'待添加 ':'已选择 ')+pendingIds().length+' 位专家'+(total>60?' · 输入关键词筛选更多专家':'');availability();
  }
  async function prepareTarget(){
   var seq=++modeSeq,id=destinationId;ready=false;revision=undefined;existing=new Set();feedback.textContent='';retry.hidden=true;newFields.hidden=!!id;save.textContent=id?'添加成员':'创建讨论';summary.textContent=id?'正在读取讨论成员…':'新成员采用当前专家设定；已有成员保留原来的设定。';renderExperts();
   try{
    if(id){var result=await api('/api/panel-rooms/'+encodeURIComponent(id));if(seq!==modeSeq||!d.isConnected)return;if(result.room.archived_at)throw Error('此讨论已归档，请先恢复或选择其他讨论');revision=result.room.revision;existing=new Set(result.room.members.map(m=>m.persona_id).filter(Boolean));summary.textContent=result.room.title+' · '+result.room.members.length+'/12 位专家：'+result.room.members.map(m=>m.label).join('、')+'。已有成员保留原来的设定。';}
    else if(!modelsReady){await fillModels(model,draft.model||'');modelsReady=true;if(seq!==modeSeq||!d.isConnected)return;}
    ready=true;renderExperts();
   }catch(error){if(seq!==modeSeq||!d.isConnected)return;feedback.textContent=error.message;retry.hidden=false;availability();}
  }
  async function listDestinations(){
   ready=false;availability();retry.hidden=true;
   try{var result=await api('/api/panel-rooms?archived=0');if(!d.isConnected)return;destination.replaceChildren();var fresh=el('option','新建讨论');fresh.value='';destination.append(fresh);result.rooms.forEach(item=>{var option=el('option',item.title+' · '+item.members.length+' 位专家');option.value=item.id;destination.append(option);});
    if(destinationId&&!result.rooms.some(item=>item.id===destinationId)){var missing=el('option','上次选择的讨论不可用，请重新选择');missing.value=destinationId;missing.disabled=true;destination.append(missing);destination.value=destinationId;feedback.textContent='请选择正在使用的讨论，或新建讨论。';retry.hidden=false;return;}
    destination.value=destinationId;await prepareTarget();
   }catch(error){feedback.textContent=error.message;retry.hidden=false;}
  }
  x.onclick=close;d.addEventListener('cancel',function(e){e.preventDefault();close();});name.oninput=model.onchange=remember;
  destination.onchange=function(){destinationId=destination.value;remember();prepareTarget();};retry.onclick=function(){if(canChoose)listDestinations();else prepareTarget();};
  if(canChoose){var targetLabel=el('label','加入哪里');targetLabel.append(destination);body.append(targetLabel);}newFields.append(name,model);body.append(newFields,summary,q,count,targets,feedback,retry);foot.append(save);d.append(head,body,foot);document.body.append(d);d.showModal();
  async function search(){var seq=++querySeq;try{var result=await api('/api/workspace-ui/experts?q='+encodeURIComponent(q.value)+'&limit=60');if(seq!==querySeq||!d.isConnected)return;found=result.experts;total=result.total;renderExperts();}catch(error){if(seq===querySeq&&d.isConnected){feedback.textContent=error.message;}}}
  q.oninput=function(){clearTimeout(debounce);debounce=setTimeout(search,180);};search();if(canChoose)listDestinations();else prepareTarget();
  save.onclick=async function(){
   if(saving||!ready)return;var ids=pendingIds();if(!ids.length)return;saving=true;renderExperts();name.disabled=model.disabled=q.disabled=retry.disabled=true;
   try{var path=destinationId?'/api/panel-rooms/'+encodeURIComponent(destinationId)+'/members':'/api/panel-rooms',payload=destinationId?{revision:revision,expert_ids:ids}:{request_id:requestId,title:name.value,expert_ids:ids,...(model.value?JSON.parse(model.value):{provider:'',model:''})};
    var result=await api(path,'POST',payload);try{localStorage.removeItem(key);}catch(_){}d.close();d.remove();archived=false;scope.value='active';write('panel-discussion-archived',false);selected=result.room.id;switchPage('rooms');await load();
   }catch(error){feedback.textContent=error.message;if(destinationId){ready=false;retry.hidden=false;feedback.textContent+='；选择已保留，重新读取后可继续。';}}
   finally{saving=false;name.disabled=model.disabled=q.disabled=retry.disabled=false;renderExperts();}
  };
 }
 window.panelJumpRoom=async function(hit){
  saveDraft();status.replaceChildren();switchPage('rooms');loadSeq++;selected=hit.session_id;currentRoom=selected;var seq=++requestSeq,id=selected;historyMode=hit.message_index>=0;write('panel-selected-discussion',id);
  try{var data=await api('/api/panel-rooms/'+id+(hit.message_id?'?around='+encodeURIComponent(hit.message_id):'?limit=200'));if(seq!==requestSeq)return;
   if(!hit.message_id&&hit.message_index>=0){var full=await api('/api/panel-rooms/'+id+'/export'),at=Math.max(0,hit.message_index),start=Math.max(0,at-25);data.messages=full.messages.slice(start,at+30);data.before=start?data.messages[0].id:null;hit.message_id=full.messages[at]?.id;}
   var nextRooms=await api('/api/panel-rooms?archived='+(data.room.archived_at?'1':'0'));if(seq!==requestSeq)return;room=data.room;archived=!!room.archived_at;scope.value=archived?'archived':'active';write('panel-discussion-archived',archived);messages=data.messages;cursor=data.before;lastRevision=room.revision;rooms=nextRooms.rooms;renderList();follow=!historyMode;renderRoom(true);latest.hidden=!historyMode;var target=[...body.children].find(n=>n.dataset.messageId===hit.message_id);if(target){target.classList.add('pw-hit');target.scrollIntoView({block:'center'});setTimeout(()=>target.classList.remove('pw-hit'),4500);}await pullDraft(id);
  }catch(error){if(seq===requestSeq)status.textContent=error.message;}
 };
 var roundtable=document.getElementById('roundtableBtn');if(roundtable){roundtable.title='新建专家讨论';roundtable.setAttribute('aria-label','新建专家讨论');roundtable.onclick=function(){createDialog();};}window.openRoundtable=function(){createDialog();};
 window.pwRoom=function(preselect){return createDialog(preselect);};window.roomCreateDialog=function(){return createDialog();};window.renderRoomsPage=window.loadRoomsList=load;window.selectRoom=select;window.roomSend=function(){form.requestSubmit();};
 window.addEventListener('pagehide',saveDraft);setInterval(poll,1200);empty();
}());
