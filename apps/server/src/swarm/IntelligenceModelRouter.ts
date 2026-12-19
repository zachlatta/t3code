// oxlint-disable effecttsgo/node-builtin-import -- discovers local host.env/host.key and reads cached T3 provider JSON files synchronously
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export type SwarmModelRole = "coordinator" | "worker" | "verifier" | "monitor";

export type ModelSuggestionSource =
  | "intelligence"
  | "intelligence_sql_codex"
  | "t3_cache_fallback"
  | "static_fallback";

export interface T3ModelOption {
  readonly id: string;
  readonly value: string;
}

export interface T3ModelTarget {
  readonly providerInstanceId: string;
  readonly model: string;
  readonly options: ReadonlyArray<T3ModelOption>;
  /** Original `<provider>/<model>` route as Intelligence names it (used for `--exclude`). */
  readonly intelligenceRoute: string;
  readonly suggestionId?: string | undefined;
}

export interface IntelligenceSuggestionChoice {
  readonly suggestionId: string;
  readonly groupId: string;
  readonly group: string;
  readonly token: string;
  readonly eligible: boolean;
  readonly host?: string | undefined;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly label?: string | undefined;
  readonly thinking?: string | undefined;
  readonly login?: string | undefined;
  readonly launch?: string | undefined;
  readonly message: string;
}

export interface T3CatalogOptionDescriptor {
  readonly id: string;
  readonly options?: ReadonlyArray<{ readonly id: string }> | undefined;
}

export interface T3CatalogModel {
  readonly slug: string;
  readonly name?: string | undefined;
  readonly optionDescriptors?: ReadonlyArray<T3CatalogOptionDescriptor> | undefined;
}

export interface T3CatalogUsageWindow {
  readonly id: string;
  readonly usedPercent?: number | undefined;
}

export interface T3CatalogInstance {
  readonly instanceId: string;
  readonly driver?: string | undefined;
  readonly status: string;
  readonly models: ReadonlyArray<T3CatalogModel>;
  readonly usageLimits?:
    | {
        readonly windows?: ReadonlyArray<T3CatalogUsageWindow> | undefined;
      }
    | undefined;
}

export type T3AvailableCatalog =
  | ReadonlyMap<string, T3CatalogInstance>
  | Readonly<Record<string, T3CatalogInstance>>
  | (() =>
      | Promise<
          ReadonlyMap<string, T3CatalogInstance> | Readonly<Record<string, T3CatalogInstance>>
        >
      | ReadonlyMap<string, T3CatalogInstance>
      | Readonly<Record<string, T3CatalogInstance>>);

export interface SuggestModelInput {
  readonly role?: SwarmModelRole | undefined;
  readonly group?: string | undefined;
  readonly host?: string | undefined;
  readonly exclude?: ReadonlyArray<string> | undefined;
  readonly availableCatalog?: T3AvailableCatalog | undefined;
  readonly fallbackToLocal?: boolean | undefined;
}

export interface SuggestModelResult {
  readonly providerInstanceId: string | null;
  readonly model: string | null;
  readonly options: ReadonlyArray<T3ModelOption>;
  readonly intelligenceRoute: string | null;
  readonly suggestionId: string | null;
  readonly eligible: boolean;
  readonly source: ModelSuggestionSource;
  readonly message: string;
  readonly provider?: string | null | undefined;
  readonly login?: string | null | undefined;
  readonly host?: string | null | undefined;
  readonly group?: string | null | undefined;
}

export interface CandidateStatusEntry {
  readonly host: string;
  readonly token: string;
  readonly groupName: string;
  readonly provider: string;
  readonly model: string;
  readonly thinking: string;
  readonly login: string;
  readonly remainingPct: number | null;
  readonly expectedRemainingPct: number | null;
  readonly penalty: number | null;
  readonly score: number | null;
  readonly eligible: boolean;
  readonly reason: string;
  readonly resetsAt: string | null;
  readonly lastObserved: string | null;
  readonly t3Target: T3ModelTarget | null;
}

export interface UsagePoolStatusEntry {
  readonly provider: string;
  readonly account: string;
  readonly plan: string | null;
  readonly windowId: string;
  readonly remainingPct: number | null;
  readonly resetsAt: string | null;
  readonly lastObserved: string | null;
  readonly stale: boolean;
}

export interface CoolingRouteEntry {
  readonly route: string;
  readonly expiresAtMs: number;
}

export interface CandidateStatusReport {
  readonly host: string | null;
  readonly groups: ReadonlyArray<{ readonly token: string; readonly name: string }>;
  readonly candidates: ReadonlyArray<CandidateStatusEntry>;
  readonly usagePools: ReadonlyArray<UsagePoolStatusEntry>;
  readonly coolingRoutes: ReadonlyArray<CoolingRouteEntry>;
  readonly source: "intelligence_sql" | "unavailable";
  readonly error?: string | undefined;
}

export interface IntelligenceHostConfig {
  readonly server: string;
  readonly key: string;
}

export interface DiscoverIntelligenceConfigOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly homeDir?: string | undefined;
  readonly readFileSync?: ((filePath: string) => string) | undefined;
  readonly existsSync?: ((filePath: string) => boolean) | undefined;
}

