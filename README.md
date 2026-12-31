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
| `--mode LEVEL` | Scan depth: `quick`, `standard` (default), or `deep`. Also chooses reasoning effort |
| `--parallel N` | Max concurrent hunters and verifiers, separately (`1–16`, default: `6`) |
| `--provider NAME` | `deepseek`, `openai`, `anthropic`, `google`, or `openai-compatible` (`openai-compatible` requires `--base-url` or `baseUrl` in `plastic.config.json`) |
| `--base-url URL` | Custom API endpoint (`https` only; `http` allowed for localhost) |
| `--model NAME` | Override the model ID |
| `--prices cacheHit=N,cacheMiss=N,output=N` | Price per 1M tokens in USD |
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
| `DEEPSEEK_API_KEY` | API key for DeepSeek. Used only when no key is saved for that origin. |
| `OPENAI_API_KEY` | API key for OpenAI. Used only when no key is saved for that origin. |
| `ANTHROPIC_API_KEY` | API key for Anthropic. Used only when no key is saved for that origin. |
| `GOOGLE_GENERATIVE_AI_API_KEY` | API key for Google Gemini. Also accepts `GEMINI_API_KEY`, then `GOOGLE_API_KEY`. Used only when no key is saved for that origin. |
| `PLASTIC_HOME` | Directory where runs are stored (default: `runs/`) |
| `XDG_CONFIG_HOME` | Base directory for the user config file (default: `~/.config`) |
| `XDG_DATA_HOME` | Base directory for saved API keys (default: `~/.local/share`) |

Custom endpoints do not use a global key variable. Declare the environment variable names in `plastic.config.json`.

### `plastic.config.json` (Optional)

Plastic Finder merges config the way OpenCode does: user config first, then project files found by walking up from the current directory, then from a local scan target. A closer project file overrides a farther one. `plastic.config.jsonc` is read before `plastic.config.json` in the same folder, and comments and trailing commas are allowed.

- User config: `$XDG_CONFIG_HOME/plastic-finder/plastic.config.json` or `~/.config/plastic-finder/plastic.config.json`
- Project config: `plastic.config.json` or `plastic.config.jsonc` in the current directory or a parent, and in a local scan target or its parents

| Key | Description |
|---|---|
| `provider` | Built-in provider name or `openai-compatible` (`openai-compatible` requires `baseUrl`) |
| `baseUrl` | Custom API endpoint URL, used as written |
| `env` | Ordered environment variable names that may supply a custom endpoint's API key |
| `apiKey` | Environment reference only, such as `"{env:ACME_API_KEY}"`. Literal keys are rejected |
| `headers` | Extra request headers. Values may use `"{env:VAR}"` |
| `model` | Default model ID, or `provider/model` such as `openai/gpt-6.2-sol` |
| `prices` | Token pricing `{ "cacheHit", "cacheMiss", "output" }` in USD per 1M tokens |
| `contextTokens` | Model context window size |
| `stream` | Set `false` to disable streaming responses |
| `roles` | Per-role model overrides for `chief`, `mapper`, `hunter`, and `verifier`. A role may set its own `baseUrl`, `env`, and `apiKey` |

Reasoning effort is not a config key. A config file that still contains `effort` is rejected. The scan mode and each agent phase choose an abstract intensity (`light`, `normal`, `high`, or `deep`). The provider layer maps that intensity to the values the selected model actually accepts. Custom `openai-compatible` endpoints do not receive an effort parameter.

| Intensity | DeepSeek | OpenAI | Anthropic | Gemini Neon / Hydrogen | Gemini Carbon / 3.8 Flash |
|---|---|---|---|---|---|
| `light` | `high` | `medium` | `medium` | `medium` | `medium` |
| `normal` | `high` | `high` | `high` | `high` | `medium` |
| `high` | `high` | `high` | `high` | `high` | `high` |
| `deep` | `max` | `max` | `max` | `xhigh` | `high` |

No request sends `low`. DeepSeek has no distinct `medium`, so `light`, `normal`, and chief `high` all send `high`. On Gemini Carbon and 3.8 Flash, `light` and `normal` both send `medium`, and `deep` sends `high`.

