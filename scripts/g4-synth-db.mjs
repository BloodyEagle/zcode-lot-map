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
import { homedir } from "node:os";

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

const out = resolveRealOrNearest(arg("out", "C:/t/g4synth"));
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
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn_id TEXT,
  query_source TEXT,
  provider_id TEXT,
  model_id TEXT,
  mode TEXT,
  status TEXT,
  started_at INTEGER,
  completed_at INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER
);
CREATE INDEX model_usage_session_turn_idx ON model_usage(session_id, turn_id);
CREATE INDEX model_usage_query_source_idx ON model_usage(query_source);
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

function addMessage(db, { id, sessionId, sequence, role, time, synthetic, text, extra }) {
  const data = {
    role,
    agent: "zcode-agent",
    time: new Date(time).toISOString(),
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

const insertModelUsage = (db, { id, sessionId, status, started, completed }) =>
  db.prepare(
    "INSERT INTO model_usage (id, session_id, turn_id, query_source, provider_id, model_id, mode, status, started_at, completed_at, input_tokens, output_tokens) VALUES (?,?,NULL,'main_turn',NULL,NULL,NULL,?,?,?,NULL,NULL)",
  ).run(id, sessionId, status, started, completed);

// F1: запрос в полёте (открытая старая строка не старше 30 минут), сообщение старое.
addSession(db1, { id: F1, taskType: "interactive", directory: DIR_ONE, title: "synth-live-f1", created: t(3400), updated: NOW });
addMessage(db1, { id: "msg-l1-u", sessionId: F1, sequence: 1, role: "user", time: t(3401) });
addMessage(db1, { id: "msg-l1-a", sessionId: F1, sequence: 2, role: "assistant", time: t(3402) });
insertModelUsage(db1, { id: "mu-l1-open", sessionId: F1, status: "running", started: NOW - 120_000, completed: null });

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

// Синтетический ход, который живой writer добавит в A во время проверки.
const LIVE_MARKER_MSG = "msg-a-live-marker";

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
];

const manifest = {
  out,
  canaries: Object.values(CANARIES),
  canaryTargets: CANARY_TARGETS,
  nowMs: NOW,
  sessions: {
    A, B, C, E, F, CS, D,
    M,
    HA, HB,
    F1, F2, F3, F4, F5,
    busy: "sess-g4-BUSY",
    wal: "sess-g4-WAL",
  },
  dirs: {
    profile1: join(p1Dir, "db.sqlite"),
    profile2: join(p2Dir, "db.sqlite"),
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
