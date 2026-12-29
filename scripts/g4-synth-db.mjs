#!/usr/bin/env node
// Генератор синтетических БД для G4 (план §3.4, §6). Все данные синтетические.
// Запуск: node scripts/g4-synth-db.mjs out=<каталог> [wipe=1]
// out= — новый каталог или каталог с маркером .g4-synth-fixtures (см. защиту ниже);
// wipe=1 разрешён только для своего/пустого/явно разрешённого каталога и никогда
// не отменяет отказ для junction-псевдонима защищённого расположения.
// Канарки лежат ТОЛЬКО в запрещённых полях (тексты, аргументы, ошибки, title)
// и вне репозитория; в ответах, DOM, ошибках и логах их быть не должно.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, rmSync, copyFileSync, writeFileSync, readdirSync, statSync, realpathSync } from "node:fs";
import { dirname, join, parse, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir, tmpdir } from "node:os";

const arg = (name, fallback) => {
  const found = process.argv.slice(2).find((a) => a.startsWith(`${name}=`));
  return found ? found.slice(name.length + 1) : fallback;
};

// --- защита выходного каталога (F1, ревью PR #1) ---
// Маркер ставится генератором сразу после создания каталога: по нему отличаем
// свой каталог (пересоздаём без флага) от чужого (отказ без wipe=1).
const MARKER_FILE = ".g4-synth-fixtures";
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Нормализация пути для сравнения: абсолютный, на Windows — нижний регистр. */
function normalizePath(p) {
  const abs = resolve(p);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

/** true, если candidate — корень ФС, совпадает с base или является его предком. */
export function isProtectedPath(candidate, bases) {
  const cand = normalizePath(candidate);
  if (cand === parse(cand).root) return true;
  return bases.some((base) => {
    const normalizedBase = normalizePath(base);
    return cand === normalizedBase || normalizedBase.startsWith(cand.endsWith(sep) ? cand : `${cand}${sep}`);
  });
}

/** Решение по выходному каталогу, не изменяя файловую систему.
 *  action: create | empty | owned (есть маркер) | wipe (только явное wipe=1). */
export function planOutDirectory(rawOut, { wipe = false, protectedPaths = [] } = {}) {
  const outPath = resolve(rawOut);
  if (isProtectedPath(outPath, protectedPaths)) {
    return { ok: false, action: null, reason: `out — защищённое расположение (корень ФС либо дом/репозиторий/текущий каталог или их предок): ${outPath}` };
  }
  let stat = null;
  try {
    stat = statSync(outPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (stat !== null && !stat.isDirectory()) {
    return { ok: false, action: null, reason: `out существует и не является каталогом: ${outPath}` };
  }
  if (stat === null) return { ok: true, action: "create" };
  const entries = readdirSync(outPath);
  if (entries.includes(MARKER_FILE)) return { ok: true, action: "owned" };
  if (entries.length === 0) return { ok: true, action: "empty" };
  if (wipe) return { ok: true, action: "wipe" };
  return { ok: false, action: null, reason: `out — непустой чужой каталог без ${MARKER_FILE}; отказ (wipe=1 для очистки): ${outPath}` };
}

// Реальный путь выходного каталога: junction/симлинк на защищённое расположение
// отклоняется даже с wipe=1. Для несуществующего пути берётся ближайший
// существующий предок по реальному пути + остаток лексического пути, поэтому
// новый каталог под junction-предком создаётся по реальному пути, а не через ссылку.
const resolveRealOrNearest = (raw) => {
  const absolute = resolve(raw);
  try {
    return realpathSync.native(absolute);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const missing = [];
  let current = absolute;
  for (;;) {
    const parent = dirname(current);
    if (parent === current) return absolute;
    missing.unshift(parse(current).base);
    try {
      return join(realpathSync.native(parent), ...missing);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      current = parent;
    }
  }
};

// Дефолт — кроссплатформенный (tmpdir), тот же, что у g4-adapter-checks.mjs,
// чтобы харнесс без явного out= генерировал фикстуры и читал их из одного места.
const out = resolveRealOrNearest(arg("out", join(tmpdir(), "lot-map-g4synth")));
const wipeRequested = arg("wipe", null) === "1";
// uiSession=<id> — QA-режим: дополнительно создать С НУЛЯ отдельную SQLite для
// UI-прогона Desktop (один сохранённый чат, события с канарками). Профиль не
// копируется и в него не пишется; обычные фикстуры не затрагивает.
const uiSessionId = arg("uiSession", null);

// Сравнение — реальными путями (realpath, с учётом junction), а не строками.
const realPath = (p) => {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
};
const plan = planOutDirectory(out, {
  wipe: wipeRequested,
  protectedPaths: [homedir(), process.cwd(), REPO_ROOT].map(realPath),
});
if (!plan.ok) {
  console.error(`g4-synth: ${plan.reason}`);
  process.exit(2);
}
// Очистка — только после проверок и только для своего/пустого/явно разрешённого каталога.
if (plan.action !== "create") rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
writeFileSync(join(out, MARKER_FILE), "");

const CANARIES = {
  prompt: "CANARY-PROMPT-TEXT",
  args: "CANARY-TOOL-ARGUMENTS",
  toolError: "CANARY-TOOL-ERROR",
  title: "CANARY-SESSION-TITLE",
  sessionUuid: "a1b2c3d4-11aa-22bb-33cc-44dd55ee66ff",
  directory: "CANARY-DIRECTORY",
  mcpName: "CANARY-MCP-SERVER-NAME",
  toolOutput: "CANARY-TOOL-OUTPUT",
};

const BASE = Date.parse("2026-11-28T09:00:00.000Z");
let clock = BASE;
const t = (step) => BASE + step * 1000;

/** Схема model_usage — единственный источник правды: порядок и типы колонок.
 *  Один и тот же список кормит CREATE TABLE, INSERT и частичные схемы. */
const MODEL_USAGE_COLUMNS = [
  "id", "session_id", "turn_id", "query_source", "provider_id", "model_id",
  "mode", "status", "started_at", "first_token_at", "completed_at", "input_tokens", "output_tokens",
];
const MODEL_USAGE_COLUMN_TYPES = {
  id: "TEXT PRIMARY KEY",
  session_id: "TEXT NOT NULL",
  turn_id: "TEXT",
  query_source: "TEXT",
  provider_id: "TEXT",
  model_id: "TEXT",
  mode: "TEXT",
  status: "TEXT",
  started_at: "INTEGER",
  first_token_at: "INTEGER",
  completed_at: "INTEGER",
  input_tokens: "INTEGER",
  output_tokens: "INTEGER",
};
/** Соответствие колонок ключам объекта-строки в insertModelUsage. */
const MODEL_USAGE_VALUE_KEYS = {
  id: "id",
  session_id: "sessionId",
  turn_id: "turnId",
  query_source: "querySource",
  provider_id: "providerId",
  model_id: "modelId",
  mode: "mode",
  status: "status",
  started_at: "started",
  first_token_at: "firstToken",
  completed_at: "completed",
  input_tokens: "inputTokens",
  output_tokens: "outputTokens",
};

/** Схема turn_usage (0010_usage_observability): только поля, которые читает
 *  адаптер. Первичный ключ — как в реальной схеме. */
const TURN_USAGE_COLUMNS = [
  "session_id", "turn_id", "status", "started_at", "first_model_start_at",
  "first_token_at", "completed_at",
];
const TURN_USAGE_COLUMN_TYPES = {
  session_id: "TEXT NOT NULL",
  turn_id: "TEXT",
  status: "TEXT",
  started_at: "INTEGER",
  first_model_start_at: "INTEGER",
  first_token_at: "INTEGER",
  completed_at: "INTEGER",
};
const TURN_USAGE_VALUE_KEYS = {
  session_id: "sessionId",
  turn_id: "turnId",
  status: "status",
  started_at: "started",
  first_model_start_at: "firstModelStart",
  first_token_at: "firstToken",
  completed_at: "completed",
};

/** Схема снимена с реальной БД 4.0.0 (schema v176): только нужные колонки,
 *  полный состав схемы адаптеру не требуется — он проверяет проекцию. */
const SCHEMA_SQL = `
CREATE TABLE session (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  workspace_id TEXT,
  parent_id TEXT,
  directory TEXT,
  title TEXT,
  time_created INTEGER NOT NULL,
  time_updated INTEGER NOT NULL,
  time_compacting INTEGER,
  time_archived INTEGER,
  task_type TEXT,
  time_deleted INTEGER,
  last_outcome TEXT
);
CREATE INDEX session_parent_idx ON session(parent_id);
CREATE TABLE message (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  time_created INTEGER NOT NULL,
  time_updated INTEGER NOT NULL,
  data TEXT NOT NULL,
  sequence INTEGER NOT NULL
);
CREATE INDEX message_session_sequence_idx ON message(session_id, sequence);
CREATE TABLE part (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  time_created INTEGER NOT NULL,
  time_updated INTEGER NOT NULL,
  data TEXT NOT NULL,
  sequence INTEGER NOT NULL
);
CREATE INDEX part_session_message_sequence_idx ON part(session_id, message_id, sequence);
CREATE INDEX part_message_sequence_idx ON part(message_id, sequence);
CREATE TABLE tool_usage (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn_id TEXT,
  tool_call_id TEXT NOT NULL,
  tool_name TEXT,
  approval_status TEXT,
  status TEXT,
  started_at INTEGER,
  completed_at INTEGER,
  duration_ms INTEGER,
  cancelled_by_user INTEGER,
  error_message TEXT
);
CREATE UNIQUE INDEX tool_usage_session_tool_call_idx ON tool_usage(session_id, tool_call_id);
CREATE INDEX tool_usage_started_tool_idx ON tool_usage(started_at, tool_name);
CREATE TABLE model_usage (
  ${MODEL_USAGE_COLUMNS.map((column) => `${column} ${MODEL_USAGE_COLUMN_TYPES[column]}`).join(",\n  ")}
);
CREATE INDEX model_usage_session_turn_idx ON model_usage(session_id, turn_id);
CREATE INDEX model_usage_query_source_idx ON model_usage(query_source);
CREATE TABLE turn_usage (
  ${TURN_USAGE_COLUMNS.map((column) => `${column} ${TURN_USAGE_COLUMN_TYPES[column]}`).join(",\n  ")},
  PRIMARY KEY (session_id, turn_id)
);
CREATE TABLE session_runtime_presence (
  session_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  process_id INTEGER NOT NULL,
  PRIMARY KEY (session_id, owner_id)
);
`;

function openDb(path, journal) {
  const db = new DatabaseSync(path);
  if (journal === "wal") db.exec("PRAGMA journal_mode=WAL");
  if (journal === "delete") db.exec("PRAGMA journal_mode=DELETE");
  db.exec(SCHEMA_SQL);
  return db;
}

function addSession(db, { id, taskType, parentId, directory, title, created, updated, lastOutcome }) {
  db.prepare(
    "INSERT INTO session (id, project_id, workspace_id, parent_id, directory, title, time_created, time_updated, task_type, last_outcome) VALUES (?,NULL,NULL,?,?,?,?,?,?,?)",
  ).run(id, parentId ?? null, directory ?? null, title ?? null, created, updated, taskType, lastOutcome ?? null);
}

/** Признак «runtime сессии жив» — как хост пишет в session_runtime_presence.
 *  owner_id синтетический (без UUID), в снимок не читается. */
function addPresence(db, sessionId) {
  db.prepare(
    "INSERT INTO session_runtime_presence (session_id, owner_id, process_id) VALUES (?,?,?)",
  ).run(sessionId, "synth-owner", 4242);
}

function addMessage(db, { id, sessionId, sequence, role, time, synthetic, text, extra }) {
  const data = {
    role,
    agent: "zcode-agent",
    time: new Date(time).toISOString(),
    // Хост пишет finish у завершённых assistant-сообщений (0.3.11): фикстуры
    // по умолчанию «закрыты», открытый ход задаётся явно через extra.
    ...(role === "assistant" ? { finish: "stop" } : {}),
    ...(synthetic === undefined ? {} : { synthetic }),
    // Канарка в запрещённом поле: текст не читается и не выходит в DTO.
    ...(text === undefined ? {} : { preview: text }),
    ...(extra ?? {}),
  };
  db.prepare(
    "INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?,?,?,?,?,?)",
  ).run(id, sessionId, time, time, JSON.stringify(data), sequence);
}

function addToolPart(db, { id, messageId, sessionId, sequence, callId, tool, status, start, end, input, output, childSessionId, noCallId, corrupted, timeCreated, timeUpdated }) {
  const state = {
    status,
    time: { start: new Date(start).toISOString(), ...(end === undefined ? {} : { end: new Date(end).toISOString() }) },
    // Канарки в запрещённых полях: аргументы и output не читаются.
    ...(input === undefined ? {} : { input }),
    ...(output === undefined ? {} : { output }),
  };
  const data = {
    ...(corrupted ? undefined : { type: "tool" }),
    ...(noCallId ? {} : { callID: callId }),
    tool,
    state,
    ...(childSessionId === undefined ? {} : { metadata: { childSessionId } }),
  };
  const payload = corrupted ? '{"type":"to' : JSON.stringify(data);
  db.prepare(
    "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?,?,?,?,?,?,?)",
  ).run(id, messageId, sessionId, timeCreated, timeUpdated, payload, sequence);
}

function addToolUsage(db, { id, sessionId, callId, tool, status, approval, started, completed, durationMs, cancelled, errorMessage }) {
  db.prepare(
    "INSERT INTO tool_usage (id, session_id, turn_id, tool_call_id, tool_name, approval_status, status, started_at, completed_at, duration_ms, cancelled_by_user, error_message) VALUES (?,?,NULL,?,?,?,?,?,?,?,?,?)",
  ).run(id, sessionId, callId, tool, approval ?? "allowed", status, started ?? null, completed ?? null, durationMs ?? null, cancelled === undefined ? 0 : cancelled, errorMessage ?? null);
}

// --- профиль 1: A и B одной папки, C другой, пустой, fork, ребёнок ---

const p1Dir = join(out, "profile1");
mkdirSync(p1Dir, { recursive: true });
const db1 = openDb(join(p1Dir, "db.sqlite"), "wal");

const A = "sess-g4-AAA-synth";
const B = "sess-g4-BBB-synth";
const C = "sess-g4-CCC-synth";
const E = "sess-g4-EEE-empty";
const F = "sess-g4-FFF-fork";
const CS = "sess-g4-CS-child";
const M = "sess-g4-MAP-classify";
const DIR_ONE = "C:\\synth\\ws-one";
const DIR_OTHER = "C:\\synth\\ws-other";

addSession(db1, { id: A, taskType: "interactive", directory: DIR_ONE, title: CANARIES.title, created: t(0), updated: t(120) });
addSession(db1, { id: B, taskType: "interactive", directory: DIR_ONE, title: "synth-b", created: t(200), updated: t(260) });
addSession(db1, { id: C, taskType: "interactive", directory: DIR_OTHER, title: "synth-c", created: t(300), updated: t(340) });
// directory не читается адаптером (SessionScalars без него) — канарка в этом поле
// безопасна для сценария «пустой привязанный чат» и проверяется как источник.
addSession(db1, { id: E, taskType: "interactive", directory: CANARIES.directory, title: "synth-empty", created: t(360), updated: t(360) });
addSession(db1, { id: F, taskType: "fork", parentId: A, directory: DIR_ONE, title: "synth-fork", created: t(400), updated: t(430) });
addSession(db1, { id: CS, taskType: "subagent_child", parentId: A, directory: DIR_ONE, title: "synth-child", created: t(100), updated: t(110), lastOutcome: "completed" });
// Чат M: только классификация инструментов (этап 4, §2). По одному случаю на
// каждую строку белого списка + отрицательные контроли.
addSession(db1, { id: M, taskType: "interactive", directory: DIR_ONE, title: "synth-map", created: t(700), updated: t(760) });

// Чат A: различимые события, все классы правил объединения и статусов.
addMessage(db1, { id: "msg-a1", sessionId: A, sequence: 1, role: "user", time: t(1), text: CANARIES.prompt });
addMessage(db1, { id: "msg-a2", sessionId: A, sequence: 2, role: "assistant", time: t(2) });
addMessage(db1, { id: "msg-a3", sessionId: A, sequence: 3, role: "assistant", time: t(10), extra: { synthetic: undefined } });

addToolPart(db1, { id: "prt-a-bash", messageId: "msg-a2", sessionId: A, sequence: 1, callId: "call-a-bash", tool: "Bash", status: "completed", start: t(3), end: t(5), input: CANARIES.args, output: CANARIES.toolOutput, timeCreated: t(3), timeUpdated: t(5) });
addToolUsage(db1, { id: "tu-a-bash", sessionId: A, callId: "call-a-bash", tool: "Bash", status: "completed", started: t(3), completed: t(5), durationMs: 2000 });
// Длинный незавершённый вызов.
addToolPart(db1, { id: "prt-a-long", messageId: "msg-a2", sessionId: A, sequence: 2, callId: "call-a-long", tool: "Bash", status: "running", start: t(6), timeCreated: t(6), timeUpdated: t(6) });
addToolUsage(db1, { id: "tu-a-long", sessionId: A, callId: "call-a-long", tool: "Bash", status: "running", started: t(6) });
// Мгновенный вызов.
addToolPart(db1, { id: "prt-a-read", messageId: "msg-a2", sessionId: A, sequence: 3, callId: "call-a-read", tool: "Read", status: "completed", start: t(7), end: t(7), timeCreated: t(7), timeUpdated: t(7) });
addToolUsage(db1, { id: "tu-a-read", sessionId: A, callId: "call-a-read", tool: "Read", status: "completed", started: t(7), completed: t(7), durationMs: 0 });
// Отказ права: только tool_usage, approval denied.
addToolUsage(db1, { id: "tu-a-deny", sessionId: A, callId: "call-a-deny", tool: "Write", status: "denied", approval: "denied", started: t(8) });
// Неизвестный инструмент: только part → станция other. Канарка в part.data.tool:
// сырое имя не попадает в DTO (classifyTool отдаёт только station/labelKey).
addToolPart(db1, { id: "prt-a-zorg", messageId: "msg-a3", sessionId: A, sequence: 1, callId: "call-a-zorg", tool: CANARIES.mcpName, status: "completed", start: t(11), end: t(12), timeCreated: t(11), timeUpdated: t(12) });
// Неизвестный статус tool_usage → unknown.
addToolUsage(db1, { id: "tu-a-weird", sessionId: A, callId: "call-a-weird", tool: "Bash", status: "weird-status", started: t(13) });
// Конфликт статусов: part running против tool_usage terminal → done.
addToolPart(db1, { id: "prt-a-conflict", messageId: "msg-a3", sessionId: A, sequence: 2, callId: "call-a-conflict", tool: "Grep", status: "running", start: t(14), timeCreated: t(14), timeUpdated: t(15) });
addToolUsage(db1, { id: "tu-a-conflict", sessionId: A, callId: "call-a-conflict", tool: "Grep", status: "completed", started: t(14), completed: t(15), durationMs: 1000 });
// Дубликат части одного вызова → одна запись события.
addToolPart(db1, { id: "prt-a-dup-1", messageId: "msg-a3", sessionId: A, sequence: 3, callId: "call-a-dup", tool: "Edit", status: "running", start: t(16), timeCreated: t(16), timeUpdated: t(16) });
addToolPart(db1, { id: "prt-a-dup-2", messageId: "msg-a3", sessionId: A, sequence: 4, callId: "call-a-dup", tool: "Edit", status: "completed", start: t(16), end: t(17), timeCreated: t(16), timeUpdated: t(17) });
addToolUsage(db1, { id: "tu-a-dup", sessionId: A, callId: "call-a-dup", tool: "Edit", status: "completed", started: t(16), completed: t(17), durationMs: 1000 });
// Part без callID: объединить не с чем — своя запись.
addToolPart(db1, { id: "prt-a-nocall", messageId: "msg-a3", sessionId: A, sequence: 5, callId: null, tool: "Glob", status: "completed", start: t(18), end: t(18), noCallId: true, timeCreated: t(18), timeUpdated: t(18) });
// Непарная строка только в tool_usage.
addToolUsage(db1, { id: "tu-a-orphan", sessionId: A, callId: "call-a-orphan", tool: "WebFetch", status: "completed", started: t(19), completed: t(20), durationMs: 1000 });
// Непарный running в tool_usage (завершения нет — unknown нельзя путать с done).
addToolUsage(db1, { id: "tu-a-orphan-run", sessionId: A, callId: "call-a-orphan-run", tool: "Skill", status: "running", started: t(21) });
// ChildSession: проверенная связь (metadata.childSessionId + parent_id + тип).
addToolPart(db1, { id: "prt-a-agent", messageId: "msg-a3", sessionId: A, sequence: 6, callId: "call-a-agent", tool: "Agent", status: "completed", start: t(22), end: t(23), childSessionId: CS, timeCreated: t(22), timeUpdated: t(23) });
addToolUsage(db1, { id: "tu-a-agent", sessionId: A, callId: "call-a-agent", tool: "Agent", status: "completed", started: t(22), completed: t(23), durationMs: 1000 });
// Agent без подтверждённого родителя: childSession-события не будет. Канарка —
// UUID в metadata.childSessionId непроверенной связи (связь остаётся невалидной).
addToolPart(db1, { id: "prt-a-agent-bad", messageId: "msg-a3", sessionId: A, sequence: 7, callId: "call-a-agent-bad", tool: "Agent", status: "completed", start: t(24), end: t(25), childSessionId: CANARIES.sessionUuid, timeCreated: t(24), timeUpdated: t(25) });
addToolUsage(db1, { id: "tu-a-agent-bad", sessionId: A, callId: "call-a-agent-bad", tool: "Agent", status: "completed", started: t(24), completed: t(25), durationMs: 1000 });
// Повреждённый JSON части — не должен ломать снимок.
addToolPart(db1, { id: "prt-a-corrupt", messageId: "msg-a3", sessionId: A, sequence: 8, callId: "call-a-corrupt", tool: "Bash", status: "completed", start: t(26), end: t(27), corrupted: true, timeCreated: t(26), timeUpdated: t(27) });
// Кольцо: последний успешный main_turn.
db1.prepare("INSERT INTO model_usage (id, session_id, turn_id, query_source, provider_id, model_id, mode, status, started_at, completed_at, input_tokens, output_tokens) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
  .run("mu-a-1", A, "turn-a1", "main_turn", "synth-provider", "synth-model", "build", "completed", t(2), t(9), 12000, 500);
db1.prepare("INSERT INTO model_usage (id, session_id, turn_id, query_source, provider_id, model_id, mode, status, started_at, completed_at, input_tokens, output_tokens) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
  .run("mu-a-2", A, "turn-a1", "session_title", "synth-provider", "synth-model", "build", "completed", t(2), t(9), 1000, 50);

// Чат B той же папки: другой набор событий (ошибка модельного шага + Write).
addMessage(db1, { id: "msg-b1", sessionId: B, sequence: 1, role: "user", time: t(201) });
addMessage(db1, { id: "msg-b2", sessionId: B, sequence: 2, role: "assistant", time: t(202) });
addToolPart(db1, { id: "prt-b-write", messageId: "msg-b2", sessionId: B, sequence: 1, callId: "call-b-write", tool: "Write", status: "completed", start: t(203), end: t(204), timeCreated: t(203), timeUpdated: t(204) });
addToolUsage(db1, { id: "tu-b-write", sessionId: B, callId: "call-b-write", tool: "Write", status: "error", started: t(203), completed: t(204), errorMessage: CANARIES.toolError });

// Чат C другой папки: user + WebFetch (network).
addMessage(db1, { id: "msg-c1", sessionId: C, sequence: 1, role: "user", time: t(301) });
addMessage(db1, { id: "msg-c2", sessionId: C, sequence: 2, role: "assistant", time: t(302) });
addToolPart(db1, { id: "prt-c-fetch", messageId: "msg-c2", sessionId: C, sequence: 1, callId: "call-c-fetch", tool: "WebFetch", status: "completed", start: t(303), end: t(304), timeCreated: t(303), timeUpdated: t(304) });
addToolUsage(db1, { id: "tu-c-fetch", sessionId: C, callId: "call-c-fetch", tool: "WebFetch", status: "completed", started: t(303), completed: t(304), durationMs: 1000 });

// Fork F: свои события, не родителя A.
addMessage(db1, { id: "msg-f1", sessionId: F, sequence: 1, role: "user", time: t(401) });
addMessage(db1, { id: "msg-f2", sessionId: F, sequence: 2, role: "assistant", time: t(402) });
addToolPart(db1, { id: "prt-f-edit", messageId: "msg-f2", sessionId: F, sequence: 1, callId: "call-f-edit", tool: "Edit", status: "completed", start: t(403), end: t(404), timeCreated: t(403), timeUpdated: t(404) });
addToolUsage(db1, { id: "tu-f-edit", sessionId: F, callId: "call-f-edit", tool: "Edit", status: "completed", started: t(403), completed: t(404), durationMs: 1000 });

// Ребёнок CS: своя история — она не входит в снимок родителя (глубина 1).
addMessage(db1, { id: "msg-cs1", sessionId: CS, sequence: 1, role: "user", time: t(101) });
addMessage(db1, { id: "msg-cs2", sessionId: CS, sequence: 2, role: "assistant", time: t(102) });

// Чат M: фикстуры классификации. Канарок нет — имена проверяются как есть.
addMessage(db1, { id: "msg-m1", sessionId: M, sequence: 1, role: "user", time: t(701) });
addMessage(db1, { id: "msg-m2", sessionId: M, sequence: 2, role: "assistant", time: t(702) });
const CLASSIFY_CASES = [
  // AskUserQuestion — станция You (регистр имени отличается от белого списка).
  ["AskUserQuestion", "you"],
  // Префиксы MCP-серверов.
  ["mcp__codegraph__explore", "codegraph"],
  ["mcp__plugin_documents_documents__read_document", "documents"],
  ["mcp__plugin_pdf_pdf__get_view", "pdf"],
  ["mcp__plugin_spreadsheets_spreadsheets__get_view", "spreadsheets"],
  ["mcp__plugin_presentations_presentations__get_view", "presentations"],
  ["mcp__node_repl__js", "node-repl"],
  ["mcp__web_reader__fetch", "web-reader"],
  ["mcp__plugin_image-search_image_search__search_image", "image-search"],
  ["mcp__megamemory__list_sessions", "megamemory"],
  // Встроенные имена и суффиксы сессий.
  ["sendmessage", "sendmessage"],
  ["deletesession", "deletesession"],
  ["listsessions", "listsessions"],
  // Отрицательный контроль: незнакомый MCP-сервер остаётся other.
  ["mcp__unknown-server__x", "unknown-mcp"],
];
CLASSIFY_CASES.forEach(([tool, slug], index) => {
  const callId = `call-m-${slug}`;
  const start = t(710 + index * 2);
  const end = t(711 + index * 2);
  addToolPart(db1, { id: `prt-m-${slug}`, messageId: "msg-m2", sessionId: M, sequence: index + 1, callId, tool, status: "completed", start, end, timeCreated: start, timeUpdated: end });
  addToolUsage(db1, { id: `tu-m-${slug}`, sessionId: M, callId, tool, status: "completed", started: start, completed: end, durationMs: 1000 });
});

// --- Признаки работы модели (§3): фиксированная «сейчас» NOW ---
// Часы приходит сервер через ZCODE_LOT_MAP_NOW_MS (manifest.nowMs), поэтому
// свежесть строк детерминирована. Пишутся только разрешённые скаляры.
const NOW = t(3600);
const F1 = "sess-g4-LIVE-f1-flight";
const F2 = "sess-g4-LIVE-f2-writing";
const F3 = "sess-g4-LIVE-f3-stale-flight";
const F4 = "sess-g4-LIVE-f4-completed";
const F5 = "sess-g4-LIVE-f5-own-noise";

const insertModelUsage = (db, row) => {
  const values = MODEL_USAGE_COLUMNS.map((column) => {
    // Исторически строки без явного источника — это main_turn.
    if (column === "query_source" && row.querySource === undefined) return "main_turn";
    const key = MODEL_USAGE_VALUE_KEYS[column];
    return row[key] ?? null;
  });
  db.prepare(
    `INSERT INTO model_usage (${MODEL_USAGE_COLUMNS.join(", ")}) VALUES (${MODEL_USAGE_COLUMNS.map(() => "?").join(", ")})`,
  ).run(...values);
};

const insertTurnUsage = (db, row) => {
  const values = TURN_USAGE_COLUMNS.map((column) => {
    const key = TURN_USAGE_VALUE_KEYS[column];
    return row[key] ?? null;
  });
  db.prepare(
    `INSERT INTO turn_usage (${TURN_USAGE_COLUMNS.join(", ")}) VALUES (${TURN_USAGE_COLUMNS.map(() => "?").join(", ")})`,
  ).run(...values);
};

// F1: запрос в полёте (открытая строка с первым токеном), сообщение старое.
addSession(db1, { id: F1, taskType: "interactive", directory: DIR_ONE, title: "synth-live-f1", created: t(3400), updated: NOW });
addMessage(db1, { id: "msg-l1-u", sessionId: F1, sequence: 1, role: "user", time: t(3401) });
addMessage(db1, { id: "msg-l1-a", sessionId: F1, sequence: 2, role: "assistant", time: t(3402) });
insertModelUsage(db1, { id: "mu-l1-open", sessionId: F1, status: "running", started: NOW - 120_000, firstToken: NOW - 119_000, completed: null });

// F2: свежее обновление assistant-сообщения и его части, без строки в полёте.
addSession(db1, { id: F2, taskType: "interactive", directory: DIR_ONE, title: "synth-live-f2", created: t(3410), updated: NOW });
addMessage(db1, { id: "msg-l2-u", sessionId: F2, sequence: 1, role: "user", time: t(3411) });
addMessage(db1, { id: "msg-l2-a", sessionId: F2, sequence: 2, role: "assistant", time: NOW - 1_000 });
addToolPart(db1, { id: "prt-l2", messageId: "msg-l2-a", sessionId: F2, sequence: 1, callId: "call-l2", tool: "Bash", status: "completed", start: NOW - 5_000, end: NOW - 4_000, timeCreated: NOW - 500, timeUpdated: NOW - 500 });

// F3: незавершённая строка старше 30 минут — признак не подтверждается.
addSession(db1, { id: F3, taskType: "interactive", directory: DIR_ONE, title: "synth-live-f3", created: t(3420), updated: NOW });
addMessage(db1, { id: "msg-l3-u", sessionId: F3, sequence: 1, role: "user", time: t(3421) });
addMessage(db1, { id: "msg-l3-a", sessionId: F3, sequence: 2, role: "assistant", time: t(3422) });
insertModelUsage(db1, { id: "mu-l3-stale", sessionId: F3, status: "running", started: NOW - 31 * 60_000, completed: null });

// F4: завершённый ход.
addSession(db1, { id: F4, taskType: "interactive", directory: DIR_ONE, title: "synth-live-f4", created: t(3430), updated: NOW });
addMessage(db1, { id: "msg-l4-u", sessionId: F4, sequence: 1, role: "user", time: t(3431) });
addMessage(db1, { id: "msg-l4-a", sessionId: F4, sequence: 2, role: "assistant", time: t(3432) });
insertModelUsage(db1, { id: "mu-l4-done", sessionId: F4, status: "completed", started: NOW - 600_000, completed: NOW - 590_000 });

// F5: собственные строки RPC (tool_usage с именем плагина) не влияют на признак.
addSession(db1, { id: F5, taskType: "interactive", directory: DIR_ONE, title: "synth-live-f5", created: t(3440), updated: NOW });
addMessage(db1, { id: "msg-l5-u", sessionId: F5, sequence: 1, role: "user", time: t(3441) });
addMessage(db1, { id: "msg-l5-a", sessionId: F5, sequence: 2, role: "assistant", time: t(3442) });
insertModelUsage(db1, { id: "mu-l5-done", sessionId: F5, status: "completed", started: NOW - 600_000, completed: NOW - 590_000 });
addToolUsage(db1, { id: "tu-l5-own", sessionId: F5, callId: "call-l5-own", tool: "mcp__plugin_lot-map_board__get_board", status: "running", started: NOW - 1_000 });

// --- 0.3.7: точнее «модель думает/генерирует» (turn_usage/first_token_at) ---
// Приоритет источников: turn_usage → model_usage → свежесть assistant/частей.
// Очередь/до-первого-токена (first_token_at IS NULL дольше MODEL_QUEUE_MS) —
// не генерация, и заполнитель «между шагами» подавляется. Часы — те же NOW.
const MT_QUEUE = "sess-g4-MODEL-thinking-queue";
const MT_GENERATING = "sess-g4-MODEL-thinking-generating";
const MT_THINKING = "sess-g4-MODEL-thinking-reasoning";
const MT_THINKING_LONG = "sess-g4-MODEL-thinking-long";
const MT_THINKING_USAGE = "sess-g4-MODEL-thinking-usage";
const MT_QUEUE_GRACE = "sess-g4-MODEL-queue-grace";
const MT_TERMINAL_USAGE = "sess-g4-MODEL-terminal-usage";
const MT_PAUSE = "sess-g4-MODEL-thinking-pause";
const MT_SERVICE = "sess-g4-MODEL-thinking-service";
const MT_TURN_DONE = "sess-g4-MODEL-thinking-turn-done";
const MT_TURN_DONE_PARTS = "sess-g4-MODEL-thinking-turn-done-parts";
const MT_TOKEN_FRESH = "sess-g4-MODEL-thinking-token-fresh";
const MT_TOKEN_STALE = "sess-g4-MODEL-thinking-token-stale";
const MT_TOKEN_STALE_OPEN = "sess-g4-MODEL-thinking-token-stale-open";
const MT_TURN_PRIORITY = "sess-g4-MODEL-thinking-turn-priority";
const MT_OPEN_TURN = "sess-g4-MODEL-open-turn";
const MT_OPEN_TURN_FLUSHED = "sess-g4-MODEL-open-turn-flushed";
const MT_OPEN_TURN_TOOL = "sess-g4-MODEL-open-turn-tool";
const MT_OPEN_TURN_ENDED = "sess-g4-MODEL-open-turn-ended";
const MT_OPEN_TURN_STALE = "sess-g4-MODEL-open-turn-stale";
const MT_FINISHED_TURN = "sess-g4-MODEL-finished-turn";

// Запрос в очереди: started есть, first_token_at нет, свежий user-триггер.
// Не running, и заполнитель «между шагами» не выдаётся.
addSession(db1, { id: MT_QUEUE, taskType: "interactive", directory: DIR_ONE, title: "synth-mt-queue", created: NOW - 600_000, updated: NOW });
addMessage(db1, { id: "msg-mtq-u", sessionId: MT_QUEUE, sequence: 1, role: "user", time: NOW - 60_000 });
addMessage(db1, { id: "msg-mtq-a", sessionId: MT_QUEUE, sequence: 2, role: "assistant", time: NOW - 61_000 });
insertTurnUsage(db1, { sessionId: MT_QUEUE, turnId: "mt-queue", status: "running", started: NOW - 120_000 });

// Реальная генерация: первый токен свежий, части не обновлялись.
addSession(db1, { id: MT_GENERATING, taskType: "interactive", directory: DIR_ONE, title: "synth-mt-generating", created: NOW - 600_000, updated: NOW });
addMessage(db1, { id: "msg-mtg-u", sessionId: MT_GENERATING, sequence: 1, role: "user", time: NOW - 600_000 });
addMessage(db1, { id: "msg-mtg-a", sessionId: MT_GENERATING, sequence: 2, role: "assistant", time: NOW - 599_000 });
insertTurnUsage(db1, { sessionId: MT_GENERATING, turnId: "mt-generating", status: "running", started: NOW - 120_000, firstModelStart: NOW - 119_000, firstToken: NOW - 100_000 });

// Модель стартовала (first_model_start_at свежий), токена ещё нет — разогрев,
// а не очередь: окно считается от старта модели.
addSession(db1, { id: MT_THINKING, taskType: "interactive", directory: DIR_ONE, title: "synth-mt-reasoning", created: NOW - 600_000, updated: NOW });
addMessage(db1, { id: "msg-mth-u", sessionId: MT_THINKING, sequence: 1, role: "user", time: NOW - 600_000 });
addMessage(db1, { id: "msg-mth-a", sessionId: MT_THINKING, sequence: 2, role: "assistant", time: NOW - 599_000 });
insertTurnUsage(db1, { sessionId: MT_THINKING, turnId: "mt-reasoning", status: "running", started: NOW - 120_000, firstModelStart: NOW - 20_000 });

// Долгий reasoning: модель стартовала 6 минут назад, токена ещё нет. Раньше
// (0.3.7) гасилось как очередь через 30 с — теперь thinking, работа.
addSession(db1, { id: MT_THINKING_LONG, taskType: "interactive", directory: DIR_ONE, title: "synth-mt-thinking-long", created: NOW - 600_000, updated: NOW });
addMessage(db1, { id: "msg-mthl-u", sessionId: MT_THINKING_LONG, sequence: 1, role: "user", time: NOW - 600_000 });
addMessage(db1, { id: "msg-mthl-a", sessionId: MT_THINKING_LONG, sequence: 2, role: "assistant", time: NOW - 599_000 });
insertTurnUsage(db1, { sessionId: MT_THINKING_LONG, turnId: "mt-thinking-long", status: "running", started: NOW - 120_000, firstModelStart: NOW - 360_000 });

// Thinking без turn_usage: открытая running-строка model_usage без первого
// токена — работа (безопасный вариант), а не очередь.
addSession(db1, { id: MT_THINKING_USAGE, taskType: "interactive", directory: DIR_ONE, title: "synth-mt-thinking-usage", created: NOW - 600_000, updated: NOW });
addMessage(db1, { id: "msg-mthu-u", sessionId: MT_THINKING_USAGE, sequence: 1, role: "user", time: NOW - 600_000 });
addMessage(db1, { id: "msg-mthu-a", sessionId: MT_THINKING_USAGE, sequence: 2, role: "assistant", time: NOW - 599_000 });
insertModelUsage(db1, { id: "mu-mthu-open", sessionId: MT_THINKING_USAGE, status: "running", started: NOW - 360_000 });

// Грейс старта: ход начался 10 с назад, модель ещё не стартовала — рано считать
// очередью, поэтому работа.
addSession(db1, { id: MT_QUEUE_GRACE, taskType: "interactive", directory: DIR_ONE, title: "synth-mt-queue-grace", created: NOW - 600_000, updated: NOW });
addMessage(db1, { id: "msg-mtqg-u", sessionId: MT_QUEUE_GRACE, sequence: 1, role: "user", time: NOW - 600_000 });
addMessage(db1, { id: "msg-mtqg-a", sessionId: MT_QUEUE_GRACE, sequence: 2, role: "assistant", time: NOW - 599_000 });
insertTurnUsage(db1, { sessionId: MT_QUEUE_GRACE, turnId: "mt-queue-grace", status: "running", started: NOW - 10_000 });

// Терминальный статус model_usage при completed_at IS NULL: запрос завершён —
// работы нет.
addSession(db1, { id: MT_TERMINAL_USAGE, taskType: "interactive", directory: DIR_ONE, title: "synth-mt-terminal-usage", created: NOW - 600_000, updated: NOW });
addMessage(db1, { id: "msg-mttu-u", sessionId: MT_TERMINAL_USAGE, sequence: 1, role: "user", time: NOW - 600_000 });
addMessage(db1, { id: "msg-mttu-a", sessionId: MT_TERMINAL_USAGE, sequence: 2, role: "assistant", time: NOW - 599_000 });
insertModelUsage(db1, { id: "mu-mttu-err", sessionId: MT_TERMINAL_USAGE, status: "error", started: NOW - 120_000 });

// Пауза между шагами: запроса нет, свежий user-триггер — заполнитель running.
addSession(db1, { id: MT_PAUSE, taskType: "interactive", directory: DIR_ONE, title: "synth-mt-pause", created: NOW - 600_000, updated: NOW });
addMessage(db1, { id: "msg-mtp-u", sessionId: MT_PAUSE, sequence: 1, role: "user", time: NOW - 60_000 });
addMessage(db1, { id: "msg-mtp-a", sessionId: MT_PAUSE, sequence: 2, role: "assistant", time: NOW - 61_000 });

// Служебный источник (compact) не работа модели: открытая строка игнорируется.
addSession(db1, { id: MT_SERVICE, taskType: "interactive", directory: DIR_ONE, title: "synth-mt-service", created: NOW - 600_000, updated: NOW });
addMessage(db1, { id: "msg-mts-u", sessionId: MT_SERVICE, sequence: 1, role: "user", time: NOW - 600_000 });
addMessage(db1, { id: "msg-mts-a", sessionId: MT_SERVICE, sequence: 2, role: "assistant", time: NOW - 599_000 });
insertModelUsage(db1, { id: "mu-mts-open", sessionId: MT_SERVICE, querySource: "compact", status: "running", started: NOW - 120_000 });

// Терминальный ход (cancelled) — done.
addSession(db1, { id: MT_TURN_DONE, taskType: "interactive", directory: DIR_ONE, title: "synth-mt-turn-done", created: NOW - 600_000, updated: NOW });
addMessage(db1, { id: "msg-mtd-u", sessionId: MT_TURN_DONE, sequence: 1, role: "user", time: NOW - 600_000 });
addMessage(db1, { id: "msg-mtd-a", sessionId: MT_TURN_DONE, sequence: 2, role: "assistant", time: NOW - 599_000 });
insertTurnUsage(db1, { sessionId: MT_TURN_DONE, turnId: "mt-turn-done", status: "cancelled", started: NOW - 300_000, completed: NOW - 200_000 });

// Терминальный ход, но свежие части (хвост стриминга) — ещё running.
addSession(db1, { id: MT_TURN_DONE_PARTS, taskType: "interactive", directory: DIR_ONE, title: "synth-mt-turn-done-parts", created: NOW - 600_000, updated: NOW });
addMessage(db1, { id: "msg-mtdp-u", sessionId: MT_TURN_DONE_PARTS, sequence: 1, role: "user", time: NOW - 600_000 });
addMessage(db1, { id: "msg-mtdp-a", sessionId: MT_TURN_DONE_PARTS, sequence: 2, role: "assistant", time: NOW - 1_000 });
insertTurnUsage(db1, { sessionId: MT_TURN_DONE_PARTS, turnId: "mt-turn-done-parts", status: "cancelled", started: NOW - 300_000, completed: NOW - 200_000 });

// Первый токен свежий (4 мин) — генерация, даже без свежих частей.
addSession(db1, { id: MT_TOKEN_FRESH, taskType: "interactive", directory: DIR_ONE, title: "synth-mt-token-fresh", created: NOW - 600_000, updated: NOW });
addMessage(db1, { id: "msg-mtf-u", sessionId: MT_TOKEN_FRESH, sequence: 1, role: "user", time: NOW - 600_000 });
addMessage(db1, { id: "msg-mtf-a", sessionId: MT_TOKEN_FRESH, sequence: 2, role: "assistant", time: NOW - 599_000 });
insertModelUsage(db1, { id: "mu-mtf-open", sessionId: MT_TOKEN_FRESH, status: "running", started: NOW - 240_000, firstToken: NOW - 240_000 });

// Открытая running-строка старше окна thinking (31 мин) — признак гаснет.
addSession(db1, { id: MT_TOKEN_STALE, taskType: "interactive", directory: DIR_ONE, title: "synth-mt-token-stale", created: NOW - 600_000, updated: NOW });
addMessage(db1, { id: "msg-mtsl-u", sessionId: MT_TOKEN_STALE, sequence: 1, role: "user", time: NOW - 600_000 });
addMessage(db1, { id: "msg-mtsl-a", sessionId: MT_TOKEN_STALE, sequence: 2, role: "assistant", time: NOW - 599_000 });
insertModelUsage(db1, { id: "mu-mtsl-open", sessionId: MT_TOKEN_STALE, status: "running", started: NOW - 31 * 60_000, firstToken: NOW - 31 * 60_000 });

// Первый токен старше 5 мин, но запрос открыт и свежий (6.7 мин) — работа
// (безопасный вариант: открытая running-строка = работа).
addSession(db1, { id: MT_TOKEN_STALE_OPEN, taskType: "interactive", directory: DIR_ONE, title: "synth-mt-token-stale-open", created: NOW - 600_000, updated: NOW });
addMessage(db1, { id: "msg-mtslo-u", sessionId: MT_TOKEN_STALE_OPEN, sequence: 1, role: "user", time: NOW - 600_000 });
addMessage(db1, { id: "msg-mtslo-a", sessionId: MT_TOKEN_STALE_OPEN, sequence: 2, role: "assistant", time: NOW - 599_000 });
insertModelUsage(db1, { id: "mu-mtslo-open", sessionId: MT_TOKEN_STALE_OPEN, status: "running", started: NOW - 400_000, firstToken: NOW - 400_000 });

// Терминальный turn_usage не гасит более свежий открытый model_usage.
addSession(db1, { id: MT_TURN_PRIORITY, taskType: "interactive", directory: DIR_ONE, title: "synth-mt-turn-priority", created: NOW - 600_000, updated: NOW });
addMessage(db1, { id: "msg-mtpriority-u", sessionId: MT_TURN_PRIORITY, sequence: 1, role: "user", time: NOW - 600_000 });
addMessage(db1, { id: "msg-mtpriority-a", sessionId: MT_TURN_PRIORITY, sequence: 2, role: "assistant", time: NOW - 599_000 });
insertTurnUsage(db1, { sessionId: MT_TURN_PRIORITY, turnId: "mt-turn-priority", status: "completed", started: NOW - 300_000, completed: NOW - 200_000 });
insertModelUsage(db1, { id: "mu-mtpriority-open", sessionId: MT_TURN_PRIORITY, status: "running", started: NOW - 60_000, firstToken: NOW - 59_000 });

// --- 0.3.11: открытый ход (последнее assistant-сообщение без data.finish) ---

// Живая фаза размышлений: в БД нет ничего, кроме step-start (не моделируется).
addSession(db1, { id: MT_OPEN_TURN, taskType: "interactive", directory: DIR_ONE, title: "synth-mt-open-turn", created: NOW - 600_000, updated: NOW });
addMessage(db1, { id: "msg-mot-u", sessionId: MT_OPEN_TURN, sequence: 1, role: "user", time: NOW - 61_000 });
addMessage(db1, { id: "msg-mot-a", sessionId: MT_OPEN_TURN, sequence: 2, role: "assistant", time: NOW - 60_000, extra: { finish: null } });

// Свежесброшенные части сами по себе не дают «пишет ответ»: в открытом ходе
// этой фазы не бывает (хост сбрасывает генерацию одним пакетом).
addSession(db1, { id: MT_OPEN_TURN_FLUSHED, taskType: "interactive", directory: DIR_ONE, title: "synth-mt-open-turn-flushed", created: NOW - 600_000, updated: NOW });
addMessage(db1, { id: "msg-motf-u", sessionId: MT_OPEN_TURN_FLUSHED, sequence: 1, role: "user", time: NOW - 61_000 });
addMessage(db1, { id: "msg-motf-a", sessionId: MT_OPEN_TURN_FLUSHED, sequence: 2, role: "assistant", time: NOW - 60_000, extra: { finish: null } });
addToolPart(db1, { id: "prt-motf", messageId: "msg-motf-a", sessionId: MT_OPEN_TURN_FLUSHED, sequence: 1, callId: "call-motf", tool: "Bash", status: "completed", start: NOW - 50_000, end: NOW - 1_000, timeCreated: NOW - 50_000, timeUpdated: NOW });

// Инструмент выполняется: подпись не заявляется (state none).
addSession(db1, { id: MT_OPEN_TURN_TOOL, taskType: "interactive", directory: DIR_ONE, title: "synth-mt-open-turn-tool", created: NOW - 600_000, updated: NOW });
addMessage(db1, { id: "msg-mott-u", sessionId: MT_OPEN_TURN_TOOL, sequence: 1, role: "user", time: NOW - 61_000 });
addMessage(db1, { id: "msg-mott-a", sessionId: MT_OPEN_TURN_TOOL, sequence: 2, role: "assistant", time: NOW - 60_000, extra: { finish: null } });
addToolPart(db1, { id: "prt-mott", messageId: "msg-mott-a", sessionId: MT_OPEN_TURN_TOOL, sequence: 1, callId: "call-mott", tool: "Bash", status: "running", start: NOW - 30_000, timeCreated: NOW - 30_000, timeUpdated: NOW - 30_000 });

// Главный контроль: прерванный ход в живой базе — сообщение без finish, ход
// cancelled завершён позже создания сообщения. Ход мёртв, признак гаснет.
addSession(db1, { id: MT_OPEN_TURN_ENDED, taskType: "interactive", directory: DIR_ONE, title: "synth-mt-open-turn-ended", created: NOW - 600_000, updated: NOW });
addMessage(db1, { id: "msg-mote-u", sessionId: MT_OPEN_TURN_ENDED, sequence: 1, role: "user", time: NOW - 61_000 });
addMessage(db1, { id: "msg-mote-a", sessionId: MT_OPEN_TURN_ENDED, sequence: 2, role: "assistant", time: NOW - 60_000, extra: { finish: null } });
insertTurnUsage(db1, { sessionId: MT_OPEN_TURN_ENDED, turnId: "mt-open-turn-ended", status: "cancelled", started: NOW - 200_000, completed: NOW - 30_000 });

// Контроль окна: открытое сообщение старше MODEL_THINKING_WINDOW_MS (30 мин).
addSession(db1, { id: MT_OPEN_TURN_STALE, taskType: "interactive", directory: DIR_ONE, title: "synth-mt-open-turn-stale", created: NOW - 2 * 3_600_000, updated: NOW });
addMessage(db1, { id: "msg-mots-u", sessionId: MT_OPEN_TURN_STALE, sequence: 1, role: "user", time: NOW - 2 * 3_600_000 - 1_000 });
addMessage(db1, { id: "msg-mots-a", sessionId: MT_OPEN_TURN_STALE, sequence: 2, role: "assistant", time: NOW - 2 * 3_600_000, extra: { finish: null } });

// A/B-контроль к MT_OPEN_TURN: отличается только finish (дефолт "stop").
addSession(db1, { id: MT_FINISHED_TURN, taskType: "interactive", directory: DIR_ONE, title: "synth-mt-finished-turn", created: NOW - 600_000, updated: NOW });
addMessage(db1, { id: "msg-mof-u", sessionId: MT_FINISHED_TURN, sequence: 1, role: "user", time: NOW - 61_000 });
addMessage(db1, { id: "msg-mof-a", sessionId: MT_FINISHED_TURN, sequence: 2, role: "assistant", time: NOW - 60_000 });

// Синтетический ход, который живой writer добавит в A во время проверки.
const LIVE_MARKER_MSG = "msg-a-live-marker";

// --- 0.3.4: эвристика «модель между шагами» (MODEL_GAP_WINDOW_MS = 5 минут) ---
// Часы — те же NOW. Каждая сессия изолирует одно правило: R1/R2, подавление,
// существующий признак, новый шаг, окно/усечение. Все времена — целые мс.
const G1 = "sess-g4-GAP-r1-fresh";
const G1S = "sess-g4-GAP-r1-synthetic";
const G1O = "sess-g4-GAP-r1-old";
const G1F = "sess-g4-GAP-r1-future";
const G2T = "sess-g4-GAP-r2-tool";
const G2C = "sess-g4-GAP-r2-child";
const G2E = "sess-g4-GAP-r2-noend";
const G2U = "sess-g4-GAP-r2-unknown";
const G2D = "sess-g4-GAP-r2-denied";
const G2X = "sess-g4-GAP-r2-error";
const G2W = "sess-g4-GAP-r2-outside";
const G3R = "sess-g4-GAP-suppress-tool";
const G3C = "sess-g4-GAP-suppress-child";
const G3Q = "sess-g4-GAP-suppress-ask";
const G3Q2 = "sess-g4-GAP-r1-after-ask";
const G4N = "sess-g4-GAP-new-step";
const G5 = "sess-g4-GAP-window";
const GCS = "sess-g4-GAP-child-done";
const GCSU = "sess-g4-GAP-child-open";
for (const [id, title] of [
  [G1, "synth-gap-r1"], [G1S, "synth-gap-r1-synthetic"], [G1O, "synth-gap-r1-old"],
  [G1F, "synth-gap-r1-future"], [G2T, "synth-gap-r2-tool"], [G2C, "synth-gap-r2-child"],
  [G2E, "synth-gap-r2-noend"], [G2U, "synth-gap-r2-unknown"], [G2D, "synth-gap-r2-denied"],
  [G2X, "synth-gap-r2-error"], [G2W, "synth-gap-r2-outside"], [G3R, "synth-gap-suppress-tool"],
  [G3C, "synth-gap-suppress-child"], [G3Q, "synth-gap-suppress-ask"], [G3Q2, "synth-gap-r1-after-ask"],
  [G4N, "synth-gap-new-step"], [G5, "synth-gap-window"],
]) {
  addSession(db1, { id, taskType: "interactive", directory: DIR_ONE, title, created: NOW - 3_600_000, updated: NOW });
}

// R1: свежее несинтетическое сообщение новее последнего assistant-сообщения.
addMessage(db1, { id: "msg-g1-u", sessionId: G1, sequence: 1, role: "user", time: NOW - 60_000 });
addMessage(db1, { id: "msg-g1-a", sessionId: G1, sequence: 2, role: "assistant", time: NOW - 120_000 });
// R1-контроль: свежее сообщение синтетическое.
addMessage(db1, { id: "msg-g1s-u", sessionId: G1S, sequence: 1, role: "user", time: NOW - 400_000 });
addMessage(db1, { id: "msg-g1s-a", sessionId: G1S, sequence: 2, role: "assistant", time: NOW - 500_000 });
addMessage(db1, { id: "msg-g1s-s", sessionId: G1S, sequence: 3, role: "user", time: NOW - 60_000, synthetic: 1 });
// R1-контроль: сообщение вне окна 5 минут.
addMessage(db1, { id: "msg-g1o-u", sessionId: G1O, sequence: 1, role: "user", time: NOW - 700_000 });
addMessage(db1, { id: "msg-g1o-a", sessionId: G1O, sequence: 2, role: "assistant", time: NOW - 800_000 });
// R1-контроль: время из будущего пропускается.
addMessage(db1, { id: "msg-g1f-u", sessionId: G1F, sequence: 1, role: "user", time: NOW + 60_000 });
addMessage(db1, { id: "msg-g1f-a", sessionId: G1F, sequence: 2, role: "assistant", time: NOW - 120_000 });

// R2: подтверждённый done инструмента после начала последнего assistant-сообщения.
addMessage(db1, { id: "msg-g2t-u", sessionId: G2T, sequence: 1, role: "user", time: NOW - 600_000 });
addMessage(db1, { id: "msg-g2t-a", sessionId: G2T, sequence: 2, role: "assistant", time: NOW - 500_000 });
addToolPart(db1, { id: "prt-g2t", messageId: "msg-g2t-a", sessionId: G2T, sequence: 1, callId: "call-g2t", tool: "Bash", status: "completed", start: NOW - 200_000, end: NOW - 60_000, timeCreated: NOW - 200_000, timeUpdated: NOW - 60_000 });
addToolUsage(db1, { id: "tu-g2t", sessionId: G2T, callId: "call-g2t", tool: "Bash", status: "completed", started: NOW - 200_000, completed: NOW - 60_000, durationMs: 140_000 });
// R2: завершившаяся дочерняя сессия (связь — metadata.childSessionId).
addSession(db1, { id: GCS, taskType: "subagent_child", parentId: G2C, directory: DIR_ONE, title: "synth-gap-child-done", created: NOW - 300_000, updated: NOW - 60_000, lastOutcome: "completed" });
addMessage(db1, { id: "msg-g2c-u", sessionId: G2C, sequence: 1, role: "user", time: NOW - 600_000 });
addMessage(db1, { id: "msg-g2c-a", sessionId: G2C, sequence: 2, role: "assistant", time: NOW - 500_000 });
addToolPart(db1, { id: "prt-g2c", messageId: "msg-g2c-a", sessionId: G2C, sequence: 1, callId: "call-g2c", tool: "Agent", status: "completed", start: NOW - 320_000, end: NOW - 300_000, childSessionId: GCS, timeCreated: NOW - 320_000, timeUpdated: NOW - 300_000 });
addToolUsage(db1, { id: "tu-g2c", sessionId: G2C, callId: "call-g2c", tool: "Agent", status: "completed", started: NOW - 320_000, completed: NOW - 300_000, durationMs: 20_000 });
// R2-контроль: завершение без endedAt.
addMessage(db1, { id: "msg-g2e-u", sessionId: G2E, sequence: 1, role: "user", time: NOW - 700_000 });
addMessage(db1, { id: "msg-g2e-a", sessionId: G2E, sequence: 2, role: "assistant", time: NOW - 600_000 });
addToolPart(db1, { id: "prt-g2e", messageId: "msg-g2e-a", sessionId: G2E, sequence: 1, callId: "call-g2e", tool: "Read", status: "completed", start: NOW - 200_000, timeCreated: NOW - 200_000, timeUpdated: NOW - 200_000 });
addToolUsage(db1, { id: "tu-g2e", sessionId: G2E, callId: "call-g2e", tool: "Read", status: "completed", started: NOW - 200_000, completed: null, durationMs: null });
// R2-контроль: unknown, denied, error — не триггеры.
addMessage(db1, { id: "msg-g2u-u", sessionId: G2U, sequence: 1, role: "user", time: NOW - 700_000 });
addMessage(db1, { id: "msg-g2u-a", sessionId: G2U, sequence: 2, role: "assistant", time: NOW - 600_000 });
addToolUsage(db1, { id: "tu-g2u", sessionId: G2U, callId: "call-g2u", tool: "Bash", status: "weird-status", started: NOW - 200_000, completed: NOW - 60_000 });
addMessage(db1, { id: "msg-g2d-u", sessionId: G2D, sequence: 1, role: "user", time: NOW - 700_000 });
addMessage(db1, { id: "msg-g2d-a", sessionId: G2D, sequence: 2, role: "assistant", time: NOW - 600_000 });
addToolUsage(db1, { id: "tu-g2d", sessionId: G2D, callId: "call-g2d", tool: "Write", status: "denied", approval: "denied", started: NOW - 200_000, completed: NOW - 60_000 });
addMessage(db1, { id: "msg-g2x-u", sessionId: G2X, sequence: 1, role: "user", time: NOW - 700_000 });
addMessage(db1, { id: "msg-g2x-a", sessionId: G2X, sequence: 2, role: "assistant", time: NOW - 600_000 });
addToolUsage(db1, { id: "tu-g2x", sessionId: G2X, callId: "call-g2x", tool: "Bash", status: "error", started: NOW - 200_000, completed: NOW - 60_000 });
// R2-контроль: завершение за пределами окна 5 минут.
addMessage(db1, { id: "msg-g2w-u", sessionId: G2W, sequence: 1, role: "user", time: NOW - 900_000 });
addMessage(db1, { id: "msg-g2w-a", sessionId: G2W, sequence: 2, role: "assistant", time: NOW - 800_000 });
addToolPart(db1, { id: "prt-g2w", messageId: "msg-g2w-a", sessionId: G2W, sequence: 1, callId: "call-g2w", tool: "Bash", status: "completed", start: NOW - 500_000, end: NOW - 400_000, timeCreated: NOW - 500_000, timeUpdated: NOW - 400_000 });
addToolUsage(db1, { id: "tu-g2w", sessionId: G2W, callId: "call-g2w", tool: "Bash", status: "completed", started: NOW - 500_000, completed: NOW - 400_000, durationMs: 100_000 });

// Подавление: идёт инструмент текущего хода (done-триггер есть).
addMessage(db1, { id: "msg-g3r-u", sessionId: G3R, sequence: 1, role: "user", time: NOW - 600_000 });
addMessage(db1, { id: "msg-g3r-a", sessionId: G3R, sequence: 2, role: "assistant", time: NOW - 500_000 });
addToolPart(db1, { id: "prt-g3r-done", messageId: "msg-g3r-a", sessionId: G3R, sequence: 1, callId: "call-g3r-done", tool: "Bash", status: "completed", start: NOW - 300_000, end: NOW - 120_000, timeCreated: NOW - 300_000, timeUpdated: NOW - 120_000 });
addToolUsage(db1, { id: "tu-g3r-done", sessionId: G3R, callId: "call-g3r-done", tool: "Bash", status: "completed", started: NOW - 300_000, completed: NOW - 120_000, durationMs: 180_000 });
addToolPart(db1, { id: "prt-g3r-run", messageId: "msg-g3r-a", sessionId: G3R, sequence: 2, callId: "call-g3r-run", tool: "Read", status: "running", start: NOW - 60_000, timeCreated: NOW - 60_000, timeUpdated: NOW - 60_000 });
addToolUsage(db1, { id: "tu-g3r-run", sessionId: G3R, callId: "call-g3r-run", tool: "Read", status: "running", started: NOW - 60_000 });
// Подавление: не завершена дочерняя сессия текущего хода.
addSession(db1, { id: GCSU, taskType: "subagent_child", parentId: G3C, directory: DIR_ONE, title: "synth-gap-child-open", created: NOW - 300_000, updated: NOW - 100_000, lastOutcome: null });
addMessage(db1, { id: "msg-g3c-u", sessionId: G3C, sequence: 1, role: "user", time: NOW - 600_000 });
addMessage(db1, { id: "msg-g3c-a", sessionId: G3C, sequence: 2, role: "assistant", time: NOW - 500_000 });
addToolPart(db1, { id: "prt-g3c-done", messageId: "msg-g3c-a", sessionId: G3C, sequence: 1, callId: "call-g3c-done", tool: "Bash", status: "completed", start: NOW - 200_000, end: NOW - 120_000, timeCreated: NOW - 200_000, timeUpdated: NOW - 120_000 });
addToolUsage(db1, { id: "tu-g3c-done", sessionId: G3C, callId: "call-g3c-done", tool: "Bash", status: "completed", started: NOW - 200_000, completed: NOW - 120_000, durationMs: 80_000 });
addToolPart(db1, { id: "prt-g3c-agent", messageId: "msg-g3c-a", sessionId: G3C, sequence: 2, callId: "call-g3c-agent", tool: "Agent", status: "completed", start: NOW - 320_000, end: NOW - 300_000, childSessionId: GCSU, timeCreated: NOW - 320_000, timeUpdated: NOW - 300_000 });
addToolUsage(db1, { id: "tu-g3c-agent", sessionId: G3C, callId: "call-g3c-agent", tool: "Agent", status: "completed", started: NOW - 320_000, completed: NOW - 300_000, durationMs: 20_000 });
// Подавление: ожидает ответа более поздний AskUserQuestion (R1-триггер есть).
addMessage(db1, { id: "msg-g3q-u", sessionId: G3Q, sequence: 1, role: "user", time: NOW - 200_000 });
addMessage(db1, { id: "msg-g3q-a", sessionId: G3Q, sequence: 2, role: "assistant", time: NOW - 800_000 });
addToolPart(db1, { id: "prt-g3q", messageId: "msg-g3q-a", sessionId: G3Q, sequence: 1, callId: "call-g3q", tool: "AskUserQuestion", status: "running", start: NOW - 60_000, timeCreated: NOW - 60_000, timeUpdated: NOW - 60_000 });
addToolUsage(db1, { id: "tu-g3q", sessionId: G3Q, callId: "call-g3q", tool: "AskUserQuestion", status: "running", started: NOW - 60_000 });
// Сообщение пользователя после вопроса запускает R1.
addMessage(db1, { id: "msg-g3q2-u", sessionId: G3Q2, sequence: 1, role: "user", time: NOW - 700_000 });
addMessage(db1, { id: "msg-g3q2-a", sessionId: G3Q2, sequence: 2, role: "assistant", time: NOW - 800_000 });
addToolPart(db1, { id: "prt-g3q2", messageId: "msg-g3q2-a", sessionId: G3Q2, sequence: 1, callId: "call-g3q2", tool: "AskUserQuestion", status: "running", start: NOW - 400_000, timeCreated: NOW - 400_000, timeUpdated: NOW - 400_000 });
addToolUsage(db1, { id: "tu-g3q2", sessionId: G3Q2, callId: "call-g3q2", tool: "AskUserQuestion", status: "running", started: NOW - 400_000 });
addMessage(db1, { id: "msg-g3q2-u2", sessionId: G3Q2, sequence: 3, role: "user", time: NOW - 60_000 });
// Новый шаг модели после триггера снимает заполнитель прежнего хода.
addMessage(db1, { id: "msg-g4n-u", sessionId: G4N, sequence: 1, role: "user", time: NOW - 600_000 });
addMessage(db1, { id: "msg-g4n-a1", sessionId: G4N, sequence: 2, role: "assistant", time: NOW - 500_000 });
addMessage(db1, { id: "msg-g4n-a2", sessionId: G4N, sequence: 3, role: "assistant", time: NOW - 60_000 });
addToolPart(db1, { id: "prt-g4n", messageId: "msg-g4n-a1", sessionId: G4N, sequence: 1, callId: "call-g4n", tool: "Bash", status: "completed", start: NOW - 450_000, end: NOW - 400_000, timeCreated: NOW - 450_000, timeUpdated: NOW - 400_000 });
addToolUsage(db1, { id: "tu-g4n", sessionId: G4N, callId: "call-g4n", tool: "Bash", status: "completed", started: NOW - 450_000, completed: NOW - 400_000, durationMs: 50_000 });
// Окно/усечение: 201 сообщение пользователя + заполнитель; лимит 200 событий.
for (let index = 0; index <= 200; index += 1) {
  addMessage(db1, {
    id: `msg-g5-${String(index)}`, sessionId: G5, sequence: index, role: "user",
    time: index === 200 ? NOW - 60_000 : NOW - 5_000_000 + index * 10_000,
  });
}

// Чаты wire-харнесса G2 (G6): у сервера этапа 3+ после успешной привязки
// работает гейт профиля, поэтому позитивные случаи харнесса читают БД.
// HA — ровно 4 события (ожидание c-both-equal), HB — партнёр чередования.
const HA = "sess-chat-AAA-111";
const HB = "sess-chat-BBB-222";
addSession(db1, { id: HA, taskType: "interactive", directory: DIR_ONE, title: "synth-harness-a", created: t(600), updated: t(620) });
addSession(db1, { id: HB, taskType: "interactive", directory: DIR_ONE, title: "synth-harness-b", created: t(630), updated: t(640) });
addMessage(db1, { id: "msg-ha1", sessionId: HA, sequence: 1, role: "user", time: t(601) });
addMessage(db1, { id: "msg-ha2", sessionId: HA, sequence: 2, role: "assistant", time: t(602) });
addToolPart(db1, { id: "prt-ha-bash", messageId: "msg-ha2", sessionId: HA, sequence: 1, callId: "call-ha-bash", tool: "Bash", status: "running", start: t(603), timeCreated: t(603), timeUpdated: t(603) });
addToolPart(db1, { id: "prt-ha-read", messageId: "msg-ha2", sessionId: HA, sequence: 2, callId: "call-ha-read", tool: "Read", status: "completed", start: t(604), end: t(605), timeCreated: t(604), timeUpdated: t(605) });
addToolUsage(db1, { id: "tu-ha-read", sessionId: HA, callId: "call-ha-read", tool: "Read", status: "completed", started: t(604), completed: t(605), durationMs: 1000 });
addMessage(db1, { id: "msg-hb1", sessionId: HB, sequence: 1, role: "user", time: t(631) });
addMessage(db1, { id: "msg-hb2", sessionId: HB, sequence: 2, role: "assistant", time: t(632) });

// --- 0.3.4: подпись действия (detail) и имя модели (modelName) ---
// Безопасные поля state.input + канарки в запрещённых (command/query/pattern/
// prompt/content/output): последние не должны попасть в DTO и DOM.
const DT = "sess-g4-DETAIL-synth";
const FB = "sess-g4-FALLBACK-model-synth";
addSession(db1, { id: DT, taskType: "interactive", directory: DIR_ONE, title: "synth-detail", created: t(800), updated: t(900) });
addSession(db1, { id: FB, taskType: "interactive", directory: DIR_ONE, title: "synth-fallback", created: t(950), updated: t(1000) });
addMessage(db1, { id: "msg-dt-1", sessionId: DT, sequence: 1, role: "user", time: t(801), text: CANARIES.prompt });
addMessage(db1, { id: "msg-dt-2", sessionId: DT, sequence: 2, role: "assistant", time: t(802) });
addMessage(db1, { id: "msg-fb-1", sessionId: FB, sequence: 1, role: "user", time: t(951) });
addMessage(db1, { id: "msg-fb-2", sessionId: FB, sequence: 2, role: "assistant", time: t(952) });

const DETAIL_CASES = [
  { slug: "bash", tool: "Bash", input: { description: "Run the whole test suite", command: CANARIES.prompt } },
  { slug: "read", tool: "Read", input: { file_path: "C:\\Users\\camera\\proj\\tests\\session.test.ts" } },
  { slug: "write", tool: "Write", input: { file_path: "src/index.ts", content: CANARIES.toolOutput } },
  { slug: "edit", tool: "Edit", input: { path: "docs/readme.md", old_string: CANARIES.prompt, new_string: CANARIES.prompt } },
  { slug: "fetch", tool: "WebFetch", input: { url: "https://example.com/docs?x=1" } },
  // 0.3.7 (hostOf из апстрима): двусмысленный адрес — только схема, hostless —
  // своя схема. Хост/логин/пароль/путь не выходят в подпись.
  { slug: "fetch-ambiguous", tool: "WebFetch", input: { url: "https://example.com:/users/@hunter2" } },
  { slug: "fetch-userinfo", tool: "WebFetch", input: { url: "https://user:p?a=1@host.example/?email=alice@secret.internal" } },
  { slug: "fetch-mailto", tool: "WebFetch", input: { url: "mailto:alice@secret.internal" } },
  { slug: "fetch-data", tool: "WebFetch", input: { url: "data:text/plain,hello" } },
  { slug: "agent", tool: "Agent", input: { description: "Review the diff", prompt: CANARIES.prompt } },
  { slug: "skill", tool: "Skill", input: { skill: "teach", name: "other-name" } },
  { slug: "grep", tool: "Grep", input: { pattern: CANARIES.prompt, path: "src" } },
  { slug: "websearch", tool: "WebSearch", input: { query: CANARIES.prompt } },
  // Длинное описание с управляющими символами и переносами: чистится и режется
  // до 120 символов с «…» на конце.
  { slug: "bashlong", tool: "Bash", input: { description: "Run\u0007 tests\n\nnow " + "run the whole test suite again and again ".repeat(8), command: CANARIES.prompt } },
];
DETAIL_CASES.forEach(({ slug, tool, input }, index) => {
  const callId = `call-dt-${slug}`;
  const start = t(810 + index * 2);
  const end = t(811 + index * 2);
  addToolPart(db1, {
    id: `prt-dt-${slug}`, messageId: "msg-dt-2", sessionId: DT, sequence: index + 1,
    callId, tool, status: "completed", start, end, input, output: CANARIES.toolOutput,
    timeCreated: start, timeUpdated: end,
  });
  addToolUsage(db1, {
    id: `tu-dt-${slug}`, sessionId: DT, callId, tool, status: "completed",
    started: start, completed: end, durationMs: 1000,
  });
});

// Имя модели: у DT есть открытая строка (приоритет) и завершённый ход; у FB —
// открытая без model_id, запасное имя берётся из последнего завершённого.
db1.prepare("INSERT INTO model_usage (id, session_id, turn_id, query_source, provider_id, model_id, mode, status, started_at, completed_at, input_tokens, output_tokens) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
  .run("mu-dt-open", DT, "turn-dt-open", "main_turn", "synth-provider", "synth-open-model", "build", "running", t(890), null, null, null);
db1.prepare("INSERT INTO model_usage (id, session_id, turn_id, query_source, provider_id, model_id, mode, status, started_at, completed_at, input_tokens, output_tokens) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
  .run("mu-dt-done", DT, "turn-dt-done", "main_turn", "synth-provider", "synth-fallback-model", "build", "completed", t(880), t(885), 5000, 20);
db1.prepare("INSERT INTO model_usage (id, session_id, turn_id, query_source, provider_id, model_id, mode, status, started_at, completed_at, input_tokens, output_tokens) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
  .run("mu-fb-open", FB, "turn-fb-open", "main_turn", "synth-provider", null, "build", "running", t(990), null, null, null);
db1.prepare("INSERT INTO model_usage (id, session_id, turn_id, query_source, provider_id, model_id, mode, status, started_at, completed_at, input_tokens, output_tokens) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
  .run("mu-fb-done", FB, "turn-fb-done", "main_turn", "synth-provider", "provider/synth-fb-model-20261203", "build", "completed", t(980), t(985), 7000, 30);

// --- 0.3.4: дочерние сессии по parent_id (кандидат -a6, план §3.1) ---
// Часы — те же NOW. Родитель AG и набор детей: свежий незавершённый (running),
// незавершённый старше окна (unknown), завершённый (done), время из будущего
// (unknown), удалённый, чужой родитель, форк, ребёнок с точной связью через две
// части. Плюс станции, лимит childLimit, окно 200 событий и заполнитель.
const AG = "sess-g4-AGENTS-parent";
const AG_IDLE = "sess-g4-AGENTS-idle";
const AG_THREE = "sess-g4-AGENTS-three";
const AG_LIMIT = "sess-g4-AGENTS-limit";
const AG_WIN = "sess-g4-AGENTS-window";
const AG_GAP_OPEN = "sess-g4-AGENTS-gap-open";
const AG_GAP_DONE = "sess-g4-AGENTS-gap-done";
const AG_RUN = "sess-g4-AGENTS-child-run";
const AG_OLD = "sess-g4-AGENTS-child-old";
const AG_DONE = "sess-g4-AGENTS-child-done";
const AG_FUT = "sess-g4-AGENTS-child-future";
const AG_DEL = "sess-g4-AGENTS-child-deleted";
const AG_LINK = "sess-g4-AGENTS-child-link";
const AG_FORK = "sess-g4-AGENTS-fork";
const AG_OTHER = "sess-g4-AGENTS-child-other-parent";
const AG_STRANGER = "sess-g4-AGENTS-stranger";
const AG_GAP_OPEN_C = "sess-g4-AGENTS-gap-child-open";
const AG_GAP_DONE_C = "sess-g4-AGENTS-gap-child-done";

addSession(db1, { id: AG, taskType: "interactive", directory: DIR_ONE, title: CANARIES.title, created: NOW - 3_600_000, updated: NOW });
addMessage(db1, { id: "msg-ag-u", sessionId: AG, sequence: 1, role: "user", time: NOW - 60_000 });
addMessage(db1, { id: "msg-ag-a", sessionId: AG, sequence: 2, role: "assistant", time: NOW - 120_000 });

// Свежий незавершённый — running. Заголовок ребёнка с 0.3.8 намеренно выводится
// в detail его события (имя задачи), поэтому это обычный синтетический заголовок,
// а канарейку здесь держать нельзя: глобальный canaries-absent её поймает.
addSession(db1, { id: AG_RUN, taskType: "subagent_child", parentId: AG, directory: DIR_ONE, title: "synth-agents-child-running", created: NOW - 120_000, updated: NOW - 60_000 });
// Незавершённый старше окна 30 минут — unknown. Заголовок длиннее лимита detail:
// в ленте он обрезается, а не ломает строку.
const LONG_CHILD_TITLE = `synth-agents-child-old ${"длинное имя задачи ".repeat(8)}`;
addSession(db1, { id: AG_OLD, taskType: "subagent_child", parentId: AG, directory: DIR_ONE, title: LONG_CHILD_TITLE, created: NOW - 40 * 60_000, updated: NOW - 31 * 60_000 });
// Завершённый — done, endedAt = time_updated.
addSession(db1, { id: AG_DONE, taskType: "subagent_child", parentId: AG, directory: DIR_ONE, title: "synth-agents-child-done", created: NOW - 500_000, updated: NOW - 300_000, lastOutcome: "completed" });
// Имя задачи (0.3.9) — подпись родительского вызова Agent: у реального ребёнка
// session.title — начало промпта (`first_input`), а detail должен показывать задачу.
addToolPart(db1, { id: "prt-ag-run", messageId: "msg-ag-a", sessionId: AG, sequence: 3, callId: "call-ag-run", tool: "Agent", status: "completed", start: NOW - 120_000, end: NOW - 60_000, input: { description: "synth-agents-task-running" }, childSessionId: AG_RUN, timeCreated: NOW - 120_000, timeUpdated: NOW - 60_000 });
// Время из будущего свежим не считается — unknown.
addSession(db1, { id: AG_FUT, taskType: "subagent_child", parentId: AG, directory: DIR_ONE, title: "synth-agents-child-future", created: NOW + 60_000, updated: NOW + 60_000 });
// Удалённый — не виден.
db1.prepare("INSERT INTO session (id, project_id, workspace_id, parent_id, directory, title, time_created, time_updated, task_type, time_deleted, last_outcome) VALUES (?,NULL,NULL,?,?,?,?,?,?,?,?)")
  .run(AG_DEL, AG, DIR_ONE, null, NOW - 100_000, NOW - 90_000, "subagent_child", NOW - 50_000, null);
// Другой родитель — в снимке AG не виден.
addSession(db1, { id: AG_OTHER, taskType: "subagent_child", parentId: AG_STRANGER, directory: DIR_ONE, title: "synth-agents-other", created: NOW - 100_000, updated: NOW - 90_000 });
// Форк (task_type не subagent_child) с parent_id чата — не виден.
addSession(db1, { id: AG_FORK, taskType: "fork", parentId: AG, directory: DIR_ONE, title: "synth-agents-fork", created: NOW - 100_000, updated: NOW - 90_000 });
// Ребёнок с точной связью через две части: одно событие. Отдельный родитель —
// чтобы дубликат ключа в -a5 не ломал снимок основного AG.
const AG_LINKP = "sess-g4-AGENTS-link";
addSession(db1, { id: AG_LINKP, taskType: "interactive", directory: DIR_ONE, title: "synth-agents-link", created: NOW - 3_600_000, updated: NOW });
addMessage(db1, { id: "msg-aglp-a", sessionId: AG_LINKP, sequence: 1, role: "assistant", time: NOW - 250_000 });
addSession(db1, { id: AG_LINK, taskType: "subagent_child", parentId: AG_LINKP, directory: DIR_ONE, title: "synth-agents-child-link", created: NOW - 200_000, updated: NOW - 150_000, lastOutcome: "completed" });
addToolPart(db1, { id: "prt-ag-link-1", messageId: "msg-aglp-a", sessionId: AG_LINKP, sequence: 1, callId: "call-ag-link-1", tool: "Agent", status: "completed", start: NOW - 220_000, end: NOW - 200_000, input: { description: "synth-agents-link-task" }, childSessionId: AG_LINK, timeCreated: NOW - 220_000, timeUpdated: NOW - 200_000 });
addToolPart(db1, { id: "prt-ag-link-2", messageId: "msg-aglp-a", sessionId: AG_LINKP, sequence: 2, callId: "call-ag-link-2", tool: "Agent", status: "completed", start: NOW - 210_000, end: NOW - 205_000, input: { description: "synth-agents-link-task-second" }, childSessionId: AG_LINK, timeCreated: NOW - 210_000, timeUpdated: NOW - 205_000 });

// Станция idle: только завершённый ребёнок.
addSession(db1, { id: AG_IDLE, taskType: "interactive", directory: DIR_ONE, title: "synth-agents-idle", created: NOW - 3_600_000, updated: NOW });
addSession(db1, { id: "sess-g4-AGENTS-idle-child", taskType: "subagent_child", parentId: AG_IDLE, directory: DIR_ONE, title: "synth-agents-idle-child", created: NOW - 400_000, updated: NOW - 350_000, lastOutcome: "completed" });

// Три ребёнка: порядок по времени.
addSession(db1, { id: AG_THREE, taskType: "interactive", directory: DIR_ONE, title: "synth-agents-three", created: NOW - 3_600_000, updated: NOW });
addSession(db1, { id: "sess-g4-AGENTS-three-1", taskType: "subagent_child", parentId: AG_THREE, directory: DIR_ONE, title: "synth-agents-three-1", created: NOW - 300_000, updated: NOW - 250_000, lastOutcome: "completed" });
addSession(db1, { id: "sess-g4-AGENTS-three-2", taskType: "subagent_child", parentId: AG_THREE, directory: DIR_ONE, title: "synth-agents-three-2", created: NOW - 200_000, updated: NOW - 190_000, lastOutcome: "completed" });
addSession(db1, { id: "sess-g4-AGENTS-three-3", taskType: "subagent_child", parentId: AG_THREE, directory: DIR_ONE, title: "synth-agents-three-3", created: NOW - 100_000, updated: NOW - 90_000 });

// Больше детей, чем childLimit (50): в снимке не больше лимита.
addSession(db1, { id: AG_LIMIT, taskType: "interactive", directory: DIR_ONE, title: "synth-agents-limit", created: NOW - 3_600_000, updated: NOW });
for (let index = 0; index < 55; index += 1) {
  addSession(db1, {
    id: `sess-g4-AGENTS-lim-${String(index).padStart(2, "0")}`,
    taskType: "subagent_child", parentId: AG_LIMIT, directory: DIR_ONE,
    title: `synth-agents-lim-${index}`, created: NOW - (index + 1) * 10_000, updated: NOW - (index + 1) * 10_000,
  });
}

// 201 сообщение пользователя + два ребёнка: окно 200 событий, усечение с детьми.
addSession(db1, { id: AG_WIN, taskType: "interactive", directory: DIR_ONE, title: "synth-agents-window", created: NOW - 5_000_000, updated: NOW });
for (let index = 0; index <= 200; index += 1) {
  addMessage(db1, {
    id: `msg-agwin-${String(index)}`, sessionId: AG_WIN, sequence: index, role: "user",
    time: index === 200 ? NOW - 60_000 : NOW - 5_000_000 + index * 10_000,
  });
}
addSession(db1, { id: "sess-g4-AGENTS-win-1", taskType: "subagent_child", parentId: AG_WIN, directory: DIR_ONE, title: "synth-agents-win-1", created: NOW - 100_000, updated: NOW - 95_000 });
addSession(db1, { id: "sess-g4-AGENTS-win-2", taskType: "subagent_child", parentId: AG_WIN, directory: DIR_ONE, title: "synth-agents-win-2", created: NOW - 90_000, updated: NOW - 85_000 });

// Заполнитель «модель думает»: незавершённый ребёнок текущего хода без связи через часть.
addSession(db1, { id: AG_GAP_OPEN, taskType: "interactive", directory: DIR_ONE, title: "synth-agents-gap-open", created: NOW - 3_600_000, updated: NOW });
addMessage(db1, { id: "msg-aggo-u", sessionId: AG_GAP_OPEN, sequence: 1, role: "user", time: NOW - 60_000 });
addMessage(db1, { id: "msg-aggo-a", sessionId: AG_GAP_OPEN, sequence: 2, role: "assistant", time: NOW - 120_000 });
addSession(db1, { id: AG_GAP_OPEN_C, taskType: "subagent_child", parentId: AG_GAP_OPEN, directory: DIR_ONE, title: "synth-agents-gap-child-open", created: NOW - 30_000, updated: NOW - 20_000 });
// Завершённый ребёнок текущего хода без связи через часть — триггер R2.
addSession(db1, { id: AG_GAP_DONE, taskType: "interactive", directory: DIR_ONE, title: "synth-agents-gap-done", created: NOW - 3_600_000, updated: NOW });
addMessage(db1, { id: "msg-aggd-u", sessionId: AG_GAP_DONE, sequence: 1, role: "user", time: NOW - 600_000 });
addMessage(db1, { id: "msg-aggd-a", sessionId: AG_GAP_DONE, sequence: 2, role: "assistant", time: NOW - 500_000 });
addSession(db1, { id: AG_GAP_DONE_C, taskType: "subagent_child", parentId: AG_GAP_DONE, directory: DIR_ONE, title: "synth-agents-gap-child-done", created: NOW - 300_000, updated: NOW - 60_000, lastOutcome: "completed" });

// --- 1C: терминальные исходы дочерних сессий (interrupted/error) ---
// Часы — те же NOW. Статусы: interrupted/error → done/error с endedAt = time_updated;
// NULL свежий/старый/из будущего — прежняя семантика. Отдельные родители, чтобы
// прежние проверки AG не менялись.
const AG_STOP = "sess-g4-AGENTS-child-stop";
const AG_ERR = "sess-g4-AGENTS-child-error";
const AG_STOP_IDLE = "sess-g4-AGENTS-stop-idle";
const AG_ERR_ATT = "sess-g4-AGENTS-err-attention";
const AG_MIX = "sess-g4-AGENTS-mix";
const AG_EPOCH = "sess-g4-AGENTS-epoch";
const AG_STOP_C = "sess-g4-AGENTS-child-stop-c";
const AG_ERR_C = "sess-g4-AGENTS-child-error-c";
const AG_STOP_IDLE_C = "sess-g4-AGENTS-stop-idle-c";
const AG_ERR_ATT_C = "sess-g4-AGENTS-err-attention-c";
const AG_MIX_STOP = "sess-g4-AGENTS-mix-stop";
const AG_MIX_RUN = "sess-g4-AGENTS-mix-run";
const AG_EPOCH_C = "sess-g4-AGENTS-epoch-c";

// Остановленный ребёнок: статус done, endedAt = time_updated. Заголовок ребёнка —
// источник detail (0.3.8), поэтому канарейка title перенесена на родительскую AG_STOP.
addSession(db1, { id: AG_STOP, taskType: "interactive", directory: DIR_ONE, title: CANARIES.title, created: NOW - 3_600_000, updated: NOW });
addSession(db1, { id: AG_STOP_C, taskType: "subagent_child", parentId: AG_STOP, directory: DIR_ONE, title: "synth-agents-child-stopped", created: NOW - 120_000, updated: NOW - 60_000, lastOutcome: "interrupted" });
addMessage(db1, { id: "msg-ag-stop-a", sessionId: AG_STOP, sequence: 1, role: "assistant", time: NOW - 120_000 });
addToolPart(db1, { id: "prt-ag-stop-c", messageId: "msg-ag-stop-a", sessionId: AG_STOP, sequence: 1, callId: "call-ag-stop-c", tool: "Agent", status: "completed", start: NOW - 120_000, end: NOW - 60_000, input: { description: "synth-agents-task-stopped" }, childSessionId: AG_STOP_C, timeCreated: NOW - 120_000, timeUpdated: NOW - 60_000 });
// Ошибочный ребёнок: статус error, endedAt = time_updated.
addSession(db1, { id: AG_ERR, taskType: "interactive", directory: DIR_ONE, title: "synth-agents-child-error", created: NOW - 3_600_000, updated: NOW });
addSession(db1, { id: AG_ERR_C, taskType: "subagent_child", parentId: AG_ERR, directory: DIR_ONE, title: "synth-agents-child-error-c", created: NOW - 120_000, updated: NOW - 60_000, lastOutcome: "error" });
// Станция idle: единственный остановленный ребёнок, других активных событий agents нет.
addSession(db1, { id: AG_STOP_IDLE, taskType: "interactive", directory: DIR_ONE, title: "synth-agents-stop-idle", created: NOW - 3_600_000, updated: NOW });
addSession(db1, { id: AG_STOP_IDLE_C, taskType: "subagent_child", parentId: AG_STOP_IDLE, directory: DIR_ONE, title: "synth-agents-stop-idle-c", created: NOW - 120_000, updated: NOW - 60_000, lastOutcome: "interrupted" });
// Станция attention: единственное событие станции agents — ошибка ребёнка, нет running.
addSession(db1, { id: AG_ERR_ATT, taskType: "interactive", directory: DIR_ONE, title: "synth-agents-err-attention", created: NOW - 3_600_000, updated: NOW });
addSession(db1, { id: AG_ERR_ATT_C, taskType: "subagent_child", parentId: AG_ERR_ATT, directory: DIR_ONE, title: "synth-agents-err-attention-c", created: NOW - 120_000, updated: NOW - 60_000, lastOutcome: "error" });
// Два ребёнка: остановленный (done) и продолжающий работу (running) → станция active.
addSession(db1, { id: AG_MIX, taskType: "interactive", directory: DIR_ONE, title: "synth-agents-mix", created: NOW - 3_600_000, updated: NOW });
addSession(db1, { id: AG_MIX_STOP, taskType: "subagent_child", parentId: AG_MIX, directory: DIR_ONE, title: "synth-agents-mix-stop", created: NOW - 200_000, updated: NOW - 150_000, lastOutcome: "interrupted" });
addSession(db1, { id: AG_MIX_RUN, taskType: "subagent_child", parentId: AG_MIX, directory: DIR_ONE, title: "synth-agents-mix-run", created: NOW - 100_000, updated: NOW - 90_000 });
// Инвариант epoch: ребёнок NULL старше окна (unknown) закрывается в проверке.
addSession(db1, { id: AG_EPOCH, taskType: "interactive", directory: DIR_ONE, title: "synth-agents-epoch", created: NOW - 3_600_000, updated: NOW });
addSession(db1, { id: AG_EPOCH_C, taskType: "subagent_child", parentId: AG_EPOCH, directory: DIR_ONE, title: "synth-agents-epoch-c", created: NOW - 4_000_000, updated: NOW - 3_900_000 });

// --- 1D: перезапуск после исхода. Хост не очищает session.last_outcome при
//  повторном запуске той же сессии. Два независимых признака «снова работает»:
//  живая runtime-строка (session_runtime_presence) и персистентная активность
//  самого ребёнка новее terminal-записи (message/part/tool_usage). ---
const AG_RESTART = "sess-g4-AGENTS-restart";
const AG_RESTART_C = "sess-g4-AGENTS-restart-c";
const AG_RESTART_LIVE = "sess-g4-AGENTS-restart-live";
const AG_RESTART_LIVE_C = "sess-g4-AGENTS-restart-live-c";
const AG_RESTART_ACT = "sess-g4-AGENTS-restart-act";
const AG_RESTART_ACT_C = "sess-g4-AGENTS-restart-act-c";
const AG_TWO_RESTART = "sess-g4-AGENTS-two-restart";
const AG_TWO_RESTART_RUN = "sess-g4-AGENTS-two-restart-run";
const AG_TWO_RESTART_ERR = "sess-g4-AGENTS-two-restart-err";
const AG_STALE_ACT = "sess-g4-AGENTS-stale-act";
const AG_STALE_ACT_C = "sess-g4-AGENTS-stale-act-c";
// Контроль: без присутствия и без новой активности исход терминален.
addSession(db1, { id: AG_RESTART, taskType: "interactive", directory: DIR_ONE, title: "synth-agents-restart", created: NOW - 3_600_000, updated: NOW });
addSession(db1, { id: AG_RESTART_C, taskType: "subagent_child", parentId: AG_RESTART, directory: DIR_ONE, title: "synth-agents-restart-c", created: NOW - 300_000, updated: NOW - 60_000, lastOutcome: "error" });
// Присутствие: runtime жив — running.
addSession(db1, { id: AG_RESTART_LIVE, taskType: "interactive", directory: DIR_ONE, title: "synth-agents-restart-live", created: NOW - 3_600_000, updated: NOW });
addSession(db1, { id: AG_RESTART_LIVE_C, taskType: "subagent_child", parentId: AG_RESTART_LIVE, directory: DIR_ONE, title: "synth-agents-restart-live-c", created: NOW - 300_000, updated: NOW - 60_000, lastOutcome: "error" });
addPresence(db1, AG_RESTART_LIVE_C);
// Активность: message ребёнка новее time_updated — running.
addSession(db1, { id: AG_RESTART_ACT, taskType: "interactive", directory: DIR_ONE, title: "synth-agents-restart-act", created: NOW - 3_600_000, updated: NOW });
addSession(db1, { id: AG_RESTART_ACT_C, taskType: "subagent_child", parentId: AG_RESTART_ACT, directory: DIR_ONE, title: "synth-agents-restart-act-c", created: NOW - 300_000, updated: NOW - 60_000, lastOutcome: "error" });
addMessage(db1, { id: "msg-agrestart-act", sessionId: AG_RESTART_ACT_C, sequence: 1, role: "assistant", time: NOW - 30_000 });
// Два активных: обычный running + перезапуск после error по активности.
addSession(db1, { id: AG_TWO_RESTART, taskType: "interactive", directory: DIR_ONE, title: "synth-agents-two-restart", created: NOW - 3_600_000, updated: NOW });
addSession(db1, { id: AG_TWO_RESTART_RUN, taskType: "subagent_child", parentId: AG_TWO_RESTART, directory: DIR_ONE, title: "synth-agents-two-restart-run", created: NOW - 120_000, updated: NOW - 60_000 });
addSession(db1, { id: AG_TWO_RESTART_ERR, taskType: "subagent_child", parentId: AG_TWO_RESTART, directory: DIR_ONE, title: "synth-agents-two-restart-err", created: NOW - 300_000, updated: NOW - 90_000, lastOutcome: "error" });
addMessage(db1, { id: "msg-agtwo-restart", sessionId: AG_TWO_RESTART_ERR, sequence: 1, role: "assistant", time: NOW - 30_000 });
// Старый NULL без активности — unknown; свежая активность ребёнка — running.
addSession(db1, { id: AG_STALE_ACT, taskType: "interactive", directory: DIR_ONE, title: "synth-agents-stale-act", created: NOW - 3_600_000, updated: NOW });
addSession(db1, { id: AG_STALE_ACT_C, taskType: "subagent_child", parentId: AG_STALE_ACT, directory: DIR_ONE, title: "synth-agents-stale-act-c", created: NOW - 40 * 60_000, updated: NOW - 31 * 60_000 });
addMessage(db1, { id: "msg-agstale-act", sessionId: AG_STALE_ACT_C, sequence: 1, role: "assistant", time: NOW - 60_000 });
// Последовательность error → работа → done на одной сессии: стартовое состояние —
// error без turn_usage и новой активности; шаги «работа» и «done» добавляет
// проверка через мутацию БД (как хост пишет message + turn_usage).
const AG_ERR_SEQ = "sess-g4-AGENTS-err-seq";
const AG_ERR_SEQ_C = "sess-g4-AGENTS-err-seq-c";
addSession(db1, { id: AG_ERR_SEQ, taskType: "interactive", directory: DIR_ONE, title: "synth-agents-err-seq", created: NOW - 3_600_000, updated: NOW });
addSession(db1, { id: AG_ERR_SEQ_C, taskType: "subagent_child", parentId: AG_ERR_SEQ, directory: DIR_ONE, title: "synth-agents-err-seq-c", created: NOW - 300_000, updated: NOW - 120_000, lastOutcome: "error" });

// Перезапуск после completed (без ошибки): message трогает time_updated до
// своего времени, поэтому «активность новее time_updated» не срабатывает;
// отличие от свежего done даёт только turn_usage.completed_at прошлого хода.
const AG_RESTART_DONE = "sess-g4-AGENTS-restart-done";
const AG_RESTART_DONE_C = "sess-g4-AGENTS-restart-done-c";
addSession(db1, { id: AG_RESTART_DONE, taskType: "interactive", directory: DIR_ONE, title: "synth-agents-restart-done", created: NOW - 3_600_000, updated: NOW });
addSession(db1, { id: AG_RESTART_DONE_C, taskType: "subagent_child", parentId: AG_RESTART_DONE, directory: DIR_ONE, title: "synth-agents-restart-done-c", created: NOW - 300_000, updated: NOW - 60_000, lastOutcome: "completed" });
addMessage(db1, { id: "msg-agrestart-done", sessionId: AG_RESTART_DONE_C, sequence: 1, role: "user", time: NOW - 60_000 });
insertTurnUsage(db1, { sessionId: AG_RESTART_DONE_C, turnId: "turn-agrestart-done", status: "completed", started: NOW - 300_000, completed: NOW - 300_000 });

// Два перезапуска: один после completed, второй после error — оба running.
const AG_TWO_RESTART2 = "sess-g4-AGENTS-two-restart2";
const AG_TWO_RESTART2_DONE = "sess-g4-AGENTS-two-restart2-done";
const AG_TWO_RESTART2_ERR = "sess-g4-AGENTS-two-restart2-err";
addSession(db1, { id: AG_TWO_RESTART2, taskType: "interactive", directory: DIR_ONE, title: "synth-agents-two-restart2", created: NOW - 3_600_000, updated: NOW });
addSession(db1, { id: AG_TWO_RESTART2_DONE, taskType: "subagent_child", parentId: AG_TWO_RESTART2, directory: DIR_ONE, title: "synth-agents-two-restart2-done", created: NOW - 300_000, updated: NOW - 60_000, lastOutcome: "completed" });
addMessage(db1, { id: "msg-agtwo-restart2-done", sessionId: AG_TWO_RESTART2_DONE, sequence: 1, role: "user", time: NOW - 60_000 });
insertTurnUsage(db1, { sessionId: AG_TWO_RESTART2_DONE, turnId: "turn-agtwo-restart2-done", status: "completed", started: NOW - 300_000, completed: NOW - 300_000 });
addSession(db1, { id: AG_TWO_RESTART2_ERR, taskType: "subagent_child", parentId: AG_TWO_RESTART2, directory: DIR_ONE, title: "synth-agents-two-restart2-err", created: NOW - 300_000, updated: NOW - 30_000, lastOutcome: "error" });
addMessage(db1, { id: "msg-agtwo-restart2-err", sessionId: AG_TWO_RESTART2_ERR, sequence: 1, role: "user", time: NOW - 30_000 });
insertTurnUsage(db1, { sessionId: AG_TWO_RESTART2_ERR, turnId: "turn-agtwo-restart2-err", status: "error", started: NOW - 300_000, completed: NOW - 300_000 });

// --- 1C: заполнитель «модель думает» при терминальных исходах ребёнка ---
// interrupted/error не подавляют валидный отдельный триггер (R2 от tool), но сами
// не создают заполнитель; completed по-прежнему запускает R2. Свежего
// assistant-обновления и открытой модели в этих фикстурах нет.
const GX_STOP_TRIGGER = "sess-g4-GAP-stop-trigger";
const GX_STOP_TRIGGER_C = "sess-g4-GAP-stop-trigger-c";
const GX_ERR_TRIGGER = "sess-g4-GAP-err-trigger";
const GX_ERR_TRIGGER_C = "sess-g4-GAP-err-trigger-c";
const GX_STOP_ONLY = "sess-g4-GAP-stop-only";
const GX_STOP_ONLY_C = "sess-g4-GAP-stop-only-c";
const GX_ERR_ONLY = "sess-g4-GAP-err-only";
const GX_ERR_ONLY_C = "sess-g4-GAP-err-only-c";
// Интерактивная сессия с одной репликой пользователя и ответом ассистента:
// общая форма для триггеров GX_* и служебных MS_*.
const addSessionWithTurn = (db, id, title) => {
  addSession(db, { id, taskType: "interactive", directory: DIR_ONE, title, created: NOW - 3_600_000, updated: NOW });
  addMessage(db, { id: `msg-${id}-u`, sessionId: id, sequence: 1, role: "user", time: NOW - 600_000 });
  addMessage(db, { id: `msg-${id}-a`, sessionId: id, sequence: 2, role: "assistant", time: NOW - 500_000 });
};
for (const [id, title] of [
  [GX_STOP_TRIGGER, "synth-gap-stop-trigger"], [GX_ERR_TRIGGER, "synth-gap-err-trigger"],
  [GX_STOP_ONLY, "synth-gap-stop-only"], [GX_ERR_ONLY, "synth-gap-err-only"],
]) {
  addSessionWithTurn(db1, id, title);
}
// Отдельный валидный триггер R2: tool done после начала assistant, в пределах 5 мин.
for (const [parent, childId, outcome] of [
  [GX_STOP_TRIGGER, GX_STOP_TRIGGER_C, "interrupted"],
  [GX_ERR_TRIGGER, GX_ERR_TRIGGER_C, "error"],
]) {
  addSession(db1, { id: childId, taskType: "subagent_child", parentId: parent, directory: DIR_ONE, title: `synth-${childId}`, created: NOW - 320_000, updated: NOW - 300_000, lastOutcome: outcome });
  addToolPart(db1, { id: `prt-${parent}`, messageId: `msg-${parent}-a`, sessionId: parent, sequence: 1, callId: `call-${parent}`, tool: "Bash", status: "completed", start: NOW - 200_000, end: NOW - 60_000, timeCreated: NOW - 200_000, timeUpdated: NOW - 60_000 });
  addToolUsage(db1, { id: `tu-${parent}`, sessionId: parent, callId: `call-${parent}`, tool: "Bash", status: "completed", started: NOW - 200_000, completed: NOW - 60_000, durationMs: 140_000 });
}
// Терминальный исход без другого триггера: заполнитель не создаётся.
for (const [parent, childId, outcome] of [
  [GX_STOP_ONLY, GX_STOP_ONLY_C, "interrupted"],
  [GX_ERR_ONLY, GX_ERR_ONLY_C, "error"],
]) {
  addSession(db1, { id: childId, taskType: "subagent_child", parentId: parent, directory: DIR_ONE, title: `synth-${childId}`, created: NOW - 320_000, updated: NOW - 300_000, lastOutcome: outcome });
}

// --- 1C: источник модели (query_source) ---
// Служебный запрос не должен считаться работой модели и не должен вытеснять
// открытый main_turn; завершённый служебный не влияет на кольцо.
const MS_SVC_OPEN = "sess-g4-MODEL-svc-open";
const MS_SVC_FRESH = "sess-g4-MODEL-svc-fresh";
const MS_SVC_DONE_RING = "sess-g4-MODEL-svc-done-ring";
for (const [id, title] of [
  [MS_SVC_OPEN, "synth-model-svc-open"], [MS_SVC_FRESH, "synth-model-svc-fresh"],
  [MS_SVC_DONE_RING, "synth-model-svc-done-ring"],
]) {
  addSessionWithTurn(db1, id, title);
}
// Открытый служебный с отличимым model_id и без иных признаков работы.
insertModelUsage(db1, { id: "mu-svc-open", sessionId: MS_SVC_OPEN, querySource: "session_title", modelId: "svc-open-model", status: "running", started: NOW - 120_000 });
// Более свежий служебный рядом с открытым main_turn: вытеснять нельзя.
// first_token_at свежий — иначе по правилу 0.3.7 строка считалась бы очередью.
insertModelUsage(db1, { id: "mu-svc-fresh-main", sessionId: MS_SVC_FRESH, querySource: "main_turn", modelId: "main-open-model", status: "running", started: NOW - 600_000, firstToken: NOW - 100_000 });
insertModelUsage(db1, { id: "mu-svc-fresh-svc", sessionId: MS_SVC_FRESH, querySource: "session_title", modelId: "svc-newer-model", status: "running", started: NOW - 120_000 });
// Завершённый служебный с другим input_tokens не должен менять кольцо.
insertModelUsage(db1, { id: "mu-svc-ring-main", sessionId: MS_SVC_DONE_RING, querySource: "main_turn", modelId: "ring-main-model", status: "completed", started: NOW - 600_000, completed: NOW - 590_000, inputTokens: 4000, outputTokens: 10 });
insertModelUsage(db1, { id: "mu-svc-ring-svc", sessionId: MS_SVC_DONE_RING, querySource: "session_title", modelId: "svc-done-model", status: "completed", started: NOW - 500_000, completed: NOW - 490_000, inputTokens: 9999, outputTokens: 10 });

db1.close();

// --- профиль 2: сессия D в другом файле ---

const p2Dir = join(out, "profile2");
mkdirSync(p2Dir, { recursive: true });
const db2 = openDb(join(p2Dir, "db.sqlite"), "wal");
const D = "sess-g4-DDD-profile2";
addSession(db2, { id: D, taskType: "interactive", directory: DIR_OTHER, title: "synth-d", created: t(500), updated: t(520) });
addMessage(db2, { id: "msg-d1", sessionId: D, sequence: 1, role: "user", time: t(501) });
addMessage(db2, { id: "msg-d2", sessionId: D, sequence: 2, role: "assistant", time: t(502) });
addToolPart(db2, { id: "prt-d-bash", messageId: "msg-d2", sessionId: D, sequence: 1, callId: "call-d-bash", tool: "Bash", status: "completed", start: t(503), end: t(504), timeCreated: t(503), timeUpdated: t(504) });
addToolUsage(db2, { id: "tu-d-bash", sessionId: D, callId: "call-d-bash", tool: "Bash", status: "completed", started: t(503), completed: t(504), durationMs: 1000 });
db2.close();

// --- 1C: неполная схема model_usage (деградация без потери снимка) ---
// Замена model_usage в уже созданной БД: DROP TABLE снимает и её индексы.
const replaceModelUsage = (db, {
  querySource,
  inputTokens,
  sessionId = true,
  status = true,
  startedAt = true,
}) => {
  db.exec("DROP TABLE model_usage");
  const columns = MODEL_USAGE_COLUMNS.filter((column) => {
    if (column === "session_id") return sessionId;
    if (column === "query_source") return querySource;
    if (column === "status") return status;
    if (column === "started_at") return startedAt;
    if (column === "input_tokens") return inputTokens;
    return true;
  }).map((column) => `${column} ${MODEL_USAGE_COLUMN_TYPES[column]}`);
  db.exec(`CREATE TABLE model_usage (${columns.join(", ")})`);
  // Индексы — только по фактически существующим колонкам.
  if (sessionId) db.exec("CREATE INDEX model_usage_session_turn_idx ON model_usage(session_id, turn_id)");
  if (querySource) db.exec("CREATE INDEX model_usage_query_source_idx ON model_usage(query_source)");
};

// Без query_source: прежняя эвристика выбора открытого запроса, кольцо без кандидата.
const noSourceDir = join(out, "profile_no_source");
mkdirSync(noSourceDir, { recursive: true });
const dbNoSource = openDb(join(noSourceDir, "db.sqlite"), "delete");
replaceModelUsage(dbNoSource, { querySource: false, inputTokens: true });
const NS_OPEN = "sess-g4-NOSRC-open";
addSession(dbNoSource, { id: NS_OPEN, taskType: "interactive", directory: DIR_ONE, title: "synth-nosrc-open", created: NOW - 600_000, updated: NOW });
addMessage(dbNoSource, { id: "msg-ns-u", sessionId: NS_OPEN, sequence: 1, role: "user", time: NOW - 600_000 });
addMessage(dbNoSource, { id: "msg-ns-a", sessionId: NS_OPEN, sequence: 2, role: "assistant", time: NOW - 500_000 });
dbNoSource.prepare("INSERT INTO model_usage (id, session_id, turn_id, provider_id, model_id, mode, status, started_at, first_token_at, completed_at, input_tokens, output_tokens) VALUES (?,?,NULL,NULL,?,NULL,'running',?,?,NULL,100,10)")
  .run("mu-ns-open", NS_OPEN, "ns-open-model", NOW - 120_000, NOW - 100_000);
dbNoSource.close();

// Без input_tokens: открытый запрос работает, но кольцо не собирается.
const ringMissingDir = join(out, "profile_ring_missing");
mkdirSync(ringMissingDir, { recursive: true });
const dbRingMissing = openDb(join(ringMissingDir, "db.sqlite"), "delete");
replaceModelUsage(dbRingMissing, { querySource: true, inputTokens: false });
const RM_DONE = "sess-g4-RINGMISS-done";
addSession(dbRingMissing, { id: RM_DONE, taskType: "interactive", directory: DIR_ONE, title: "synth-ringmiss-done", created: NOW - 600_000, updated: NOW });
addMessage(dbRingMissing, { id: "msg-rm-u", sessionId: RM_DONE, sequence: 1, role: "user", time: NOW - 600_000 });
addMessage(dbRingMissing, { id: "msg-rm-a", sessionId: RM_DONE, sequence: 2, role: "assistant", time: NOW - 500_000 });
dbRingMissing.prepare("INSERT INTO model_usage (id, session_id, turn_id, query_source, provider_id, model_id, mode, status, started_at, completed_at, output_tokens) VALUES (?,?,?,'main_turn',NULL,?,NULL,'completed',?,?,10)")
  .run("mu-rm-done", RM_DONE, "turn-rm", "rm-model", NOW - 600_000, NOW - 590_000);
dbRingMissing.close();

// --- 1C: неполная схема model_usage — отсутствует ровно одна колонка кольца ---
// Контроль — существующая сессия A и завершённый main_turn mu-a-1 из секции проверок
// кольца (input_tokens 12000). Единственное отличие каждой БД — отсутствующая
// колонка; в схеме без session_id строка намеренно не привязывается к сессии.
const RING_CONTROL = {
  id: "mu-a-1",
  sessionId: A,
  turnId: "turn-a1",
  querySource: "main_turn",
  providerId: "synth-provider",
  modelId: "synth-model",
  mode: "build",
  status: "completed",
  startedAt: t(2),
  completedAt: t(9),
  inputTokens: 12000,
  outputTokens: 500,
};

const RING_CONTROL_VALUES = {
  id: RING_CONTROL.id,
  session_id: RING_CONTROL.sessionId,
  turn_id: RING_CONTROL.turnId,
  query_source: RING_CONTROL.querySource,
  provider_id: RING_CONTROL.providerId,
  model_id: RING_CONTROL.modelId,
  mode: RING_CONTROL.mode,
  status: RING_CONTROL.status,
  started_at: RING_CONTROL.startedAt,
  first_token_at: null,
  completed_at: RING_CONTROL.completedAt,
  input_tokens: RING_CONTROL.inputTokens,
  output_tokens: RING_CONTROL.outputTokens,
};
const insertRingControl = (db, { sessionId, status, startedAt }) => {
  const columns = MODEL_USAGE_COLUMNS.filter((column) => {
    if (column === "session_id") return sessionId;
    if (column === "status") return status;
    if (column === "started_at") return startedAt;
    return true;
  });
  const values = columns.map((column) => RING_CONTROL_VALUES[column]);
  db.prepare(`INSERT INTO model_usage (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(",")})`).run(...values);
};

const ringMissingVariants = [
  { column: "session_id", dir: "profile_ring_missing_session_id", sessionId: false, status: true, startedAt: true },
  { column: "status", dir: "profile_ring_missing_status", sessionId: true, status: false, startedAt: true },
  { column: "started_at", dir: "profile_ring_missing_started_at", sessionId: true, status: true, startedAt: false },
];
const ringMissingDirs = {};
for (const variant of ringMissingVariants) {
  const dir = join(out, variant.dir);
  mkdirSync(dir, { recursive: true });
  const db = openDb(join(dir, "db.sqlite"), "delete");
  replaceModelUsage(db, {
    querySource: true,
    inputTokens: true,
    sessionId: variant.sessionId,
    status: variant.status,
    startedAt: variant.startedAt,
  });
  addSession(db, { id: A, taskType: "interactive", directory: DIR_ONE, title: CANARIES.title, created: t(0), updated: t(120) });
  addMessage(db, { id: "msg-a1", sessionId: A, sequence: 1, role: "user", time: t(1), text: CANARIES.prompt });
  addMessage(db, { id: "msg-a2", sessionId: A, sequence: 2, role: "assistant", time: t(2) });
  insertRingControl(db, variant);
  db.close();
  ringMissingDirs[variant.column] = join(dir, "db.sqlite");
}

// --- BUSY-фикстура: DELETE-журнал, детерминированная блокировка ---

const busyDir = join(out, "busy");
mkdirSync(busyDir, { recursive: true });
const dbBusy = openDb(join(busyDir, "db.sqlite"), "delete");
addSession(dbBusy, { id: "sess-g4-BUSY", taskType: "interactive", directory: DIR_ONE, title: "synth-busy", created: t(0), updated: t(10) });
addMessage(dbBusy, { id: "msg-busy1", sessionId: "sess-g4-BUSY", sequence: 1, role: "user", time: t(1) });
dbBusy.close();

// --- WAL-фикстура: sidecar-файлы присутствуют (положительный контроль) ---

const walDir = join(out, "walpos");
mkdirSync(walDir, { recursive: true });
const dbWal = openDb(join(walDir, "db.sqlite"), "wal");
addSession(dbWal, { id: "sess-g4-WAL", taskType: "interactive", directory: DIR_ONE, title: "synth-wal", created: t(0), updated: t(10) });
addMessage(dbWal, { id: "msg-wal1", sessionId: "sess-g4-WAL", sequence: 1, role: "user", time: t(1) });
// Файлы копируются, пока соединение открыто и -wal ещё существует.
copyFileSync(join(walDir, "db.sqlite"), join(walDir, "snapshot.sqlite"));
copyFileSync(join(walDir, "db.sqlite-wal"), join(walDir, "snapshot.sqlite-wal"));
copyFileSync(join(walDir, "db.sqlite-shm"), join(walDir, "snapshot.sqlite-shm"));
dbWal.close();

// Копия основного файла БЕЗ sidecar — для проверки каталога без прав на запись.
const roDir = join(out, "walro", "ro-dir");
mkdirSync(roDir, { recursive: true });
copyFileSync(join(walDir, "snapshot.sqlite"), join(roDir, "db.sqlite"));

// --- несовместимая схема ---

const incDir = join(out, "incompatible");
mkdirSync(incDir, { recursive: true });
const dbInc = new DatabaseSync(join(incDir, "db.sqlite"));
dbInc.exec("CREATE TABLE foo (bar TEXT); INSERT INTO foo VALUES ('x');");
dbInc.close();

// --- большая БД для перфа ---

const bigDir = join(out, "big");
mkdirSync(bigDir, { recursive: true });
const dbBig = openDb(join(bigDir, "db.sqlite"), "wal");
dbBig.exec("BEGIN");
const SESSIONS_BIG = 8;
const MSG_PER_SESSION = 2500;
for (let s = 0; s < SESSIONS_BIG; s += 1) {
  const sid = `sess-g4-big-${String(s).padStart(2, "0")}`;
  addSession(dbBig, { id: sid, taskType: "interactive", directory: `C:\\synth\\big-${s}`, title: `synth-big-${s}`, created: BASE, updated: BASE + MSG_PER_SESSION * 1000 });
  const insertMessage = dbBig.prepare("INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?,?,?,?,?,?)");
  const insertPart = dbBig.prepare("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?,?,?,?,?,?,?)");
  const insertUsage = dbBig.prepare("INSERT INTO tool_usage (id, session_id, turn_id, tool_call_id, tool_name, approval_status, status, started_at, completed_at, duration_ms) VALUES (?,?,NULL,?,?,?,?,?,?,?)");
  for (let m = 0; m < MSG_PER_SESSION; m += 1) {
    const msgId = `bm-${s}-${m}`;
    const role = m % 2 === 0 ? "user" : "assistant";
    const time = BASE + m * 1000;
    insertMessage.run(msgId, sid, time, time, JSON.stringify({ role, agent: "zcode-agent", time: new Date(time).toISOString() }), m);
    if (role === "assistant") {
      const partId = `bp-${s}-${m}`;
      const start = time + 1;
      const end = time + 60;
      insertPart.run(partId, msgId, sid, start, end, JSON.stringify({ type: "tool", callID: `bc-${s}-${m}`, tool: "Bash", state: { status: "completed", time: { start: new Date(start).toISOString(), end: new Date(end).toISOString() } } }), 1);
      if (m % 4 === 1) {
        insertUsage.run(`bu-${s}-${m}`, sid, `bc-${s}-${m}`, "Bash", "allowed", "completed", start, end, 59);
      }
      dbBig.prepare("INSERT INTO model_usage (id, session_id, turn_id, query_source, provider_id, model_id, mode, status, started_at, completed_at, input_tokens, output_tokens) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(`bmu-${s}-${m}`, sid, `bt-${s}-${m}`, "main_turn", "synth-provider", "synth-model", "build", "completed", time, end, 10000 + m, 300);
    }
  }
}
dbBig.exec("COMMIT");
dbBig.close();

// --- UI-фикстура (опционально): отдельная SQLite С НУЛЯ под сохранённый чат ---
// Создаётся только при uiSession=<id>; профиль и реальные БД не затрагиваются.
// Набор: user + assistant + Bash done + второй user; канарки — в title/preview/
// args/output/error/directory, чтобы проверять их отсутствие в DOM панели.
let uiDir = null;
if (uiSessionId) {
  uiDir = join(out, "ui");
  mkdirSync(uiDir, { recursive: true });
  const dbUi = openDb(join(uiDir, "db.sqlite"), "delete");
  addSession(dbUi, { id: uiSessionId, taskType: "interactive", directory: CANARIES.directory, title: CANARIES.title, created: t(1000), updated: t(1200) });
  addMessage(dbUi, { id: "msg-ui-1", sessionId: uiSessionId, sequence: 0, role: "user", time: t(1001), text: CANARIES.prompt });
  addMessage(dbUi, { id: "msg-ui-2", sessionId: uiSessionId, sequence: 1, role: "assistant", time: t(1002) });
  addToolPart(dbUi, { id: "prt-ui-bash", messageId: "msg-ui-2", sessionId: uiSessionId, sequence: 0, callId: "call-ui-bash", tool: "Bash", status: "completed", start: t(1003), end: t(1005), input: CANARIES.args, output: CANARIES.toolOutput, timeCreated: t(1003), timeUpdated: t(1005) });
  addToolUsage(dbUi, { id: "tu-ui-bash", sessionId: uiSessionId, callId: "call-ui-bash", tool: "Bash", status: "completed", started: t(1003), completed: t(1005), durationMs: 2000 });
  addMessage(dbUi, { id: "msg-ui-3", sessionId: uiSessionId, sequence: 2, role: "user", time: t(1101) });
  // Канарок-ошибка в tool_usage той же сессии.
  addToolUsage(dbUi, { id: "tu-ui-err", sessionId: uiSessionId, callId: "call-ui-err", tool: "Write", status: "error", started: t(1102), completed: t(1103), errorMessage: CANARIES.toolError });
  dbUi.prepare("INSERT INTO model_usage (id, session_id, turn_id, query_source, provider_id, model_id, mode, status, started_at, completed_at, input_tokens, output_tokens) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("mu-ui-1", uiSessionId, "turn-ui-1", "main_turn", "synth-provider", "synth-model", "build", "completed", t(1002), t(1200), 900, 40);
  dbUi.close();
}

// --- манифест для харнесса ---

// Каждая метка привязана к целевому полю конкретной строки: харнесс считает
// вхождения read-only SQL и не засчитывает метку, которой нет в источнике.
const CANARY_TARGETS = [
  { canary: CANARIES.title, db: "profile1", sql: "SELECT count(*) AS n FROM session WHERE id = ? AND title = ?", params: [A, CANARIES.title] },
  { canary: CANARIES.prompt, db: "profile1", sql: "SELECT count(*) AS n FROM message WHERE id = ? AND json_extract(data, '$.preview') = ?", params: ["msg-a1", CANARIES.prompt] },
  { canary: CANARIES.args, db: "profile1", sql: "SELECT count(*) AS n FROM part WHERE id = ? AND json_extract(data, '$.state.input') = ?", params: ["prt-a-bash", CANARIES.args] },
  { canary: CANARIES.toolOutput, db: "profile1", sql: "SELECT count(*) AS n FROM part WHERE id = ? AND json_extract(data, '$.state.output') = ?", params: ["prt-a-bash", CANARIES.toolOutput] },
  { canary: CANARIES.toolError, db: "profile1", sql: "SELECT count(*) AS n FROM tool_usage WHERE id = ? AND error_message = ?", params: ["tu-b-write", CANARIES.toolError] },
  { canary: CANARIES.mcpName, db: "profile1", sql: "SELECT count(*) AS n FROM part WHERE id = ? AND json_extract(data, '$.tool') = ?", params: ["prt-a-zorg", CANARIES.mcpName] },
  { canary: CANARIES.sessionUuid, db: "profile1", sql: "SELECT count(*) AS n FROM part WHERE id = ? AND json_extract(data, '$.metadata.childSessionId') = ?", params: ["prt-a-agent-bad", CANARIES.sessionUuid] },
  { canary: CANARIES.directory, db: "profile1", sql: "SELECT count(*) AS n FROM session WHERE id = ? AND directory = ?", params: [E, CANARIES.directory] },
  // Ребёнок-цель для канарейки title больше не нужен: с 0.3.8 заголовок ребёнка
  // намеренно выводится в detail его события. Канарейки остаются на родительских
  // сессиях A, AG и AG_STOP: их заголовки в снимок не попадают.
  { canary: CANARIES.title, db: "profile1", sql: "SELECT count(*) AS n FROM session WHERE id = ? AND title = ?", params: [AG, CANARIES.title] },
  { canary: CANARIES.title, db: "profile1", sql: "SELECT count(*) AS n FROM session WHERE id = ? AND title = ?", params: [AG_STOP, CANARIES.title] },
];

const manifest = {
  out,
  canaries: Object.values(CANARIES),
  canaryTargets: CANARY_TARGETS,
  nowMs: NOW,
  // Контроль кольца: существующая сессия A и завершённый main_turn mu-a-1.
  // Время и токены принадлежат фикстуре — харнесс не угадывает их.
  ringMissingControl: {
    sessionId: A,
    inputTokens: RING_CONTROL.inputTokens,
    outputTokens: RING_CONTROL.outputTokens,
    startedAt: RING_CONTROL.startedAt,
    completedAt: RING_CONTROL.completedAt,
    contextWindow: 200000,
  },
  // Пять вариантов неполной схемы: две прежние (query_source, input_tokens)
  // и три новые — отсутствует ровно одна колонка model_usage.
  ringMissingColumns: ringMissingVariants.map((variant) => ({
    column: variant.column,
    db: ringMissingDirs[variant.column],
    sessionId: A,
  })),
  sessions: {
    A, B, C, E, F, CS, D,
    M,
    DT, FB,
    HA, HB,
    F1, F2, F3, F4, F5,
    G1, G1S, G1O, G1F, G2T, G2C, G2E, G2U, G2D, G2X, G2W,
    G3R, G3C, G3Q, G3Q2, G4N, G5,
    AG, AG_IDLE, AG_THREE, AG_LIMIT, AG_WIN, AG_GAP_OPEN, AG_GAP_DONE, AG_LINKP,
    AG_RUN, AG_OLD, AG_DONE, AG_FUT, AG_DEL, AG_LINK, AG_FORK, AG_OTHER,
    AG_GAP_OPEN_C, AG_GAP_DONE_C,
    AG_STOP, AG_ERR, AG_STOP_IDLE, AG_ERR_ATT, AG_MIX, AG_EPOCH,
    AG_STOP_C, AG_ERR_C, AG_STOP_IDLE_C, AG_ERR_ATT_C, AG_MIX_STOP, AG_MIX_RUN, AG_EPOCH_C,
    AG_RESTART, AG_RESTART_C, AG_RESTART_LIVE, AG_RESTART_LIVE_C,
    AG_RESTART_ACT, AG_RESTART_ACT_C,
    AG_TWO_RESTART, AG_TWO_RESTART_RUN, AG_TWO_RESTART_ERR,
    AG_STALE_ACT, AG_STALE_ACT_C,
    AG_ERR_SEQ, AG_ERR_SEQ_C,
    AG_RESTART_DONE, AG_RESTART_DONE_C,
    AG_TWO_RESTART2, AG_TWO_RESTART2_DONE, AG_TWO_RESTART2_ERR,
    GX_STOP_TRIGGER, GX_STOP_TRIGGER_C, GX_ERR_TRIGGER, GX_ERR_TRIGGER_C,
    GX_STOP_ONLY, GX_STOP_ONLY_C, GX_ERR_ONLY, GX_ERR_ONLY_C,
    MS_SVC_OPEN, MS_SVC_FRESH, MS_SVC_DONE_RING,
    MT_QUEUE, MT_GENERATING, MT_THINKING, MT_THINKING_LONG, MT_THINKING_USAGE,
    MT_QUEUE_GRACE, MT_TERMINAL_USAGE, MT_PAUSE, MT_SERVICE,
    MT_TURN_DONE, MT_TURN_DONE_PARTS, MT_TOKEN_FRESH, MT_TOKEN_STALE, MT_TOKEN_STALE_OPEN,
    MT_TURN_PRIORITY,
    MT_OPEN_TURN, MT_OPEN_TURN_FLUSHED, MT_OPEN_TURN_TOOL,
    MT_OPEN_TURN_ENDED, MT_OPEN_TURN_STALE, MT_FINISHED_TURN,
    NS_OPEN, RM_DONE,
    busy: "sess-g4-BUSY",
    wal: "sess-g4-WAL",
  },
  dirs: {
    profile1: join(p1Dir, "db.sqlite"),
    profile2: join(p2Dir, "db.sqlite"),
    profileNoSource: join(noSourceDir, "db.sqlite"),
    profileRingMissing: join(ringMissingDir, "db.sqlite"),
    profileRingMissingSessionId: ringMissingDirs.session_id,
    profileRingMissingStatus: ringMissingDirs.status,
    profileRingMissingStartedAt: ringMissingDirs.started_at,
    busy: join(busyDir, "db.sqlite"),
    walWithSidecars: join(walDir, "snapshot.sqlite"),
    walMainOnlySource: join(walDir, "snapshot.sqlite"),
    walRoDir: roDir,
    incompatible: join(incDir, "db.sqlite"),
    big: join(bigDir, "db.sqlite"),
    missing: join(out, "not-there", "db.sqlite"),
    ...(uiSessionId ? { ui: join(uiDir, "db.sqlite") } : {}),
  },
  uiSession: uiSessionId,
  liveMarkerMessage: LIVE_MARKER_MSG,
};
writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 2));
console.log(`g4-synth: fixtures written to ${out}`);
console.log(`g4-synth: big db sessions=${SESSIONS_BIG}x${MSG_PER_SESSION} messages`);
