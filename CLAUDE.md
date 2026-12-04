# Hermes Python 内核（外部改造）

这是 Hermes Agent 的 Python 核心，作为独立 git 仓库维护。

## 这是哪一层

Hermes 在本项目里分四层，每层生效方式不同：

| 层 | 位置 | 生效方式 |
|---|---|---|
| 面板前端 | `app/ui/`（`index.html` + `js/` + `css/`） | 刷新浏览器即可，改完要同步 `?v=` |
| 面板后端 | `app/server/` 下的 `panel-*.js` | 需要重启应用 |
| Python 内核 | 本目录（editable install） | 改文件 + 重启应用 |
| 配置 | `config.yaml` | 走面板接口，或重启应用 |

## 常用命令

```bash
git status / git diff / git log --oneline -5
git checkout -- 某文件          # 单个改动秒回
```

改完先做语法检查，再重启：

```bash
python -m py_compile <改动的文件>
```

## 注意事项

- **editable install**：改本目录文件后重启即生效，不需要重新 `pip install`
- **不要起第二个 gateway**：`--force` 会写坏共享的 state
- **升级会整目录覆盖本目录**：改动要回流到源仓库，否则下次升级会丢
- 升级后如果 git 元数据失效，运行项目的 `dev/hermes-dev.sh repair` 重建指针

## 改动记录

改完在知识库的 `knowledge/项目/YYYY-MM-DD-<主题>.md` 写一条记录：
动了什么 / 为什么 / 怎么验证的 / 怎么回滚。

半年后回来的人（包括你自己）只有这份记录能告诉他当时为什么不选另一条路。
