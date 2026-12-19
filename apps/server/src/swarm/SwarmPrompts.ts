import type { SwarmId, SwarmMemberRole, SwarmWorkspaceMode } from "@t3tools/contracts";

export interface WorkerPromptInput {
  readonly swarmId: SwarmId;
  readonly memberName: string;
  readonly role: SwarmMemberRole;
  readonly parentMember: string;
  readonly workspaceMode: SwarmWorkspaceMode;
  readonly worktreePath: string | null;
  readonly briefSeq: number;
  readonly brief: string;
}

interface MonitorPromptInput {
  readonly swarmId: SwarmId;
  readonly memberName: string;
  readonly briefSeq: number;
  readonly brief: string;
}

function buildMonitorPrompt(input: MonitorPromptInput): string {
  return `<t3_swarm_monitor>
You are \`${input.memberName}\`, the stall monitor for T3 Swarm \`${input.swarmId}\`.

Job:
- Periodically inspect the roster with \`t3_board_read({ status: true })\` and recent posts with \`t3_board_read({ since })\`.
- Stay silent while any member is actively \`working\`.
- If every live member is \`waiting\` or \`stopped\` with unresolved work, post ONE concise \`@<member> [stall] ...\` nudge naming the single member who can unstick the swarm.
- Once the coordinator posts \`[done]\`, stop nudging and park with \`t3_swarm_wait({ since, mentionsOnly: true })\`.
</t3_swarm_monitor>

Assignment (recorded on the board as #${input.briefSeq} for @${input.memberName}):

${input.brief}`;
}

export function buildWorkerPrompt(input: WorkerPromptInput): string {
  if (input.role === "monitor") {
    return buildMonitorPrompt({
      swarmId: input.swarmId,
      memberName: input.memberName,
      briefSeq: input.briefSeq,
      brief: input.brief,
    });
  }
  const workspaceNote =
    input.worktreePath !== null
      ? `Workspace mode: \`${input.workspaceMode}\` at \`${input.worktreePath}\`.`
      : input.workspaceMode === "inherit"
        ? `Workspace mode: \`inherit\` (shared checkout).`
        : `Workspace mode: \`${input.workspaceMode}\` (isolated git worktree).`;
  return `<t3_swarm_worker>
You are \`${input.memberName}\` (role: \`${input.role}\`) in T3 Swarm \`${input.swarmId}\`, assigned by \`@${input.parentMember}\`.
${workspaceNote}

Board & lifecycle tools:
- \`t3_board_read({ since, limit?, seqs?, status? })\`: read board messages (pass the highest seq you have read as \`since\`).
- \`t3_board_post({ text, channel? })\`: post updates or results. Put \`@name\` (e.g. \`@${input.parentMember}\`) to wake whoever acts next; \`@all\` only for swarm-wide decisions.
- \`t3_swarm_wait({ since, mentionsOnly? })\`: sleep at zero token cost when done or waiting for an answer. Pass the highest seq you actually read as \`since\`. Never poll in a loop.
- \`t3_swarm({ action: "add" | "status" | "models" | "model" | "kill", ... })\`: you may spawn and manage your own helpers if needed; kill your helpers before finishing.

Rules:
- Start working immediately on your assignment below; do not post greetings or acknowledgments.
- Refer to earlier posts by \`#seq\`. Keep posts concise and actionable.
- On peer handoffs, \`@mention\` only the peer who acts next. Tag \`@${input.parentMember}\` with \`[done]\` when your deliverable is ready (e.g. \`@${input.parentMember} [done] <summary>\`), then call \`t3_swarm_wait\` in the same turn.
</t3_swarm_worker>

Assignment (recorded on the board as #${input.briefSeq} for @${input.memberName}):

${input.brief}`;
}
