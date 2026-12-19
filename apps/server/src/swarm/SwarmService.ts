import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  type ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  type SwarmId,
  type SwarmMember,
  type SwarmMemberRole,
  type SwarmMessage,
  type SwarmModelOption,
  type SwarmPlan,
  SwarmRequestError,
  type SwarmSnapshot,
  type SwarmStreamEvent,
  type SwarmSuggestModelsInput,
  type SwarmSuggestModelsResult,
  type SwarmSummary,
  type SwarmWorkspaceMode,
  ThreadId,
} from "@t3tools/contracts";
import { modelSelectionCommandType } from "@t3tools/shared/model";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as IntelligenceModelRouter from "./IntelligenceModelRouter.ts";
import { buildWorkerPrompt } from "./SwarmPrompts.ts";
import * as SwarmStore from "./SwarmStore.ts";

const ROSTER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/u;
const NUMBERED_SUFFIX_RE = /^([a-z0-9][a-z0-9_-]*)-(\d+)$/u;
const VERIFIER_NAME_RE = /(?:^|[-_])(verifier|review|reviewer)(?:$|[-_])/u;
const MONITOR_NAME_RE = /^monitor(?:-\d+)?$/u;
const DEFAULT_BOARD_READ_MAX_BYTES = 16_384;

const isSwarmRequestError = Schema.is(SwarmRequestError);

const failRequest = (code: string, message: string): SwarmRequestError =>
  new SwarmRequestError({ code, message });

const toRequestError =
  (code: string, fallbackMessage: string) =>
  (cause: unknown): SwarmRequestError => {
    if (isSwarmRequestError(cause)) return cause;
    const detail =
      cause instanceof Error
        ? cause.message
        : typeof cause === "object" && cause !== null && "message" in cause
          ? String((cause as { readonly message: unknown }).message)
          : undefined;
    return new SwarmRequestError({
      code,
      message: detail ? `${fallbackMessage}: ${detail}` : fallbackMessage,
    });
  };

/**
 * Strip fenced code blocks (``` / ~~~) and inline backtick spans before scanning for `@mentions`.
 * Prevents code snippets like `` `@setup` `` or `` ```\n@worker\n``` `` from triggering wakeups.
 */
function stripMarkdownCode(text: string): string {
  const withoutFences = text.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[ \t]*$/gmu, " ");
  let out = "";
  let index = 0;
  while (index < withoutFences.length) {
    if (withoutFences[index] === "`") {
      let tickCount = 1;
      while (index + tickCount < withoutFences.length && withoutFences[index + tickCount] === "`") {
        tickCount += 1;
      }
      const closeNeedle = "`".repeat(tickCount);
      const closeIndex = withoutFences.indexOf(closeNeedle, index + tickCount);
      if (closeIndex !== -1) {
        out += " ";
        index = closeIndex + tickCount;
        continue;
      }
      out += " ".repeat(tickCount);
      index += tickCount;
      continue;
    }
    out += withoutFences[index];
    index += 1;
  }
  return out;
}

/**
 * Extract unique lowercase `@name` and `@#channel` mentions from non-code text.
 * `@#ops` is stored as `#ops`; `@worker-1` as `worker-1`; `@all` as `all`.
 */
