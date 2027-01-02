// Model destination, pricing, and send consent. Shared by scan and verify.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { AgentInfo } from "../contracts.ts";
import { t } from "../i18n/index.ts";
import { costUsd, type Prices, type ProviderKind, PROVIDERS } from "../model/ai-sdk.ts";
import type { ModelClient } from "../model/types.ts";
import { oneLine } from "../report/text.ts";
import { type CliContext, UsageError } from "./context.ts";
import type { KeyLookup } from "./credentials.ts";
import type { CliDeps } from "./run.ts";

export interface Connection {
  destination: URL;
  model: Parameters<CliDeps["createModel"]>[0];
  /** Per-role model overrides (specified via roles in plastic.config.json). */
  roleModels?: Partial<Record<AgentInfo["role"], Parameters<CliDeps["createModel"]>[0]>>;
}

/** The destination is configured, but no API key may be sent to it. Can be set up in the UI. */
export class MissingKeyError extends UsageError {}

const PROVIDER_KINDS = ["deepseek", "openai", "anthropic", "google", "openai-compatible"] as const;

export function builtInDefaults(provider: Exclude<ProviderKind, "openai-compatible">, model?: string): Defaults {
  const meta = PROVIDERS[provider];
  const preset = model ? meta.models.find((m) => m.id === model) : meta.models[0];
  if (provider === "deepseek" && (!model || model === meta.defaultModel)) return {};
  return {
    provider,
    baseUrl: meta.baseUrl,
    model: model ?? meta.defaultModel,
    ...(preset?.prices && { prices: preset.prices }),
  };
}

/** Fills the official base URL (and default model/prices) when a named provider is selected without an explicit endpoint. */
export function withOfficialUrl(d: Defaults): Defaults {
  if (!d.provider || d.provider === "openai-compatible" || d.provider === "deepseek" || d.baseUrl !== undefined) return d;
  const built = builtInDefaults(d.provider, d.model);
  return {
    ...built,
    ...d,
    baseUrl: built.baseUrl,
    model: d.model ?? built.model,
    ...(d.prices === undefined && built.prices !== undefined && { prices: built.prices }),
  };
}

function parseProvider(value: string | undefined): ProviderKind | undefined {
  if (value === undefined) return undefined;
  if ((PROVIDER_KINDS as readonly string[]).includes(value)) return value as ProviderKind;
  throw new UsageError(`--provider must be one of: ${PROVIDER_KINDS.join(", ")}.`);
}

/**
 * Resolves destination and model in precedence order:
 * CLI flags > merged config (project over global) > UI-selected provider > DeepSeek default.
 * A provider saved in the UI does not override project config.
 * `base` holds the matching destination's defaults.
 */
export function choose({ deps, options, credentials: { provider: saved = "config" }, scanTarget }: CliContext) {
  const config = loadConfig(deps.env, deps.cwd, scanTarget);
  const cliModel = splitModelId(options.model);
  const configModel = splitModelId(config.model);
  if (cliModel.provider && options.provider && cliModel.provider !== options.provider) {
    throw new UsageError(`--model provider ${cliModel.provider} does not match --provider ${options.provider}.`);
  }
  const cliProvider = parseProvider(options.provider ?? cliModel.provider);
  const configHasDestination = config.provider !== undefined || config.baseUrl !== undefined || config.model !== undefined;
  const provider = configHasDestination ? "config" : saved;
  const modelFlag = cliModel.model ?? (cliModel.provider ? undefined : options.model);
  const chosen: Defaults = cliProvider
    ? cliProvider === "openai-compatible"
      ? { ...config, provider: "openai-compatible" }
      : builtInDefaults(cliProvider, modelFlag ?? (configModel.provider === cliProvider ? configModel.model : undefined))
    : provider === "config"
      ? withOfficialUrl({ ...config, ...(configModel.model && { model: configModel.model }), ...(configModel.provider && !config.provider && { provider: configModel.provider }) })
      : typeof provider === "string"
        ? builtInDefaults(provider, modelFlag)
        : "provider" in provider
          ? builtInDefaults(provider.provider, modelFlag ?? provider.model)
          : provider;
  const selectedProvider = cliProvider ?? chosen.provider;
  const baseUrl = options["base-url"] ?? chosen.baseUrl;
  if (selectedProvider === "openai-compatible" && baseUrl === undefined) {
    throw new UsageError(t("openai-compatible requires a base URL. Set --base-url or baseUrl in plastic.config.json."));
  }
  // Model names differ across endpoints, so do not reuse another endpoint's model when overridden by flag.
  const configResolved = withOfficialUrl(config);
  const base: Defaults = [chosen, configResolved].find((d) => sameBaseUrl(d.baseUrl, baseUrl) || (d.baseUrl === undefined && baseUrl === undefined)) ?? {};
  const resolvedProvider = cliProvider ?? base.provider ?? selectedProvider;
  const modelName = modelFlag ?? base.model;
  return { config, base, baseUrl, modelName, provider: resolvedProvider };
}

