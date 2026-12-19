import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type ProjectId,
  type SwarmId,
  type SwarmMember,
  type SwarmMessage,
  type SwarmSnapshot,
  type SwarmStreamEvent,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentQuery } from "./query";
import { useAtomCommand } from "./use-atom-command";

function upsertSwarmMember(
  members: ReadonlyArray<SwarmMember>,
  nextMember: SwarmMember,
): ReadonlyArray<SwarmMember> {
  const existingIndex = members.findIndex((member) => member.name === nextMember.name);
  if (existingIndex === -1) {
    return [...members, nextMember];
  }
  return members.map((member, index) => (index === existingIndex ? nextMember : member));
}

function upsertSwarmMessage(
  messages: ReadonlyArray<SwarmMessage>,
  nextMessage: SwarmMessage,
): ReadonlyArray<SwarmMessage> {
  const existingIndex = messages.findIndex((message) => message.seq === nextMessage.seq);
  if (existingIndex !== -1) {
    return messages.map((message, index) => (index === existingIndex ? nextMessage : message));
  }
  const last = messages.at(-1);
  if (last === undefined || nextMessage.seq > last.seq) {
    return [...messages, nextMessage];
  }
  return [...messages, nextMessage].toSorted((left, right) => left.seq - right.seq);
}

/** Pure reducer folding live `subscribeSwarm` stream events into a `SwarmSnapshot`. */
export function applySwarmStreamEvent(
  current: SwarmSnapshot | null,
  event: SwarmStreamEvent,
): SwarmSnapshot | null {
  switch (event.type) {
    case "snapshot":
      return event.snapshot;
    case "swarmUpdated":
      if (current === null || current.swarm.id !== event.swarm.id) return current;
      return {
        ...current,
        swarm: event.swarm,
      };
    case "memberUpdated":
      if (current === null || current.swarm.id !== event.member.swarmId) return current;
      return {
        ...current,
        members: upsertSwarmMember(current.members, event.member),
      };
    case "messagePosted": {
      if (current === null || current.swarm.id !== event.message.swarmId) return current;
      const headSeq = Math.max(current.swarm.headSeq, event.message.seq);
      return {
        ...current,
        swarm:
          headSeq === current.swarm.headSeq
            ? current.swarm
            : {
                ...current.swarm,
                headSeq,
                updatedAt: event.message.createdAt,
              },
        messages: upsertSwarmMessage(current.messages, event.message),
      };
    }
  }
}

const swarmGetAtom = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:swarm:get",
  tag: WS_METHODS.swarmGet,
  staleTimeMs: 5_000,
});

const swarmListAtom = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:swarm:list",
  tag: WS_METHODS.swarmList,
  staleTimeMs: 10_000,
});

const swarmStreamAtom = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:swarm:stream",
  tag: WS_METHODS.subscribeSwarm,
  idleTtlMs: 0,
  transform: (events) =>
    events.pipe(
      Stream.scan(() => null as SwarmSnapshot | null, applySwarmStreamEvent),
      Stream.filter((snapshot): snapshot is SwarmSnapshot => snapshot !== null),
    ),
});

const IDLE_SWARM_STREAM_ATOM: Atom.Atom<AsyncResult.AsyncResult<SwarmSnapshot, never>> = Atom.make<
  AsyncResult.AsyncResult<SwarmSnapshot, never>
>(AsyncResult.initial()).pipe(Atom.withLabel("environment-data:swarm:stream:idle"));

const swarmEnvironment = {
  get: swarmGetAtom,
  list: swarmListAtom,
  stream: swarmStreamAtom,
  create: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:swarm:create",
    tag: WS_METHODS.swarmCreate,
    onSuccess: ({ environmentId, input }, registry) =>
      Effect.sync(() => {
        registry.refresh(
          swarmGetAtom({ environmentId, input: { threadId: input.coordinatorThreadId } }),
        );
        registry.refresh(swarmListAtom({ environmentId, input: { projectId: input.projectId } }));
      }),
  }),
  sendBoardMessage: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:swarm:post-message",
    tag: WS_METHODS.swarmPostMessage,
  }),
  killMember: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:swarm:kill-member",
    tag: WS_METHODS.swarmKillMember,
  }),
  switchModel: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:swarm:switch-model",
    tag: WS_METHODS.swarmSwitchModel,
  }),
  suggestModels: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:swarm:suggest-models",
    tag: WS_METHODS.swarmSuggestModels,
  }),
};

