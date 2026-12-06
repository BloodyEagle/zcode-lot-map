#!/usr/bin/env node
// G2-харнесс (этап 2): сырой JSON-RPC поверх stdio к собранному board-server.mjs.
// Эмулирует wire хоста 4.0.0: initialize, tools/list, tools/call с _meta
// (обе формы session_id, конфликт, отсутствие, неверный тип, remote, scope).
// Запуск: node scripts/g2-binding-harness.mjs (после npm run build).
// G6: node scripts/g2-binding-harness.mjs db=<абс-путь к profile1/db.sqlite фикстур>
// — позитивные случаи против БД фикстур (сессии HA/HB из g4-synth-db).
// Выход 0 — все проверки прошли; 1 — есть FAIL.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_SERVER_PATH = join(root, "plugins", "lot-map", "server", "board-server.mjs");

const SESSION_A = "sess-chat-AAA-111";
const SESSION_B = "sess-chat-BBB-222";
const REQUEST_CONTEXT_KEY = "com.zcode/request-context";

function epochOf(sessionId) {
  return `s-${createHash("sha256").update(sessionId, "utf8").digest("hex").slice(0, 8)}`;
}

const results = [];
function check(id, ok, detail) {
  results.push({ id, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${id}${detail ? ` — ${detail}` : ""}`);
}

// --- транспорт ---

// G6: сервер этапа 3+ гейтится профилем — после успешной привязки он читает
// БД из окружения. Аргумент db=<путь к синтетической БД> передаёт путь
// серверу через ZCODE_SESSION_DB_PATH (позитивные случаи получают привязку и
// события из фикстур g4-synth-db: сессии HA/HB). Без db= позитивные случаи
// отвечают unbound profile-unavailable — это ожидаемо, не дефект сервера.
const dbPath = process.argv.slice(2).find((a) => a.startsWith("db="))?.slice(3);
// server= — явный путь проверяемого бандла (QA-прогоны на сверенном кандидате);
// без него — plugins/lot-map/server/board-server.mjs.
const serverArg = process.argv.slice(2).find((a) => a.startsWith("server="))?.slice(7);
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

// Ожидаемая версия сервера — version из манифеста проверяемого пакета
// (.zcode-plugin/plugin.json рядом с server/board-server.mjs). Харнесс не
// захардкивает версию, поэтому один и тот же прогон пригоден для любого
// кандидата (универсальная версия 0.3.6). Отсутствие манифеста — явный отказ,
// как и при ошибке пути server=.
const pluginRoot = dirname(dirname(serverPath));
const manifestPath = join(pluginRoot, ".zcode-plugin", "plugin.json");
if (!existsSync(manifestPath)) {
  console.error(`plugin manifest not found: ${manifestPath}`);
  process.exit(1);
}
const expectedServerVersion = JSON.parse(readFileSync(manifestPath, "utf8")).version;

// 0.3.4: пустая настройка sessionDbPath — авто-режим, и без db= дочерний
// сервер иначе взял бы кандидата из реального дома (на этой машине рабочий
// профиль в том же аккаунте Windows). Дом всегда подменяем несуществующим путём
// (каталог не создаётся): реальная база профиля не читается, запуск герметичен.
const noHome = join(tmpdir(), "lot-map-g2-no-home");
const child = spawn(process.execPath, [serverPath], {
  stdio: ["pipe", "pipe", "pipe"],
  env: {
    ...process.env,
    USERPROFILE: noHome,
    HOME: noHome,
    ...(dbPath === undefined ? {} : { ZCODE_SESSION_DB_PATH: dbPath }),
  },
});
let stderrText = "";
child.stderr.on("data", (chunk) => {
  stderrText += chunk.toString("utf8");
});

const pending = new Map();
const serverInitiated = [];
let buffer = "";
let nextId = 1;

child.stdout.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  for (;;) {
    const nl = buffer.indexOf("\n");
    if (nl < 0) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line.length === 0) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      check("wire-json", false, "server emitted a non-JSON line");
      continue;
    }
    if (message.id !== undefined && pending.has(message.id)) {
      pending.get(message.id)(message);
    } else {
      serverInitiated.push(message);
    }
  }
});

function send(message) {
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

function request(method, params, timeoutMs = 10000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout waiting for ${method}`));
    }, timeoutMs);
    pending.set(id, (message) => {
      clearTimeout(timer);
      pending.delete(id);
      resolve(message);
    });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- сессия ---

