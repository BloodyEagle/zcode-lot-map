#!/usr/bin/env node
// G4-харнесс: сырой JSON-RPC поверх stdio к собранному board-server.mjs.
// Проверяет адаптер SQLite и канонический снимок (этап 3, G4) на синтетике:
// изоляция A/B одной БД, два профильных файла, объединение part/tool_usage,
// отсутствующая/несовместимая БД, SQLITE_BUSY, WAL/SHM, канарки, окно/бюджет.
// Требует: npm run build и node scripts/g4-synth-db.mjs out=<dir> (фикстуры
// пересоздаются только в новом каталоге или каталоге с маркером
// .g4-synth-fixtures; посторонний непустой каталог даёт отказ генератора).
// Запуск: node scripts/g4-adapter-checks.mjs out=<каталог> [server=<abs path>]
// Выход 0 — все проверки прошли; 1 — есть FAIL.
// Параметр server= задаёт проверяемый файл сервера явно (QA-прогоны на сверенном
// кандидате); без него поведение прежнее — plugins/lot-map/server/board-server.mjs.
// Runtime дочернего сервера — process.execPath (см. openServer), поэтому
// запускать сам харнесс нужно тем же Node, которым должен работать сервер.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, cpSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { findLeaks } from "./leak-guard.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_SERVER_PATH = join(root, "plugins", "lot-map", "server", "board-server.mjs");

const arg = (name) => process.argv.slice(2).find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
// Дефолт out — кроссплатформенный (tmpdir), а не C:/t: тот же путь по умолчанию
// использует g4-synth-db.mjs, поэтому харнесс без явного out= генерирует фикстуры
// и читает их из одного каталога на любой ОС.
const out = arg("out") ?? join(tmpdir(), "lot-map-g4synth");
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

// Изолированные контрольные сценарии (§1.3, §2.2): запускаются без фикстур,
// серверов и полного G4, только на синтетических путях внутри QA-каталога.
// manifest и идентификаторы фикстур объявлены снаружи блока, чтобы были видны
// в общем сценарии ниже; при control-режиме блок не выполняется.
const controlMode = arg("control");
let manifest;
let A, B, C, E, F, CS, D, M, DT, FB, DIRS;
if (controlMode === undefined) {
  // Фикстуры пересоздаются при каждом прогоне: проверки мутируют их
  // (live-writer, шумовые строки) — изоляция проверяется на чистых данных.
  const synth = spawnSync(process.execPath, [join(root, "scripts", "g4-synth-db.mjs"), `out=${out}`], { encoding: "utf8" });
  if (synth.status !== 0) {
    // Отказ генератора (например, защищённое расположение out) — с кодом и текстом,
    // до любых действий харнесса.
    console.error(`fixture generation failed (exit ${String(synth.status)}): ${synth.stderr}`);
    process.exit(1);
  }
  manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
  ({ A, B, C, E, F, CS, D, M, DT, FB } = manifest.sessions);
  DIRS = manifest.dirs;
}
const REQUEST_CONTEXT_KEY = "com.zcode/request-context";
const OWN_TOOL_NAME = "mcp__plugin_lot-map_board__get_board";

// Сканер меток: один и тот же для снимков, RPC, stderr и положительного контроля
// захвата. canaryHit — обёртка над канарейками манифеста.
const scanMarkers = (text, markers) => markers.filter((marker) => text.includes(marker));
const canaryHit = (text) => scanMarkers(text, manifest.canaries);

// Живой буфер stderr: объект-держатель переживает spread состояния сервера и
// читается на событии close, поэтому захват не теряется (старая версия копировала
// пустую строку в момент openServer). Байты — сумма длин реальных чанков, без
// байтов-разделителей; пустой stderr допустим.
const createStderrCapture = () => {
  const chunks = [];
  return {
    chunks,
    text: () => chunks.map((chunk) => chunk.toString("utf8")).join(""),
    bytes: () => chunks.reduce((total, chunk) => total + chunk.length, 0),
  };
};

const spawnWithStderrCapture = (command, args, env) => {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env });
  const stderr = createStderrCapture();
  child.stderr.on("data", (chunk) => {
    stderr.chunks.push(chunk);
  });
  return { child, stderr };
};

// Профильные пути из среды запуска не наследуются: каждый дочерний сервер получает
// свежий изолированный дом, а настройки передаются только через envExtra. Явный
// HOME/USERPROFILE в envExtra (авто-кейсы) имеет приоритет. Унаследованные ключи
// отфильтровываются по ФАКТИЧЕСКИМ именам без учёта регистра (на Windows
// hOmE/UsErPrOfIlE и смешанные варианты профильных ключей не обходят фильтр).
// baseEnv позволяет контролю подать искусственное окружение, не меняя process.env.
const ISOLATED_ENV_KEYS = [
  "HOME", "USERPROFILE",
  "ZCODE_SESSION_DB_PATH", "ZCODE_SESSION_DB",
  "ZCODE_PERSONAL_PROVIDER_CONFIG_FILE",
  "ZCODE_BUILTIN_PROVIDER_CONFIG_FILE",
  "ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE",
  "ZCODE_LOT_MAP_CONTEXT_WINDOW", "ZCODE_LOT_MAP_NOW_MS",
  "ZCODE_LOT_MAP_SNAPSHOT_BYTES", "ZCODE_LOT_MAP_MOTION",
  "ZCODE_LOT_MAP_MEMORY_TOOLS", "ZCODE_LOT_MAP_BROWSER_TOOLS",
];
const ISOLATED_ENV_LOWER = new Set(ISOLATED_ENV_KEYS.map((key) => key.toLowerCase()));
let isolatedHomeCounter = 0;
const isolatedHomes = [];
const childEnv = (envExtra, baseEnv = process.env) => {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (ISOLATED_ENV_LOWER.has(key.toLowerCase())) delete env[key];
  }
  const home = join(out, "isolated-homes", `home-${process.pid}-${isolatedHomeCounter++}`);
  mkdirSync(home, { recursive: true });
  env.HOME = home;
  env.USERPROFILE = home;
  const merged = { ...env, ...envExtra };
  isolatedHomes.push(merged.HOME);
  return merged;
};

// Изоляция профиля — проверяема: свежий дом внутри QA-каталога, а не профиль
// запуска. Контроль не открывает и не читает профиль пользователя.
const isolatedProbe = childEnv({});

const results = [];
const allSnapshots = [];
// Наблюдаемые выходы приватностного скана: полные RPC-ответы, stderr каждого
// процесса сервера и доступные ответы discovery (типы выходов и счётчики ниже).
const rpcResponses = [];
const stderrCases = [];
const discoveryResponses = [];

check("child-profile-isolated",
  isolatedProbe.HOME === isolatedProbe.USERPROFILE
  && resolve(isolatedProbe.HOME).startsWith(resolve(out))
  && isolatedProbe.HOME !== process.env.HOME
  && isolatedProbe.USERPROFILE !== process.env.USERPROFILE,
  `HOME=${String(isolatedProbe.HOME)}`);

function check(id, ok, detail) {
  results.push({ id, ok, detail: detail ?? "" });
  console.log(`${ok ? "PASS" : "FAIL"} ${id}${detail ? ` — ${detail}` : ""}`);
}

const epochOf = (sessionId) => `s-${createHash("sha256").update(sessionId, "utf8").digest("hex").slice(0, 8)}`;

const eventSig = (event) => `${event.kind}|${event.station}|${event.labelKey}|${event.status}`;
const multiset = (events) => events.map(eventSig).sort().join(",");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Копия базы вместе с sidecar WAL/SHM: основной файл без -wal может не содержать
// последних строк фикстур.
const copyDbWithSidecars = (src, dst) => {
  cpSync(src, dst);
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(`${src}${suffix}`)) cpSync(`${src}${suffix}`, `${dst}${suffix}`);
  }
};

const sha256File = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

// --- транспорт: один процесс сервера на группу случаев ---