/**
 * Lightweight lookup of a thread's swarm (works on coordinator or any worker thread)
 * without opening a streaming subscription when the thread has no swarm.
 */
export function useThreadSwarmSummary(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): {
  readonly snapshot: SwarmSnapshot | null;
  readonly isPending: boolean;
  readonly error: string | null;
  readonly refresh: () => void;
} {
  const query = useEnvironmentQuery(
    environmentId !== null && threadId !== null
      ? swarmEnvironment.get({ environmentId, input: { threadId } })
      : null,
  );
  return {
    snapshot: query.data ?? null,
    isPending: query.isPending,
    error: query.error,
    refresh: query.refresh,
  };
}

/**
 * Subscribes live to the swarm associated with `threadId` (whether coordinator or worker thread)
 * or an explicit `swarmId`. Falls back to the initial `swarm.get` snapshot while the stream connects.
 */
export function useThreadSwarm(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
  swarmId: SwarmId | null = null,
): {
  readonly snapshot: SwarmSnapshot | null;
  readonly isPending: boolean;
  readonly error: string | null;
  readonly refresh: () => void;
} {
  const discovery = useEnvironmentQuery(
    environmentId !== null && swarmId === null && threadId !== null
      ? swarmEnvironment.get({ environmentId, input: { threadId } })
      : null,
  );
  const resolvedSwarmId = swarmId ?? discovery.data?.swarm.id ?? null;
  const streamResult = useAtomValue(
    environmentId !== null && resolvedSwarmId !== null
      ? swarmEnvironment.stream({ environmentId, input: { swarmId: resolvedSwarmId } })
      : IDLE_SWARM_STREAM_ATOM,
  );
  const streamedSnapshot = AsyncResult.isSuccess(streamResult) ? streamResult.value : null;
  const snapshot = streamedSnapshot ?? discovery.data ?? null;
  const isPending =
    snapshot === null &&
    (discovery.isPending || (resolvedSwarmId !== null && streamResult.waiting));

  return {
    snapshot,
    isPending,
    error: discovery.error,
    refresh: discovery.refresh,
  };
}

/** Action helpers for creating swarms, posting user steering messages, killing members, and switching models via Intelligence. */
export function useSwarmActions(environmentId: EnvironmentId | null) {
  const createCommand = useAtomCommand(swarmEnvironment.create, { reportFailure: false });
  const sendBoardMessageCommand = useAtomCommand(swarmEnvironment.sendBoardMessage, {
    reportFailure: false,
  });
  const killMemberCommand = useAtomCommand(swarmEnvironment.killMember, { reportFailure: false });
  const switchModelCommand = useAtomCommand(swarmEnvironment.switchModel, {
    reportFailure: false,
  });

  return {
    createSwarm: (input: {
      readonly coordinatorThreadId: ThreadId;
      readonly projectId: ProjectId;
      readonly title?: string;
      readonly goalPrompt?: string;
    }) => {
      if (environmentId === null) return Promise.resolve(null);
      return createCommand({
        environmentId,
        input: {
          coordinatorThreadId: input.coordinatorThreadId,
          projectId: input.projectId,
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.goalPrompt === undefined ? {} : { goalPrompt: input.goalPrompt }),
        },
      });
    },
    sendBoardMessage: (input: {
      readonly swarmId: SwarmId;
      readonly text: string;
      readonly channel?: string;
      readonly sender?: string;
    }) => {
      if (environmentId === null) return Promise.resolve(null);
      return sendBoardMessageCommand({
        environmentId,
        input: {
          swarmId: input.swarmId,
          text: input.text,
          sender: input.sender ?? "user",
          ...(input.channel === undefined ? {} : { channel: input.channel }),
        },
      });
    },
    killMember: (input: { readonly swarmId: SwarmId; readonly name: string }) => {
      if (environmentId === null) return Promise.resolve(null);
      return killMemberCommand({ environmentId, input });
    },
    switchMemberModelAuto: (input: { readonly swarmId: SwarmId; readonly name: string }) => {
      if (environmentId === null) return Promise.resolve(null);
      return switchModelCommand({
        environmentId,
        input: {
          swarmId: input.swarmId,
          name: input.name,
          auto: true,
        },
      });
    },
  };
}
