# Plastic Finder (Beta)

> [!NOTE]
> **Beta Release (`v0.1.0-beta.1`)** — Plastic Finder is currently in beta. CLI flags, configuration options, and report formats may change in future releases.

**AI finds bug candidates. Isolated VMs prove them.**

Plastic Finder is a CLI bug-finding tool by **Allpaqa Labs**. Multi-agent LLMs systematically inspect your codebase under a strict cost budget, and every candidate bug is verified deterministically inside fresh, isolated [microsandbox](https://github.com/microsandbox/microsandbox) VMs. Only bugs that reproduce reliably—and pass a control check—are marked **Confirmed**.

- **Execution-confirmed languages:** TypeScript / JavaScript, Python, Rust, Go
- **Other languages:** Analyzed statically as unverified candidates (cannot be execution-confirmed)

![Plastic Finder start screen](design/start-screen.png)

---

## How It Works

1. **Plan & Explore:** A coordinator agent (`chief`) profiles the repository, divides it into risk-weighted work units, and dispatches parallel `hunter` agents within your dollar budget.
2. **Independent Verification:** Each candidate bug is handed to a `verifier` agent that writes both a failing reproduction and a passing control case.
3. **Deterministic Confirmation:** The LLM never decides whether a bug is confirmed. Plastic Finder's judge independently:
   - Runs the repro **3 times** in fresh, isolated VMs and verifies identical failure output.
   - Runs the **control** case with valid input in a fresh VM and confirms it passes.
   - Traces both runs to verify they actually executed the same target code.

---

## Requirements

- **Node.js** 22.18 or later
- **Apple Silicon Mac** (other platforms are not yet tested)
- An API key for a supported provider: **DeepSeek**, **OpenAI**, **Anthropic**, **Google Gemini**, or any **OpenAI-compatible** endpoint

## Installation

```bash
git clone https://github.com/allpaqa-labs/Plastic-finder.git
cd Plastic-finder
npm ci --ignore-scripts
```

> The first scan downloads the base VM image (~2.5 GB). Scanning a Rust or Go repository for the first time also downloads the corresponding toolchain image (~300 MB each).

---

## Quick Start

Launch the interactive terminal UI:

```bash
npm run plastic
```

On first launch, a setup dialog prompts you to choose an AI provider and enter your API key. From the start screen, enter a local folder path (or drag and drop a folder), paste a public GitHub repository URL, choose a scan depth (`Quick`, `Standard`, or `Deep`), and set a budget cap.

### Direct CLI Usage

```bash
# Scan a local directory with a $1 budget
npm run plastic -- scan ../my-app --budget 1

# Run a deep scan with a $5 budget
npm run plastic -- scan ../my-app --mode deep --budget 5

# Scan a public GitHub repository (supports branches, tags, /tree/..., and /commit/...)
npm run plastic -- scan https://github.com/owner/repo --budget 1

# Resume an interrupted or stopped scan
npm run plastic -- resume

# Verify only the remaining unverified candidates from a previous scan
npm run plastic -- verify --budget 0.5

# Open the latest report in the terminal UI, or export as SARIF / Markdown / JSON / HTML
npm run plastic -- report
npm run plastic -- report --format sarif

# List or remove past runs
npm run plastic -- runs
npm run plastic -- rm <run-id>
```

Run `npm run plastic -- --help` for the full list of options and exit codes.

---

## Key Options

| Option | Description |
|---|---|
| `--budget USD` | Hard cost limit in USD (default: `1`) |
| `--mode LEVEL` | Scan depth: `quick`, `standard` (default), or `deep` (`--scan-mode` also accepted) |
| `--parallel N` | Max concurrent hunters and verifiers, separately (`1–16`, default: `6`) |
| `--provider NAME` | `deepseek`, `openai`, `anthropic`, `google`, or `openai-compatible` (`openai-compatible` requires `--base-url` or `baseUrl` in `plastic.config.json`) |
| `--base-url URL` | Custom API endpoint (`https` only; `http` allowed for localhost) |
| `--model NAME` | Override the model ID |
| `--prices HIT,MISS,OUT` | Price per 1M tokens in USD (cached input, uncached input, output) |
| `--allow-internet` | Allow public internet access inside sandbox VMs for this run |
| `--id c1,c2` | Verify specific candidate IDs only (`verify`) |
| `--severity high,crit` | Verify candidates matching specific severities (`verify`) |
| `--format FMT` | Report output format: `md`, `json`, `sarif`, or `html` (`runs`: `plain`, `json`) |
| `--plain` | Plain text output without launching the full-screen UI (automatic when piped) |
| `--yes` | Grant one-run consent to send code to the configured endpoint |

---

## Configuration & API Keys

You can configure your provider and API key interactively via `/setting` → **Provider and API key**, or through environment variables:

| Variable | Description |
|---|---|
| `DEEPSEEK_API_KEY` | API key for `api.deepseek.com` only. Overrides a saved DeepSeek key. |
| `OPENAI_API_KEY` | API key for OpenAI. Overrides a saved OpenAI key. |
| `ANTHROPIC_API_KEY` | API key for Anthropic. Overrides a saved Anthropic key. |
| `GEMINI_API_KEY` | API key for Google Gemini (`GOOGLE_GENERATIVE_AI_API_KEY` also supported). Overrides a saved Gemini key. |
| `PLASTIC_HOME` | Directory where runs and credentials are stored (default: `runs/`) |

Custom endpoints do not use a global key variable. Declare the environment variable names in `plastic.config.json`.

### `plastic.config.json` (Optional)

Place a `plastic.config.json` file in your working directory or the `Plastic-finder` root to override default settings:

| Key | Description |
|---|---|
| `provider` | Built-in provider name or `openai-compatible` (`openai-compatible` requires `baseUrl`) |
| `baseUrl` | Custom API endpoint URL |
| `env` | Ordered environment variable names that may supply a custom endpoint's API key |
| `apiKey` | Environment reference only, such as `"{env:ACME_API_KEY}"`. Literal keys are rejected |
| `model` | Default model ID |
| `prices` | Token pricing (`HIT,MISS,OUTPUT` in USD per 1M tokens) |
| `effort` | Reasoning effort (`low`, `medium`, `high`) |
| `contextTokens` | Model context window size |
| `stream` | Set `false` to disable streaming responses |
| `roles` | Per-role model overrides for `chief`, `mapper`, `hunter`, and `verifier`. A role may set its own `baseUrl`, `env`, and `apiKey` |

Example custom endpoint:

```json
{
  "provider": "openai-compatible",
  "baseUrl": "https://llm.acme.example/v1",
  "model": "qwen3-coder",
  "prices": "0.1,1,2",
  "env": ["ACME_API_KEY"],
  "apiKey": "{env:ACME_API_KEY}"
}
```

- Saved keys are stored in `runs/credentials.json` with `0600` permissions, scoped strictly to the origin they were entered for, and redacted from UI output, logs, and reports. Do not put a literal API key in `plastic.config.json`. Setting a provider env var does not ignore the credentials file: saved provider choice and keys for other origins still apply.
- Connection precedence: CLI flags (`--provider`, `--model`, `--base-url`) → UI-selected provider → `plastic.config.json` → default DeepSeek (`deepseek-flash` at `https://api.deepseek.com`). Flags override only the fields they name; `--provider openai-compatible` keeps `baseUrl` from the config file when `--base-url` is omitted.
- Built-in provider key precedence: that provider's environment variable → key saved for that origin. Overriding only `--base-url` or `baseUrl` for `deepseek`, `openai`, `anthropic`, or `google` keeps that provider's credentials.
- Custom endpoint key precedence: first set variable in `env`, then `apiKey` `{env:VAR}`, then a key saved for that origin. `--base-url` with no config entry and no built-in `--provider` uses only a key saved for that origin. If nothing is found, the error names the expected environment variables or how to save a key.

---

## Terminal UI

- **Layout:** Centered single column (up to 100 columns) showing live agent activity and findings. Selecting a finding, active agent, or the read-coverage indicator (`40% read`) opens a detail side panel on wide terminals (`>=100` cols) or a modal dialog on narrow terminals.
- **Slash Commands:** Press `/` to autocomplete commands (`/stop`, `/resume`, `/verify`, `/filter`, `/group`, `/triage`, `/copy`, `/mouse`, `/setting`, `/runs`, `/new`, `/quit`) and `?` for keyboard shortcuts.
- **Pause & Budget Controls:** Run `/stop` to pause cleanly after in-flight steps finish (nothing is spent while paused). When the budget is reached, you can add funds, switch to verifying existing candidates only, or stop. Press `Esc` twice to stop while keeping results, or `Ctrl+C` twice to quit.
- **Crash Recovery:** Progress is persisted periodically. Interrupted runs appear as `interrupted` on next launch and can be continued with `resume` or `verify`.
- **Reports:** Every run writes `report.html`, `report.md`, and `report.json` under `runs/<run-id>/`.

---

## Scanning Public GitHub Repositories

- Fetches a single shallow commit with `git` into `runs/<run-id>/source/`.
- Supports repository roots, branches, tags, subdirectories (`/tree/...`), and commits (`/commit/...`). Pull request and single-file URLs are not supported.
- Public repositories only (clone private repositories locally first).
- Isolates local Git config, credentials, hooks, submodules, and Git LFS, and rejects repositories exceeding 1 GiB or 200,000 files.

---

## Security & Limitations

- **Code upload:** Target source code is sent to your configured LLM provider. Plastic Finder asks for explicit consent per destination before sending code for the first time. Review your provider's data policy before scanning sensitive repositories.
- **Secret exclusion:** Files such as `.env` and private keys are excluded automatically when staging the target, but secrets hardcoded inside source files cannot be filtered out.
- **What "Confirmed" means:** Confirmation proves a deterministic failure vs. passing control on the same target code. Always review the report's rationale to judge whether the claimed specification matches your intent. Zero confirmed bugs does not guarantee the absence of bugs.
- **Rust & Go builds:** Compiled languages are pre-built in offline Linux VMs before scanning. OS-specific code or crates requiring missing system libraries cannot be execution-confirmed and are listed in the report under `Cannot confirm`.
- **Authorized use only:** Only scan codebases you have permission to inspect.

---

## Testing & Evaluation

```bash
npm test            # Typecheck + unit tests
npm run test:vm     # Microsandbox VM integration tests
npm run test:live   # Live API smoke test ($0.05 cap)
```

Evaluate detection accuracy against the included benchmark fixtures ([HumanEvalPack](https://huggingface.co/datasets/bigcode/humanevalpack), MIT, plus local samples in `evals/samples/`):

```bash
npm run plastic -- scan evals/humaneval/mixed/python --budget 0.5
npm run plastic -- scan evals/humaneval/mixed/js --budget 0.5
npm run eval:score
```

---

## Acknowledgments

The terminal UI layout, visual styling, dialogs, settings menu, and slash-command autocomplete are based on [OpenCode](https://github.com/anomalyco/opencode) (MIT). Plastic Finder is not affiliated with OpenCode.

## License

[Apache License 2.0](LICENSE) — Copyright 2026 Allpaqa Labs
