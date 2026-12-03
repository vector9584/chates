#!/usr/bin/env python3
"""Read-only search across panel, room and channel conversations.

2026-12-03 重写：
  结果横跨面板 JSON 与 state.db，同一当前会话被重复列出，且 state.db 标题为空时
  回退显示 api_server；热门关键词还因 FTS 命中后 ORDER BY timestamp 触发临时排序，
  真测达 16 秒。现按会话/消息唯一键去重，并在 FTS 子查询先限 200 个 rowid。
  三字以上走 trigram；短词走最近 600 会话分批 LIKE。
"""
import json, sqlite3, sys, time
from pathlib import Path
try:
  import sys as _sys_enc
  _sys_enc.stdout.reconfigure(encoding='utf-8')
  _sys_enc.stderr.reconfigure(encoding='utf-8')
except Exception:
  pass

root = Path(sys.argv[1]); var = Path(sys.argv[2])
q = sys.argv[3].strip(); offset = int(sys.argv[4]) if len(sys.argv) > 4 else 0
LIMIT = 200
out = []; partial = False; capped = False
needle = q.casefold()

def text(v):
    if isinstance(v, str): return v
    if isinstance(v, list): return '\n'.join(str(x.get('text', '')) for x in v if isinstance(x, dict))
    return ''

def add(kind, sid, title, body, index, ts, role='assistant', message_id=None):
    if not isinstance(body, str): return
    p = body.casefold().find(needle)
    if p < 0: return
    start = max(0, p - 65); end = min(len(body), p + len(q) + 140)
    out.append(dict(kind=kind, session_id=sid, title=title or '未命名会话',
                    snippet=('…' if start else '') + body[start:end] + ('…' if end < len(body) else ''),
                    message_index=index, message_id=message_id, ts=ts or 0, role=role))

# 双数据源同一个当前 API 会话可能同时存在于面板 JSON 和 state.db。
# 面板 JSON 是 UI 原生记录，优先保留；数据库命中按消息 ID 或会话内片段去重。
def dedupe_results(rows):
    seen = set(); result = []
    for item in rows:
        sid = str(item.get('session_id') or '')
        mid = item.get('message_id')
        key = (sid, 'message', str(mid)) if mid is not None else (sid, 'snippet', item.get('snippet',''))
        if key in seen: continue
        seen.add(key); result.append(item)
    return result

if not q:
    print('{"results":[],"total":0}'); sys.exit()

# ── 1. 面板会话 + 专家房间（JSON，16M 上下，几十毫秒） ──────────────
# 2026-12-02 性能：每次搜索都要把这 90 个 JSON 重新读+解析一遍（实测 75.9MB / 0.48s），
# 而搜索是每次开新进程跑的，进程内缓存用不上。改成按 mtime 落磁盘索引：
#   data/cache/panel-search-index.json = { "<文件路径>": {mtime,size,idx:[...] } }
# 文件没改过就直接复用已解析的扁平消息表，只对改动过的文件重新解析。
# 索引里存的是「已 flatten 的纯文本 + 位置」，不是原 JSON，体积约 3.6M，
# 比每次读 75.9MB 省一大截；解析失败或索引损坏就退回全量解析，不影响正确性。
PANEL_INDEX = root / 'cache' / 'panel-search-index.json'
def load_panel_index():
    try:
        data = json.loads(PANEL_INDEX.read_text('utf-8'))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}