export interface IntelligenceModelRouterOptions {
  readonly config?:
    | IntelligenceHostConfig
    | null
    | (() => IntelligenceHostConfig | null)
    | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly now?: (() => number) | undefined;
  readonly timeoutMs?: number | undefined;
  readonly defaultCooldownMs?: number | undefined;
  readonly groupCacheTtlMs?: number | undefined;
  readonly t3HomeDir?: string | undefined;
  readonly defaultHost?: string | undefined;
}

export interface IntelligenceModelRouterShape {
  readonly suggestModel: (input?: SuggestModelInput) => Effect.Effect<SuggestModelResult>;
  readonly listCandidateStatus: (input?: {
    readonly host?: string | undefined;
  }) => Effect.Effect<CandidateStatusReport>;
  readonly markRouteCooling: (route: string, ttlMs?: number) => Effect.Effect<void>;
  readonly clearRouteCooling: (route?: string) => Effect.Effect<void>;
  readonly getCoolingRoutes: () => Effect.Effect<ReadonlyArray<CoolingRouteEntry>>;
}

export class IntelligenceModelRouter extends Context.Service<
  IntelligenceModelRouter,
  IntelligenceModelRouterShape
>()("t3/swarm/IntelligenceModelRouter") {}

export const DEFAULT_FRONTIER_GROUP = "frontier_models_model";
export const DEFAULT_FAST_GROUP = "swarm_fast_model";
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_COOLDOWN_MS = 15 * 60 * 1000;
const DEFAULT_GROUP_CACHE_TTL_MS = 5 * 60 * 1000;

const PROVIDER_TO_GATEWAY_INSTANCE: Readonly<Record<string, string>> = {
  claude: "claudeIntelligence",
  codex: "codexIntelligence",
  antigravity: "antigravityIntelligence",
};

const PROVIDER_TO_LOCAL_INSTANCE: Readonly<Record<string, string>> = {
  claude: "claudeAgent",
  codex: "codex",
  antigravity: "antigravity",
};

const THINKING_OPTION_ID: Readonly<Record<string, string>> = {
  claude: "effort",
  codex: "reasoningEffort",
  antigravity: "thought_level",
};

const ANTIGRAVITY_FLAT_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh)$/;
const CONTEXT_WINDOW_1M_MODELS = new Set(["claude-opus-4-6", "claude-sonnet-4-6"]);

interface StaticFallbackCandidate {
  readonly provider: "claude" | "codex" | "antigravity";
  readonly model: string;
  readonly thinking: string;
}

const FRONTIER_FALLBACK_ORDER: ReadonlyArray<StaticFallbackCandidate> = [
  { provider: "antigravity", model: "gemini-4-neon", thinking: "medium" },
  { provider: "claude", model: "claude-opus-5-5", thinking: "medium" },
  { provider: "codex", model: "gpt-6.3-astra", thinking: "medium" },
  { provider: "antigravity", model: "claude-opus-5-5", thinking: "medium" },
];

const MONITOR_FALLBACK_ORDER: ReadonlyArray<StaticFallbackCandidate> = [
  { provider: "codex", model: "gpt-6.2-sol", thinking: "low" },
  { provider: "claude", model: "claude-haiku-5-5", thinking: "medium" },
  { provider: "antigravity", model: "gemini-4-carbon", thinking: "medium" },
  { provider: "claude", model: "claude-sonnet-5-5", thinking: "medium" },
];

/**
 * Translates an Intelligence model suggestion into a T3 Code `(providerInstanceId, model, options)`
 * target, normalizing legacy Paseo flat Antigravity IDs, fixed-effort orchestrators, and Claude `[1m]` / `off` edge cases.
 */
export function intelligenceToT3(
  choice: {
    readonly provider: string;
    readonly model: string;
    readonly thinking?: string | null | undefined;
    readonly suggestionId?: string | undefined;
  },
  opts?: { readonly fallbackToLocal?: boolean | undefined },
): T3ModelTarget {
  const provider = choice.provider.trim().toLowerCase();
  const rawModel = choice.model.trim();
  const instanceMap = opts?.fallbackToLocal
    ? PROVIDER_TO_LOCAL_INSTANCE
    : PROVIDER_TO_GATEWAY_INSTANCE;
  const providerInstanceId = instanceMap[provider];
  if (!providerInstanceId) {
    throw new Error(`Unsupported Intelligence provider: ${choice.provider}`);
  }
  if (!rawModel) {
    throw new Error(`Intelligence model must not be empty for provider: ${choice.provider}`);
  }

  let model = rawModel;
  let thinking = (choice.thinking ?? "").trim();
  const options: T3ModelOption[] = [];

  if (provider === "antigravity") {
    if (model.startsWith("gemini-pro-orchestrator")) {
      // Fixed-effort Antigravity orchestrators reject thought_level.
      thinking = "";
    } else if (!thinking) {
      const match = ANTIGRAVITY_FLAT_SUFFIX_RE.exec(model);
      if (match?.[1] && match[2]) {
        model = match[1];
        thinking = match[2];
      }
    }
  } else if (provider === "claude") {
    if (model === "opus[1m]") {
      model = "claude-opus-5-5";
    } else if (model.endsWith("[1m]")) {
      model = model.slice(0, -4);
      if (CONTEXT_WINDOW_1M_MODELS.has(model)) {
        options.push({ id: "contextWindow", value: "1m" });
      }
    }
    if (thinking === "off") {
      // T3's claudeAgent effort enum is low|medium|high|xhigh|max|ultrathink (no "off").
      thinking = "";
    }
  }

  const thinkingOptionId = THINKING_OPTION_ID[provider];
  if (thinking && thinkingOptionId) {
    options.push({ id: thinkingOptionId, value: thinking });
  }

  return {
    providerInstanceId,
    model,
    options,
    intelligenceRoute: `${provider}/${rawModel}`,
    ...(choice.suggestionId !== undefined ? { suggestionId: choice.suggestionId } : {}),
  };
}

