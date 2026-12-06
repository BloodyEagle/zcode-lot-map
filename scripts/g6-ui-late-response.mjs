// Run: node scripts/g6-ui-late-response.mjs <panel.html> <sha256> <new-trace.jsonl> (Bun optional)
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

const [panelPath, expectedSha, tracePath] = process.argv.slice(2);
if (!panelPath || !/^[a-f0-9]{64}$/.test(expectedSha ?? "") || !tracePath) {
  throw new Error("Expected: <panel.html> <sha256> <new-trace.jsonl>");
}
const panel = readFileSync(panelPath);
const sha = createHash("sha256").update(panel).digest("hex");
if (sha !== expectedSha) throw new Error(`Unexpected panel SHA-256: ${sha}`);
writeFileSync(tracePath, JSON.stringify({ event: "fixture-start", sha, bytes: panel.length }) + "\n", { flag: "wx" });

const page = `<!doctype html>
<html lang="en"><meta charset="utf-8"><title>Lot-map late response regression</title>
<style>
body{margin:0;font:14px system-ui}header{padding:8px 12px}nav a{margin-right:16px}
iframe{display:block;border:0;width:100%;height:calc(100vh - 105px)}
</style>
<header><h1>Lot-map late response regression</h1><nav>
<a href="?case=a-b">Run A → B</a><a href="?case=a-b-a">Run A → B → A</a>
<a href="?case=a-b-error">Run A → B with late error</a></nav>
<p role="status" id="status">Choose a case</p></header>
<iframe id="panel" title="Lot-map panel under test"></iframe>
<script src="/host.js"></script></html>`;

