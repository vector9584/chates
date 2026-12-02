/* 设置 → 工具调用：显示方式 + 展开区高度，一处控制（2026-11-30 专题整合）
   ──────────────────────────────────────────────────────────────────────
   以前这套开关散在三处：这里一个 select、localStorage 一个 panel-tools-mode、
   PV.Store 里两个布尔 tools_hidden / tools_collapse，再加上 CSS 里写死的 340px。
   改一处、别处不同步，就出现「设置成展开、流式里还收着」「历史一个高度、别处另一个」。
   现在只有这一份：mode 走服务端 display.tools_mode，高度走本地 chat.tools_max_h，
   读的人只有 ToolCard.cfg()。 */
(function(){
  'use strict';
  var mode='collapsed', maxH=340, loading=false;
  try{
    var saved=localStorage.getItem('panel-tools-mode'), old=(PV.Store.load().chat||{});
    mode=saved|| (old.tools_hidden?'hidden':old.tools_collapse===false?'expanded':'collapsed');
    maxH=parseInt(old.tools_max_h,10)||340;
  }catch(_){}
  if(['collapsed','expanded','hidden'].indexOf(mode)<0)mode='collapsed';
  if(!(maxH>=120&&maxH<=1200))maxH=340;
  window.panelToolsMode=function(){return mode;};

  var select=document.getElementById('settingsToolsMode'),
      height=document.getElementById('settingsToolsMaxH'),
      feedback=document.getElementById('settingsFeedback'),
      retry=document.getElementById('settingsRetry');
  /* 每个模式只说它自己那一句（主人 2026-11-29：「解释太复杂」）。 */
  var MODE_DESC={
    collapsed:'收成一行，点一下看明细。',
    expanded:'全部摊开，不用点。',
    hidden:'一行都不显示。'
  };
  function syncDesc(value){var el=document.getElementById('settingsToolsModeDesc');if(el&&MODE_DESC[value])el.textContent=MODE_DESC[value];}
  function persist(){
    try{
      localStorage.setItem('panel-tools-mode',mode);
      var stored=PV.Store.load(); stored.chat=stored.chat||{};
      stored.chat.tools_hidden=(mode==='hidden');
      stored.chat.tools_collapse=(mode==='collapsed');
      stored.chat.tools_max_h=maxH;
      PV.Store.save(stored);
    }catch(_){}
    if(window.ToolCard&&ToolCard.setHeight)ToolCard.setHeight(maxH);
  }
  function apply(value,h){
    var changed=(mode!==value);
    if(['collapsed','expanded','hidden'].indexOf(value)>=0)mode=value;
    var nh=parseInt(h,10); if(nh>=120&&nh<=1200)maxH=nh;
    if(select)select.value=mode;
    if(height)height.value=maxH;
    syncDesc(mode);persist();
    if(changed&&typeof _chatHTML==='object'){Object.keys(_chatHTML).forEach(function(key){delete _chatHTML[key];});}
    if(changed){document.dispatchEvent(new CustomEvent('hermes:display'));if(currentSession&&!_tabStreaming[currentSession]&&!_channelViewActive)loadSessionMessages(currentSession,false,true);}
  }
  async function request(method,body){var response=await fetch(apiUrl('/api/workspace-ui'+(method==='PUT'?'/preferences':'')),{method:method,headers:{'Content-Type':'application/json','X-Monitor-Token':monitorToken||''},body:body?JSON.stringify(body):undefined});var data=await response.json();if(!response.ok||data.error)throw Error(data.error||'设置读取失败');return data;}
  window.renderPanelSettings=async function(){
    if(loading)return;loading=true;
    if(select)select.disabled=true;
    if(height)height.disabled=true;
    retry.hidden=true;feedback.textContent='正在读取设置…';
    try{
      await fetchToken();var data=await request('GET');
      if(!data.display){var result=await request('PUT',{display:{tools_mode:mode}});data=result.state;}
      apply(data.display.tools_mode,maxH);
      feedback.textContent='设置已同步';
      if(select)select.disabled=false; if(height)height.disabled=false;
    }catch(error){feedback.textContent=error.message;retry.hidden=false;}
    finally{loading=false;}
  };
  if(select)select.onchange=async function(){
    var previous=mode;select.disabled=true;feedback.textContent='正在保存…';
    try{var result=await request('PUT',{display:{tools_mode:select.value}});apply(result.state.display.tools_mode,maxH);feedback.textContent='已保存，当前会话显示已更新';}
    catch(error){select.value=previous;feedback.textContent='未保存：'+error.message;}
    finally{select.disabled=false;}
  };
  /* 高度只影响本地渲染，不进服务端配置：改完立刻套用，不打断正在生成的会话 */
  if(height)height.onchange=function(){
    var nh=parseInt(height.value,10);
    if(!(nh>=120&&nh<=1200)){feedback.textContent='高度请填 120–1200 之间的数字';height.value=maxH;return;}
    apply(mode,nh);feedback.textContent='高度已改：'+maxH+'px';
    if(currentSession&&!_tabStreaming[currentSession]&&!_channelViewActive)loadSessionMessages(currentSession,false,true);
  };
  /* ── 进度提示（2026-12-03）：config.yaml 的 display.tool_progress ──────
     和上面两个不是一套存储：模式/高度在 workspace 本地，
     进度提示在内核 config，需要单独读写，改完要重启内核才全生效
     （面板里如实提示，不假装"已生效"）。 */
  var progressSel=document.getElementById('settingsToolProgress');
  var PROGRESS_DESC={
    off:'不播进度，只在最后出结果。',
    new:'每个新工具第一次用时提示一次。',
    all:'每个工具都播一条进度。',
    verbose:'连参数和结果摘要一起播。'
  };
  function syncProgressDesc(v){var el=document.getElementById('settingsToolProgressDesc');if(el&&PROGRESS_DESC[v])el.textContent=PROGRESS_DESC[v];}
  async function loadProgress(){
    if(!progressSel)return;
    progressSel.disabled=true;
    try{
      await fetchToken();
      var r=await fetch(apiUrl('/api/workspace-ui/tool-progress'),{headers:{'X-Monitor-Token':monitorToken||''}});
      var d=await r.json();
      if(!r.ok||d.error)throw Error(d.error||'读取失败');
      progressSel.value=d.mode||'all';syncProgressDesc(progressSel.value);
    }catch(e){
      progressSel.value='all';syncProgressDesc('all');
      if(feedback)feedback.textContent='进度提示读取失败：'+e.message;
    }finally{progressSel.disabled=false;}
  }
  if(progressSel)progressSel.onchange=async function(){
    var prev=progressSel.value, want=progressSel.value;
    progressSel.disabled=true;if(feedback)feedback.textContent='正在保存进度提示…';
    try{
      var r=await fetch(apiUrl('/api/workspace-ui/tool-progress'),{method:'PUT',headers:{'Content-Type':'application/json','X-Monitor-Token':monitorToken||''},body:JSON.stringify({mode:want})});
      var d=await r.json();
      if(!r.ok||d.error)throw Error(d.error||'保存失败');
      progressSel.value=d.mode;syncProgressDesc(d.mode);
      if(feedback)feedback.textContent='进度提示已保存：'+d.mode+'（重启内核后对新会话生效）';
    }catch(e){
      progressSel.value=prev;syncProgressDesc(prev);
      if(feedback)feedback.textContent='未保存：'+e.message;
    }finally{progressSel.disabled=false;}
  };
  loadProgress();

  retry.onclick=window.renderPanelSettings;
  apply(mode,maxH);
  window.renderPanelSettings();
}());