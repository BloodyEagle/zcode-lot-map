#!/usr/bin/env node
// G4-харнесс: сырой JSON-RPC поверх stdio к собранному board-server.mjs.
// Проверяет адаптер SQLite и канонический снимок (этап 3, G4) на синтетике:
// изоляция A/B одной БД, два профильных файла, объединение part/tool_usage,
// отсутствующая/несовместимая БД, SQLITE_BUSY, WAL/SHM, канарки, окно/бюджет.
// Требует: npm run build и node scripts/g4-synth-db.mjs out=<dir> (фикстуры
// пересоздаются только в новом каталоге или каталоге с маркером
// .g4-synth-fixtures; посторонний непустой каталог даёт отказ генератора).
// Запуск: node scripts/g4-adapter-checks.mjs out=C:/t/g4synth [server=<abs path>]
// Выход 0 — все проверки прошли; 1 — есть FAIL.
// Параметр server= задаёт проверяемый файл сервера явно (QA-прогоны на сверенном
// кандидате); без него поведение прежнее — plugins/lot-map/server/board-server.mjs.
// Runtime дочернего сервера — process.execPath (см. openServer), поэтому
// запускать сам харнесс нужно тем же Node, которым должен работать сервер.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { findLeaks } from "./leak-guard.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_SERVER_PATH = join(root, "plugins", "lot-map", "server", "board-server.mjs");

const arg = (name) => process.argv.slice(2).find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
const out = arg("out") ?? "C:/t/g4synth";
// server= обязателен только для QA-прогонов: при передаче путь проверяется и не
// заменяется дефолтом. Ошибка пути — явный отказ, а не молчаливый откат.
const serverArg = arg("server");
if (serverArg !== undefined) {
  const resolvedServer = isAbsolute(serverArg) ? serverArg : resolve(root, serverArg);
  if (!existsSync(resolvedServer) || !statSync(resolvedServer).isFile()) {
    console.error(`server path does not exist or is not a file: ${resolvedServer}`);
    process.exit(1);
  }
}
const serverPath = serverArg === undefined
  ? DEFAULT_SERVER_PATH
  : (isAbsolute(serverArg) ? serverArg : resolve(root, serverArg));

// Фикстуры пересоздаются при каждом прогоне: проверки мутируют их
// (live-writer, шумовые строки) — изоляция проверяется на чистых данных.
const synth = spawnSync(process.execPath, [join(root, "scripts", "g4-synth-db.mjs"), `out=${out}`], { encoding: "utf8" });
if (synth.status !== 0) {
  // Отказ генератора (например, защищённое расположение out) — с кодом и текстом,
  // до любых действий харнесса.
  console.error(`fixture generation failed (exit ${String(synth.status)}): ${synth.stderr}`);
  process.exit(1);
}
const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));

const { A, B, C, E, F, CS, D, M } = manifest.sessions;
const DIRS = manifest.dirs;
const REQUEST_CONTEXT_KEY = "com.zcode/request-context";
const OWN_TOOL_NAME = "mcp__plugin_lot-map_board__get_board";

const results = [];
const allSnapshots = [];
// Наблюдаемые выходы приватностного скана: полные RPC-ответы, stderr каждого
// процесса сервера и доступные ответы discovery (типы выходов и счётчики ниже).
const rpcResponses = [];
const stderrCases = [];
const discoveryResponses = [];

function check(id, ok, detail) {
  results.push({ id, ok, detail: detail ?? "" });
  console.log(`${ok ? "PASS" : "FAIL"} ${id}${detail ? ` — ${detail}` : ""}`);
}

const epochOf = (sessionId) => `s-${createHash("sha256").update(sessionId, "utf8").digest("hex").slice(0, 8)}`;

const eventSig = (event) => `${event.kind}|${event.station}|${event.labelKey}|${event.status}`;
const multiset = (events) => events.map(eventSig).sort().join(",");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- транспорт: один процесс сервера на группу случаев ---

function openServer(envExtra) {
  const child = spawn(process.execPath, [serverPath], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...envExtra },
  });
  const state = { child, pending: new Map(), initiated: [], buffer: "", nextId: 1, stderr: "" };
  child.stderr.on("data", (chunk) => {
    state.stderr += chunk.toString("utf8");
  });
  child.stdout.on("data", (chunk) => {
    state.buffer += chunk.toString("utf8");
    for (;;) {
      const nl = state.buffer.indexOf("\n");
      if (nl < 0) break;
      const line = state.buffer.slice(0, nl).trim();
      state.buffer = state.buffer.slice(nl + 1);
      if (line.length === 0) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        check("wire-json", false, "сервер выдал не-JSON строку");
        continue;
      }
      if (message.id !== undefined && state.pending.has(message.id)) {
        state.pending.get(message.id)(message);
      } else {
        state.initiated.push(message);
      }
    }
  });
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const request = (method, params, timeoutMs = 15000) => {
    const id = state.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.pending.delete(id);
        reject(new Error(`timeout waiting for ${method}`));
      }, timeoutMs);
      state.pending.set(id, (message) => {
        clearTimeout(timer);
        state.pending.delete(id);
        rpcResponses.push({ method, message });
        resolve(message);
      });
      send({ jsonrpc: "2.0", id, method, params });
    });
  };
  const getBoard = async (sessionId, label) => {
    const response = await request("tools/call", {
      name: "get_board",
      arguments: {},
      _meta: {
        session_id: sessionId,
        [REQUEST_CONTEXT_KEY]: { session_id: sessionId },
        runtime_scope: "main",
      },
    });
    if (response.error !== undefined) {
      return { error: response.error, snapshot: null, label };
    }
    const snapshot = response.result?.structuredContent ?? null;
    if (snapshot !== null) allSnapshots.push({ label, sessionId, snapshot });
    return { error: null, snapshot, label };
  };
  return { ...state, send, request, getBoard };
}