/** Display label for the model and destination. Returns "" on config errors, which are surfaced when starting a scan. */
export function connectionName(context: CliContext): string {
  try {
    const { baseUrl, modelName } = choose(context);
    return t("{0} via {1}", oneLine(modelName ?? "deepseek-flash", 200), parseBaseUrl(baseUrl).host);
  } catch {
    return "";
  }
}

/** Resolves destination, model, pricing, and API key. Throws if pricing or key is missing. */
export function resolveConnection(context: CliContext): Connection {
  const { options, credentials } = context;
  const { base, baseUrl, modelName, provider } = choose(context);
  // Built-in prices and options apply only to their matching endpoint and model; ignore them when overridden by flags.
  const asChosen = sameBaseUrl(baseUrl, base.baseUrl) && modelName === base.model;
  const priceText = options.prices ?? (asChosen ? base.prices : undefined);
  const destination = parseBaseUrl(baseUrl);
  const prices = priceText === undefined ? undefined : parsePrices(priceText);
  const knownModel = modelName === undefined || modelName === "deepseek-flash";
  const knownHost = destination.hostname === "api.deepseek.com" || isLoopback(destination);
  if (!prices && !(knownModel && knownHost)) {
    throw new UsageError(
      `${t("Prices for this model or destination are unknown, so the budget limit cannot be enforced.")}\n${t("Give the price per million tokens (dollars) with --prices cacheHit=N,cacheMiss=N,output=N or with prices in the config file plastic.config.json.")}`,
    );
  }
  const lookup = credentialLookup(destination, provider, base);
  const key = credentials.keyFor(destination, lookup);
  if (!key) throw new MissingKeyError(missingKeyMessage(destination, lookup));
  const roleModels = resolveRoleModels(context, base, destination, key, {
    ...(provider !== undefined && { provider }),
    ...(baseUrl !== undefined && { baseUrl }),
    ...(prices && { prices }),
    ...(asChosen && base.stream !== undefined && { stream: base.stream }),
    envNames: lookup.envNames,
  });
  return {
    destination,
    model: {
      ...(provider !== undefined && { provider }),
      apiKey: key,
      ...(modelName !== undefined && { model: modelName }),
      ...(baseUrl !== undefined && { baseUrl }),
      ...(prices && { prices }),
      ...(asChosen && base.stream !== undefined && { stream: base.stream }),
      ...(asChosen && base.contextTokens && { contextTokens: base.contextTokens }),
      ...(resolveHeaders(base.headers, context.deps.env) && { headers: resolveHeaders(base.headers, context.deps.env) }),
    },
    ...(roleModels && { roleModels }),
  };
}