/**
 * Validates a translated `T3ModelTarget` against a T3 provider catalog (live `ProviderInstanceRegistry`
 * or `~/.t3/caches/*.json`).
 */
export function validateTargetAgainstCatalog(
  target: T3ModelTarget,
  catalog: ReadonlyMap<string, T3CatalogInstance>,
): { readonly valid: true } | { readonly valid: false; readonly reason: string } {
  const instance = catalog.get(target.providerInstanceId);
  if (!instance) {
    return {
      valid: false,
      reason: `T3 provider instance "${target.providerInstanceId}" is not registered`,
    };
  }
  if (instance.status !== "ready") {
    return {
      valid: false,
      reason: `T3 provider instance "${target.providerInstanceId}" status is "${instance.status}"`,
    };
  }
  const modelEntry = instance.models.find((m) => m.slug === target.model);
  if (!modelEntry) {
    return {
      valid: false,
      reason: `Model "${target.model}" is not advertised by "${target.providerInstanceId}"`,
    };
  }
  if (modelEntry.optionDescriptors) {
    for (const opt of target.options) {
      const descriptor = modelEntry.optionDescriptors.find((d) => d.id === opt.id);
      if (!descriptor) {
        return {
          valid: false,
          reason: `Option "${opt.id}" is not supported by "${target.providerInstanceId}/${target.model}"`,
        };
      }
      if (
        descriptor.options &&
        descriptor.options.length > 0 &&
        !descriptor.options.some((allowed) => allowed.id === opt.value)
      ) {
        return {
          valid: false,
          reason: `Option "${opt.id}=${opt.value}" is not valid for "${target.providerInstanceId}/${target.model}"`,
        };
      }
    }
  }
  return { valid: true };
}