async function initServer(envExtra, discover = false) {
  const server = openServer(envExtra);
  await sleep(300);
  await server.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "g4-adapter-checks", version: "0.1.0" },
  });
  server.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  if (discover) {
    for (const method of ["tools/list", "resources/list", "prompts/list", "resources/templates/list"]) {
      try {
        discoveryResponses.push({ method, response: await server.request(method, {}, 5000) });
      } catch (error) {
        discoveryResponses.push({ method, error: String(error) });
      }
    }
  }
  return server;
}

function closeServer(server) {
  server.child.kill();
  return new Promise((resolve) => server.child.on("close", () => {
    // Наблюдение stderr: пустые строки тоже учитываем как наблюдаемый выход.
    stderrCases.push(server.stderr);
    resolve();
  }));
}

// --- ожидаемые составы событий (kind|station|labelKey|status) ---

const EXPECTED_A = [
  "userMessage|you|station.you|done",
  "modelTurn|model|station.model|done",
  "modelTurn|model|station.model|done",
  "toolCall|shell|tool.bash|done",
  "toolCall|shell|tool.bash|running",
  "toolCall|files|tool.file-read|done",
  "toolCall|files|tool.file-write|denied",
  "toolCall|other|station.other|done",
  "toolCall|shell|tool.bash|unknown",
  "toolCall|files|tool.file-search|done",
  "toolCall|files|tool.file-edit|done",
  "toolCall|files|tool.file-search|done",
  "toolCall|network|tool.web-fetch|done",
  "toolCall|skills|tool.skill|running",
  "toolCall|agents|tool.agent|done",
  "toolCall|agents|tool.agent|done",
  "childSession|agents|tool.agent|done",
].sort().join(",");

const EXPECTED_B = [
  "userMessage|you|station.you|done",
  "modelTurn|model|station.model|done",
  "toolCall|files|tool.file-write|error",
].sort().join(",");

const EXPECTED_C = [
  "userMessage|you|station.you|done",
  "modelTurn|model|station.model|done",
  "toolCall|network|tool.web-fetch|done",
].sort().join(",");

const EXPECTED_D = [
  "userMessage|you|station.you|done",
  "modelTurn|model|station.model|done",
  "toolCall|shell|tool.bash|done",
].sort().join(",");

const EXPECTED_F = [
  "userMessage|you|station.you|done",
  "modelTurn|model|station.model|done",
  "toolCall|files|tool.file-edit|done",
].sort().join(",");

// Чат M: по одному случаю на каждую строку белого списка классификации +
// отрицательный контроль незнакомого MCP-сервера.
const EXPECTED_M = [
  "userMessage|you|station.you|done",
  "modelTurn|model|station.model|done",
  "toolCall|you|station.you|done",
  "toolCall|files|tool.file-search|done",
  "toolCall|files|tool.file-read|done",
  "toolCall|files|tool.file-read|done",
  "toolCall|files|tool.file-read|done",
  "toolCall|files|tool.file-read|done",
  "toolCall|browser|station.browser|done",
  "toolCall|network|tool.web-fetch|done",
  "toolCall|network|tool.web-search|done",
  "toolCall|memory|tool.memory|done",
  "toolCall|agents|tool.agent|done",
  "toolCall|agents|tool.agent|done",
  "toolCall|agents|tool.agent|done",
  "toolCall|other|station.other|done",
].sort().join(",");

// --- проверки ---

