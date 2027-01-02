# Runs inside the prepare VM where /work contains manifests only. Installs wheels only without executing source distributions.
# Prints the result JSON on the final line of stdout.
import configparser, hashlib, json, os, re, subprocess, sys, tomllib, urllib.request

PIP_URL = "https://files.pythonhosted.org/packages/81/58/267b69da183283de67d6f1567dca30b7725f556a5a96451a096e426097e4/pip-26.3.1-py3-none-any.whl"
PIP_SHA256 = "5a08f47025d7d2502ca1434017098ba9ad26ab253cbfde8065aa4accc0d22afb"
# Name, extras, version spec, and environment marker. Reject "/" (local paths) and "$" (env vars) before the marker.
NAME = re.compile(r"^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(\[[^\]/$]*\])?\s*(\(?\s*[<>=!~][^;@/$]*)?(;.*)?\Z")
# Control characters (except tab) and Unicode line separators recognized by pip.
CONTROL = re.compile(r"[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029]")

notes, required, optional, constraints = [], [], [], []
own_names = set()
normal = lambda name: re.sub(r"[-_.]+", "-", name).lower()


def add(into, line, where):
    """Allow only package name and version specifiers; reject URLs, local paths, and options that could trigger arbitrary code execution."""
    line = line.strip()
    control = CONTROL.search(line)
    if not control:
        # pip strips quotes and parses " -" onward as CLI options; strip them so flags like -"-no-binary" cannot slip through.
        line = re.sub(r"\s+-.*$", "", re.sub(r"(^|\s)#.*$", "", line[:1000])).strip()
    if not line:
        return
    if not control and NAME.match(line):
        into.append(line)
    else:
        notes.append(CONTROL.sub(" ", f'{where}: "{line[:80]}" is not fetched.'))


def read_requirements(path, into, seen):
    path = os.path.realpath(path)
    if path in seen or not path.startswith("/work/") or not os.path.isfile(path):
        return
    seen.add(path)
    text = open(path, encoding="utf-8", errors="replace").read().replace("\\\n", " ")
    for line in text.splitlines():
        line = line.strip()[:1000]
        include = re.match(r"^(-r|--requirement|-c|--constraint)[\s=]*(\S+)", line)
        if include:
            nested = os.path.join(os.path.dirname(path), include[2])
            read_requirements(nested, into if include[1] in ("-r", "--requirement") else constraints, seen)
        else:
            add(into, line, os.path.relpath(path, "/work"))


def poetry(table, into, where):
    for name, spec in (table or {}).items():
        if isinstance(spec, dict):
            spec = spec.get("version")
        if name.lower() == "python" or not isinstance(spec, str):
            continue
        parts = []
        for part in spec.split(","):
            part = part.strip()
            m = re.match(r"^([\^~])\s*(\d+(?:\.\d+)*)$", part)
            if m:
                nums = [int(n) for n in m[2].split(".")]
                if m[1] == "~":
                    i = min(1, len(nums) - 1)
                else:
                    i = next((k for k, n in enumerate(nums) if n), len(nums) - 1)
                parts.append(f">={m[2]},<{'.'.join(map(str, nums[:i] + [nums[i] + 1]))}")
            elif part not in ("*", ""):
                parts.append(part if part[0] in "<>=!~" else f"=={part}")
        add(into, name + ",".join(parts), where)


def as_list(value):
    return [x for x in value if isinstance(x, str)] if isinstance(value, list) else []


# Treat `requirements.txt` as required and other requirement files (e.g. dev) as optional.
seen = set()
extra_files = []
for base, dirs, names in os.walk("/work"):
    for name in sorted(names):
        path, where = os.path.join(base, name), os.path.relpath(os.path.join(base, name), "/work")
        try:
            if name == "requirements.txt":
                read_requirements(path, required, seen)
            elif name.endswith(".txt") and "constraints" not in name:
                extra_files.append(path)
            elif name in ("pyproject.toml", "Pipfile"):
                data = tomllib.load(open(path, "rb"))
                project, tool = data.get("project", {}), data.get("tool", {}).get("poetry", {})
                own_names |= {normal(n) for n in (project.get("name"), tool.get("name")) if isinstance(n, str)}
                for line in as_list(project.get("dependencies")):
                    add(required, line, where)
                for group in [*project.get("optional-dependencies", {}).values(), *data.get("dependency-groups", {}).values()]:
                    for line in as_list(group):
                        add(optional, line, where)
                poetry(tool.get("dependencies"), required, where)
                poetry(tool.get("dev-dependencies"), optional, where)
                for group in tool.get("group", {}).values():
                    poetry(group.get("dependencies"), optional, where)
                if name == "Pipfile":
                    poetry(data.get("packages"), required, where)
                    poetry(data.get("dev-packages"), optional, where)
            elif name == "setup.cfg":
                config = configparser.RawConfigParser()
                config.read(path, encoding="utf-8")
                own_names.add(normal(config.get("metadata", "name", fallback="")))
                for line in config.get("options", "install_requires", fallback="").splitlines():
                    add(required, line, where)
        except Exception as e:
            notes.append(f"Could not read {where}: {str(e)[:200]}")
for path in extra_files:
    read_requirements(path, optional, seen)

# Don't fetch the target project's own package name from PyPI.
keep = lambda lines: list(dict.fromkeys(l for l in lines if normal(NAME.match(l)[1]) not in own_names))
required, optional = keep(required), keep(optional)

pip = [sys.executable, "-m", "pip"]
if subprocess.run([*pip, "--version"], capture_output=True).returncode != 0:
    data = urllib.request.urlopen(PIP_URL, timeout=60).read()
    if hashlib.sha256(data).hexdigest() != PIP_SHA256:
        raise SystemExit("The downloaded pip does not match the expected contents")
    open("/tmp/pip.whl", "wb").write(data)
    pip = [sys.executable, "/tmp/pip.whl/pip"]


def install(target, lines, limits=()):
    open("/tmp/requirements.txt", "w").write("\n".join(lines))
    open("/tmp/constraints.txt", "w").write("\n".join(limits))
    r = subprocess.run(
        [*pip, "install", "--isolated", "--no-input", "--quiet", "--disable-pip-version-check", "--no-cache-dir", "--no-compile",
         "--only-binary", ":all:", "--upgrade", "--target", target, "-r", "/tmp/requirements.txt", "-c", "/tmp/constraints.txt"],
        capture_output=True, text=True)
    return None if r.returncode == 0 else " ".join(r.stderr.split())[:400]


limits = [l for l in constraints if "[" not in l]
ready = True
if required or optional:
    error = install("/deps/python", required + optional, limits)
    if error and required and optional:
        error = install("/deps/python", required, limits)
        if not error:
            notes.append("Could not fetch optional dependencies such as development ones.")
    if error:
        ready = False
        notes.append(f"Could not fetch Python dependencies: {error}")
elif os.path.exists("/work/setup.py"):
    ready = False
    notes.append("setup.py is not executed, so the Python dependencies are unknown.")
error = install("/deps/pytest", ["pytest"])
if error:
    notes.append(f"Could not fetch pytest: {error}")
# Linter used for planning hints only.
if install("/deps/ruff", ["ruff==0.17.8"]):
    notes.append("Could not fetch ruff, so the Python code is not linted before planning.")
print("\n" + json.dumps({"ready": ready, "notes": notes}))
