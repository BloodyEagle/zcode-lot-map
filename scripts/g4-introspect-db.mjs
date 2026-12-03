#!/usr/bin/env node
// Интроспекция схемы session-БД (read-only, только имена/типы/счётчики).
// Никакого контента значений в выводе — только схемы, ключи JSON и агрегаты.
// Запуск: node scripts/g4-introspect-db.mjs db=C:/t/.../db.sqlite
import { DatabaseSync } from "node:sqlite";
import { statSync } from "node:fs";

const arg = (name) => process.argv.slice(2).find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
const dbPath = arg("db");
if (!dbPath) {
  console.error("usage: node scripts/g4-introspect-db.mjs db=<path>");
  process.exit(1);
}
const st = statSync(dbPath);
if (!st.isFile()) {
  console.error("not a file");
  process.exit(1);
}

const db = new DatabaseSync(dbPath, { readOnly: true, allowExtension: false });
const q = (sql) => db.prepare(sql).all();
const q1 = (sql) => db.prepare(sql).get();

const out = { db: { bytes: st.size } };
out.pragma = {
  journal_mode: q1("PRAGMA journal_mode").journal_mode,
  schema_version: q1("PRAGMA schema_version").schema_version,
  user_version: q1("PRAGMA user_version").user_version,
  sqlite_version: q1("SELECT sqlite_version() AS v").v,
};

const tables = q("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").map((r) => r.name);
out.tables = {};
for (const t of tables) {
  const cols = q(`PRAGMA table_info(${JSON.stringify(t)})`).map((c) => ({
    name: c.name,
    type: c.type,
    notnull: c.notnull,
    pk: c.pk,
  }));
  const idx = q(`PRAGMA index_list(${JSON.stringify(t)})`).map((i) => ({ name: i.name, unique: i.unique }));
  let count = null;
  try {
    count = q1(`SELECT count(*) AS c FROM ${JSON.stringify(t)}`).c;
  } catch {
    count = null;
  }
  out.tables[t] = { count, columns: cols, indexes: idx };
}

// Агрегаты по важным таблицам: только распределения типов/ключей, без значений.
const safe = (fn) => {
  try {
    return fn();
  } catch (e) {
    return { error: String(e.message).slice(0, 120) };
  }
};

const has = (t) => Object.prototype.hasOwnProperty.call(out.tables, t);

if (has("session")) {
  out.sessionAggregates = safe(() => q1(
    "SELECT count(*) AS total," +
    " sum(CASE WHEN parent_id IS NOT NULL THEN 1 ELSE 0 END) AS withParent," +
    " sum(CASE WHEN workspace_id IS NOT NULL AND workspace_id != '' THEN 1 ELSE 0 END) AS withWorkspace" +
    " FROM session"
  ));
  out.sessionTaskTypes = safe(() => q(
    "SELECT COALESCE(task_type,'(null)') AS task_type, count(*) AS c FROM session GROUP BY 1 ORDER BY c DESC"
  ));
  out.sessionTimeKinds = safe(() => q(
    "SELECT typeof(time_created) AS kind, count(*) AS c FROM session GROUP BY 1" +
    " UNION ALL SELECT 'upd:' || typeof(time_updated), count(*) FROM session GROUP BY typeof(time_updated)"
  ));
}

if (has("message")) {
  out.messageRoles = safe(() => {
    // пробуем и колонку role, и JSON $.role
    const cols = out.tables.message.columns.map((c) => c.name);
    if (cols.includes("role")) return q("SELECT role, count(*) AS c FROM message GROUP BY 1");
    return q("SELECT json_extract(data,'$.role') AS role, count(*) AS c FROM message GROUP BY 1");
  });
  out.messageDataKeys = safe(() => q(
    "SELECT je.key AS k, count(*) AS c FROM message m, json_each(m.data) je GROUP BY 1 ORDER BY c DESC LIMIT 40"
  ));
}

if (has("part")) {
  out.partTypes = safe(() => q(
    "SELECT json_extract(data,'$.type') AS t, count(*) AS c FROM part GROUP BY 1 ORDER BY c DESC"
  ));
  out.partToolKeys = safe(() => q(
    "SELECT je.key AS k, count(*) AS c FROM part p, json_each(p.data) je" +
    " WHERE json_extract(p.data,'$.type')='tool' GROUP BY 1 ORDER BY c DESC LIMIT 40"
  ));
  out.partToolStateKeys = safe(() => q(
    "SELECT je.key AS k, count(*) AS c FROM part p, json_each(json_extract(p.data,'$.state')) je" +
    " WHERE json_extract(p.data,'$.type')='tool' GROUP BY 1 ORDER BY c DESC LIMIT 40"
  ));
  out.partToolStateTimeKeys = safe(() => q(
    "SELECT je.key AS k, count(*) AS c FROM part p, json_each(json_extract(p.data,'$.state.time')) je" +
    " WHERE json_extract(p.data,'$.type')='tool' GROUP BY 1 ORDER BY c DESC LIMIT 20"
  ));
}

if (has("tool_usage")) {
  out.toolUsageStatus = safe(() => {
    const cols = out.tables.tool_usage.columns.map((c) => c.name);
    const statusCol = cols.includes("status") ? "status" : null;
    return statusCol ? q(`SELECT ${statusCol} AS s, count(*) AS c FROM tool_usage GROUP BY 1`) : { note: "no status column" };
  });
}

if (has("model_usage")) {
  out.modelUsageSources = safe(() => {
    const cols = out.tables.model_usage.columns.map((c) => c.name);
    return cols.includes("query_source")
      ? q("SELECT query_source, count(*) AS c FROM model_usage GROUP BY 1")
      : { note: "no query_source column" };
  });
}

console.log(JSON.stringify(out, null, 2));
db.close();