// 1. Изоляция A/B одной БД + классы правил объединения.
const iso = await initServer({ ZCODE_SESSION_DB_PATH: DIRS.profile1 }, true);
try {
  const a1 = await iso.getBoard(A, "A");
  check("iso-a-events", a1.snapshot !== null && multiset(a1.snapshot.events) === EXPECTED_A,
    a1.snapshot ? `событий=${a1.snapshot.events.length}` : JSON.stringify(a1.error));
  check("iso-a-epoch", a1.snapshot?.epoch === epochOf(A), `epoch=${a1.snapshot?.epoch}`);
  check("iso-a-mode", a1.snapshot?.mode === "current" && a1.snapshot?.bind?.status === "ok" && a1.snapshot?.availability === "ok",
    `mode=${a1.snapshot?.mode} bind=${a1.snapshot?.bind?.status} avail=${a1.snapshot?.availability}`);
  check("iso-a-stations", a1.snapshot?.stations?.length === 10 && a1.snapshot.stations.every((s, i) => s.id === ["you", "model", "shell", "files", "browser", "network", "memory", "skills", "agents", "other"][i]),
    "10 станций в каноническом порядке");

  const b = await iso.getBoard(B, "B");
  check("iso-b-events", b.snapshot !== null && multiset(b.snapshot.events) === EXPECTED_B,
    b.snapshot ? `событий=${b.snapshot.events.length}` : JSON.stringify(b.error));
  check("iso-b-epoch-differs", b.snapshot?.epoch === epochOf(B) && b.snapshot.epoch !== a1.snapshot?.epoch,
    `epoch B=${b.snapshot?.epoch}`);

  // A→B→A: привязка следует за вызовом, без «последнего чата».
  const a2 = await iso.getBoard(A, "A-again");
  check("iso-a-again", multiset(a2.snapshot?.events ?? []) === EXPECTED_A && a2.snapshot?.epoch === epochOf(A),
    "вернулись к A");
  check("iso-a-keys-stable", JSON.stringify(a1.snapshot.events.map((e) => e.key).sort()) === JSON.stringify(a2.snapshot.events.map((e) => e.key).sort()),
    "ключи событий A стабильны между чтениями");

  // Ключи непрозрачны: без UUID и без сырых ID.
  const uuidRe = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
  const keyRe = /^[A-Za-z0-9._:-]{1,64}$/;
  const opaque = [...a1.snapshot.events, ...b.snapshot.events].every((e) => keyRe.test(e.key) && !uuidRe.test(e.key));
  check("iso-keys-opaque", opaque, "ключи без UUID и сырых ID");
  const noRawIds = !JSON.stringify(a1.snapshot).includes(A) && !JSON.stringify(b.snapshot).includes(B);
  check("iso-no-raw-session-id", noRawIds, "сырые session_id отсутствуют в DTO");

  // Объединение part/tool_usage: дубликаты/конфликты/непарные.
  const aEvents = a1.snapshot.events;
  const countSig = (sig) => aEvents.filter((e) => eventSig(e) === sig).length;
  check("dedup-dup-single", countSig("toolCall|files|tool.file-edit|done") === 1, "дубликат части одного вызова → одна запись");
  const fileSearch = aEvents.filter((e) => e.labelKey === "tool.file-search" && e.status === "done");
  check("dedup-conflict-and-nocall", fileSearch.length === 2 && fileSearch.every((e) => (e.aggregates?.durationMs === 1000 || e.aggregates?.durationMs === 0)),
    `file-search done: ${fileSearch.length}, durationMs=${fileSearch.map((e) => e.aggregates?.durationMs).join(",")}`);
  check("dedup-orphan-both-sides", countSig("toolCall|network|tool.web-fetch|done") === 1 && countSig("toolCall|skills|tool.skill|running") === 1,
    "непарные строки обеих сторон присутствуют");
  check("dedup-denied-state", countSig("toolCall|files|tool.file-write|denied") === 1, "отказ права — отдельное состояние");
  check("dedup-unknown-tool-other", countSig("toolCall|other|station.other|done") === 1, "неизвестный инструмент → other");
  check("dedup-unknown-status", countSig("toolCall|shell|tool.bash|unknown") === 1, "неизвестный статус → unknown");
  const runningLong = aEvents.find((e) => e.labelKey === "tool.bash" && e.status === "running");
  check("dedup-running-no-end", runningLong?.endedAt === null, "running без endedAt");
  const bashDone = aEvents.find((e) => e.labelKey === "tool.bash" && e.status === "done");
  check("dedup-duration-one-source", bashDone?.aggregates?.durationMs === 2000, "durationMs из tool_usage");
  check("dedup-child-verified", countSig("childSession|agents|tool.agent|done") === 1, "childSession только по проверенной связи");

  // Собственная служебная активность плагина исключается и не двигает ревизию
  // (наблюдение 4.0.0: RPC панели оставляет tool_usage-строки, см. отчёт G2/G3).
  const revBefore = a1.snapshot.revision;
  const writer = new DatabaseSync(DIRS.profile1);
  writer.exec("PRAGMA journal_mode=WAL");
  writer.prepare("INSERT INTO tool_usage (id, session_id, turn_id, tool_call_id, tool_name, approval_status, status, started_at, completed_at, duration_ms, cancelled_by_user) VALUES (?,?,NULL,?,?,?,?,?,?,?,0)")
    .run(`tu-own-${Date.now()}`, A, `own-${Date.now()}`, OWN_TOOL_NAME, "allowed", "running", Date.now(), null, null);
  writer.close();
  const a3 = await iso.getBoard(A, "A-own-noise");
  const bashDoneCount = a3.snapshot.events.filter((e) => e.labelKey === "tool.bash").length;
  check("own-noise-excluded", bashDoneCount === aEvents.filter((e) => e.labelKey === "tool.bash").length,
    `строки-шум не появились в событиях (bash=${bashDoneCount})`);

  // Живой writer продолжает писать в WAL; снимок видит подтверждённое.
  const writer2 = new DatabaseSync(DIRS.profile1);
  writer2.prepare("INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?,?,?,?,?,?)")
    .run(manifest.liveMarkerMessage, A, Date.now(), Date.now(), JSON.stringify({ role: "user", agent: "zcode-agent", time: new Date().toISOString() }), 999);
  writer2.close();
  const a4 = await iso.getBoard(A, "A-live-writer");
  const userCount = a4.snapshot.events.filter((e) => e.kind === "userMessage").length;
  check("live-writer-visible", userCount === 2, `сообщений You после записи writer=${userCount}`);
  check("revision-monotonic", a4.snapshot.revision > revBefore && a3.snapshot.revision === revBefore,
    `rev: ${revBefore} → ${a3.snapshot.revision} (шум) → ${a4.snapshot.revision} (контент)`);

  // Ждущие/неподтверждённые случаи.
  const unknownS = await iso.getBoard("sess-g4-unknown-synth", "unknown");
  check("waiting-unknown-session", unknownS.snapshot?.bind?.status === "waiting" && unknownS.snapshot?.mode === "unbound" && unknownS.snapshot.events.length === 0,
    "нет строки сессии → waiting, без выбора другой строки");
  const emptyS = await iso.getBoard(E, "empty");
  check("empty-bound", emptyS.snapshot?.bind?.status === "ok" && emptyS.snapshot.events.length === 0 && emptyS.snapshot.availability === "ok",
    "привязанный чат без истории — событий нет");
  // Приватностный скан идёт по снимкам с ожидаемым epoch: метки и выход
  // привязаны к этим сессиям (A/B/E — носители канарок).
  check("privacy-canary-snapshot-epochs",
    a1.snapshot?.epoch === epochOf(A) && b.snapshot?.epoch === epochOf(B) && emptyS.snapshot?.epoch === epochOf(E),
    `A=${a1.snapshot?.epoch}, B=${b.snapshot?.epoch}, E=${emptyS.snapshot?.epoch}`);
  const childS = await iso.getBoard(CS, "child");
  check("child-ownership-unproven", childS.snapshot?.bind?.status === "failed" && childS.snapshot?.bind?.failReason === "ownership-unproven" && childS.snapshot.events.length === 0,
    "subagent_child не выдаётся как чат");
  const forkS = await iso.getBoard(F, "fork");
  check("fork-own-events", multiset(forkS.snapshot?.events ?? []) === EXPECTED_F && forkS.snapshot?.epoch === epochOf(F),
    "у форка свои события, не родителя");

  // 1b. Классификация инструментов (этап 4, §2): каждый маппинг белого списка
  // и оба отрицательных контроля. Существующие проверки выше не меняются.
  const mapS = await iso.getBoard(M, "classify-map");
  const mapEvents = mapS.snapshot?.events ?? [];
  const mapSigCount = (sig) => mapEvents.filter((e) => eventSig(e) === sig).length;
  check("classify-map-events", mapS.snapshot !== null && multiset(mapEvents) === EXPECTED_M,
    mapS.snapshot ? `событий=${mapEvents.length}` : JSON.stringify(mapS.error));
  check("classify-map-megamemory-prefix",
    mapSigCount("toolCall|memory|tool.memory|done") === 1 && mapSigCount("toolCall|agents|tool.agent|done") === 3,
    "mcp__megamemory__list_sessions → memory, а не agents");
  check("classify-map-session-suffix",
    mapSigCount("toolCall|agents|tool.agent|done") === 3,
    "sendmessage + имена с суффиксом session/sessions → agents");
  check("classify-map-browser", mapSigCount("toolCall|browser|station.browser|done") === 1,
    "mcp__node_repl__ → browser");
  check("classify-map-unknown-other", mapSigCount("toolCall|other|station.other|done") === 1,
    "mcp__unknown-server__x → other");
  check("classify-map-case-insensitive", mapSigCount("toolCall|you|station.you|done") === 1,
    "AskUserQuestion с другим регистром → you");

  check("server-hygiene-iso", iso.initiated.length === 0 && iso.stderr.length === 0,
    `сервер не инициирует сообщений; stderr=${iso.stderr.length} байт`);
} finally {
  await closeServer(iso);
}