export function extractMentions(text: string): ReadonlyArray<string> {
  const cleaned = stripMarkdownCode(text);
  const pattern = /(?:^|[^a-zA-Z0-9._-])@(#?[a-zA-Z0-9][a-zA-Z0-9_-]{0,31})/gu;
  const found: Array<string> = [];
  const seen = new Set<string>();
  for (const match of cleaned.matchAll(pattern)) {
    const raw = match[1]?.toLowerCase();
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    found.push(raw);
  }
  return found;
}

/** True if `mentions` targets `memberName` (exact, `@all`, numbered `<prefix>` match, or `#channel`). */
export function mentionsMatchMember(
  mentions: ReadonlyArray<string>,
  memberName: string,
  channel = "default",
): boolean {
  const normalizedName = memberName.toLowerCase();
  const normalizedChannel = `#${channel.toLowerCase()}`;
  const groupMatch = NUMBERED_SUFFIX_RE.exec(normalizedName);
  const groupPrefix = groupMatch?.[1];
  for (const mention of mentions) {
    if (mention === "all") return true;
    if (mention === normalizedName) return true;
    if (groupPrefix !== undefined && mention === groupPrefix) return true;
    if (mention === normalizedChannel) return true;
  }
  return false;
}

function validateRosterName(name: string): SwarmRequestError | null {
  if (!ROSTER_NAME_RE.test(name)) {
    return failRequest(
      "invalid_name",
      `Invalid roster name "${name}". Must match ^[a-z0-9][a-z0-9_-]{0,23}$ (lowercase, up to 24 chars).`,
    );
  }
  if (
    name === "all" ||
    name === "user" ||
    name === "coordinator" ||
    name.startsWith("coordinator-")
  ) {
    return failRequest(
      "reserved_name",
      `Roster name "${name}" is reserved and cannot be used for a worker.`,
    );
  }
  return null;
}

function inferRoleFromName(name: string, explicitRole?: SwarmMemberRole): SwarmMemberRole {
  if (explicitRole !== undefined) return explicitRole;
  if (MONITOR_NAME_RE.test(name)) return "monitor";
  if (VERIFIER_NAME_RE.test(name)) return "verifier";
  return "worker";
}

function defaultSwarmTitle(title?: string, goalPrompt?: string): string {
  const explicit = title?.trim();
  if (explicit && explicit.length > 0) return explicit.slice(0, 120);
  const firstLine = goalPrompt?.trim().split(/\r?\n/u)[0]?.trim();
  if (firstLine && firstLine.length > 0) return firstLine.slice(0, 80);
  return "Swarm";
}

function serverProvidersToCatalog(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyMap<string, IntelligenceModelRouter.T3CatalogInstance> {
  const catalog = new Map<string, IntelligenceModelRouter.T3CatalogInstance>();
  for (const provider of providers) {
    catalog.set(provider.instanceId, {
      instanceId: provider.instanceId,
      driver: provider.driver,
      status: provider.status,
      models: provider.models.map((model) => {
        const descriptors = model.capabilities?.optionDescriptors;
        return {
          slug: model.slug,
          name: model.name,
          ...(descriptors === undefined
            ? {}
            : {
                optionDescriptors: descriptors.map((descriptor) => ({
                  id: descriptor.id,
                  ...(descriptor.type === "select"
                    ? { options: descriptor.options.map((opt) => ({ id: opt.id })) }
                    : {}),
                })),
              }),
        };
      }),
      ...(provider.usageLimits === undefined
        ? {}
        : {
            usageLimits: {
              windows: provider.usageLimits.windows.map((window) => ({
                id: window.id,
                ...(window.usedPercent === undefined ? {} : { usedPercent: window.usedPercent }),
              })),
            },
          }),
    });
  }
  return catalog;
}

function extractStringModelOptions(
  selection: ModelSelection | undefined,
): ReadonlyArray<SwarmModelOption> {
  if (!selection?.options) return [];
  const result: Array<SwarmModelOption> = [];
  for (const option of selection.options) {
    if (typeof option.value === "string") {
      result.push({ id: option.id, value: option.value });
    } else if (typeof option.value === "boolean") {
      result.push({ id: option.id, value: option.value ? "true" : "false" });
    }
  }
  return result;
}

export interface CreateOrEnsureSwarmInput {
  readonly coordinatorThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title?: string | undefined;
  readonly goalPrompt?: string | undefined;
}

export interface AddSwarmMemberInput {
  readonly name: string;
  readonly brief: string;
  readonly role?: SwarmMemberRole | undefined;
  readonly providerInstanceId?: string | undefined;
  readonly model?: string | undefined;
  readonly options?: ReadonlyArray<SwarmModelOption> | undefined;
  readonly group?: string | undefined;
  readonly exclude?: ReadonlyArray<string> | undefined;
  readonly workspace?: SwarmWorkspaceMode | undefined;
  readonly fork?: string | undefined;
  readonly n?: number | undefined;
  readonly tasks?: ReadonlyArray<string> | undefined;
}

export interface AddSwarmMemberResult {
  readonly swarmId: SwarmId;
  readonly members: ReadonlyArray<SwarmMember>;
  readonly briefSeqs: ReadonlyArray<number>;
}

export interface PublishSwarmMessageInput {
  readonly text: string;
  readonly channel?: string | undefined;
  readonly senderOverride?: string | undefined;
}

export interface ReadBoardInput {
  readonly since?: number | undefined;
  readonly limit?: number | undefined;
  readonly seqs?: ReadonlyArray<number> | undefined;
  readonly status?: boolean | undefined;
  readonly channel?: string | undefined;
  readonly maxBytes?: number | undefined;
}

export interface ReadBoardResult {
  readonly swarmId: SwarmId;
  readonly headSeq: number;
  readonly messages?: ReadonlyArray<SwarmMessage> | undefined;
  readonly statusTable?: string | undefined;
  readonly members?: ReadonlyArray<SwarmMember> | undefined;
  readonly truncated?: boolean | undefined;
  readonly nextSince?: number | undefined;
  readonly note?: string | undefined;
}

export interface WaitForMessagesInput {
  readonly since: number;
  readonly mentionsOnly?: boolean | undefined;
}

export interface WaitForMessagesResult {
  readonly status: "waiting" | "messages_available";
  readonly headSeq: number;
  readonly messages?: ReadonlyArray<SwarmMessage> | undefined;
  readonly message?: string | undefined;
  readonly note?: string | undefined;
}

export interface SwitchSwarmModelInput {
  readonly name?: string | undefined;
  readonly auto?: boolean | undefined;
  readonly providerInstanceId?: string | undefined;
  readonly model?: string | undefined;
  readonly options?: ReadonlyArray<SwarmModelOption> | undefined;
  readonly group?: string | undefined;
  readonly exclude?: ReadonlyArray<string> | undefined;
  readonly reason?: string | undefined;
}

export interface ListSwarmModelsResult {
  readonly intelligence: IntelligenceModelRouter.CandidateStatusReport;
  readonly providers: ReadonlyArray<{
    readonly instanceId: string;
    readonly driver: string;
    readonly status: string;
    readonly models: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
  }>;
}

export interface SwarmServiceShape {
  readonly start: () => Effect.Effect<void>;
  readonly createOrEnsureSwarm: (
    input: CreateOrEnsureSwarmInput,
  ) => Effect.Effect<SwarmSnapshot, SwarmRequestError>;
  readonly getSwarmSnapshot: (input: {
    readonly swarmId?: SwarmId | undefined;
    readonly threadId?: ThreadId | undefined;
  }) => Effect.Effect<SwarmSnapshot | null, SwarmRequestError>;
  readonly listSwarms: (
    projectId?: ProjectId,
  ) => Effect.Effect<ReadonlyArray<SwarmSummary>, SwarmRequestError>;
  readonly streamSwarm: (input: {
    readonly swarmId?: SwarmId | undefined;
    readonly threadId?: ThreadId | undefined;
  }) => Stream.Stream<SwarmStreamEvent, SwarmRequestError>;
  readonly setTitle: (
    callerThreadId: ThreadId,
    title: string,
  ) => Effect.Effect<SwarmSummary, SwarmRequestError>;
  readonly setPlan: (
    callerThreadId: ThreadId,
    plan: SwarmPlan | null,
  ) => Effect.Effect<SwarmSummary, SwarmRequestError>;
  readonly getStatus: (callerThreadId: ThreadId) => Effect.Effect<
    {
      readonly swarm: SwarmSummary;
      readonly members: ReadonlyArray<SwarmMember>;
      readonly statusTable: string;
    },
    SwarmRequestError
  >;
  readonly addMember: (
    callerThreadId: ThreadId,
    input: AddSwarmMemberInput,
  ) => Effect.Effect<AddSwarmMemberResult, SwarmRequestError>;
  readonly publishMessage: (
    callerThreadId: ThreadId,
    input: PublishSwarmMessageInput,
  ) => Effect.Effect<SwarmMessage, SwarmRequestError>;
  readonly publishMessageFromUi: (input: {
    readonly swarmId: SwarmId;
    readonly text: string;
    readonly channel?: string | undefined;
    readonly sender?: string | undefined;
  }) => Effect.Effect<SwarmMessage, SwarmRequestError>;
  readonly readBoard: (
    callerThreadId: ThreadId,
    input?: ReadBoardInput,
  ) => Effect.Effect<ReadBoardResult, SwarmRequestError>;
  readonly waitForMessages: (
    callerThreadId: ThreadId,
    input: WaitForMessagesInput,
  ) => Effect.Effect<WaitForMessagesResult, SwarmRequestError>;
  readonly switchModel: (
    callerThreadId: ThreadId,
    input: SwitchSwarmModelInput,
  ) => Effect.Effect<ReadonlyArray<SwarmMember>, SwarmRequestError>;
  readonly switchModelFromUi: (input: {
    readonly swarmId: SwarmId;
    readonly name: string;
    readonly auto?: boolean | undefined;
    readonly providerInstanceId?: string | undefined;
    readonly model?: string | undefined;
    readonly options?: ReadonlyArray<SwarmModelOption> | undefined;
    readonly exclude?: ReadonlyArray<string> | undefined;
  }) => Effect.Effect<SwarmMember, SwarmRequestError>;
  readonly killMember: (
    callerThreadId: ThreadId,
    name: string,
  ) => Effect.Effect<SwarmMember, SwarmRequestError>;
  readonly killMemberFromUi: (input: {
    readonly swarmId: SwarmId;
    readonly name: string;
  }) => Effect.Effect<SwarmMember, SwarmRequestError>;
  readonly listModels: () => Effect.Effect<ListSwarmModelsResult, SwarmRequestError>;
  readonly suggestModels: (
    input?: SwarmSuggestModelsInput,
  ) => Effect.Effect<SwarmSuggestModelsResult, SwarmRequestError>;
}

export class SwarmService extends Context.Service<SwarmService, SwarmServiceShape>()(
  "t3/swarm/SwarmService",
) {}

const make = Effect.gen(function* () {
  const store = yield* SwarmStore.SwarmStore;
  const router = yield* IntelligenceModelRouter.IntelligenceModelRouter;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  const gitDriver = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);
  const random = yield* SecureRandom.SecureRandom;

  const newCommandId = () => Effect.map(random.uuidV4(), (uuid) => CommandId.make(`swarm:${uuid}`));
  const newMessageId = () =>
    Effect.map(random.uuidV4(), (uuid) => MessageId.make(`swarm-msg:${uuid}`));

  const getAvailableCatalog = () =>
    Effect.map(providerRegistry.getProviders, serverProvidersToCatalog);

  const resolveSwarmId = Effect.fn("SwarmService.resolveSwarmId")(function* (input: {
    readonly swarmId?: SwarmId | undefined;
    readonly threadId?: ThreadId | undefined;
  }) {
    if (input.swarmId !== undefined) return input.swarmId;
    if (input.threadId === undefined) return null;
    const swarm = yield* store
      .getSwarmByThread(input.threadId)
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to look up swarm by thread")));
    return swarm?.id ?? null;
  });

  const syncCoordinatorShellIfMissing = Effect.fn("SwarmService.syncCoordinatorShellIfMissing")(
    function* (swarm: SwarmSummary, member: SwarmMember) {
      if (
        member.role !== "coordinator" ||
        (member.providerInstanceId !== null && member.model !== null)
      ) {
        return member;
      }
      const shell = yield* threadManagement
        .getThreadShell(member.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell === null) return member;
      const updated = yield* store
        .updateMember(swarm.id, member.name, {
          providerInstanceId: shell.modelSelection.instanceId,
          model: shell.modelSelection.model,
          modelOptions: extractStringModelOptions(shell.modelSelection),
          worktreePath: shell.worktreePath,
        })
        .pipe(Effect.orElseSucceed(() => null));
      return updated ?? member;
    },
  );

  const requireCallerMembership = Effect.fn("SwarmService.requireCallerMembership")(function* (
    callerThreadId: ThreadId,
  ) {
    const existingMember = yield* store
      .getMemberByThreadId(callerThreadId)
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to look up swarm member")));
    if (existingMember !== null) {
      const swarm = yield* store
        .getSwarm(existingMember.swarmId)
        .pipe(Effect.mapError(toRequestError("store_error", "Failed to load swarm")));
      if (swarm === null) {
        return yield* failRequest(
          "swarm_not_found",
          `Swarm '${existingMember.swarmId}' not found.`,
        );
      }
      const synced = yield* syncCoordinatorShellIfMissing(swarm, existingMember);
      return { swarm, member: synced };
    }
    const coordSwarm = yield* store
      .getSwarmByCoordinatorThread(callerThreadId)
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to look up coordinator swarm")));
    if (coordSwarm !== null) {
      const coordMember = yield* store
        .getMember(coordSwarm.id, "coordinator")
        .pipe(Effect.mapError(toRequestError("store_error", "Failed to load coordinator")));
      if (coordMember !== null) {
        const synced = yield* syncCoordinatorShellIfMissing(coordSwarm, coordMember);
        return { swarm: coordSwarm, member: synced };
      }
    }
    return yield* failRequest(
      "not_in_swarm",
      "This thread is not part of an active T3 swarm. Start one with /swarm or t3_swarm.",
    );
  });

  const createOrEnsureSwarm = Effect.fn("SwarmService.createOrEnsureSwarm")(function* (
    input: CreateOrEnsureSwarmInput,
  ) {
    const existing = yield* store
      .getSwarmByCoordinatorThread(input.coordinatorThreadId)
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to look up existing swarm")));
    if (existing !== null) {
      if (input.title && input.title.trim().length > 0 && input.title.trim() !== existing.title) {
        yield* store
          .updateSwarmTitle(existing.id, input.title.trim())
          .pipe(Effect.mapError(toRequestError("store_error", "Failed to update swarm title")));
      }
      const snapshot = yield* store
        .getSnapshot(existing.id)
        .pipe(Effect.mapError(toRequestError("store_error", "Failed to load swarm snapshot")));
      if (snapshot === null) {
        return yield* failRequest("swarm_not_found", `Swarm '${existing.id}' disappeared.`);
      }
      return snapshot;
    }

    const shell = yield* threadManagement
      .getThreadShell(input.coordinatorThreadId)
      .pipe(Effect.orElseSucceed(() => null));

    const swarm = yield* store
      .createSwarm({
        coordinatorThreadId: input.coordinatorThreadId,
        projectId: shell?.projectId ?? input.projectId,
        title: defaultSwarmTitle(input.title, input.goalPrompt),
      })
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to create swarm")));

    yield* store
      .upsertMember({
        swarmId: swarm.id,
        name: "coordinator",
        threadId: input.coordinatorThreadId,
        role: "coordinator",
        workspaceMode: "inherit",
        worktreePath: shell?.worktreePath ?? null,
        state: "working",
        wakeMode: "working",
        providerInstanceId: shell?.modelSelection.instanceId ?? null,
        model: shell?.modelSelection.model ?? null,
        modelOptions: extractStringModelOptions(shell?.modelSelection),
      })
      .pipe(
        Effect.mapError(toRequestError("store_error", "Failed to register coordinator member")),
      );

    const snapshot = yield* store
      .getSnapshot(swarm.id)
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to read new swarm snapshot")));
    if (snapshot === null) {
      return yield* failRequest("swarm_not_found", `Swarm '${swarm.id}' could not be loaded.`);
    }
    return snapshot;
  });

  const ensureCallerSwarm = (callerThreadId: ThreadId) =>
    requireCallerMembership(callerThreadId).pipe(
      Effect.catchIf(
        (error) => error.code === "not_in_swarm",
        () =>
          Effect.gen(function* () {
            const shell = yield* threadManagement
              .getThreadShell(callerThreadId)
              .pipe(Effect.mapError(toRequestError("thread_not_found", "Caller thread not found")));
            if (shell === null) {
              return yield* failRequest(
                "thread_not_found",
                `Thread '${callerThreadId}' not found.`,
              );
            }
            const snapshot = yield* createOrEnsureSwarm({
              coordinatorThreadId: callerThreadId,
              projectId: shell.projectId,
              title: shell.title,
            });
            const coordinator = snapshot.members.find((m) => m.name === "coordinator");
            if (coordinator === undefined) {
              return yield* failRequest("internal_error", "Failed to register coordinator member.");
            }
            return { swarm: snapshot.swarm, member: coordinator };
          }),
      ),
    );

  const wakeMemberWithText = Effect.fn("SwarmService.wakeMemberWithText")(function* (
    member: SwarmMember,
    projectId: ProjectId,
    senderThreadId: ThreadId | undefined,
    text: string,
  ) {
    const commandId = yield* newCommandId();
    const messageId = yield* newMessageId();
    yield* threadManagement
      .sendToThread({
        projectId,
        commandId,
        threadId: member.threadId,
        ...(senderThreadId === undefined ? {} : { senderThreadId }),
        messageId,
        text,
        attachments: [],
        mode: "auto",
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("SwarmService failed to wake member thread", {
            swarmId: member.swarmId,
            member: member.name,
            threadId: member.threadId,
            cause,
          }),
        ),
      );
  });

  const runWakeupRouter = Effect.fn("SwarmService.runWakeupRouter")(function* (
    swarm: SwarmSummary,
    message: SwarmMessage,
    senderThreadId: ThreadId | undefined,
  ) {
    const members = yield* store
      .listMembers(swarm.id)
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to list swarm members")));
    for (const member of members) {
      if (member.killed) continue;
      if (member.name === message.agent) continue;
      if (member.state !== "waiting" && member.state !== "stopped") continue;
      if (message.seq <= member.waitSince || message.seq <= member.lastNudgedSeq) continue;

      const shouldWake =
        member.wakeMode === "anything" ||
        mentionsMatchMember(message.mentions, member.name, message.channel);
      if (!shouldWake) continue;

      yield* store
        .updateMember(swarm.id, member.name, {
          lastNudgedSeq: message.seq,
          state: "working",
          wakeMode: "working",
        })
        .pipe(Effect.mapError(toRequestError("store_error", "Failed to update woken member")));

      const wakeupText = `[swarm] new board message #${message.seq} from @${message.agent} (you have read up to #${member.lastReadSeq}). Call t3_board_read({ since: ${member.lastReadSeq} }) to read unread messages.`;
      yield* wakeMemberWithText(member, swarm.projectId, senderThreadId, wakeupText);
    }
  });

  const buildStatusTable = Effect.fn("SwarmService.buildStatusTable")(function* (
    swarm: SwarmSummary,
    members: ReadonlyArray<SwarmMember>,
  ) {
    const recent = yield* store
      .readMessages({ swarmId: swarm.id, limit: 200 })
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to read recent messages")));
    const lastPostByAgent = new Map<string, number>();
    for (const msg of recent.messages) {
      const prev = lastPostByAgent.get(msg.agent) ?? 0;
      if (msg.seq > prev) lastPostByAgent.set(msg.agent, msg.seq);
    }
    const lines = [
      `head: #${swarm.headSeq}`,
      `| member | state | parked on | read | last post | model |`,
      `| --- | --- | --- | --- | --- | --- |`,
    ];
    for (const member of members) {
      const parkedOn =
        member.state === "waiting" ? `${member.wakeMode} > #${member.waitSince}` : member.state;
      const lastPost = lastPostByAgent.get(member.name);
      const modelLabel =
        member.providerInstanceId && member.model
          ? `${member.providerInstanceId}/${member.model}`
          : (member.model ?? "-");
      lines.push(
        `| ${member.name} | ${member.state} | ${parkedOn} | #${member.lastReadSeq} | ${lastPost === undefined ? "-" : `#${lastPost}`} | ${modelLabel} |`,
      );
    }
    return lines.join("\n");
  });

  const publishInternal = Effect.fn("SwarmService.publishInternal")(function* (
    swarm: SwarmSummary,
    senderName: string,
    senderThreadId: ThreadId | undefined,
    text: string,
    channel?: string,
  ) {
    const mentions = extractMentions(text);
    const message = yield* store
      .appendMessage({
        swarmId: swarm.id,
        agent: senderName,
        text,
        kind: "message",
        mentions,
        channel: channel ?? "default",
      })
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to append board message")));

    const senderMember = yield* store
      .getMember(swarm.id, senderName)
      .pipe(Effect.orElseSucceed(() => null));
    if (senderMember !== null && message.seq > senderMember.lastReadSeq) {
      yield* store
        .updateMember(swarm.id, senderName, { lastReadSeq: message.seq })
        .pipe(Effect.ignore);
    }

    yield* runWakeupRouter(swarm, message, senderThreadId);
    return message;
  });

  const publishMessage = Effect.fn("SwarmService.publishMessage")(function* (
    callerThreadId: ThreadId,
    input: PublishSwarmMessageInput,
  ) {
    const { swarm, member } = yield* requireCallerMembership(callerThreadId);
    if (member.killed) {
      return yield* failRequest("member_killed", `Member '${member.name}' has been killed.`);
    }
    const sender = input.senderOverride ?? member.name;
    return yield* publishInternal(swarm, sender, callerThreadId, input.text, input.channel);
  });

  const publishMessageFromUi = Effect.fn("SwarmService.publishMessageFromUi")(function* (input: {
    readonly swarmId: SwarmId;
    readonly text: string;
    readonly channel?: string | undefined;
    readonly sender?: string | undefined;
  }) {
    const swarm = yield* store
      .getSwarm(input.swarmId)
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to load swarm")));
    if (swarm === null) {
      return yield* failRequest("swarm_not_found", `Swarm '${input.swarmId}' not found.`);
    }
    return yield* publishInternal(
      swarm,
      input.sender?.trim() || "user",
      undefined,
      input.text,
      input.channel,
    );
  });

  const readBoard = Effect.fn("SwarmService.readBoard")(function* (
    callerThreadId: ThreadId,
    input: ReadBoardInput = {},
  ) {
    const { swarm, member } = yield* requireCallerMembership(callerThreadId);
    if (input.status === true) {
      const members = yield* store
        .listMembers(swarm.id)
        .pipe(Effect.mapError(toRequestError("store_error", "Failed to list swarm members")));
      const statusTable = yield* buildStatusTable(swarm, members);
      return {
        swarmId: swarm.id,
        headSeq: swarm.headSeq,
        members,
        statusTable,
      } satisfies ReadBoardResult;
    }

    const page = yield* store
      .readMessages({
        swarmId: swarm.id,
        since: input.since,
        limit: input.limit,
        seqs: input.seqs,
        channel: input.channel,
        maxBytes: input.maxBytes ?? DEFAULT_BOARD_READ_MAX_BYTES,
      })
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to read board messages")));

    const maxReturnedSeq = page.messages.reduce(
      (max, msg) => Math.max(max, msg.seq),
      member.lastReadSeq,
    );
    if (maxReturnedSeq > member.lastReadSeq) {
      yield* store
        .updateMember(swarm.id, member.name, { lastReadSeq: maxReturnedSeq })
        .pipe(Effect.ignore);
    }

    const totalRemaining =
      input.since !== undefined
        ? Math.max(page.messages.length, page.headSeq - input.since)
        : page.headSeq;
    const note = page.truncated
      ? `Only the oldest ${page.messages.length} of ${totalRemaining} messages fit in the output; read on with since=${page.nextSince}.`
      : undefined;

    return {
      swarmId: swarm.id,
      headSeq: page.headSeq,
      messages: page.messages,
      truncated: page.truncated,
      nextSince: page.nextSince,
      ...(note === undefined ? {} : { note }),
    } satisfies ReadBoardResult;
  });

  const waitForMessages = Effect.fn("SwarmService.waitForMessages")(function* (
    callerThreadId: ThreadId,
    input: WaitForMessagesInput,
  ) {
    const { swarm, member } = yield* requireCallerMembership(callerThreadId);
    if (member.killed) {
      return yield* failRequest("member_killed", `Member '${member.name}' has been killed.`);
    }
    const mentionsOnly = input.mentionsOnly ?? true;
    const since = Math.max(0, Math.floor(input.since));
    const page = yield* store
      .readMessages({
        swarmId: swarm.id,
        since,
        limit: 50,
        maxBytes: DEFAULT_BOARD_READ_MAX_BYTES,
      })
      .pipe(
        Effect.mapError(toRequestError("store_error", "Failed to check unread board messages")),
      );

    const matching = page.messages.filter(
      (msg) =>
        msg.agent !== member.name &&
        (!mentionsOnly || mentionsMatchMember(msg.mentions, member.name, msg.channel)),
    );

    if (matching.length > 0) {
      const maxMatchingSeq = matching.reduce(
        (max, msg) => Math.max(max, msg.seq),
        member.lastReadSeq,
      );
      yield* store
        .updateMember(swarm.id, member.name, {
          lastParkBlockedSeq: page.headSeq,
          lastReadSeq: Math.max(member.lastReadSeq, maxMatchingSeq),
        })
        .pipe(Effect.mapError(toRequestError("store_error", "Failed to update park block cursor")));
      return {
        status: "messages_available",
        headSeq: page.headSeq,
        messages: matching,
        note: "New matching messages arrived; read and act before waiting again.",
      } satisfies WaitForMessagesResult;
    }

    yield* store
      .updateMember(swarm.id, member.name, {
        state: "waiting",
        wakeMode: mentionsOnly ? "mentions" : "anything",
        waitSince: since,
        lastReadSeq: Math.max(member.lastReadSeq, since),
      })
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to park swarm member")));

    return {
      status: "waiting",
      headSeq: page.headSeq,
      message: `Parked until a ${mentionsOnly ? `message mentioning @${member.name} or @all` : "board message"} arrives after #${since}. End your turn now.`,
    } satisfies WaitForMessagesResult;
  });

  const resolveModelForRole = Effect.fn("SwarmService.resolveModelForRole")(function* (input: {
    readonly role: SwarmMemberRole;
    readonly explicitProviderInstanceId?: string | undefined;
    readonly explicitModel?: string | undefined;
    readonly explicitOptions?: ReadonlyArray<SwarmModelOption> | undefined;
    readonly group?: string | undefined;
    readonly exclude?: ReadonlyArray<string> | undefined;
    readonly fallbackModelSelection: ModelSelection;
    readonly existingMembers: ReadonlyArray<SwarmMember>;
  }) {
    if (
      input.explicitProviderInstanceId !== undefined &&
      input.explicitModel !== undefined &&
      input.explicitModel !== "auto"
    ) {
      const options = input.explicitOptions ?? [];
      const modelSelection: ModelSelection = {
        instanceId: ProviderInstanceId.make(input.explicitProviderInstanceId),
        model: input.explicitModel,
        ...(options.length === 0 ? {} : { options }),
      };
      return {
        modelSelection,
        modelOptions: options,
        intelligenceRoute: null as string | null,
        suggestionId: null as string | null,
      };
    }

    const availableCatalog = yield* getAvailableCatalog();
    let exclude = [...(input.exclude ?? [])];
    if (
      input.role === "verifier" &&
      input.exclude === undefined &&
      (input.explicitModel === undefined || input.explicitModel === "auto")
    ) {
      const authorRoutes = input.existingMembers
        .filter(
          (member) => !member.killed && member.role !== "verifier" && member.role !== "monitor",
        )
        .map((member) => member.intelligenceRoute)
        .filter((route): route is string => route !== null && route.length > 0);
      exclude = [...new Set([...exclude, ...authorRoutes])];
    }

    const suggestion = yield* router.suggestModel({
      role: input.role,
      group: input.group,
      exclude: exclude.length > 0 ? exclude : undefined,
      availableCatalog,
    });

    if (suggestion.providerInstanceId !== null && suggestion.model !== null) {
      const modelSelection: ModelSelection = {
        instanceId: ProviderInstanceId.make(suggestion.providerInstanceId),
        model: suggestion.model,
        ...(suggestion.options.length === 0 ? {} : { options: suggestion.options }),
      };
      return {
        modelSelection,
        modelOptions: suggestion.options,
        intelligenceRoute: suggestion.intelligenceRoute,
        suggestionId: suggestion.suggestionId,
      };
    }

    return {
      modelSelection: input.fallbackModelSelection,
      modelOptions: extractStringModelOptions(input.fallbackModelSelection),
      intelligenceRoute: null as string | null,
      suggestionId: null as string | null,
    };
  });

  const addMember = Effect.fn("SwarmService.addMember")(function* (
    callerThreadId: ThreadId,
    input: AddSwarmMemberInput,
  ) {
    const { swarm, member: caller } = yield* ensureCallerSwarm(callerThreadId);
    if (caller.killed) {
      return yield* failRequest("member_killed", `Member '${caller.name}' has been killed.`);
    }

    const slices: Array<{ readonly memberName: string; readonly brief: string }> = [];
    if (input.tasks !== undefined && input.tasks.length > 0) {
      for (let i = 0; i < input.tasks.length; i += 1) {
        const memberName = `${input.name}-${i + 1}`;
        const validationError = validateRosterName(memberName);
        if (validationError !== null) return yield* validationError;
        slices.push({
          memberName,
          brief: `${input.brief}\n\nAssigned slice:\n${input.tasks[i]!}`,
        });
      }
    } else if (input.n !== undefined && input.n > 1) {
      const count = Math.floor(input.n);
      for (let i = 1; i <= count; i += 1) {
        const memberName = `${input.name}-${i}`;
        const validationError = validateRosterName(memberName);
        if (validationError !== null) return yield* validationError;
        slices.push({ memberName, brief: input.brief });
      }
    } else {
      const validationError = validateRosterName(input.name);
      if (validationError !== null) return yield* validationError;
      slices.push({ memberName: input.name, brief: input.brief });
    }

    const existingMembers = yield* store
      .listMembers(swarm.id)
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to list swarm members")));

    for (const slice of slices) {
      const conflict = existingMembers.find((m) => m.name === slice.memberName && !m.killed);
      if (conflict !== undefined) {
        return yield* failRequest(
          "duplicate_member",
          `Active swarm member "${slice.memberName}" already exists.`,
        );
      }
    }

    const callerShell = yield* threadManagement
      .getThreadShell(callerThreadId)
      .pipe(Effect.mapError(toRequestError("thread_not_found", "Caller thread shell not found")));
    if (callerShell === null) {
      return yield* failRequest("thread_not_found", `Thread '${callerThreadId}' not found.`);
    }

    const coordShell =
      swarm.coordinatorThreadId === callerThreadId
        ? callerShell
        : yield* threadManagement
            .getThreadShell(swarm.coordinatorThreadId)
            .pipe(Effect.orElseSucceed(() => callerShell));

    const workspaceMode: SwarmWorkspaceMode = input.workspace ?? "inherit";
    const forkSourceMember =
      input.fork !== undefined
        ? existingMembers.find((m) => m.name === input.fork && !m.killed)
        : undefined;
    if (input.fork !== undefined && forkSourceMember === undefined) {
      return yield* failRequest(
        "member_not_found",
        `Fork source member "${input.fork}" not found.`,
      );
    }

    const createdMembers: Array<SwarmMember> = [];
    const briefSeqs: Array<number> = [];
    const swarmShortId = swarm.id.replace(/^swarm:/u, "").slice(0, 8);

    for (const slice of slices) {
      const role = inferRoleFromName(slice.memberName, input.role);
      const resolvedModel = yield* resolveModelForRole({
        role,
        explicitProviderInstanceId: input.providerInstanceId,
        explicitModel: input.model,
        explicitOptions: input.options,
        group: input.group,
        exclude: input.exclude,
        fallbackModelSelection: callerShell.modelSelection,
        existingMembers: [...existingMembers, ...createdMembers],
      });

      const briefMsg = yield* store
        .appendMessage({
          swarmId: swarm.id,
          agent: caller.name,
          text: `@${slice.memberName} ${slice.brief}`,
          kind: "brief",
          mentions: [slice.memberName],
        })
        .pipe(Effect.mapError(toRequestError("store_error", "Failed to post worker brief")));
      briefSeqs.push(briefMsg.seq);

      const workerTitle = `[swarm:${slice.memberName}] ${swarm.title}`;
      let workerThreadId: ThreadId | null = null;
      let workerWorktreePath: string | null = coordShell?.worktreePath ?? callerShell.worktreePath;

      if (forkSourceMember !== undefined) {
        const forkCommandId = yield* newCommandId();
        const forkedThreadId = ThreadId.make(`${forkCommandId}:fork`);
        const forkAttempt = yield* threadManagement
          .dispatch({
            type: "thread.fork",
            commandId: forkCommandId,
            sourceThreadId: forkSourceMember.threadId,
            targetThreadId: forkedThreadId,
            sourcePoint: { type: "latest_stable" },
            title: workerTitle,
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(Effect.option);
        if (Option.isSome(forkAttempt)) {
          workerThreadId = forkedThreadId;
          const forkedShell = yield* threadManagement
            .getThreadShell(forkedThreadId)
            .pipe(Effect.orElseSucceed(() => null));
          workerWorktreePath = forkedShell?.worktreePath ?? workerWorktreePath;
          if (
            forkedShell !== null &&
            (forkedShell.modelSelection.instanceId !== resolvedModel.modelSelection.instanceId ||
              forkedShell.modelSelection.model !== resolvedModel.modelSelection.model)
          ) {
            const switchCmdType = modelSelectionCommandType(
              forkedShell.providerInstanceId,
              resolvedModel.modelSelection,
            );
            yield* threadManagement
              .dispatch({
                type: switchCmdType,
                threadId: forkedThreadId,
                commandId: yield* newCommandId(),
                modelSelection: resolvedModel.modelSelection,
              })
              .pipe(Effect.ignore);
          }
          const workerPrompt = buildWorkerPrompt({
            swarmId: swarm.id,
            memberName: slice.memberName,
            role,
            parentMember: caller.name,
            workspaceMode,
            worktreePath: workerWorktreePath,
            briefSeq: briefMsg.seq,
            brief: slice.brief,
          });
          yield* threadManagement
            .sendToThread({
              projectId: swarm.projectId,
              commandId: yield* newCommandId(),
              threadId: forkedThreadId,
              senderThreadId: callerThreadId,
              messageId: yield* newMessageId(),
              text: workerPrompt,
              attachments: [],
              mode: "auto",
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(
              Effect.mapError(
                toRequestError(
                  "launch_failed",
                  `Failed to start forked worker "${slice.memberName}"`,
                ),
              ),
            );
        }
      }

      if (workerThreadId === null) {
        const workspaceStrategy: ThreadLaunchService.ThreadLaunchWorkspaceStrategy =
          workspaceMode === "inherit"
            ? workerWorktreePath !== null
              ? { type: "existing_worktree", worktreePath: workerWorktreePath }
              : { type: "root" }
            : {
                type: "worktree",
                baseRef: coordShell?.branch ?? callerShell.branch ?? "HEAD",
                branch: `swarm/${swarmShortId}/${slice.memberName}`,
                startFromOrigin: false,
              };

        const workerPrompt = buildWorkerPrompt({
          swarmId: swarm.id,
          memberName: slice.memberName,
          role,
          parentMember: caller.name,
          workspaceMode,
          worktreePath: workspaceMode === "inherit" ? workerWorktreePath : null,
          briefSeq: briefMsg.seq,
          brief: slice.brief,
        });

        const launched = yield* threadLaunch
          .launch({
            commandId: yield* newCommandId(),
            projectId: swarm.projectId,
            title: workerTitle,
            titleRenamed: true,
            modelSelection: resolvedModel.modelSelection,
            runtimeMode: callerShell.runtimeMode,
            interactionMode: callerShell.interactionMode,
            workspaceStrategy,
            initialMessage: {
              messageId: yield* newMessageId(),
              senderThreadId: callerThreadId,
              text: workerPrompt,
              attachments: [],
            },
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(
            Effect.mapError(
              toRequestError(
                "launch_failed",
                `Failed to launch swarm worker "${slice.memberName}"`,
              ),
            ),
          );

        workerThreadId = launched.threadId;
        workerWorktreePath = launched.projection.thread.worktreePath;
      }

      const member = yield* store
        .upsertMember({
          swarmId: swarm.id,
          name: slice.memberName,
          threadId: workerThreadId,
          role,
          parentMember: caller.name,
          workspaceMode,
          worktreePath: workerWorktreePath,
          state: "working",
          wakeMode: "working",
          waitSince: 0,
          lastReadSeq: briefMsg.seq,
          lastNudgedSeq: briefMsg.seq,
          lastParkBlockedSeq: 0,
          providerInstanceId: resolvedModel.modelSelection.instanceId,
          model: resolvedModel.modelSelection.model,
          modelOptions: resolvedModel.modelOptions,
          intelligenceRoute: resolvedModel.intelligenceRoute,
          suggestionId: resolvedModel.suggestionId,
          killed: false,
        })
        .pipe(Effect.mapError(toRequestError("store_error", "Failed to save swarm member")));

      createdMembers.push(member);
    }

    return {
      swarmId: swarm.id,
      members: createdMembers,
      briefSeqs,
    } satisfies AddSwarmMemberResult;
  });

  const switchOneMemberModel = Effect.fn("SwarmService.switchOneMemberModel")(function* (
    swarm: SwarmSummary,
    target: SwarmMember,
    input: {
      readonly auto?: boolean | undefined;
      readonly providerInstanceId?: string | undefined;
      readonly model?: string | undefined;
      readonly options?: ReadonlyArray<SwarmModelOption> | undefined;
      readonly group?: string | undefined;
      readonly exclude?: ReadonlyArray<string> | undefined;
      readonly reason?: string | undefined;
    },
    allMembers: ReadonlyArray<SwarmMember>,
  ) {
    if (target.killed) {
      return yield* failRequest("member_killed", `Member "${target.name}" has been killed.`);
    }
    const shell = yield* threadManagement
      .getThreadShell(target.threadId)
      .pipe(
        Effect.mapError(
          toRequestError("thread_not_found", `Thread for "${target.name}" not found`),
        ),
      );
    if (shell === null) {
      return yield* failRequest("thread_not_found", `Thread '${target.threadId}' not found.`);
    }

    const useAuto =
      input.auto === true ||
      input.providerInstanceId === undefined ||
      input.model === undefined ||
      input.model === "auto";

    let effectiveExclude = [...(input.exclude ?? [])];
    if (useAuto && target.intelligenceRoute !== null) {
      yield* router.markRouteCooling(target.intelligenceRoute);
      effectiveExclude = [...new Set([...effectiveExclude, target.intelligenceRoute])];
    }

    const resolved = yield* resolveModelForRole({
      role: target.role,
      explicitProviderInstanceId: useAuto ? undefined : input.providerInstanceId,
      explicitModel: useAuto ? undefined : input.model,
      explicitOptions: input.options,
      group: input.group,
      exclude: effectiveExclude,
      fallbackModelSelection: shell.modelSelection,
      existingMembers: allMembers,
    });

    const cmdType = modelSelectionCommandType(shell.providerInstanceId, resolved.modelSelection);
    yield* threadManagement
      .dispatch({
        type: cmdType,
        threadId: target.threadId,
        commandId: yield* newCommandId(),
        modelSelection: resolved.modelSelection,
      })
      .pipe(
        Effect.mapError(
          toRequestError("model_switch_failed", `Failed to switch model for "${target.name}"`),
        ),
      );

    const updated = yield* store
      .updateMember(swarm.id, target.name, {
        providerInstanceId: resolved.modelSelection.instanceId,
        model: resolved.modelSelection.model,
        modelOptions: resolved.modelOptions,
        intelligenceRoute: resolved.intelligenceRoute,
        suggestionId: resolved.suggestionId,
      })
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to persist switched model")));

    if (updated === null) {
      return yield* failRequest("member_not_found", `Member "${target.name}" not found.`);
    }

    if (target.state === "stopped" || (target.state === "waiting" && input.reason)) {
      const notice = `[swarm] Your model was switched to ${resolved.modelSelection.instanceId}/${resolved.modelSelection.model}${input.reason ? ` (${input.reason})` : ""}. Resume any unfinished work or call t3_board_read({ since: ${updated.lastReadSeq} }).`;
      yield* store
        .updateMember(swarm.id, target.name, { state: "working", wakeMode: "working" })
        .pipe(Effect.ignore);
      yield* wakeMemberWithText(updated, swarm.projectId, undefined, notice);
    }

    return updated;
  });

  const switchModel = Effect.fn("SwarmService.switchModel")(function* (
    callerThreadId: ThreadId,
    input: SwitchSwarmModelInput,
  ) {
    const { swarm, member: caller } = yield* requireCallerMembership(callerThreadId);
    const allMembers = yield* store
      .listMembers(swarm.id)
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to list swarm members")));
    const targetName = input.name ?? caller.name;

    let targets: ReadonlyArray<SwarmMember>;
    if (targetName === "all") {
      targets = allMembers.filter(
        (m) => !m.killed && (caller.role === "coordinator" || m.parentMember === caller.name),
      );
    } else {
      const exact = allMembers.find((m) => m.name === targetName && !m.killed);
      if (exact !== undefined) {
        targets = [exact];
      } else {
        targets = allMembers.filter(
          (m) => !m.killed && NUMBERED_SUFFIX_RE.exec(m.name)?.[1] === targetName,
        );
      }
    }

    if (targets.length === 0) {
      return yield* failRequest(
        "member_not_found",
        `No live swarm member matching "${targetName}".`,
      );
    }

    for (const target of targets) {
      const allowed =
        caller.role === "coordinator" ||
        target.name === caller.name ||
        target.parentMember === caller.name;
      if (!allowed) {
        return yield* failRequest(
          "permission_denied",
          `Member "${caller.name}" is not allowed to switch model for "${target.name}".`,
        );
      }
    }

    return yield* Effect.forEach(
      targets,
      (target) => switchOneMemberModel(swarm, target, input, allMembers),
      { concurrency: 1 },
    );
  });

  const switchModelFromUi = Effect.fn("SwarmService.switchModelFromUi")(function* (input: {
    readonly swarmId: SwarmId;
    readonly name: string;
    readonly auto?: boolean | undefined;
    readonly providerInstanceId?: string | undefined;
    readonly model?: string | undefined;
    readonly options?: ReadonlyArray<SwarmModelOption> | undefined;
    readonly exclude?: ReadonlyArray<string> | undefined;
  }) {
    const swarm = yield* store
      .getSwarm(input.swarmId)
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to load swarm")));
    if (swarm === null) {
      return yield* failRequest("swarm_not_found", `Swarm '${input.swarmId}' not found.`);
    }
    const allMembers = yield* store
      .listMembers(swarm.id)
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to list swarm members")));
    const target = allMembers.find((m) => m.name === input.name);
    if (target === undefined) {
      return yield* failRequest("member_not_found", `Swarm member "${input.name}" not found.`);
    }
    return yield* switchOneMemberModel(swarm, target, input, allMembers);
  });

  const killMemberInternal = Effect.fn("SwarmService.killMemberInternal")(function* (
    swarm: SwarmSummary,
    target: SwarmMember,
  ) {
    if (target.role === "coordinator" || target.name === "coordinator") {
      return yield* failRequest("cannot_kill_coordinator", "Cannot kill the swarm coordinator.");
    }

    yield* threadManagement
      .interruptThread({
        projectId: swarm.projectId,
        threadId: target.threadId,
        commandId: yield* newCommandId(),
        reason: "Killed from T3 Swarm",
      })
      .pipe(Effect.ignore);

    yield* threadManagement
      .stopDelegatedTasks({
        threadId: target.threadId,
        commandId: yield* newCommandId(),
        reason: "Killed from T3 Swarm",
      })
      .pipe(Effect.ignore);

    if (
      target.workspaceMode !== "inherit" &&
      target.worktreePath !== null &&
      Option.isSome(projects) &&
      Option.isSome(gitDriver)
    ) {
      const project = yield* projects.value
        .getById(swarm.projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(project) && target.worktreePath !== project.value.workspaceRoot) {
        yield* gitDriver.value
          .removeWorktree({
            cwd: project.value.workspaceRoot,
            path: target.worktreePath,
            force: true,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("SwarmService failed to remove worker worktree on kill", {
                swarmId: swarm.id,
                member: target.name,
                worktreePath: target.worktreePath,
                cause,
              }),
            ),
          );
      }
    }

    const killed = yield* store
      .updateMember(swarm.id, target.name, {
        killed: true,
        state: "killed",
        wakeMode: "working",
      })
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to mark swarm member killed")));
    if (killed === null) {
      return yield* failRequest("member_not_found", `Swarm member "${target.name}" not found.`);
    }
    return killed;
  });

  const killMember = Effect.fn("SwarmService.killMember")(function* (
    callerThreadId: ThreadId,
    name: string,
  ) {
    const { swarm, member: caller } = yield* requireCallerMembership(callerThreadId);
    const target = yield* store
      .getMember(swarm.id, name)
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to load swarm member")));
    if (target === null) {
      return yield* failRequest("member_not_found", `Swarm member "${name}" not found.`);
    }
    const allowed = caller.role === "coordinator" || target.parentMember === caller.name;
    if (!allowed) {
      return yield* failRequest(
        "permission_denied",
        `Member "${caller.name}" can only kill helpers it added.`,
      );
    }
    return yield* killMemberInternal(swarm, target);
  });

  const killMemberFromUi = Effect.fn("SwarmService.killMemberFromUi")(function* (input: {
    readonly swarmId: SwarmId;
    readonly name: string;
  }) {
    const swarm = yield* store
      .getSwarm(input.swarmId)
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to load swarm")));
    if (swarm === null) {
      return yield* failRequest("swarm_not_found", `Swarm '${input.swarmId}' not found.`);
    }
    const target = yield* store
      .getMember(swarm.id, input.name)
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to load swarm member")));
    if (target === null) {
      return yield* failRequest("member_not_found", `Swarm member "${input.name}" not found.`);
    }
    return yield* killMemberInternal(swarm, target);
  });

  const handleRunUpdatedEvent = Effect.fn("SwarmService.handleRunUpdatedEvent")(function* (
    event: OrchestrationV2DomainEvent,
  ) {
    if (event.type !== "run.updated") return;
    const status = event.payload.status;

    const rawMember = yield* store
      .getMemberByThreadId(event.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (rawMember === null || rawMember.killed) return;

    const swarm = yield* store.getSwarm(rawMember.swarmId).pipe(Effect.orElseSucceed(() => null));
    if (swarm === null) return;

    const member = yield* syncCoordinatorShellIfMissing(swarm, rawMember);
    if (!ThreadManagementService.isTerminalRunStatus(status)) return;

    if (status === "failed" || status === "cancelled" || status === "interrupted") {
      yield* store.updateMember(swarm.id, member.name, { state: "stopped" }).pipe(Effect.ignore);
      if (status === "failed" && member.intelligenceRoute !== null) {
        yield* Effect.logWarning(
          "Swarm member run ended unsuccessfully; marking Intelligence route cooling",
          {
            swarmId: swarm.id,
            member: member.name,
            route: member.intelligenceRoute,
            status,
          },
        );
        yield* router.markRouteCooling(member.intelligenceRoute);
      }
      return;
    }

    // status === "completed"
    const unreadSince = Math.max(member.lastReadSeq, member.lastNudgedSeq);
    const unreadPage = yield* store
      .readMessages({ swarmId: swarm.id, since: unreadSince, limit: 50 })
      .pipe(Effect.orElseSucceed(() => null));

    if (unreadPage !== null) {
      const wantsAll = member.wakeMode === "anything";
      const matching = unreadPage.messages.filter(
        (msg) =>
          msg.agent !== member.name &&
          (wantsAll || mentionsMatchMember(msg.mentions, member.name, msg.channel)),
      );
      if (matching.length > 0) {
        const latestSeq = matching[matching.length - 1]!.seq;
        yield* store
          .updateMember(swarm.id, member.name, {
            lastParkBlockedSeq: unreadPage.headSeq,
            lastNudgedSeq: latestSeq,
            state: "working",
            wakeMode: "working",
          })
          .pipe(Effect.ignore);
        yield* wakeMemberWithText(
          member,
          swarm.projectId,
          undefined,
          `[board] new messages arrived while you were working; call t3_board_read({ since: ${member.lastReadSeq} })`,
        );
        return;
      }
    }

    if (member.state === "working") {
      yield* store
        .updateMember(swarm.id, member.name, {
          state: "waiting",
          wakeMode: "mentions",
          waitSince: member.lastReadSeq,
        })
        .pipe(Effect.ignore);
    }
  });

  let observerFiber: Fiber.Fiber<void, never> | null = null;

  const start = Effect.fn("SwarmService.start")(function* () {
    if (observerFiber !== null) return;
    observerFiber = yield* threadManagement.streamDomainEvents.pipe(
      Stream.filter((event) => event.type === "run.updated"),
      Stream.runForEach((event) => handleRunUpdatedEvent(event)),
      Effect.catch((cause) =>
        Effect.logWarning("SwarmService observer stream terminated", { cause }),
      ),
      Effect.forkDetach,
    );
  });

  const listModels = Effect.fn("SwarmService.listModels")(function* () {
    const [intelligence, providers] = yield* Effect.all([
      router.listCandidateStatus(),
      providerRegistry.getProviders,
    ]);
    return {
      intelligence,
      providers: providers.map((provider) => ({
        instanceId: provider.instanceId,
        driver: provider.driver,
        status: provider.status,
        models: provider.models.map((model) => ({ slug: model.slug, name: model.name })),
      })),
    } satisfies ListSwarmModelsResult;
  });

  const suggestModels = Effect.fn("SwarmService.suggestModels")(function* (
    input: SwarmSuggestModelsInput = {},
  ) {
    const availableCatalog = yield* getAvailableCatalog();
    const result = yield* router.suggestModel({
      role: input.role,
      group: input.group,
      exclude: input.exclude,
      availableCatalog,
    });
    return {
      providerInstanceId: result.providerInstanceId,
      model: result.model,
      options: result.options,
      intelligenceRoute: result.intelligenceRoute,
      suggestionId: result.suggestionId,
      eligible: result.eligible,
      source: result.source,
      message: result.message,
    } satisfies SwarmSuggestModelsResult;
  });

  const getSwarmSnapshot = Effect.fn("SwarmService.getSwarmSnapshot")(function* (input: {
    readonly swarmId?: SwarmId | undefined;
    readonly threadId?: ThreadId | undefined;
  }) {
    const swarmId = yield* resolveSwarmId(input);
    if (swarmId === null) return null;
    const snapshot = yield* store
      .getSnapshot(swarmId)
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to load swarm snapshot")));
    if (snapshot === null) return null;
    const coord = snapshot.members.find((m) => m.role === "coordinator");
    if (coord !== undefined && (coord.providerInstanceId === null || coord.model === null)) {
      const synced = yield* syncCoordinatorShellIfMissing(snapshot.swarm, coord);
      if (synced !== coord) {
        return {
          ...snapshot,
          members: snapshot.members.map((m) => (m.name === synced.name ? synced : m)),
        };
      }
    }
    return snapshot;
  });

  const listSwarms = Effect.fn("SwarmService.listSwarms")(function* (projectId?: ProjectId) {
    return yield* store
      .listSwarms(projectId)
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to list swarms")));
  });

  const streamSwarm = (input: {
    readonly swarmId?: SwarmId | undefined;
    readonly threadId?: ThreadId | undefined;
  }): Stream.Stream<SwarmStreamEvent, SwarmRequestError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const swarmId = yield* resolveSwarmId(input);
        if (swarmId === null) {
          return Stream.fail(
            failRequest("swarm_not_found", "No swarm found for the given target."),
          );
        }
        return store
          .stream(swarmId)
          .pipe(Stream.mapError(toRequestError("store_error", "Swarm stream failed")));
      }),
    );

  const setTitle = Effect.fn("SwarmService.setTitle")(function* (
    callerThreadId: ThreadId,
    title: string,
  ) {
    const { swarm, member } = yield* ensureCallerSwarm(callerThreadId);
    if (member.role !== "coordinator") {
      return yield* failRequest("permission_denied", "Only the coordinator may rename the swarm.");
    }
    const updated = yield* store
      .updateSwarmTitle(swarm.id, title.trim())
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to update swarm title")));
    if (updated === null) {
      return yield* failRequest("swarm_not_found", `Swarm '${swarm.id}' not found.`);
    }
    return updated;
  });

  const setPlan = Effect.fn("SwarmService.setPlan")(function* (
    callerThreadId: ThreadId,
    plan: SwarmPlan | null,
  ) {
    const { swarm, member } = yield* ensureCallerSwarm(callerThreadId);
    if (member.role !== "coordinator") {
      return yield* failRequest(
        "permission_denied",
        "Only the coordinator may update the swarm plan.",
      );
    }
    const updated = yield* store
      .updateSwarmPlan(swarm.id, plan)
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to update swarm plan")));
    if (updated === null) {
      return yield* failRequest("swarm_not_found", `Swarm '${swarm.id}' not found.`);
    }
    return updated;
  });

  const getStatus = Effect.fn("SwarmService.getStatus")(function* (callerThreadId: ThreadId) {
    const { swarm } = yield* requireCallerMembership(callerThreadId);
    const members = yield* store
      .listMembers(swarm.id)
      .pipe(Effect.mapError(toRequestError("store_error", "Failed to list swarm members")));
    const statusTable = yield* buildStatusTable(swarm, members);
    return { swarm, members, statusTable };
  });

  return SwarmService.of({
    start,
    createOrEnsureSwarm,
    getSwarmSnapshot,
    listSwarms,
    streamSwarm,
    setTitle,
    setPlan,
    getStatus,
    addMember,
    publishMessage,
    publishMessageFromUi,
    readBoard,
    waitForMessages,
    switchModel,
    switchModelFromUi,
    killMember,
    killMemberFromUi,
    listModels,
    suggestModels,
  });
});

export const layer = Layer.effect(SwarmService, make);
