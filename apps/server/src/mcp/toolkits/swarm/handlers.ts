import { OrchestratorMcpFailure, type SwarmRequestError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as SwarmService from "../../../swarm/SwarmService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { SwarmToolkit } from "./tools.ts";

const mapSwarmError = (error: SwarmRequestError): OrchestratorMcpFailure => {
  switch (error.code) {
    case "thread_not_found":
      return new OrchestratorMcpFailure({ code: "thread_not_found", message: error.message });
    case "invalid_name":
    case "reserved_name":
    case "duplicate_member":
    case "member_not_found":
    case "swarm_not_found":
    case "not_in_swarm":
    case "permission_denied":
    case "cannot_kill_coordinator":
    case "member_killed":
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    default:
      return new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
  }
};

const requireField = <T>(value: T | undefined, name: string, action: string) =>
  value === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `t3_swarm(action="${action}") requires "${name}".`,
        }),
      )
    : Effect.succeed(value);

const handlers = {
  t3_swarm: McpToolAccess.either(
    (input) => input.action === "status" || input.action === "models" || input.action === "suggest",
    McpToolAccess.readsAsCaller((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "t3_swarm");
        const service = yield* SwarmService.SwarmService;
        if (input.action === "status") {
          const status = yield* service
            .getStatus(threadScope.thread.threadId)
            .pipe(Effect.mapError(mapSwarmError));
          return {
            action: input.action,
            swarmId: status.swarm.id,
            swarm: status.swarm,
            members: status.members,
            statusTable: status.statusTable,
          };
        }
        if (input.action === "models") {
          const models = yield* service.listModels().pipe(Effect.mapError(mapSwarmError));
          return {
            action: input.action,
            models: models as unknown as import("effect/Schema").Json,
          };
        }
        const suggestion = yield* service
          .suggestModels({
            role: input.role,
            group: input.group,
            exclude: input.exclude,
          })
          .pipe(Effect.mapError(mapSwarmError));
        return {
          action: input.action,
          suggestion,
        };
      }),
    ),
    McpToolAccess.actsAsCaller((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "t3_swarm");
        const service = yield* SwarmService.SwarmService;
        const callerThreadId = threadScope.thread.threadId;

        switch (input.action) {
          case "title": {
            const title = yield* requireField(input.title, "title", "title");
            const swarm = yield* service
              .setTitle(callerThreadId, title)
              .pipe(Effect.mapError(mapSwarmError));
            return { action: input.action, swarmId: swarm.id, swarm };
          }
          case "plan": {
            const swarm = yield* service
              .setPlan(callerThreadId, input.plan ?? null)
              .pipe(Effect.mapError(mapSwarmError));
            return { action: input.action, swarmId: swarm.id, swarm };
          }
          case "add": {
            const name = yield* requireField(input.name, "name", "add");
            const brief = yield* requireField(input.brief, "brief", "add");
            const result = yield* service
              .addMember(callerThreadId, {
                name,
                brief,
                role: input.role,
                providerInstanceId: input.providerInstanceId,
                model: input.model,
                options: input.options,
                group: input.group,
                exclude: input.exclude,
                workspace: input.workspace,
                fork: input.fork,
                n: input.n,
                tasks: input.tasks,
              })
              .pipe(Effect.mapError(mapSwarmError));
            return {
              action: input.action,
              swarmId: result.swarmId,
              members: result.members,
              briefSeqs: result.briefSeqs,
            };
          }
          case "model": {
            const updated = yield* service
              .switchModel(callerThreadId, {
                name: input.name,
                auto: input.auto,
                providerInstanceId: input.providerInstanceId,
                model: input.model,
                options: input.options,
                group: input.group,
                exclude: input.exclude,
                reason: input.reason,
              })
              .pipe(Effect.mapError(mapSwarmError));
            return {
              action: input.action,
              members: updated,
            };
          }
          case "kill": {
            const name = yield* requireField(input.name, "name", "kill");
            const member = yield* service
              .killMember(callerThreadId, name)
              .pipe(Effect.mapError(mapSwarmError));
            return {
              action: input.action,
              swarmId: member.swarmId,
              member,
            };
          }
          default:
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `Unsupported t3_swarm action "${input.action}".`,
            });
        }
      }),
    ),
  ),
  t3_board_post: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "t3_board_post");
      const service = yield* SwarmService.SwarmService;
      const message = yield* service
        .publishMessage(threadScope.thread.threadId, {
          text: input.text,
          channel: input.channel,
        })
        .pipe(Effect.mapError(mapSwarmError));
      return {
        status: "posted" as const,
        swarmId: message.swarmId,
        seq: message.seq,
        agent: message.agent,
        mentions: message.mentions,
        channel: message.channel,
        message,
      };
    }),
  ),
  t3_board_read: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "t3_board_read");
      const service = yield* SwarmService.SwarmService;
      return yield* service
        .readBoard(threadScope.thread.threadId, {
          since: input.since,
          limit: input.limit,
          seqs: input.seqs,
          status: input.status,
          channel: input.channel,
        })
        .pipe(Effect.mapError(mapSwarmError));
    }),
  ),
  t3_swarm_wait: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "t3_swarm_wait");
      const service = yield* SwarmService.SwarmService;
      return yield* service
        .waitForMessages(threadScope.thread.threadId, {
          since: input.since,
          mentionsOnly: input.mentionsOnly,
        })
        .pipe(Effect.mapError(mapSwarmError));
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof SwarmToolkit.tools>;

export const layer = McpToolAccess.toLayer(SwarmToolkit, handlers);
