import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  type ModelSelection,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import SwarmsMigration from "../persistence/Migrations/165_Swarms.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as IntelligenceModelRouter from "./IntelligenceModelRouter.ts";
import * as SwarmService from "./SwarmService.ts";
import * as SwarmStore from "./SwarmStore.ts";

interface MockEnvRecords {
  readonly launched: Array<ThreadLaunchService.ThreadLaunchInput>;
  readonly sentMessages: Array<{
    readonly threadId: ThreadId;
    readonly text: string;
    readonly mode?: string | undefined;
  }>;
  readonly dispatchedCommands: Array<{ readonly type: string; readonly threadId?: ThreadId }>;
  readonly interruptedThreads: Array<ThreadId>;
  readonly removedWorktrees: Array<string>;
  readonly suggestCalls: Array<IntelligenceModelRouter.SuggestModelInput>;
  readonly cooledRoutes: Array<string>;
}

const makeShell = (
  threadId: ThreadId,
  projectId: ProjectId,
  modelSelection: ModelSelection,
  worktreePath: string | null = "/repo/main",
): OrchestrationV2ThreadShell =>
  ({
    id: threadId,
    projectId,
    title: `Thread ${threadId}`,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath,
    lineage: {
      parentThreadId: null,
      relationshipToParent: "root",
      sideChat: false,
    },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    createdBy: "user",
    creationSource: "web",
  }) as unknown as OrchestrationV2ThreadShell;

