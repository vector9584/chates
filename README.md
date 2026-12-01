<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="app/ui/images/logo-cat-full-light.png">
    <img src="app/ui/images/logo-cat-full-dark.png" alt="CHATES — 一只猫拉着小车" width="300">
  </picture>
</p>

<p align="center">
  <b>把一台 NAS 变成你自己能拆能改的 AI 工作台</b><br/>
  <sub>Hermes Agent 的控制面板 · 网页 / fnOS 应用 / Windows 桌面三种装法 · 静态 HTML + 原生 JS，无打包器、无 CDN</sub>
</p>

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-1.20.10-71dbc0">
  <img alt="release" src="https://img.shields.io/badge/release-2026--12--01-71dbc0">
  <img alt="license" src="https://img.shields.io/badge/license-GPL--3.0-5e64f3">
  <img alt="platform" src="https://img.shields.io/badge/platform-fnOS%20%7C%20Windows-2f3a46">
</p>

<p align="center">
  <a href="https://github.com/vector9584/chates">仓库</a> ·
  <a href="https://s27.fnnas.net/s/70bb0c6f5b3d4a88a6">下载安装包</a> ·
  <a href="https://vector9584.github.io/chates/">单页介绍</a> ·
  <a href="app/ui/ARCHITECTURE.md">前端架构</a> ·
  <a href="JOURNEY.md">改造历程</a>
</p>

<img src="docs/img/panel-overview.png" alt="CHATES 面板：左侧八个板块，中间会话列表，右侧对话">

---

## 先看这个