function openServer(envExtra, command = [serverPath]) {
  const { child, stderr } = spawnWithStderrCapture(process.execPath, command, childEnv(envExtra));
  const state = { child, pending: new Map(), initiated: [], buffer: "", nextId: 1, stderr };
  // Ожидание close регистрируем здесь, до любых await: если процесс завершится
  // раньше, чем вызовут closeServer, событие не потеряется. Ограничение по времени
  // не даёт проверке висеть вечно; буфер после таймаута всё равно читается.
  const closeWait = new Promise((resolveClose) => {
    const timer = setTimeout(() => { resolveClose(); }, 10_000);
    child.once("close", () => { clearTimeout(timer); resolveClose(); });
  });
  state.closeWait = closeWait;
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

function closeServer(server, { record = true, kill = true } = {}) {
  // kill=false — контрольный процесс должен завершиться штатно (метка пишется
  // после возврата openServer), поэтому ждём его собственный close.
  if (kill) server.child.kill();
  // Ждём ранее зарегистрированное событие close (обработчик не вешается после
  // kill), затем передаём живой буфер в наблюдения тем же путём, что и у серверов.
  // record=false — только для контроля захвата: его метка не смешивается со
  // служебным агрегатом stderrCases.
  return server.closeWait.then(() => {
    if (record) stderrCases.push(server.stderr);
  });
}

// Положительный контроль сквозного захвата stderr: синтетический процесс идёт
// через тот же openServer, что и серверы G4, пишет известную метку в stderr после
// возврата состояния и штатно закрывается; результат пропускается через тот же
// closeServer и тот же сканер (scanMarkers). Наблюдение контроля отдельное: его
// метка не попадает в чистый агрегат stderrCases. Сырой stderr не печатаем.
const G4_STDERR_CONTROL_MARKER = "G4-STDERR-CAPTURE-CONTROL-9c1f";
const runStderrCaptureControl = async () => {
  const script = `setTimeout(() => { process.stderr.write(${JSON.stringify(`${G4_STDERR_CONTROL_MARKER}\n`)}); }, 20);`;
  const server = openServer({}, ["-e", script]);
  await closeServer(server, { record: false, kill: false });
  const hits = scanMarkers(server.stderr.text(), [G4_STDERR_CONTROL_MARKER]);
  check("stderr-capture-control", hits.length === 1,
    `stderr: байт=${server.stderr.bytes()}, метка найдена=${hits.length === 1}`);
};

// Контроль регистронезависимой фильтрации профильных ключей (§2.2). Искусственный
// набор передаётся в тот же childEnv как базовое окружение, не меняя process.env
// текущей сессии; все пути — только внутри QA-каталога. Без явного db ни один
// вариант профильного ключа не наследуется; с явным db остаётся только
// каноническое значение, а несвязанный ключ сохраняется.
// На Windows имена env регистронезависимы, поэтому hOmE/UsErPrOfIlE — реальный
// способ обойти фильтр. На POSIX env регистрозависим, но контракт фильтра тот же
// (неканонический регистр не доходит до ребёнка); проверку не ослабляем — на
// POSIX она выполняется с теми же условиями, только id помечен платформой.
const childEnvCheckId = process.platform === "win32"
  ? "child-env-case-insensitive"
  : "child-env-case-insensitive-posix";
const runChildEnvControl = () => {
  const qaRoot = resolve(out);
  const inherited = {
    hOmE: join(qaRoot, "qa-env", "inherited-home"),
    UsErPrOfIlE: join(qaRoot, "qa-env", "inherited-userprofile"),
    Zcode_Session_Db_Path: join(qaRoot, "qa-env", "inherited-session-db-path.db"),
    ZcOdE_SeSsIoN_Db: join(qaRoot, "qa-env", "inherited-session-db.db"),
    QA_CHILD_ENV_UNRELATED: "QA-CHILD-ENV-UNRELATED-VALUE",
  };
  const leaks = (env, allowed = []) => Object.keys(env)
    .filter((key) => !allowed.includes(key))
    .filter((key) => ISOLATED_ENV_LOWER.has(key.toLowerCase()));
  const noDb = childEnv({}, inherited);
  const noDbLeaks = leaks(noDb, ["HOME", "USERPROFILE"]);
  const freshHome = noDb.HOME === noDb.USERPROFILE
    && resolve(noDb.HOME).startsWith(qaRoot)
    && noDb.HOME !== inherited.hOmE
    && noDb.HOME !== inherited.UsErPrOfIlE;
  const testDb = join(qaRoot, "qa-env", "explicit-test.db");
  const withDb = childEnv({ ZCODE_SESSION_DB_PATH: testDb }, inherited);
  const dbLeaks = leaks(withDb, ["HOME", "USERPROFILE", "ZCODE_SESSION_DB_PATH"]);
  const dbCanonical = withDb.ZCODE_SESSION_DB_PATH === testDb;
  const unrelatedKept = noDb.QA_CHILD_ENV_UNRELATED === inherited.QA_CHILD_ENV_UNRELATED
    && withDb.QA_CHILD_ENV_UNRELATED === inherited.QA_CHILD_ENV_UNRELATED;
  check(childEnvCheckId,
    noDbLeaks.length === 0 && freshHome && dbLeaks.length === 0 && dbCanonical && unrelatedKept,
    `без db утечек=${noDbLeaks.length}, с db утечек=${dbLeaks.length}, явный db=${String(dbCanonical)}, несвязный ключ=${String(unrelatedKept)}`);
};

if (controlMode === undefined) {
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

} finally {
  // Тишину проверяем после close: поздний stderr уже в живом буфере, поэтому
  // непустой поздний вывод (даже без канарейки) проваливает проверку.
  await closeServer(iso);
  const isoStderrHits = canaryHit(iso.stderr.text());
  check("server-hygiene-iso", iso.initiated.length === 0 && iso.stderr.bytes() === 0 && isoStderrHits.length === 0,
    `сервер не инициирует сообщений; stderr=${iso.stderr.bytes()} байт, меток=${isoStderrHits.length}`);
}

// 1b-2. 0.3.6 §6: настройка memoryTools — аддитивные правила станции «Память».
// Копия профиля с тремя новыми вызовами: своё точное имя, свой MCP-префикс и
// конфликт (read уже занят files). Без настройки свои имена остаются other.
const memoryToolsDb = join(out, "memory-tools-db.sqlite");
for (const suffix of ["", "-wal", "-shm"]) {
  if (existsSync(`${memoryToolsDb}${suffix}`)) rmSync(`${memoryToolsDb}${suffix}`);
}
copyDbWithSidecars(DIRS.profile1, memoryToolsDb);
{
  const writer = new DatabaseSync(memoryToolsDb);
  writer.exec("PRAGMA journal_mode=WAL");
  const insert = writer.prepare(
    "INSERT INTO tool_usage (id, session_id, turn_id, tool_call_id, tool_name, approval_status, status, started_at, completed_at, duration_ms, cancelled_by_user) VALUES (?,?,NULL,?,?,?,?,?,?,?,0)",
  );
  const rows = [
    ["tu-mt-exact", "my_memory_tool"],
    ["tu-mt-mcp", "mcp__my_memory_server__call"],
    ["tu-mt-conflict", "read"],
  ];
  rows.forEach(([id, tool], index) => {
    insert.run(id, M, `${id}-call`, tool, "allowed", "completed", manifest.nowMs + index, manifest.nowMs + index + 1, 1000);
  });
  writer.close();
}
const sigCount = (snapshot, sig) => (snapshot?.events ?? []).filter((event) => eventSig(event) === sig).length;
const memoryToolsServer = await initServer({
  ZCODE_SESSION_DB_PATH: memoryToolsDb,
  ZCODE_LOT_MAP_MEMORY_TOOLS: "my_memory_tool,my_memory_server,read,bad name!,, megamemory",
});
try {
  const withTools = await memoryToolsServer.getBoard(M, "memory-tools-on");
  check("memory-tools-custom-exact",
    sigCount(withTools.snapshot, "toolCall|memory|tool.memory|done") === 3,
    `memory done=${String(sigCount(withTools.snapshot, "toolCall|memory|tool.memory|done"))} (megamemory + своё имя + MCP)`);
  check("memory-tools-conflict-skipped",
    sigCount(withTools.snapshot, "toolCall|files|tool.file-read|done") === 5,
    `files file-read done=${String(sigCount(withTools.snapshot, "toolCall|files|tool.file-read|done"))} (read не перекрыт)`);
  check("memory-tools-unknown-ignored",
    sigCount(withTools.snapshot, "toolCall|other|station.other|done") === 1,
    `other done=${String(sigCount(withTools.snapshot, "toolCall|other|station.other|done"))} (только mcp__unknown-server__x)`);
} finally {
  await closeServer(memoryToolsServer);
}
// Отрицательный контроль: та же база без настройки — дефолт сохраняет
// mcp__megamemory__* в memory, а свои имена остаются other.
const noToolsServer = await initServer({ ZCODE_SESSION_DB_PATH: memoryToolsDb });
try {
  const without = await noToolsServer.getBoard(M, "memory-tools-off");
  check("memory-tools-off-custom-other",
    sigCount(without.snapshot, "toolCall|memory|tool.memory|done") === 1
    && sigCount(without.snapshot, "toolCall|other|station.other|done") === 3,
    `memory=${String(sigCount(without.snapshot, "toolCall|memory|tool.memory|done"))} other=${String(sigCount(without.snapshot, "toolCall|other|station.other|done"))}`);
} finally {
  await closeServer(noToolsServer);
}
// Очищенная настройка (0.3.9): пустая строка отключает дефолт —
// mcp__megamemory__* переходит в other.
const clearedMemoryServer = await initServer({
  ZCODE_SESSION_DB_PATH: memoryToolsDb,
  ZCODE_LOT_MAP_MEMORY_TOOLS: "",
});
try {
  const cleared = await clearedMemoryServer.getBoard(M, "memory-tools-cleared");
  check("memory-tools-cleared-megamemory-other",
    sigCount(cleared.snapshot, "toolCall|memory|tool.memory|done") === 0
    && sigCount(cleared.snapshot, "toolCall|other|station.other|done") === 4,
    `memory=${String(sigCount(cleared.snapshot, "toolCall|memory|tool.memory|done"))} other=${String(sigCount(cleared.snapshot, "toolCall|other|station.other|done"))}`);
} finally {
  await closeServer(clearedMemoryServer);
}

// 1b-3. 0.3.9: настройка browserTools (дефолтные MCP-префиксы, пользовательский
// префикс, очищенная строка с сохранением mcp__node_repl__) и новые встроенные
// инструменты (координатор/фоновые задачи → agents; todo/plan/cron/offpeak → model).
const browserToolsDb = join(out, "browser-tools-db.sqlite");
for (const suffix of ["", "-wal", "-shm"]) {
  if (existsSync(`${browserToolsDb}${suffix}`)) rmSync(`${browserToolsDb}${suffix}`);
}
copyDbWithSidecars(DIRS.profile1, browserToolsDb);
{
  const writer = new DatabaseSync(browserToolsDb);
  writer.exec("PRAGMA journal_mode=WAL");
  const insert = writer.prepare(
    "INSERT INTO tool_usage (id, session_id, turn_id, tool_call_id, tool_name, approval_status, status, started_at, completed_at, duration_ms, cancelled_by_user) VALUES (?,?,NULL,?,?,?,?,?,?,?,0)",
  );
  const rows = [
    ["tu-bt-chrome", "mcp__chrome_dev__click"],
    ["tu-bt-firefox", "mcp__firefox__take_snapshot"],
    ["tu-bt-yandex", "mcp__yandex-devtools__click"],
    ["tu-bt-playwright", "mcp__playwright__browser_click"],
    ["tu-bt-custom", "mcp__my_browser__open"],
    ["tu-bi-resp", "RespondToCoordinator"],
    ["tu-bi-taskout", "TaskOutput"],
    ["tu-bi-taskstop", "TaskStop"],
    ["tu-bi-todo", "TodoWrite"],
    ["tu-bi-plan", "EnterPlanMode"],
    ["tu-bi-cron", "CronCreate"],
    ["tu-bi-offpeak", "OffPeakCreate"],
  ];
  rows.forEach(([id, tool], index) => {
    insert.run(id, M, `${id}-call`, tool, "allowed", "completed", manifest.nowMs + index, manifest.nowMs + index + 1, 1000);
  });
  writer.close();
}
const defaultBrowserServer = await initServer({ ZCODE_SESSION_DB_PATH: browserToolsDb });
try {
  const defSnap = await defaultBrowserServer.getBoard(M, "browser-tools-default");
  check("browser-tools-defaults",
    sigCount(defSnap.snapshot, "toolCall|browser|station.browser|done") === 5
    && sigCount(defSnap.snapshot, "toolCall|other|station.other|done") === 2,
    `browser=${String(sigCount(defSnap.snapshot, "toolCall|browser|station.browser|done"))} other=${String(sigCount(defSnap.snapshot, "toolCall|other|station.other|done"))}`);
  check("builtin-tools-new-agents",
    sigCount(defSnap.snapshot, "toolCall|agents|tool.agent|done") === 6,
    `agents=${String(sigCount(defSnap.snapshot, "toolCall|agents|tool.agent|done"))} (3 базовых + RespondToCoordinator/TaskOutput/TaskStop)`);
  check("builtin-tools-new-model",
    sigCount(defSnap.snapshot, "toolCall|model|station.model|done") === 4,
    `model=${String(sigCount(defSnap.snapshot, "toolCall|model|station.model|done"))} (TodoWrite/EnterPlanMode/CronCreate/OffPeakCreate)`);
} finally {
  await closeServer(defaultBrowserServer);
}
const customBrowserServer = await initServer({
  ZCODE_SESSION_DB_PATH: browserToolsDb,
  ZCODE_LOT_MAP_BROWSER_TOOLS: "mcp__my_browser__,mcp__chrome_dev__",
});
try {
  const customSnap = await customBrowserServer.getBoard(M, "browser-tools-custom");
  check("browser-tools-custom",
    sigCount(customSnap.snapshot, "toolCall|browser|station.browser|done") === 3
    && sigCount(customSnap.snapshot, "toolCall|other|station.other|done") === 4,
    `browser=${String(sigCount(customSnap.snapshot, "toolCall|browser|station.browser|done"))} other=${String(sigCount(customSnap.snapshot, "toolCall|other|station.other|done"))}`);
} finally {
  await closeServer(customBrowserServer);
}
const clearedBrowserServer = await initServer({
  ZCODE_SESSION_DB_PATH: browserToolsDb,
  ZCODE_LOT_MAP_BROWSER_TOOLS: "",
});
try {
  const clearedSnap = await clearedBrowserServer.getBoard(M, "browser-tools-cleared");
  check("browser-tools-cleared-node-repl-kept",
    sigCount(clearedSnap.snapshot, "toolCall|browser|station.browser|done") === 1
    && sigCount(clearedSnap.snapshot, "toolCall|other|station.other|done") === 6,
    `browser=${String(sigCount(clearedSnap.snapshot, "toolCall|browser|station.browser|done"))} other=${String(sigCount(clearedSnap.snapshot, "toolCall|other|station.other|done"))}`);
} finally {
  await closeServer(clearedBrowserServer);
}

// 1c. Признаки работы модели (§3) на фиксированных часах NOW.
const modelStatusOf = (snapshot) =>
  snapshot?.events.find((event) => event.kind === "modelTurn")?.status ?? null;
const live = await initServer({
  ZCODE_SESSION_DB_PATH: DIRS.profile1,
  ZCODE_LOT_MAP_NOW_MS: String(manifest.nowMs),
});
try {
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

  // 1c-2. Эвристика «модель между шагами» (0.3.4): R1/R2, подавление, окно,
  // стабильность ключа и участие заполнителя в лимите/усечении окна событий.
  const modelTurns = (snapshot) => (snapshot?.events ?? []).filter((event) => event.kind === "modelTurn");
  const runningModel = (snapshot) => modelTurns(snapshot).filter((event) => event.status === "running");
  const isoAgo = (ms) => new Date(manifest.nowMs - ms).toISOString();
  const gapRead = async (id) => (await live.getBoard(id, id)).snapshot;

  // 1c-1b. Точнее «модель думает/генерирует» (0.3.7): turn_usage → model_usage →
  // свежесть частей. Очередь/до-первого-токена — не генерация, и заполнитель
  // «между шагами» подавляется. Отрицательные проверки требуют availability=ok,
  // иначе «нет running» прошло бы на деградации.
  const mtExpectDone = async (id, label) => {
    const { error, snapshot } = await live.getBoard(id, id);
    const running = runningModel(snapshot);
    check(label, error === null && snapshot?.availability === "ok"
      && modelStatusOf(snapshot) === "done" && running.length === 0,
    `model=${String(modelStatusOf(snapshot))} running=${String(running.length)} avail=${String(snapshot?.availability)} err=${String(error)}`);
    return snapshot;
  };
  const mtExpectRunning = async (id, label, startedAt = null) => {
    const { error, snapshot } = await live.getBoard(id, id);
    const running = runningModel(snapshot);
    const shapeOk = startedAt === null
      ? running.length === 1
      : running.length === 1 && running[0].startedAt === startedAt;
    check(label, error === null && snapshot?.availability === "ok" && shapeOk,
      `model=${String(modelStatusOf(snapshot))} running=${String(running.length)} startedAt=${String(running[0]?.startedAt)} avail=${String(snapshot?.availability)} err=${String(error)}`);
    return snapshot;
  };
  const mtActivityOf = (snapshot) => snapshot?.modelActivity ?? null;
  const expectActivity = (snapshot, expected, label) =>
    check(label, mtActivityOf(snapshot) === expected,
      `modelActivity=${String(mtActivityOf(snapshot))} (ожидание ${String(expected)})`);
  expectActivity(await mtExpectDone(manifest.sessions.MT_QUEUE, "model-thinking-queue-done"), "queue", "model-activity-queue");
  expectActivity(await mtExpectRunning(manifest.sessions.MT_GENERATING, "model-thinking-generating-running"), "writing", "model-activity-generating");
  expectActivity(await mtExpectRunning(manifest.sessions.MT_THINKING, "model-thinking-reasoning-running"), "thinking", "model-activity-thinking");
  expectActivity(await mtExpectRunning(manifest.sessions.MT_THINKING_LONG, "model-thinking-long-running"), "thinking", "model-activity-thinking-long");
  expectActivity(await mtExpectRunning(manifest.sessions.MT_THINKING_USAGE, "model-thinking-usage-running"), "thinking", "model-activity-thinking-usage");
  expectActivity(await mtExpectRunning(manifest.sessions.MT_QUEUE_GRACE, "model-thinking-queue-grace-running"), "thinking", "model-activity-queue-grace");
  expectActivity(await mtExpectDone(manifest.sessions.MT_TERMINAL_USAGE, "model-thinking-terminal-usage-done"), null, "model-activity-terminal-usage-absent");
  expectActivity(await mtExpectRunning(manifest.sessions.MT_PAUSE, "model-thinking-pause-gap", isoAgo(60_000)), "pause", "model-activity-pause");
  const mtService = await mtExpectDone(manifest.sessions.MT_SERVICE, "model-thinking-service-done");
  check("model-thinking-service-no-name", mtService?.modelName == null, `modelName=${String(mtService?.modelName)}`);
  expectActivity(mtService, null, "model-activity-service-absent");
  expectActivity(await mtExpectDone(manifest.sessions.MT_TURN_DONE, "model-thinking-turn-done"), null, "model-activity-turn-done-absent");
  expectActivity(await mtExpectRunning(manifest.sessions.MT_TURN_DONE_PARTS, "model-thinking-turn-done-parts-running"), "writing", "model-activity-turn-done-parts");
  expectActivity(await mtExpectRunning(manifest.sessions.MT_TOKEN_FRESH, "model-thinking-token-fresh-running"), "writing", "model-activity-token-fresh");
  expectActivity(await mtExpectDone(manifest.sessions.MT_TOKEN_STALE, "model-thinking-token-stale-done"), null, "model-activity-token-stale-absent");
  expectActivity(await mtExpectRunning(manifest.sessions.MT_TOKEN_STALE_OPEN, "model-thinking-token-stale-open-running"), "thinking", "model-activity-token-stale-open");
  expectActivity(await mtExpectRunning(manifest.sessions.MT_TURN_PRIORITY, "model-thinking-turn-priority-running"), "writing", "model-activity-turn-priority");
  // 0.3.11: открытый ход — последнее assistant-сообщение без data.finish.
  expectActivity(await mtExpectRunning(manifest.sessions.MT_OPEN_TURN, "model-open-turn-running"), "thinking", "model-activity-open-turn-thinking");
  expectActivity(await mtExpectRunning(manifest.sessions.MT_OPEN_TURN_FLUSHED, "model-open-turn-flushed-running"), "thinking", "model-activity-open-turn-flushed-thinking");
  expectActivity(await mtExpectRunning(manifest.sessions.MT_OPEN_TURN_TOOL, "model-open-turn-tool-running"), null, "model-activity-open-turn-tool-absent");
  expectActivity(await mtExpectDone(manifest.sessions.MT_OPEN_TURN_ENDED, "model-open-turn-ended-done"), null, "model-activity-open-turn-ended-absent");
  expectActivity(await mtExpectDone(manifest.sessions.MT_OPEN_TURN_STALE, "model-open-turn-stale-done"), null, "model-activity-open-turn-stale-absent");
  expectActivity(await mtExpectDone(manifest.sessions.MT_FINISHED_TURN, "model-finished-turn-done"), null, "model-activity-finished-turn-absent");

  // requireOk: сначала требуем успешный RPC и привязанный снимок availability=ok;
  // иначе отрицательное утверждение («заполнителя нет») прошло бы на пустом
  // ответе или деградации. Ошибка RPC/деградация — FAIL.
  const gapExpect = async (id, expected, label, { requireOk = false } = {}) => {
    const { error, snapshot } = await live.getBoard(id, id);
    const running = runningModel(snapshot);
    const shapeOk = expected
      ? running.length === 1 && running[0].startedAt === expected
      : running.length === 0;
    const ok = shapeOk && (!requireOk || (error === null && snapshot?.availability === "ok"));
    check(label, ok, `running=${String(running.length)} startedAt=${String(running[0]?.startedAt)} avail=${String(snapshot?.availability)} err=${String(error)}`);
    return snapshot;
  };

  const g1 = await gapExpect(manifest.sessions.G1, isoAgo(60_000), "gap-r1-fresh");
  await gapExpect(manifest.sessions.G1S, null, "gap-r1-synthetic-none");
  await gapExpect(manifest.sessions.G1O, null, "gap-r1-old-none");
  await gapExpect(manifest.sessions.G1F, null, "gap-r1-future-none");
  await gapExpect(manifest.sessions.G2T, isoAgo(60_000), "gap-r2-tool");
  await gapExpect(manifest.sessions.G2C, isoAgo(60_000), "gap-r2-child");
  await gapExpect(manifest.sessions.G2E, null, "gap-r2-noend-none");
  await gapExpect(manifest.sessions.G2U, null, "gap-r2-unknown-none");
  await gapExpect(manifest.sessions.G2D, null, "gap-r2-denied-none");
  await gapExpect(manifest.sessions.G2X, null, "gap-r2-error-none");
  await gapExpect(manifest.sessions.G2W, null, "gap-r2-outside-none");
  await gapExpect(manifest.sessions.G2W, null, "gap-expired-none");
  await gapExpect(manifest.sessions.G3R, null, "gap-suppress-running-tool");
  await gapExpect(manifest.sessions.G3C, null, "gap-suppress-unfinished-child");
  await gapExpect(manifest.sessions.G3Q, null, "gap-suppress-ask-waiting");
  await gapExpect(manifest.sessions.G3Q2, isoAgo(60_000), "gap-r1-after-ask");

  // Уже подтверждённый running (открытая строка F1, свежий assistant F2) —
  // ровно одна строка модели (сам шаг), второй заполнитель не добавляется.
  // F1 читается по снимку до мутации «ход завершён» в live-фазе.
  const existingSingle = (snapshot, label) => {
    const running = runningModel(snapshot);
    check(label, running.length === 1 && !running[0].key.startsWith("g-"),
      `running=${String(running.length)} key=${String(running[0]?.key)}`);
  };
  existingSingle(f1a.snapshot, "gap-existing-open-single");
  existingSingle((await gapRead(manifest.sessions.F2)), "gap-existing-fresh-single");
  // Новый шаг модели после триггера снимает заполнитель прежнего хода.
  const g4n = await gapRead(manifest.sessions.G4N);
  check("gap-new-step-clears",
    runningModel(g4n).length === 0 && modelTurns(g4n).every((event) => event.status === "done") && modelTurns(g4n).length === 2,
    `modelTurns=${String(modelTurns(g4n).length)} running=${String(runningModel(g4n).length)}`);

  // Тот же триггер — тот же ключ и ревизия.
  const g1b = await gapRead(manifest.sessions.G1);
  check("gap-key-stable",
    runningModel(g1).length === 1 && runningModel(g1b).length === 1
      && runningModel(g1)[0].key === runningModel(g1b)[0].key && g1b.revision === g1.revision,
    `key=${String(runningModel(g1)[0]?.key)}/${String(runningModel(g1b)[0]?.key)} rev=${String(g1.revision)}/${String(g1b.revision)}`);

  // Форма заполнителя: zod-guard пройден снимком, поля — контрактные, ключ
  // непрозрачный с отдельным префиксом g-.
  const gap = runningModel(g1)[0];
  check("gap-zod-shape",
    gap !== undefined && gap.key.startsWith("g-") && /^[A-Za-z0-9._:-]{1,64}$/.test(gap.key)
      && gap.kind === "modelTurn" && gap.station === "model" && gap.labelKey === "station.model"
      && gap.status === "running" && gap.startedAt === isoAgo(60_000) && gap.endedAt === null,
    `event=${JSON.stringify(gap ?? null)}`);

  // Лимит 200 событий: 201 сообщение пользователя → 200 в окне, затем
  // заполнитель участвует в усечении наравне с остальными (199 users + gap).
  const g5 = await gapRead(manifest.sessions.G5);
  const g5Users = (g5?.events ?? []).filter((event) => event.kind === "userMessage").length;
  check("gap-window-counted",
    (g5?.events ?? []).length === 200 && g5Users === 199 && runningModel(g5).length === 1
      && g5?.coverage?.truncatedEvents === true,
    `events=${String(g5?.events?.length)} users=${String(g5Users)} running=${String(runningModel(g5).length)} truncated=${String(g5?.coverage?.truncatedEvents)}`);

  // 1c-3. Дочерние сессии по parent_id (0.3.4): статусы, дедупликация,
  // исключения, станция, заполнитель, окно. Часы — те же NOW.
  const S = manifest.sessions;
  const childrenOf = (snapshot) => (snapshot?.events ?? []).filter((event) => event.kind === "childSession");
  const stationOf = (snapshot, id) => snapshot?.stations?.find((station) => station.id === id)?.status ?? null;
  const agSnap = await gapRead(S.AG);
  const agChildren = childrenOf(agSnap);
  const agByStatus = (status) => agChildren.filter((event) => event.status === status).length;
  check("agents-parent-child-count", agChildren.length === 4,
    `childSession=${String(agChildren.length)} (ожидание 4: run/old/done/future)`);
  check("agents-parent-child-statuses",
    agByStatus("running") === 1 && agByStatus("unknown") === 2 && agByStatus("done") === 1,
    `running=${String(agByStatus("running"))} unknown=${String(agByStatus("unknown"))} done=${String(agByStatus("done"))}`);
  const agRunning = agChildren.find((event) => event.status === "running");
  check("agents-child-running-shape",
    agRunning !== undefined && agRunning.station === "agents" && agRunning.labelKey === "tool.agent"
      && agRunning.endedAt === null && agRunning.startedAt === isoAgo(120_000),
    `event=${JSON.stringify(agRunning ?? null)}`);
  // Завершённый (last_outcome = completed) ребёнок: точный endedAt по времени
  // фикстуры (time_updated ребёнка AG_DONE = NOW-300s).
  const doneChildren = agChildren.filter((event) => event.status === "done");
  check("agents-child-done-ended",
    doneChildren.length === 1 && doneChildren[0].endedAt === isoAgo(300_000),
    `done endedAt=${String(doneChildren[0]?.endedAt)} (ожидание ${isoAgo(300_000)})`);
  check("agents-child-unknown-no-end",
    agChildren.filter((event) => event.status === "unknown").every((event) => event.endedAt === null),
    "у unknown endedAt = null");
  const uuidShape = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  check("agents-child-key-opaque",
    agChildren.length > 0 && agChildren.every((event) => /^[A-Za-z0-9._:-]{1,64}$/.test(event.key) && !uuidShape.test(event.key)),
    `ключи: ${agChildren.map((event) => event.key).join(",")}`);
  // Исключения: удалённый, чужой родитель, форк (все с created NOW-100s) не дают событий.
  check("agents-exclusions-absent",
    agChildren.every((event) => event.startedAt !== isoAgo(100_000)),
    "удалённый/чужой родитель/форк не дают событий");
  // Точная связь через две части + parent_id — одно событие (отдельный родитель:
  // в -a5 дубликат ключа ломал снимок целиком).
  const agLink = await gapRead(S.AG_LINKP);
  const agLinkChildren = childrenOf(agLink);
  check("agents-link-single-event",
    agLinkChildren.length === 1 && agLinkChildren[0].status === "done",
    `childSession=${String(agLinkChildren.length)} status=${String(agLinkChildren[0]?.status)}`);
  // Две части со связью на одного ребёнка — берётся первая подпись вызова.
  check("agents-link-task-description-first",
    agLinkChildren[0]?.detail === "synth-agents-link-task",
    `detail=${String(agLinkChildren[0]?.detail)}`);

  const agIdle = await gapRead(S.AG_IDLE);
  check("agents-station-idle", stationOf(agIdle, "agents") === "idle",
    `станция agents=${String(stationOf(agIdle, "agents"))}`);
  check("agents-station-active", stationOf(agSnap, "agents") === "active",
    `станция agents=${String(stationOf(agSnap, "agents"))}`);
  const eSnap = await gapRead(E);
  check("agents-station-unknown", stationOf(eSnap, "agents") === "unknown",
    "без событий — unknown");

  const agThree = await gapRead(S.AG_THREE);
  const threeTimes = childrenOf(agThree).map((event) => event.startedAt);
  check("agents-three-by-time",
    childrenOf(agThree).length === 3 && threeTimes.every((time, index) => index === 0 || threeTimes[index - 1] <= time),
    `времена: ${threeTimes.join(", ")}`);

  const agLimit = await gapRead(S.AG_LIMIT);
  check("agents-limit-capped", childrenOf(agLimit).length === 50,
    `childSession=${String(childrenOf(agLimit).length)} при childLimit=50`);

  const agGapOpen = await gapRead(S.AG_GAP_OPEN);
  check("agents-gap-unfinished-suppressed", runningModel(agGapOpen).length === 0,
    `running=${String(runningModel(agGapOpen).length)} (незавершённый ребёнок без связи)`);
  const agGapDone = await gapRead(S.AG_GAP_DONE);
  const gapDoneRunning = runningModel(agGapDone);
  check("agents-gap-done-trigger",
    gapDoneRunning.length === 1 && gapDoneRunning[0].startedAt === isoAgo(60_000),
    `running=${String(gapDoneRunning.length)} startedAt=${String(gapDoneRunning[0]?.startedAt)}`);

  const agWin = await gapRead(S.AG_WIN);
  check("agents-window-counted",
    (agWin?.events ?? []).length === 200 && agWin?.coverage?.truncatedEvents === true
      && childrenOf(agWin).length === 2,
    `events=${String(agWin?.events?.length)} childSession=${String(childrenOf(agWin).length)} truncated=${String(agWin?.coverage?.truncatedEvents)}`);

  // Имя задачи (0.3.9) — подпись родительского вызова Agent
  // (`state.input.description` + `metadata.childSessionId`), она и выводится в
  // detail события childSession: у реального ребёнка `session.title` — начало
  // промпта, а не задание. Проверяется и запасной вариант: у ребёнка без вызова
  // Agent в окне остаётся заголовок, обрезанный до 120 символов с «…».
  const runningChild = childrenOf(agSnap).find((event) => event.status === "running");
  check("agents-child-task-description",
    agChildren.length > 0 && runningChild?.detail === "synth-agents-task-running",
    `detail работающего=${String(runningChild?.detail)}`);
  // Длинный заголовок — тот же detail, но урезанный до 120 символов и с «…».
  const oldChildDetail = agChildren.find((event) => event.status === "unknown")?.detail;
  check("agents-child-title-trimmed",
    typeof oldChildDetail === "string" && oldChildDetail.length === 120 && oldChildDetail.endsWith("…"),
    `detail unknown=${String(oldChildDetail?.length)}`);

  const canaryFor = (sessionId) =>
    (manifest.canaryTargets ?? []).find((target) => target.params?.[0] === sessionId)?.canary;
  const titleCanary = canaryFor(S.AG);
  check("agents-parent-title-canary-absent",
    titleCanary !== undefined && !JSON.stringify(agSnap).includes(titleCanary),
    "title родительской сессии не выходит в снимок");

  // 1c-4. Терминальные исходы дочерних сессий (interrupted/error): статусы,
  // точный endedAt, станции. Часы — те же NOW; старые проверки AG не меняются.
  const agStop = await gapRead(S.AG_STOP);
  const stopChildren = childrenOf(agStop);
  check("agents-child-stop-status", stopChildren.length === 1 && stopChildren[0].status === "done",
    `childSession=${String(stopChildren.length)} status=${String(stopChildren[0]?.status)}`);
  check("agents-child-stop-ended",
    stopChildren[0]?.startedAt === isoAgo(120_000) && stopChildren[0]?.endedAt === isoAgo(60_000),
    `startedAt=${String(stopChildren[0]?.startedAt)} endedAt=${String(stopChildren[0]?.endedAt)}`);
  check("agents-child-task-description-stop",
    stopChildren[0]?.detail === "synth-agents-task-stopped",
    `detail остановленного=${String(stopChildren[0]?.detail)}`);
  const agErr = await gapRead(S.AG_ERR);
  const errChildren = childrenOf(agErr);
  check("agents-child-error-status", errChildren.length === 1 && errChildren[0].status === "error",
    `childSession=${String(errChildren.length)} status=${String(errChildren[0]?.status)}`);
  check("agents-child-error-ended",
    errChildren[0]?.startedAt === isoAgo(120_000) && errChildren[0]?.endedAt === isoAgo(60_000),
    `startedAt=${String(errChildren[0]?.startedAt)} endedAt=${String(errChildren[0]?.endedAt)}`);
  const agStopIdle = await gapRead(S.AG_STOP_IDLE);
  check("agents-stop-idle-station", stationOf(agStopIdle, "agents") === "idle",
    `станция agents=${String(stationOf(agStopIdle, "agents"))}`);
  const agErrAtt = await gapRead(S.AG_ERR_ATT);
  check("agents-error-attention-station", stationOf(agErrAtt, "agents") === "attention",
    `станция agents=${String(stationOf(agErrAtt, "agents"))}`);
  const agMix = await gapRead(S.AG_MIX);
  const mixStatuses = childrenOf(agMix).map((event) => event.status).sort();
  check("agents-mix-statuses",
    childrenOf(agMix).length === 2 && mixStatuses.join(",") === "done,running",
    `статусы: ${mixStatuses.join(",")}`);
  check("agents-station-active-other-child", stationOf(agMix, "agents") === "active",
    `станция agents=${String(stationOf(agMix, "agents"))}`);

  // 1c-6. Перезапуск после исхода: хост не очищает last_outcome при повторном
  // запуске той же сессии, поэтому терминальный исход не может гасить аватар,
  // пока жив runtime (session_runtime_presence). Контроль без присутствия —
  // терминальное поведение сохраняется.
  const agRestart = await gapRead(S.AG_RESTART);
  const restartChildren = childrenOf(agRestart);
  check("agents-restart-no-presence-terminal",
    restartChildren.length === 1 && restartChildren[0].status === "error",
    `childSession=${String(restartChildren.length)} status=${String(restartChildren[0]?.status)}`);
  const agRestartLive = await gapRead(S.AG_RESTART_LIVE);
  const restartLive = childrenOf(agRestartLive);
  check("agents-restart-presence-running",
    restartLive.length === 1 && restartLive[0].status === "running" && restartLive[0].endedAt === null,
    `childSession=${String(restartLive.length)} status=${String(restartLive[0]?.status)} endedAt=${String(restartLive[0]?.endedAt)}`);
  const agRestartAct = await gapRead(S.AG_RESTART_ACT);
  const restartAct = childrenOf(agRestartAct);
  check("agents-restart-activity-running",
    restartAct.length === 1 && restartAct[0].status === "running" && restartAct[0].endedAt === null,
    `childSession=${String(restartAct.length)} status=${String(restartAct[0]?.status)} endedAt=${String(restartAct[0]?.endedAt)}`);
  const agTwoRestart = await gapRead(S.AG_TWO_RESTART);
  const twoRestartStatuses = childrenOf(agTwoRestart).map((event) => event.status).sort();
  check("agents-two-one-restart-both-running",
    childrenOf(agTwoRestart).length === 2 && twoRestartStatuses.join(",") === "running,running",
    `статусы: ${twoRestartStatuses.join(",")}`);
  check("agents-two-one-restart-station", stationOf(agTwoRestart, "agents") === "active",
    `станция agents=${String(stationOf(agTwoRestart, "agents"))}`);
  const agStaleAct = await gapRead(S.AG_STALE_ACT);
  const staleAct = childrenOf(agStaleAct);
  check("agents-stale-activity-running",
    staleAct.length === 1 && staleAct[0].status === "running" && staleAct[0].endedAt === null,
    `childSession=${String(staleAct.length)} status=${String(staleAct[0]?.status)} endedAt=${String(staleAct[0]?.endedAt)}`);

  // 1c-7. Последовательность error → работа → done на одной дочерней сессии.
  // Хост на message/part делает update session set time_updated = max(...),
  // поэтому время исхода сравниваем с turn_usage.completed_at, а не с
  // time_updated (иначе возобновление не отличить от свежего исхода).
  const errSeqInitial = await gapRead(S.AG_ERR_SEQ);
  check("agents-err-seq-initial-error",
    childrenOf(errSeqInitial).length === 1 && childrenOf(errSeqInitial)[0].status === "error",
    `childSession=${String(childrenOf(errSeqInitial).length)} status=${String(childrenOf(errSeqInitial)[0]?.status)}`);

  const errSeqResume = new DatabaseSync(DIRS.profile1);
  errSeqResume.prepare(
    "INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?,?,?,?,?,?)",
  ).run("msg-agerrseq-resume", S.AG_ERR_SEQ_C, manifest.nowMs - 60_000, manifest.nowMs - 60_000, JSON.stringify({ role: "user" }), 1);
  errSeqResume.prepare("UPDATE session SET time_updated = ? WHERE id = ?").run(manifest.nowMs - 60_000, S.AG_ERR_SEQ_C);
  errSeqResume.prepare(
    "INSERT INTO turn_usage (session_id, turn_id, status, started_at, completed_at) VALUES (?,?,?,?,?)",
  ).run(S.AG_ERR_SEQ_C, "turn-agerrseq-err", "error", manifest.nowMs - 120_000, manifest.nowMs - 120_000);
  errSeqResume.close();
  const errSeqRunning = await gapRead(S.AG_ERR_SEQ);
  check("agents-err-seq-resume-running",
    childrenOf(errSeqRunning).length === 1 && childrenOf(errSeqRunning)[0].status === "running",
    `childSession=${String(childrenOf(errSeqRunning).length)} status=${String(childrenOf(errSeqRunning)[0]?.status)}`);

  const errSeqDone = new DatabaseSync(DIRS.profile1);
  errSeqDone.prepare(
    "INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?,?,?,?,?,?)",
  ).run("msg-agerrseq-done", S.AG_ERR_SEQ_C, manifest.nowMs - 10_000, manifest.nowMs - 10_000, JSON.stringify({ role: "assistant" }), 2);
  errSeqDone.prepare("UPDATE session SET last_outcome = 'completed', time_updated = ? WHERE id = ?").run(manifest.nowMs - 10_000, S.AG_ERR_SEQ_C);
  errSeqDone.prepare(
    "INSERT INTO turn_usage (session_id, turn_id, status, started_at, completed_at) VALUES (?,?,?,?,?)",
  ).run(S.AG_ERR_SEQ_C, "turn-agerrseq-done", "completed", manifest.nowMs - 60_000, manifest.nowMs - 10_000);
  errSeqDone.close();
  const errSeqDoneSnap = await gapRead(S.AG_ERR_SEQ);
  check("agents-err-seq-done",
    childrenOf(errSeqDoneSnap).length === 1 && childrenOf(errSeqDoneSnap)[0].status === "done",
    `childSession=${String(childrenOf(errSeqDoneSnap).length)} status=${String(childrenOf(errSeqDoneSnap)[0]?.status)}`);

  // Перезапуск после completed (без ошибки): message поднял time_updated до
  // своего времени, поэтому отличаем от свежего done только по turn_usage.
  const agRestartDone = await gapRead(S.AG_RESTART_DONE);
  const restartDone = childrenOf(agRestartDone);
  check("agents-restart-done-running",
    restartDone.length === 1 && restartDone[0].status === "running" && restartDone[0].endedAt === null,
    `childSession=${String(restartDone.length)} status=${String(restartDone[0]?.status)} endedAt=${String(restartDone[0]?.endedAt)}`);
  // Два перезапуска сразу: один после completed, второй после error.
  const agTwoRestart2 = await gapRead(S.AG_TWO_RESTART2);
  const twoRestart2Statuses = childrenOf(agTwoRestart2).map((event) => event.status).sort();
  check("agents-two-restart-done-error-both-running",
    childrenOf(agTwoRestart2).length === 2 && twoRestart2Statuses.join(",") === "running,running",
    `статусы: ${twoRestart2Statuses.join(",")}`);
  const stopTitleCanary = canaryFor(S.AG_STOP);
  check("agents-stop-title-canary-absent",
    stopTitleCanary !== undefined && !JSON.stringify(agStop).includes(stopTitleCanary),
    "title родительской сессии остановленного ребёнка не выходит в снимок");

  // Контрактный guard новых статусов: поля и допустимые значения наборов.
  const CONTRACT_EVENT_STATUSES = new Set(["running", "done", "error", "denied", "partial", "unknown"]);
  const contractShapeOk = (snapshot) =>
    (snapshot?.events ?? []).every((event) =>
      CONTRACT_EVENT_STATUSES.has(event.status)
      && (event.startedAt === null || Number.isFinite(Date.parse(event.startedAt)))
      && (event.endedAt === null || Number.isFinite(Date.parse(event.endedAt))));
  const STATION_STATUSES = new Set(["unknown", "idle", "active", "attention"]);
  const stationsOk = (snapshot) =>
    (snapshot?.stations ?? []).every((station) => STATION_STATUSES.has(station.status));
  // Частичный контрактный guard: на деградировавшем снимке с пустым окном он
  // прошёл бы пусто. Сначала требуем привязанный снимок availability=ok.
  check("new-statuses-contract-shape",
    [agStop, agErr, agStopIdle, agErrAtt, agMix].every((snapshot) =>
      snapshot?.availability === "ok" && contractShapeOk(snapshot) && stationsOk(snapshot)),
    "новые статусы и станции в контрактных наборах (снимок ok)");

  // Повторное чтение неизменной БД — тот же снимок.
  const agStopAgain = await gapRead(S.AG_STOP);
  check("agents-snapshot-repeat-stable", JSON.stringify(agStopAgain) === JSON.stringify(agStop),
    "повторное чтение AG_STOP даёт тот же снимок");

  // Заполнитель при терминальных исходах ребёнка: interrupted/error не подавляют
  // отдельный валидный триггер и сами его не создают.
  await gapExpect(S.GX_STOP_TRIGGER, isoAgo(60_000), "gap-stop-trigger-fills");
  await gapExpect(S.GX_ERR_TRIGGER, isoAgo(60_000), "gap-err-trigger-fills");
  await gapExpect(S.GX_STOP_ONLY, null, "gap-stop-only-no-trigger", { requireOk: true });
  await gapExpect(S.GX_ERR_ONLY, null, "gap-err-only-no-trigger", { requireOk: true });

  // Источник модели: служебный запрос не работа модели. Отрицательные утверждения
  // (нет modelName, не вытесняет открытый ход) сначала требуют успешный RPC и
  // привязанный снимок availability=ok; ошибка RPC или деградация — FAIL.
  const svcOpenResult = await live.getBoard(S.MS_SVC_OPEN, S.MS_SVC_OPEN);
  const svcOpen = svcOpenResult.snapshot;
  check("model-svc-open-not-running", modelStatusOf(svcOpen) === "done", `model=${String(modelStatusOf(svcOpen))}`);
  check("model-svc-open-signature",
    svcOpenResult.error === null && svcOpen?.availability === "ok" && svcOpen?.modelName == null,
    `modelName=${String(svcOpen?.modelName)} avail=${String(svcOpen?.availability)}`);
  const svcFreshResult = await live.getBoard(S.MS_SVC_FRESH, S.MS_SVC_FRESH);
  const svcFresh = svcFreshResult.snapshot;
  check("model-svc-fresh-not-preempt",
    svcFreshResult.error === null && svcFresh?.availability === "ok"
      && svcFresh?.modelName === "main-open-model" && modelStatusOf(svcFresh) === "running",
    `modelName=${String(svcFresh?.modelName)} model=${String(modelStatusOf(svcFresh))} (ожидание main-open-model/running)`);

  // Прежний epoch при переходе статуса (unknown → done).
  const agEpoch = await gapRead(S.AG_EPOCH);
  const epochBefore = agEpoch?.epoch;
  const epochWriter = new DatabaseSync(DIRS.profile1);
  epochWriter.prepare("UPDATE session SET last_outcome = 'completed', time_updated = ? WHERE id = ?")
    .run(manifest.nowMs - 30_000, S.AG_EPOCH_C);
  epochWriter.close();
  const agEpochAfter = await gapRead(S.AG_EPOCH);
  check("agents-epoch-stable-on-status-change",
    agEpochAfter?.epoch === epochBefore && childrenOf(agEpochAfter)[0]?.status === "done",
    `epoch ${String(epochBefore)} → ${String(agEpochAfter?.epoch)}, статус=${String(childrenOf(agEpochAfter)[0]?.status)}`);

} finally {
  // Тишину проверяем после close: поздний stderr уже в живом буфере.
  await closeServer(live);
  const liveStderrHits = canaryHit(live.stderr.text());
  check("live-server-hygiene", live.initiated.length === 0 && live.stderr.bytes() === 0 && liveStderrHits.length === 0,
    `инициативных=${String(live.initiated.length)}, stderr=${String(live.stderr.bytes())} байт, меток=${String(liveStderrHits.length)}`);
}

// 1c-5. Неполная схема model_usage: снимок доступен, деградирует только кольцо.
// Пять вариантов: без query_source, без input_tokens и три из
// manifest.ringMissingColumns (session_id, status, started_at). Все запуски и
// полный контроль используют одно фиксированное окно и отключённый внешний
// реестр; полный контроль (профиль 1, сессия A, завершённый main_turn mu-a-1)
// обязан дать измеренное кольцо.
const HERMETIC_REGISTRY = {
  // Герметичность: реестр машины в G4 не читается; только ручной число.
  ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "",
  ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE: "",
};
const ringControl = manifest.ringMissingControl;
const RING_WINDOW_TOKENS = String(ringControl?.contextWindow ?? 200000);
const ringEnv = (dbPath) => ({
  ZCODE_SESSION_DB_PATH: dbPath,
  ZCODE_LOT_MAP_NOW_MS: String(manifest.nowMs),
  ZCODE_LOT_MAP_CONTEXT_WINDOW: RING_WINDOW_TOKENS,
  ...HERMETIC_REGISTRY,
});

if (ringControl === undefined) {
  check("ring-incomplete-control-measured", false, "manifest.ringMissingControl отсутствует (договор A↔B)");
} else {
  const ringControlServer = await initServer(ringEnv(DIRS.profile1));
  try {
    const controlResult = await ringControlServer.getBoard(ringControl.sessionId, "ring-incomplete-control");
    const controlRing = controlResult.snapshot?.ring;
    check("ring-incomplete-control-measured",
      controlResult.error === null && controlResult.snapshot?.availability === "ok"
        && controlRing?.status === "measured"
        && controlRing.numerator === ringControl.inputTokens
        && controlRing.denominator === ringControl.contextWindow,
      `ring=${JSON.stringify(controlRing)} (ожидание ${String(ringControl.inputTokens)}/${String(ringControl.contextWindow)})`);
  } finally {
    await closeServer(ringControlServer);
  }
}

const incompleteSchemas = [
  {
    column: "query_source",
    db: DIRS.profileNoSource,
    sessionId: manifest.sessions.NS_OPEN,
    availableId: "no-source-snapshot-available",
    ringId: "no-source-ring-unknown",
  },
  {
    column: "input_tokens",
    db: DIRS.profileRingMissing,
    sessionId: manifest.sessions.RM_DONE,
    availableId: "ring-missing-snapshot-available",
    ringId: "ring-missing-ring-unknown",
  },
  ...(manifest.ringMissingColumns ?? []).map((entry) => ({
    column: entry.column,
    db: entry.db,
    sessionId: entry.sessionId,
    availableId: `ring-missing-${entry.column}-snapshot-available`,
    ringId: `ring-missing-${entry.column}-ring-unknown`,
  })),
];
for (const item of incompleteSchemas) {
  const server = await initServer(ringEnv(item.db));
  try {
    const result = await server.getBoard(item.sessionId, `incomplete-${item.column}`);
    const snap = result.snapshot;
    check(item.availableId,
      result.error === null && snap?.availability === "ok",
      `avail=${String(snap?.availability)} degrade=${String(snap?.degrade?.code)}`);
    check(item.ringId,
      result.error === null && snap?.availability === "ok" && snap?.ring?.status === "unknown",
      `ring=${JSON.stringify(snap?.ring)}`);
    if (item.column === "query_source") {
      // Без query_source сохраняется прежняя эвристика выбора открытого запроса.
      check("no-source-open-heuristic",
        snap?.availability === "ok" && modelStatusOf(snap) === "running" && snap?.modelName === "ns-open-model",
        `model=${String(modelStatusOf(snap))} modelName=${String(snap?.modelName)}`);
    }
  } finally {
    await closeServer(server);
  }
}

// 1d. Кольцо контекста (0.3.3): знаменатель — окно из настройки, числитель —
// input_tokens последнего завершённого main_turn. Без годающего окна или без
// завершённого хода — unknown (нулевое заполнение недопустимо). Снимок собирает
// сервер через parseBoardSnapshotV1, поэтому успешный ответ уже валиден; здесь
// дополнительно проверяем форму кольца явно.
const ringServer = await initServer({
  ZCODE_SESSION_DB_PATH: DIRS.profile1,
  ZCODE_LOT_MAP_CONTEXT_WINDOW: RING_WINDOW_TOKENS,
  ...HERMETIC_REGISTRY,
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
  // Завершённый служебный запрос с другим input_tokens не влияет на кольцо:
  // числитель берётся только из последнего завершённого main_turn.
  const ringSvc = await ringServer.getBoard(manifest.sessions.MS_SVC_DONE_RING, "ring-svc-done");
  check("model-ring-svc-done-ignored",
    ringSvc.snapshot?.ring?.status === "measured" && ringSvc.snapshot.ring.numerator === 4000,
    `ring=${JSON.stringify(ringSvc.snapshot?.ring)}`);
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
  const envExtra = { ZCODE_SESSION_DB_PATH: DIRS.profile1, ...HERMETIC_REGISTRY };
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

// 1e. Подпись действия (0.3.4): только безопасные поля state.input, канарки
// запрещённых полей не выходят в DTO. Имя модели: приоритет открытой строки,
// запасное — последний завершённый main_turn; нормализация после последнего "/"
// и без даты. Окно контекста: реестр ZCode (последнее совпадение), запасной
// ручной номер; личный конфиг провайдеров не читается.
const detailServer = await initServer({
  ZCODE_SESSION_DB_PATH: DIRS.profile1,
  ...HERMETIC_REGISTRY,
  ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: join(out, "personal-config-canary.json"),
});
// Канарка персонального конфига: строка, которой нет в снимках и ответах.
const PERSONAL_CANARY = "CANARY-PERSONAL-CONFIG";
try {
  writeFileSync(join(out, "personal-config-canary.json"), `{ "token": "${PERSONAL_CANARY}" }\n`);
} catch {}

const registryPath = join(out, "zcode-builtin-test.json");
const registry = {
  config: {
    modelConfigRules: {
      modelRules: [
        { modelMatch: ".*", config: { properties: { contextWindow: 1_000_000 } } },
        { modelMatch: ".*fallback.*", config: { properties: { contextWindow: 250_000 } } },
        { modelMatch: ".*synth-fb-model.*", config: { properties: { contextWindow: 300_000 } } },
      ],
    },
  },
};
writeFileSync(registryPath, JSON.stringify(registry));

try {
  const dtSnap = await detailServer.getBoard(DT, "detail-DT");
  const detailOf = (labelKey) =>
    dtSnap.snapshot?.events.find((event) => event.kind === "toolCall" && event.labelKey === labelKey)?.detail;
  check("detail-bash-description", detailOf("tool.bash") === "Run the whole test suite",
    `detail=${String(detailOf("tool.bash"))}`);
  check("detail-read-last-two-path", detailOf("tool.file-read") === "tests/session.test.ts",
    `detail=${String(detailOf("tool.file-read"))}`);
  check("detail-write-path", detailOf("tool.file-write") === "src/index.ts",
    `detail=${String(detailOf("tool.file-write"))}`);
  check("detail-edit-path-fallback", detailOf("tool.file-edit") === "docs/readme.md",
    `detail=${String(detailOf("tool.file-edit"))}`);
  check("detail-webfetch-host-only", detailOf("tool.web-fetch") === "example.com",
    `detail=${String(detailOf("tool.web-fetch"))}`);
  // 0.3.7: hostOf из апстрима. Двусмысленный адрес — только схема; hostless —
  // своя схема; логин/пароль/путь/запрос не попадают в подпись.
  const fetchDetails = (dtSnap.snapshot?.events ?? [])
    .filter((event) => event.kind === "toolCall" && event.labelKey === "tool.web-fetch")
    .map((event) => event.detail);
  check("detail-webfetch-hostof-values",
    fetchDetails.includes("example.com") && fetchDetails.includes("https")
      && fetchDetails.includes("mailto") && fetchDetails.includes("data"),
    `details=${JSON.stringify(fetchDetails)}`);
  check("detail-webfetch-hostof-no-leak",
    !fetchDetails.some((detail) => detail != null
      && (detail.includes("hunter2") || detail.includes("secret.internal")
        || detail.includes("host.example") || detail.includes("example.com:/"))),
    `details=${JSON.stringify(fetchDetails)}`);
  check("detail-agent-description", detailOf("tool.agent") === "Review the diff",
    `detail=${String(detailOf("tool.agent"))}`);
  check("detail-skill-name", detailOf("tool.skill") === "teach",
    `detail=${String(detailOf("tool.skill"))}`);
  check("detail-grep-null", detailOf("tool.file-search") === undefined,
    `detail=${String(detailOf("tool.file-search"))}`);
  check("detail-websearch-null", detailOf("tool.web-search") === undefined,
    `detail=${String(detailOf("tool.web-search"))}`);
  const longDetails = (dtSnap.snapshot?.events ?? [])
    .filter((event) => event.kind === "toolCall" && event.labelKey === "tool.bash" && (event.detail?.length ?? 0) >= 120)
    .map((event) => event.detail);
  check("detail-long-cleaned",
    longDetails.length === 1 && longDetails[0]?.length === 120 && longDetails[0]?.endsWith("…") === true
      && !longDetails[0]?.includes("\n") && !longDetails[0]?.includes("\u0007"),
    `details=${JSON.stringify(longDetails.map((d) => d?.length))}`);
  const dtText = JSON.stringify(dtSnap.snapshot);
  check("detail-no-raw-args",
    !dtText.includes("CANARY-PROMPT-TEXT") && !dtText.includes("CANARY-TOOL-ARGUMENTS")
      && !dtText.includes("CANARY-TOOL-OUTPUT") && !dtText.includes("command") && !dtText.includes("pattern"),
    "сырые аргументы/команды/шаблоны/output не входят в DTO");
  check("detail-model-name-open-row", dtSnap.snapshot?.modelName === "synth-open-model",
    `modelName=${String(dtSnap.snapshot?.modelName)}`);

  const fbSnap = await detailServer.getBoard(FB, "detail-FB");
  check("detail-model-name-fallback-normalized",
    fbSnap.snapshot?.modelName === "synth-fb-model",
    `modelName=${String(fbSnap.snapshot?.modelName)}`);
  const f4Name = (await detailServer.getBoard(manifest.sessions.F4, "detail-F4")).snapshot?.modelName;
  check("detail-model-name-absent-null", f4Name === undefined || f4Name === null,
    `modelName=${String(f4Name)}`);
  check("detail-personal-config-not-read", !JSON.stringify([dtSnap.snapshot, fbSnap.snapshot]).includes(PERSONAL_CANARY),
    "личный конфиг провайдеров не попал в снимок");

  // Окно по реестру: последнее совпадение; у DT — synth-fallback-model → 250000,
  // у FB — synth-fb-model → 300000 (оба правила идут после «.*»).
  const registryServer = await initServer({
    ZCODE_SESSION_DB_PATH: DIRS.profile1,
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: registryPath,
    ZCODE_LOT_MAP_CONTEXT_WINDOW: "200000",
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: join(out, "personal-config-canary.json"),
  });
  try {
    const regDt = await registryServer.getBoard(DT, "registry-DT");
    check("registry-window-last-match-A",
      regDt.snapshot?.ring?.status === "measured" && regDt.snapshot.ring.numerator === 5000
        && regDt.snapshot.ring.denominator === 250_000,
      `ring=${JSON.stringify(regDt.snapshot?.ring)}`);
    const regFb = await registryServer.getBoard(FB, "registry-FB");
    check("registry-window-last-match-B",
      regFb.snapshot?.ring?.status === "measured" && regFb.snapshot.ring.numerator === 7000
        && regFb.snapshot.ring.denominator === 300_000,
      `ring=${JSON.stringify(regFb.snapshot?.ring)}`);
    check("registry-not-in-snapshot",
      !JSON.stringify([regDt.snapshot, regFb.snapshot]).includes("zcode-builtin-test")
        && !JSON.stringify([regDt.snapshot, regFb.snapshot]).includes(PERSONAL_CANARY),
      "путь реестра и личный конфиг не попадают в снимок");
    // Знаменатель меняется вместе с model_id завершённой строки (та же сессия).
    const switchWriter = new DatabaseSync(DIRS.profile1);
    switchWriter.prepare("UPDATE model_usage SET model_id = ? WHERE id = ?")
      .run("provider/synth-fb-model-switch", "mu-dt-done");
    switchWriter.close();
    const switched = await registryServer.getBoard(DT, "registry-DT-switched");
    check("registry-window-follows-model",
      switched.snapshot?.ring?.status === "measured" && switched.snapshot.ring.denominator === 300_000,
      `ring=${JSON.stringify(switched.snapshot?.ring)}`);
    const switchBack = new DatabaseSync(DIRS.profile1);
    switchBack.prepare("UPDATE model_usage SET model_id = ? WHERE id = ?").run("synth-fallback-model", "mu-dt-done");
    switchBack.close();
  } finally {
    await closeServer(registryServer);
  }

  // Невалидный regex пропускаем; битый JSON и отсутствие файла — fallback на
  // ручное число настройки.
  const badRegexRegistry = join(out, "zcode-builtin-bad-regex.json");
  writeFileSync(badRegexRegistry, JSON.stringify({
    config: { modelConfigRules: { modelRules: [
      { modelMatch: "[", config: { properties: { contextWindow: 123 } } },
      { modelMatch: ".*fallback.*", config: { properties: { contextWindow: 250_000 } } },
    ] } },
  }));
  const brokenRegistry = join(out, "zcode-builtin-broken.json");
  writeFileSync(brokenRegistry, "{ not json");
  for (const [label, path] of [["bad-regex", badRegexRegistry], ["broken-json", brokenRegistry], ["missing-file", join(out, "no-such-registry.json")]]) {
    const server = await initServer({
      ZCODE_SESSION_DB_PATH: DIRS.profile1,
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: path,
      ZCODE_LOT_MAP_CONTEXT_WINDOW: "200000",
    });
    try {
      const snap = await server.getBoard(DT, `registry-${label}`);
      // Невалидный regex пропускается — работает следующее годное правило;
      // битый/отсутствующий файл — fallback на ручное число настройки.
      const expectedDenominator = label === "bad-regex" ? 250_000 : 200_000;
      check(`registry-${label}-fallback`,
        snap.snapshot?.ring?.status === "measured" && snap.snapshot.ring.denominator === expectedDenominator,
        `ring=${JSON.stringify(snap.snapshot?.ring)}, ожидание D=${String(expectedDenominator)}`);
    } finally {
      await closeServer(server);
    }
  }
} finally {
  await closeServer(detailServer);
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

// 2b. Авто-режим (0.3.4): пустая настройка — кандидат
// <home>\.zcode\cli\db\db.sqlite, но он принимается только с доказательством
// принадлежности. Дом подменяем временным каталогом без файла: авто не находит
// подтверждённую базу → profile-unavailable с нулём событий (не деградация).
// Реальная база профиля не читается — запуск герметичен.
const autoHomeEmpty = join(out, "auto-home-empty");
mkdirSync(join(autoHomeEmpty, ".zcode", "cli", "db"), { recursive: true });
const unconf = await initServer({
  ZCODE_SESSION_DB_PATH: "",
  ZCODE_SESSION_DB: "",
  USERPROFILE: autoHomeEmpty,
  HOME: autoHomeEmpty,
});
try {
  const snap = await unconf.getBoard(A, "unconfirmed");
  check("profile-gate-unconfirmed",
    snap.snapshot?.bind?.status === "failed" && snap.snapshot?.bind?.failReason === "profile-unavailable"
      && snap.snapshot?.mode === "unbound" && snap.snapshot?.events.length === 0 && snap.snapshot?.degrade === undefined,
    "авто без файла кандидата → profile-unavailable, без деградации");
  const second = await unconf.getBoard("sess-g4-unknown-synth", "unconfirmed-second");
  check("profile-gate-stable", second.snapshot?.bind?.failReason === "profile-unavailable" && second.snapshot?.events.length === 0,
    "тот же отказ на повторном вызове — БД не искалась и не кэшировалась");
} finally {
  await closeServer(unconf);
}

// 2c. Автодетект sessionDbPath (0.3.4): кандидат принимается только когда
// session_id привязки найден в таблице session самого кандидата; явный путь
// имеет приоритет; "off" — явный отказ. Все авто-запуски изолированы временным
// домом (USERPROFILE/HOME), реальная база профиля не читается.
const autoHome = join(out, "auto-home");
const autoDbDir = join(autoHome, ".zcode", "cli", "db");
mkdirSync(autoDbDir, { recursive: true });
const autoCandidate = join(autoDbDir, "db.sqlite");
copyDbWithSidecars(DIRS.profile1, autoCandidate);
const autoEnv = { USERPROFILE: autoHome, HOME: autoHome };

const auto = await initServer({ ZCODE_SESSION_DB_PATH: "", ZCODE_SESSION_DB: "", ...autoEnv });
// Явный путь на ту же копию: эталон для (а) — мутации ранних проверок (живой
// writer) не должны влиять на сравнение.
const autoExplicit = await initServer({ ZCODE_SESSION_DB_PATH: autoCandidate, ZCODE_SESSION_DB: "", ...autoEnv });
try {
  // (а) авто, сессия есть → снимок равен снимку с явным путём.
  const autoA = await auto.getBoard(A, "auto-A");
  const explicitA = await autoExplicit.getBoard(A, "auto-explicit-A");
  check("auto-session-found",
    autoA.snapshot?.bind?.status === "ok" && autoA.snapshot?.availability === "ok"
      && autoA.snapshot?.epoch === epochOf(A)
      && multiset(autoA.snapshot?.events ?? []) === multiset(explicitA.snapshot?.events ?? []),
    `авто: событий=${autoA.snapshot?.events.length}, epoch=${autoA.snapshot?.epoch}`);

  // (ж) SHA-256 кандидата не меняется от ряда чтений.
  const shaBefore = sha256File(autoCandidate);
  for (let i = 0; i < 4; i += 1) await auto.getBoard(A, `auto-sha-${i}`);
  const shaAfter = sha256File(autoCandidate);
  check("auto-candidate-unchanged", shaBefore === shaAfter, `sha256 ${shaBefore.slice(0, 12)}…`);

  // (б) авто, сессии нет в кандидате → profile-unavailable, ноль событий, станции unknown.
  const autoD = await auto.getBoard(D, "auto-D");
  check("auto-session-missing",
    autoD.snapshot?.bind?.status === "failed" && autoD.snapshot?.bind?.failReason === "profile-unavailable"
      && autoD.snapshot?.events.length === 0 && autoD.snapshot?.degrade === undefined
      && autoD.snapshot?.stations.every((s) => s.status === "unknown"),
    "нет сессии в кандидате → profile-unavailable, станции unknown");

  // (е) соседняя база-канарейка с другим содержимым не подмешивается.
  const canaryDb = join(autoDbDir, "other.sqlite");
  copyDbWithSidecars(DIRS.profile1, canaryDb);
  const canaryWriter = new DatabaseSync(canaryDb);
  canaryWriter.prepare("INSERT INTO tool_usage (id, session_id, turn_id, tool_call_id, tool_name, approval_status, status, started_at, completed_at, duration_ms, cancelled_by_user) VALUES (?,?,NULL,?,?,?,?,?,?,?,0)")
    .run(`tu-auto-canary-${Date.now()}`, A, `auto-canary-${Date.now()}`, "canary-other-db", "allowed", "done", Date.now(), Date.now(), 1);
  canaryWriter.close();
  const autoA2 = await auto.getBoard(A, "auto-A-canary");
  check("auto-neighbour-not-read",
    multiset(autoA2.snapshot?.events ?? []) === multiset(autoA.snapshot?.events ?? []),
    "содержимое соседней базы не попало в снимок");
  // Положительный контроль: канарейка видна при явном пути — значит она не пуста.
  const canaryDirect = await initServer({ ZCODE_SESSION_DB_PATH: canaryDb, ZCODE_SESSION_DB: "", ...autoEnv });
  try {
    const canarySnap = await canaryDirect.getBoard(A, "canary-direct");
    check("auto-neighbour-canary-control",
      (canarySnap.snapshot?.events ?? []).length === explicitA.snapshot.events.length + 1,
      `канарейка рядом видна при явном пути: ${canarySnap.snapshot?.events.length} событий`);
  } finally {
    await closeServer(canaryDirect);
  }
} finally {
  await closeServer(auto);
  await closeServer(autoExplicit);
}

// (в) авто, файла кандидата нет.
const noFile = await initServer({
  ZCODE_SESSION_DB_PATH: "", ZCODE_SESSION_DB: "", USERPROFILE: autoHomeEmpty, HOME: autoHomeEmpty,
});
try {
  const snap = await noFile.getBoard(A, "auto-no-file");
  check("auto-no-file",
    snap.snapshot?.bind?.failReason === "profile-unavailable" && snap.snapshot?.events.length === 0,
    "файла нет → profile-unavailable");
} finally {
  await closeServer(noFile);
}

// (г) файл есть, но не база или схема чужая → profile-unavailable без исключения.
const garbageHome = join(out, "auto-home-garbage");
mkdirSync(join(garbageHome, ".zcode", "cli", "db"), { recursive: true });
writeFileSync(join(garbageHome, ".zcode", "cli", "db", "db.sqlite"), "not a database\n");
const garbage = await initServer({
  ZCODE_SESSION_DB_PATH: "", ZCODE_SESSION_DB: "", USERPROFILE: garbageHome, HOME: garbageHome,
});
try {
  const snap = await garbage.getBoard(A, "auto-garbage");
  check("auto-not-a-db",
    snap.snapshot?.bind?.failReason === "profile-unavailable" && snap.snapshot?.events.length === 0 && snap.error === null,
    "файл не база → profile-unavailable, процесс отвечает");
} finally {
  await closeServer(garbage);
}

const incHome = join(out, "auto-home-incompatible");
mkdirSync(join(incHome, ".zcode", "cli", "db"), { recursive: true });
copyDbWithSidecars(DIRS.incompatible, join(incHome, ".zcode", "cli", "db", "db.sqlite"));
const incompatibleAuto = await initServer({
  ZCODE_SESSION_DB_PATH: "", ZCODE_SESSION_DB: "", USERPROFILE: incHome, HOME: incHome,
});
try {
  const snap = await incompatibleAuto.getBoard(A, "auto-incompatible");
  check("auto-foreign-schema",
    snap.snapshot?.bind?.failReason === "profile-unavailable" && snap.snapshot?.events.length === 0 && snap.error === null,
    "схема чужая → profile-unavailable, без исключения");
} finally {
  await closeServer(incompatibleAuto);
}

// (д) off — явный отказ даже при существующем кандидате с сессией; регистр и
// крайние пробелы не важны.
for (const [label, value] of [["off", "off"], ["off-upper", "OFF"], ["off-spaced", "  Off  "]]) {
  const off = await initServer({ ZCODE_SESSION_DB_PATH: value, ZCODE_SESSION_DB: "", ...autoEnv });
  try {
    const snap = await off.getBoard(A, `auto-off-${label}`);
    check(`auto-off-${label}`,
      snap.snapshot?.bind?.failReason === "profile-unavailable" && snap.snapshot?.events.length === 0,
      `sessionDbPath="${value}" → profile-unavailable`);
  } finally {
    await closeServer(off);
  }
}

// (з) явный путь при существующем кандидате: читается явный (профиль 2), а не
// кандидат (профиль 1).
const explicit = await initServer({ ZCODE_SESSION_DB_PATH: DIRS.profile2, ZCODE_SESSION_DB: "", ...autoEnv });
try {
  const dSnap = await explicit.getBoard(D, "explicit-over-candidate");
  check("explicit-path-over-candidate",
    multiset(dSnap.snapshot?.events ?? []) === EXPECTED_D && dSnap.snapshot?.epoch === epochOf(D),
    "явный путь читается, кандидат игнорируется");
  const aSnap = await explicit.getBoard(A, "explicit-over-candidate-a");
  check("explicit-path-isolation",
    aSnap.snapshot?.bind?.status === "waiting" && aSnap.snapshot.events.length === 0,
    "сессия кандидата не подмешивается при явном пути");
} finally {
  await closeServer(explicit);
}

// 2d. Серверная вставка атрибута motion (0.3.4): настройка попадает в первый
// тег <html> отданного ресурса ui://lot-map/panel.html. Стенд вставляет атрибут
// сам, поэтому здесь — независимая проверка сервера; без настройки страница
// побайтово равна файлу кандидата.
const panelPath = join(dirname(serverPath), "..", "ui", "panel.html");
const panelBytes = existsSync(panelPath) ? readFileSync(panelPath) : null;
const readPanelResource = async (envExtra) => {
  const server = await initServer(envExtra);
  try {
    const response = await server.request("resources/read", { uri: "ui://lot-map/panel.html" });
    const entry = response.result?.contents?.[0];
    return { text: typeof entry?.text === "string" ? entry.text : null, error: response.error ?? null };
  } finally {
    await closeServer(server);
  }
};
// Подстроку data-lot-map-motion уже содержат CSS-правила страницы и бандл,
// поэтому проверяем первый тег <html> — единственное место, куда сервер
// вставляет атрибут.
const htmlTagOf = (text) => {
  const at = text.indexOf("<html");
  if (at === -1) return null;
  return text.slice(at, text.indexOf(">", at) + 1);
};
const occurrences = (text, needle) => text.split(needle).length - 1;

for (const mode of ["always", "reduce"]) {
  const served = await readPanelResource({ ZCODE_LOT_MAP_MOTION: mode });
  const tag = served.text === null ? null : htmlTagOf(served.text);
  check(`motion-attr-${mode}`,
    served.error === null && tag !== null
      && occurrences(tag, `data-lot-map-motion="${mode}"`) === 1
      && occurrences(tag, "data-lot-map-motion") === 1,
    `тег <html>: ${String(tag)}`);
}

// Булев переключатель motion (0.3.4-a7): хост подставляет "true"/"false"
// строкой; true → always, ложные значения → атрибута нет.
{
  const served = await readPanelResource({ ZCODE_LOT_MAP_MOTION: "true" });
  const tag = served.text === null ? null : htmlTagOf(served.text);
  check("motion-attr-true",
    served.error === null && tag !== null
      && occurrences(tag, 'data-lot-map-motion="always"') === 1
      && occurrences(tag, "data-lot-map-motion") === 1,
    `тег <html>: ${String(tag)}`);
}

let falseyAbsent = panelBytes !== null;
for (const value of ["false", "0", "off"]) {
  const served = await readPanelResource({ ZCODE_LOT_MAP_MOTION: value });
  const tag = served.text === null ? null : htmlTagOf(served.text);
  const unchanged = panelBytes !== null && served.text !== null
    && Buffer.compare(Buffer.from(served.text, "utf8"), panelBytes) === 0;
  if (!(served.error === null && tag !== null && !tag.includes("data-lot-map-motion") && unchanged)) {
    falseyAbsent = false;
  }
}
check("motion-attr-falsey-absent", falseyAbsent,
  "false/0/off → атрибута нет, страница побайтово равна файлу кандидата");

for (const [label, value] of [["empty", ""], ["spaces", "   "], ["force", "force"], ["upper", "Always!"]]) {
  const served = await readPanelResource({ ZCODE_LOT_MAP_MOTION: value });
  const tag = served.text === null ? null : htmlTagOf(served.text);
  const unchanged = panelBytes !== null && served.text !== null
    && Buffer.compare(Buffer.from(served.text, "utf8"), panelBytes) === 0;
  check(`motion-attr-${label}-absent`,
    served.error === null && tag !== null && !tag.includes("data-lot-map-motion") && unchanged,
    `тег <html>: ${String(tag)}, страница равна файлу кандидата: ${String(unchanged)}`);
}

// «Переменная не задана» — отдельный случай: окружение без ключа вообще.
{
  const saved = process.env.ZCODE_LOT_MAP_MOTION;
  delete process.env.ZCODE_LOT_MAP_MOTION;
  let served;
  try {
    served = await readPanelResource({});
  } finally {
    if (saved === undefined) delete process.env.ZCODE_LOT_MAP_MOTION;
    else process.env.ZCODE_LOT_MAP_MOTION = saved;
  }
  const tag = served.text === null ? null : htmlTagOf(served.text);
  const unchanged = panelBytes !== null && served.text !== null
    && Buffer.compare(Buffer.from(served.text, "utf8"), panelBytes) === 0;
  check("motion-attr-unset-absent",
    served.error === null && tag !== null && !tag.includes("data-lot-map-motion") && unchanged,
    `тег <html>: ${String(tag)}, страница равна файлу кандидата: ${String(unchanged)}`);
}

// Подпись под картой (0.3.4-a7): нормативное «наблюдаемое», без опечатки.
// Бандл собран esbuild с charset ascii: кириллица в JS-строках экранирована
// как \uXXXX, поэтому сначала раскрываем escape-последовательности — иначе
// буквальной подстроки в файле нет и проверять нечего.
{
  const served = await readPanelResource({});
  const text = (served.text ?? "").replace(
    /\\u([0-9a-fA-F]{4})/g,
    (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)),
  );
  check("caption-spelling",
    served.error === null
      && text.includes("подсветка — наблюдаемое событие")
      && !text.includes("наблюдённое"),
    `подпись найдена: ${String(text.includes("подсветка — наблюдаемое событие"))}`);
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

// 6b. Каталог без прав на запись: sidecar WAL/SHM создать нельзя → деградация.
// Windows — прежний отказ через icacls (запрет записи Everyone на каталог с
// наследованием и на файл БД). POSIX — снятие бита записи с каталога и файла
// через chmod. Восстановление режима — в finally до проверки listDir и rmSync,
// иначе харнесс не сможет ни прочитать каталог, ни удалить файл.
// Под root (например, в контейнере) chmod не мешает записи: ядро игнорирует
// биты прав для root, поэтому ожидаемая деградация может не наступить. Это
// ограничение окружения, а не ослабление проверки — для POSIX-прогона нужен
// непривилегированный пользователь.
const POSIX_WRITE_BITS = 0o222;
const roDir = DIRS.walRoDir;
const roDb = join(roDir, "db.sqlite");
const listDir = () => readdirSync(roDir).sort().join(",");
const filesBefore = listDir();
let restoredModes = null;
const denyWrite = () => {
  if (process.platform === "win32") {
    execSync(`icacls "${roDir}" /deny "*S-1-5-32-545:(OI)(CI)(W)"`, { stdio: "pipe" });
    execSync(`icacls "${roDb}" /deny "*S-1-5-32-545:(W)"`, { stdio: "pipe" });
    return;
  }
  const dirMode = statSync(roDir).mode;
  const fileMode = statSync(roDb).mode;
  restoredModes = [
    [roDir, dirMode],
    [roDb, fileMode],
  ];
  chmodSync(roDir, dirMode & ~POSIX_WRITE_BITS);
  chmodSync(roDb, fileMode & ~POSIX_WRITE_BITS);
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    console.log("WARN wal-ro-dir: POSIX-проверка запущена под root — chmod не ограничивает запись, деградация может не наступить");
  }
};
const restoreWrite = () => {
  if (process.platform === "win32") {
    execSync(`icacls "${roDir}" /remove:d "*S-1-5-32-545"`, { stdio: "pipe" });
    execSync(`icacls "${roDb}" /remove:d "*S-1-5-32-545"`, { stdio: "pipe" });
    return;
  }
  if (restoredModes !== null) {
    for (const [path, mode] of restoredModes) chmodSync(path, mode);
    restoredModes = null;
  }
};
let walRoSnapshot = null;
try {
  denyWrite();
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
  restoreWrite();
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
// Сканер меток общий (scanMarkers/canaryHit выше).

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

// 9e. stderr: каждый процесс сканируется тем же сканером, что и раньше; байты —
// сумма длин реальных буферов, без байтов-разделителей; пустой stderr допустим.
// Содержимое потока не печатаем: только число процессов, байты и результат скана.
await runStderrCaptureControl();
const stderrHits = stderrCases.flatMap((capture) => canaryHit(capture.text()));
const stderrBytes = stderrCases.reduce((total, capture) => total + capture.bytes(), 0);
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

// 9g. Изоляция всех дочерних серверов: каждый получил дом внутри QA-каталога
// (свежий изолированный либо намеренно пустой профиль авто-кейсов), а не профиль
// запуска. Пустой изолированный профиль для штатного fallback остаётся в
// покрытии (profile-gate-unconfirmed).
check("child-homes-isolated",
  isolatedHomes.length > 0
  && isolatedHomes.every((home) => resolve(home).startsWith(resolve(out))
    && home !== process.env.HOME && home !== process.env.USERPROFILE),
  `профилей создано: ${isolatedHomes.length}`);
}

// --- изолированные контрольные сценарии (§1.3, §2.2) ---
if (controlMode === "stderr-capture") {
  await runStderrCaptureControl();
} else if (controlMode === "child-env") {
  runChildEnvControl();
}

// --- итог ---

const failed = results.filter((r) => !r.ok);
console.log(`\nG4 synthetic checks: ${results.length - failed.length}/${results.length} PASS${failed.length > 0 ? `, FAIL=${failed.length}` : ""}`);
if (failed.length > 0) {
  console.log("FAILED:", failed.map((r) => r.id).join(", "));
  process.exit(1);
}