// 1c. Признаки работы модели (§3) на фиксированных часах NOW.
const live = await initServer({
  ZCODE_SESSION_DB_PATH: DIRS.profile1,
  ZCODE_LOT_MAP_NOW_MS: String(manifest.nowMs),
});
try {
  const modelStatusOf = (snapshot) =>
    snapshot?.events.find((event) => event.kind === "modelTurn")?.status ?? null;
  const f1a = await live.getBoard(manifest.sessions.F1, "F1-a");
  const f1b = await live.getBoard(manifest.sessions.F1, "F1-b");
  check("live-flight-running", modelStatusOf(f1a.snapshot) === "running",
    `model=${modelStatusOf(f1a.snapshot)}`);
  check("live-revision-stable-while-running", f1b.snapshot?.revision === f1a.snapshot?.revision,
    `rev ${String(f1a.snapshot?.revision)} → ${String(f1b.snapshot?.revision)}`);

  // Переход «началось → кончилось»: закрываем строку и старое сообщение —
  // статус меняется на переходе, ревизия растёт один раз.
  const liveWriter = new DatabaseSync(DIRS.profile1);
  liveWriter.prepare("UPDATE model_usage SET completed_at = ? WHERE session_id = ? AND completed_at IS NULL")
    .run(manifest.nowMs, manifest.sessions.F1);
  liveWriter.prepare("UPDATE message SET time_updated = ? WHERE id = ?")
    .run(manifest.nowMs - 60_000, "msg-l1-a");
  liveWriter.close();
  const f1c = await live.getBoard(manifest.sessions.F1, "F1-ended");
  check("live-turn-ended-revision-grows",
    modelStatusOf(f1c.snapshot) === "done" && f1c.snapshot.revision > (f1a.snapshot?.revision ?? 0),
    `model=${modelStatusOf(f1c.snapshot)} rev ${String(f1a.snapshot?.revision)} → ${String(f1c.snapshot.revision)}`);

  const f2 = await live.getBoard(manifest.sessions.F2, "F2");
  check("live-writing-running", modelStatusOf(f2.snapshot) === "running", `model=${modelStatusOf(f2.snapshot)}`);
  const f3 = await live.getBoard(manifest.sessions.F3, "F3");
  check("live-stale-flight-done", modelStatusOf(f3.snapshot) === "done", `model=${modelStatusOf(f3.snapshot)}`);
  const f4 = await live.getBoard(manifest.sessions.F4, "F4");
  check("live-completed-turn-done", modelStatusOf(f4.snapshot) === "done", `model=${modelStatusOf(f4.snapshot)}`);
  const f5 = await live.getBoard(manifest.sessions.F5, "F5");
  const foreignToolEvents = (f5.snapshot?.events ?? []).filter(
    (event) => event.kind === "toolCall" && event.labelKey !== "station.you" && event.labelKey !== "station.model",
  ).length;
  check("live-own-rows-ignored", modelStatusOf(f5.snapshot) === "done" && foreignToolEvents === 0,
    `model=${modelStatusOf(f5.snapshot)} toolEvents=${String(foreignToolEvents)}`);
  check("live-server-hygiene", live.initiated.length === 0 && live.stderr.length === 0,
    `инициативных=${String(live.initiated.length)}, stderr=${String(live.stderr.length)} байт`);
} finally {
  await closeServer(live);
}