| 你想要 | 去哪 |
|---|---|
| Windows 上双击就能用 | [下载 `CHATES-Setup-1.20.10.exe`](https://s27.fnnas.net/s/70bb0c6f5b3d4a88a6)（235 MB），一路下一步 |
| fnOS 上装成应用中心里的一个 app | 同一个目录里拿 `chates_1.20.10.fpk`（33 MB），应用中心右上角「手动安装」 |
| 只想在浏览器里点着看 | `node fpk-bin/hermes-panel.mjs --port 9000`，不装任何东西 |
| 想改代码 | 看下面的[改代码](#改代码)和 [CONTRIBUTING.md](CONTRIBUTING.md) |

安装包都在同一个分享目录里，校验值是目录内的 `SHA256SUMS.txt`。包里**不带任何 API Key**，装完必须自己配模型。

## 1.20.10 改了什么

这一版不是修几个 bug，是把「在 Windows 上得有人盯着」这件事去掉。

- **安装看得见每一步** —— 安装包按块写入、逐块报百分比；已解压过的运行时按 hash 跳过，重装不再从头来；失败的那一块不写完成标记，下次自动续上。
- **桌面版自己管生命周期** —— 主进程接管整棵进程树退出、等端口释放、重新拉起，探活窗口 180 秒。在 Windows 上点「重启」现在会真的重启，而不是回一个 503。
- **授权走小窗** —— GitHub 登录在独立窗口完成，回来即刷新头像。此前是整页跳走，正在看的对话、没发出去的草稿、滚动位置全丢。
- **Windows 终端真的能开** —— `pty_bridge.py` 原先依赖 POSIX 的 `fcntl` / `termios`，win32 下根本起不来。现在 Windows 走 ConPTY，终端、工作区、命令执行三处一起通了。
- **模型会换路，而且换成了谁看得见** —— 回退链原有三处断点：会话选过模型时只返回一条候选；跑过工具就放弃换路；供应商 400 被中转包成 200 后照样重试。三处都已修。切换发生时气泡上出现「已切到 X」；供应商主动拒绝则明确说「主模型拒绝了这个请求，没有换用备选」，不假装成超时。
- **三处长期说不清的地方改成说真话** —— 上下文进度条按模型真实窗口计算占用（超窗如实标 `over`，并单独给出这一次实际发送了多少）；工具卡同一段内容只出现一次；顶栏版本号显示的是实际安装版本，落后时整枚变红可点。
- **新增** —— 工作区与消息区可拖拽分栏（宽度记在本地）、文件面板内嵌 HTML 预览（点 `.html` 在右侧直接跑）、每个 provider 可单独设超时。

本版区间 **45 次提交 · 67 个文件 · +4966 / −935 行**，逐条记录见 [release-notes.md](release-notes.md)。

## 这是什么东西

装在自己机器上的 AI 助手，大部分时间你只能隔着命令行跟它说话。这个仓库给它配了一个真正的控制台：八个板块、二十一个页面，对话、定时任务、专家讨论、技能开关、模型凭据全在里面点。

面板不替换 Hermes 内核。推理和消息网关仍由上游提供，面板通过 Unix socket 和 HTTP 代理它们。仓库里的 `app/python/` 是对上游 Python 层的补丁，不是另写一套。

前端是静态 HTML + CSS + 原生 JS，**没有打包器**。`index.html` 里 `<script>` 的顺序就是依赖顺序。这样做的好处是改一行刷新就能看见，坏处是顺序不能乱挪——`app/ui/ARCHITECTURE.md` 把这条写成了规矩。

## 三种装法

| 形态 | 产物 | 装在哪 | 什么时候选它 |
|---|---|---|---|
| Windows 桌面 | `CHATES-Setup-<版本>.exe`（约 235 MB） | 用户目录，NSIS 安装，自带 Electron 与本机运行时 | 只想用，不想碰命令行 |
| fnOS 应用 | `chates_<版本>.fpk`（约 33 MB） | `/vol1/@appcenter/chates`，桌面图标进面板 | NAS 常开机，要和影视、相册、笔记放一起 |
| 纯网页 | `fpk-bin/hermes-panel.mjs` | 随便哪台机器，数据目录与代码分离 | 开发、只调样式、或在没装 fnOS 的机器上跑 |

三个形态共用同一份 `app/ui` 与 `app/server`。区别只在宿主：Windows 走 Electron 主进程，fnOS 走应用 socket，纯网页走 TCP。

## 现在能做什么

导航以 `app/ui/js/panel-navigation.js` 顶部的 `groups` 数组为唯一真源，当前 **8 个板块、21 个页面**。

| 板块 | 页面 | 干什么 |
|---|---|---|
| 对话 | 会话 | 流式输出、工具卡、气泡状态、发送队列与断线续发、斜杠命令、选项卡片、画布视图 |
| 协作 | 专家库 · 专家讨论 · 任务方案 | 角色库、圆桌多 Agent 讨论、把讨论结论落成任务方案 |
| 任务 | 定时任务 | cron 与自然语言建任务、执行历史、前后置钩子、结果投递 |
| 档案 | 提示词 · 知识库 · 留痕录 | `SOUL.md`、`MEMORY.md`、`AGENTS.md` 都是纯文本，技能与记忆直接改 |
| 能力 | 消息渠道 · 外接工具 · 工具集 · 技能 | 逐项启用、关闭、配置，对应上游 toolsets 与通道接口 |
| 模型 | 概览 · 模型选择 · 服务商 · 能力后端 · 配置 | 供应商凭据、模型池、按域绑定生图与语音等能力后端 |
| 维护 | 运行状态 · 用量统计 · 本地版本 | 进程状态、日志按级别与组件筛、每次会话 token 用量 |
| 设置 | 偏好设置 | 主题与界面偏好 |

<table>
<tr>
<td width="50%"><img src="docs/img/collab.jpg" alt="专家库页面"></td>
<td width="50%"><img src="docs/img/tools.jpg" alt="技能与工具页面"></td>
</tr>
</table>

## 装

### 一、Windows 桌面版

1. 从[下载目录](https://s27.fnnas.net/s/70bb0c6f5b3d4a88a6)取 `CHATES-Setup-1.20.10.exe` 与 `SHA256SUMS.txt`
2. `certutil -hashfile CHATES-Setup-1.20.10.exe SHA256` 对一遍
3. 双击安装，一路下一步；装完桌面一个图标
4. 打开后在「模型」页填供应商 API Key，启动服务

升级只换程序本体，`%APPDATA%\CHATES` 里的 `.env`、`config.yaml`、笔记、知识库一个字节不动。

### 二、fnOS 上装 `.fpk`（常规用法）

前提：fnOS、约 1 GB 空间、先在应用中心装好 `nodejs_v24`（包清单不声明这个依赖，不会自动装）。

1. 同一个[下载目录](https://s27.fnnas.net/s/70bb0c6f5b3d4a88a6)取 `chates_1.20.10.fpk`
2. `sha256sum -c` 对一遍校验值
3. 应用中心 → 右上角「手动安装」→ 选文件 → 下一步到底；装完应用名是 `chates`
4. 桌面图标打开面板，「模型」页填供应商 API Key，启动服务

包内不带任何密钥，装完必须自己配；不配模型时网关不起属正常。

运行时：面板走应用运行目录下的 `chates.sock`；`monitor.js` 把请求代理到 Gateway。写操作（改配置、重启进程）必须带 `monitor.token`，只读查询免鉴权，token 每次启动重新生成。

### 三、本地起面板（不依赖 fnOS）

```bash
node fpk-bin/hermes-panel.mjs --port 9000 --no-open
```

纯 TCP 模式拉起 `app/server/monitor.js`，默认端口 8650、自动找空闲端口；数据目录默认 `~/.hermes-panel/data`，与代码分开，升级不丢配置。`--data`、`--var` 可覆盖。完整对话能力仍需要本机有 Hermes 运行时与 Python venv。

### 四、只调前端样式

面板是静态文件，随便一个静态服务器指到 `app/ui` 就能看配色、间距、侧栏、按钮、空状态。带数据验收得走真实后端。

页面里有一个 `<base href>` 指向部署前缀，用 `file://` 直接打开会把相对路径解析错、资源全 404。验证必须走 HTTP。

## 升级与回退

- 支持从 1.20.x 任意版本直接升级，不用逐版递进。
- 升级前建议先关掉正在运行的 CHATES。
- 应用数据（会话、配置、知识库）在数据目录，升级不整目录覆盖；Windows 旧安装目录会被复用，安装期只清理 `app/data` 下的旧运行时。
- 回退：卸载当前版本，装回 1.20.9 安装包。数据目录不随卸载删除；旧版遇到不认识的配置项会忽略，不报错。

## 仓库结构

```
app/ui/        前端：静态 HTML + CSS + 原生 JS（102 个 js，顺序写在 index.html）
app/server/    后端：按域拆 63 个 panel-*.js，monitor.js 保留跨域编排
app/python/    对上游 Python 层的补丁（3 个 panel*.py，editable 安装，改文件 + 重启生效）
app/bin/       hermes 与 monitor-api 的命令行入口
fpk-bin/       跨平台启动器 hermes-panel.mjs（纯 node，不依赖 fnOS）
electron/      Windows 桌面壳、NSIS 安装器与安装钩子
release-tools/ 打包与发布链：fpk / exe / 内核快照 / 发版前置闸 / 新鲜度闸
kernel/        内核快照（CI 产物，挂 Release，不进 git）
tests-js/      前端单元测试（vitest）
data-skeleton/ 首次启动的数据骨架（SOUL / config / knowledge / skills）
wizard/        安装与卸载向导
docs/          项目主页（单文件自包含）、下载说明与截图
```

## 想一起改？

先说清楚要什么、不要什么，省得你写完才被打回。

**受欢迎的**：能用一句话说清症状的 bug 修复、面板本身的交互/排版/性能改进、文档订正。

**直接拒的**：纯格式化 PR（只改空格引号，会把 `git blame` 冲烂）、引入外部 CDN 或在线字体（自托管要断网可用）、一个 PR 混三件事、把密钥或内网地址带进来。

**先开 issue 商量**：跨文件重构、改公开接口、新增依赖、超过 300 行的改动。

规矩全文在 [CONTRIBUTING.md](CONTRIBUTING.md)，最该看的三节：

- [Commit 怎么写](CONTRIBUTING.md) —— 标题 72 字以内，大改动必须写清「为什么改 / 改成什么 / 怎么验证」
- [PR 怎么提](CONTRIBUTING.md) —— 一个 PR 一件事，贴命令输出而不是「本地测过了」
- [评审看什么](CONTRIBUTING.md) —— 只看四件事：意图读不读得懂、有没有验证证据、有没有破坏已有契约、diff 里有没有夹带

PR 进来会自动跑三道检查：commit 说明是否说得清、架构门禁（只拦新增，存量 115 条不追究）、敏感信息与外链扫描。

## 改代码

### 前端四条规矩

以下路径均相对 `app/ui/`。

1. **分层**：`core/`（基础设施）→ `chat/`（对话）→ `panels/`（页面）→ `js/panel-*.js`（历史补丁）。顺序写死在 `index.html`，不能随便挪。
2. **组件**：新代码用 `ui.modal()` / `ui.confirm()` / `ui.toast()`（`js/core/ui-kit.js`），不要手拼弹窗，不要用原生 `confirm()` / `alert()`。
3. **加页面**：在 `panel-navigation.js` 的 `groups` 加一条 + 在 `index.html` 建静态 `#page-<id>` 容器 + 一个属主 JS。页面容器不许运行时 `createElement` 造。
4. **改完改版本号**：JS/CSS 引用上的 `?v=` 同步改；颜色走 `var(--token)`，别写死 hex。

改之前先对照 `app/ui/ARCHITECTURE.md`：板块→页面→属主文件的表、覆盖链（哪些符号改了不生效）、组件契约都在里面。里面的数字是快照，以代码为准。

### 后端

接口按域拆在 `app/server/panel-<域>.js`（63 个），多数以 handler 工厂导出，外部依赖（Python 路径、数据根、队列文件、`checkToken`）以参数注入，便于单测。`monitor.js` 保留跨域编排：进程管理、渠道接入、自动更新。Python 层补丁在 `app/python/`，editable 安装，改文件 + 重启即生效。

### 构建与发布

发布链全在 `release-tools/`，都是脚本，没有隐藏步骤：

```bash
release-tools/preflight_release.py    # 发版前置闸：版本号、清单、敏感信息
release-tools/build-fpk.sh            # 出 fpk
release-tools/build-exe.sh            # 出 Windows 安装包（需 Windows 侧 electron 环境）
```

打包后有一道**新鲜度闸**：解包，按本次提交清单逐文件比对，对不上直接让流水线失败。同步脚本对未登记脱敏规则的文件从「静默跳过」改为报错退出。这两条都是 1.20.10 加的——之前的包可能带着旧内核发出去而没人知道。

### 跑前端测试

```bash
cd tests-js && npm ci && npm test
```

## 已知限制

- 前端没有模块系统，靠 `<script>` 顺序。漏改 `?v=` 等于没改。
- `app/ui/js/panel-*.js` 历史模块与 `js/panels/` 职责重叠，动同一面板要两处都看。部分页面有多个补丁层，存在被后面文件覆盖的符号。
- `app/server/monitor.js` 仍是 **559 KB 单文件**（跨域编排，故意没拆），单测困难。
- 原生 `confirm()` / `alert()` 仍有残留。
- 画布节点树按会话存在浏览器 `localStorage`，换浏览器或清缓存不携带；生成的图片本身走工作区目录。
- 画布是会话视图切换，不新增后端会话类型。生图依赖 `config.yaml` 的 `image_gen` 配置。
- Windows 面板的配置备份目录若由高权限装出来，当前用户可能没有写权限；症状是保存报 403，修法见安装器说明。
- 部分运维脚本写死 fnOS 路径，非 fnOS 环境请用 `fpk-bin/hermes-panel.mjs`。
- Windows 上首次打开工作区终端有 1~2 秒延迟，属 ConPTY 初始化耗时。
- 移动端打开工作区面板会整屏覆盖聊天区，按设计，点右上角 × 关闭即回对话。

## 文档

| 文件 | 用途 |
|---|---|
| `app/ui/ARCHITECTURE.md` | 前端架构唯一真源：板块→页面→属主、覆盖链、组件契约、已知债 |
| `app/ui/README.md` | 前端文件索引与加载顺序 |
| `docs/ARCHITECTURE.md` | 项目主页与 `docs/index.html` 的结构说明 |
| `docs/DOWNLOAD.md` | 安装包下载与校验、国内加速链路说明 |
| `release-notes.md` | 当前版本的改动、升级步骤、验证清单、已知问题 |
| `JOURNEY.md` | 为什么这么拆、试过哪些没成 |
| `UPDATE-LOG.md` | 逐版本改动记录 |
| `WORK-MEMORY.md` | 工作记忆：当前进度、待办、约定 |
| `CHANGELOG*.md` | 上游 Hermes Agent 的变更 |
| `AGENTS.md` / `CLAUDE.md` | 给 AI 助手看的仓库约定 |

## 上游与许可

- [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent) — Agent 运行时本体
- [veenyi/fnos-hermes-agent](https://github.com/veenyi/fnos-hermes-agent) — fnOS `.fpk` 打包与基座适配
- fnOS / 飞牛 OS — 应用运行环境

本仓库以 **GPL-3.0** 发布（见 `LICENSE`）。面板之外的 Hermes 内核、模型服务与消息平台由各自上游提供。