function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (key) {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Discovers Intelligence server URL and bearer host key from env vars (`INTELLIGENCE_HOST_*`,
 * `HOST_*`, `DEVBOX_*`) or `~/.config/intelligence/{host,devbox}.{env,key}`.
 */
export function discoverIntelligenceConfig(
  opts?: DiscoverIntelligenceConfigOptions,
): IntelligenceHostConfig | null {
  const env = opts?.env ?? process.env;
  const homeDir = opts?.homeDir ?? NodeOS.homedir();
  const readFile =
    opts?.readFileSync ?? ((filePath: string) => NodeFS.readFileSync(filePath, "utf8"));
  const exists = opts?.existsSync ?? ((filePath: string) => NodeFS.existsSync(filePath));

  const configDir = NodePath.join(homeDir, ".config", "intelligence");
  const fileVars: Record<string, string> = {};
  // host.env wins over devbox.env (matching internal/workflow/cli.go:hostConfig).
  for (const fileName of ["devbox.env", "host.env"]) {
    const fullPath = NodePath.join(configDir, fileName);
    try {
      const content = readFile(fullPath);
      Object.assign(fileVars, parseEnvFile(content));
    } catch {
      // Missing or unreadable env file is normal on hosts without one of the pair.
    }
  }

  const getSetting = (
    envNames: ReadonlyArray<string>,
    fileNames: ReadonlyArray<string>,
  ): string => {
    for (const name of envNames) {
      const val = env[name]?.trim();
      if (val) return val;
    }
    for (const name of fileNames) {
      const val = fileVars[name]?.trim();
      if (val) return val;
    }
    return "";
  };

  const server = getSetting(
    ["INTELLIGENCE_HOST_SERVER", "HOST_SERVER", "DEVBOX_SERVER"],
    ["HOST_SERVER", "DEVBOX_SERVER"],
  ).replace(/\/+$/, "");
  if (!server) {
    return null;
  }

  let keyFile = getSetting(
    ["INTELLIGENCE_HOST_KEY_FILE", "HOST_KEY_FILE", "DEVBOX_KEY_FILE"],
    ["HOST_KEY_FILE", "DEVBOX_KEY_FILE"],
  );
  if (!keyFile) {
    const hostKey = NodePath.join(configDir, "host.key");
    keyFile = exists(hostKey) ? hostKey : NodePath.join(configDir, "devbox.key");
  }

  try {
    const key = readFile(keyFile).trim();
    if (!key) return null;
    return { server, key };
  } catch {
    return null;
  }
}

/**
 * Reads local T3 provider caches from `<t3HomeDir>/caches/*.json` (default `~/.t3/caches`).
 */
function readLocalT3Caches(
  t3HomeDir: string = NodePath.join(NodeOS.homedir(), ".t3"),
): ReadonlyMap<string, T3CatalogInstance> {
  const cachesDir = NodePath.join(t3HomeDir, "caches");
  const instanceIds = [
    "antigravityIntelligence",
    "claudeIntelligence",
    "codexIntelligence",
    "antigravity",
    "claudeAgent",
    "codex",
  ];
  const map = new Map<string, T3CatalogInstance>();
  for (const instanceId of instanceIds) {
    const filePath = NodePath.join(cachesDir, `${instanceId}.json`);
    try {
      const parsed = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as {
        instanceId?: unknown;
        driver?: unknown;
        status?: unknown;
        models?: unknown;
        usageLimits?: unknown;
      };
      if (typeof parsed.status !== "string" || !Array.isArray(parsed.models)) {
        continue;
      }
      const models: T3CatalogModel[] = [];
      for (const item of parsed.models) {
        if (!item || typeof item !== "object") continue;
        const m = item as {
          slug?: unknown;
          id?: unknown;
          name?: unknown;
          capabilities?: { optionDescriptors?: unknown } | undefined;
        };
        const slug = typeof m.slug === "string" ? m.slug : typeof m.id === "string" ? m.id : "";
        if (!slug) continue;
        const rawDescriptors = Array.isArray(m.capabilities?.optionDescriptors)
          ? m.capabilities.optionDescriptors
          : undefined;
        const optionDescriptors: T3CatalogOptionDescriptor[] | undefined = rawDescriptors
          ? rawDescriptors
              .filter(
                (d): d is { id: string; options?: Array<{ id?: unknown }> } =>
                  Boolean(d) &&
                  typeof d === "object" &&
                  typeof (d as { id?: unknown }).id === "string",
              )
              .map((d) => ({
                id: d.id,
                ...(Array.isArray(d.options)
                  ? {
                      options: d.options
                        .filter(
                          (o): o is { id: string } =>
                            Boolean(o) &&
                            typeof o === "object" &&
                            typeof (o as { id?: unknown }).id === "string",
                        )
                        .map((o) => ({ id: o.id })),
                    }
                  : {}),
              }))
          : undefined;
        models.push({
          slug,
          ...(typeof m.name === "string" ? { name: m.name } : {}),
          ...(optionDescriptors ? { optionDescriptors } : {}),
        });
      }
      const rawWindows =
        parsed.usageLimits &&
        typeof parsed.usageLimits === "object" &&
        Array.isArray((parsed.usageLimits as { windows?: unknown }).windows)
          ? (parsed.usageLimits as { windows: unknown[] }).windows
          : undefined;
      const windows: T3CatalogUsageWindow[] | undefined = rawWindows
        ? rawWindows
            .filter(
              (w): w is { id: string; usedPercent?: unknown } =>
                Boolean(w) &&
                typeof w === "object" &&
                typeof (w as { id?: unknown }).id === "string",
            )
            .map((w) => ({
              id: w.id,
              ...(typeof w.usedPercent === "number" ? { usedPercent: w.usedPercent } : {}),
            }))
        : undefined;

      const resolvedId =
        typeof parsed.instanceId === "string" && parsed.instanceId ? parsed.instanceId : instanceId;
      map.set(resolvedId, {
        instanceId: resolvedId,
        ...(typeof parsed.driver === "string" ? { driver: parsed.driver } : {}),
        status: parsed.status,
        models,
        ...(windows ? { usageLimits: { windows } } : {}),
      });
    } catch {
      // Missing or invalid cache file is ignored.
    }
  }
  return map;
}

interface SqlApiColumn {
  readonly name: string;
  readonly type?: string | undefined;
}

interface SqlApiResponse {
  readonly columns: ReadonlyArray<string | SqlApiColumn>;
  readonly rows: ReadonlyArray<ReadonlyArray<unknown>>;
  readonly rowCount: number;
  readonly truncated: boolean;
}

function sqlColumnName(col: string | SqlApiColumn | undefined): string | undefined {
  if (typeof col === "string") return col;
  if (col && typeof col === "object" && typeof col.name === "string") return col.name;
  return undefined;
}

function sqlRowsToObjects(res: SqlApiResponse): Array<Record<string, unknown>> {
  return res.rows.map((row) => {
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < res.columns.length; i += 1) {
      const col = sqlColumnName(res.columns[i]);
      if (col !== undefined) {
        obj[col] = row[i] ?? null;
      }
    }
    return obj;
  });
}

