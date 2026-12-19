import {
  ProjectId,
  SwarmId,
  ThreadId,
  type SwarmMember,
  type SwarmMessage,
  type SwarmSnapshot,
} from "@t3tools/contracts";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { applySwarmStreamEvent } from "~/state/swarm";
import {
  detectMessageBadges,
  formatMemberModelLabel,
  SwarmBoardView,
  tokenizeSwarmMessageMentions,
  type SwarmBoardViewProps,
} from "./SwarmBoardPanel";

const SWARM_ID = SwarmId.make("swarm-1");
const PROJECT_ID = ProjectId.make("project-1");
const COORD_THREAD_ID = ThreadId.make("thread-coord");
const WORKER_A_THREAD_ID = ThreadId.make("thread-worker-a");
const WORKER_B_THREAD_ID = ThreadId.make("thread-worker-b");
const VERIFIER_THREAD_ID = ThreadId.make("thread-verifier");
const KILLED_THREAD_ID = ThreadId.make("thread-killed");

function makeMember(
  overrides: Partial<SwarmMember> & { name: string; threadId: ThreadId },
): SwarmMember {
  return {
    swarmId: SWARM_ID,
    role: "worker",
    parentMember: "coordinator",
    workspaceMode: "inherit",
    worktreePath: null,
    state: "working",
    wakeMode: "working",
    waitSince: 0,
    lastReadSeq: 0,
    lastNudgedSeq: 0,
    lastParkBlockedSeq: 0,
    providerInstanceId: null,
    model: null,
    modelOptions: [],
    intelligenceRoute: null,
    suggestionId: null,
    killed: false,
    createdAt: "2026-12-19T03:00:00.000Z",
    updatedAt: "2026-12-19T03:01:00.000Z",
    ...overrides,
  };
}

function makeMessage(
  overrides: Partial<SwarmMessage> & { seq: number; agent: string; text: string },
): SwarmMessage {
  return {
    swarmId: SWARM_ID,
    kind: "message",
    mentions: [],
    channel: "default",
    requestId: `req-${overrides.seq}`,
    createdAt: "2026-12-19T03:05:00.000Z",
    ...overrides,
  };
}

function makeSnapshot(): SwarmSnapshot {
  return {
    swarm: {
      id: SWARM_ID,
      coordinatorThreadId: COORD_THREAD_ID,
      projectId: PROJECT_ID,
      title: "Build Native T3 Swarm",
      plan: {
        goal: {
          title: "Ship native swarm orchestration",
          line: "SQLite store + MCP tools + live board UI",
        },
        tasks: {
          "t-store": "Implement SwarmStore SQLite persistence",
          "t-ui": "Build SwarmBoardPanel right panel tab",
        },
        threads: [
          {
            id: "backend",
            title: "Backend & MCP",
            goal: "Persistence and RPCs",
            tasks: ["t-store"],
          },
          {
            id: "frontend",
            title: "Web UI",
            goal: "Board panel and /swarm command",
            tasks: ["t-ui"],
          },
        ],
      },
      headSeq: 4,
      createdAt: "2026-12-19T03:00:00.000Z",
      updatedAt: "2026-12-19T03:06:00.000Z",
    },
    members: [
      makeMember({
        name: "coordinator",
        threadId: COORD_THREAD_ID,
        role: "coordinator",
        parentMember: null,
        state: "waiting",
        lastReadSeq: 4,
        providerInstanceId: "claudeIntelligence",
        model: "claude-opus-5-5",
        intelligenceRoute: "intelligence:coordinator",
        suggestionId: "sug-coord",
      }),
      makeMember({
        name: "ui-builder",
        threadId: WORKER_A_THREAD_ID,
        role: "worker",
        workspaceMode: "share",
        worktreePath: "/repo/.worktrees/ui-builder",
        state: "working",
        lastReadSeq: 3,
        providerInstanceId: "antigravityIntelligence",
        model: "gemini-4-neon",
        intelligenceRoute: "intelligence:frontend",
        suggestionId: "sug-ui",
      }),
      makeMember({
        name: "verifier",
        threadId: VERIFIER_THREAD_ID,
        role: "verifier",
        workspaceMode: "branch",
        worktreePath: "/repo/.worktrees/verifier",
        state: "waiting",
        lastReadSeq: 4,
        providerInstanceId: "codexIntelligence",
        model: "gpt-6.2-sol",
      }),
      makeMember({
        name: "monitor",
        threadId: WORKER_B_THREAD_ID,
        role: "monitor",
        state: "stopped",
        lastReadSeq: 2,
      }),
      makeMember({
        name: "retired-worker",
        threadId: KILLED_THREAD_ID,
        role: "worker",
        state: "killed",
        killed: true,
        lastReadSeq: 1,
      }),
    ],
    messages: [
      makeMessage({
        seq: 1,
        agent: "coordinator",
        kind: "brief",
        mentions: ["ui-builder"],
        text: "@ui-builder Build SwarmBoardPanel under apps/web/.",
      }),
      makeMessage({
        seq: 2,
        agent: "ui-builder",
        mentions: ["coordinator", "verifier"],
        text: "@coordinator [done] Board UI landed. @verifier ready for checks.",
      }),
      makeMessage({
        seq: 3,
        agent: "monitor",
        kind: "system",
        mentions: ["all"],
        text: "@all [stall] No updates for 5m; nudging @verifier.",
      }),
      makeMessage({
        seq: 4,
        agent: "user",
        mentions: ["ui-builder"],
        text: "@ui-builder Also add quick mention buttons.",
      }),
    ],
  };
}