function resolveRoleModels(
  { credentials, deps }: CliContext,
  base: Defaults,
  defaultDestination: URL,
  defaultKey: string,
  inherited: { provider?: ProviderKind; baseUrl?: string; prices?: Prices; stream?: boolean; envNames?: readonly string[] },
): Connection["roleModels"] {
  const roles = base.roles;
  if (!roles) return undefined;
  const resolved: Partial<Record<AgentInfo["role"], Parameters<CliDeps["createModel"]>[0]>> = {};
  for (const role of ["chief", "mapper", "hunter", "verifier"] as const) {
    const cfg = roles[role];
    if (!cfg) continue;
    const split = splitModelId(cfg.model);
    if (split.provider && cfg.provider && split.provider !== cfg.provider) {
      throw new UsageError(`roles.${role}: model provider ${split.provider} does not match provider ${cfg.provider}.`);
    }
    const explicitProvider = cfg.provider ?? split.provider;
    const explicitModel = split.model ?? cfg.model;
    const roleDefaults =
      explicitProvider && explicitProvider !== "openai-compatible"
        ? withOfficialUrl({ ...cfg, provider: explicitProvider, ...(explicitModel !== undefined && { model: explicitModel }) })
        : undefined;
    // A role that only changes baseUrl is a custom endpoint unless it names a built-in provider.
    const roleProvider = explicitProvider ?? (cfg.baseUrl ? undefined : inherited.provider);
    const roleBaseUrl =
      explicitProvider === "openai-compatible"
        ? cfg.baseUrl ?? (inherited.provider === "openai-compatible" ? inherited.baseUrl : undefined)
        : roleDefaults
          ? roleDefaults.baseUrl
          : cfg.baseUrl ?? inherited.baseUrl;
    if (roleProvider === "openai-compatible" && roleBaseUrl === undefined) {
      throw new UsageError(`roles.${role}: ${t("openai-compatible requires a base URL. Set --base-url or baseUrl in plastic.config.json.")}`);
    }
    const dest = roleBaseUrl !== undefined || roleDefaults ? parseBaseUrl(roleBaseUrl, `roles.${role}.baseUrl`) : defaultDestination;
    const roleEnv = configEnvNames(cfg);
    const lookup = credentialLookup(dest, roleProvider, {
      env: roleEnv.length > 0 ? roleEnv : dest.host === defaultDestination.host ? inherited.envNames : undefined,
    });
    // Same destination rules as the main connection: a provider key is never reused for a different official host.
    const apiKey = dest.host === defaultDestination.host && (roleProvider === undefined || roleProvider === inherited.provider) && roleEnv.length === 0
      ? defaultKey
      : credentials.keyFor(dest, lookup);
    if (!apiKey) {
      throw new UsageError(`roles.${role}: ${missingKeyMessage(dest, lookup)}`);
    }
    const roleModel = roleDefaults ? roleDefaults.model : explicitModel;
    const defaultPrices = roleDefaults?.prices;
    const rolePrices =
      cfg.prices !== undefined
        ? parsePrices(cfg.prices, `roles.${role}.prices`)
        : defaultPrices !== undefined
          ? parsePrices(defaultPrices, `roles.${role}.prices`)
          : roleDefaults && explicitProvider !== inherited.provider
            ? undefined
            : inherited.prices;
    const knownModel = roleModel === undefined || roleModel === "deepseek-flash";
    const knownHost = dest.hostname === "api.deepseek.com" || isLoopback(dest);
    if (!rolePrices && !(knownModel && knownHost)) {
      throw new UsageError(
        `roles.${role}: Prices for this model or destination are unknown, so the budget limit cannot be enforced. Set roles.${role}.prices in plastic.config.json.`,
      );
    }
    resolved[role] = {
      ...(roleProvider !== undefined && { provider: roleProvider }),
      apiKey,
      ...(roleModel !== undefined && { model: roleModel }),
      ...(roleBaseUrl !== undefined && { baseUrl: roleBaseUrl }),
      ...(rolePrices && { prices: rolePrices }),
      ...((cfg.stream ?? inherited.stream) !== undefined && { stream: cfg.stream ?? inherited.stream }),
      ...(cfg.contextTokens && { contextTokens: cfg.contextTokens }),
      ...(resolveHeaders(cfg.headers ?? base.headers, deps.env) && { headers: resolveHeaders(cfg.headers ?? base.headers, deps.env) }),
    };
  }
  return Object.keys(resolved).length > 0 ? resolved : undefined;
}

