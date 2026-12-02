#!/usr/bin/env python3
"""面板 → config.yaml 的 display.tool_progress 读写（2026-12-03）

为什么单独一个脚本：
  - config.yaml 是内核配置，YAML 注释和缩进不能丢，JS 侧没有靠谱的
    round-trip YAML 编辑器；Python 有 PyYAML 的 safe_load/safe_dump。
  - 面板其它配置（panel-workspace.json）是 JSON，和 config.yaml 不是一套，
    混着改会出现「面板显示 A、内核读 B」。

用法：
  python3 panel_display_progress.py get              # 打印当前值
  python3 panel_display_progress.py set <mode>       # 写入并回读校验
  mode ∈ off | new | all | verbose

写前备份到 config.yaml.bak-display，写完回读比对，不等就 exit 1。
"""
import sys, os, shutil, json

VALID = {"off", "new", "all", "verbose"}
CONFIG = sys.argv[1] if len(sys.argv) > 1 and not sys.argv[1].startswith("-") else None

def cfg_path():
    env = os.environ.get("HERMES_CONFIG")
    if env:
        return env
    home = os.environ.get("HERMES_HOME") or "/vol3/@apphome/chates/data"
    return os.path.join(home, "config.yaml")

def load():
    import yaml
    p = cfg_path()
    if not os.path.exists(p):
        return p, {}
    with open(p, encoding="utf-8") as f:
        d = yaml.safe_load(f) or {}
    if not isinstance(d, dict):
        d = {}
    return p, d

def get_mode():
    _, d = load()
    raw = (d.get("display") or {}).get("tool_progress", "all")
    if raw is False:
        return "off"
    if raw is True:
        return "all"
    m = str(raw or "all").strip().lower()
    return m if m in VALID else "all"

def set_mode(mode):
    import yaml
    mode = (mode or "").strip().lower()
    if mode not in VALID:
        print(json.dumps({"ok": False, "error": f"invalid mode: {mode}"}, ensure_ascii=False))
        return 1
    p, d = load()
    disp = d.get("display")
    if not isinstance(disp, dict):
        disp = {}
    disp["tool_progress"] = mode
    d["display"] = disp
    if os.path.exists(p):
        shutil.copy2(p, p + ".bak-display")
    tmp = p + ".tmp-display"
    with open(tmp, "w", encoding="utf-8") as f:
        yaml.safe_dump(d, f, allow_unicode=True, sort_keys=False, default_flow_style=False)
    os.replace(tmp, p)
    # 回读校验
    back = get_mode()
    ok = back == mode
    print(json.dumps({"ok": ok, "mode": back, "path": p}, ensure_ascii=False))
    return 0 if ok else 1

if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "get"
    if cmd == "get":
        print(json.dumps({"ok": True, "mode": get_mode()}, ensure_ascii=False))
        sys.exit(0)
    if cmd == "set":
        if len(sys.argv) < 3:
            print(json.dumps({"ok": False, "error": "set 需要 mode 参数"}, ensure_ascii=False))
            sys.exit(1)
        sys.exit(set_mode(sys.argv[2]))
    print(json.dumps({"ok": False, "error": f"unknown cmd: {cmd}"}, ensure_ascii=False))
    sys.exit(1)
