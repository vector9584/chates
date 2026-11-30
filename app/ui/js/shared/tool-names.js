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