export function envKeyName({ hostname }: URL, provider?: ProviderKind): string {
  const host = hostname.toLowerCase();
  if (host === "api.openai.com" || provider === "openai") return "OPENAI_API_KEY";
  if (host === "api.anthropic.com" || provider === "anthropic") return "ANTHROPIC_API_KEY";
  if (host === "generativelanguage.googleapis.com" || provider === "google") return "GEMINI_API_KEY";
  if (host === "api.deepseek.com" || provider === "deepseek") return "DEEPSEEK_API_KEY";
  return "";
}

/** Built-in providers keep their own credentials when only the base URL changes. Custom endpoints use declared env names. */
export function credentialLookup(destination: URL, provider: ProviderKind | undefined, source: { env?: readonly string[]; apiKey?: string; envNames?: readonly string[] } = {}): KeyLookup {
  const host = destination.hostname.toLowerCase();
  if (host === "api.deepseek.com" || host === "api.openai.com" || host === "api.anthropic.com" || host === "generativelanguage.googleapis.com") {
    return { provider };
  }
  if (provider === "deepseek" || provider === "openai" || provider === "anthropic" || provider === "google") return { provider };
  const envNames = source.envNames ?? configEnvNames(source);
  return { ...(provider !== undefined && { provider }), ...(envNames.length > 0 && { envNames }) };
}

function missingKeyMessage(destination: URL, lookup: KeyLookup): string {
  const official = envKeyName(destination, lookup.provider);
  if (official) {
    return official === "DEEPSEEK_API_KEY"
      ? `${t("The environment variable DEEPSEEK_API_KEY is not set, and no API key is saved for {0}.", destination.host)}\n${t("Run plastic in a terminal to set up the provider and API key, or set the variable as follows, then run again.")}\n  export DEEPSEEK_API_KEY=(${t("API key")})`
      : `The environment variable ${official} is not set, and no API key is saved for ${destination.host}.\n${t("Run plastic in a terminal to set up the provider and API key, or set the variable as follows, then run again.")}\n  export ${official}=(${t("API key")})`;
  }
  const names = lookup.envNames ?? [];
  if (names.length > 0) {
    return `${t("None of the environment variables {0} are set, and no API key is saved for {1}.", names.join(", "), destination.host)}\n${t("Set one of those variables, or run plastic in a terminal to save a key for this origin.")}`;
  }
  return `${t("No API key is saved for {0}.", destination.host)}\n${t("Run plastic in a terminal to save a key for this origin, or set env or apiKey ({env:VAR}) for this endpoint in plastic.config.json.")}`;
}

export const describeConnection = ({ model }: Connection): string[] => [
  t("Model: {0}", oneLine(model.model ?? "deepseek-flash", 200)),
  describePrices(model.prices),
];

