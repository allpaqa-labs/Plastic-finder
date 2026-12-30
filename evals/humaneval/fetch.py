"""Download HumanEvalPack (MIT, https://huggingface.co/datasets/bigcode/humanevalpack) and save it to tasks.json."""
import json
import pathlib
import urllib.request

KEEP = ["task_id", "prompt", "declaration", "canonical_solution", "buggy_solution", "bug_type", "entry_point", "import", "test_setup", "test"]
out = {}
for config in ("python", "js"):
    rows = []
    for offset in (0, 100):
        url = f"https://datasets-server.huggingface.co/rows?dataset=bigcode/humanevalpack&config={config}&split=test&offset={offset}&length=100"
        with urllib.request.urlopen(url, timeout=60) as r:
            for row in json.load(r)["rows"]:
                assert not row["truncated_cells"], row["row"]["task_id"]
                rows.append({k: row["row"][k] for k in KEEP})
    assert len(rows) == 164, (config, len(rows))
    out[config] = rows
pathlib.Path(__file__).with_name("tasks.json").write_text(json.dumps(out, ensure_ascii=False, indent=1) + "\n")