function collectElements(node: ReactNode, out: Array<ReactElement<Record<string, unknown>>> = []) {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return out;
  out.push(node);
  if (isValidElement(node.props.render)) {
    collectElements(node.props.render, out);
  }
  if (node.props.children !== undefined) {
    collectElements(node.props.children as ReactNode, out);
  }
  return out;
}

describe("applySwarmStreamEvent", () => {
  it("applies snapshot, swarmUpdated, memberUpdated, and messagePosted events", () => {
    const initial = makeSnapshot();
    const afterSnapshot = applySwarmStreamEvent(null, {
      type: "snapshot",
      snapshot: initial,
    });
    expect(afterSnapshot).toEqual(initial);

    const afterTitle = applySwarmStreamEvent(afterSnapshot, {
      type: "swarmUpdated",
      swarm: { ...initial.swarm, title: "Updated Swarm Title" },
    });
    expect(afterTitle?.swarm.title).toBe("Updated Swarm Title");

    const updatedMember = makeMember({
      name: "ui-builder",
      threadId: WORKER_A_THREAD_ID,
      state: "waiting",
      model: "claude-sonnet-5",
      providerInstanceId: "claudeIntelligence",
    });
    const afterMember = applySwarmStreamEvent(afterTitle, {
      type: "memberUpdated",
      member: updatedMember,
    });
    expect(afterMember?.members.find((m) => m.name === "ui-builder")?.state).toBe("waiting");
    expect(afterMember?.members.find((m) => m.name === "ui-builder")?.model).toBe(
      "claude-sonnet-5",
    );

    const nextMsg = makeMessage({
      seq: 5,
      agent: "verifier",
      text: "@coordinator [done] All checks green.",
    });
    const afterMessage = applySwarmStreamEvent(afterMember, {
      type: "messagePosted",
      message: nextMsg,
    });
    expect(afterMessage?.swarm.headSeq).toBe(5);
    expect(afterMessage?.messages.at(-1)?.seq).toBe(5);

    // Deduplicates duplicate sequence deliveries cleanly.
    const afterDuplicate = applySwarmStreamEvent(afterMessage, {
      type: "messagePosted",
      message: { ...nextMsg, text: "@coordinator [done] Updated text." },
    });
    expect(afterDuplicate?.messages.filter((m) => m.seq === 5)).toHaveLength(1);
    expect(afterDuplicate?.messages.at(-1)?.text).toContain("Updated text");
  });
});

describe("SwarmBoardPanel helpers", () => {
  it("tokenizes @mentions accurately without splitting email addresses", () => {
    expect(tokenizeSwarmMessageMentions("@coordinator [done] cc @all and a@b.com")).toEqual([
      { kind: "mention", value: "@coordinator", target: "coordinator", start: 0 },
      { kind: "text", value: " [done] cc ", start: 12 },
      { kind: "mention", value: "@all", target: "all", start: 23 },
      { kind: "text", value: " and a@b.com", start: 27 },
    ]);
  });

  it("formats provider & model badges and detects brief/done/stall badges", () => {
    expect(
      formatMemberModelLabel({
        providerInstanceId: "claudeIntelligence",
        model: "claude-opus-5-5",
      }),
    ).toBe("claudeIntelligence · claude-opus-5-5");
    expect(formatMemberModelLabel({ providerInstanceId: null, model: null })).toBe("default model");
    expect(detectMessageBadges({ kind: "brief", text: "@w1 [done] [stall]" })).toEqual([
      "brief",
      "done",
      "stall",
    ]);
  });
});

