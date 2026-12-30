import glob, importlib, json, os, sys

rows = [json.loads(line) for path in glob.glob(sys.argv[1] + "/*") for line in open(path)]
spawned = any(kind == "spawned" for kind, _, _ in rows)
loaded = sorted({value for kind, value, _ in rows if kind == "loaded"})
called = sorted({value for kind, value, direct in rows if kind == "called" and (direct or spawned)})

# For repros that call no function, classify each loaded module's exports as "function" or "value".
exports = {}
if not called:
    for file in loaded:
        name = file.removesuffix(".py").removesuffix("/__init__").replace("/", ".")
        for candidate in (name, name.removeprefix("src.")):
            try:
                module = importlib.import_module(candidate)
            except BaseException:
                continue
            exports[file] = {k: "function" if callable(v) else "value" for k, v in vars(module).items() if type(v) is not type(sys) and not k.startswith("__")}
            break
with open(sys.argv[2], "w") as f:
    json.dump({"loaded": loaded, "called": called, "exports": exports}, f)
os._exit(0)  # Skip atexit handlers registered by imported target modules.
