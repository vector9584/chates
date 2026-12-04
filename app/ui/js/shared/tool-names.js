/* 工具中文名：全站唯一一张表（2026-12-01 主人第 3 条）
   ────────────────────────────────────────────────────────────────
   以前有三张：
     · app/ui/js/chat/toolcard.js 里私有的 TOOL_ZH（约 50 条，前端渲染用）
     · app/ui/js/chat/tabs.js 里全局的 TOOL_NAME_ZH（约 15 条，状态条「正在调用 X…」用）
     · app/server/monitor.js 里 createSSEParser 内联的 TOOL_NAME_ZH（只有 7 条）
   后果：同一屏里「终端命令」和「write_file」混着出现；服务端落盘的 toolZh 只有 7 个
   工具的翻译，刷新后历史卡就退回裸英文名。

   现在只此一份，三种消费方共用：
     · 浏览器：index.html 在最前面加载本文件，挂到 window.TOOL_NAME_ZH
     · 服务端：monitor.js 用 createRequire 读进来，SSE 落盘 toolZh 时查这张表
   改名字只改这里。mcp__server__fn 这种动态前缀不写在表里，由 nameOf() 拼装。

   注意：本文件同时是 CommonJS 与浏览器脚本，不要写成 export。
*/
var TOOL_NAME_ZH = {
  /* 执行 / 终端 */
  terminal:'终端命令', execute_code:'执行代码', run_code:'执行代码', python:'执行代码',
  shell:'终端命令', bash:'终端命令', cmd:'终端命令', process:'后台进程',
  /* 文件 */
  read_file:'读取文件', write_file:'写入文件', patch:'修改文件', edit_file:'编辑文件',
  apply_patch:'应用补丁', search_files:'搜索文件', list_dir:'列目录', glob:'查找文件',
  grep:'内容搜索', find:'查找', file_read:'读取文件', file_write:'写入文件',
  /* 网络 */
  web:'网页搜索', web_search:'网页搜索', web_extract:'网页抓取', http:'发请求',
  browser:'浏览器', computer_use:'操控桌面',
  /* 媒体 / 生成 */
  image_generate:'生成图片', vision_analyze:'看图', video_generate:'生成视频',
  text_to_speech:'合成语音', voice:'语音', transcribe:'语音转写',
  /* 知识与技能 */
  memory:'记忆', session_search:'会话搜索', skill_view:'查看技能',
  skill_manage:'改技能', skills_list:'技能列表', todo:'待办清单', todos:'待办清单',
  todo_tool:'待办清单', clarify:'确认提问', taskq:'想法队列',
  /* 编排 / 通知 */
  delegate_task:'委派任务', subagent:'子代理', send_message:'发消息', notify:'发通知',
  cron:'定时任务', cron_create:'建定时任务', cron_list:'定时任务列表',
  cron_delete:'删定时任务', cron_run:'跑定时任务',
  /* 兜底别名 */
  mcp:'MCP 调用', search_files_tool:'搜索文件'
};

if (typeof module !== 'undefined' && module.exports) module.exports = TOOL_NAME_ZH;
if (typeof window !== 'undefined') window.TOOL_NAME_ZH = TOOL_NAME_ZH;

/* 工具图标：全站唯一一张表（2026-12-04 主人第 3 条「这个问题应该是普遍问题，要不就不分家，弄成统一的」）
   ────────────────────────────────────────────────────────────────
   以前的规矩是「有 tp.emoji 就用 tp.emoji」：
     · tp.emoji 只在**工具执行完成**时由服务端落盘写进会话 JSON
     · 正在跑的那张卡没有 tp.emoji，于是回落到旧 TOOL_EMOJI 表 / 兜底 🔧
   后果就是主人看到的那一幕：同一张确认提问卡，跑的时候前面是扳手 🔧，
   跑完了变成问号 ❓ —— 看起来像换了一张卡。

   新规矩：**图标只由工具名决定，不看状态，不看 tp.emoji**。
     · 同一张卡在「运行中 / 完成 / 失败」三种状态下图标永远一致
     · 表里查不到的工具统一 🔧，不再各自兜底
     · 想改某个工具的图标，只改这里一处
   这和上面的 TOOL_NAME_ZH 是同一个思路：一份表，所有消费方共用。 */