describe("SwarmBoardView", () => {
  it("renders empty state when no swarm is active", () => {
    const html = renderToStaticMarkup(
      <SwarmBoardView
        snapshot={null}
        onOpenThread={() => {}}
        onSwitchModel={() => {}}
        onKillMember={() => {}}
        onSendBoardMessage={() => {}}
      />,
    );
    expect(html).toContain("No active swarm on this thread");
    expect(html).toContain("/swarm &lt;goal&gt;");
  });

  it("renders overview header, plan, roster models/states, and message board feed", () => {
    const snapshot = makeSnapshot();
    const html = renderToStaticMarkup(
      <SwarmBoardView
        snapshot={snapshot}
        activeThreadId={WORKER_A_THREAD_ID}
        onOpenThread={() => {}}
        onSwitchModel={() => {}}
        onKillMember={() => {}}
        onSendBoardMessage={() => {}}
      />,
    );

    // Overview header + headSeq + working/waiting counts
    expect(html).toContain("Build Native T3 Swarm");
    expect(html).toContain("#4");
    expect(html).toContain("1 working / 2 waiting");

    // Plan goal + thread groups + task descriptions
    expect(html).toContain("Ship native swarm orchestration");
    expect(html).toContain("SQLite store + MCP tools + live board UI");
    expect(html).toContain("Backend &amp; MCP");
    expect(html).toContain("Implement SwarmStore SQLite persistence");
    expect(html).toContain("Build SwarmBoardPanel right panel tab");

    // Roster members, roles, provider/model badges, intelligence route, workspaceMode, read seq
    expect(html).toContain("@coordinator");
    expect(html).toContain("claudeIntelligence · claude-opus-5-5");
    expect(html).toContain("intelligence:coordinator");
    expect(html).toContain("@ui-builder");
    expect(html).toContain("antigravityIntelligence · gemini-4-neon");
    expect(html).toContain("intelligence:frontend");
    expect(html).toContain('data-swarm-workspace-mode="share"');
    expect(html).toContain("codexIntelligence · gpt-6.2-sol");
    expect(html).toContain('data-swarm-workspace-mode="branch"');
    expect(html).toContain("read #3");
    expect(html).toContain('data-swarm-member-state="working"');
    expect(html).toContain('data-swarm-member-state="waiting"');
    expect(html).toContain('data-swarm-member-state="stopped"');
    expect(html).toContain('data-swarm-member-state="killed"');

    // Coordinator and killed workers do not expose Switch Model / Kill buttons
    expect(html).toContain('aria-label="Open thread for @coordinator"');
    expect(html).not.toContain('aria-label="Kill @coordinator"');
    expect(html).not.toContain('aria-label="Switch model with Intelligence for @coordinator"');
    expect(html).not.toContain('aria-label="Kill @retired-worker"');
    expect(html).toContain('aria-label="Switch model with Intelligence for @ui-builder"');
    expect(html).toContain('aria-label="Kill @ui-builder"');

    // Message board feed: badges + highlighted mentions
    expect(html).toContain("brief");
    expect(html).toContain("[done]");
    expect(html).toContain("[stall]");
    expect(html).toContain('data-swarm-mention="ui-builder"');
    expect(html).toContain('data-swarm-mention="all"');
    expect(html).toContain("@user");
  });

  it("invokes open thread, switch model, kill member, and post steering callbacks", () => {
    const onOpenThread = vi.fn();
    const onSwitchModel = vi.fn();
    const onKillMember = vi.fn();
    const onSendBoardMessage = vi.fn();

    const snapshot = makeSnapshot();
    const props: SwarmBoardViewProps = {
      snapshot,
      activeThreadId: COORD_THREAD_ID,
      defaultDraft: "  @ui-builder prioritize dark mode contrast  ",
      onOpenThread,
      onSwitchModel,
      onKillMember,
      onSendBoardMessage,
    };

    // Inspect member action handlers directly from rendered React trees inside React's dispatcher.
    let capturedRoot: ReactNode = null;
    function CaptureBoard() {
      capturedRoot = SwarmBoardView(props);
      return null;
    }
    renderToStaticMarkup(<CaptureBoard />);

    const boardElements = collectElements(capturedRoot);
    const uiBuilderRow = boardElements.find(
      (el) =>
        typeof el.type === "function" &&
        el.type.name === "SwarmMemberRow" &&
        (el.props.member as SwarmMember | undefined)?.name === "ui-builder",
    );
    expect(uiBuilderRow).toBeDefined();

    let capturedRow: ReactNode = null;
    function CaptureRow() {
      capturedRow = (uiBuilderRow!.type as (p: Record<string, unknown>) => ReactNode)(
        uiBuilderRow!.props,
      );
      return null;
    }
    renderToStaticMarkup(<CaptureRow />);

    const rowElements = collectElements(capturedRow);
    const openBtn = rowElements.find(
      (el) => el.props["aria-label"] === "Open thread for @ui-builder",
    );
    const switchBtn = rowElements.find(
      (el) => el.props["aria-label"] === "Switch model with Intelligence for @ui-builder",
    );
    const killBtn = rowElements.find((el) => el.props["aria-label"] === "Kill @ui-builder");
    const steeringForm = boardElements.find((el) => el.type === "form");

    expect(openBtn).toBeDefined();
    expect(switchBtn).toBeDefined();
    expect(killBtn).toBeDefined();
    expect(steeringForm).toBeDefined();

    (openBtn!.props.onClick as () => void)();
    (switchBtn!.props.onClick as () => void)();
    (killBtn!.props.onClick as () => void)();
    (steeringForm!.props.onSubmit as (event: { preventDefault: () => void }) => void)({
      preventDefault() {},
    });

    expect(onOpenThread).toHaveBeenCalledWith(WORKER_A_THREAD_ID);
    expect(onSwitchModel).toHaveBeenCalledWith("ui-builder");
    expect(onKillMember).toHaveBeenCalledWith("ui-builder");
    expect(onSendBoardMessage).toHaveBeenCalledWith("@ui-builder prioritize dark mode contrast");
  });
});
