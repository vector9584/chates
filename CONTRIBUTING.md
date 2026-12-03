# 参与贡献

CHATES 是给 [Hermes Agent](https://github.com/NousResearch/hermes-agent) 做中文控制面板、并打包成
fnOS `.fpk` 与 Windows 安装包的项目。它是单人维护的衍生项目，不是自研 Agent 内核——
这一点先说清楚，能省掉很多错位的期待。

## 先判断你要改的是哪一层

| 你想改 | 该去哪 |
|---|---|
| 面板界面、面板后端接口、打包脚本、安装器 | 本仓库 |
| Agent 运行时、模型调用、工具系统 | [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent) |
| fnOS `.fpk` 基座与打包适配 | [veenyi/fnos-hermes-agent](https://github.com/veenyi/fnos-hermes-agent) |

上游能修的问题请提到上游去。在本仓库改内核代码，下次同步就会冲突。

## 报问题

Issue 里请写清四件事：

1. 版本号（面板「设置 → 关于」或 `version.json` 里的 `version`）
2. 跑在哪种环境：fnOS `.fpk` / Windows 安装包 / 从源码跑
3. 复现步骤，能贴日志就贴日志（`hermes.log`、浏览器控制台）
4. 你期望发生什么、实际发生了什么

只说「打不开」「用不了」的，我没法定位，通常会请你补信息而不是直接修。

## 提代码

这个项目用**两个仓库**：

- 全量仓（Gitea `hermes-study/chates-dev`）——唯一真源，含开发手册与内部脚本
- 脱敏仓（GitHub `vector9584/chates`）——由全量仓单向生成，不手改

公开的 GitHub 仓是从全量仓同步出来的，所以**请不要直接往 GitHub 提交大改动**——
它会在下一次同步时被覆盖。流程是：

1. 开 Issue 说明你要改什么、为什么
2. 我确认方向后（或你拿到全量仓权限后）在全量仓改
3. 改完跑检查，再同步到脱敏仓

### 改完必须自检

```bash
dev/hermes-dev.sh check <改动的文件>     # node --check 或 py_compile
python3 scripts/skill_audit.py          # 只在你动了技能库时
python3 sync_full_to_pub.py --check     # 只在你动了同步清单/规则时
```

改前端要同步 `?v=`（文件 md5 前 8 位），否则是缓存假象不是修好了。
改完在 `knowledge/项目/YYYY-MM-DD-<主题>.md` 留一条记录：动了什么、为什么、怎么验证、怎么回滚。

### 提交信息

```
<范围>: <一句话结果>
```

范围用改动所属模块（`panel`、`fpk`、`win`、`release`、`docs`），一句话讲结果不讲过程。
「修复 bug」这种不给信息的不收。

## 许可

本仓库以 **GPL-3.0** 发布，全文见 [`LICENSE`](LICENSE)。

你提交的代码默认按 GPL-3.0 授权。其中来自 Hermes Agent 的衍生部分保留上游 MIT 版权，
声明见 [`NOTICE`](NOTICE)。提交前请确认你有权按上述条款授权你提交的内容——
不要把来源不明或许可证不兼容的代码贴进来。
