import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Persistent state for native T3 Code agent swarms: swarm metadata, member roster & wake cursors,
 * and the ordered shared message board.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS swarms (
      id TEXT PRIMARY KEY,
      coordinator_thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      plan_json TEXT,
      head_seq INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS swarms_coordinator_thread_idx
    ON swarms (coordinator_thread_id)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS swarms_project_updated_idx
    ON swarms (project_id, updated_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS swarm_members (
      swarm_id TEXT NOT NULL,
      name TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      role TEXT NOT NULL,
      parent_member TEXT,
      workspace_mode TEXT NOT NULL,
      worktree_path TEXT,
      state TEXT NOT NULL,
      wake_mode TEXT NOT NULL,
      wait_since INTEGER NOT NULL DEFAULT 0,
      last_read_seq INTEGER NOT NULL DEFAULT 0,
      last_nudged_seq INTEGER NOT NULL DEFAULT 0,
      last_park_blocked_seq INTEGER NOT NULL DEFAULT 0,
      provider_instance_id TEXT,
      model TEXT,
      model_options_json TEXT NOT NULL DEFAULT '[]',
      intelligence_route TEXT,
      suggestion_id TEXT,
      killed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (swarm_id, name),
      UNIQUE (thread_id),
      FOREIGN KEY (swarm_id) REFERENCES swarms (id) ON DELETE CASCADE
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS swarm_members_thread_idx
    ON swarm_members (thread_id)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS swarm_messages (
      swarm_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      agent TEXT NOT NULL,
      text TEXT NOT NULL,
      kind TEXT NOT NULL,
      mentions_json TEXT NOT NULL DEFAULT '[]',
      channel TEXT NOT NULL DEFAULT 'default',
      request_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (swarm_id, seq),
      FOREIGN KEY (swarm_id) REFERENCES swarms (id) ON DELETE CASCADE
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS swarm_messages_channel_seq_idx
    ON swarm_messages (swarm_id, channel, seq)
  `;
});
