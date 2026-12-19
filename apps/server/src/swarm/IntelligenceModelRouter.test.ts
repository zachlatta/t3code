import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  DEFAULT_FAST_GROUP,
  DEFAULT_FRONTIER_GROUP,
  IntelligenceModelRouter,
  IntelligenceModelRouterLive,
  discoverIntelligenceConfig,
  intelligenceToT3,
  makeIntelligenceModelRouter,
  validateTargetAgainstCatalog,
  type T3CatalogInstance,
} from "./IntelligenceModelRouter.ts";

function makeFullCatalog(
  overrides?: Partial<Record<string, T3CatalogInstance>>,
): Map<string, T3CatalogInstance> {
  const base: Record<string, T3CatalogInstance> = {
    antigravityIntelligence: {
      instanceId: "antigravityIntelligence",
      driver: "antigravity",
      status: "ready",
      models: [
        {
          slug: "gemini-4-neon",
          optionDescriptors: [
            {
              id: "thought_level",
              options: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
            },
          ],
        },
        {
          slug: "gemini-4-carbon",
          optionDescriptors: [
            { id: "thought_level", options: [{ id: "low" }, { id: "medium" }, { id: "high" }] },
          ],
        },
        {
          slug: "claude-opus-5-5",
          optionDescriptors: [
            { id: "thought_level", options: [{ id: "low" }, { id: "medium" }, { id: "high" }] },
          ],
        },
        {
          slug: "gemini-pro-orchestrator-neon",
          optionDescriptors: [],
        },
      ],
      usageLimits: {
        windows: [
          { id: "gemini-5h", usedPercent: 18 },
          { id: "gemini-weekly", usedPercent: 45 },
        ],
      },
    },
    claudeIntelligence: {
      instanceId: "claudeIntelligence",
      driver: "claudeAgent",
      status: "ready",
      models: [
        {
          slug: "claude-opus-5-5",
          optionDescriptors: [
            {
              id: "effort",
              options: [
                { id: "low" },
                { id: "medium" },
                { id: "high" },
                { id: "xhigh" },
                { id: "max" },
                { id: "ultrathink" },
              ],
            },
          ],
        },
        {
          slug: "claude-haiku-5-5",
          optionDescriptors: [
            { id: "effort", options: [{ id: "low" }, { id: "medium" }, { id: "high" }] },
          ],
        },
        {
          slug: "claude-opus-4-6",
          optionDescriptors: [
            {
              id: "effort",
              options: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "max" }],
            },
            { id: "contextWindow", options: [{ id: "200k" }, { id: "1m" }] },
          ],
        },
      ],
    },
    codexIntelligence: {
      instanceId: "codexIntelligence",
      driver: "codex",
      status: "ready",
      models: [
        {
          slug: "gpt-6.3-astra",
          optionDescriptors: [
            {
              id: "reasoningEffort",
              options: [
                { id: "low" },
                { id: "medium" },
                { id: "high" },
                { id: "xhigh" },
                { id: "max" },
                { id: "ultra" },
                { id: "persistent" },
              ],
            },
          ],
        },
        {
          slug: "gpt-6.2-sol",
          optionDescriptors: [
            { id: "reasoningEffort", options: [{ id: "low" }, { id: "medium" }, { id: "high" }] },
          ],
        },
      ],
    },
  };
  const map = new Map<string, T3CatalogInstance>(Object.entries(base));
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      if (v) map.set(k, v);
      else map.delete(k);
    }
  }
  return map;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("intelligenceToT3", () => {
  it("maps standard claude, codex, and antigravity suggestions to gateway instances and option keys", () => {
    expect(
      intelligenceToT3({
        provider: "claude",
        model: "claude-opus-5-5",
        thinking: "medium",
        suggestionId: "sug-1",
      }),
    ).toEqual({
      providerInstanceId: "claudeIntelligence",
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "medium" }],
      intelligenceRoute: "claude/claude-opus-5-5",
      suggestionId: "sug-1",
    });

    expect(
      intelligenceToT3({
        provider: "codex",
        model: "gpt-6.3-astra",
        thinking: "high",
      }),
    ).toEqual({
      providerInstanceId: "codexIntelligence",
      model: "gpt-6.3-astra",
      options: [{ id: "reasoningEffort", value: "high" }],
      intelligenceRoute: "codex/gpt-6.3-astra",
    });

    expect(
      intelligenceToT3({
        provider: "antigravity",
        model: "gemini-4-neon",
        thinking: "medium",
      }),
    ).toEqual({
      providerInstanceId: "antigravityIntelligence",
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "medium" }],
      intelligenceRoute: "antigravity/gemini-4-neon",
    });
  });

  it("splits legacy Paseo flat antigravity IDs into base model + thought_level while preserving intelligenceRoute", () => {
    expect(
      intelligenceToT3({
        provider: "antigravity",
        model: "claude-opus-5-5-medium",
        thinking: "",
      }),
    ).toEqual({
      providerInstanceId: "antigravityIntelligence",
      model: "claude-opus-5-5",
      options: [{ id: "thought_level", value: "medium" }],
      intelligenceRoute: "antigravity/claude-opus-5-5-medium",
    });

    expect(
      intelligenceToT3({
        provider: "antigravity",
        model: "gemini-4-neon-xhigh",
      }),
    ).toEqual({
      providerInstanceId: "antigravityIntelligence",
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "xhigh" }],
      intelligenceRoute: "antigravity/gemini-4-neon-xhigh",
    });
  });

  it("omits thought_level on fixed-effort antigravity orchestrators", () => {
    expect(
      intelligenceToT3({
        provider: "antigravity",
        model: "gemini-pro-orchestrator-neon",
        thinking: "high",
      }),
    ).toEqual({
      providerInstanceId: "antigravityIntelligence",
      model: "gemini-pro-orchestrator-neon",
      options: [],
      intelligenceRoute: "antigravity/gemini-pro-orchestrator-neon",
    });
  });

  it("normalizes Claude opus[1m], [1m] contextWindow models, and drops thinking=off", () => {
    expect(
      intelligenceToT3({
        provider: "claude",
        model: "opus[1m]",
        thinking: "high",
      }),
    ).toEqual({
      providerInstanceId: "claudeIntelligence",
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "high" }],
      intelligenceRoute: "claude/opus[1m]",
    });

    expect(
      intelligenceToT3({
        provider: "claude",
        model: "claude-opus-4-6[1m]",
        thinking: "medium",
      }),
    ).toEqual({
      providerInstanceId: "claudeIntelligence",
      model: "claude-opus-4-6",
      options: [
        { id: "contextWindow", value: "1m" },
        { id: "effort", value: "medium" },
      ],
      intelligenceRoute: "claude/claude-opus-4-6[1m]",
    });

    expect(
      intelligenceToT3({
        provider: "claude",
        model: "claude-sonnet-4-6[1m]",
        thinking: "off",
      }),
    ).toEqual({
      providerInstanceId: "claudeIntelligence",
      model: "claude-sonnet-4-6",
      options: [{ id: "contextWindow", value: "1m" }],
      intelligenceRoute: "claude/claude-sonnet-4-6[1m]",
    });

    expect(
      intelligenceToT3({
        provider: "claude",
        model: "claude-haiku-5-5",
        thinking: "off",
      }),
    ).toEqual({
      providerInstanceId: "claudeIntelligence",
      model: "claude-haiku-5-5",
      options: [],
      intelligenceRoute: "claude/claude-haiku-5-5",
    });
  });

  it("supports fallbackToLocal instance ids and rejects unknown providers", () => {
    expect(
      intelligenceToT3(
        { provider: "claude", model: "claude-opus-5-5", thinking: "low" },
        { fallbackToLocal: true },
      ).providerInstanceId,
    ).toBe("claudeAgent");
    expect(
      intelligenceToT3(
        { provider: "codex", model: "gpt-6.3-astra", thinking: "low" },
        { fallbackToLocal: true },
      ).providerInstanceId,
    ).toBe("codex");
    expect(
      intelligenceToT3(
        { provider: "antigravity", model: "gemini-4-neon", thinking: "low" },
        { fallbackToLocal: true },
      ).providerInstanceId,
    ).toBe("antigravity");

    expect(() =>
      intelligenceToT3({ provider: "muse", model: "muse-1", thinking: "medium" }),
    ).toThrow(/Unsupported Intelligence provider/);
  });
});

