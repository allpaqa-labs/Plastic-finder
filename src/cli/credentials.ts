// Provider selection and API keys entered in the UI. Keys are scoped to the origin they were entered for.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { t } from "../i18n/index.ts";
import { PROVIDERS, type ProviderKind } from "../model/ai-sdk.ts";
import { oneLine } from "../report/text.ts";
import type { ModelMenu } from "../ui/ask.ts";
import type { Opening } from "../ui/index.ts";
import type { ProviderChoice, ProviderSettings } from "../ui/setup.ts";
import { builtInDefaults, choose, credentialLookup, type Connection, type Defaults, MissingKeyError, parseBaseUrl, parsePrices, resolveConnection, withOfficialUrl, xdgDataDir } from "./connection.ts";
import { type CliContext, message, replaceFile, UsageError } from "./context.ts";

/** Selected destination. "config" references plastic.config.json (without copying it); other variants use built-in defaults. */
export type BuiltInProvider = "deepseek" | "openai" | "anthropic" | "google";
export type Provider =
  | "config"
  | BuiltInProvider
  | { provider: BuiltInProvider; model: string }
  | { baseUrl: string; model: string; prices: string };

/** Minimum length required so keys can be redacted from output without masking normal text. */
const MIN_KEY = 8;
const MAX_KEY = 1000;

/** Explains why a key is invalid without echoing the key itself. */
export function keyProblem(key: string): string | undefined {
  if (!key) return t("Enter the API key.");
  if (/[^\x21-\x7e]/.test(key)) return t("The key has a space or another character that a key cannot contain. Enter it again.");
  if (key.length < MIN_KEY) return t("The key is too short (at least {0} characters). Enter it again.", MIN_KEY);
  return key.length > MAX_KEY ? t("The key is too long (up to {0} characters). Enter it again.", MAX_KEY) : undefined;
}

const passes = (check: (text: string) => unknown) => (text: string) => {
  try {
    check(text);
    return true;
  } catch {
    return false;
  }
};
const BUILT_IN_PROVIDERS = ["deepseek", "openai", "anthropic", "google"] as const;

/** How to look up a key for one destination. */
export type KeyLookup = {
  provider?: ProviderKind;
  /** Ordered env var names declared by a custom endpoint. */
  envNames?: readonly string[];
};

/** Official API hosts and the provider whose env key may be sent there. */
const HOST_PROVIDER: Readonly<Record<string, Exclude<ProviderKind, "openai-compatible">>> = {
  "api.deepseek.com": "deepseek",
  "api.openai.com": "openai",
  "api.anthropic.com": "anthropic",
  "generativelanguage.googleapis.com": "google",
};

const ENV_KEYS: Readonly<Record<Exclude<ProviderKind, "openai-compatible">, readonly string[]>> = {
  deepseek: ["DEEPSEEK_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY"],
  google: ["GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"],
};

const savedSchema = z.object({
  provider: z
    .union([
      z.enum(["config", ...BUILT_IN_PROVIDERS]),
      z.object({ provider: z.enum(BUILT_IN_PROVIDERS), model: z.string().min(1) }),
      z.object({ baseUrl: z.string().refine(passes(parseBaseUrl)), model: z.string().min(1), prices: z.string().refine(passes(parsePrices)) }),
    ])
    .optional(),
  /** API keys keyed by origin URL. */
  keys: z.record(z.string(), z.string().refine((key) => !keyProblem(key))),
});
type Saved = z.output<typeof savedSchema>;

/** Treats missing or malformed files as unset; never includes file contents in error messages. */
function read(path: string): Saved {
  try {
    return savedSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return { keys: {} };
  }
}

export class Credentials {
  readonly path: string;
  /** Reason the last save failed. Newly entered values still apply for the current process. */
  unsaved = "";
  readonly #env: Record<string, string | undefined>;
  #saved: Saved;
  /** All keys seen in this process. Never removed, because in-flight jobs may still hold older keys. */
  readonly #secrets = new Set<string>();

  constructor(home: string, env: Record<string, string | undefined>, dataDir = xdgDataDir(env)) {
    this.path = join(dataDir, "credentials.json");
    this.#env = env;
    for (const name of ["DEEPSEEK_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "GOOGLE_API_KEY"]) {
      const value = env[name]?.trim() ?? "";
      if (value) this.#secrets.add(value);
    }
    // One-time migration from the old runs/credentials.json location.
    const legacy = join(home, "credentials.json");
    if (!existsSync(this.path) && existsSync(legacy)) {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      copyFileSync(legacy, this.path);
    }
    // Saved keys win over environment variables, matching OpenCode.
    this.#saved = this.#load();
  }

  #load(): Saved {
    const saved = read(this.path);
    for (const key of Object.values(saved.keys)) this.#secrets.add(key);
    return saved;
  }

  get provider(): Provider | undefined {
    return this.#saved.provider;
  }

  /** Env var name supplying the key for this destination, or "" when the key is saved or missing. */
  envNameFor(url: URL, lookup: KeyLookup = {}): string {
    return this.#resolve(url, lookup).env;
  }