const withSwarmHarness = <A, E>(
  use: (
    records: MockEnvRecords,
  ) => Effect.Effect<A, E, SwarmService.SwarmService | SwarmStore.SwarmStore>,
  options?: {
    readonly suggestImpl?: (
      input: IntelligenceModelRouter.SuggestModelInput | undefined,
      records: MockEnvRecords,
    ) => IntelligenceModelRouter.SuggestModelResult;
  },
) => {
  const projectId = ProjectId.make("project:swarm-test");
  const coordThreadId = ThreadId.make("thread:coord");
  const coordModel: ModelSelection = {
    instanceId: ProviderInstanceId.make("claudeIntelligence"),
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "medium" }],
  };

  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
    [coordThreadId, makeShell(coordThreadId, projectId, coordModel)],
  ]);

  const records: MockEnvRecords = {
    launched: [],
    sentMessages: [],
    dispatchedCommands: [],
    interruptedThreads: [],
    removedWorktrees: [],
    suggestCalls: [],
    cooledRoutes: [],
  };

  let launchCounter = 0;

  const mockThreadManagement = Layer.succeed(ThreadManagementService.ThreadManagementService, {
    getThreadShell: (threadId: ThreadId) => Effect.succeed(shells.get(threadId) ?? null),
    sendToThread: (input: {
      readonly threadId: ThreadId;
      readonly text: string;
      readonly mode?: string | undefined;
    }) =>
      Effect.sync(() => {
        records.sentMessages.push({
          threadId: input.threadId,
          text: input.text,
          mode: input.mode,
        });
        return {
          sequence: records.sentMessages.length,
          run: { id: `run:${records.sentMessages.length}` },
        };
      }),
    dispatch: (command: { readonly type: string; readonly threadId?: ThreadId }) =>
      Effect.sync(() => {
        records.dispatchedCommands.push(command);
        return { sequence: records.dispatchedCommands.length };
      }),
    interruptThread: (input: { readonly threadId: ThreadId }) =>
      Effect.sync(() => {
        records.interruptedThreads.push(input.threadId);
        return { interrupted: true };
      }),
    stopDelegatedTasks: () => Effect.void,
    streamDomainEvents: Stream.empty,
  } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

  const mockThreadLaunch = Layer.succeed(ThreadLaunchService.ThreadLaunchService, {
    launch: (input: ThreadLaunchService.ThreadLaunchInput) =>
      Effect.sync(() => {
        launchCounter += 1;
        records.launched.push(input);
        const threadId = input.threadId ?? ThreadId.make(`thread:worker-${launchCounter}`);
        const worktreePath =
          input.workspaceStrategy.type === "worktree"
            ? `/repo/.worktrees/worker-${launchCounter}`
            : input.workspaceStrategy.type === "existing_worktree"
              ? input.workspaceStrategy.worktreePath
              : null;
        const shell = makeShell(threadId, input.projectId, input.modelSelection, worktreePath);
        shells.set(threadId, shell);
        return {
          threadId,
          projection: { thread: shell } as unknown as OrchestrationV2ThreadProjection,
          resumed: false,
          sequence: launchCounter,
        };
      }),
  } as unknown as ThreadLaunchService.ThreadLaunchService["Service"]);

  const mockProviderRegistry = Layer.succeed(ProviderRegistry.ProviderRegistry, {
    getProviders: Effect.succeed([
      {
        instanceId: ProviderInstanceId.make("claudeIntelligence"),
        driver: "claudeAgent",
        status: "ready",
        models: [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5" }],
      },
      {
        instanceId: ProviderInstanceId.make("antigravityIntelligence"),
        driver: "antigravity",
        status: "ready",
        models: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon" }],
      },
      {
        instanceId: ProviderInstanceId.make("codexIntelligence"),
        driver: "codex",
        status: "ready",
        models: [{ slug: "gpt-6.2-sol", name: "GPT 6.2 Sol" }],
      },
    ]),
  } as unknown as ProviderRegistry.ProviderRegistry["Service"]);

  const mockRouter = Layer.succeed(
    IntelligenceModelRouter.IntelligenceModelRouter,
    IntelligenceModelRouter.IntelligenceModelRouter.of({
      suggestModel: (input) =>
        Effect.sync(() => {
          records.suggestCalls.push(input ?? {});
          if (options?.suggestImpl) {
            return options.suggestImpl(input, records);
          }
          const excluded = new Set(input?.exclude ?? []);
          if (input?.role === "monitor") {
            return {
              providerInstanceId: "codexIntelligence",
              model: "gpt-6.2-sol",
              options: [{ id: "reasoningEffort", value: "low" }],
              intelligenceRoute: "codex/gpt-6.2-sol",
              suggestionId: "sug-monitor",
              eligible: true,
              source: "intelligence_sql_codex",
              message: "selected monitor model",
            };
          }
          if (!excluded.has("antigravity/gemini-4-neon")) {
            return {
              providerInstanceId: "antigravityIntelligence",
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "medium" }],
              intelligenceRoute: "antigravity/gemini-4-neon",
              suggestionId: "sug-neon",
              eligible: true,
              source: "intelligence",
              message: "selected gemini-4-neon",
            };
          }
          return {
            providerInstanceId: "claudeIntelligence",
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "medium" }],
            intelligenceRoute: "claude/claude-opus-5-5",
            suggestionId: "sug-opus",
            eligible: true,
            source: "intelligence",
            message: "selected claude-opus-5-5",
          };
        }),
      listCandidateStatus: () =>
        Effect.succeed({
          host: "dev-host",
          groups: [{ token: "frontier_models_model", name: "Frontier Models" }],
          candidates: [],
          usagePools: [],
          coolingRoutes: records.cooledRoutes.map((route) => ({
            route,
            expiresAtMs: 1_800_000_060_000,
          })),
          source: "intelligence_sql",
        }),
      markRouteCooling: (route) =>
        Effect.sync(() => {
          records.cooledRoutes.push(route);
        }),
      clearRouteCooling: () => Effect.void,
      getCoolingRoutes: () => Effect.succeed([]),
    }),
  );

  const mockProjects = Layer.succeed(ProjectService.ProjectService, {
    getById: () => Effect.succeedSome({ workspaceRoot: "/repo/main" }),
  } as unknown as ProjectService.ProjectService["Service"]);

  const mockGit = Layer.succeed(GitVcsDriver.GitVcsDriver, {
    removeWorktree: (input: { readonly path: string }) =>
      Effect.sync(() => {
        records.removedWorktrees.push(input.path);
      }),
  } as unknown as GitVcsDriver.GitVcsDriver["Service"]);

  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrated = Layer.effectDiscard(SwarmsMigration);
  const storeLayer = SwarmStore.layer.pipe(
    Layer.provideMerge(migrated),
    Layer.provideMerge(Layer.merge(database, NodeCrypto.layerSecureRandom)),
  );
  const serviceLayer = SwarmService.layer.pipe(
    Layer.provideMerge(storeLayer),
    Layer.provide(
      Layer.mergeAll(
        mockRouter,
        mockThreadManagement,
        mockThreadLaunch,
        mockProviderRegistry,
        mockProjects,
        mockGit,
        NodeCrypto.layerSecureRandom,
      ),
    ),
  );

  return Effect.provide(use(records), serviceLayer);
};