/** Wraps model clients to track cumulative cost and responded model names even if a run fails mid-way. */
export function connect(
  deps: CliDeps,
  connection: Connection,
): {
  model: ModelClient;
  roleModels?: Partial<Record<AgentInfo["role"], ModelClient>>;
  spent: () => number;
  models: ReadonlySet<string>;
} {
  let spentUsd = 0;
  const models = new Set<string>();
  const wrap = (raw: ModelClient): ModelClient => ({
    maxCostUsd: (i, o) => raw.maxCostUsd(i, o),
    contextTokens: raw.contextTokens,
    ...(raw.ping && { ping: (signal: AbortSignal) => raw.ping!(signal) }),
    async complete(request) {
      const response = await raw.complete(request);
      spentUsd += response.costUsd;
      models.add(response.model);
      return response;
    },
  });
  const model = wrap(deps.createModel(connection.model));
  let roleModels: Partial<Record<AgentInfo["role"], ModelClient>> | undefined;
  if (connection.roleModels) {
    roleModels = {};
    for (const [role, cfg] of Object.entries(connection.roleModels) as Array<[AgentInfo["role"], Parameters<CliDeps["createModel"]>[0]]>) {
      if (cfg) roleModels[role] = wrap(deps.createModel(cfg));
    }
  }
  return {
    spent: () => spentUsd,
    models,
    model,
    ...(roleModels && { roleModels }),
  };
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_REF = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/;

const pricesSchema = z.strictObject({ cacheHit: z.number().positive(), cacheMiss: z.number().positive(), output: z.number().positive() });

const credentialFields = {
  /** Ordered environment variable names that may supply this custom endpoint's API key. */
  env: z.array(z.string().regex(ENV_NAME, "env entries must be environment variable names")).min(1).optional(),
  /** Environment reference only, for example "{env:ACME_API_KEY}". Literal secrets are rejected. */
  apiKey: z.string().regex(ENV_REF, 'apiKey must be an environment reference such as "{env:ACME_API_KEY}", not a literal key').optional(),
  /** Extra request headers. Values may contain "{env:VAR}". */
  headers: z.record(z.string(), z.string()).optional(),
};

const roleConfigSchema = z.strictObject({
  provider: z.enum(PROVIDER_KINDS).optional(),
  baseUrl: z.string().optional(),
  model: z.string().min(1).optional(),
  prices: pricesSchema.optional(),
  stream: z.boolean().optional(),
  contextTokens: z.int().min(64_000).optional(),
  ...credentialFields,
});

const configSchema = z.strictObject({
  provider: z.enum(PROVIDER_KINDS).optional(),
  baseUrl: z.string().optional(),
  model: z.string().min(1).optional(),
  prices: pricesSchema.optional(),
  stream: z.boolean().optional(),
  contextTokens: z.int().min(64_000).optional(),
  ...credentialFields,
  roles: z
    .strictObject({
      chief: roleConfigSchema.optional(),
      mapper: roleConfigSchema.optional(),
      hunter: roleConfigSchema.optional(),
      verifier: roleConfigSchema.optional(),
    })
    .optional(),
});

/** Environment variable names declared by a custom endpoint, env list first, then apiKey "{env:VAR}". */
export function configEnvNames(source: { env?: readonly string[]; apiKey?: string }): string[] {
  const names = [...(source.env ?? [])];
  const ref = source.apiKey?.match(ENV_REF)?.[1];
  if (ref && !names.includes(ref)) names.push(ref);
  return names;
}

export type Defaults = z.output<typeof configSchema>;

/** Strip JSONC comments and trailing commas so config files can match OpenCode's JSONC support. */
export function parseJsonc(text: string): unknown {
  let noComments = "";
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const c = text[i]!;
    if (inString) {
      noComments += c;
      if (c === "\\" && i + 1 < text.length) noComments += text[++i];
      else if (c === '"') inString = false;
      i++;
      continue;
    }
    if (c === '"') {
      inString = true;
      noComments += c;
      i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      i += 2;
      let closed = false;
      while (i < text.length) {
        if (text[i] === "*" && text[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) throw new SyntaxError("Unterminated block comment");
      continue;
    }
    noComments += c;
    i++;
  }
  let out = "";
  inString = false;
  for (let j = 0; j < noComments.length; j++) {
    const c = noComments[j]!;
    if (inString) {
      out += c;
      if (c === "\\" && j + 1 < noComments.length) out += noComments[++j];
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === ",") {
      let k = j + 1;
      while (k < noComments.length && /\s/.test(noComments[k]!)) k++;
      if (noComments[k] === "}" || noComments[k] === "]") continue;
    }
    out += c;
  }
  return JSON.parse(out);
}

function configIn(dir: string): string | undefined {
  for (const name of ["plastic.config.jsonc", "plastic.config.json"]) {
    const path = join(dir, name);
    if (existsSync(path)) return path;
  }
  return undefined;
}

/** Config files from start up to the filesystem root, farthest first. */
function walkConfigs(start: string): string[] {
  const found: string[] = [];
  let dir = resolve(start);
  for (;;) {
    const path = configIn(dir);
    if (path) found.push(path);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return found.reverse();
}

function readConfigFile(path: string): Defaults {
  try {
    return configSchema.parse(parseJsonc(readFileSync(path, "utf8")));
  } catch (error) {
    const reason = error instanceof z.ZodError ? z.prettifyError(error) : t("cannot be read as JSON");
    throw new UsageError(t("Error in plastic.config.json: {0}", oneLine(reason, 500)));
  }
}

function mergeConfig(base: Defaults, over: Defaults): Defaults {
  const roles = base.roles || over.roles ? { ...base.roles, ...over.roles } : undefined;
  return { ...base, ...over, ...(roles && { roles }) };
}

export function xdgConfigDir(env: Record<string, string | undefined>): string {
  return join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "plastic-finder");
}

export function xdgDataDir(env: Record<string, string | undefined>): string {
  return join(env.XDG_DATA_HOME || join(env.HOME || homedir(), ".local", "share"), "plastic-finder");
}

/**
 * Global XDG config, then configs found by walking up from cwd, then from a local scan target.
 * Later files override earlier ones. plastic.config.jsonc wins over plastic.config.json in the same folder.
 */
export function loadConfig(env: Record<string, string | undefined>, cwd: string, target?: string): Defaults {
  const paths = [configIn(xdgConfigDir(env)), ...walkConfigs(cwd), ...(target ? walkConfigs(target) : [])].filter((path): path is string => Boolean(path));
  let merged: Defaults = {};
  for (const path of [...new Set(paths)]) merged = mergeConfig(merged, readConfigFile(path));
  return merged;
}

/** Compare base URLs without treating a trailing slash as a different endpoint. The URL itself is otherwise used as written. */
export function sameBaseUrl(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  const norm = (value: string) => {
    const url = URL.parse(value);
    if (!url) return value.replace(/\/+$/, "");
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  };
  return norm(a) === norm(b);
}

const PROVIDER_PREFIX = /^(deepseek|openai|anthropic|google|openai-compatible)\/(.+)$/;

/** Accept OpenCode-style provider/model IDs. */
export function splitModelId(model: string | undefined): { provider?: ProviderKind; model?: string } {
  if (!model) return {};
  const match = PROVIDER_PREFIX.exec(model);
  if (!match) return { model };
  return { provider: match[1] as ProviderKind, model: match[2] };
}

export function resolveHeaders(headers: Record<string, string> | undefined, env: Record<string, string | undefined>): Record<string, string> | undefined {
  if (!headers) return undefined;
  const resolved: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    resolved[name] = value.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key: string) => env[key] ?? "");
  }
  return resolved;
}

