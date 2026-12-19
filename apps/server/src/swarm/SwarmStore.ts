import {
  ProjectId,
  SwarmId,
  type SwarmMember,
  type SwarmMemberRole,
  type SwarmMemberState,
  SwarmMessage,
  type SwarmMessageKind,
  SwarmModelOption,
  SwarmPlan,
  type SwarmSnapshot,
  type SwarmStreamEvent,
  type SwarmSummary,
  type SwarmWakeMode,
  type SwarmWorkspaceMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

export class SwarmStoreError extends Schema.TaggedError<SwarmStoreError>()("SwarmStoreError", {
  code: Schema.Literals(["not_found", "conflict", "database"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface CreateSwarmInput {
  readonly id?: SwarmId | undefined;
  readonly coordinatorThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly plan?: SwarmPlan | null | undefined;
}

export interface UpsertSwarmMemberInput {
  readonly swarmId: SwarmId;
  readonly name: string;
  readonly threadId: ThreadId;
  readonly role: SwarmMemberRole;
  readonly parentMember?: string | null | undefined;
  readonly workspaceMode?: SwarmWorkspaceMode | undefined;
  readonly worktreePath?: string | null | undefined;
  readonly state?: SwarmMemberState | undefined;
  readonly wakeMode?: SwarmWakeMode | undefined;
  readonly waitSince?: number | undefined;
  readonly lastReadSeq?: number | undefined;
  readonly lastNudgedSeq?: number | undefined;
  readonly lastParkBlockedSeq?: number | undefined;
  readonly providerInstanceId?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly modelOptions?: ReadonlyArray<SwarmModelOption> | undefined;
  readonly intelligenceRoute?: string | null | undefined;
  readonly suggestionId?: string | null | undefined;
  readonly killed?: boolean | undefined;
}

export interface UpdateSwarmMemberPatch {
  readonly role?: SwarmMemberRole | undefined;
  readonly parentMember?: string | null | undefined;
  readonly workspaceMode?: SwarmWorkspaceMode | undefined;
  readonly worktreePath?: string | null | undefined;
  readonly state?: SwarmMemberState | undefined;
  readonly wakeMode?: SwarmWakeMode | undefined;
  readonly waitSince?: number | undefined;
  readonly lastReadSeq?: number | undefined;
  readonly lastNudgedSeq?: number | undefined;
  readonly lastParkBlockedSeq?: number | undefined;
  readonly providerInstanceId?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly modelOptions?: ReadonlyArray<SwarmModelOption> | undefined;
  readonly intelligenceRoute?: string | null | undefined;
  readonly suggestionId?: string | null | undefined;
  readonly killed?: boolean | undefined;
}

export interface AppendSwarmMessageInput {
  readonly swarmId: SwarmId;
  readonly agent: string;
  readonly text: string;
  readonly kind?: SwarmMessageKind | undefined;
  readonly mentions?: ReadonlyArray<string> | undefined;
  readonly channel?: string | undefined;
  readonly requestId?: string | undefined;
}

export interface ReadSwarmMessagesInput {
  readonly swarmId: SwarmId;
  readonly since?: number | undefined;
  readonly limit?: number | undefined;
  readonly seqs?: ReadonlyArray<number> | undefined;
  readonly channel?: string | undefined;
  readonly maxBytes?: number | undefined;
}

export interface ReadSwarmMessagesResult {
  readonly messages: ReadonlyArray<SwarmMessage>;
  readonly headSeq: number;
  readonly truncated: boolean;
  readonly nextSince: number;
}

export interface SwarmStoreShape {
  readonly changes: PubSub.PubSub<SwarmStreamEvent>;
  readonly createSwarm: (input: CreateSwarmInput) => Effect.Effect<SwarmSummary, SwarmStoreError>;
  readonly getSwarm: (swarmId: SwarmId) => Effect.Effect<SwarmSummary | null, SwarmStoreError>;
  readonly getSwarmByCoordinatorThread: (
    threadId: ThreadId,
  ) => Effect.Effect<SwarmSummary | null, SwarmStoreError>;
  readonly getSwarmByThread: (
    threadId: ThreadId,
  ) => Effect.Effect<SwarmSummary | null, SwarmStoreError>;
  readonly listSwarms: (
    projectId?: ProjectId,
  ) => Effect.Effect<ReadonlyArray<SwarmSummary>, SwarmStoreError>;
  readonly updateSwarmTitle: (
    swarmId: SwarmId,
    title: string,
  ) => Effect.Effect<SwarmSummary | null, SwarmStoreError>;
  readonly updateSwarmPlan: (
    swarmId: SwarmId,
    plan: SwarmPlan | null,
  ) => Effect.Effect<SwarmSummary | null, SwarmStoreError>;
  readonly getSnapshot: (
    swarmId: SwarmId,
    options?: { readonly messageLimit?: number | undefined },
  ) => Effect.Effect<SwarmSnapshot | null, SwarmStoreError>;
  readonly upsertMember: (
    input: UpsertSwarmMemberInput,
  ) => Effect.Effect<SwarmMember, SwarmStoreError>;
  readonly getMember: (
    swarmId: SwarmId,
    name: string,
  ) => Effect.Effect<SwarmMember | null, SwarmStoreError>;
  readonly getMemberByThreadId: (
    threadId: ThreadId,
  ) => Effect.Effect<SwarmMember | null, SwarmStoreError>;
  readonly listMembers: (
    swarmId: SwarmId,
  ) => Effect.Effect<ReadonlyArray<SwarmMember>, SwarmStoreError>;
  readonly updateMember: (
    swarmId: SwarmId,
    name: string,
    patch: UpdateSwarmMemberPatch,
  ) => Effect.Effect<SwarmMember | null, SwarmStoreError>;
  readonly appendMessage: (
    input: AppendSwarmMessageInput,
  ) => Effect.Effect<SwarmMessage, SwarmStoreError>;
  readonly readMessages: (
    input: ReadSwarmMessagesInput,
  ) => Effect.Effect<ReadSwarmMessagesResult, SwarmStoreError>;
  readonly stream: (swarmId: SwarmId) => Stream.Stream<SwarmStreamEvent, SwarmStoreError>;
}

export class SwarmStore extends Context.Service<SwarmStore, SwarmStoreShape>()(
  "t3/swarm/SwarmStore",
) {}

interface SwarmRow {
  readonly id: string;
  readonly coordinator_thread_id: string;
  readonly project_id: string;
  readonly title: string;
  readonly plan_json: string | null;
  readonly head_seq: number | bigint;
  readonly created_at: string;
  readonly updated_at: string;
}

interface SwarmMemberRow {
  readonly swarm_id: string;
  readonly name: string;
  readonly thread_id: string;
  readonly role: SwarmMemberRole;
  readonly parent_member: string | null;
  readonly workspace_mode: SwarmWorkspaceMode;
  readonly worktree_path: string | null;
  readonly state: SwarmMemberState;
  readonly wake_mode: SwarmWakeMode;
  readonly wait_since: number | bigint;
  readonly last_read_seq: number | bigint;
  readonly last_nudged_seq: number | bigint;
  readonly last_park_blocked_seq: number | bigint;
  readonly provider_instance_id: string | null;
  readonly model: string | null;
  readonly model_options_json: string;
  readonly intelligence_route: string | null;
  readonly suggestion_id: string | null;
  readonly killed: number | bigint;
  readonly created_at: string;
  readonly updated_at: string;
}

interface SwarmMessageRow {
  readonly swarm_id: string;
  readonly seq: number | bigint;
  readonly agent: string;
  readonly text: string;
  readonly kind: SwarmMessageKind;
  readonly mentions_json: string;
  readonly channel: string;
  readonly request_id: string;
  readonly created_at: string;
}

const DEFAULT_READ_LIMIT = 20;
const DEFAULT_SNAPSHOT_MESSAGE_LIMIT = 200;
const DEFAULT_CHANNEL = "default";
const textEncoder = new TextEncoder();

const PlanJson = Schema.fromJsonString(SwarmPlan);
const ModelOptionsJson = Schema.fromJsonString(Schema.Array(SwarmModelOption));
const StringArrayJson = Schema.fromJsonString(Schema.Array(Schema.String));
const NumberArrayJson = Schema.fromJsonString(Schema.Array(Schema.Number));
const SwarmMessageJson = Schema.fromJsonString(SwarmMessage);

const encodePlanJson = Schema.encodeSync(PlanJson);
const decodePlanJson = Schema.decodeUnknownOption(PlanJson);
const encodeModelOptionsJson = Schema.encodeSync(ModelOptionsJson);
const decodeModelOptionsJson = Schema.decodeUnknownOption(ModelOptionsJson);
const encodeStringArrayJson = Schema.encodeSync(StringArrayJson);
const decodeStringArrayJson = Schema.decodeUnknownOption(StringArrayJson);
const encodeNumberArrayJson = Schema.encodeSync(NumberArrayJson);
const encodeMessageJson = Schema.encodeSync(SwarmMessageJson);
const isSwarmStoreError = Schema.is(SwarmStoreError);

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const toSwarmSummary = (row: SwarmRow): SwarmSummary => ({
  id: SwarmId.make(row.id),
  coordinatorThreadId: ThreadId.make(row.coordinator_thread_id),
  projectId: ProjectId.make(row.project_id),
  title: row.title,
  plan: row.plan_json === null ? null : Option.getOrElse(decodePlanJson(row.plan_json), () => null),
  headSeq: Number(row.head_seq),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const toSwarmMember = (row: SwarmMemberRow): SwarmMember => ({
  swarmId: SwarmId.make(row.swarm_id),
  name: row.name,
  threadId: ThreadId.make(row.thread_id),
  role: row.role,
  parentMember: row.parent_member,
  workspaceMode: row.workspace_mode,
  worktreePath: row.worktree_path,
  state: row.state,
  wakeMode: row.wake_mode,
  waitSince: Number(row.wait_since),
  lastReadSeq: Number(row.last_read_seq),
  lastNudgedSeq: Number(row.last_nudged_seq),
  lastParkBlockedSeq: Number(row.last_park_blocked_seq),
  providerInstanceId: row.provider_instance_id,
  model: row.model,
  modelOptions: Option.getOrElse(decodeModelOptionsJson(row.model_options_json), () => []),
  intelligenceRoute: row.intelligence_route,
  suggestionId: row.suggestion_id,
  killed: Number(row.killed) !== 0,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const toSwarmMessage = (row: SwarmMessageRow): SwarmMessage => ({
  swarmId: SwarmId.make(row.swarm_id),
  seq: Number(row.seq),
  agent: row.agent,
  text: row.text,
  kind: row.kind,
  mentions: Option.getOrElse(decodeStringArrayJson(row.mentions_json), () => []),
  channel: row.channel,
  requestId: row.request_id,
  createdAt: row.created_at,
});

const eventSwarmId = (event: SwarmStreamEvent): SwarmId => {
  switch (event.type) {
    case "snapshot":
      return event.snapshot.swarm.id;
    case "swarmUpdated":
      return event.swarm.id;
    case "memberUpdated":
      return event.member.swarmId;
    case "messagePosted":
      return event.message.swarmId;
  }
};

const dbError =
  (operation: string) =>
  (cause: unknown): SwarmStoreError =>
    isSwarmStoreError(cause)
      ? cause
      : new SwarmStoreError({
          code: "database",
          message: `SwarmStore.${operation} failed.`,
          cause,
        });

const encodedByteLength = (message: SwarmMessage): number =>
  textEncoder.encode(encodeMessageJson(message)).byteLength;

const applyByteBudget = (
  messages: ReadonlyArray<SwarmMessage>,
  maxBytes: number | undefined,
): { readonly kept: ReadonlyArray<SwarmMessage>; readonly clipped: boolean } => {
  if (maxBytes === undefined) {
    return { kept: messages, clipped: false };
  }
  const budget = Math.max(0, Math.floor(maxBytes));
  const kept: Array<SwarmMessage> = [];
  let used = 0;
  for (const message of messages) {
    const size = encodedByteLength(message);
    if (kept.length > 0 && used + size > budget) {
      return { kept, clipped: true };
    }
    kept.push(message);
    used += size;
  }
  return { kept, clipped: false };
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const changes = yield* PubSub.unbounded<SwarmStreamEvent>();

  const getSwarm = Effect.fn("SwarmStore.getSwarm")(
    function* (swarmId: SwarmId) {
      const rows = yield* sql<SwarmRow>`
        SELECT
          id, coordinator_thread_id, project_id, title, plan_json, head_seq, created_at, updated_at
        FROM swarms
        WHERE id = ${swarmId}
      `;
      const row = rows[0];
      return row === undefined ? null : toSwarmSummary(row);
    },
    Effect.mapError(dbError("getSwarm")),
  );

  const getSwarmByCoordinatorThread = Effect.fn("SwarmStore.getSwarmByCoordinatorThread")(
    function* (threadId: ThreadId) {
      const rows = yield* sql<SwarmRow>`
        SELECT
          id, coordinator_thread_id, project_id, title, plan_json, head_seq, created_at, updated_at
        FROM swarms
        WHERE coordinator_thread_id = ${threadId}
        ORDER BY updated_at DESC
        LIMIT 1
      `;
      const row = rows[0];
      return row === undefined ? null : toSwarmSummary(row);
    },
    Effect.mapError(dbError("getSwarmByCoordinatorThread")),
  );

  const getMember = Effect.fn("SwarmStore.getMember")(
    function* (swarmId: SwarmId, name: string) {
      const rows = yield* sql<SwarmMemberRow>`
        SELECT
          swarm_id, name, thread_id, role, parent_member, workspace_mode, worktree_path,
          state, wake_mode, wait_since, last_read_seq, last_nudged_seq, last_park_blocked_seq,
          provider_instance_id, model, model_options_json, intelligence_route, suggestion_id,
          killed, created_at, updated_at
        FROM swarm_members
        WHERE swarm_id = ${swarmId} AND name = ${name}
      `;
      const row = rows[0];
      return row === undefined ? null : toSwarmMember(row);
    },
    Effect.mapError(dbError("getMember")),
  );

  const getMemberByThreadId = Effect.fn("SwarmStore.getMemberByThreadId")(
    function* (threadId: ThreadId) {
      const rows = yield* sql<SwarmMemberRow>`
        SELECT
          swarm_id, name, thread_id, role, parent_member, workspace_mode, worktree_path,
          state, wake_mode, wait_since, last_read_seq, last_nudged_seq, last_park_blocked_seq,
          provider_instance_id, model, model_options_json, intelligence_route, suggestion_id,
          killed, created_at, updated_at
        FROM swarm_members
        WHERE thread_id = ${threadId}
      `;
      const row = rows[0];
      return row === undefined ? null : toSwarmMember(row);
    },
    Effect.mapError(dbError("getMemberByThreadId")),
  );

  const getSwarmByThread = Effect.fn("SwarmStore.getSwarmByThread")(function* (threadId: ThreadId) {
    const member = yield* getMemberByThreadId(threadId);
    if (member !== null) {
      return yield* getSwarm(member.swarmId);
    }
    return yield* getSwarmByCoordinatorThread(threadId);
  });

  const listSwarms = Effect.fn("SwarmStore.listSwarms")(
    function* (projectId?: ProjectId) {
      const rows =
        projectId === undefined
          ? yield* sql<SwarmRow>`
              SELECT
                id, coordinator_thread_id, project_id, title, plan_json, head_seq, created_at, updated_at
              FROM swarms
              ORDER BY updated_at DESC
            `
          : yield* sql<SwarmRow>`
              SELECT
                id, coordinator_thread_id, project_id, title, plan_json, head_seq, created_at, updated_at
              FROM swarms
              WHERE project_id = ${projectId}
              ORDER BY updated_at DESC
            `;
      return rows.map(toSwarmSummary);
    },
    Effect.mapError(dbError("listSwarms")),
  );

  const createSwarm = Effect.fn("SwarmStore.createSwarm")(
    function* (input: CreateSwarmInput) {
      const at = yield* nowIso;
      const id = input.id ?? SwarmId.make(`swarm:${yield* random.uuidV4()}`);
      const planJson =
        input.plan === undefined || input.plan === null ? null : encodePlanJson(input.plan);
      yield* sql`
        INSERT INTO swarms (
          id, coordinator_thread_id, project_id, title, plan_json, head_seq, created_at, updated_at
        ) VALUES (
          ${id}, ${input.coordinatorThreadId}, ${input.projectId}, ${input.title}, ${planJson}, 0, ${at}, ${at}
        )
      `;
      const swarm: SwarmSummary = {
        id,
        coordinatorThreadId: input.coordinatorThreadId,
        projectId: input.projectId,
        title: input.title,
        plan: input.plan ?? null,
        headSeq: 0,
        createdAt: at,
        updatedAt: at,
      };
      yield* PubSub.publish(changes, { type: "swarmUpdated", swarm });
      return swarm;
    },
    Effect.mapError(dbError("createSwarm")),
  );

  const updateSwarmTitle = Effect.fn("SwarmStore.updateSwarmTitle")(
    function* (swarmId: SwarmId, title: string) {
      const at = yield* nowIso;
      const rows = yield* sql<SwarmRow>`
        UPDATE swarms
        SET title = ${title}, updated_at = ${at}
        WHERE id = ${swarmId}
        RETURNING
          id, coordinator_thread_id, project_id, title, plan_json, head_seq, created_at, updated_at
      `;
      const row = rows[0];
      if (row === undefined) return null;
      const swarm = toSwarmSummary(row);
      yield* PubSub.publish(changes, { type: "swarmUpdated", swarm });
      return swarm;
    },
    Effect.mapError(dbError("updateSwarmTitle")),
  );

  const updateSwarmPlan = Effect.fn("SwarmStore.updateSwarmPlan")(
    function* (swarmId: SwarmId, plan: SwarmPlan | null) {
      const at = yield* nowIso;
      const planJson = plan === null ? null : encodePlanJson(plan);
      const rows = yield* sql<SwarmRow>`
        UPDATE swarms
        SET plan_json = ${planJson}, updated_at = ${at}
        WHERE id = ${swarmId}
        RETURNING
          id, coordinator_thread_id, project_id, title, plan_json, head_seq, created_at, updated_at
      `;
      const row = rows[0];
      if (row === undefined) return null;
      const swarm = toSwarmSummary(row);
      yield* PubSub.publish(changes, { type: "swarmUpdated", swarm });
      return swarm;
    },
    Effect.mapError(dbError("updateSwarmPlan")),
  );

  const listMembers = Effect.fn("SwarmStore.listMembers")(
    function* (swarmId: SwarmId) {
      const rows = yield* sql<SwarmMemberRow>`
        SELECT
          swarm_id, name, thread_id, role, parent_member, workspace_mode, worktree_path,
          state, wake_mode, wait_since, last_read_seq, last_nudged_seq, last_park_blocked_seq,
          provider_instance_id, model, model_options_json, intelligence_route, suggestion_id,
          killed, created_at, updated_at
        FROM swarm_members
        WHERE swarm_id = ${swarmId}
        ORDER BY created_at ASC, name ASC
      `;
      return rows.map(toSwarmMember);
    },
    Effect.mapError(dbError("listMembers")),
  );

  const upsertMember = Effect.fn("SwarmStore.upsertMember")(
    function* (input: UpsertSwarmMemberInput) {
      const at = yield* nowIso;
      const workspaceMode = input.workspaceMode ?? "inherit";
      const state = input.state ?? "working";
      const wakeMode = input.wakeMode ?? "working";
      const waitSince = input.waitSince ?? 0;
      const lastReadSeq = input.lastReadSeq ?? 0;
      const lastNudgedSeq = input.lastNudgedSeq ?? 0;
      const lastParkBlockedSeq = input.lastParkBlockedSeq ?? 0;
      const modelOptionsJson = encodeModelOptionsJson(input.modelOptions ?? []);
      const killedInt = input.killed === true ? 1 : 0;

      const rows = yield* sql<SwarmMemberRow>`
        INSERT INTO swarm_members (
          swarm_id, name, thread_id, role, parent_member, workspace_mode, worktree_path,
          state, wake_mode, wait_since, last_read_seq, last_nudged_seq, last_park_blocked_seq,
          provider_instance_id, model, model_options_json, intelligence_route, suggestion_id,
          killed, created_at, updated_at
        ) VALUES (
          ${input.swarmId},
          ${input.name},
          ${input.threadId},
          ${input.role},
          ${input.parentMember ?? null},
          ${workspaceMode},
          ${input.worktreePath ?? null},
          ${state},
          ${wakeMode},
          ${waitSince},
          ${lastReadSeq},
          ${lastNudgedSeq},
          ${lastParkBlockedSeq},
          ${input.providerInstanceId ?? null},
          ${input.model ?? null},
          ${modelOptionsJson},
          ${input.intelligenceRoute ?? null},
          ${input.suggestionId ?? null},
          ${killedInt},
          ${at},
          ${at}
        )
        ON CONFLICT (swarm_id, name) DO UPDATE SET
          thread_id = excluded.thread_id,
          role = excluded.role,
          parent_member = excluded.parent_member,
          workspace_mode = excluded.workspace_mode,
          worktree_path = excluded.worktree_path,
          state = excluded.state,
          wake_mode = excluded.wake_mode,
          wait_since = excluded.wait_since,
          last_read_seq = excluded.last_read_seq,
          last_nudged_seq = excluded.last_nudged_seq,
          last_park_blocked_seq = excluded.last_park_blocked_seq,
          provider_instance_id = excluded.provider_instance_id,
          model = excluded.model,
          model_options_json = excluded.model_options_json,
          intelligence_route = excluded.intelligence_route,
          suggestion_id = excluded.suggestion_id,
          killed = excluded.killed,
          updated_at = excluded.updated_at
        RETURNING
          swarm_id, name, thread_id, role, parent_member, workspace_mode, worktree_path,
          state, wake_mode, wait_since, last_read_seq, last_nudged_seq, last_park_blocked_seq,
          provider_instance_id, model, model_options_json, intelligence_route, suggestion_id,
          killed, created_at, updated_at
      `;

      const member = toSwarmMember(rows[0]!);
      yield* PubSub.publish(changes, { type: "memberUpdated", member });
      return member;
    },
    Effect.mapError(dbError("upsertMember")),
  );

  const updateMember = Effect.fn("SwarmStore.updateMember")(
    function* (swarmId: SwarmId, name: string, patch: UpdateSwarmMemberPatch) {
      const existing = yield* getMember(swarmId, name);
      if (existing === null) return null;
      const at = yield* nowIso;

      const nextRole = patch.role ?? existing.role;
      const nextParentMember =
        patch.parentMember === undefined ? existing.parentMember : patch.parentMember;
      const nextWorkspaceMode = patch.workspaceMode ?? existing.workspaceMode;
      const nextWorktreePath =
        patch.worktreePath === undefined ? existing.worktreePath : patch.worktreePath;
      const nextState = patch.state ?? existing.state;
      const nextWakeMode = patch.wakeMode ?? existing.wakeMode;
      const nextWaitSince = patch.waitSince ?? existing.waitSince;
      const nextLastReadSeq = patch.lastReadSeq ?? existing.lastReadSeq;
      const nextLastNudgedSeq = patch.lastNudgedSeq ?? existing.lastNudgedSeq;
      const nextLastParkBlockedSeq = patch.lastParkBlockedSeq ?? existing.lastParkBlockedSeq;
      const nextProviderInstanceId =
        patch.providerInstanceId === undefined
          ? existing.providerInstanceId
          : patch.providerInstanceId;
      const nextModel = patch.model === undefined ? existing.model : patch.model;
      const nextModelOptions = patch.modelOptions ?? existing.modelOptions;
      const nextIntelligenceRoute =
        patch.intelligenceRoute === undefined
          ? existing.intelligenceRoute
          : patch.intelligenceRoute;
      const nextSuggestionId =
        patch.suggestionId === undefined ? existing.suggestionId : patch.suggestionId;
      const nextKilled = patch.killed ?? existing.killed;

      const rows = yield* sql<SwarmMemberRow>`
        UPDATE swarm_members
        SET
          role = ${nextRole},
          parent_member = ${nextParentMember},
          workspace_mode = ${nextWorkspaceMode},
          worktree_path = ${nextWorktreePath},
          state = ${nextState},
          wake_mode = ${nextWakeMode},
          wait_since = ${nextWaitSince},
          last_read_seq = ${nextLastReadSeq},
          last_nudged_seq = ${nextLastNudgedSeq},
          last_park_blocked_seq = ${nextLastParkBlockedSeq},
          provider_instance_id = ${nextProviderInstanceId},
          model = ${nextModel},
          model_options_json = ${encodeModelOptionsJson(nextModelOptions)},
          intelligence_route = ${nextIntelligenceRoute},
          suggestion_id = ${nextSuggestionId},
          killed = ${nextKilled ? 1 : 0},
          updated_at = ${at}
        WHERE swarm_id = ${swarmId} AND name = ${name}
        RETURNING
          swarm_id, name, thread_id, role, parent_member, workspace_mode, worktree_path,
          state, wake_mode, wait_since, last_read_seq, last_nudged_seq, last_park_blocked_seq,
          provider_instance_id, model, model_options_json, intelligence_route, suggestion_id,
          killed, created_at, updated_at
      `;

      const row = rows[0];
      if (row === undefined) return null;
      const member = toSwarmMember(row);
      yield* PubSub.publish(changes, { type: "memberUpdated", member });
      return member;
    },
    Effect.mapError(dbError("updateMember")),
  );

  const appendMessage = Effect.fn("SwarmStore.appendMessage")(
    function* (input: AppendSwarmMessageInput) {
      const at = yield* nowIso;
      const kind = input.kind ?? "message";
      const mentions = input.mentions ?? [];
      const channel = input.channel ?? DEFAULT_CHANNEL;
      const requestId = input.requestId ?? (yield* random.uuidV4());

      const message = yield* sql.withTransaction(
        Effect.gen(function* () {
          const updatedSwarms = yield* sql<{ readonly head_seq: number | bigint }>`
            UPDATE swarms
            SET head_seq = head_seq + 1, updated_at = ${at}
            WHERE id = ${input.swarmId}
            RETURNING head_seq
          `;
          const headRow = updatedSwarms[0];
          if (headRow === undefined) {
            return yield* new SwarmStoreError({
              code: "not_found",
              message: `Swarm '${input.swarmId}' not found.`,
            });
          }
          const seq = Number(headRow.head_seq);
          const inserted = yield* sql<SwarmMessageRow>`
            INSERT INTO swarm_messages (
              swarm_id, seq, agent, text, kind, mentions_json, channel, request_id, created_at
            ) VALUES (
              ${input.swarmId},
              ${seq},
              ${input.agent},
              ${input.text},
              ${kind},
              ${encodeStringArrayJson(mentions)},
              ${channel},
              ${requestId},
              ${at}
            )
            RETURNING
              swarm_id, seq, agent, text, kind, mentions_json, channel, request_id, created_at
          `;
          return toSwarmMessage(inserted[0]!);
        }),
      );

      yield* PubSub.publish(changes, { type: "messagePosted", message });
      return message;
    },
    Effect.mapError(dbError("appendMessage")),
  );

  const readMessages = Effect.fn("SwarmStore.readMessages")(
    function* (input: ReadSwarmMessagesInput) {
      const swarm = yield* getSwarm(input.swarmId);
      if (swarm === null) {
        return yield* new SwarmStoreError({
          code: "not_found",
          message: `Swarm '${input.swarmId}' not found.`,
        });
      }
      const headSeq = swarm.headSeq;
      const limit = Math.max(1, Math.floor(input.limit ?? DEFAULT_READ_LIMIT));

      if (input.seqs !== undefined) {
        const uniqueSeqs = [...new Set(input.seqs.map((seq) => Math.floor(seq)))].toSorted(
          (left, right) => left - right,
        );
        if (uniqueSeqs.length === 0) {
          return { messages: [], headSeq, truncated: false, nextSince: 0 };
        }
        const seqsJson = encodeNumberArrayJson(uniqueSeqs);
        const rows =
          input.channel === undefined
            ? yield* sql<SwarmMessageRow>`
                SELECT
                  swarm_id, seq, agent, text, kind, mentions_json, channel, request_id, created_at
                FROM swarm_messages
                WHERE swarm_id = ${input.swarmId}
                  AND seq IN (SELECT value FROM json_each(${seqsJson}))
                ORDER BY seq ASC
              `
            : yield* sql<SwarmMessageRow>`
                SELECT
                  swarm_id, seq, agent, text, kind, mentions_json, channel, request_id, created_at
                FROM swarm_messages
                WHERE swarm_id = ${input.swarmId}
                  AND channel = ${input.channel}
                  AND seq IN (SELECT value FROM json_each(${seqsJson}))
                ORDER BY seq ASC
              `;
        const decoded = rows.map(toSwarmMessage);
        const { kept, clipped } = applyByteBudget(decoded, input.maxBytes);
        const lastSeq = kept[kept.length - 1]?.seq ?? 0;
        return {
          messages: kept,
          headSeq,
          truncated: clipped,
          nextSince: lastSeq,
        };
      }

      if (input.since !== undefined) {
        const since = Math.max(0, Math.floor(input.since));
        const fetchLimit = limit + 1;
        const rows =
          input.channel === undefined
            ? yield* sql<SwarmMessageRow>`
                SELECT
                  swarm_id, seq, agent, text, kind, mentions_json, channel, request_id, created_at
                FROM swarm_messages
                WHERE swarm_id = ${input.swarmId} AND seq > ${since}
                ORDER BY seq ASC
                LIMIT ${fetchLimit}
              `
            : yield* sql<SwarmMessageRow>`
                SELECT
                  swarm_id, seq, agent, text, kind, mentions_json, channel, request_id, created_at
                FROM swarm_messages
                WHERE swarm_id = ${input.swarmId} AND channel = ${input.channel} AND seq > ${since}
                ORDER BY seq ASC
                LIMIT ${fetchLimit}
              `;
        const hasMoreByLimit = rows.length > limit;
        const candidateMessages = (hasMoreByLimit ? rows.slice(0, limit) : rows).map(
          toSwarmMessage,
        );
        const { kept, clipped } = applyByteBudget(candidateMessages, input.maxBytes);
        const lastSeq = kept[kept.length - 1]?.seq ?? since;
        return {
          messages: kept,
          headSeq,
          truncated: hasMoreByLimit || clipped,
          nextSince: lastSeq,
        };
      }

      const fetchLimit = limit + 1;
      const rows =
        input.channel === undefined
          ? yield* sql<SwarmMessageRow>`
              SELECT
                swarm_id, seq, agent, text, kind, mentions_json, channel, request_id, created_at
              FROM swarm_messages
              WHERE swarm_id = ${input.swarmId}
              ORDER BY seq DESC
              LIMIT ${fetchLimit}
            `
          : yield* sql<SwarmMessageRow>`
              SELECT
                swarm_id, seq, agent, text, kind, mentions_json, channel, request_id, created_at
              FROM swarm_messages
              WHERE swarm_id = ${input.swarmId} AND channel = ${input.channel}
              ORDER BY seq DESC
              LIMIT ${fetchLimit}
            `;
      const hasOlderByLimit = rows.length > limit;
      const recentOldestFirst = (hasOlderByLimit ? rows.slice(0, limit) : rows)
        .toReversed()
        .map(toSwarmMessage);
      const { kept, clipped } = applyByteBudget(recentOldestFirst, input.maxBytes);
      const lastSeq = kept[kept.length - 1]?.seq ?? headSeq;
      return {
        messages: kept,
        headSeq,
        truncated: hasOlderByLimit || clipped,
        nextSince: lastSeq,
      };
    },
    Effect.mapError(dbError("readMessages")),
  );

  const getSnapshot = Effect.fn("SwarmStore.getSnapshot")(function* (
    swarmId: SwarmId,
    options?: { readonly messageLimit?: number | undefined },
  ) {
    const swarm = yield* getSwarm(swarmId);
    if (swarm === null) return null;
    const [members, messagePage] = yield* Effect.all([
      listMembers(swarmId),
      readMessages({
        swarmId,
        limit: options?.messageLimit ?? DEFAULT_SNAPSHOT_MESSAGE_LIMIT,
      }),
    ]);
    return {
      swarm,
      members,
      messages: messagePage.messages,
    } satisfies SwarmSnapshot;
  });

  const stream = (swarmId: SwarmId): Stream.Stream<SwarmStreamEvent, SwarmStoreError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        const snapshot = yield* getSnapshot(swarmId);
        if (snapshot === null) {
          return Stream.fail(
            new SwarmStoreError({
              code: "not_found",
              message: `Swarm '${swarmId}' not found.`,
            }),
          );
        }
        const initial: SwarmStreamEvent = { type: "snapshot", snapshot };
        const live = Stream.fromSubscription(subscription).pipe(
          Stream.filter((event) => eventSwarmId(event) === swarmId),
        );
        return Stream.concat(Stream.make(initial), live);
      }),
    );

  return SwarmStore.of({
    changes,
    createSwarm,
    getSwarm,
    getSwarmByCoordinatorThread,
    getSwarmByThread,
    listSwarms,
    updateSwarmTitle,
    updateSwarmPlan,
    getSnapshot,
    upsertMember,
    getMember,
    getMemberByThreadId,
    listMembers,
    updateMember,
    appendMessage,
    readMessages,
    stream,
  });
});

export const layer = Layer.effect(SwarmStore, make);
