#!/usr/bin/env node
// G4-перф: EXPLAIN QUERY PLAN и время горячих выборок адаптера на большой
// синтетической БД (план §6: LIMIT ограничивает ответ, а не скан/сортировку).
// Запросы повторяют тексты src/server/db/read-session.ts — при изменении
// адаптера синхронизировать вручную.
// Запуск: node scripts/g4-perf.mjs db=<путь к big/db.sqlite> [manifest=<путь>] [runs=30]
// manifest= указывает manifest.json явно; без него он ищется рядом с db=
// (родитель каталога db=) — отсутствие файла должно давать падение, а не подстановку.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const arg = (name, fallback) => {
  const found = process.argv.slice(2).find((a) => a.startsWith(`${name}=`));
  return found ? found.slice(name.length + 1) : fallback;
};
// Дефолт совпадает с out у g4-synth-db.mjs/g4-adapter-checks.mjs.
const dbPath = arg("db", join(tmpdir(), "lot-map-g4synth", "big", "db.sqlite"));
const runs = Number(arg("runs", "30"));
// manifest.json — из каталога фикстур: по умолчанию это родитель каталога db=,
// явный manifest= переопределяет путь (F5).
const manifestPath = arg("manifest", join(dirname(dbPath), "..", "manifest.json"));
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const sessionId = "sess-g4-big-00";

const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 200 });

const ownToolNames = ["mcp__plugin_lot-map_board__get_board"];
const messageWindow = 200;
const partBudget = 800;
const toolWindow = 200;

const queries = {
  session_row: {
    sql: "SELECT task_type, parent_id, time_created, time_updated, time_deleted, last_outcome FROM session WHERE id = ? AND time_deleted IS NULL",
    bind: [sessionId],
  },
  message_window: {
    sql: `SELECT id, sequence, time_created, time_updated,
                 CASE WHEN json_valid(data) = 1 THEN json_extract(data, '$.role') END AS role,
                 CASE WHEN json_valid(data) = 1 THEN json_extract(data, '$.synthetic') END AS synthetic
          FROM message WHERE session_id = ?
          ORDER BY sequence DESC, time_created DESC, id DESC LIMIT ${messageWindow}`,
    bind: [sessionId],
  },
  parts_of_window: {
    sql: `SELECT id, message_id, sequence, time_created, time_updated,
                 CASE WHEN json_valid(data) = 1 THEN json_extract(data, '$.type') END AS type,
                 CASE WHEN json_valid(data) = 1 THEN json_extract(data, '$.callID') END AS call_id
          FROM part WHERE session_id = ? AND message_id IN (${Array.from({ length: messageWindow }, () => "?").join(",")})
          ORDER BY message_id, sequence LIMIT ${partBudget}`,
    bind: (db) => {
      const ids = db.prepare("SELECT id FROM message WHERE session_id = ? ORDER BY sequence DESC LIMIT 200").all(sessionId).map((r) => r.id);
      return [sessionId, ...ids];
    },
  },
  tool_usage_window: {
    sql: `SELECT tool_call_id, tool_name, status, approval_status, started_at, completed_at, duration_ms, cancelled_by_user
          FROM tool_usage
          WHERE session_id = ? AND (tool_name IS NULL OR tool_name NOT IN (${ownToolNames.map(() => "?").join(",")}))
          ORDER BY started_at DESC, tool_call_id DESC LIMIT ${toolWindow}`,
    bind: [sessionId, ...ownToolNames],
  },
  ring_last_main_turn: {
    sql: "SELECT input_tokens FROM model_usage WHERE session_id = ? AND query_source = 'main_turn' AND status = 'completed' ORDER BY started_at DESC LIMIT 1",
    bind: [sessionId],
  },
};

const out = { db: dbPath, sqlite: db.prepare("SELECT sqlite_version() v").get().v, runs, queries: {} };
for (const [name, query] of Object.entries(queries)) {
  const bind = typeof query.bind === "function" ? query.bind(db) : query.bind;
  const eqp = db.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...bind);
  const stmt = db.prepare(query.sql);
  const times = [];
  for (let i = 0; i < runs; i += 1) {
    const started = performance.now();
    stmt.all(...bind);
    times.push(performance.now() - started);
  }
  times.sort((a, b) => a - b);
  out.queries[name] = {
    eqp: eqp.map((row) => row.detail),
    rows: stmt.all(...bind).length,
    minMs: times[0].toFixed(2),
    p50Ms: times[Math.floor(times.length / 2)].toFixed(2),
    p95Ms: times[Math.floor(times.length * 0.95)].toFixed(2),
    maxMs: times[times.length - 1].toFixed(2),
  };
}
db.close();
console.log(JSON.stringify(out, null, 2));