// 1d. Кольцо контекста (0.3.3): знаменатель — окно из настройки, числитель —
// input_tokens последнего завершённого main_turn. Без годающего окна или без
// завершённого хода — unknown (нулевое заполнение недопустимо). Снимок собирает
// сервер через parseBoardSnapshotV1, поэтому успешный ответ уже валиден; здесь
// дополнительно проверяем форму кольца явно.
const ringServer = await initServer({
  ZCODE_SESSION_DB_PATH: DIRS.profile1,
  ZCODE_LOT_MAP_CONTEXT_WINDOW: "200000",
});
try {
  const ringMeasured = await ringServer.getBoard(A, "ring-measured");
  check("ring-measured-values",
    ringMeasured.snapshot?.ring?.status === "measured"
      && ringMeasured.snapshot.ring.numerator === 12000
      && ringMeasured.snapshot.ring.denominator === 200000,
    `ring=${JSON.stringify(ringMeasured.snapshot?.ring)}`);
  const ringNoTurn = await ringServer.getBoard(E, "ring-no-turn");
  check("ring-no-completed-turn-unknown",
    ringNoTurn.snapshot?.ring?.status === "unknown"
      && ringNoTurn.snapshot.ring.numerator === undefined
      && ringNoTurn.snapshot.ring.denominator === undefined,
    `ring=${JSON.stringify(ringNoTurn.snapshot?.ring)}`);
  const ringShapeOk = (snapshot) => {
    const ring = snapshot?.ring;
    if (ring === null || ring === undefined) return true;
    if (ring.status === "unknown") {
      return ring.numerator === undefined && ring.denominator === undefined;
    }
    return Number.isInteger(ring.numerator) && ring.numerator >= 0
      && Number.isInteger(ring.denominator) && ring.denominator > 0;
  };
  check("ring-contract-shape", ringShapeOk(ringMeasured.snapshot) && ringShapeOk(ringNoTurn.snapshot),
    "measured: целые N>=0, D>0; unknown: без чисел");
} finally {
  await closeServer(ringServer);
}

for (const [label, window] of [["unset", undefined], ["empty", ""], ["zero", "0"], ["negative", "-5"], ["not-a-number", "abc"]]) {
  const envExtra = { ZCODE_SESSION_DB_PATH: DIRS.profile1 };
  if (window !== undefined) envExtra.ZCODE_LOT_MAP_CONTEXT_WINDOW = window;
  const server = await initServer(envExtra);
  try {
    const snap = await server.getBoard(A, `ring-window-${label}`);
    check(`ring-window-${label}-unknown`, snap.snapshot?.ring?.status === "unknown",
      `ring=${JSON.stringify(snap.snapshot?.ring)}`);
  } finally {
    await closeServer(server);
  }
}

