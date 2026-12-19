import * as Schema from "effect/Schema";

import { NonNegativeInt, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const SwarmId = TrimmedNonEmptyString.pipe(Schema.brand("SwarmId"));
export type SwarmId = typeof SwarmId.Type;

export const SwarmMemberRole = Schema.Literals(["coordinator", "worker", "verifier", "monitor"]);
export type SwarmMemberRole = typeof SwarmMemberRole.Type;

export const SwarmMemberState = Schema.Literals(["working", "waiting", "stopped", "killed"]);
export type SwarmMemberState = typeof SwarmMemberState.Type;

export const SwarmWakeMode = Schema.Literals(["working", "mentions", "anything"]);
export type SwarmWakeMode = typeof SwarmWakeMode.Type;

export const SwarmWorkspaceMode = Schema.Literals(["inherit", "share", "branch"]);
export type SwarmWorkspaceMode = typeof SwarmWorkspaceMode.Type;

export const SwarmMessageKind = Schema.Literals(["message", "brief", "system"]);
export type SwarmMessageKind = typeof SwarmMessageKind.Type;

export const SwarmModelOption = Schema.Struct({
  id: Schema.String,
  value: Schema.String,
});
export type SwarmModelOption = typeof SwarmModelOption.Type;

export const SwarmPlanGoal = Schema.Struct({
  title: Schema.String,
  line: Schema.String,
});
export type SwarmPlanGoal = typeof SwarmPlanGoal.Type;

export const SwarmPlanThread = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  goal: Schema.String,
  tasks: Schema.Array(Schema.String),
});
export type SwarmPlanThread = typeof SwarmPlanThread.Type;

export const SwarmPlan = Schema.Struct({
  goal: SwarmPlanGoal,
  tasks: Schema.Record(Schema.String, Schema.String),
  threads: Schema.Array(SwarmPlanThread),
});
export type SwarmPlan = typeof SwarmPlan.Type;

export const SwarmMember = Schema.Struct({
  swarmId: SwarmId,
  name: TrimmedNonEmptyString,
  threadId: ThreadId,
  role: SwarmMemberRole,
  parentMember: Schema.NullOr(Schema.String),
  workspaceMode: SwarmWorkspaceMode,
  worktreePath: Schema.NullOr(Schema.String),
  state: SwarmMemberState,
  wakeMode: SwarmWakeMode,
  waitSince: NonNegativeInt,
  lastReadSeq: NonNegativeInt,
  lastNudgedSeq: NonNegativeInt,
  lastParkBlockedSeq: NonNegativeInt,
  providerInstanceId: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  modelOptions: Schema.Array(SwarmModelOption),
  intelligenceRoute: Schema.NullOr(Schema.String),
  suggestionId: Schema.NullOr(Schema.String),
  killed: Schema.Boolean,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type SwarmMember = typeof SwarmMember.Type;

export const SwarmMessage = Schema.Struct({
  swarmId: SwarmId,
  seq: NonNegativeInt,
  agent: Schema.String,
  text: Schema.String,
  kind: SwarmMessageKind,
  mentions: Schema.Array(Schema.String),
  channel: Schema.String,
  requestId: Schema.String,
  createdAt: Schema.String,
});
export type SwarmMessage = typeof SwarmMessage.Type;

export const SwarmSummary = Schema.Struct({
  id: SwarmId,
  coordinatorThreadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  plan: Schema.NullOr(SwarmPlan),
  headSeq: NonNegativeInt,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type SwarmSummary = typeof SwarmSummary.Type;

export const SwarmSnapshot = Schema.Struct({
  swarm: SwarmSummary,
  members: Schema.Array(SwarmMember),
  messages: Schema.Array(SwarmMessage),
});
export type SwarmSnapshot = typeof SwarmSnapshot.Type;

export const SwarmStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    snapshot: SwarmSnapshot,
  }),
  Schema.Struct({
    type: Schema.Literal("swarmUpdated"),
    swarm: SwarmSummary,
  }),
  Schema.Struct({
    type: Schema.Literal("memberUpdated"),
    member: SwarmMember,
  }),
  Schema.Struct({
    type: Schema.Literal("messagePosted"),
    message: SwarmMessage,
  }),
]);
export type SwarmStreamEvent = typeof SwarmStreamEvent.Type;

export class SwarmRequestError extends Schema.TaggedError<SwarmRequestError>()(
  "SwarmRequestError",
  {
    code: Schema.optional(Schema.String),
    message: Schema.String,
  },
) {}

export const SwarmGetInput = Schema.Struct({
  swarmId: Schema.optional(SwarmId),
  threadId: Schema.optional(ThreadId),
});
export type SwarmGetInput = typeof SwarmGetInput.Type;

export const SwarmGetResult = Schema.NullOr(SwarmSnapshot);
export type SwarmGetResult = typeof SwarmGetResult.Type;

export const SwarmListInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
});
export type SwarmListInput = typeof SwarmListInput.Type;

export const SwarmListResult = Schema.Struct({
  swarms: Schema.Array(SwarmSummary),
});
export type SwarmListResult = typeof SwarmListResult.Type;

export const SwarmCreateInput = Schema.Struct({
  coordinatorThreadId: ThreadId,
  projectId: ProjectId,
  title: Schema.optional(Schema.String),
  goalPrompt: Schema.optional(Schema.String),
});
export type SwarmCreateInput = typeof SwarmCreateInput.Type;

export const SwarmPostMessageInput = Schema.Struct({
  swarmId: SwarmId,
  text: TrimmedNonEmptyString,
  channel: Schema.optional(Schema.String),
  sender: Schema.optional(Schema.String),
});
export type SwarmPostMessageInput = typeof SwarmPostMessageInput.Type;

export const SwarmKillMemberInput = Schema.Struct({
  swarmId: SwarmId,
  name: TrimmedNonEmptyString,
});
export type SwarmKillMemberInput = typeof SwarmKillMemberInput.Type;

export const SwarmSwitchModelInput = Schema.Struct({
  swarmId: SwarmId,
  name: TrimmedNonEmptyString,
  auto: Schema.optional(Schema.Boolean),
  providerInstanceId: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  options: Schema.optional(Schema.Array(SwarmModelOption)),
  exclude: Schema.optional(Schema.Array(Schema.String)),
});
export type SwarmSwitchModelInput = typeof SwarmSwitchModelInput.Type;

export const SwarmSuggestModelsInput = Schema.Struct({
  role: Schema.optional(SwarmMemberRole),
  group: Schema.optional(Schema.String),
  exclude: Schema.optional(Schema.Array(Schema.String)),
});
export type SwarmSuggestModelsInput = typeof SwarmSuggestModelsInput.Type;

export const SwarmSuggestModelsResult = Schema.Struct({
  providerInstanceId: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  options: Schema.Array(SwarmModelOption),
  intelligenceRoute: Schema.NullOr(Schema.String),
  suggestionId: Schema.NullOr(Schema.String),
  eligible: Schema.Boolean,
  source: Schema.String,
  message: Schema.String,
});
export type SwarmSuggestModelsResult = typeof SwarmSuggestModelsResult.Type;

export const SwarmSubscribeInput = Schema.Struct({
  swarmId: Schema.optional(SwarmId),
  threadId: Schema.optional(ThreadId),
});
export type SwarmSubscribeInput = typeof SwarmSubscribeInput.Type;
