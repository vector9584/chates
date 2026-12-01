#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""PTY 代理：为 monitor.js 的 /api/terminal/ws 提供真正的伪终端。

背景：monitor 原实现用 child_process.spawn("/bin/bash", ["-i"], {stdio:"pipe"})
启动交互 shell。bash -i 在无 TTY 时打印:
    bash: cannot set terminal process group (N): Inappropriate ioctl for device
    bash: no job control in this shell
且 Ctrl+C / 前后台任务全部失效。

本脚本用 Python 标准库 pty.fork() 创建真实 PTY：子进程自动成为会话首领并
获得控制终端（setsid + TIOCSCTTY），因此 job control / 信号 / 全屏程序全部
正常。父进程负责 PTY master fd <-> stdin/stdout 双向转发。

控制帧协议（从 stdin 读取，与用户输入区分）：
    \x1b[HERMES1\x1bRESIZE\x1b{rows};{cols}\x1b[HERMES2
    \x1b[HERMES1\x1bPING\x1b[HERMES2        → 回写 PONG
用法：
    python3 pty_bridge.py [--shell SHELL] [--cwd DIR] [--login]

Windows（2026-12-01 新增）：
    POSIX 的 pty.fork()/fcntl/termios 在 Windows 上一个都不存在，本脚本原先
    import 阶段就崩，monitor.js 只能退回管道 shell（没有 job control、跑不了
    vim/top 全屏、Ctrl+C 靠管道信号）。现在按平台分派：
      · Linux/macOS → pty.fork()（原逻辑，未改）
      · Windows     → pywinpty（ConPTY），随包已带（runtime/python, pywinpty 2.0.15）
    两个平台共用同一套控制帧协议，monitor.js 与前端无需区分平台。
"""
import argparse
import errno
import os
import signal
import struct
import sys
import threading
import time

# 2026-12-01：Windows 原生没有 pty/fcntl/termios/fork，import 阶段就炸，
# 于是 monitor.js 在 Windows 上只能退回管道 shell（cmd.exe /Q /K）——
# 命令能跑，但没有 job control、vim/top 全屏、Ctrl+C 靠管道信号也不可靠。
# 现在按平台条件导入：POSIX 走原来的 pty.fork()，Windows 走 pywinpty（ConPTY）。
# Windows 包里已经带 Python 3.11 + pywinpty 2.0.15（runtime/python），零新增依赖。
_IS_WIN = sys.platform == "win32"

if _IS_WIN:
    # ConPTY 的读是阻塞的，且 select() 在 Windows 上只认 socket，不能拿它等 stdin，
    # 所以这边用一条读线程把 ConPTY 输出泵到 stdout，主线程只管 stdin。
    pass
else:
    import ctypes
    import fcntl
    import pty
    import select
    import termios

# ── 控制帧分隔符 ──────────────────────────────────────────────────────
_CTRL_HEAD = b"\x1b[HERMES1\x1b"
_CTRL_TAIL = b"\x1b[HERMES2"

_TERM_DEFAULT = "xterm-256color"

# 全局句柄：供 SIGHUP 处理器关闭 PTY master，触发子 shell 退出
_master_fd = -1
_child_pid = 0


def _handle_hup(signum, frame):
    """前端断开（monitor 发 SIGHUP）：关闭 PTY master + SIGTERM 子 shell。"""
    _log("SIGHUP received, tearing down PTY")
    if _child_pid > 0:
        try:
            os.kill(_child_pid, signal.SIGTERM)
        except OSError:
            pass
    if _master_fd > 0:
        try:
            os.close(_master_fd)
        except OSError:
            pass


def _log(msg: str) -> None:
    try:
        sys.stderr.write("[pty_bridge] " + msg + "\n")
        sys.stderr.flush()
    except Exception:
        pass


def _set_winsize(fd: int, rows: int, cols: int) -> None:
    rows = max(2, min(int(rows or 0) or 24, 32767))
    cols = max(2, min(int(cols or 0) or 80, 32767))
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    except OSError:
        pass


def _set_nonblock(fd: int) -> None:
    flags = fcntl.fcntl(fd, fcntl.F_GETFL, 0)
    fcntl.fcntl(fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)


def _split_frames(ctrl_buf: bytes, data: bytes):
    """纯解析 stdin 数据里的控制帧，不执行任何动作。

    返回 (剩余 ctrl_buf, [payload...], 应转发给 PTY 的用户输入)。
    2026-12-01 从 _process_stdin_data 抽出来：POSIX 用 ioctl 改窗口大小，
    Windows 用 ConPTY 的 setwinsize，动作不同但**解析规则必须一样**，
    否则两个平台会把同一串字节解成不同结果。

    注意：控制帧与用户输入可能在同一块数据里（pipe 合并写入），
    解析完控制帧后必须把剩余内容转发给 PTY，否则首批命令会丢失。
    """
    ctrl_buf += data
    leftover = b""
    frames = []
    while True:
        head = ctrl_buf.find(_CTRL_HEAD)
        if head < 0:
            # 无控制帧头：全部是用户输入
            leftover += ctrl_buf
            ctrl_buf = b""
            break
        if head > 0:
            leftover += ctrl_buf[:head]
        tail = ctrl_buf.find(_CTRL_TAIL, head)
        if tail < 0:
            # 帧不完整：保留待后续数据拼齐（head 前内容已提取转发）
            ctrl_buf = ctrl_buf[head:]
            break
        frames.append(ctrl_buf[head + len(_CTRL_HEAD):tail])
        ctrl_buf = ctrl_buf[tail + len(_CTRL_TAIL):]
    return ctrl_buf, frames, leftover


def _apply_frame_posix(payload: bytes, master_fd: int, child: int) -> None:
    """POSIX：RESIZE 走 TIOCSWINSZ + SIGWINCH，PING 回 PONG。"""
    if payload.startswith(b"RESIZE\x1b"):
        try:
            rc = payload[len(b"RESIZE\x1b"):].split(b";")
            rows, cols = int(rc[0]), int(rc[1])
            _set_winsize(master_fd, rows, cols)
            if child > 0:
                try:
                    os.kill(child, signal.SIGWINCH)
                except OSError:
                    pass
        except Exception:
            pass
    elif payload == b"PING":
        try:
            os.write(1, b"PONG\n")
        except OSError:
            pass


def _process_stdin_data(data: bytes, ctrl_buf: bytes, master_fd: int, child: int):
    """POSIX 路径：解析 + 就地执行控制帧，返回 (剩余 ctrl_buf, 用户输入)。"""
    ctrl_buf, frames, leftover = _split_frames(ctrl_buf, data)
    for payload in frames:
        _apply_frame_posix(payload, master_fd, child)
    return ctrl_buf, leftover


def _win_shell(arg_shell: str) -> str:
    """把 POSIX 风格的 --shell 换成 Windows 能执行的东西。

    monitor.js 那边两边共用一条命令行（`--shell /bin/bash`），
    Windows 上原样传给 ConPTY 只会报「系统找不到指定的文件」。
    """
    s = (arg_shell or "").strip()
    if s and not s.startswith("/") and ":" not in s:
        return s  # 已经是 cmd.exe / powershell.exe 之类
    comspec = os.environ.get("ComSpec")
    if comspec and os.path.isfile(comspec):
        return comspec
    root = os.environ.get("SystemRoot") or r"C:\Windows"
    cand = os.path.join(root, "System32", "cmd.exe")
    return cand if os.path.isfile(cand) else "cmd.exe"


def _main_win(args) -> int:
    """Windows：pywinpty（ConPTY）版本的同一套协议。

    与 POSIX 的差别只有三条，别的一模一样：
      1. 没有 fork/exec，交给 PtyProcess.spawn；
      2. select() 在 Windows 不认 stdin/管道，改成「读线程泵输出 + 主线程读 stdin」；
      3. 窗口大小走 proc.setwinsize()，不发 SIGWINCH。
    协议本身（控制帧 [HERMES1...[HERMES2、原始字节流）一个字没动 ——
    monitor.js 和前端不需要知道对面是哪个平台。
    """
    try:
        from winpty import PtyProcess  # type: ignore
    except ImportError as exc:
        _log("pywinpty 不可用，无法启用 ConPTY: %s" % exc)
        return 3

    # 2026-12-01 根因：Windows 的 fd 0/1 默认是文本模式（O_TEXT），在它们上面调
    # os.read()/os.write() 会直接抛 OSError[EINVAL]。表现极具误导性 —— ConPTY 明明
    # 起得来（日志停在 "spawning"），进程却在 0.1 秒内 rc=0 退出：主循环第一轮
    # os.read(0) 就失败，被 except OSError 当成「前端断线」处理，直接收摊走人，
    # 于是前端看到的是「终端一闪就断、一个字都没有」。
    # 必须先把这两个 fd 切成二进制，才能收发原始字节流。
    try:
        import msvcrt
        msvcrt.setmode(0, os.O_BINARY)
        msvcrt.setmode(1, os.O_BINARY)
        _log("stdin/stdout switched to binary mode")
    except Exception as exc:
        _log("setmode 失败（继续尝试）: %s" % exc)

    shell = _win_shell(getattr(args, "shell", "") or "")
    cwd = args.cwd or os.environ.get("USERPROFILE") or os.environ.get("TEMP") or "C:\\"
    if not os.path.isdir(cwd):
        cwd = os.environ.get("USERPROFILE") or os.environ.get("TEMP") or "C:\\"

    # 不显式传 env（2026-12-01 实测）：传了 os.environ.copy() 之后 spawn 会卡在
    # CreateProcess 里不返回 —— 日志停在我自己的 "spawning" 一行，连 "spawned pid=" 都
    # 出不来，前端表现为「终端一直空白」。同一个 pywinpty 不传 env 时秒起、提示符正常
    # （实机 probe 拿到 `casm@DESKTOP-UV0HDS4 C:\Users\casm>`）。
    # 另外 SSH 会话并不带完整的用户环境，copy 出来的那点变量本身也不够 cmd 用，
    # 交给 ConPTY 继承父进程环境反而更接近「用户自己开的终端」。
    _log("ConPTY spawning shell=%s cwd=%s" % (shell, cwd))
    try:
        proc = PtyProcess.spawn(shell, cwd=cwd, dimensions=(24, 80))
    except Exception as exc:
        _log("ConPTY 启动失败: %s" % exc)
        return 4
    _log("ConPTY spawned pid=%s" % getattr(proc, "pid", "?"))

    stop = threading.Event()

    def _pump_out() -> None:
        """把 ConPTY 输出泵到 stdout(1)。proc.read 是阻塞的，超时/EOF 都要能退出。"""
        _log("pump thread started")
        while not stop.is_set():
            try:
                chunk = proc.read(4096)
            except EOFError:
                break
            except Exception as exc:
                _log("ConPTY read 异常: %s" % exc)
                break
            if chunk is None:
                break
            if isinstance(chunk, str):
                if not chunk:
                    if not proc.isalive():
                        break
                    continue
                buf = chunk.encode("utf-8", "replace")
            else:
                if not chunk:
                    if not proc.isalive():
                        break
                    continue
                buf = chunk
            try:
                os.write(1, buf)
            except OSError:
                break
            try:
                sys.stdout.flush()
            except Exception:
                pass
        stop.set()

    th = threading.Thread(target=_pump_out, name="conpty-out", daemon=True)
    th.start()

    # 主线程：读 stdin（用户的按键 + 控制帧），转发给 ConPTY
    ctrl_buf = b""
    while not stop.is_set():
        try:
            data = os.read(0, 65536)
        except OSError:
            break
        if not data:
            break  # stdin EOF = monitor 关掉了管道
        try:
            ctrl_buf, frames, leftover = _split_frames(ctrl_buf, data)
        except Exception as exc:
            _log("控制帧解析异常: %s" % exc)
            continue
        for payload in frames:
            try:
                if payload.startswith(b"RESIZE\x1b"):
                    rc = payload[len(b"RESIZE\x1b"):].split(b";")
                    rows = max(2, min(int(rc[0]) or 24, 32767))
                    cols = max(2, min(int(rc[1]) or 80, 32767))
                    proc.setwinsize(rows, cols)
                elif payload == b"PING":
                    os.write(1, b"PONG\n")
            except Exception as exc:
                _log("控制帧执行失败: %s" % exc)
        if leftover:
            try:
                # 2026-12-01（主人第 1 条）：ConPTY 只把 CR 当回车提交；前端已改发 CR，
                # 这里再兜一层 —— 粘贴/批量输入里的裸 LF 一律翻成 CRLF，否则只回显不执行。
                txt = leftover.decode("utf-8", "replace")
                if "\n" in txt:
                    txt = txt.replace("\r\n", "\n").replace("\n", "\r\n")
                proc.write(txt)
            except Exception as exc:
                _log("ConPTY write 异常: %s" % exc)
                break
        try:
            if not proc.isalive():
                break
        except Exception:
            break

    stop.set()
    try:
        proc.terminate(force=True)
    except Exception:
        pass
    _log("ConPTY session closed")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="PTY bridge for monitor terminal")
    ap.add_argument("--shell", default="/bin/bash")
    ap.add_argument("--cwd", default=None)
    ap.add_argument("--login", action="store_true")
    args = ap.parse_args()

    # 2026-12-01：Windows 走 ConPTY 分支（pywinpty）。POSIX 那条路一个字节没动。
    if _IS_WIN:
        return _main_win(args)

    shell = args.shell
    if args.login:
        argv = [shell, "--login", "-i"]
    else:
        argv = [shell, "-i"]

    cwd = args.cwd or os.environ.get("HOME") or "/"
    if not os.path.isdir(cwd):
        try:
            os.makedirs(cwd, exist_ok=True)
        except OSError:
            cwd = os.environ.get("HOME") or "/"

    env = os.environ.copy()
    env["TERM"] = env.get("TERM") or _TERM_DEFAULT
    env.setdefault("LANG", "C.UTF-8")
    env.setdefault("COLORTERM", "truecolor")
    if "PS1" not in env:
        env["PS1"] = "\\u@\\h:\\w\\$ "

    # 初始尺寸（与主流 80x24 一致；前端连接后会用 RESIZE 帧校正）
    master, slave = pty.openpty()
    _set_winsize(slave, 24, 80)

    _log(f"spawning {argv} cwd={cwd}")

    pid = os.fork()
    if pid == 0:
        # 父进程死亡（含 SIGKILL）时自动终止 shell：PR_SET_PDEATHSIG = SIGTERM
        try:
            ctypes.CDLL(None).prctl(1, signal.SIGTERM, 0, 0, 0)
        except Exception:
            pass
        # 子进程：成为会话首领并获取控制终端
        os.setsid()
        try:
            fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
        except OSError:
            pass
        try:
            os.dup2(slave, 0)
            os.dup2(slave, 1)
            os.dup2(slave, 2)
        finally:
            if slave > 2:
                os.close(slave)
            if master > 2:
                os.close(master)
        os.chdir(cwd)
        os.execvpe(argv[0], argv, env)

    # 父进程：关闭不需要的 slave fd
    os.close(slave)
    global _master_fd, _child_pid
    _master_fd = master
    _child_pid = pid
    signal.signal(signal.SIGHUP, _handle_hup)
    _set_nonblock(master)
    _set_nonblock(0)

    # 主循环：master <-> stdin(0) 双向转发，stdin 解析控制帧
    ctrl_buf = b""
    alive = True
    while alive:
        try:
            rlist, _, _ = select.select([master, 0], [], [], 0.5)
        except (OSError, ValueError):
            break
        if master in rlist:
            try:
                data = os.read(master, 65536)
            except OSError as exc:
                if exc.errno in (errno.EIO, errno.EBADF):
                    break  # 子进程退出，PTY 关闭
                if exc.errno == errno.EAGAIN:
                    data = b""
                else:
                    break
            if not data:
                break
            try:
                os.write(1, data)
            except OSError:
                break
        if 0 in rlist:
            try:
                data = os.read(0, 65536)
            except OSError as exc:
                if exc.errno in (errno.EIO, errno.EBADF, errno.EAGAIN):
                    data = b""
                else:
                    break
            if not data:
                # stdin EOF = 前端断开，终止 shell
                break
            if _CTRL_HEAD in data or ctrl_buf:
                # 含控制帧：解析帧后剩余部分转发给 PTY（不能丢弃！）
                ctrl_buf, leftover = _process_stdin_data(data, ctrl_buf, master, pid)
                if leftover:
                    try:
                        os.write(master, leftover)
                    except OSError:
                        break
            else:
                try:
                    os.write(master, data)
                except OSError:
                    break
        # 子进程退出检测
        try:
            wpid, status = os.waitpid(pid, os.WNOHANG)
            if wpid == pid:
                alive = False
        except ChildProcessError:
            alive = False
        except OSError:
            pass

    # 收尾顺序不能反（2026-12-01 实测原版 bug）：原来先 os.waitpid(pid, 0) 再
    # os.close(master)，于是 stdin 被关掉（前端断线但没发 SIGHUP）时，子 shell 还在
    # 等 PTY，父进程却在等子 shell —— 两边互等，进程永久挂着不退。
    # 正确顺序：先断 master（子 shell 下次读写拿 EIO 自己退出），再 SIGTERM，最后限时收割。
    try:
        os.close(master)
    except OSError:
        pass
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        pass
    try:
        os.waitpid(pid, 0)
    except (ChildProcessError, OSError):
        pass
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(0)
