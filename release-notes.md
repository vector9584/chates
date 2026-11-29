# CHATES 1.20.9

本版主体是 GitHub 账号体系与档案同步，外加画板、工具卡、同步链路的集中修复。

## 新增

**GitHub 账号登录与档案同步**

- 账号菜单支持 GitHub OAuth 登录 / 退出，登录态用 AES-256-GCM 加密后写 cookie，密钥由
  `CLIENT_SECRET` 派生，换 secret 即让全部会话失效。
- 登录后可把工作区档案打包成分片推到本人的**私有 Gist**（单片 700 KB，约 10 MB 档案切 24 片），
  `manifest.json` 记录索引与校验。
- 索引自愈：manifest 缺失或损坏时按 `chunk-*.json` 重建；兼容旧版 `_manifest.json`
  与历史上被双重 `JSON.stringify` 的数据。
- 账号菜单显示上次同步时间；失败时头像常驻红圈、悬停显示具体原因；同步中头像环橙色呼吸，
  完成即隐藏。
- 同步结果落到卡片说明行，**关掉面板后仍能看到失败原因**，不用再复现一次。

**专家讨论区重构**、**知识库探测**（`kbprobe`）。

## 修复

**画板**

- 连接线全部丢失 —— 同一张图的 canvas ctx 被弱上下文永久占住，整条链断掉。
- 贴进会话的截图被误当成生成图收进画板。
- 回填把生成图绑到错误消息上；引用块差一个空白就认不出父节点。
- 消息空气泡、模型名被截断看不全。

**同步链路**

- 422 真因：GitHub Gist 的 `files` 值必须包成 `{content:"..."}`，删除项写 `null`。
  以前直接把字符串塞进去，一直 422。
- 同步请求打错基址，导致永远显示「未同步」。
- 失败提示从整页报错改为落说明行，不再撑破布局。

**工具卡**

- 运行状态「有时有有时没有」：增量渲染会静默丢卡、也会无脑清空。
- 参数区与结果区高度统一 320px + 细滚动条。
- 三种显示模式的说明改为所见即所得，「展开记录」名不副实。

**服务端**

- 同源判断认本机别名，修 `localhost` / `127.0.0.1` 互访被当成 CSRF。
- OAuth 回跳整链 403：cross-site GET 放行、callback 免鉴权判断移到同源拦截之前。
- 「主模型与回退」保存后即时刷新，不再要手动重载。
- 选 Google Gemini 时「获取模型」永远失败。

**界面**

- 渠道图标作用域写错导致整组消失。
- 浅色模式 GitHub 同步弹窗两个按钮主次不分、字发虚。
- 讨论区消息按钮被裁、移动抽屉补关闭按钮。

## Windows 兼容

- `github-sync.js` 取 Python 脚本路径改用 `fileURLToPath`。原写法
  `new URL(import.meta.url).pathname` 在 Windows 返回 `/C:/...`，再 `path.join`
  得到 `\C:\...`，头像压缩必然失败 —— 这条只在 Windows 复现，Linux 上一直看不出问题。
- 本版新增代码零 POSIX 专有调用：只用 `node:crypto` / `node:fs` / `node:path` / `execFile`，
  无 shell 命令、无硬编码 `/tmp`、无 `$HOME` 依赖、无 `path.sep` 手拼。

## 安装

**Windows**：下载 `.exe`，双击安装，不需要另装 Node / Python。

已有用户升级时，配置保留在 `%APPDATA%\CHATES\data`，不会被覆盖。

**fnOS**：下载 `.fpk`，应用中心「手动安装」上传。

升级保留 `/vol1/@appdata/hermes-agent`（数据目录），配置不丢。

## 关于

两个包由同一份源码在 CI 现场构建，产物来自同一个 commit。

## 校验

```
sha256sum -c SHA256SUMS.txt
```

主页：https://vector9584.github.io/chates/
源码：https://github.com/vector9584/chates
