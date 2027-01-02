// Help text displayed for --help.
import type { Lang } from "../i18n/index.ts";

export const HELP: Readonly<Record<Lang, string>> = {
  en: `Usage:
  plastic [--parallel N] [--out DIR] [--yes] [--base-url URL] [--model NAME] [--prices cacheHit=N,cacheMiss=N,output=N]
  plastic scan <dir|url> [--budget USD] [--parallel N] [--out DIR] [--yes] [--plain] [--base-url URL] [--model NAME] [--prices cacheHit=N,cacheMiss=N,output=N]
  plastic resume [run-id] [--budget USD] [--parallel N] [--out DIR] [--yes] [--plain] [--base-url URL] [--model NAME] [--prices cacheHit=N,cacheMiss=N,output=N]
  plastic verify [run-id] [--budget USD] [--parallel N] [--id IDS] [--severity LEVELS] [--yes] [--plain] [--base-url URL] [--model NAME] [--prices cacheHit=N,cacheMiss=N,output=N]
  plastic report [run-id] [--plain] [--format md|json|sarif|html]
  plastic runs [--plain] [--format plain|json]
  plastic rm <run-id>
  plastic --help

In a terminal, plastic without a command opens a start screen where you choose a folder or a GitHub repository to scan.
A URL such as https://github.com/owner/repo works for public repositories. One commit is downloaded with git and kept with the run.
The first time, it asks for the AI provider and the API key. You can change them later with /setting.
In a terminal, scan, verify, report and runs open a full-screen viewer: select an item to inspect its details on the right (or in a modal on narrow terminals).
Without a run ID, report opens the latest run that has a report.
verify checks only the candidates that a finished scan left unverified, in order of severity, and adds the results to its report.
Use --id or --severity to verify specific candidates only.

Options for scan, resume, and verify (--out is for scan and resume; --id and --severity are for verify only):
  --budget USD          Optional cost limit in dollars (unlimited when omitted)
  --parallel N          Number of agents that look for bugs at once (1-16). Default 6.
  --max-turns N         Optional maximum turns per worker agent (default depends on mode)
  --out DIR             Also write the report to this folder (outside the target)
  --id c1,c2            Verify only the specified candidate IDs (verify only)
  --severity high,critical
                        Verify only candidates with these severities (verify only)
  --yes                 Consent to sending code, for this time only
  --provider NAME       AI provider: deepseek, openai, anthropic, google, or openai-compatible
                        openai-compatible requires --base-url or baseUrl in plastic.config.json
  --base-url URL        Destination. https only (http is allowed for your own machine).
  --model NAME          Model name, or provider/model such as openai/gpt-6.2-sol
  --prices cacheHit=N,cacheMiss=N,output=N
                        Price per million tokens in dollars.
  --allow-internet      Allow sandbox VMs to access the internet for this run
  --mode LEVEL          Scan depth: quick, standard (default), or deep.
  --effort LEVEL        Worker reasoning: auto (default), medium, high, or max.
                        Scan uses the saved default when omitted. Resume and
                        verify reuse the run's choice unless this flag is set.

Options for report, runs:
  --plain               Print text instead of opening the viewer (automatic when not in a terminal)
  --format FMT          Report format: md, json, sarif, or html (for runs: plain or json)

Config file:
  User config: $XDG_CONFIG_HOME/plastic-finder/plastic.config.json (default ~/.config/plastic-finder/).
  Project config: plastic.config.json or plastic.config.jsonc, walking up from the current folder
  and from a local scan target. Project config overrides user config. JSONC comments are allowed.
  Keys: provider, baseUrl, model, prices, contextTokens, stream, env, apiKey, headers, roles.
  Worker effort is chosen with --effort or the start screen, not by config.
  A literal API key cannot be written there. apiKey may be "{env:VAR}" only.
  model may be provider/model. prices is { "cacheHit", "cacheMiss", "output" }.
  provider openai-compatible requires baseUrl.
  Custom endpoints name their key variables with env, for example ["ACME_API_KEY"].

Environment variables:
  DEEPSEEK_API_KEY      API key for DeepSeek, used when no key is saved for that origin
  OPENAI_API_KEY        API key for OpenAI, used when no key is saved for that origin
  ANTHROPIC_API_KEY     API key for Anthropic, used when no key is saved for that origin
  GOOGLE_GENERATIVE_AI_API_KEY
                        API key for Gemini; GEMINI_API_KEY and GOOGLE_API_KEY also work
  PLASTIC_HOME          Where runs are saved. Default is runs/ in plastic-finder
  XDG_CONFIG_HOME       User config directory. Default ~/.config
  XDG_DATA_HOME         Saved API key directory. Default ~/.local/share
  Custom endpoints use the env names declared in config, not a global variable.

Connection and key precedence:
  Destination: --provider / --base-url / --model, then merged config, then the provider saved
  in credentials.json, then DeepSeek. Project config is not overridden by a saved UI provider.
  API key: a key saved for that origin, then the environment variable. A saved key wins.
  In CI, point XDG_DATA_HOME at an empty directory so a saved key cannot hide the environment variable.
  Changing only the base URL of a built-in provider keeps that provider's credentials.
  Custom endpoint key: saved origin key, then config env names, then apiKey "{env:VAR}".
  --base-url alone, with no config entry, uses only a key saved for that origin.
  openai-compatible needs an explicit base URL.

Exit codes (scan / verify):
  0    Completed with no (newly) confirmed bugs
  1    At least one (newly) confirmed bug
  2    Usage or configuration error, or could not start
  3    Incomplete / unverified candidates remain with no confirmed bugs
  130  Forced exit after pressing Ctrl-C twice

report, runs, and rm return 0 on success and 2 on error.
`,
};