// 2. Два разных профильных файла: перекрёстных чтений нет.
const prof1 = await initServer({ ZCODE_SESSION_DB_PATH: DIRS.profile1 });
try {
  const dInP1 = await prof1.getBoard(D, "D-in-profile1");
  check("profile1-no-d", dInP1.snapshot?.bind?.status === "waiting" && dInP1.snapshot.events.length === 0,
    "сессия D из другого файла не читается из профиля 1 (waiting, без поиска другого файла)");
  const cInP1 = await prof1.getBoard(C, "C");
  check("profile1-c-events", multiset(cInP1.snapshot?.events ?? []) === EXPECTED_C, "сессия C читается из профиля 1");
} finally {
  await closeServer(prof1);
}
const prof2 = await initServer({ ZCODE_SESSION_DB_PATH: DIRS.profile2 });
try {
  const dInP2 = await prof2.getBoard(D, "D-in-profile2");
  check("profile2-d-events", multiset(dInP2.snapshot?.events ?? []) === EXPECTED_D, "сессия D читается из профиля 2");
  const aInP2 = await prof2.getBoard(A, "A-in-profile2");
  check("profile2-no-a", aInP2.snapshot?.bind?.status === "waiting" && aInP2.snapshot.events.length === 0,
    "сессия A из профиля 1 не читается из профиля 2");
} finally {
  await closeServer(prof2);
}

// 2b. Гейт профиля (этап 3.5): без подтверждённого пути БД — «профиль не
// подтверждён» с нулём событий ДО открытия SQLite. Стандартный дефолтный файл
// на этой машине существует, поэтому прежний homedir-дефолт вернул бы здесь
// waiting/данные — совпадение с profile-unavailable доказывает отсутствие
// подбора пути. Пустая строка env (форма default "" у userConfig) — тот же отказ.
const unconf = await initServer({ ZCODE_SESSION_DB_PATH: "", ZCODE_SESSION_DB: "" });
try {
  const snap = await unconf.getBoard(A, "unconfirmed");
  check("profile-gate-unconfirmed",
    snap.snapshot?.bind?.status === "failed" && snap.snapshot?.bind?.failReason === "profile-unavailable"
      && snap.snapshot?.mode === "unbound" && snap.snapshot?.events.length === 0 && snap.snapshot?.degrade === undefined,
    "пустой env-путь → profile-unavailable, дефолтный файл не открывался");
  const second = await unconf.getBoard("sess-g4-unknown-synth", "unconfirmed-second");
  check("profile-gate-stable", second.snapshot?.bind?.failReason === "profile-unavailable" && second.snapshot?.events.length === 0,
    "тот же отказ на повторном вызове — БД не искалась и не кэшировалась");
} finally {
  await closeServer(unconf);
}

// 3. Отсутствующая БД: явная деградация, без поиска другого файла.
const missing = await initServer({ ZCODE_SESSION_DB_PATH: DIRS.missing });
try {
  const snap = await missing.getBoard(A, "missing-db");
  check("missing-db-degrade", snap.snapshot?.availability === "unavailable" && snap.snapshot?.degrade?.code === "db-unavailable" && snap.snapshot.events.length === 0 && snap.snapshot.bind?.status === "ok",
    `avail=${snap.snapshot?.availability} degrade=${snap.snapshot?.degrade?.code}`);
} finally {
  await closeServer(missing);
}

// 4. Несовместимая схема: schema-unsupported, без данных.
const inc = await initServer({ ZCODE_SESSION_DB_PATH: DIRS.incompatible });
try {
  const snap = await inc.getBoard(A, "incompatible");
  check("incompatible-schema", snap.snapshot?.availability === "unavailable" && snap.snapshot?.degrade?.code === "schema-unsupported" && snap.snapshot.events.length === 0,
    `degrade=${snap.snapshot?.degrade?.code}`);
} finally {
  await closeServer(inc);
}

// 5. SQLITE_BUSY: деградация busy при удержании EXCLUSIVE, восстановление после.
let busyHolder = new DatabaseSync(DIRS.busy);
busyHolder.exec("BEGIN EXCLUSIVE");
const busy = await initServer({ ZCODE_SESSION_DB_PATH: DIRS.busy });
try {
  const busySnap = await busy.getBoard(manifest.sessions.busy, "busy");
  check("busy-degrade", busySnap.snapshot?.availability === "busy" && busySnap.snapshot?.degrade?.code === "db-busy" && busySnap.snapshot.events.length === 0,
    `avail=${busySnap.snapshot?.availability} degrade=${busySnap.snapshot?.degrade?.code}`);
  busyHolder.exec("ROLLBACK");
  busyHolder.close();
  busyHolder = null;
  const afterSnap = await busy.getBoard(manifest.sessions.busy, "busy-after");
  check("busy-recovered", afterSnap.snapshot?.availability === "ok" && multiset(afterSnap.snapshot?.events ?? []) === "userMessage|you|station.you|done",
    "после снятия блокировки чтение восстановилось");
} finally {
  if (busyHolder !== null) {
    try { busyHolder.exec("ROLLBACK"); } catch {}
    busyHolder.close();
  }
  await closeServer(busy);
}