describe("discoverIntelligenceConfig", () => {
  it("prefers env vars over host.env over devbox.env and host.key over devbox.key", () => {
    const files: Record<string, string> = {
      "/home/test/.config/intelligence/devbox.env":
        'DEVBOX_SERVER="https://devbox.example:8443/"\n',
      "/home/test/.config/intelligence/host.env": "HOST_SERVER=https://intel.example:8443/\n",
      "/home/test/.config/intelligence/devbox.key": "devbox-secret-key\n",
      "/home/test/.config/intelligence/host.key": "host-secret-key\n",
    };
    const readFileSync = (p: string) => {
      const v = files[p];
      if (v === undefined) throw new Error("ENOENT");
      return v;
    };
    const existsSync = (p: string) => p in files;

    expect(
      discoverIntelligenceConfig({ env: {}, homeDir: "/home/test", readFileSync, existsSync }),
    ).toEqual({
      server: "https://intel.example:8443",
      key: "host-secret-key",
    });

    // Env overrides win over files
    expect(
      discoverIntelligenceConfig({
        env: {
          INTELLIGENCE_HOST_SERVER: "https://override.example:8443/",
          INTELLIGENCE_HOST_KEY_FILE: "/home/test/.config/intelligence/devbox.key",
        },
        homeDir: "/home/test",
        readFileSync,
        existsSync,
      }),
    ).toEqual({
      server: "https://override.example:8443",
      key: "devbox-secret-key",
    });

    // Missing config returns null without throwing
    expect(
      discoverIntelligenceConfig({
        env: {},
        homeDir: "/home/empty",
        readFileSync: () => {
          throw new Error("ENOENT");
        },
        existsSync: () => false,
      }),
    ).toBeNull();
  });
});