def build_panel_rows(prev):
    """返回 (rows, new_index)。rows 是 [(fname, sid, title, kind, body, index, ts, role)]"""
    rows = []; index = {}; changed = False
    for f in (var / 'chat/sessions').glob('*.json'):
        key = f.name
        try: st = f.stat()
        except Exception: continue
        stamp = [st.st_mtime_ns, st.st_size]
        cached = prev.get(key)
        if cached and cached.get('stamp') == stamp and isinstance(cached.get('rows'), list):
            index[key] = cached
            rows.extend(cached['rows'])
            continue
        try: s = json.loads(f.read_text('utf-8'))
        except Exception: continue
        if s.get('group'): continue
        sid = s.get('id'); title = s.get('title')
        got = [['panel', sid, title, title or '', -1, s.get('updated_at'), 'assistant']]
        for i, m in enumerate(s.get('messages', [])):
            if m.get('role') in ('user', 'assistant'):
                got.append(['panel', sid, title, text(m.get('content')), i, m.get('ts'), m['role']])
        index[key] = {'stamp': stamp, 'rows': got}
        rows.extend(got); changed = True
    # 清理已删除文件的条目，避免索引无限膨胀
    if set(prev) - set(index): changed = True
    return rows, index, changed

_panel_prev = load_panel_index()
panel_rows, _panel_index, _panel_changed = build_panel_rows(_panel_prev)
for _r in panel_rows:
    add(_r[0], _r[1], _r[2], _r[3], _r[4], _r[5], _r[6])
if _panel_changed:
    try:
        PANEL_INDEX.parent.mkdir(parents=True, exist_ok=True)
        _tmp = PANEL_INDEX.with_suffix('.tmp')
        _tmp.write_text(json.dumps(_panel_index, ensure_ascii=False), 'utf-8')
        _tmp.replace(PANEL_INDEX)
    except Exception:
        pass   # 索引写不进去不影响本次结果，下次全量解析而已

try: rooms = {r['id']: r for r in json.loads((root / 'rooms.json').read_text())}
except Exception: rooms = {}
for file in (var / 'panel-state/rooms').glob('*.json'):
    try:
        room = json.loads(file.read_text()); rooms[room['id']] = room
    except Exception: partial = True
for r in rooms.values():
    add('room', r['id'], r.get('title'), r.get('title', ''), -1, r.get('updated_at'))
    for i, m in enumerate(r.get('messages', [])):
        add('room', r['id'], r.get('title'), text(m.get('text')), i, m.get('ts'), m.get('kind'), m.get('id'))

# ── 2. 渠道会话（state.db） ────────────────────────────────────────
# 2026-11-27：state.db 不存在时，sqlite3.connect 在 ro 模式下抛错、被外层吞成 partial=True，
# 前端拿到的是「0 条结果」——用户以为搜不到，实际是库根本没有。这里先判存在性，
# 缺失就把原因带出去，让页面能显示「会话状态库还没建立」而不是假装搜完了。
db_note = ''
if not (root / 'state.db').exists():
    partial = True
    db_note = '会话状态库还没建立，发一条消息或重启应用后会自动创建'