// 6. WAL/SHM: положительный контроль (sidecar доступны) и каталог без прав.
const walPos = await initServer({ ZCODE_SESSION_DB_PATH: DIRS.walWithSidecars });
try {
  const snap = await walPos.getBoard(manifest.sessions.wal, "wal-positive");
  check("wal-sidecars-ok", snap.snapshot?.availability === "ok" && snap.snapshot.events.length === 1,
    "чтение WAL-БД с доступными -wal/-shm");
} finally {
  await closeServer(walPos);
}

const roDir = DIRS.walRoDir;
const roDb = join(roDir, "db.sqlite");
const listDir = () => readdirSync(roDir).sort().join(",");
const filesBefore = listDir();
execSync(`icacls "${roDir}" /deny "*S-1-5-32-545:(OI)(CI)(W)"`, { stdio: "pipe" });
execSync(`icacls "${roDb}" /deny "*S-1-5-32-545:(W)"`, { stdio: "pipe" });
let walRoSnapshot = null;
try {
  const walRo = await initServer({ ZCODE_SESSION_DB_PATH: roDb });
  try {
    const snap = await walRo.getBoard(manifest.sessions.wal, "wal-ro-dir");
    walRoSnapshot = snap.snapshot;
    check("wal-ro-dir-degrade", walRoSnapshot?.availability === "unavailable" && walRoSnapshot?.degrade?.code === "db-unavailable" && walRoSnapshot.events.length === 0,
      "недоступные sidecar в каталоге без прав → явная деградация");
  } finally {
    await closeServer(walRo);
  }
} finally {
  execSync(`icacls "${roDir}" /remove:d "*S-1-5-32-545"`, { stdio: "pipe" });
  execSync(`icacls "${roDb}" /remove:d "*S-1-5-32-545"`, { stdio: "pipe" });
}
check("wal-ro-dir-no-sidecar-created", listDir() === filesBefore, `каталог не изменён: ${listDir()}`);
rmSync(roDb, { force: true });

// 8. Окно и байтовый бюджет на большой БД + время сквозного RPC.
const bigSession = "sess-g4-big-00";
const bigServer = await initServer({ ZCODE_SESSION_DB_PATH: DIRS.big });
try {
  const timings = [];
  let windowSnapshot = null;
  for (let i = 0; i < 10; i += 1) {
    const started = performance.now();
    const snap = await bigServer.getBoard(bigSession, `big-${i}`);
    timings.push(performance.now() - started);
    if (i === 0) windowSnapshot = snap.snapshot;
  }
  const sorted = [...timings].sort((x, y) => x - y);
  const p50 = sorted[Math.floor(sorted.length / 2)].toFixed(0);
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))].toFixed(0);
  check("big-window-capped", windowSnapshot?.events.length === 200 && windowSnapshot?.coverage?.truncatedEvents === true && windowSnapshot?.coverage?.eventsLimit === 200,
    `событий=${windowSnapshot?.events.length}, truncated=${windowSnapshot?.coverage?.truncatedEvents}`);
  check("big-timing-valid", timings.every((ms) => ms < 15000), `get_board на большой БД: p50=${p50} мс, p95=${p95} мс (10 вызовов)`);
  console.log(`PERF e2e get_board big: p50=${p50}ms p95=${p95}ms all=[${timings.map((ms) => ms.toFixed(0)).join(",")}]`);
} finally {
  await closeServer(bigServer);
}

// 8b. Байтовый бюджет: валидный DTO с неполным окном, не обрезанный JSON.
const budgetServer = await initServer({
  ZCODE_SESSION_DB_PATH: DIRS.big,
  ZCODE_LOT_MAP_SNAPSHOT_BYTES: "8192",
});
try {
  const budgetSnap = await budgetServer.getBoard(bigSession, "big-budget");
  const bytes = Buffer.byteLength(JSON.stringify(budgetSnap.snapshot), "utf8");
  check("big-bytes-trimmed", bytes <= 9216 && budgetSnap.snapshot?.coverage?.truncatedEvents === true && budgetSnap.snapshot?.events.length > 0,
    `байт=${bytes} при бюджете 8192 — валидный DTO с неполным окном`);
} finally {
  await closeServer(budgetServer);
}

// 9. Приватность: полный RPC-конверт, stderr и discovery + положительные контроли.
// Блок идёт после всех серверов, чтобы наблюдаемые выходы включали секции 8/8b.
const canaryHit = (text) => manifest.canaries.filter((canary) => text.includes(canary));

// 9a. Метка действительно записана в целевом поле (read-only SQL-счётчик).
const sourceMissing = [];
let sourcePresent = 0;
for (const target of manifest.canaryTargets ?? []) {
  const db = new DatabaseSync(DIRS[target.db]);
  try {
    db.exec("PRAGMA query_only=ON");
    const row = db.prepare(target.sql).get(...target.params);
    if (Number(row?.n ?? 0) > 0) sourcePresent += 1;
    else sourceMissing.push(`${target.canary}@${target.db}`);
  } finally {
    db.close();
  }
}
const targetsTotal = (manifest.canaryTargets ?? []).length;
check("canary-source-present",
  targetsTotal > 0 && sourcePresent === targetsTotal && sourceMissing.length === 0,
  `меток в целевых полях: ${sourcePresent}/${targetsTotal}${sourceMissing.length > 0 ? `, отсутствуют: ${sourceMissing.join(",")}` : ""}`);