function toStringOrEmpty(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

function toNullableString(v: unknown): string | null {
  return v == null ? null : String(v);
}

function toNullableNumber(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const parsed = Number(v);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function toBoolean(v: unknown): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") return v.toLowerCase() === "true" || v === "t";
  return Boolean(v);
}

function normalizeExclude(routes: ReadonlyArray<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of routes) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

async function resolveCatalog(
  inputCatalog: T3AvailableCatalog | undefined,
  t3HomeDir: string,
): Promise<ReadonlyMap<string, T3CatalogInstance>> {
  if (!inputCatalog) {
    return readLocalT3Caches(t3HomeDir);
  }
  const raw = typeof inputCatalog === "function" ? await inputCatalog() : inputCatalog;
  if (raw instanceof Map) {
    return raw;
  }
  return new Map(Object.entries(raw));
}

function isAntigravityGeminiCacheExhausted(
  catalog: ReadonlyMap<string, T3CatalogInstance>,
  instanceId: string,
): boolean {
  const inst = catalog.get(instanceId);
  const windows = inst?.usageLimits?.windows;
  if (!windows) return false;
  for (const w of windows) {
    if (w.id.startsWith("gemini-") && typeof w.usedPercent === "number" && w.usedPercent >= 90) {
      return true;
    }
  }
  return false;
}

function escapeSqlLiteral(value: string): string {
  return value.replaceAll("'", "''");
}

class IntelligenceHttpError extends Schema.TaggedError<IntelligenceHttpError>()(
  "IntelligenceHttpError",
  {
    status: Schema.Number,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const isIntelligenceHttpError = Schema.is(IntelligenceHttpError);

export function makeIntelligenceModelRouter(
  options?: IntelligenceModelRouterOptions,
): IntelligenceModelRouterShape {
  const fetchFn = options?.fetch ?? globalThis.fetch;
  const customNow = options?.now;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const defaultCooldownMs = options?.defaultCooldownMs ?? DEFAULT_COOLDOWN_MS;
  const groupCacheTtlMs = options?.groupCacheTtlMs ?? DEFAULT_GROUP_CACHE_TTL_MS;
  const t3HomeDir = options?.t3HomeDir ?? NodePath.join(NodeOS.homedir(), ".t3");
  const defaultHost = options?.defaultHost;

  const currentTimeMs: Effect.Effect<number> = customNow
    ? Effect.sync(customNow)
    : Clock.currentTimeMillis;

  const coolingMap = new Map<string, number>();
  let cachedGroups: {
    readonly fetchedAtMs: number;
    readonly tokens: ReadonlySet<string>;
  } | null = null;

  const resolveConfig = (): IntelligenceHostConfig | null => {
    if (typeof options?.config === "function") {
      return options.config();
    }
    if (options && "config" in options) {
      return options.config ?? null;
    }
    return discoverIntelligenceConfig();
  };

  const pruneAndGetCooling = (now: number): CoolingRouteEntry[] => {
    const active: CoolingRouteEntry[] = [];
    for (const [route, expiresAtMs] of coolingMap.entries()) {
      if (expiresAtMs <= now) {
        coolingMap.delete(route);
      } else {
        active.push({ route, expiresAtMs });
      }
    }
    return active;
  };

  const postJson = async <T>(
    cfg: IntelligenceHostConfig,
    urlPath: string,
    payload: unknown,
  ): Promise<T> => {
    const resp = await fetchFn(`${cfg.server}${urlPath}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.key}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await resp.text();
    if (!resp.ok) {
      let detail = text.trim();
      try {
        const parsed = JSON.parse(text) as { message?: unknown; error?: unknown };
        if (typeof parsed.message === "string" && parsed.message) detail = parsed.message;
        else if (typeof parsed.error === "string" && parsed.error) detail = parsed.error;
      } catch {
        // keep raw text
      }
      throw new IntelligenceHttpError({
        status: resp.status,
        detail: detail || `Intelligence ${urlPath} failed with HTTP ${resp.status}`,
      });
    }
    return JSON.parse(text) as T;
  };

  const querySql = async (
    cfg: IntelligenceHostConfig,
    query: string,
    limit = 200,
  ): Promise<Array<Record<string, unknown>>> => {
    const res = await postJson<SqlApiResponse>(cfg, "/api/sql", { query, limit });
    return sqlRowsToObjects(res);
  };

  const hasModelGroup = async (
    cfg: IntelligenceHostConfig,
    token: string,
    now: number,
  ): Promise<boolean> => {
    if (cachedGroups && now - cachedGroups.fetchedAtMs < groupCacheTtlMs) {
      return cachedGroups.tokens.has(token);
    }
    try {
      const rows = await querySql(
        cfg,
        "SELECT token FROM model_groups WHERE deleted_at IS NULL ORDER BY token",
        100,
      );
      const tokens = new Set<string>();
      for (const row of rows) {
        const t = toStringOrEmpty(row["token"]).trim();
        if (t) tokens.add(t);
      }
      cachedGroups = { fetchedAtMs: now, tokens };
      return tokens.has(token);
    } catch {
      return false;
    }
  };

  const tryHybridCodexSql = async (
    cfg: IntelligenceHostConfig,
    modelSlug: "gpt-6.3-astra" | "gpt-6.2-sol",
    thinking: string,
    exclude: ReadonlyArray<string>,
    catalog: ReadonlyMap<string, T3CatalogInstance>,
    fallbackToLocal: boolean,
    reasonPrefix: string,
  ): Promise<SuggestModelResult | null> => {
    const route = `codex/${modelSlug}`;
    if (exclude.includes(route)) {
      return null;
    }
    try {
      const rows = await querySql(
        cfg,
        `SELECT account, remaining_pct, resets_at, last_observed, stale
         FROM usage_current
         WHERE provider = 'codex' AND NOT stale AND remaining_pct > 5
         ORDER BY remaining_pct DESC
         LIMIT 1`,
        1,
      );
      const row = rows[0];
      if (!row) return null;
      const target = intelligenceToT3(
        { provider: "codex", model: modelSlug, thinking },
        { fallbackToLocal },
      );
      if (catalog.size > 0 && !validateTargetAgainstCatalog(target, catalog).valid) {
        return null;
      }
      const remPct = toNullableNumber(row["remaining_pct"]);
      const account = toNullableString(row["account"]);
      return {
        providerInstanceId: target.providerInstanceId,
        model: target.model,
        options: target.options,
        intelligenceRoute: target.intelligenceRoute,
        suggestionId: null,
        eligible: true,
        source: "intelligence_sql_codex",
        provider: "codex",
        login: account,
        message: `${reasonPrefix}: selected ${target.providerInstanceId}/${target.model} (${thinking}) via Intelligence usage_current (${remPct != null ? `${remPct.toFixed(1)}%` : "ok"} remaining on ${account ?? "codex"}).`,
      };
    } catch {
      return null;
    }
  };

  const selectFallback = (
    role: SwarmModelRole,
    exclude: ReadonlyArray<string>,
    catalog: ReadonlyMap<string, T3CatalogInstance>,
    fallbackToLocal: boolean,
    whyFallback: string,
  ): SuggestModelResult => {
    const baseOrder = role === "monitor" ? MONITOR_FALLBACK_ORDER : FRONTIER_FALLBACK_ORDER;
    const ordered: StaticFallbackCandidate[] = [...baseOrder];

    // If Antigravity Gemini cache shows >= 90% used, demote gemini-4-neon behind Claude/Codex.
    if (role !== "monitor" && catalog.size > 0) {
      const agyInstance = fallbackToLocal ? "antigravity" : "antigravityIntelligence";
      if (isAntigravityGeminiCacheExhausted(catalog, agyInstance)) {
        const idx = ordered.findIndex(
          (c) => c.provider === "antigravity" && c.model === "gemini-4-neon",
        );
        if (idx >= 0) {
          const [demoted] = ordered.splice(idx, 1);
          if (demoted) ordered.push(demoted);
        }
      }
    }

    // First pass: validate against live/cached T3 provider catalog if non-empty.
    if (catalog.size > 0) {
      for (const cand of ordered) {
        const route = `${cand.provider}/${cand.model}`;
        if (exclude.includes(route)) continue;
        const gatewayTarget = intelligenceToT3(cand, { fallbackToLocal });
        if (validateTargetAgainstCatalog(gatewayTarget, catalog).valid) {
          return {
            providerInstanceId: gatewayTarget.providerInstanceId,
            model: gatewayTarget.model,
            options: gatewayTarget.options,
            intelligenceRoute: gatewayTarget.intelligenceRoute,
            suggestionId: null,
            eligible: true,
            source: "t3_cache_fallback",
            provider: cand.provider,
            login: null,
            message: `${whyFallback}; selected ${gatewayTarget.providerInstanceId}/${gatewayTarget.model} from T3 provider cache.`,
          };
        }
        if (!fallbackToLocal) {
          const localTarget = intelligenceToT3(cand, { fallbackToLocal: true });
          if (validateTargetAgainstCatalog(localTarget, catalog).valid) {
            return {
              providerInstanceId: localTarget.providerInstanceId,
              model: localTarget.model,
              options: localTarget.options,
              intelligenceRoute: localTarget.intelligenceRoute,
              suggestionId: null,
              eligible: true,
              source: "t3_cache_fallback",
              provider: cand.provider,
              login: null,
              message: `${whyFallback}; selected local instance ${localTarget.providerInstanceId}/${localTarget.model} from T3 provider cache.`,
            };
          }
        }
      }
    }

    // Second pass: static fallback table when no catalog entry matched (or catalog was empty).
    for (const cand of ordered) {
      const route = `${cand.provider}/${cand.model}`;
      if (exclude.includes(route)) continue;
      const target = intelligenceToT3(cand, { fallbackToLocal });
      return {
        providerInstanceId: target.providerInstanceId,
        model: target.model,
        options: target.options,
        intelligenceRoute: target.intelligenceRoute,
        suggestionId: null,
        eligible: true,
        source: "static_fallback",
        provider: cand.provider,
        login: null,
        message: `${whyFallback}; selected static fallback ${target.providerInstanceId}/${target.model}.`,
      };
    }

    return {
      providerInstanceId: null,
      model: null,
      options: [],
      intelligenceRoute: null,
      suggestionId: null,
      eligible: false,
      source: "static_fallback",
      provider: null,
      login: null,
      message: `${whyFallback}; all fallback routes are excluded (${exclude.join(", ")}).`,
    };
  };

  const suggestFromIntelligenceGroup = async (
    cfg: IntelligenceHostConfig,
    group: string,
    host: string | undefined,
    initialExclude: ReadonlyArray<string>,
    catalog: ReadonlyMap<string, T3CatalogInstance>,
    fallbackToLocal: boolean,
  ): Promise<SuggestModelResult> => {
    const exclude = [...initialExclude];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const payload: {
        group: string;
        host?: string;
        exclude?: ReadonlyArray<string>;
      } = { group };
      if (host) payload.host = host;
      if (exclude.length > 0) payload.exclude = exclude;

      const choice = await postJson<IntelligenceSuggestionChoice>(
        cfg,
        "/api/model-suggestions",
        payload,
      );

      if (!choice.eligible || !choice.provider || !choice.model) {
        return {
          providerInstanceId: null,
          model: null,
          options: [],
          intelligenceRoute: null,
          suggestionId: choice.suggestionId || null,
          eligible: false,
          source: "intelligence",
          provider: choice.provider ?? null,
          login: choice.login ?? null,
          host: choice.host ?? host ?? null,
          group: choice.token || group,
          message: choice.message,
        };
      }

      const target = intelligenceToT3(
        {
          provider: choice.provider,
          model: choice.model,
          thinking: choice.thinking,
          suggestionId: choice.suggestionId,
        },
        { fallbackToLocal },
      );

      if (catalog.size > 0) {
        const check = validateTargetAgainstCatalog(target, catalog);
        if (!check.valid) {
          if (attempt === 0 && !exclude.includes(target.intelligenceRoute)) {
            exclude.push(target.intelligenceRoute);
            continue;
          }
          return {
            providerInstanceId: null,
            model: null,
            options: [],
            intelligenceRoute: target.intelligenceRoute,
            suggestionId: choice.suggestionId || null,
            eligible: false,
            source: "intelligence",
            provider: choice.provider,
            login: choice.login ?? null,
            host: choice.host ?? host ?? null,
            group: choice.token || group,
            message: `${choice.message} (rejected by T3 catalog: ${check.reason})`,
          };
        }
      }

      return {
        providerInstanceId: target.providerInstanceId,
        model: target.model,
        options: target.options,
        intelligenceRoute: target.intelligenceRoute,
        suggestionId: choice.suggestionId || null,
        eligible: true,
        source: "intelligence",
        provider: choice.provider,
        login: choice.login ?? null,
        host: choice.host ?? host ?? null,
        group: choice.token || group,
        message: choice.message,
      };
    }

    // Unreachable given the loop returns on attempt === 1, kept for strict TS exhaustiveness.
    return {
      providerInstanceId: null,
      model: null,
      options: [],
      intelligenceRoute: null,
      suggestionId: null,
      eligible: false,
      source: "intelligence",
      message: `No eligible T3-compatible model found in ${group}.`,
    };
  };

  const suggestModel = (input?: SuggestModelInput): Effect.Effect<SuggestModelResult> =>
    Effect.flatMap(currentTimeMs, (now) =>
      Effect.promise(async () => {
        const role: SwarmModelRole = input?.role ?? "worker";
        const fallbackToLocal = input?.fallbackToLocal ?? false;
        const host = input?.host?.trim() || defaultHost;
        const cooling = pruneAndGetCooling(now).map((c) => c.route);
        const exclude = normalizeExclude([...(input?.exclude ?? []), ...cooling]);
        const catalog = await resolveCatalog(input?.availableCatalog, t3HomeDir);

        const cfg = resolveConfig();
        if (!cfg) {
          return selectFallback(
            role,
            exclude,
            catalog,
            fallbackToLocal,
            "intelligence_unavailable: host config/key not found",
          );
        }

        try {
          if (!input?.group && role === "monitor") {
            const fastGroupExists = await hasModelGroup(cfg, DEFAULT_FAST_GROUP, now);
            if (fastGroupExists) {
              const fastRes = await suggestFromIntelligenceGroup(
                cfg,
                DEFAULT_FAST_GROUP,
                host,
                exclude,
                catalog,
                fallbackToLocal,
              );
              if (fastRes.eligible) {
                return fastRes;
              }
            }
            const codexFast = await tryHybridCodexSql(
              cfg,
              "gpt-6.2-sol",
              "low",
              exclude,
              catalog,
              fallbackToLocal,
              fastGroupExists
                ? `${DEFAULT_FAST_GROUP} had no eligible candidate`
                : `${DEFAULT_FAST_GROUP} not configured in Intelligence`,
            );
            if (codexFast) {
              return codexFast;
            }
            return selectFallback(
              "monitor",
              exclude,
              catalog,
              fallbackToLocal,
              fastGroupExists
                ? `${DEFAULT_FAST_GROUP} exhausted and Codex unavailable`
                : `${DEFAULT_FAST_GROUP} not configured and Codex unavailable`,
            );
          }

          const targetGroup = input?.group?.trim() || DEFAULT_FRONTIER_GROUP;
          const primary = await suggestFromIntelligenceGroup(
            cfg,
            targetGroup,
            host,
            exclude,
            catalog,
            fallbackToLocal,
          );
          if (primary.eligible) {
            return primary;
          }

          // Hybrid Codex check on exhaustion for frontier roles (Codex is metered in usage_current
          // even when not yet added as a member of frontier_models_model).
          if (!input?.group || targetGroup === DEFAULT_FRONTIER_GROUP) {
            const codexHybrid = await tryHybridCodexSql(
              cfg,
              "gpt-6.3-astra",
              "medium",
              exclude,
              catalog,
              fallbackToLocal,
              `${targetGroup} returned eligible=false`,
            );
            if (codexHybrid) {
              return codexHybrid;
            }
          }

          return primary;
        } catch (err) {
          if (isIntelligenceHttpError(err) && err.status >= 400 && err.status < 500) {
            return selectFallback(
              role,
              exclude,
              catalog,
              fallbackToLocal,
              `intelligence_error (${err.status}): ${err.message}`,
            );
          }
          const detail = err instanceof Error ? err.message : String(err);
          return selectFallback(
            role,
            exclude,
            catalog,
            fallbackToLocal,
            `intelligence_unavailable: ${detail}`,
          );
        }
      }),
    );

  const listCandidateStatus = (input?: {
    readonly host?: string | undefined;
  }): Effect.Effect<CandidateStatusReport> =>
    Effect.flatMap(currentTimeMs, (now) =>
      Effect.promise(async () => {
        const host = input?.host?.trim() || defaultHost || null;
        const coolingRoutes = pruneAndGetCooling(now);
        const cfg = resolveConfig();
        if (!cfg) {
          return {
            host,
            groups: [],
            candidates: [],
            usagePools: [],
            coolingRoutes,
            source: "unavailable",
            error: "Intelligence host config/key not found",
          };
        }

        try {
          const hostFilter = host ? `WHERE host = '${escapeSqlLiteral(host)}'` : "";
          const [groupRows, candidateRows, usageRows] = await Promise.all([
            querySql(
              cfg,
              "SELECT token, name FROM model_groups WHERE deleted_at IS NULL ORDER BY name",
              100,
            ),
            querySql(
              cfg,
              `SELECT host, token, group_name, provider, model, thinking, login,
                    remaining_pct, expected_remaining_pct, penalty, score,
                    eligible, reason, resets_at, last_observed
             FROM model_group_candidates
             ${hostFilter}
             ORDER BY host, token, eligible DESC, score DESC NULLS LAST, position`,
              500,
            ),
            querySql(
              cfg,
              `SELECT provider, account, plan, window_id, remaining_pct, resets_at, last_observed, stale
             FROM usage_current
             WHERE NOT stale
             ORDER BY provider, account, window_id`,
              200,
            ),
          ]);

          const groups = groupRows.map((r) => ({
            token: toStringOrEmpty(r["token"]),
            name: toStringOrEmpty(r["name"]),
          }));

          const candidates: CandidateStatusEntry[] = candidateRows.map((r) => {
            const provider = toStringOrEmpty(r["provider"]);
            const model = toStringOrEmpty(r["model"]);
            const thinking = toStringOrEmpty(r["thinking"]);
            let t3Target: T3ModelTarget | null = null;
            try {
              t3Target = intelligenceToT3({ provider, model, thinking });
            } catch {
              t3Target = null;
            }
            return {
              host: toStringOrEmpty(r["host"]),
              token: toStringOrEmpty(r["token"]),
              groupName: toStringOrEmpty(r["group_name"]),
              provider,
              model,
              thinking,
              login: toStringOrEmpty(r["login"]),
              remainingPct: toNullableNumber(r["remaining_pct"]),
              expectedRemainingPct: toNullableNumber(r["expected_remaining_pct"]),
              penalty: toNullableNumber(r["penalty"]),
              score: toNullableNumber(r["score"]),
              eligible: toBoolean(r["eligible"]),
              reason: toStringOrEmpty(r["reason"]),
              resetsAt: toNullableString(r["resets_at"]),
              lastObserved: toNullableString(r["last_observed"]),
              t3Target,
            };
          });

          const usagePools: UsagePoolStatusEntry[] = usageRows.map((r) => ({
            provider: toStringOrEmpty(r["provider"]),
            account: toStringOrEmpty(r["account"]),
            plan: toNullableString(r["plan"]),
            windowId: toStringOrEmpty(r["window_id"]),
            remainingPct: toNullableNumber(r["remaining_pct"]),
            resetsAt: toNullableString(r["resets_at"]),
            lastObserved: toNullableString(r["last_observed"]),
            stale: toBoolean(r["stale"]),
          }));

          return {
            host,
            groups,
            candidates,
            usagePools,
            coolingRoutes,
            source: "intelligence_sql",
          };
        } catch (err) {
          return {
            host,
            groups: [],
            candidates: [],
            usagePools: [],
            coolingRoutes,
            source: "unavailable",
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );

  const markRouteCooling = (route: string, ttlMs?: number): Effect.Effect<void> =>
    Effect.flatMap(currentTimeMs, (now) =>
      Effect.sync(() => {
        const normalized = route.trim();
        if (!normalized) return;
        const ttl = ttlMs !== undefined && ttlMs > 0 ? ttlMs : defaultCooldownMs;
        coolingMap.set(normalized, now + ttl);
      }),
    );

  const clearRouteCooling = (route?: string): Effect.Effect<void> =>
    Effect.sync(() => {
      if (route === undefined) {
        coolingMap.clear();
      } else {
        coolingMap.delete(route.trim());
      }
    });

  const getCoolingRoutes = (): Effect.Effect<ReadonlyArray<CoolingRouteEntry>> =>
    Effect.map(currentTimeMs, (now) => pruneAndGetCooling(now));

  return {
    suggestModel,
    listCandidateStatus,
    markRouteCooling,
    clearRouteCooling,
    getCoolingRoutes,
  };
}

export const IntelligenceModelRouterLive = (
  options?: IntelligenceModelRouterOptions,
): Layer.Layer<IntelligenceModelRouter> =>
  Layer.sync(IntelligenceModelRouter, () => makeIntelligenceModelRouter(options));
