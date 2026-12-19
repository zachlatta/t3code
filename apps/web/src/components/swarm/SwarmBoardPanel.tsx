import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  SwarmMember,
  SwarmMemberRole,
  SwarmMemberState,
  SwarmMessage,
  SwarmPlan,
  SwarmSnapshot,
  ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  ArrowUpRightIcon,
  CpuIcon,
  GitBranchIcon,
  NetworkIcon,
  RefreshCwIcon,
  SendIcon,
  ShuffleIcon,
  XCircleIcon,
} from "lucide-react";
import {
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useRef,
  useState,
} from "react";

import { cn } from "~/lib/utils";
import { useSwarmActions, useThreadSwarm } from "~/state/swarm";
import { buildThreadRouteParams } from "~/threadRoutes";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

export type SwarmMessageMentionToken =
  | { readonly kind: "text"; readonly value: string; readonly start: number }
  | {
      readonly kind: "mention";
      readonly value: string;
      readonly target: string;
      readonly start: number;
    };

const MENTION_PATTERN = /(^|[\s([{"'])(@([a-zA-Z0-9_-]+))/g;

/** Splits a board message into plain text and highlighted `@mention` spans. */
export function tokenizeSwarmMessageMentions(text: string): SwarmMessageMentionToken[] {
  const tokens: SwarmMessageMentionToken[] = [];
  let cursor = 0;
  for (const match of text.matchAll(MENTION_PATTERN)) {
    const matchIndex = match.index ?? 0;
    const prefix = match[1] ?? "";
    const mention = match[2] ?? "";
    const target = match[3] ?? "";
    const mentionStart = matchIndex + prefix.length;
    if (mentionStart > cursor) {
      tokens.push({ kind: "text", value: text.slice(cursor, mentionStart), start: cursor });
    }
    tokens.push({ kind: "mention", value: mention, target, start: mentionStart });
    cursor = mentionStart + mention.length;
  }
  if (cursor < text.length) {
    tokens.push({ kind: "text", value: text.slice(cursor), start: cursor });
  }
  return tokens;
}

export function formatMemberModelLabel(
  member: Pick<SwarmMember, "providerInstanceId" | "model">,
): string {
  const provider = member.providerInstanceId?.trim() || null;
  const model = member.model?.trim() || null;
  if (provider && model) return `${provider} · ${model}`;
  if (model) return model;
  if (provider) return provider;
  return "default model";
}

export function detectMessageBadges(
  message: Pick<SwarmMessage, "kind" | "text">,
): ReadonlyArray<"brief" | "system" | "done" | "stall"> {
  const badges: Array<"brief" | "system" | "done" | "stall"> = [];
  if (message.kind === "brief") badges.push("brief");
  if (message.kind === "system") badges.push("system");
  if (/\[done\]/i.test(message.text)) badges.push("done");
  if (/\[stall\]/i.test(message.text)) badges.push("stall");
  return badges;
}

export function summarizeSwarmMemberCounts(members: ReadonlyArray<SwarmMember>): {
  readonly working: number;
  readonly waiting: number;
  readonly stopped: number;
  readonly killed: number;
  readonly active: number;
} {
  let working = 0;
  let waiting = 0;
  let stopped = 0;
  let killed = 0;
  for (const member of members) {
    if (member.killed || member.state === "killed") {
      killed += 1;
    } else if (member.state === "working") {
      working += 1;
    } else if (member.state === "waiting") {
      waiting += 1;
    } else {
      stopped += 1;
    }
  }
  return {
    working,
    waiting,
    stopped,
    killed,
    active: working + waiting + stopped,
  };
}

function sortSwarmMembers(members: ReadonlyArray<SwarmMember>): ReadonlyArray<SwarmMember> {
  const rank = (member: SwarmMember) => {
    if (member.role === "coordinator") return 0;
    if (!member.killed && member.state === "working") return 1;
    if (!member.killed && member.state === "waiting") return 2;
    if (!member.killed) return 3;
    return 4;
  };
  return members.toSorted((left, right) => {
    const delta = rank(left) - rank(right);
    if (delta !== 0) return delta;
    return left.name.localeCompare(right.name);
  });
}

function formatSwarmWallTime(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function stateDotClass(state: SwarmMemberState, killed: boolean): string {
  if (killed || state === "killed") return "bg-destructive/65";
  switch (state) {
    case "working":
      return "bg-success animate-pulse";
    case "waiting":
      return "bg-warning";
    case "stopped":
      return "bg-muted-foreground/60";
  }
}

function roleBadgeVariant(role: SwarmMemberRole): "info" | "secondary" | "success" | "warning" {
  switch (role) {
    case "coordinator":
      return "info";
    case "verifier":
      return "success";
    case "monitor":
      return "warning";
    case "worker":
      return "secondary";
  }
}

function SwarmPlanSection(props: { readonly plan: SwarmPlan }) {
  const { plan } = props;
  return (
    <div
      data-swarm-plan
      className="mt-2 rounded-md border border-border/70 bg-muted/35 px-2.5 py-2 text-xs"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-1.5">
        <span className="font-medium text-foreground">{plan.goal.title}</span>
        {plan.goal.line ? (
          <span className="text-2xs text-muted-foreground">{plan.goal.line}</span>
        ) : null}
      </div>
      {plan.threads.length > 0 ? (
        <div className="mt-2 flex flex-col gap-1.5">
          {plan.threads.map((group) => (
            <div
              key={group.id}
              data-swarm-plan-thread={group.id}
              className="rounded border border-border/50 bg-background/70 px-2 py-1.5"
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-medium text-foreground/90">{group.title}</span>
                <span className="truncate text-2xs text-muted-foreground">{group.goal}</span>
              </div>
              {group.tasks.length > 0 ? (
                <ul className="mt-1 list-disc pl-3 text-2xs text-muted-foreground flex flex-col gap-0.5">
                  {group.tasks.map((taskKey) => (
                    <li key={taskKey} className="truncate">
                      <span className="font-mono text-foreground/75">{taskKey}</span>
                      {plan.tasks[taskKey] ? `: ${plan.tasks[taskKey]}` : ""}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function SwarmMemberRow(props: {
  readonly member: SwarmMember;
  readonly isCurrentThread: boolean;
  readonly busy: boolean;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onSwitchModel: (memberName: string) => void;
  readonly onKillMember: (memberName: string) => void;
  readonly onPickMention: (memberName: string) => void;
}) {
  const gt = useGT();
  const { member, isCurrentThread, busy } = props;
  const isKilled = member.killed || member.state === "killed";
  const effectiveState = isKilled ? "killed" : member.state;
  const canMutateMember = !isKilled && member.role !== "coordinator";
  const isIntelligenceRouted = member.intelligenceRoute !== null || member.suggestionId !== null;
  const modelLabel = formatMemberModelLabel(member);
  const isolatedWorkspace = member.workspaceMode === "share" || member.workspaceMode === "branch";

  return (
    <div
      data-swarm-member={member.name}
      data-swarm-member-state={effectiveState}
      className={cn(
        "flex flex-col gap-1 rounded-md border px-2.5 py-2 transition-colors",
        isCurrentThread
          ? "border-primary/40 bg-accent/40"
          : "border-border/60 bg-card/50 hover:bg-accent/25",
        isKilled && "opacity-60",
      )}
    >
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <SharedTooltipTrigger
            render={
              <span
                aria-label={gt`State: ${{ state: effectiveState }}`}
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  stateDotClass(member.state, isKilled),
                )}
              />
            }
            label={effectiveState}
          />
          <SharedTooltipTrigger
            render={
              <button
                type="button"
                onClick={() => props.onPickMention(member.name)}
                className="cursor-pointer truncate font-mono text-xs font-semibold text-foreground hover:underline"
              />
            }
            label={gt`Mention @${{ name: member.name }} in board input`}
          >
            @{member.name}
          </SharedTooltipTrigger>
          <Badge variant={roleBadgeVariant(member.role)} size="sm">
            {member.role}
          </Badge>
          {isCurrentThread ? (
            <Badge variant="outline" size="sm">
              <T>current</T>
            </Badge>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Open thread for @${{ name: member.name }}`}
                onClick={() => props.onOpenThread(member.threadId)}
              />
            }
            label={gt`Open @${{ name: member.name }} thread`}
          >
            <ArrowUpRightIcon className="size-3.5" />
          </SharedTooltipTrigger>
          {canMutateMember ? (
            <>
              <SharedTooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    disabled={busy}
                    aria-label={gt`Switch model with Intelligence for @${{ name: member.name }}`}
                    onClick={() => props.onSwitchModel(member.name)}
                  />
                }
                label={gt`Auto-switch model via Intelligence for @${{ name: member.name }}`}
              >
                <ShuffleIcon className="size-3.5" />
              </SharedTooltipTrigger>
              <SharedTooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-destructive"
                    disabled={busy}
                    aria-label={gt`Kill @${{ name: member.name }}`}
                    onClick={() => props.onKillMember(member.name)}
                  />
                }
                label={gt`Kill @${{ name: member.name }}`}
              >
                <XCircleIcon className="size-3.5" />
              </SharedTooltipTrigger>
            </>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
        <Badge variant="outline" size="sm" className="max-w-full">
          <span className="truncate font-mono text-3xs font-normal">{modelLabel}</span>
        </Badge>
        {isIntelligenceRouted ? (
          <SharedTooltipTrigger
            render={<Badge variant="info" size="sm" data-swarm-intelligence-route="true" />}
            label={
              member.suggestionId
                ? gt`Intelligence route: ${{ route: member.intelligenceRoute ?? "auto" }} (${{ id: member.suggestionId }})`
                : gt`Intelligence route: ${{ route: member.intelligenceRoute ?? "auto" }}`
            }
          >
            <CpuIcon className="size-2.5" />
            <span>{member.intelligenceRoute ?? gt`Intelligence`}</span>
          </SharedTooltipTrigger>
        ) : null}
        {isolatedWorkspace ? (
          <SharedTooltipTrigger
            render={
              <Badge
                variant="secondary"
                size="sm"
                data-swarm-workspace-mode={member.workspaceMode}
              />
            }
            label={member.worktreePath ?? gt`Workspace: ${{ mode: member.workspaceMode }}`}
          >
            <GitBranchIcon className="size-2.5" />
            <span>{member.workspaceMode}</span>
          </SharedTooltipTrigger>
        ) : null}
        <span className="ml-auto shrink-0 font-mono text-3xs tabular-nums">
          <T>
            read #<Var>{member.lastReadSeq}</Var>
          </T>
        </span>
      </div>
    </div>
  );
}

function SwarmMessageRow(props: { readonly message: SwarmMessage }) {
  const { message } = props;
  const badges = detectMessageBadges(message);
  const tokens = tokenizeSwarmMessageMentions(message.text);
  const agentVariant =
    message.agent === "user"
      ? "default"
      : message.agent === "coordinator"
        ? "info"
        : message.kind === "system"
          ? "secondary"
          : "outline";

  return (
    <article
      data-swarm-message-seq={message.seq}
      className="rounded-md border border-border/55 bg-card/40 px-2.5 py-2 text-xs"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-mono text-3xs font-semibold tabular-nums text-muted-foreground">
          #{message.seq}
        </span>
        <Badge variant={agentVariant} size="sm">
          <span className="font-mono">@{message.agent}</span>
        </Badge>
        {badges.map((badge) => (
          <Badge
            key={badge}
            size="sm"
            variant={
              badge === "done"
                ? "success"
                : badge === "stall"
                  ? "warning"
                  : badge === "brief"
                    ? "info"
                    : "secondary"
            }
          >
            {badge === "done" ? "[done]" : badge === "stall" ? "[stall]" : badge}
          </Badge>
        ))}
        <SharedTooltipTrigger
          render={
            <time
              dateTime={message.createdAt}
              className="ml-auto shrink-0 font-mono text-3xs tabular-nums text-muted-foreground"
            />
          }
          label={message.createdAt}
        >
          {formatSwarmWallTime(message.createdAt)}
        </SharedTooltipTrigger>
      </div>
      <div className="mt-1.5 whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground/95">
        {tokens.map((token) =>
          token.kind === "mention" ? (
            <span
              key={`${message.seq}:${token.start}`}
              data-swarm-mention={token.target}
              className={cn(
                "inline-block rounded px-1 py-0.5 font-mono text-2xs font-medium",
                token.target.toLowerCase() === "all"
                  ? "bg-warning/15 text-warning-foreground"
                  : "bg-info/15 text-info-foreground",
              )}
            >
              {token.value}
            </span>
          ) : (
            <span key={`${message.seq}:${token.start}`}>{token.value}</span>
          ),
        )}
      </div>
    </article>
  );
}

export interface SwarmBoardViewProps {
  readonly snapshot: SwarmSnapshot | null;
  readonly activeThreadId?: ThreadId | null;
  readonly loading?: boolean;
  readonly error?: string | null;
  readonly busyMemberName?: string | null;
  readonly sendingMessage?: boolean;
  readonly defaultDraft?: string;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onSwitchModel: (memberName: string) => void;
  readonly onKillMember: (memberName: string) => void;
  readonly onSendBoardMessage: (text: string) => void | Promise<void>;
  readonly onRefresh?: () => void;
}

/** Pure presentational Swarm Board panel (header, roster, live message feed, steering input). */
export function SwarmBoardView(props: SwarmBoardViewProps) {
  const gt = useGT();
  const { snapshot, loading = false, error = null, sendingMessage = false } = props;
  const [draft, setDraft] = useState(props.defaultDraft ?? "");
  const feedEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const messageCount = snapshot?.messages.length ?? 0;
  const headSeq = snapshot?.swarm.headSeq ?? 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- auto-scrolls the message board feed to the newest message as new swarm posts stream in
  useEffect(() => {
    if (messageCount === 0 && headSeq === 0) return;
    feedEndRef.current?.scrollIntoView({ block: "end" });
  }, [messageCount, headSeq]);

  const submitMessage = () => {
    const trimmed = draft.trim();
    if (!trimmed || sendingMessage || snapshot === null) return;
    setDraft("");
    void props.onSendBoardMessage(trimmed);
  };

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submitMessage();
  };

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submitMessage();
    }
  };

  const insertMention = (target: string) => {
    const prefix = `@${target} `;
    setDraft((current) =>
      current.trim().length === 0 ? prefix : `${current.trimEnd()} ${prefix}`,
    );
    inputRef.current?.focus();
  };

  if (snapshot === null) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <NetworkIcon className="size-8 text-muted-foreground/60" />
        {loading ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Spinner className="size-3.5" />
            <span>
              <T>Loading swarm board…</T>
            </span>
          </div>
        ) : (
          <>
            <div className="space-y-1">
              <p className="text-sm font-medium text-foreground">
                <T>No active swarm on this thread</T>
              </p>
              <p className="max-w-xs text-xs text-muted-foreground">
                <T>
                  Run <span className="font-mono text-foreground">/swarm &lt;goal&gt;</span> in the
                  composer to launch a multi-agent T3 swarm with Intelligence model routing.
                </T>
              </p>
              {error ? <p className="text-xs text-destructive">{error}</p> : null}
            </div>
            {props.onRefresh ? (
              <Button type="button" size="xs" variant="outline" onClick={props.onRefresh}>
                <RefreshCwIcon className="size-3" />
                <T>Refresh</T>
              </Button>
            ) : null}
          </>
        )}
      </div>
    );
  }

  const { swarm, members, messages } = snapshot;
  const counts = summarizeSwarmMemberCounts(members);
  const sortedMembers = sortSwarmMembers(members);
  const livingMentionTargets = sortedMembers.filter(
    (member) => !member.killed && member.state !== "killed",
  );

  return (
    <div data-swarm-board={swarm.id} className="flex min-h-0 flex-1 flex-col bg-background">
      {/* Overview Header */}
      <header className="shrink-0 border-b border-border/70 px-3 py-2.5">
        <div className="flex items-center gap-2">
          <NetworkIcon className="size-4 shrink-0 text-primary" />
          <h3 className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">
            {swarm.title}
          </h3>
          <Badge variant="outline" size="sm" data-swarm-head-seq>
            <span className="font-mono tabular-nums">#{swarm.headSeq}</span>
          </Badge>
          {props.onRefresh ? (
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Refresh swarm`}
                  onClick={props.onRefresh}
                />
              }
              label={gt`Refresh swarm`}
            >
              <RefreshCwIcon className="size-3" />
            </SharedTooltipTrigger>
          ) : null}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-2xs text-muted-foreground">
          <span data-swarm-member-counts className="tabular-nums">
            <T>
              <Var>{counts.working}</Var> working / <Var>{counts.waiting}</Var> waiting
            </T>
          </span>
          {counts.stopped > 0 ? (
            <span className="tabular-nums">
              <T>
                · <Var>{counts.stopped}</Var> stopped
              </T>
            </span>
          ) : null}
          {counts.killed > 0 ? (
            <span className="tabular-nums">
              <T>
                · <Var>{counts.killed}</Var> killed
              </T>
            </span>
          ) : null}
        </div>
        {swarm.plan ? <SwarmPlanSection plan={swarm.plan} /> : null}
      </header>

      {/* Live Roster Section */}
      <section
        aria-label={gt`Swarm roster`}
        className="shrink-0 border-b border-border/70 px-3 py-2"
      >
        <div className="mb-1.5 flex items-center justify-between text-2xs font-medium uppercase tracking-wide text-muted-foreground">
          <span>
            <T>Roster</T>
          </span>
          <span className="font-mono tabular-nums">
            {counts.active}/{members.length}
          </span>
        </div>
        <div className="flex max-h-56 flex-col gap-1.5 overflow-y-auto pr-0.5">
          {sortedMembers.map((member) => (
            <SwarmMemberRow
              key={member.name}
              member={member}
              isCurrentThread={props.activeThreadId === member.threadId}
              busy={props.busyMemberName === member.name}
              onOpenThread={props.onOpenThread}
              onSwitchModel={props.onSwitchModel}
              onKillMember={props.onKillMember}
              onPickMention={insertMention}
            />
          ))}
        </div>
      </section>

      {/* Live Message Board Feed */}
      <section aria-label={gt`Swarm message board`} className="flex min-h-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center justify-between border-b border-border/50 px-3 py-1.5 text-2xs font-medium uppercase tracking-wide text-muted-foreground">
          <span>
            <T>Board Feed</T>
          </span>
          <span className="font-mono tabular-nums">
            <T>
              <Var>{messages.length}</Var> posts
            </T>
          </span>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
          {messages.length === 0 ? (
            <p className="py-6 text-center text-xs text-muted-foreground">
              <T>No board messages yet. Use the bar below to post a directive.</T>
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              {messages.map((message) => (
                <SwarmMessageRow key={`${message.swarmId}:${message.seq}`} message={message} />
              ))}
              <div ref={feedEndRef} />
            </div>
          )}
        </div>
      </section>

      {/* Human Steering Input Bar */}
      <form
        onSubmit={handleFormSubmit}
        className="shrink-0 border-t border-border/70 bg-muted/20 px-3 py-2"
      >
        {livingMentionTargets.length > 0 ? (
          <div className="mb-1.5 flex flex-wrap items-center gap-1">
            <button
              type="button"
              onClick={() => insertMention("all")}
              className="cursor-pointer rounded border border-border/70 bg-background px-1.5 py-0.5 font-mono text-3xs text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              @all
            </button>
            {livingMentionTargets.map((member) => (
              <button
                key={member.name}
                type="button"
                onClick={() => insertMention(member.name)}
                className="cursor-pointer rounded border border-border/70 bg-background px-1.5 py-0.5 font-mono text-3xs text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                @{member.name}
              </button>
            ))}
          </div>
        ) : null}
        <div className="flex items-center gap-1.5">
          <input
            ref={inputRef}
            type="text"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder={gt`Steer swarm (@worker ... or @all ...)`}
            aria-label={gt`Post message to swarm board`}
            disabled={sendingMessage}
            className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
          <SharedTooltipTrigger
            render={
              <Button
                type="submit"
                size="icon-sm"
                variant="default"
                disabled={sendingMessage || draft.trim().length === 0}
                aria-label={gt`Send board message`}
              />
            }
            label={gt`Send board message`}
          >
            <SendIcon className="size-3.5" />
          </SharedTooltipTrigger>
        </div>
      </form>
    </div>
  );
}

export interface SwarmBoardPanelProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onOpenThread?: (threadId: ThreadId) => void;
}

/** Connected Swarm Board Right Panel surface. */
export function SwarmBoardPanel(props: SwarmBoardPanelProps) {
  const gt = useGT();
  const { environmentId, threadId, onOpenThread } = props;
  const navigate = useNavigate();
  const { snapshot, isPending, error, refresh } = useThreadSwarm(environmentId, threadId);
  const actions = useSwarmActions(environmentId);
  const [busyMemberName, setBusyMemberName] = useState<string | null>(null);
  const [sendingMessage, setSendingMessage] = useState(false);

  const handleOpenThread = (targetThreadId: ThreadId) => {
    if (onOpenThread) {
      onOpenThread(targetThreadId);
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, targetThreadId)),
    });
  };

  const handleSwitchModel = async (memberName: string) => {
    if (!snapshot) return;
    setBusyMemberName(memberName);
    const result = await actions
      .switchMemberModelAuto({
        swarmId: snapshot.swarm.id,
        name: memberName,
      })
      .finally(() => {
        setBusyMemberName((current) => (current === memberName ? null : current));
      });
    if (result && result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not switch model for @${{ name: memberName }}`,
        description: failure instanceof Error ? failure.message : String(failure),
      });
    }
  };

  const handleKillMember = async (memberName: string) => {
    if (!snapshot) return;
    setBusyMemberName(memberName);
    const result = await actions
      .killMember({
        swarmId: snapshot.swarm.id,
        name: memberName,
      })
      .finally(() => {
        setBusyMemberName((current) => (current === memberName ? null : current));
      });
    if (result && result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not kill @${{ name: memberName }}`,
        description: failure instanceof Error ? failure.message : String(failure),
      });
    }
  };

  const handleSendBoardMessage = async (text: string) => {
    if (!snapshot) return;
    setSendingMessage(true);
    const result = await actions
      .sendBoardMessage({
        swarmId: snapshot.swarm.id,
        text,
        sender: "user",
      })
      .finally(() => {
        setSendingMessage(false);
      });
    if (result && result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not post to swarm board`,
        description: failure instanceof Error ? failure.message : String(failure),
      });
    }
  };

  return (
    <SwarmBoardView
      snapshot={snapshot}
      activeThreadId={threadId}
      loading={isPending}
      error={error}
      busyMemberName={busyMemberName}
      sendingMessage={sendingMessage}
      onOpenThread={handleOpenThread}
      onSwitchModel={(memberName) => {
        void handleSwitchModel(memberName);
      }}
      onKillMember={(memberName) => {
        void handleKillMember(memberName);
      }}
      onSendBoardMessage={handleSendBoardMessage}
      onRefresh={refresh}
    />
  );
}