describe("validateTargetAgainstCatalog", () => {
  it("validates models and option descriptors accurately", () => {
    const catalog = makeFullCatalog();
    expect(
      validateTargetAgainstCatalog(
        intelligenceToT3({ provider: "antigravity", model: "gemini-4-neon", thinking: "medium" }),
        catalog,
      ),
    ).toEqual({ valid: true });

    const bad = validateTargetAgainstCatalog(
      intelligenceToT3({ provider: "antigravity", model: "claude-opus-5-5", thinking: "xhigh" }),
      catalog,
    );
    expect(bad.valid).toBe(false);
  });
});

describe("IntelligenceModelRouter", () => {
  const testConfig = { server: "https://intel.test:8443", key: "test-host-key" };

  it.effect("suggests a frontier model and translates it cleanly via Effect service Layer", () => {
    const requests: Array<{ url: string; auth: string | null; body: unknown }> = [];
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      requests.push({
        url: String(input),
        auth: headers.get("Authorization"),
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return jsonResponse({
        suggestionId: "sug-neon-1",
        groupId: "grp-1",
        group: "Frontier Models",
        token: DEFAULT_FRONTIER_GROUP,
        eligible: true,
        host: "dev-host",
        provider: "antigravity",
        model: "gemini-4-neon",
        label: "Gemini Neon",
        thinking: "medium",
        login: "personal@example.com",
        launch: "--provider antigravity/gemini-4-neon --mode full-access --thinking medium",
        message: "antigravity/gemini-4-neon (medium) on dev-host. Suggestion sug-neon-1.",
      });
    };

    const layer = IntelligenceModelRouterLive({
      config: testConfig,
      fetch: mockFetch,
    });

    return Effect.gen(function* () {
      const router = yield* IntelligenceModelRouter;
      const result = yield* router.suggestModel({
        role: "coordinator",
        availableCatalog: makeFullCatalog(),
      });

      expect(result).toMatchObject({
        providerInstanceId: "antigravityIntelligence",
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "medium" }],
        intelligenceRoute: "antigravity/gemini-4-neon",
        suggestionId: "sug-neon-1",
        eligible: true,
        source: "intelligence",
        login: "personal@example.com",
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toEqual({
        url: "https://intel.test:8443/api/model-suggestions",
        auth: "Bearer test-host-key",
        body: { group: DEFAULT_FRONTIER_GROUP },
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("passes verifier cross-provider exclude and merges active cooling routes", () => {
    let now = 1_700_000_000_000;
    const bodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return jsonResponse({
        suggestionId: "sug-claude-1",
        groupId: "grp-1",
        group: "Frontier Models",
        token: DEFAULT_FRONTIER_GROUP,
        eligible: true,
        host: "dev-host",
        provider: "claude",
        model: "claude-opus-5-5",
        thinking: "medium",
        login: "work@example.com",
        message: "claude/claude-opus-5-5 (medium) on dev-host.",
      });
    };

    const router = makeIntelligenceModelRouter({
      config: testConfig,
      fetch: mockFetch,
      now: () => now,
      defaultCooldownMs: 60_000,
    });

    return Effect.gen(function* () {
      yield* router.markRouteCooling("antigravity/claude-opus-5-5");
      expect((yield* router.getCoolingRoutes()).map((c) => c.route)).toEqual([
        "antigravity/claude-opus-5-5",
      ]);

      const res = yield* router.suggestModel({
        role: "verifier",
        exclude: ["antigravity/gemini-4-neon"],
        availableCatalog: makeFullCatalog(),
      });

      expect(res.providerInstanceId).toBe("claudeIntelligence");
      expect(res.model).toBe("claude-opus-5-5");
      expect(bodies[0]?.["exclude"]).toEqual([
        "antigravity/gemini-4-neon",
        "antigravity/claude-opus-5-5",
      ]);

      // Advance clock past TTL; cooling route expires automatically.
      now += 61_000;
      expect(yield* router.getCoolingRoutes()).toEqual([]);

      yield* router.suggestModel({
        role: "verifier",
        exclude: ["antigravity/gemini-4-neon"],
        availableCatalog: makeFullCatalog(),
      });
      expect(bodies[1]?.["exclude"]).toEqual(["antigravity/gemini-4-neon"]);
    });
  });

  it.effect(
    "retries once with exclude when the first suggestion is absent from this host's T3 catalog",
    () => {
      const bodies: Array<Record<string, unknown>> = [];
      const mockFetch: typeof globalThis.fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        bodies.push(body);
        const excluded = Array.isArray(body["exclude"]) ? (body["exclude"] as string[]) : [];
        if (!excluded.includes("antigravity/gemini-4-neon")) {
          return jsonResponse({
            suggestionId: "sug-1",
            groupId: "grp-1",
            group: "Frontier Models",
            token: DEFAULT_FRONTIER_GROUP,
            eligible: true,
            provider: "antigravity",
            model: "gemini-4-neon",
            thinking: "medium",
            message: "antigravity/gemini-4-neon",
          });
        }
        return jsonResponse({
          suggestionId: "sug-2",
          groupId: "grp-1",
          group: "Frontier Models",
          token: DEFAULT_FRONTIER_GROUP,
          eligible: true,
          provider: "claude",
          model: "claude-opus-5-5",
          thinking: "medium",
          message: "claude/claude-opus-5-5",
        });
      };

      const router = makeIntelligenceModelRouter({
        config: testConfig,
        fetch: mockFetch,
      });

      // Simulate crobat where antigravityIntelligence is unavailable.
      const crobatCatalog = makeFullCatalog({ antigravityIntelligence: undefined });

      return Effect.gen(function* () {
        const res = yield* router.suggestModel({
          role: "worker",
          availableCatalog: crobatCatalog,
        });

        expect(bodies).toHaveLength(2);
        expect(bodies[1]?.["exclude"]).toEqual(["antigravity/gemini-4-neon"]);
        expect(res).toMatchObject({
          providerInstanceId: "claudeIntelligence",
          model: "claude-opus-5-5",
          options: [{ id: "effort", value: "medium" }],
          suggestionId: "sug-2",
          eligible: true,
          source: "intelligence",
        });
      });
    },
  );

  it.effect(
    "uses hybrid Codex SQL fallback when frontier_models_model returns HTTP 200 eligible=false",
    () => {
      const calls: string[] = [];
      const mockFetch: typeof globalThis.fetch = async (input) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith("/api/model-suggestions")) {
          return jsonResponse({
            suggestionId: "sug-none",
            groupId: "grp-1",
            group: "Frontier Models",
            token: DEFAULT_FRONTIER_GROUP,
            eligible: false,
            host: "dev-host",
            message: "No eligible model in frontier_models_model on dev-host.",
          });
        }
        if (url.endsWith("/api/sql")) {
          return jsonResponse({
            columns: [
              { name: "account", type: "text" },
              { name: "remaining_pct", type: "float8" },
              { name: "resets_at", type: "timestamptz" },
              { name: "last_observed", type: "timestamptz" },
              { name: "stale", type: "bool" },
            ],
            rows: [["work@example.com", 79, "2026-12-21T22:28:00Z", "2026-12-19T03:03:22Z", false]],
            rowCount: 1,
            truncated: false,
          });
        }
        return jsonResponse({ error: "unexpected" }, 500);
      };

      const router = makeIntelligenceModelRouter({
        config: testConfig,
        fetch: mockFetch,
      });

      return Effect.gen(function* () {
        const res = yield* router.suggestModel({
          role: "worker",
          availableCatalog: makeFullCatalog(),
        });
        expect(res).toMatchObject({
          providerInstanceId: "codexIntelligence",
          model: "gpt-6.3-astra",
          options: [{ id: "reasoningEffort", value: "medium" }],
          intelligenceRoute: "codex/gpt-6.3-astra",
          eligible: true,
          source: "intelligence_sql_codex",
          login: "work@example.com",
        });
        expect(calls).toEqual([
          "https://intel.test:8443/api/model-suggestions",
          "https://intel.test:8443/api/sql",
        ]);

        // When codex/gpt-6.3-astra is ALSO excluded, returns eligible=false cleanly.
        const exhausted = yield* router.suggestModel({
          role: "worker",
          exclude: ["codex/gpt-6.3-astra"],
          availableCatalog: makeFullCatalog(),
        });
        expect(exhausted).toMatchObject({
          eligible: false,
          providerInstanceId: null,
          model: null,
          suggestionId: "sug-none",
          source: "intelligence",
        });
      });
    },
  );

  it.effect(
    "routes monitor role via swarm_fast_model (cached 5m), else Codex fast SQL, else fast cache fallback",
    () => {
      let sqlCalls = 0;
      let fastGroupPresent = true;
      let codexAvailable = true;
      const mockFetch: typeof globalThis.fetch = async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (url.endsWith("/api/sql")) {
          sqlCalls += 1;
          const q = String(body["query"] ?? "");
          if (q.includes("FROM model_groups")) {
            return jsonResponse({
              columns: [{ name: "token", type: "text" }],
              rows: fastGroupPresent
                ? [[DEFAULT_FRONTIER_GROUP], [DEFAULT_FAST_GROUP]]
                : [[DEFAULT_FRONTIER_GROUP]],
              rowCount: fastGroupPresent ? 2 : 1,
              truncated: false,
            });
          }
          return jsonResponse({
            columns: [
              { name: "account", type: "text" },
              { name: "remaining_pct", type: "float8" },
              { name: "resets_at", type: "timestamptz" },
              { name: "last_observed", type: "timestamptz" },
              { name: "stale", type: "bool" },
            ],
            rows: codexAvailable
              ? [["work@example.com", 79, "2026-12-21T22:28:00Z", "2026-12-19T03:03:22Z", false]]
              : [],
            rowCount: codexAvailable ? 1 : 0,
            truncated: false,
          });
        }
        return jsonResponse({
          suggestionId: "sug-fast-1",
          groupId: "grp-fast",
          group: "Swarm Fast",
          token: DEFAULT_FAST_GROUP,
          eligible: true,
          provider: "claude",
          model: "claude-haiku-5-5",
          thinking: "medium",
          message: "claude/claude-haiku-5-5 (medium)",
        });
      };

      let now = 1_700_000_000_000;
      const router = makeIntelligenceModelRouter({
        config: testConfig,
        fetch: mockFetch,
        now: () => now,
        groupCacheTtlMs: 300_000,
      });

      return Effect.gen(function* () {
        // 1) swarm_fast_model present: uses /api/model-suggestions and caches group lookup.
        const r1 = yield* router.suggestModel({
          role: "monitor",
          availableCatalog: makeFullCatalog(),
        });
        expect(r1).toMatchObject({
          providerInstanceId: "claudeIntelligence",
          model: "claude-haiku-5-5",
          options: [{ id: "effort", value: "medium" }],
          source: "intelligence",
        });
        expect(sqlCalls).toBe(1);

        // Second monitor call within 5 min reuses cached model_groups (no new SQL query).
        const r2 = yield* router.suggestModel({
          role: "monitor",
          availableCatalog: makeFullCatalog(),
        });
        expect(r2.model).toBe("claude-haiku-5-5");
        expect(sqlCalls).toBe(1);

        // 2) Expire cache and simulate today's state where swarm_fast_model does not exist yet.
        now += 301_000;
        fastGroupPresent = false;
        const r3 = yield* router.suggestModel({
          role: "monitor",
          availableCatalog: makeFullCatalog(),
        });
        expect(r3).toMatchObject({
          providerInstanceId: "codexIntelligence",
          model: "gpt-6.2-sol",
          options: [{ id: "reasoningEffort", value: "low" }],
          source: "intelligence_sql_codex",
        });

        // 3) Codex unavailable too -> falls back to T3 cache fast model (claude-haiku-5-5).
        codexAvailable = false;
        const r4 = yield* router.suggestModel({
          role: "monitor",
          exclude: ["codex/gpt-6.2-sol"],
          availableCatalog: makeFullCatalog(),
        });
        expect(r4).toMatchObject({
          providerInstanceId: "claudeIntelligence",
          model: "claude-haiku-5-5",
          options: [{ id: "effort", value: "medium" }],
          source: "t3_cache_fallback",
        });
      });
    },
  );

  it.effect(
    "degrades gracefully on network errors, respecting cached Antigravity exhaustion and static fallback",
    () => {
      const failingFetch: typeof globalThis.fetch = async () => {
        throw new Error("ECONNREFUSED");
      };

      const router = makeIntelligenceModelRouter({
        config: testConfig,
        fetch: failingFetch,
      });

      // Antigravity gemini-5h is at 95% used -> should demote gemini-4-neon and pick claude-opus-5-5.
      const exhaustedAgyCatalog = makeFullCatalog({
        antigravityIntelligence: {
          ...makeFullCatalog().get("antigravityIntelligence")!,
          usageLimits: {
            windows: [{ id: "gemini-5h", usedPercent: 95 }],
          },
        },
      });

      return Effect.gen(function* () {
        const fromCache = yield* router.suggestModel({
          role: "worker",
          availableCatalog: exhaustedAgyCatalog,
        });
        expect(fromCache).toMatchObject({
          providerInstanceId: "claudeIntelligence",
          model: "claude-opus-5-5",
          options: [{ id: "effort", value: "medium" }],
          eligible: true,
          source: "t3_cache_fallback",
        });
        expect(fromCache.message).toContain("ECONNREFUSED");

        // Empty catalog -> static fallback
        const unconfigured = makeIntelligenceModelRouter({
          config: null,
          t3HomeDir: "/nonexistent/t3/home",
        });
        const fromStatic = yield* unconfigured.suggestModel({
          role: "coordinator",
          availableCatalog: new Map(),
        });
        expect(fromStatic).toMatchObject({
          providerInstanceId: "antigravityIntelligence",
          model: "gemini-4-neon",
          options: [{ id: "thought_level", value: "medium" }],
          eligible: true,
          source: "static_fallback",
        });
      });
    },
  );

  it.effect(
    "listCandidateStatus reads only POST /api/sql (never /api/model-suggestions) and translates flat IDs",
    () => {
      const endpoints: string[] = [];
      const mockFetch: typeof globalThis.fetch = async (input, init) => {
        const url = String(input);
        endpoints.push(url);
        const q = String(
          (JSON.parse(String(init?.body ?? "{}")) as { query?: string }).query ?? "",
        );
        if (q.includes("FROM model_groups")) {
          return jsonResponse({
            columns: [
              { name: "token", type: "text" },
              { name: "name", type: "text" },
            ],
            rows: [
              ["claude_opus_5_5_model", "Claude Opus 5.5"],
              ["frontier_models_model", "Frontier Models"],
            ],
            rowCount: 2,
            truncated: false,
          });
        }
        if (q.includes("FROM model_group_candidates")) {
          return jsonResponse({
            columns: [
              { name: "host", type: "text" },
              { name: "token", type: "text" },
              { name: "group_name", type: "text" },
              { name: "provider", type: "text" },
              { name: "model", type: "text" },
              { name: "thinking", type: "text" },
              { name: "login", type: "text" },
              { name: "remaining_pct", type: "float8" },
              { name: "expected_remaining_pct", type: "float8" },
              { name: "penalty", type: "float8" },
              { name: "score", type: "float8" },
              { name: "eligible", type: "bool" },
              { name: "reason", type: "text" },
              { name: "resets_at", type: "timestamptz" },
              { name: "last_observed", type: "timestamptz" },
            ],
            rows: [
              [
                "dev-host",
                "claude_opus_5_5_model",
                "Claude Opus 5.5",
                "antigravity",
                "claude-opus-5-5-medium",
                "",
                "personal@example.com",
                100,
                99.9,
                0,
                0.1,
                true,
                "",
                "2026-12-26T03:03:00Z",
                "2026-12-19T03:03:24Z",
              ],
            ],
            rowCount: 1,
            truncated: false,
          });
        }
        return jsonResponse({
          columns: [
            "provider",
            "account",
            "plan",
            "window_id",
            "remaining_pct",
            "resets_at",
            "last_observed",
            "stale",
          ],
          rows: [
            [
              "codex",
              "work@example.com",
              "pro",
              "7d",
              79,
              "2026-12-21T22:28:00Z",
              "2026-12-19T03:03:22Z",
              false,
            ],
          ],
          rowCount: 1,
          truncated: false,
        });
      };

      const router = makeIntelligenceModelRouter({
        config: testConfig,
        fetch: mockFetch,
      });

      return Effect.gen(function* () {
        yield* router.markRouteCooling("claude/claude-opus-5-5");
        const status = yield* router.listCandidateStatus({ host: "dev-host" });

        expect(endpoints.every((u) => u.endsWith("/api/sql"))).toBe(true);
        expect(status.source).toBe("intelligence_sql");
        expect(status.groups).toHaveLength(2);
        expect(status.candidates[0]?.t3Target).toEqual({
          providerInstanceId: "antigravityIntelligence",
          model: "claude-opus-5-5",
          options: [{ id: "thought_level", value: "medium" }],
          intelligenceRoute: "antigravity/claude-opus-5-5-medium",
        });
        expect(status.usagePools[0]).toMatchObject({
          provider: "codex",
          account: "work@example.com",
          remainingPct: 79,
        });
        expect(status.coolingRoutes.map((c) => c.route)).toEqual(["claude/claude-opus-5-5"]);
      });
    },
  );
});
