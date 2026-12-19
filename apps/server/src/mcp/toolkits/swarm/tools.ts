import {
  NonNegativeInt,
  OrchestratorMcpFailure,
  PositiveInt,
  SwarmId,
  SwarmMember,
  SwarmMemberRole,
  SwarmMessage,
  SwarmModelOption,
  SwarmPlan,
  SwarmSuggestModelsResult,
  SwarmSummary,
  SwarmWorkspaceMode,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SwarmService from "../../../swarm/SwarmService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  SwarmService.SwarmService,
];

const SwarmActionTool = Tool.make("t3_swarm", {
  description:
    "Manage a native T3 Code agent swarm. Actions: `title` (rename swarm), `plan` (set structured UI Overview goal/tasks/threads), `add` (spawn one or sharded workers; omit `model`/`providerInstanceId` or set `model: 'auto'` to route automatically via Intelligence across Claude, Codex, and Antigravity; `role: 'verifier'` auto-excludes author routes), `status` (roster table), `models` (read-only Intelligence quota & provider list), `suggest` (ask Intelligence for a model suggestion), `model` (switch a member's model, `auto: true` cools the old route and fails over via Intelligence), `kill` (permanently stop member and remove its owned worktree).",
  parameters: Schema.Struct({
    action: Schema.Literals([
      "title",
      "add",
      "status",
      "models",
      "suggest",
      "model",
      "kill",
      "plan",
    ]),
    title: Schema.optional(TrimmedNonEmptyString),
    plan: Schema.optional(Schema.NullOr(SwarmPlan)),
    name: Schema.optional(TrimmedNonEmptyString),
    brief: Schema.optional(TrimmedNonEmptyString),
    role: Schema.optional(SwarmMemberRole),
    providerInstanceId: Schema.optional(TrimmedNonEmptyString),
    model: Schema.optional(TrimmedNonEmptyString),
    options: Schema.optional(Schema.Array(SwarmModelOption)),
    group: Schema.optional(TrimmedNonEmptyString),
    exclude: Schema.optional(Schema.Array(Schema.String)),
    workspace: Schema.optional(SwarmWorkspaceMode),
    fork: Schema.optional(TrimmedNonEmptyString),
    n: Schema.optional(PositiveInt),
    tasks: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    auto: Schema.optional(Schema.Boolean),
    reason: Schema.optional(Schema.String),
  }),
  success: Schema.Struct({
    action: Schema.String,
    swarmId: Schema.optional(SwarmId),
    swarm: Schema.optional(SwarmSummary),
    members: Schema.optional(Schema.Array(SwarmMember)),
    member: Schema.optional(SwarmMember),
    briefSeqs: Schema.optional(Schema.Array(NonNegativeInt)),
    statusTable: Schema.optional(Schema.String),
    suggestion: Schema.optional(SwarmSuggestModelsResult),
    models: Schema.optional(Schema.Json),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Manage T3 Swarm")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BoardPostTool = Tool.make("t3_board_post", {
  description:
    "Post a message to the swarm's shared message board. Address another member with `@name` (or `@all` for swarm-wide updates) to wake sleeping members immediately. Code spans and fenced code blocks do not trigger mentions.",
  parameters: Schema.Struct({
    text: TrimmedNonEmptyString,
    channel: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({
    status: Schema.Literal("posted"),
    swarmId: SwarmId,
    seq: NonNegativeInt,
    agent: Schema.String,
    mentions: Schema.Array(Schema.String),
    channel: Schema.String,
    message: SwarmMessage,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Post to T3 Swarm board")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BoardReadTool = Tool.make("t3_board_read", {
  description:
    "Read messages from the swarm message board (oldest first) or inspect the compact roster table (`status: true`). Pass the highest `seq` you have already seen as `since` to read only newer messages, or `seqs` to fetch specific message numbers.",
  parameters: Schema.Struct({
    since: Schema.optional(NonNegativeInt),
    limit: Schema.optional(PositiveInt),
    seqs: Schema.optional(Schema.Array(PositiveInt)),
    status: Schema.optional(Schema.Boolean),
    channel: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({
    swarmId: SwarmId,
    headSeq: NonNegativeInt,
    messages: Schema.optional(Schema.Array(SwarmMessage)),
    statusTable: Schema.optional(Schema.String),
    members: Schema.optional(Schema.Array(SwarmMember)),
    truncated: Schema.optional(Schema.Boolean),
    nextSince: Schema.optional(NonNegativeInt),
    note: Schema.optional(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read T3 Swarm board")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SwarmWaitTool = Tool.make("t3_swarm_wait", {
  description:
    "Park at zero token cost until a matching message arrives on the swarm board after `since`. Pass the highest `seq` you have actually read as `since`. If matching unread messages already exist, returns them immediately without parking. Default `mentionsOnly: true` wakes only for `@<your-name>`, your group prefix, or `@all`.",
  parameters: Schema.Struct({
    since: NonNegativeInt,
    mentionsOnly: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    status: Schema.Literals(["waiting", "messages_available"]),
    headSeq: NonNegativeInt,
    messages: Schema.optional(Schema.Array(SwarmMessage)),
    message: Schema.optional(Schema.String),
    note: Schema.optional(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Wait for T3 Swarm board messages")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const SwarmToolkit = Toolkit.make(
  SwarmActionTool,
  BoardPostTool,
  BoardReadTool,
  SwarmWaitTool,
);