var TOOL_ICON = {
  /* 确认 / 计划 —— 长驻卡，永不随状态变脸 */
  clarify: '\u2753', clarify_tool: '\u2753',
  todo: '\ud83c\udfaf', todos: '\ud83c\udfaf', todo_tool: '\ud83c\udfaf',
  /* 执行 / 终端 */
  terminal: '\ud83d\udcbb', shell: '\ud83d\udcbb', bash: '\ud83d\udcbb', cmd: '\ud83d\udcbb', process: '\u2699\ufe0f',
  execute_code: '\ud83d\udc0d', run_code: '\ud83d\udc0d', python: '\ud83d\udc0d',
  /* 文件 */
  read_file: '\ud83d\udcc4', write_file: '\ud83d\udcdd', patch: '\u270f\ufe0f',
  edit_file: '\u270f\ufe0f', apply_patch: '\u270f\ufe0f',
  search_files: '\ud83d\udd0e', list_dir: '\ud83d\udcc2', glob: '\ud83d\udcc2',
  grep: '\ud83d\udd0e', find: '\ud83d\udd0e',
  /* 网络 / 浏览器 */
  web: '\ud83d\udd0d', web_search: '\ud83d\udd0d', web_extract: '\ud83c\udf10', http: '\ud83c\udf10',
  browser: '\ud83c\udf10', computer_use: '\ud83d\uddb1\ufe0f',
  /* 媒体 / 生成 */
  image_generate: '\ud83c\udfa8', vision_analyze: '\ud83d\udc41\ufe0f', video_generate: '\ud83c\udfac',
  text_to_speech: '\ud83d\udd0a', voice: '\ud83d\udd0a', transcribe: '\ud83d\udcdd',
  /* 知识与技能 */
  memory: '\ud83e\udde0', session_search: '\ud83d\udcac', skill_view: '\ud83d\udcd6', skill_manage: '\ud83d\udcd6',
  skills_list: '\ud83d\udcd6', taskq: '\ud83d\udccb',
  /* 编排 / 通知 */
  delegate_task: '\ud83e\udd16', subagent: '\ud83e\udd16', send_message: '\u2709\ufe0f', notify: '\ud83d\udd14',
  cron: '\u23f0', cron_create: '\u23f0', cron_list: '\u23f0', cron_delete: '\u23f0', cron_run: '\u23f0',
  /* 远端 */
  mcp: '\ud83d\udd0c', ssh: '\ud83d\udda5\ufe0f'
};

/* 查图标。传工具名，永远返回一个图标，永不返回空 —— 调用方不需要再写 || '\ud83d\udd27'。 */
function toolIconOf(name) {
  if (!name) return '\ud83d\udd27';
  var k = String(name);
  if (TOOL_ICON[k]) return TOOL_ICON[k];
  /* mcp__server__fn 这类动态前缀：按协议归到插头 */
  if (/^mcp__/i.test(k)) return '\ud83d\udd0c';
  return '\ud83d\udd27';
}

/* 注意：本文件早先已经 module.exports = TOOL_NAME_ZH（一个普通对象）。
   CommonJS 下往它身上挂属性是可以的，但消费方 require 拿到的是那张名字表本身，
   所以图标的导出单独放在一个具名入口上，别指望从返回值里取到。 */
if (typeof module !== 'undefined' && module.exports) {
  try {
    module.exports.TOOL_ICON = TOOL_ICON;
    module.exports.toolIconOf = toolIconOf;
  } catch (e) {}
}
if (typeof window !== 'undefined') {
  window.TOOL_ICON = TOOL_ICON;
  window.toolIconOf = toolIconOf;
}