function host() {
  const caseName = new URLSearchParams(location.search).get("case");
  if (!["a-b", "a-b-a", "a-b-error"].includes(caseName)) return;
  const frame = document.getElementById("panel");
  const status = document.getElementById("status");
  const run = crypto.randomUUID();
  const changes = new EventTarget();
  const requests = [];
  const receipts = new Map();
  const boardHistory = [];
  let seq = 0;
  let writes = Promise.resolve();
  let panelDocument;
  const notifyChange = () => changes.dispatchEvent(new Event("change"));

  function log(event, data = {}) {
    const row = JSON.stringify({ run, caseName, seq: ++seq, ms: Math.round(performance.now()), event, ...data });
    writes = writes.then(async () => {
      const response = await fetch("/trace", { method: "POST", body: row });
      if (!response.ok) throw new Error(`Trace HTTP ${response.status}`);
    });
  }

  const stations = "you model shell files browser network memory skills agents other".split(" ")
    .map((id) => ({ id, status: "idle", lastActivityAt: null }));
  // label — то, что продукт покажет в строке: у сообщений пользователя это
  // «новое сообщение», у toolCall без detail — подпись labelKey (0.3.4). У
  // станций с совпадающей запасной подписью повтор станции не выводится
  // (правки приёмки 0.3.4), поэтому initial-a/stale-a/b-* — такие станции.
  const event = (key, station, labelKey, second) => ({ key, station, labelKey, time: `12:00:${second}Z` });
  const initialA = event("initial-a", "memory", "station.memory", "01");
  const staleA = event("stale-a", "memory", "station.memory", "02");
  const returnedA = event("returned-a", "you", "station.you", "31");
  const freshA = event("fresh-a", "model", "station.model", "32");
  const bFile = event("b-file", "files", "tool.file-read", "11");
  const bWeb = event("b-web", "you", "station.you", "12");
  const freshB = event("fresh-b", "browser", "tool.web-fetch", "13");

  function board(chat, revision, events) {
    return {
      schemaVersion: 1, epoch: `synthetic-${chat}`, revision, mode: "current", availability: "ok",
      bind: { status: "ok" }, coverage: { eventsLimit: 200, truncatedEvents: false, windowFrom: null, windowTo: null },
      stations, ring: { status: "unknown" },
      events: events.map(({ key, station, labelKey, time }) => ({
        key, kind: "toolCall", station, labelKey, status: "done",
        startedAt: `2026-11-29T${time}`, endedAt: `2026-11-29T${time}`,
      })),
    };
  }

  function readBoard() {
    return {
      status: panelDocument.querySelector(".badge")?.innerText ?? "",
      binding: panelDocument.querySelector(".badge")?.getAttribute("title") ?? "",
      events: Array.from(panelDocument.querySelectorAll(".events .row"), (row) => row.innerText.trim().replace(/\s+/g, " ")),
    };
  }

  // Лента «новые сверху» (0.3.4): DOM-порядок — обратный хронологическому.
  // Строка: локальное время · станция · подпись · статус (времена считаем той
  // же формулой, что продукт: Date.parse + Intl локального пояса).
  const STATION_EN = {
    you: "You", model: "Model", shell: "Shell", files: "Files", browser: "Browser",
    network: "Network", memory: "Memory", skills: "Skills", agents: "Agents", other: "Other",
  };
  const localTime = new Intl.DateTimeFormat(undefined, {
    hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  // Продукт больше не дублирует станцию: у toolCall без detail подпись —
  // локализованный labelKey, и если она совпадает со станцией, строка лишь
  // «время · станция · статус» (0.3.4, правки приёмки). Здесь у всех событий
  // kind=toolCall без detail, поэтому ожидание — без лишнего слова.
  const LABEL_EN = {
    "station.you": "You", "station.model": "Model", "station.shell": "Shell", "station.files": "Files",
    "station.browser": "Browser", "station.network": "Network", "station.memory": "Memory",
    "station.skills": "Skills", "station.agents": "Agents", "station.other": "Other",
    "tool.file-read": "File read", "tool.web-fetch": "WebFetch",
  };
  const expected = (chat, revision, events) => ({
    status: "ready", binding: `epoch=synthetic-${chat} rev=${revision}`,
    events: [...events].reverse().map(({ time, labelKey, station }) => {
      const clock = localTime.format(new Date(`2026-11-29T${time}`));
      const stationLabel = STATION_EN[station] ?? station;
      const detail = LABEL_EN[labelKey] ?? "";
      return detail === "" || detail === stationLabel
        ? `${clock} ${stationLabel} done`
        : `${clock} ${stationLabel} ${detail} done`;
    }),
  });
  const matches = (actual, target) => JSON.stringify(actual) === JSON.stringify(target);

  function observeBoard() {
    const current = readBoard();
    if (!matches(current, boardHistory.at(-1))) {
      boardHistory.push(current);
      log("panel-dom", { board: current });
    }
    notifyChange();
  }

  function waitFor(read, description) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        changes.removeEventListener("change", check);
        reject(new Error(`Not verified: ${description}`));
      }, 8000);
      function check() {
        const value = read();
        if (!value) return;
        clearTimeout(timer);
        changes.removeEventListener("change", check);
        resolve(value);
      }
      changes.addEventListener("change", check);
      check();
    });
  }

  const waitForBoard = (target) => waitFor(() => matches(readBoard(), target), target.binding);
  const result = (snapshot) => ({ content: [], structuredContent: snapshot });
  const post = (message) => frame.contentWindow.postMessage({ jsonrpc: "2.0", ...message }, location.origin);
  const reply = (id, snapshot) => post({ id, result: result(snapshot) });
  const notifyBoard = (snapshot) => post({ method: "ui/notifications/tool-result", params: result(snapshot) });

  frame.addEventListener("load", () => {
    const doc = frame.contentDocument;
    if (doc?.URL !== location.origin + "/panel.html" || panelDocument) return;
    panelDocument = doc;
    log("panel-load");
    frame.contentWindow.addEventListener("message", (message) => {
      if (message.source !== window || message.origin !== location.origin) return;
      const { id, method, result: rpcResult, error, params } = message.data;
      const snapshot = rpcResult?.structuredContent ?? params?.structuredContent;
      if (!snapshot && !error) return;
      const receipt = { id, method, epoch: snapshot?.epoch, revision: snapshot?.revision,
        error: error?.message, sameDocument: frame.contentDocument === doc };
      log("panel-window-received", receipt);
      if (id !== undefined) receipts.set(id, receipt);
      notifyChange();
    }, { capture: true });
    new MutationObserver(observeBoard).observe(doc.body, { childList: true, subtree: true });
    observeBoard();
  });

  let protocolVersion;
  let settledBoard;
  window.addEventListener("message", (message) => {
    if (message.source !== frame.contentWindow || message.origin !== location.origin) return;
    const { id, method, params } = message.data;
    if (method === "ui/initialize") {
      protocolVersion = params.protocolVersion;
      post({ id, result: { protocolVersion,
        hostInfo: { name: "synthetic-lot-map-host", version: "1.0.0" },
        hostCapabilities: { serverTools: {}, experimental: { "zcode/surface": { id: "board" } } },
        hostContext: { locale: "en-US", theme: "light" } } });
    } else if (method === "tools/call" && params.name === "get_board") {
      if (settledBoard) {
        reply(id, settledBoard);
        return;
      }
      requests.push({ id });
      log("get-board-request", { id });
      notifyChange();
    }
  });

  async function checkCase() {
    status.textContent = "Running: " + caseName;
    frame.src = "/panel.html";
    await waitFor(() => panelDocument, "panel load");
    const first = await waitFor(() => requests.shift(), "initial A request");
    log("initialize", { protocolVersion });
    reply(first.id, board("A", 1, [initialA]));
    await waitForBoard(expected("A", 1, [initialA]));
    const held = await waitFor(() => requests.shift(), "A poll to hold");
    log("hold-A-reply", { id: held.id });

    const atB = expected("B", 1, [bFile, bWeb]);
    // Обе формы строки: «время · станция · статус» (3 слова) и «время ·
    // станция · подпись · статус» (4 слова, настоящая подпись WebFetch);
    // «File read» даёт пять слов — двухсловная подпись.
    const wordCounts = [...atB.events, ...expected("B", 2, [bFile, bWeb, freshB]).events]
      .map((line) => line.split(" ").length);
    if (!wordCounts.includes(3) || !wordCounts.includes(4)) {
      throw new Error(`Expected line forms missing: word counts ${JSON.stringify(wordCounts)}`);
    }
    notifyBoard(board("B", 1, [bFile, bWeb]));
    await waitForBoard(atB);
    const returnToA = caseName === "a-b-a";
    const protectedBoard = returnToA ? expected("A", 1, [returnedA]) : atB;
    if (returnToA) {
      notifyBoard(board("A", 1, [returnedA]));
      await waitForBoard(protectedBoard);
    }

    if (requests.length > 0) throw new Error("Not verified: another request arrived before release of A");
    const historyStart = boardHistory.length;
    log("post-held-A-reply", { id: held.id, displayedBefore: readBoard() });
    if (caseName === "a-b-error") {
      post({ id: held.id, error: { code: -32000, message: "synthetic stale A error" } });
    } else {
      reply(held.id, board("A", 2, [staleA]));
    }
    const receipt = await waitFor(() => receipts.get(held.id), "delivery of held reply");
    let painted = false;
    // Два цикла событий вместо двух rAF: во встроенном iframe rAF может быть
    // приостановлен, а нам достаточно дать обработчику отрисоваться.
    setTimeout(() => setTimeout(() => { painted = true; notifyChange(); }, 0), 0);
    await waitFor(() => painted, "render after held reply");
    const after = readBoard();
    log("before-fresh-reply", { id: held.id, board: after });
    if (!receipt.sameDocument || frame.contentDocument !== panelDocument) throw new Error("Not verified: panel remounted");
    if (!matches(after, protectedBoard) || boardHistory.slice(historyStart).some((entry) => !matches(entry, protectedBoard))) {
      throw new Error("Stale A reply changed the accepted board or status");
    }

    const next = await waitFor(() => requests.shift(), "fresh request after held reply");
    const chat = returnToA ? "A" : "B";
    const events = returnToA ? [returnedA, freshA] : [bFile, bWeb, freshB];
    log("post-fresh-reply", { id: next.id, chat });
    const freshBoard = board(chat, 2, events);
    reply(next.id, freshBoard);
    await waitForBoard(expected(chat, 2, events));
    settledBoard = freshBoard;
    log("fresh-reply-visible", { id: next.id, board: readBoard() });
  }

  async function finish(outcome, detail) {
    log("case-result", { outcome, detail });
    try {
      await writes;
      status.textContent = `${outcome}: ${caseName}${detail ? " — " + detail : ""}`;
    } catch (error) {
      status.textContent = "NOT VERIFIED: " + error.message;
    }
  }
  void checkCase().then(() => finish("PASS"), (error) => finish(
    error.message.startsWith("Not verified:") ? "NOT VERIFIED" : "FAIL", error.message,
  ));
}

const server = createServer(async (request, response) => {
  const path = new URL(request.url, "http://127.0.0.1").pathname;
  response.setHeader("Cache-Control", "no-store");
  if (request.method === "GET" && (path === "/" || path === "/panel.html" || path === "/host.js")) {
    response.setHeader("Content-Type", path === "/host.js" ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8");
    response.end(path === "/host.js" ? `(${host.toString()})();` : path === "/panel.html" ? panel : page);
    return;
  }
  if (request.method === "POST" && path === "/trace" && request.headers.origin === `http://127.0.0.1:${server.address().port}`) {
    try {
      let data = "";
      for await (const chunk of request) {
        data += chunk;
        if (data.length > 8192) throw new Error("Trace entry too large");
      }
      appendFileSync(tracePath, JSON.stringify(JSON.parse(data)) + "\n");
      response.writeHead(204).end();
    } catch {
      response.writeHead(400).end();
    }
    return;
  }
  response.writeHead(404).end();
});
server.listen(0, "127.0.0.1", () => console.log(`Fixture: http://127.0.0.1:${server.address().port}/ (SHA-256 ${sha})`));