it("parses @mentions while ignoring inline backticks and fenced code blocks", () => {
  const sample = [
    "Hey @builder and @#ops please check `@setup` and ``@fake-inline``.",
    "```ts",
    "// @inside-fence and @all should NOT match",
    "const s = '@also-ignored';",
    "```",
    "Also cc @verifier-1 and email foo@bar.com (not a mention).",
  ].join("\n");

  assert.deepEqual(SwarmService.extractMentions(sample), ["builder", "#ops", "verifier-1"]);
  assert.isTrue(SwarmService.mentionsMatchMember(["builder"], "builder"));
  assert.isTrue(SwarmService.mentionsMatchMember(["worker"], "worker-2"));
  assert.isTrue(SwarmService.mentionsMatchMember(["all"], "anyone"));
  assert.isTrue(SwarmService.mentionsMatchMember(["#ops"], "anyone", "ops"));
  assert.isFalse(SwarmService.mentionsMatchMember(["setup"], "setup-helper"));
});

it.effect(
  "addMember routes via Intelligence, excludes author routes for verifier, and enforces names",
  () =>
    withSwarmHarness((records) =>
      Effect.gen(function* () {
        const service = yield* SwarmService.SwarmService;
        const coordThread = ThreadId.make("thread:coord");
        const projectId = ProjectId.make("project:swarm-test");

        yield* service.createOrEnsureSwarm({
          coordinatorThreadId: coordThread,
          projectId,
          title: "Build Swarm",
        });

        const badName = yield* service
          .addMember(coordThread, { name: "coordinator", brief: "nope" })
          .pipe(Effect.flip);
        assert.equal(badName.code, "reserved_name");

        const workerRes = yield* service.addMember(coordThread, {
          name: "author",
          brief: "Implement feature",
          workspace: "share",
        });
        assert.equal(workerRes.members.length, 1);
        const author = workerRes.members[0]!;
        assert.equal(author.providerInstanceId, "antigravityIntelligence");
        assert.equal(author.model, "gemini-4-neon");
        assert.equal(author.intelligenceRoute, "antigravity/gemini-4-neon");
        assert.equal(author.workspaceMode, "share");
        assert.equal(records.launched[0]?.runtimeMode, "full-access");
        assert.include(records.launched[0]?.initialMessage?.text ?? "", "(isolated git worktree)");
        assert.notInclude(records.launched[0]?.initialMessage?.text ?? "", "(shared checkout)");

        // Verifier automatically excludes active author's route for cross-provider diversity
        const verifierRes = yield* service.addMember(coordThread, {
          name: "verifier",
          brief: "Review author's patch",
        });
        const verifier = verifierRes.members[0]!;
        assert.equal(verifier.role, "verifier");
        assert.deepEqual(records.suggestCalls[1]?.exclude, ["antigravity/gemini-4-neon"]);
        assert.equal(verifier.providerInstanceId, "claudeIntelligence");
        assert.equal(verifier.model, "claude-opus-5-5");

        // Monitor role gets routed with role: "monitor"
        const monitorRes = yield* service.addMember(coordThread, {
          name: "monitor",
          brief: "Watch for stalls",
        });
        assert.equal(monitorRes.members[0]?.role, "monitor");
        assert.equal(monitorRes.members[0]?.providerInstanceId, "codexIntelligence");
      }),
    ),
);