  /**
   * API key allowed for this destination.
   * Official hosts accept only that provider's env var or a key saved for the origin.
   * Overriding only the base URL of a built-in provider keeps that provider's credentials.
   * Custom endpoints use the config env list / "{env:VAR}" apiKey, then a key saved for that origin.
   * Env keys win over saved keys for the same destination.
   */
  keyFor(url: URL, lookup: KeyLookup = {}): string {
    return this.#resolve(url, lookup).key;
  }

  #envValue(names: readonly string[]): { name: string; value: string } | undefined {
    for (const name of names) {
      const value = this.#env[name]?.trim() ?? "";
      if (!value) continue;
      this.#secrets.add(value);
      return { name, value };
    }
    return undefined;
  }

  #resolve({ origin, hostname }: URL, lookup: KeyLookup): { key: string; env: string } {
    const host = hostname.toLowerCase();
    const hostProvider = HOST_PROVIDER[host];
    const saved = this.#saved.keys[origin];
    if (saved) return { key: saved, env: "" };
    if (hostProvider) {
      const env = this.#envValue(ENV_KEYS[hostProvider]);
      if (env) return { key: env.value, env: env.name };
      return { key: "", env: "" };
    }
    const provider = lookup.provider;
    if (provider === "deepseek" || provider === "openai" || provider === "anthropic" || provider === "google") {
      const env = this.#envValue(ENV_KEYS[provider]);
      if (env) return { key: env.value, env: env.name };
      return { key: "", env: "" };
    }
    const env = this.#envValue(lookup.envNames ?? []);
    if (env) return { key: env.value, env: env.name };
    return { key: "", env: "" };
  }

  /** Preserves the current provider when `provider` is omitted, and preserves existing keys when `key` is empty. */
  save(provider: Provider | undefined, origin: string, key: string): void {
    if (key) this.#secrets.add(key);
    // Merge with on-disk state so updates from another process are not lost.
    const disk = this.#load();
    const chosen = provider ?? disk.provider ?? this.#saved.provider;
    this.#saved = { ...(chosen && { provider: chosen }), keys: { ...this.#saved.keys, ...disk.keys, ...(key && { [origin]: key }) } };
    try {
      // Do not alter permissions of a pre-existing directory owned by the user.
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      replaceFile(this.path, `${JSON.stringify(this.#saved, null, 2)}\n`);
      this.unsaved = "";
    } catch (error) {
      this.unsaved = oneLine(this.redact(message(error)), 200);
    }
  }

  /** Strips all known API keys from any string inside a value. */
  readonly redact = <T>(value: T): T => {
    // Replace longest secrets first so a shorter substring cannot leave part of a longer key behind.
    const secrets = [...this.#secrets].filter((s) => s.length >= MIN_KEY).sort((a, b) => b.length - a.length);
    if (!secrets.length || value === undefined) return value;
    const hide = (text: string, form = (secret: string) => secret) => secrets.reduce((t, s) => t.replaceAll(form(s), "***"), text);
    if (typeof value === "string") return hide(value) as T;
    return JSON.parse(hide(JSON.stringify(value), (s) => JSON.stringify(s).slice(1, -1))) as T;
  };
}

/** Adapter for the provider and API key setup screen. Setup selects only the provider; model selection happens at launch. */
export function providerSettings(context: CliContext): ProviderSettings {
  const { credentials, options } = context;
  const choice = (provider: Provider | undefined, label: string, defaults: Defaults): ProviderChoice => {
    const url = parseBaseUrl(defaults.baseUrl);
    const kind = defaults.provider ?? (typeof provider === "string" && provider !== "config" ? provider : typeof provider === "object" && "provider" in provider ? provider.provider : undefined);
    const lookup = credentialLookup(url, kind, defaults);
    return {
      provider,
      label,
      name: t("{0} via {1}", oneLine(defaults.model ?? "deepseek-flash", 200), url.host),
      host: url.host,
      origin: url.origin,
      saved: credentials.keyFor(url, lookup) !== "",
    };
  };
  const builtInChoice = (id: BuiltInProvider, activeModel?: string): ProviderChoice => {
    const meta = PROVIDERS[id];
    const selected = activeModel ?? meta.defaultModel;
    return choice(selected === meta.defaultModel ? id : { provider: id, model: selected }, meta.label, builtInDefaults(id, selected));
  };
  return {
    needed() {
      try {
        resolveConnection(context);
        return false;
      } catch (error) {
        return error instanceof MissingKeyError;
      }
    },
    info() {
      const { config, base, baseUrl, modelName, provider: activeProvider } = choose(context);
      const now = choice(undefined, "", { ...base, baseUrl, model: modelName, ...(activeProvider !== undefined && { provider: activeProvider }) });
      const fixed = options["base-url"] !== undefined;
      const fileDefaults = withOfficialUrl(config);
      const fromFile =
        Object.keys(config).length > 0 && !(fileDefaults.provider === "openai-compatible" && !fileDefaults.baseUrl)
          ? [choice("config", t("From plastic.config.json"), fileDefaults)]
          : [];
      const { provider } = credentials;
      const selectedBuiltIn = typeof provider === "object" && "provider" in provider ? provider : undefined;
      const builtIns: ProviderChoice[] = BUILT_IN_PROVIDERS
        .map((id) => builtInChoice(id, selectedBuiltIn?.provider === id ? selectedBuiltIn.model : undefined))
        .filter((item) => fromFile[0]?.origin !== item.origin);
      const choices = fixed ? [now] : [...fromFile, ...builtIns];
      const own = typeof provider === "object" && "baseUrl" in provider ? provider : undefined;
      const matches = (c: ProviderChoice) =>
        selectedBuiltIn
          ? (typeof c.provider === "string" && c.provider === selectedBuiltIn.provider) ||
            (typeof c.provider === "object" && "provider" in c.provider && c.provider.provider === selectedBuiltIn.provider)
          : c.provider === provider;
      return {
        now, fixed, choices,
        current: own ? choices.length : Math.max(0, choices.findIndex(matches)),
        server: own ? [own.baseUrl, own.model, own.prices] : ["", "", ""],
        env: credentials.envNameFor(parseBaseUrl(baseUrl), credentialLookup(parseBaseUrl(baseUrl), activeProvider, base)),
        unsaved: credentials.unsaved !== "",
        path: credentials.path,
      };
    },
    check(values) {
      const [baseUrl = "", model = "", prices = ""] = values.map((v) => oneLine(v, 2000));
      const checks = [
        () => parseBaseUrl(baseUrl, t("The base URL")),
        () => {
          if (!model) throw new UsageError(t("Enter the model name."));
        },
        () => parsePrices(prices, t("Prices")),
      ];
      for (const [field, check] of checks.entries()) {
        try {
          check();
        } catch (error) {
          return { field, error: message(error) };
        }
      }
      return choice({ baseUrl, model, prices }, t("Other"), { baseUrl, model });
    },
    checkKey: keyProblem,
    save({ provider, origin }, key) {
      credentials.save(provider, origin, key);
      return credentials.unsaved;
    },
  };
}