try:
    c = sqlite3.connect('file:' + str(root / 'state.db') + '?mode=ro', uri=True, timeout=2)
    # 2026-12-02 撤掉全局 2 秒进度回调：
    # 它会作用于连接上的每一条查询（标题、FTS、回表全在内），命中多时随机打断，
    # 造成「同一个词每次搜出的条数不同」。两步查询本身实测 0.02~0.15s，
    # 不再需要死线兜底；真要出问题会走 except sqlite3.Error 如实上报。
    c.set_progress_handler(None, 0)

    # 标题命中：sessions 表很小，保持全扫
    # 2026-11-27：去掉 source!='api_server'。桌面版（Windows/macOS 打包版）的会话
    # 一律由网关以 api_server 写进 state.db，不存在 var/chat/sessions/*.json，
    # 原来那条过滤把用户全部真实会话排除干净——搜「Desktop」「casm」一律 0 条。
    # 保留 kind='channel' 便于前端跳转，语义上它现在就是「state.db 里的会话」。
    try:
        for sid, title, ts in c.execute(
            "SELECT id,COALESCE(title,display_name,''),last_activity_at FROM sessions "
            "WHERE instr(lower(COALESCE(title,display_name,'')),lower(?))>0 LIMIT 50", (q,)):
            add('channel', sid, title, title, -1, (ts or 0) * 1000)
    except sqlite3.Error: partial = True

    got = 0
    # 2026-12-03：标题不再回退到 s.source。419 个 api_server 会话没有标题，
    # 回退成 source 让结果里出现一整屏同名的「api_server」，看着像重复内容。
    # 这里留空，末尾用首条用户消息兜底（见 backfill_titles）。
    cols = "s.id,COALESCE(s.title,s.display_name,''),m.content,m.id,m.timestamp,m.role"
    # 2026-12-02 修「同样搜同一个词，结果条数每次都不同」：
    # 原来是「FTS join messages join sessions + ORDER BY timestamp DESC + 读正文」一条 SQL，
    # 正文是超大列（单行可达 27KB），负载高时 2 秒进度回调会在排序/读列中途把它打断，
    # 于是返回一批「随机截断」的结果，而且 partial 只报中断、不解释「不全」。
    # 现在拆两步：
    #   ① 只取 (id, timestamp) 走 FTS + 排序 + LIMIT —— 轻，实测 0.01s，是确定性的；
    #   ② 按 id 回表取正文，只取最终要展示的那 200 条。
    # 排序和截断在 ① 里一次定死，② 再怎么慢也不会改变「搜到哪些」，
    # 结果集只取决于数据本身，不再取决于当次机器负载。
    if len(q) >= 3:
        query = '"' + q.replace('"', '""') + '"'
    # 查询并获取匹配行 ID，分为三字以上的 FTS 路径和短词路径。
    if len(q) >= 3:
        query = '"' + q.replace('"', '""') + '"'
        # 先由 FTS 截取最多 200 个命中 rowid，再以主键回表筛 role/active；
        # 不按 timestamp/id 对全部 FTS 命中排序，避免热门词触发临时 B-tree 全量排序。
        sql = ("SELECT m.id, m.timestamp FROM messages m WHERE m.id IN ("
               "SELECT f.rowid FROM messages_fts_trigram f WHERE messages_fts_trigram MATCH ? LIMIT " + str(LIMIT) + ") "
               "AND m.role IN ('user','assistant') AND m.active=1")
        args = (query,)
        try:
            id_rows = list(c.execute(sql, args))
        except sqlite3.OperationalError:
            partial = True
            id_rows = []
        # ① 之后回表取正文。别再挂进度回调：截断点固定，命中哪些已在 ① 定死，
        #    但回调一旦中途触发只会让「显示多少条」随负载波动，纯属自己造不确定性。
        c.set_progress_handler(None, 0)
        rows = []
        for _i in range(0, len(id_rows), 80):
            _chunk = [r[0] for r in id_rows[_i:_i + 80]]
            if not _chunk: break
            _ph = ','.join('?' * len(_chunk))
            try:
                rows.extend(c.execute(
                    "SELECT m.id,m.content,s.id,COALESCE(s.title,s.display_name,''),m.timestamp,m.role "
                    "FROM messages m JOIN sessions s ON s.id=m.session_id WHERE m.id IN (" + _ph + ")", _chunk))
            except sqlite3.OperationalError:
                partial = True
                break
        sql = None; args = None
        for mid, content, sid, title, ts, role in rows:
            got += 1
            add('channel', sid, title, text(content), mid, (ts or 0) * 1000, role)
        if len(id_rows) >= LIMIT: capped = True
    else:
        # 2 字以内：trigram 用不上。先按活跃度圈出候选会话，再**分批**在候选里 LIKE。
        # 一次圈 600 个会话做一条大 IN，遇到热门词还是要扫几十万行（实测 2.3s）。
        # 改成分批 + 早停：一批 60 个会话，凑够 200 条或超过 1.5s 就收手，
        # 延迟有上界，热门词第一批就命中。
        recent = [r[0] for r in c.execute(
            "SELECT id FROM sessions "
            "ORDER BY COALESCE(last_activity_at,0) DESC LIMIT 600")]
        t0 = time.monotonic()
        for i in range(0, len(recent), 60):
            chunk = recent[i:i + 60]
            if not chunk: break
            ph = ','.join('?' * len(chunk))
            sql = ("SELECT " + cols + " FROM messages m JOIN sessions s ON s.id=m.session_id "
                   "WHERE m.session_id IN (" + ph + ") AND instr(lower(m.content),lower(?))>0 "
                   "AND m.role IN ('user','assistant') AND m.active=1 "
                   "ORDER BY m.timestamp DESC LIMIT " + str(LIMIT))
            try:
                for sid, title, content, mid, ts, role in c.execute(sql, tuple(chunk) + (q,)):
                    got += 1
                    add('channel', sid, title, text(content), mid, (ts or 0) * 1000, role)
            except sqlite3.OperationalError:
                partial = True
                break
            if got >= LIMIT:
                capped = True
                break
            if time.monotonic() - t0 > 1.5:
                partial = True
                break
        sql = None; args = None

    if sql:
        try:
            for sid, title, content, mid, ts, role in c.execute(sql, args):
                got += 1
                add('channel', sid, title, text(content), mid, (ts or 0) * 1000, role)
            if got >= LIMIT: capped = True
        except sqlite3.OperationalError: partial = True   # 进度回调中断：保留已拿到的
    c.close()