try {
  await sleep(300); // старт процесса
  const initResult = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "g2-binding-harness", version: "0.1.0" },
  });
  check(
    "h-init",
    initResult.result?.serverInfo?.name === "lot-map" && initResult.result?.serverInfo?.version === expectedServerVersion,
    `serverInfo=${JSON.stringify(initResult.result?.serverInfo)}`,
  );
  const caps = initResult.result?.capabilities ?? {};
  check(
    "h-capabilities",
    typeof caps.tools === "object" && typeof caps.resources === "object" && caps.resources?.subscribe !== true,
    `capabilities=${JSON.stringify(caps)}`,
  );
  send({ jsonrpc: "2.0", method: "notifications/initialized" });

  const toolsResult = await request("tools/list", {});
  const tools = toolsResult.result?.tools ?? [];
  const board = tools.find((tool) => tool.name === "get_board");
  check("h-one-tool", tools.length === 1 && board !== undefined, `tools=${tools.map((t) => t.name).join(",")}`);
  const visibility = board?._meta?.ui?.visibility;
  check(
    "h-visibility-app-only",
    JSON.stringify(visibility) === JSON.stringify(["app"]),
    `visibility=${JSON.stringify(visibility)} (default ["model","app"] недопустим)`,
  );
  check(
    "h-resource-uri",
    board?._meta?.ui?.resourceUri === "ui://lot-map/panel.html",
    `resourceUri=${JSON.stringify(board?._meta?.ui?.resourceUri)}`,
  );
  const schemaText = JSON.stringify(board?.inputSchema ?? {});
  check("h-no-session-arg", !schemaText.includes("sessionId"), "inputSchema не объявляет sessionId");

  async function callGetBoard(meta, args) {
    const params = { name: "get_board", arguments: args ?? {} };
    if (meta !== undefined) params._meta = meta;
    const response = await request("tools/call", params);
    const snap = response.result?.structuredContent;
    return { response, snap, responseText: JSON.stringify(response) };
  }

  function expectUnbound(snap, failReason, caseId) {
    const ok =
      snap?.schemaVersion === 1 &&
      snap?.mode === "unbound" &&
      snap?.bind?.status === "failed" &&
      snap?.bind?.failReason === failReason &&
      Array.isArray(snap?.events) &&
      snap.events.length === 0 &&
      snap?.epoch === "unbound";
    check(caseId, ok, `mode=${snap?.mode} bind=${JSON.stringify(snap?.bind)} epoch=${snap?.epoch}`);
  }

  // Отсутствие _meta и сломанная оболочка.
  {
    const { snap } = await callGetBoard(undefined);
    expectUnbound(snap, "no-call-metadata", "c-no-meta");
  }
  {
    // Непустая оболочка без полей: SDK отклоняет не-объектный _meta до обработчика
    // (протокольная валидация), поэтому реалистичный негатив — пустой объект.
    const { snap } = await callGetBoard({});
    expectUnbound(snap, "no-call-metadata", "c-meta-empty-object");
  }

  // Обе формы + runtime_scope:"main" — единственный успешный случай
  // (проверенный хост 4.0.0.10870 всегда кладёт scope).
  {
    const meta = {
      session_id: SESSION_A,
      [REQUEST_CONTEXT_KEY]: { session_id: SESSION_A },
      runtime_scope: "main",
    };
    const { snap, responseText } = await callGetBoard(meta);
    const ok =
      snap?.mode === "current" &&
      snap?.bind?.status === "ok" &&
      snap?.bind?.failReason === undefined &&
      snap?.epoch === epochOf(SESSION_A) &&
      Array.isArray(snap?.events) &&
      snap.events.length === 4 &&
      Array.isArray(snap?.stations) &&
      snap.stations.length === 10;
    check("c-both-equal", ok, `mode=${snap?.mode} epoch=${snap?.epoch} expected=${epochOf(SESSION_A)}`);
    check("c-no-raw-id", !responseText.includes(SESSION_A), "сырой ID не появился в ответе");
  }

  // Ровно одна форма — неизвестная оболочка хоста.
  {
    const { snap } = await callGetBoard({ session_id: SESSION_A });
    expectUnbound(snap, "unsupported-host", "c-top-only");
  }
  {
    const { snap } = await callGetBoard({ [REQUEST_CONTEXT_KEY]: { session_id: SESSION_A } });
    expectUnbound(snap, "unsupported-host", "c-ctx-only");
  }

  // Конфликт копий одного ID.
  {
    const meta = { session_id: SESSION_A, [REQUEST_CONTEXT_KEY]: { session_id: SESSION_B } };
    const { snap } = await callGetBoard(meta);
    expectUnbound(snap, "conflicting-metadata", "c-conflict");
  }

  // Неверные типы и пустая строка.
  {
    const meta = { session_id: 42, [REQUEST_CONTEXT_KEY]: { session_id: 42 } };
    const { snap } = await callGetBoard(meta);
    expectUnbound(snap, "invalid-metadata-type", "c-number-type");
  }
  {
    const meta = { session_id: "", [REQUEST_CONTEXT_KEY]: { session_id: "" } };
    const { snap } = await callGetBoard(meta);
    expectUnbound(snap, "invalid-metadata-type", "c-empty-string");
  }

  // runtime_scope: известный маршрут, отклонения и отсутствие поля.
  {
    const meta = {
      session_id: SESSION_A,
      [REQUEST_CONTEXT_KEY]: { session_id: SESSION_A },
      runtime_scope: "main",
    };
    const { snap } = await callGetBoard(meta);
    check("c-scope-main-ok", snap?.mode === "current" && snap?.epoch === epochOf(SESSION_A), `epoch=${snap?.epoch}`);
  }
  {
    // Отсутствующий runtime_scope — неизвестная версия хоста (уточнение приёмки).
    const meta = { session_id: SESSION_A, [REQUEST_CONTEXT_KEY]: { session_id: SESSION_A } };
    const { snap } = await callGetBoard(meta);
    expectUnbound(snap, "unsupported-host", "c-scope-missing");
  }
  {
    const meta = {
      session_id: SESSION_A,
      [REQUEST_CONTEXT_KEY]: { session_id: SESSION_A },
      runtime_scope: "subagent",
    };
    const { snap } = await callGetBoard(meta);
    expectUnbound(snap, "unsupported-host", "c-scope-other");
  }
  {
    const meta = {
      session_id: SESSION_A,
      [REQUEST_CONTEXT_KEY]: { session_id: SESSION_A },
      runtime_scope: 1,
    };
    const { snap } = await callGetBoard(meta);
    expectUnbound(snap, "invalid-metadata-type", "c-scope-type");
  }

  // remote-вызов не является локальным чатом.
  {
    const meta = {
      session_id: SESSION_A,
      [REQUEST_CONTEXT_KEY]: { session_id: SESSION_A },
      remote_session_id: "remote-xyz-9",
    };
    const { snap, responseText } = await callGetBoard(meta);
    expectUnbound(snap, "not-local", "c-remote");
    check("c-remote-no-echo", !responseText.includes("remote-xyz-9"), "remote ID не появился в ответе");
  }

  // Посторонний ID в аргументах не участвует в привязке.
  {
    const { snap } = await callGetBoard(undefined, { sessionId: SESSION_B });
    expectUnbound(snap, "no-call-metadata", "c-args-without-meta");
  }
  {
    const meta = {
      session_id: SESSION_A,
      [REQUEST_CONTEXT_KEY]: { session_id: SESSION_A },
      runtime_scope: "main",
    };
    const { snap } = await callGetBoard(meta, { sessionId: SESSION_B });
    check(
      "c-args-never-win",
      snap?.mode === "current" && snap?.epoch === epochOf(SESSION_A),
      `epoch=${snap?.epoch} при arguments.sessionId=${SESSION_B}`,
    );
  }

  // Идентичность при каждом чтении: чередование чатов без кэша «последнего».
  {
    const metaA = {
      session_id: SESSION_A,
      [REQUEST_CONTEXT_KEY]: { session_id: SESSION_A },
      runtime_scope: "main",
    };
    const metaB = {
      session_id: SESSION_B,
      [REQUEST_CONTEXT_KEY]: { session_id: SESSION_B },
      runtime_scope: "main",
    };
    const first = (await callGetBoard(metaA)).snap;
    const second = (await callGetBoard(metaB)).snap;
    const third = (await callGetBoard(metaA)).snap;
    const ok =
      first?.epoch === epochOf(SESSION_A) &&
      second?.epoch === epochOf(SESSION_B) &&
      third?.epoch === epochOf(SESSION_A) &&
      epochOf(SESSION_A) !== epochOf(SESSION_B);
    check("c-alternate-no-cache", ok, `A=${first?.epoch} B=${second?.epoch} A'=${third?.epoch}`);
    const allText = JSON.stringify([first, second, third]);
    check(
      "c-alternate-no-raw-ids",
      !allText.includes(SESSION_A) && !allText.includes(SESSION_B),
      "оба сырых ID отсутствуют в снимках",
    );
  }

  // Сервер не инициирует ничего: ни запросов, ни уведомлений, ни stderr.
  await sleep(300);
  check(
    "h-server-initiated",
    serverInitiated.length === 0,
    serverInitiated.length > 0 ? JSON.stringify(serverInitiated).slice(0, 200) : "нет запросов и уведомлений от сервера",
  );
  check("h-stderr-silent", stderrText.length === 0, stderrText.length > 0 ? stderrText.slice(0, 200) : "stderr пуст");
} catch (error) {
  check("harness-completed", false, error instanceof Error ? error.message : String(error));
} finally {
  child.stdin.end();
  child.kill();
}

const failed = results.filter((item) => !item.ok);
console.log(`\nG2 harness: ${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length > 0 ? 1 : 0);