/** Returns the active built-in provider, or undefined when using plastic.config.json, a custom server, or --model/--base-url overrides. */
function activeBuiltInProvider(context: CliContext): { id: BuiltInProvider; model: string } | undefined {
  const { options, credentials } = context;
  if (options.model !== undefined || options["base-url"] !== undefined) return undefined;
  try {
    const { config, provider, modelName } = choose(context);
    if (options.provider) {
      if (options.provider === "openai-compatible") return undefined;
      if ((BUILT_IN_PROVIDERS as readonly string[]).includes(options.provider)) {
        const id = options.provider as BuiltInProvider;
        return { id, model: modelName ?? PROVIDERS[id].defaultModel };
      }
      return undefined;
    }
    const saved = credentials.provider;
    if (typeof saved === "object" && "baseUrl" in saved) return undefined;
    if (typeof saved === "object" && "provider" in saved) return { id: saved.provider, model: saved.model };
    if (saved && saved !== "config") return { id: saved, model: PROVIDERS[saved].defaultModel };
    if (Object.keys(config).length > 0) return undefined;
    const id: BuiltInProvider = provider && provider !== "openai-compatible" ? provider : "deepseek";
    return { id, model: modelName ?? PROVIDERS[id].defaultModel };
  } catch {
    return undefined;
  }
}

/** Lists selectable models at launch, or undefined for custom/config providers or flag-pinned runs. */
export function availableModels(context: CliContext): ModelMenu | undefined {
  const active = activeBuiltInProvider(context);
  if (!active) return undefined;
  const meta = PROVIDERS[active.id];
  const current = Math.max(0, meta.models.findIndex((m) => m.id === active.model));
  return {
    providerLabel: meta.label,
    current,
    options: meta.models.map((preset) => ({
      id: preset.id,
      label: preset.label,
      detail: preset.prices ? `${preset.id} ($${preset.prices.split(",")[1]}/$${preset.prices.split(",")[2]} per 1M)` : preset.id,
    })),
  };
}

/** Persists the model chosen at launch while preserving any saved API key. */
export function selectModel(context: CliContext, modelId: string): void {
  const active = activeBuiltInProvider(context);
  if (!active) return;
  const meta = PROVIDERS[active.id];
  const next: Provider = modelId === meta.defaultModel ? active.id : { provider: active.id, model: modelId };
  const origin = parseBaseUrl(meta.baseUrl).origin;
  context.credentials.save(next, origin, "");
}

/** Resolves the connection, prompting in the UI first if an interactive opener is available and no key is configured. */
export async function readyConnection(context: CliContext, open: ((opening: Opening) => Promise<void>) | undefined): Promise<Connection> {
  try {
    return resolveConnection(context);
  } catch (error) {
    if (!open || !(error instanceof MissingKeyError)) throw error;
  }
  await open({ setup: true });
  const { unsaved } = context.credentials;
  if (unsaved) context.note(t("Warning: could not save the API key, so it is used this time only: {0}", unsaved));
  try {
    return resolveConnection(context);
  } catch (error) {
    throw error instanceof MissingKeyError ? new UsageError(t("No API key was set up. Exiting without sending anything.")) : error;
  }
}