except sqlite3.Error:
    partial = True

out = dedupe_results(out)

# ── 3. 无标题会话兜底 ─────────────────────────────────────────────
# state.db 里 419 个 api_server 会话 title/display_name 都是空。原来回退成
# source 名，搜索结果里就出现一整屏同名的「api_server」——用户以为重复了，
# 其实是不同会话。这里用该会话首条用户消息的前 40 字当标题，一次 IN 查询
# 最多 60 个会话，实测 5ms 内。
def backfill_titles(rows, conn_factory):
    nameless = sorted({r['session_id'] for r in rows
                       if not str(r.get('title') or '').strip()
                       or str(r.get('title')) == '未命名会话'})
    if not nameless: return
    names = {}
    try:
        c2 = conn_factory()
        chunk = nameless[:60]
        ph = ','.join('?' * len(chunk))
        for sid, content in c2.execute(
                "SELECT session_id, content FROM messages WHERE session_id IN (" + ph + ")"
                " AND role='user' AND active=1 ORDER BY timestamp", chunk):
            if sid in names: continue
            t = text(content).strip().replace('\n', ' ')
            t = ' '.join(t.split())
            if t: names[sid] = t[:40] + ('…' if len(t) > 40 else '')
        c2.close()
    except sqlite3.Error:
        pass
    for r in rows:
        if not str(r.get('title') or '').strip() or str(r.get('title')) == '未命名会话':
            r['title'] = names.get(r['session_id']) or '未命名会话'

backfill_titles(out, lambda: sqlite3.connect('file:' + str(root / 'state.db') + '?mode=ro',
                                             uri=True, timeout=2))
out.sort(key=lambda x: x['ts'], reverse=True)

# ── 4. 一个会话一行 ────────────────────────────────────────────────
# 「搜索所有会话」原来按消息出结果：同一个会话最多刷 10 条，标题又都一样，
# 一屏看下去就是「重复内容」。改成按会话聚合，只留最新一条命中，
# 该会话总共命中几处记在 hits 上（前端可显示「共 N 处」）。
_grouped = {}
for _r in out:
    _sid = _r['session_id']
    if _sid in _grouped:
        _grouped[_sid]['hits'] += 1
    else:
        _r['hits'] = 1
        _grouped[_sid] = _r
out = list(_grouped.values())
print(json.dumps({'results': out[offset:offset + 40], 'total': len(out), 'offset': offset,
                  'has_more': offset + 40 < len(out), 'partial': partial, 'capped': capped,
                  'note': db_note},
                 ensure_ascii=False))