it.effect(
  "wakes waiting members on real mentions, never double-wakes working members, and blocks waitForMessages on unread mail",
  () =>
    withSwarmHarness((records) =>
      Effect.gen(function* () {
        const service = yield* SwarmService.SwarmService;
        const coordThread = ThreadId.make("thread:coord");

        yield* service.createOrEnsureSwarm({
          coordinatorThreadId: coordThread,
          projectId: ProjectId.make("project:swarm-test"),
          title: "Wakeup Test",
        });

        const added = yield* service.addMember(coordThread, {
          name: "worker",
          brief: "Task A",
          n: 2,
        });
        const w1 = added.members[0]!;
        const w2 = added.members[1]!;

        // Park worker-1 at seq=2 (waiting for mentions); leave worker-2 actively working
        const parkResult = yield* service.waitForMessages(w1.threadId, {
          since: 2,
          mentionsOnly: true,
        });
        assert.equal(parkResult.status, "waiting");

        // Mention inside backticks must NOT wake worker-1
        yield* service.publishMessage(coordThread, {
          text: "Note about `@worker-1` in code only",
        });
        assert.equal(records.sentMessages.length, 0);

        // Real mention of group prefix @worker wakes waiting worker-1, does NOT double-wake working worker-2
        const msg = yield* service.publishMessage(coordThread, {
          text: "@worker please sync on the interface",
        });
        assert.equal(records.sentMessages.length, 1);
        assert.equal(records.sentMessages[0]?.threadId, w1.threadId);
        assert.include(records.sentMessages[0]?.text ?? "", `#${msg.seq}`);

        // Worker-2 tries to park at since=2 while unread matching #4 exists -> blocked race-freely!
        const blocked = yield* service.waitForMessages(w2.threadId, {
          since: 2,
          mentionsOnly: true,
        });
        assert.equal(blocked.status, "messages_available");
        assert.equal(blocked.messages?.length, 1);
        assert.equal(blocked.messages?.[0]?.seq, msg.seq);
      }),
    ),
);

it.effect(
  "returns compact status table, byte-budget pagination note, auto model failover, and worktree cleanup on kill",
  () =>
    withSwarmHarness((records) =>
      Effect.gen(function* () {
        const service = yield* SwarmService.SwarmService;
        const coordThread = ThreadId.make("thread:coord");

        yield* service.createOrEnsureSwarm({
          coordinatorThreadId: coordThread,
          projectId: ProjectId.make("project:swarm-test"),
          title: "Lifecycle Test",
        });

        const added = yield* service.addMember(coordThread, {
          name: "builder",
          brief: "Write code",
          workspace: "share",
        });
        const builder = added.members[0]!;

        yield* service.publishMessage(builder.threadId, { text: "X".repeat(150) });
        yield* service.publishMessage(builder.threadId, { text: "Y".repeat(150) });

        const statusView = yield* service.readBoard(coordThread, { status: true });
        assert.include(statusView.statusTable ?? "", "head: #3");
        assert.include(statusView.statusTable ?? "", "| builder |");
        assert.include(statusView.statusTable ?? "", "antigravityIntelligence/gemini-4-neon");

        const tinyPage = yield* service.readBoard(coordThread, {
          since: 0,
          limit: 10,
          maxBytes: 350,
        });
        assert.equal(tinyPage.truncated, true);
        assert.include(tinyPage.note ?? "", "read on with since=");

        // Auto model switch cools previous route and switches thread via Intelligence
        const switched = yield* service.switchModel(coordThread, {
          name: "builder",
          auto: true,
        });
        assert.deepEqual(records.cooledRoutes, ["antigravity/gemini-4-neon"]);
        assert.equal(switched[0]?.providerInstanceId, "claudeIntelligence");
        assert.equal(switched[0]?.model, "claude-opus-5-5");
        assert.isTrue(records.dispatchedCommands.length >= 1);

        // Kill interrupts thread, removes owned worktree, and marks killed
        const killed = yield* service.killMember(coordThread, "builder");
        assert.equal(killed.killed, true);
        assert.equal(killed.state, "killed");
        assert.deepEqual(records.interruptedThreads, [builder.threadId]);
        assert.deepEqual(records.removedWorktrees, [builder.worktreePath!]);

        // Coordinator cannot be killed
        const killCoordErr = yield* service
          .killMember(coordThread, "coordinator")
          .pipe(Effect.flip);
        assert.equal(killCoordErr.code, "cannot_kill_coordinator");
      }),
    ),
);
