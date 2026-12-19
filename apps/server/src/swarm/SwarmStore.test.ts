import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { ProjectId, SwarmId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { BUILD_MIGRATION_HEAD, runMigrations } from "../persistence/Migrations.ts";
import SwarmsMigration from "../persistence/Migrations/165_Swarms.ts";
import * as SwarmStore from "./SwarmStore.ts";

const withMemoryStore = <A, E>(
  use: Effect.Effect<A, E, SwarmStore.SwarmStore | SqlClient.SqlClient>,
) => {
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrated = Layer.effectDiscard(SwarmsMigration);
  return Effect.provide(
    use,
    SwarmStore.layer.pipe(
      Layer.provideMerge(migrated),
      Layer.provideMerge(Layer.merge(database, NodeCrypto.layerSecureRandom)),
    ),
  );
};

it.effect("applies full migration chain through 165_Swarms cleanly on in-memory SQLite", () =>
  Effect.gen(function* () {
    const executed = yield* runMigrations();
    assert.isTrue(BUILD_MIGRATION_HEAD >= 165);
    assert.isTrue(executed.some(([id, name]) => id === 165 && name === "Swarms"));

    const sql = yield* SqlClient.SqlClient;
    const tables = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name IN ('swarms', 'swarm_members', 'swarm_messages')
      ORDER BY name ASC
    `;
    assert.deepEqual(
      tables.map((row) => row.name),
      ["swarm_members", "swarm_messages", "swarms"],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("manages swarm lifecycle, plans, members, cursors, and thread lookup", () =>
  withMemoryStore(
    Effect.gen(function* () {
      const store = yield* SwarmStore.SwarmStore;
      const projectA = ProjectId.make("project:a");
      const projectB = ProjectId.make("project:b");
      const coordThread = ThreadId.make("thread:coord-1");
      const workerThread = ThreadId.make("thread:worker-1");

      const swarm = yield* store.createSwarm({
        id: SwarmId.make("swarm:alpha"),
        coordinatorThreadId: coordThread,
        projectId: projectA,
        title: "Initial Swarm",
      });
      assert.equal(swarm.id, SwarmId.make("swarm:alpha"));
      assert.equal(swarm.headSeq, 0);
      assert.isNull(swarm.plan);

      const other = yield* store.createSwarm({
        coordinatorThreadId: ThreadId.make("thread:coord-2"),
        projectId: projectB,
        title: "Second Swarm",
      });
      const allSwarms = yield* store.listSwarms();
      assert.equal(allSwarms.length, 2);
      const projectASwarms = yield* store.listSwarms(projectA);
      assert.deepEqual(
        projectASwarms.map((entry) => entry.id),
        [swarm.id],
      );
      assert.notEqual(other.id, swarm.id);

      const updatedTitle = yield* store.updateSwarmTitle(swarm.id, "Renamed Swarm");
      assert.equal(updatedTitle?.title, "Renamed Swarm");

      const plan = {
        goal: { title: "Ship swarm", line: "Build contracts and store" },
        tasks: { "1": "Contracts", "2": "Store" },
        threads: [{ id: "t1", title: "Core", goal: "Build layer 1", tasks: ["1", "2"] }],
      };
      const updatedPlan = yield* store.updateSwarmPlan(swarm.id, plan);
      assert.deepEqual(updatedPlan?.plan, plan);

      const coordMember = yield* store.upsertMember({
        swarmId: swarm.id,
        name: "coordinator",
        threadId: coordThread,
        role: "coordinator",
        workspaceMode: "inherit",
        providerInstanceId: "claudeIntelligence",
        model: "claude-opus-5-5",
        modelOptions: [{ id: "effort", value: "high" }],
        intelligenceRoute: "claude/claude-opus-5-5",
        suggestionId: "sug-1",
      });
      assert.equal(coordMember.state, "working");
      assert.equal(coordMember.wakeMode, "working");
      assert.deepEqual(coordMember.modelOptions, [{ id: "effort", value: "high" }]);

      yield* store.upsertMember({
        swarmId: swarm.id,
        name: "builder",
        threadId: workerThread,
        role: "worker",
        parentMember: "coordinator",
        workspaceMode: "share",
        worktreePath: "/tmp/worktree-builder",
      });

      const foundByWorker = yield* store.getSwarmByThread(workerThread);
      assert.equal(foundByWorker?.id, swarm.id);
      const foundMember = yield* store.getMemberByThreadId(workerThread);
      assert.equal(foundMember?.name, "builder");
      assert.equal(foundMember?.worktreePath, "/tmp/worktree-builder");

      const parked = yield* store.updateMember(swarm.id, "builder", {
        state: "waiting",
        wakeMode: "mentions",
        waitSince: 4,
        lastReadSeq: 4,
        lastNudgedSeq: 2,
        lastParkBlockedSeq: 1,
        providerInstanceId: "codexIntelligence",
        model: "gpt-6.3-astra",
        modelOptions: [{ id: "reasoningEffort", value: "medium" }],
      });
      assert.equal(parked?.state, "waiting");
      assert.equal(parked?.wakeMode, "mentions");
      assert.equal(parked?.waitSince, 4);
      assert.equal(parked?.lastReadSeq, 4);
      assert.equal(parked?.lastNudgedSeq, 2);
      assert.equal(parked?.lastParkBlockedSeq, 1);
      assert.equal(parked?.providerInstanceId, "codexIntelligence");
      assert.equal(parked?.model, "gpt-6.3-astra");

      const snapshot = yield* store.getSnapshot(swarm.id);
      assert.equal(snapshot?.members.length, 2);
      assert.equal(snapshot?.swarm.title, "Renamed Swarm");
    }),
  ),
);

it.effect("assigns atomic monotonic seq numbers across concurrent posts", () =>
  withMemoryStore(
    Effect.gen(function* () {
      const store = yield* SwarmStore.SwarmStore;
      const swarm = yield* store.createSwarm({
        id: SwarmId.make("swarm:seq"),
        coordinatorThreadId: ThreadId.make("thread:seq-coord"),
        projectId: ProjectId.make("project:seq"),
        title: "Concurrency Test",
      });

      const posted = yield* Effect.all(
        Array.from({ length: 12 }, (_, index) =>
          store.appendMessage({
            swarmId: swarm.id,
            agent: `worker-${index % 3}`,
            text: `message-${index}`,
            mentions: index % 2 === 0 ? ["coordinator"] : [],
          }),
        ),
        { concurrency: "unbounded" },
      );

      const seqs = posted.map((entry) => entry.seq).toSorted((a, b) => a - b);
      assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

      const reloaded = yield* store.getSwarm(swarm.id);
      assert.equal(reloaded?.headSeq, 12);
    }),
  ),
);

it.effect("supports since/limit, exact seqs, channels, and byte-budget pagination", () =>
  withMemoryStore(
    Effect.gen(function* () {
      const store = yield* SwarmStore.SwarmStore;
      const swarm = yield* store.createSwarm({
        id: SwarmId.make("swarm:board"),
        coordinatorThreadId: ThreadId.make("thread:board-coord"),
        projectId: ProjectId.make("project:board"),
        title: "Board Pagination",
      });

      const m1 = yield* store.appendMessage({
        swarmId: swarm.id,
        agent: "coordinator",
        text: "A".repeat(120),
        kind: "brief",
        mentions: ["worker-1"],
      });
      const m2 = yield* store.appendMessage({
        swarmId: swarm.id,
        agent: "worker-1",
        text: "B".repeat(120),
        mentions: ["coordinator"],
      });
      const m3 = yield* store.appendMessage({
        swarmId: swarm.id,
        agent: "worker-2",
        text: "C".repeat(120),
        channel: "ops",
      });
      const m4 = yield* store.appendMessage({
        swarmId: swarm.id,
        agent: "worker-1",
        text: "D".repeat(120),
      });

      assert.deepEqual([m1.seq, m2.seq, m3.seq, m4.seq], [1, 2, 3, 4]);

      // Exact seqs lookup ignores missing seq 99
      const exact = yield* store.readMessages({ swarmId: swarm.id, seqs: [4, 1, 99] });
      assert.deepEqual(
        exact.messages.map((entry) => entry.seq),
        [1, 4],
      );
      assert.equal(exact.headSeq, 4);
      assert.equal(exact.truncated, false);

      // Channel filter
      const opsOnly = yield* store.readMessages({ swarmId: swarm.id, since: 0, channel: "ops" });
      assert.deepEqual(
        opsOnly.messages.map((entry) => entry.seq),
        [3],
      );

      // Byte-budget pagination walks cleanly from since=0 through headSeq
      const oneMessageBytes = new TextEncoder().encode(JSON.stringify(m1)).byteLength;
      const budget = oneMessageBytes + 40; // fits 1 message, clips the 2nd

      const seen: Array<number> = [];
      let cursor = 0;
      let rounds = 0;
      while (cursor < 4 && rounds < 10) {
        rounds += 1;
        const page = yield* store.readMessages({
          swarmId: swarm.id,
          since: cursor,
          limit: 10,
          maxBytes: budget,
        });
        assert.isTrue(page.messages.length >= 1);
        for (const msg of page.messages) seen.push(msg.seq);
        if (page.nextSince < 4) {
          assert.equal(page.truncated, true);
        }
        assert.isTrue(page.nextSince > cursor);
        cursor = page.nextSince;
      }
      assert.deepEqual(seen, [1, 2, 3, 4]);

      // Recent messages without since returns newest N in oldest-first order
      const recent = yield* store.readMessages({ swarmId: swarm.id, limit: 2 });
      assert.deepEqual(
        recent.messages.map((entry) => entry.seq),
        [3, 4],
      );
      assert.equal(recent.truncated, true);
    }),
  ),
);

it.effect("streams initial snapshot followed by filtered live PubSub updates", () =>
  withMemoryStore(
    Effect.gen(function* () {
      const store = yield* SwarmStore.SwarmStore;
      const swarmA = yield* store.createSwarm({
        id: SwarmId.make("swarm:stream-a"),
        coordinatorThreadId: ThreadId.make("thread:stream-a"),
        projectId: ProjectId.make("project:stream"),
        title: "Stream A",
      });
      const swarmB = yield* store.createSwarm({
        id: SwarmId.make("swarm:stream-b"),
        coordinatorThreadId: ThreadId.make("thread:stream-b"),
        projectId: ProjectId.make("project:stream"),
        title: "Stream B",
      });

      const collectorFiber = yield* store
        .stream(swarmA.id)
        .pipe(Stream.take(4), Stream.runCollect, Effect.forkChild);

      // Yield once so subscription attaches before mutations fire.
      yield* Effect.yieldNow;

      // Noise on swarmB must be filtered out.
      yield* store.appendMessage({
        swarmId: swarmB.id,
        agent: "other",
        text: "ignore me",
      });

      yield* store.updateSwarmTitle(swarmA.id, "Stream A Updated");
      yield* store.upsertMember({
        swarmId: swarmA.id,
        name: "researcher",
        threadId: ThreadId.make("thread:stream-a-worker"),
        role: "worker",
      });
      yield* store.appendMessage({
        swarmId: swarmA.id,
        agent: "researcher",
        text: "hello board",
      });

      const events = yield* Fiber.join(collectorFiber);
      assert.deepEqual(
        events.map((event) => event.type),
        ["snapshot", "swarmUpdated", "memberUpdated", "messagePosted"],
      );
      const last = events[3];
      assert.equal(last?.type, "messagePosted");
      if (last?.type === "messagePosted") {
        assert.equal(last.message.text, "hello board");
        assert.equal(last.message.seq, 1);
      }
    }),
  ),
);
