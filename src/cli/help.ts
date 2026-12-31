// Help text displayed for --help.
import type { Lang } from "../i18n/index.ts";

export const HELP: Readonly<Record<Lang, string>> = {
  en: `Usage:
  plastic [--parallel N] [--out DIR] [--yes] [--base-url URL] [--model NAME] [--prices HIT,MISS,OUTPUT]
  plastic scan <dir|url> [--budget USD] [--parallel N] [--out DIR] [--yes] [--plain] [--base-url URL] [--model NAME] [--prices HIT,MISS,OUTPUT]
  plastic resume [run-id] [--budget USD] [--parallel N] [--out DIR] [--yes] [--plain] [--base-url URL] [--model NAME] [--prices HIT,MISS,OUTPUT]
  plastic verify [run-id] [--budget USD] [--parallel N] [--id IDS] [--severity LEVELS] [--yes] [--plain] [--base-url URL] [--model NAME] [--prices HIT,MISS,OUTPUT]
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

Options for scan and verify (--out is for scan only; --id and --severity are for verify only):
  --budget USD          Cost limit in dollars. Default 1
  --parallel N          Number of agents that look for bugs at once (1-16). Default 6.
  --out DIR             Also write the report to this folder (outside the target)
  --id c1,c2            Verify only the specified candidate IDs (verify only)
  --severity high,crit  Verify only candidates with these severities (verify only)
  --yes                 Consent to sending code, for this time only
  --provider NAME       AI provider: deepseek, openai, anthropic, google, or openai-compatible
                        openai-compatible requires --base-url or baseUrl in plastic.config.json
  --base-url URL        Destination. https only (http is allowed for your own machine).
  --model NAME          Model name
  --prices HIT,MISS,OUTPUT
                        Price per million tokens in dollars: cached input, input, output.
  --allow-internet      Allow sandbox VMs to access the internet for this run
  --mode LEVEL          Scan depth: quick, standard (default), or deep (--scan-mode also works)

Options for report, runs:
  --plain               Print text instead of opening the viewer (automatic when not in a terminal)
  --format FMT          Report format: md, json, sarif, or html (for runs: plain or json)

Config file:
  Put plastic.config.json in the current folder or the plastic-finder folder to change defaults.
  Keys: provider, baseUrl, model, prices, effort, contextTokens, stream, env, apiKey.
  A literal API key cannot be written there. apiKey may be "{env:VAR}" only.
  provider openai-compatible requires baseUrl.
  Custom endpoints name their key variables with env, for example ["ACME_API_KEY"].

Environment variables:
  DEEPSEEK_API_KEY      API key for DeepSeek (overrides a saved DeepSeek key)
  OPENAI_API_KEY        API key for OpenAI (overrides a saved OpenAI key)
  ANTHROPIC_API_KEY     API key for Anthropic (overrides a saved Anthropic key)
  GEMINI_API_KEY        API key for Gemini (GOOGLE_GENERATIVE_AI_API_KEY also works)
  PLASTIC_HOME          Where runs are saved. Default is runs/ in plastic-finder
  Custom endpoints use the env names declared in plastic.config.json, not a global variable.

Connection and key precedence:
  Destination: --provider / --base-url / --model, then the provider saved in credentials.json,
  then plastic.config.json, then DeepSeek. Settings are merged; a flag does not discard unrelated config fields.
  Built-in provider key: that provider's environment variable, then a key saved for that origin.
  Changing only the base URL of a built-in provider keeps that provider's credentials.
  Custom endpoint key: config env names, then apiKey "{env:VAR}", then a key saved for that origin.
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