function isLoopback({ hostname }: URL): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

const PRICE_KEYS = ["cacheHit", "cacheMiss", "output"] as const;

/** Format prices for the CLI and the setup dialog. */
export function formatPrices(prices: Prices): string {
  return `cacheHit=${prices.cacheHit},cacheMiss=${prices.cacheMiss},output=${prices.output}`;
}

/** `name` labels the input field in error messages. Config passes an object; CLI and the setup dialog pass cacheHit=N,cacheMiss=N,output=N. */
export function parsePrices(value: string | Prices, name = "--prices"): Prices {
  const fail = () => new UsageError(t("{0} must be cacheHit=N,cacheMiss=N,output=N with three positive numbers.", name));
  if (typeof value !== "string") {
    if (value.cacheHit > 0 && value.cacheMiss > 0 && value.output > 0) return value;
    throw fail();
  }
  const prices: Partial<Prices> = {};
  const parts = value.split(",");
  if (parts.length !== 3) throw fail();
  for (const part of parts) {
    const match = /^(cacheHit|cacheMiss|output)\s*=\s*([0-9]*\.?[0-9]+)$/.exec(part.trim());
    if (!match) throw fail();
    const key = match[1] as (typeof PRICE_KEYS)[number];
    const amount = Number(match[2]);
    if (!(amount > 0) || !Number.isFinite(amount) || prices[key] !== undefined) throw fail();
    prices[key] = amount;
  }
  if (prices.cacheHit === undefined || prices.cacheMiss === undefined || prices.output === undefined) throw fail();
  return { cacheHit: prices.cacheHit, cacheMiss: prices.cacheMiss, output: prices.output };
}