- DeepSeek documents `low` / `high` / `max`. `medium` is mapped to `high` by the API. DeepSeek recommends `high` for daily agent work and `max` for complex tasks. [Thinking Mode](https://api-docs.deepseek.com/guides/thinking_mode/), [changelog](https://api-docs.deepseek.com/updates/).
- OpenAI built-in models accept `low`, `high`, and `max` on the Responses API used by Plastic Finder. Chat Completions may reject `max`. [Reasoning](https://developers.openai.com/api/docs/guides/reasoning), [GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra).
- Anthropic effort is sent with adaptive thinking. Built-in Claude 5.x models support `low`, `high`, and `max`. [Effort](https://platform.claude.com/docs/en/build-with-claude/effort).
- Gemini thinking levels differ by model. Neon and Hydrogen support `xhigh`. Carbon and 3.8 Flash stop at `high`. [Gemini thinking](https://ai.google.dev/gemini-api/docs/thinking).

| Role and phase | Intensity |
|---|---|
| Chief, every mode and phase | `high` |
| Worker navigation, before the required reading is delivered | mode navigate, then risk adjustment |
| Worker judgment, after the required reading is delivered | mode judge, then risk adjustment |
| Quick worker ceiling | `normal` |
| Standard and deep worker ceiling | `deep` |
| Verifier retry, or a critical/high claim | `deep` from the start of that attempt |
| After 3 turns with no new coverage or candidates | one level up, once |
| After a truncated response | `light` (`medium`, or DeepSeek `high`) |

Quick workers navigate at `light` and judge at `normal`. Standard is the same, and may escalate to `deep`. Deep workers navigate at `normal` and judge at `deep`. A `riskWeight` below 4 lowers the level by one; 7 or higher raises it by one, within the mode ceiling.

Effort is chosen before the call, so the next tool is unknown. A turn stays at the navigation level while required reading is still outstanding. After those reads are delivered, the next turn is treated as a judgment turn. A model that judges earlier does so at the navigation level.

`report.json` records `effort` with calls, output tokens, and cost per intensity. Compare two runs with `node --disable-warning=ExperimentalWarning evals/effort.ts runs/<old>/report.json runs/<new>/report.json`. Score seeded bugs with `npm run eval:score`.

`high` always sends the vendor's literal `high`. On Gemini Carbon and 3.8 Flash that differs from hunter/verifier `normal`, which sends `medium`.

Example custom endpoint:

```json
{
  "provider": "openai-compatible",
  "baseUrl": "https://llm.acme.example/v1",
  "model": "qwen3-coder",
  "prices": { "cacheHit": 0.1, "cacheMiss": 1, "output": 2 },
  "env": ["ACME_API_KEY"],
  "apiKey": "{env:ACME_API_KEY}"
}
```

- Saved keys are stored in `$XDG_DATA_HOME/plastic-finder/credentials.json` (default `~/.local/share/plastic-finder/credentials.json`) with `0600` permissions, scoped to the origin they were entered for, and redacted from output. `runs/credentials.json` is not read. Do not put a literal API key in config.
- Connection precedence: CLI flags (`--provider`, `--model`, `--base-url`) → merged config → provider saved in the UI → default DeepSeek. Project config is not overridden by a provider previously saved in the UI. `--model` and config `model` accept `provider/model`.
- Key precedence, matching OpenCode: a key saved for that origin → the provider or config environment variable. In CI, set `XDG_DATA_HOME` to an empty directory so a saved developer key cannot override the environment variable.
- Overriding only `--base-url` or `baseUrl` for a built-in provider keeps that provider's credentials. Custom endpoints use config `env`, then `apiKey` `{env:VAR}`, then a saved origin key. `--base-url` with no config entry uses only a saved origin key.
- Base URLs are sent as written, except trailing slashes are ignored when comparing endpoints. Plastic Finder does not read `OPENAI_BASE_URL`; OpenCode's OpenAI provider also uses a fixed default and changes the URL only through config `baseURL`.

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
