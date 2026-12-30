# Records target functions invoked by the repro, excluding functions executed during module import (e.g. decorators).
# Writes each entry immediately so results survive abrupt exits or forks.
import json, os, sys, threading

_OUT = os.environ["PLASTIC_TRACE_OUT"]
_seen = set()
# True for the repro's own process; child processes count only if the repro spawned them.
_direct = [a for a in sys.orig_argv[1:2] if a.startswith("/repro/")] != []


def _write(kind, value):
    if (os.getpid(), kind, value) in _seen:
        return
    _seen.add((os.getpid(), kind, value))
    with open(f"{_OUT}/{os.getpid()}", "a") as f:
        f.write(json.dumps([kind, value, _direct]) + "\n")


def _from_repro(frame):
    """Return whether the nearest module frame belongs to the launched repro script rather than an imported target module."""
    while frame:
        if frame.f_code.co_name == "<module>":
            return frame.f_code.co_filename.startswith("/repro/") or frame.f_globals.get("__name__") == "__main__"
        frame = frame.f_back
    return getattr(threading._active.get(threading.get_ident()), "_plastic", False)


def _profile(frame, event, arg):
    if event != "call":
        return
    code = frame.f_code
    if not code.co_filename.startswith("/work/") or "/site-packages/" in code.co_filename:
        return
    file = code.co_filename[6:]
    if code.co_name == "<module>":
        _write("loaded", file)
        if frame.f_globals.get("__name__") == "__main__":
            _write("called", file + " (run as a script)")
        return
    name = getattr(code, "co_qualname", code.co_name)
    # Class bodies and module-level `__getattr__` execute merely when importing.
    key = f"{file}#{name} (line {code.co_firstlineno})"
    if code.co_flags & 1 and name != "__getattr__" and (os.getpid(), "called", key) not in _seen and _from_repro(frame.f_back):
        _write("called", key)


def _audit(event, args):
    if event in ("subprocess.Popen", "os.system", "os.posix_spawn", "os.exec") and _from_repro(sys._getframe(1)):
        _write("spawned", event)


_start = threading.Thread.start


def _start_thread(self):
    self._plastic = _from_repro(sys._getframe(1))
    return _start(self)


os.makedirs(_OUT, exist_ok=True)
threading.Thread.start = _start_thread
threading.setprofile(_profile)
sys.addaudithook(_audit)
sys.setprofile(_profile)