function describePrices(prices: Prices | undefined): string {
  // When no prices are specified, derive per-million-token rates from the built-in DeepSeek pricing table.
  const perMillion = (hit: number, miss: number, out: number) =>
    costUsd({ cacheHitTokens: hit * 1e6, cacheMissTokens: miss * 1e6, outputTokens: out * 1e6 }, false);
  const p = prices ?? { cacheHit: perMillion(1, 0, 0), cacheMiss: perMillion(0, 1, 0), output: perMillion(0, 0, 1) };
  const peak = t(prices ? "prices as specified" : "DeepSeek prices; doubled during peak hours");
  return t("Prices (dollars per million tokens): cached input {0} / input {1} / output {2} ({3})", p.cacheHit, p.cacheMiss, p.output, peak);
}

export function parseBaseUrl(baseUrl: string | undefined, name = "--base-url"): URL {
  if (baseUrl === undefined) return new URL("https://api.deepseek.com");
  // Omit the raw URL from error messages because it may contain credentials.
  const url = URL.parse(baseUrl);
  if (!url) throw new UsageError(t("{0} is not a valid URL.", name));
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url))) {
    throw new UsageError(t("{0} must use https (http is allowed only for connections to your own machine).", name));
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new UsageError(t("{0} cannot contain a user name, password, ? or #.", name));
  }
  return url;
}

const consentFile = (home: string) => join(home, "consent.json");

/** Destinations already consented to for sending code. */
export function consentedHosts(home: string): string[] {
  try {
    const saved = (JSON.parse(readFileSync(consentFile(home), "utf8")) as { hosts?: unknown }).hosts;
    if (Array.isArray(saved)) return saved.filter((h) => typeof h === "string");
  } catch {
    // Missing or corrupted; ask for consent again.
  }
  return [];
}

/** Disclosures shown before asking for consent. */
export const consentDetails = (host: string): string[] => [
  t("The code being scanned will be sent to {0}. The API key is also sent to {0}.", host),
  host === "api.deepseek.com"
    ? t("The API documentation that was checked says nothing about how long sent data is retained or whether it is used for training.")
    : t("The destination may send the code on to another provider. Data retention and use for training have not been verified."),
  t("Check the destination's terms of use before using this on confidential code."),
];

export function saveConsent(home: string, host: string) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const hosts = new Set([...consentedHosts(home), host]);
  writeFileSync(consentFile(home), `${JSON.stringify({ hosts: [...hosts] })}\n`, { mode: 0o600 });
}

export async function consent(context: CliContext, destination: URL): Promise<boolean> {
  if (await ask(context, destination)) return true;
  context.note(t("No consent given. Exiting without sending anything."));
  return false;
}

async function ask({ deps, home, note, options }: CliContext, { host }: URL): Promise<boolean> {
  if (consentedHosts(home).includes(host)) {
    note(t("Destination: {0} (consent already given)", host));
    return true;
  }
  note(consentDetails(host).join("\n"));
  // --yes grants consent for this run only and does not persist to consent.json.
  if (options.yes) return true;
  if (!deps.stdin.isTTY) {
    note(t("Cannot ask for confirmation because this is not running in a terminal. Add --yes to consent."));
    return false;
  }
  const answer = await new Promise<string>((done) => {
    const rl = createInterface({ input: deps.stdin, output: deps.stderr });
    rl.on("close", () => done(""));
    rl.on("SIGINT", () => rl.close());
    rl.question(`${t("Send it? (y/N)")} `, (text) => {
      done(text);
      rl.close();
    });
  });
  if (!/^\s*y(es)?\s*$/i.test(answer)) return false;
  saveConsent(home, host);
  return true;
}