// 9b. Чувствительность сканера: на положительном контроле находится каждая метка.
const controlSnapshot = Object.fromEntries(manifest.canaries.map((canary, index) => [`control${index}`, canary]));
const controlText = JSON.stringify(controlSnapshot);
const controlHits = canaryHit(controlText);
check("canary-scanner-self-check", manifest.canaries.length > 0 && controlHits.length === manifest.canaries.length,
  `сканер: ${controlHits.length}/${manifest.canaries.length} меток найдено на контроле`);
const controlLeaks = findLeaks(controlSnapshot);
const uuidCanary = manifest.canaries.find((canary) => /[0-9a-f]{8}-/i.test(canary));
const leakGuardControl = uuidCanary === undefined || controlLeaks.some((finding) => finding.endsWith(": uuid"));
check("leak-guard-self-check", leakGuardControl,
  `leak-guard на контроле: ${controlLeaks.join("; ") || "находок нет"}`);

// 9c. Снимки: канарки, запрещённые паттерны, сырые ID (тело снимков).
const flat = allSnapshots.map((entry) => JSON.stringify(entry.snapshot)).join("");
const canaryFound = canaryHit(flat);
check("canaries-absent", canaryFound.length === 0, canaryFound.length === 0 ? "канарки во всех запрещённых полей не вышли в DTO" : `найдено: ${canaryFound.join(",")}`);
const leakFindings = allSnapshots.flatMap((entry) => findLeaks(entry.snapshot).map((finding) => `${entry.label}: ${finding}`));
check("leak-guard-clean", leakFindings.length === 0, leakFindings.length === 0 ? "leak-guard чист" : leakFindings.slice(0, 5).join("; "));
const rawIds = [A, B, C, D, E, F, CS].filter((id) => flat.includes(id));
check("raw-ids-absent", rawIds.length === 0, rawIds.length === 0 ? "сырые session_id не входят ни в один снимок" : `найдено: ${rawIds.join(",")}`);

// 9d. Полный RPC-конверт: сканируется всё сообщение ответа, не только structuredContent.
let rpcOk = 0;
let rpcError = 0;
const rpcText = rpcResponses.map(({ message }) => {
  if (message.error !== undefined) rpcError += 1;
  else rpcOk += 1;
  return JSON.stringify(message);
}).join("\n");
const rpcHits = canaryHit(rpcText);
check("rpc-full-convert-canaries-absent", rpcResponses.length > 0 && rpcHits.length === 0,
  `выход rpc: ответов=${rpcResponses.length}, ok=${rpcOk}, error=${rpcError}, меток=${rpcHits.length}${rpcHits.length > 0 ? ` [${rpcHits.join(",")}]` : ""}`);

// 9e. stderr: наблюдаемые процессы и счётчик меток (пустой stderr — тоже наблюдённый выход).
const stderrText = stderrCases.join("\n");
const stderrBytes = Buffer.byteLength(stderrText, "utf8");
const stderrHits = canaryHit(stderrText);
check("stderr-canaries-absent", stderrCases.length > 0 && stderrHits.length === 0,
  `выход stderr: процессов=${stderrCases.length}, байт=${stderrBytes}, меток=${stderrHits.length}${stderrHits.length > 0 ? ` [${stderrHits.join(",")}]` : ""}`);

// 9f. Discovery: доступные ответы (tools/list и аналоги).
const discoveryOk = discoveryResponses.filter((entry) => entry.response !== undefined);
const discoveryErrors = discoveryResponses.filter((entry) => entry.error !== undefined).length;
const discoveryText = discoveryOk.map((entry) => JSON.stringify(entry.response)).join("\n");
const discoveryHits = canaryHit(discoveryText);
check("discovery-canaries-absent", discoveryOk.length > 0 && discoveryHits.length === 0,
  `выход discovery: методов=${discoveryResponses.length}, ответов=${discoveryOk.length}, ошибок=${discoveryErrors}, меток=${discoveryHits.length}${discoveryHits.length > 0 ? ` [${discoveryHits.join(",")}]` : ""}`);
// Разбивка по каждому методу (диагностика; на набор проверок не влияет).
for (const entry of discoveryResponses) {
  const result = entry.response?.result;
  const detail = entry.error !== undefined
    ? `error=${entry.error}`
    : `ok, ключей result=${Object.keys(result ?? {}).length}`;
  console.log(`DISCOVERY ${entry.method}: ${detail}`);
}

// --- итог ---

const failed = results.filter((r) => !r.ok);
console.log(`\nG4 synthetic checks: ${results.length - failed.length}/${results.length} PASS${failed.length > 0 ? `, FAIL=${failed.length}` : ""}`);
if (failed.length > 0) {
  console.log("FAILED:", failed.map((r) => r.id).join(", "));
  process.exit(1);
}
