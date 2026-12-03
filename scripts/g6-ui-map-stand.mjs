// bun --install=force run scripts/g6-ui-map-stand.mjs <panel.html> <sha256> <trace.jsonl>
// Стенд графической карты: панель в iframe заданной ширины, поддельный хост,
// сценарии по ?case=. Каждое утверждение пишется в трассу JSONL как pass/fail.
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

const [panelPath, expectedSha, tracePath] = process.argv.slice(2);
if (!panelPath || !/^[a-f0-9]{64}$/.test(expectedSha ?? "") || !tracePath) {
  throw new Error("Expected: <panel.html> <sha256> <trace.jsonl>");
}
const panel = readFileSync(panelPath);
const sha = createHash("sha256").update(panel).digest("hex");
if (sha !== expectedSha) throw new Error(`Unexpected panel SHA-256: ${sha}`);
writeFileSync(tracePath, JSON.stringify({ event: "fixture-start", sha, bytes: panel.length }) + "\n", { flag: "wx" });

const page = `<!doctype html>
<html lang="ru"><meta charset="utf-8"><title>Lot-map map stand</title>
<style>
body{margin:0;font:14px system-ui}header{padding:8px 12px}
iframe{display:block;border:1px solid #888;height:calc(100vh - 45px)}
</style>
<header><strong>Lot-map map stand</strong> · <span id="status">Choose a case</span></header>
<iframe id="panel" title="Lot-map panel under test"></iframe>
<script src="/host.js"></script></html>`;

function host() {
  const params = new URLSearchParams(location.search);
  const caseName = params.get("case") ?? "";
  const theme = params.get("theme") === "dark" ? "dark" : "light";
  const locale = params.get("locale") === "en" ? "en-US" : "ru-RU";
  const frame = document.getElementById("panel");
  const status = document.getElementById("status");
  const width = Number(params.get("w") ?? "700");
  frame.style.width = `${String(width)}px`;
  const height = params.get("h");
  if (height !== null && /^\d+$/.test(height)) frame.style.height = `${height}px`;
  const runId = crypto.randomUUID();
  const changes = new EventTarget();
  const requests = [];
  let seq = 0;
  let writes = Promise.resolve();
  let panelDocument = null;
  let rpcRequests = 0;
  let rpcReplies = 0;
  let rpcErrors = 0;
  let denyNextOnce = false;
  const RPC_DENY_CANARY = "CANARY-RPC-DENY-9d41";
  const POLL_INTERVAL_MS = 2000;

  const notifyChange = () => changes.dispatchEvent(new Event("change"));
  function log(event, data = {}) {
    const row = JSON.stringify({ run: runId, caseName, seq: ++seq, ms: Math.round(performance.now()), event, ...data });
    writes = writes.then(async () => {
      const response = await fetch("/trace", { method: "POST", body: row });
      if (!response.ok) throw new Error(`Trace HTTP ${response.status}`);
    });
  }

  const STATIONS = ["you", "model", "shell", "files", "browser", "network", "memory", "skills", "agents", "other"];
  const NORMAL_STATION_STATUS = {
    you: "active", model: "active", shell: "active", files: "idle", browser: "attention",
    network: "active", memory: "idle", skills: "active", agents: "attention", other: "unknown",
  };
  const ev = (key, station, labelKey, kind, status, second) => ({
    key, kind, station, labelKey, status,
    startedAt: `2026-11-29T12:${String(second).padStart(2, "0")}:00Z`,
    endedAt: `2026-11-29T12:${String(second).padStart(2, "0")}:00Z`,
    aggregates: { durationMs: 1000 },
  });
  const stationRows = (statusById) =>
    STATIONS.map((id) => ({ id, status: statusById[id] ?? "idle", lastActivityAt: null }));

  const NORMAL_EVENTS = [
    ev("k-you", "you", "station.you", "userMessage", "done", 1),
    ev("k-model", "model", "station.model", "modelTurn", "done", 2),
    ev("k-shell", "shell", "tool.bash", "toolCall", "running", 3),
    ev("k-files", "files", "tool.file-read", "toolCall", "done", 4),
    ev("k-browser", "browser", "station.browser", "toolCall", "error", 5),
    ev("k-network", "network", "tool.web-fetch", "toolCall", "denied", 6),
    ev("k-memory", "memory", "tool.memory", "toolCall", "partial", 7),
    ev("k-skills", "skills", "tool.skill", "toolCall", "done", 8),
    ev("k-agents", "agents", "tool.agent", "toolCall", "running", 9),
    ev("k-other", "other", "station.other", "toolCall", "done", 10),
  ];

  const snap = ({ epoch, revision, availability = "ok", events, statusById = NORMAL_STATION_STATUS, degrade = undefined, ring = { status: "unknown" } }) => ({
    schemaVersion: 1, epoch, revision, mode: "current", availability,
    bind: { status: "ok" },
    ...(degrade === undefined ? {} : { degrade: { code: degrade } }),
    coverage: { eventsLimit: 500, truncatedEvents: false, windowFrom: null, windowTo: null },
    stations: stationRows(statusById),
    ring,
    events,
  });

  const doc = () => panelDocument;
  const boardState = () => {
    const node = doc();
    if (node === null) return { ready: false };
    const svg = node.querySelector(".map-svg");
    const names = [...node.querySelectorAll(".map-station .map-node-name")];
    const edgeWidths = {};
    node.querySelectorAll(".map-edge").forEach((edge) => {
      // Берём заданную толщину из инлайн-переменной: computed style во время
      // перехода был бы промежуточным.
      const raw = edge.style.getPropertyValue("--edge-w");
      edgeWidths[edge.dataset.edge] = raw === "" ? null : parseFloat(raw);
    });
    return {
      ready: true,
      map: svg !== null,
      layout: svg === null ? null : svg.classList.contains("map-svg--narrow") ? "narrow" : svg.classList.contains("map-svg--compact") ? "compact" : "wide",
      stations: node.querySelectorAll(".map-station").length,
      unknownStations: node.querySelectorAll(".map-station.st-unknown").length,
      statusTexts: [...node.querySelectorAll(".map-station .map-node-status")].map((el) => el.textContent.trim()),
      highlightStations: [...node.querySelectorAll(".map-station.is-highlight")].map((el) => el.dataset.station),
      highlightEdges: [...node.querySelectorAll(".map-edge.is-highlight")].map((el) => el.dataset.edge),
      note: node.querySelector(".state-note")?.textContent ?? null,
      badgeText: node.querySelector(".badge")?.textContent ?? null,
      badgeClass: node.querySelector(".badge")?.className ?? null,
      binding: node.querySelector(".badge")?.getAttribute("title") ?? null,
      refreshButton: node.querySelector('[data-action="refresh"]') !== null,
      rpcRequests,
      rpcReplies,
      rpcErrors,
      nowLine: node.querySelector(".now-line")?.textContent ?? null,
      workingCore: node.querySelector(".map-station[data-station='model'].is-working") !== null,
      coreName: node.querySelector(".map-core-name") !== null,
      ringArc: node.querySelectorAll(".map-ring-arc").length,
      ringArcDasharray: node.querySelector(".map-ring-arc")?.style.getPropertyValue("stroke-dasharray") ?? null,
      ringLine: [...node.querySelectorAll(".meta-line")].map((el) => el.textContent).find((text) => text.includes("Кольцо") || text.includes("Ring")) ?? null,
      pulseOut: node.querySelectorAll(".map-pulse--out").length,
      pulseBack: node.querySelectorAll(".map-pulse--back").length,
      pulseError: node.querySelectorAll(".map-pulse--error").length,
      answerRings: node.querySelectorAll(".map-answer-ring").length,
      clocks: node.querySelectorAll(".map-clock").length,
      clockPeriods: [...node.querySelectorAll(".map-clock")].map((el) => el.dataset.period),
      counts: [...node.querySelectorAll(".map-node-count")].map((el) => el.textContent),
      alerts: [...node.querySelectorAll(".map-node-alerts")].map((el) => el.textContent),
      routeLinks: node.querySelectorAll(".map-route-link").length,
      edgeWidths,
      animated: animatedElements(node),
      feedRows: node.querySelectorAll(".events .row").length,
      list: node.querySelector(".stations") !== null,
      fontPx: names.length === 0 ? null : parseFloat(getComputedStyle(names[0]).fontSize),
      scrollWidth: node.documentElement.scrollWidth,
      innerWidth: node.defaultView.innerWidth,
      innerHeight: node.defaultView.innerHeight,
      activeAction: node.activeElement?.getAttribute("data-action") ?? null,
      scrollY: node.defaultView.scrollY,
      labelEdgeOverlaps: labelEdgeOverlaps(node),
      labelLabelOverlaps: labelLabelOverlaps(node),
      labelsInsideViewbox: labelsInsideViewbox(node),
      svgBottom: svg === null ? null : svg.getBoundingClientRect().bottom,
    };
  }

  // Подписи узлов целиком внутри viewBox: обрезку внутри SVG не видит
  // проверка scrollWidth ≤ innerWidth.
  function labelsInsideViewbox(node) {
    const svg = node.querySelector(".map-svg");
    if (svg === null) return [];
    const parts = (svg.getAttribute("viewBox") ?? "0 0 0 0").split(/\s+/).map(Number);
    const width = parts[2] ?? 0;
    const height = parts[3] ?? 0;
    const outside = [];
    node.querySelectorAll(".map-node-name, .map-node-status").forEach((label) => {
      const box = label.getBBox();
      if (box.x < -0.01 || box.y < -0.01 || box.x + box.width > width + 0.01 || box.y + box.height > height + 0.01) {
        outside.push(`${label.getAttribute("class")}:${label.textContent}`);
      }
    });
    return outside;
  }

  // Число элементов с активной CSS-анимацией (для reduced-motion).
  function animatedElements(node) {
    let count = 0;
    node.querySelectorAll("*").forEach((element) => {
      const style = getComputedStyle(element);
      if (style.animationName !== "none" && style.animationName !== "") count += 1;
    });
    return count;
  }

  // Геометрия: ни одна подпись узла не должна пересекаться с линией карты.
  // Линии сэмплируются по длине (getPointAtLength), подписи приводятся к
  // пользовательской системе координат SVG — грубый bbox кривой дал бы ложные
  // пересечения из-за контрольных точек.
  function labelEdgeOverlaps(node) {
    const svg = node.querySelector(".map-svg");
    if (svg === null) return [];
    const ctm = svg.getScreenCTM();
    if (ctm === null) return [];
    const inverse = ctm.inverse();
    const toUser = (rect) => {
      const a = new DOMPoint(rect.left, rect.top).matrixTransform(inverse);
      const b = new DOMPoint(rect.right, rect.bottom).matrixTransform(inverse);
      return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
    };
    const hits = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    const labels = [...node.querySelectorAll(".map-node-name, .map-node-status")].map((el) =>
      toUser(el.getBoundingClientRect()),
    );
    const pairs = new Set();
    // Связи, исходящие из самой подписанной станции, пересекать её подпись
    // неизбежно (веер выходит из-под узла) — их скрывает обводка фона.
    // Контроль: подпись не пересекает чужие линии.
    const edgePairs = [
      ["you", "model"], ["model", "files"], ["model", "shell"], ["model", "memory"],
      ["model", "agents"], ["model", "browser"], ["model", "network"], ["model", "skills"],
      ["model", "other"],
    ];
    node.querySelectorAll(".map-edge").forEach((edge, edgeIndex) => {
      const length = edge.getTotalLength();
      const step = Math.max(1.5, length / 80);
      for (let d = 0; d <= length; d += step) {
        const point = edge.getPointAtLength(d);
        const sample = { x: point.x - 1, y: point.y - 1, w: 2, h: 2 };
        labels.forEach((label, labelIndex) => {
          const station = STATIONS[Math.floor(labelIndex / 2)];
          const [from, to] = edgePairs[edgeIndex];
          if (from === station || to === station) return;
          if (hits(sample, label)) pairs.add(`${String(labelIndex)}:${String(edgeIndex)}`);
        });
      }
    });
    return [...pairs];
  };

  // Попарные пересечения подписей: двухстрочные подписи компактной компоновки
  // не должны наезжать друг на друга. Порог 0.5px снимает соприкосновжения
  // границ getBoundingClientRect у соседних строк.
  function labelLabelOverlaps(node) {
    const rects = [...node.querySelectorAll(".map-node-name, .map-node-status")].map((el) => ({
      text: el.textContent,
      rect: el.getBoundingClientRect(),
    }));
    const hits = [];
    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) {
        const a = rects[i].rect;
        const b = rects[j].rect;
        if (a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) {
          hits.push(`${rects[i].text}|${rects[j].text}`);
        }
      }
    }
    return hits;
  }

  function waitFor(read, description, timeout = 12000) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const tick = () => {
        let value;
        try {
          value = read();
        } catch {
          value = null;
        }
        if (value) return resolve(value);
        if (Date.now() - started > timeout) return reject(new Error(`Not verified: ${description}`));
        setTimeout(tick, 60);
      };
      tick();
    });
  }

  const results = [];
  const assert = (id, ok, detail = "") => {
    results.push({ id, ok, detail });
    log("assert", { id, ok, detail });
  };

  const reply = (id, snapshot) =>
    frame.contentWindow.postMessage({ jsonrpc: "2.0", id, result: { content: [], structuredContent: snapshot } }, location.origin);
  // Отказ RPC с текстом-канарейкой: панель обязана показать закрытую подсказку,
  // а не сообщение хоста.
  const reject = (id, message) => {
    rpcErrors += 1;
    frame.contentWindow.postMessage({ jsonrpc: "2.0", id, error: { code: -32000, message } }, location.origin);
  };

  // План ответов: когда он исчерпан, повторяется последний снимок (тихий опрос).
  let plan = [];
  let lastSnapshot = null;
  let hold = params.get("hold") === "1";
  let replyCount = 0;
  const send = (id, snapshot) => {
    replyCount += 1;
    rpcReplies += 1;
    lastSnapshot = snapshot;
    reply(id, snapshot);
    notifyChange();
  };
  // Фоновый ответчик: каждый опрос панели получает снимок из плана, затем
  // повторяет последний (тихий опрос). hold=1 приостанавливает ответы — так
  // сценарий отличает «один спокойный снимок» от двух.
  const pump = async () => {
    for (;;) {
      const request = await waitFor(() => requests.shift(), "get_board poll", 60000);
      if (denyNextOnce) {
        denyNextOnce = false;
        reject(request.id, RPC_DENY_CANARY);
        continue;
      }
      const next = plan.length > 0 ? plan.shift() : hold ? null : lastSnapshot;
      if (next !== null) send(request.id, next);
    }
  };

  frame.addEventListener("load", () => {
    const node = frame.contentDocument;
    if (node?.URL !== location.origin + "/panel.html" || panelDocument) return;
    panelDocument = node;
    const motionParam = params.get("motion");
    if (motionParam !== null) {
      // Принудительное значение prefers-reduced-motion до первого рендера.
      // full — хост может отдавать reduce, тогда тем же поздним !important
      // возвращаем работу анимациям (только QA-стенд, не продукт).
      const forcedReduce = motionParam === "reduce";
      const view = frame.contentWindow;
      const original = view.matchMedia.bind(view);
      view.matchMedia = (query) => {
        if (!String(query).includes("prefers-reduced-motion")) return original(query);
        const listeners = new Set();
        return {
          matches: forcedReduce,
          media: String(query),
          onchange: null,
          addEventListener: (_type, listener) => listeners.add(listener),
          removeEventListener: (_type, listener) => listeners.delete(listener),
          addListener: (listener) => listeners.add(listener),
          removeListener: (listener) => listeners.delete(listener),
          dispatchEvent: () => true,
        };
      };
      if (!forcedReduce) {
        const style = node.createElement("style");
        style.textContent = `
@media (prefers-reduced-motion: reduce) {
  .map-edge { transition: stroke-width 0.4s ease !important; }
  .map-station.is-working { animation: lm-core-breathe 2.4s ease-in-out infinite !important; }
  .map-station.is-working .map-node-ring { animation: lm-core-glow 2.4s ease-in-out infinite !important; }
  .map-clock[data-period="60"] { animation: lm-spin 60s linear infinite !important; }
  .map-clock[data-period="600"] { animation: lm-spin 600s linear infinite !important; }
  .map-pulse--out:not(.map-pulse--branch) { animation: lm-pulse-out-trunk 700ms ease-in-out forwards !important; }
  .map-pulse--out.map-pulse--branch { animation: lm-pulse-out-branch 700ms ease-in-out forwards !important; }
  .map-pulse--back:not(.map-pulse--branch) { animation: lm-pulse-back-trunk 700ms ease-in-out forwards !important; }
  .map-pulse--back.map-pulse--branch { animation: lm-pulse-back-branch 700ms ease-in-out forwards !important; }
  .map-answer-ring { animation: lm-answer-ring 900ms ease-out forwards !important; }
  .map-route-link { animation: lm-route-draw 400ms ease-out, lm-route-life 60s linear forwards !important; }
}`;
        node.head.append(style);
      }
    }
    log("panel-load", { width });
    notifyChange();
  });

  window.addEventListener("message", (message) => {
    if (message.data && typeof message.data === "object" && "method" in message.data) {
      log("parent-raw", {
        method: message.data.method,
        hasId: message.data.id !== undefined,
        sourceIsFrame: message.source === frame.contentWindow,
        origin: message.origin,
      });
    }
    if (message.source !== frame.contentWindow || message.origin !== location.origin) return;
    const { id, method, params } = message.data;
    if (method === "ui/initialize") {
      frame.contentWindow.postMessage({
        jsonrpc: "2.0", id, result: {
          protocolVersion: "2025-06-18",
          hostInfo: { name: "synthetic-lot-map-host", version: "1.0.0" },
          hostCapabilities: { serverTools: {}, experimental: { "zcode/surface": { id: "board" } } },
          hostContext: { locale, theme },
        },
      }, location.origin);
      return;
    }
    if (method === "tools/call" && params?.name === "get_board" && id !== undefined) {
      rpcRequests += 1;
      requests.push({ id });
      notifyChange();
    }
  });

  const nextRequest = () => waitFor(() => requests.shift(), "get_board request");

  async function finish(outcome, detail) {
    const passed = results.filter((row) => row.ok).length;
    log("case-result", { outcome, detail: detail ?? "", passed, failed: results.length - passed, total: results.length });
    try {
      await writes;
      status.textContent = `${outcome}: ${caseName}${detail ? ` — ${String(detail)}` : ""}`;
    } catch {
      status.textContent = "TRACE FAILED";
    }
  }

  async function run() {
    if (![
      "map-normal", "map-new-revision", "map-model-turn", "map-recovery", "map-focus",
      "map-narrow", "map-empty", "map-list", "map-compact",
      "motion-pulse-out", "motion-pulse-back", "motion-answer-ring", "motion-breathing",
      "motion-worn-spokes", "motion-route", "motion-clocks", "motion-reduced-motion",
      "live-model-writing", "live-turn-ended", "badge-boundary", "refresh-manual",
      "rpc-deny-recover",
    ].includes(caseName)) {
      await finish("SKIP", `unknown case ${caseName}`);
      return;
    }
    status.textContent = "Running: " + caseName;
    frame.src = "/panel.html";
    await waitFor(() => panelDocument, "panel load");
    const first = await nextRequest();
    void pump().catch(() => {});

    if (caseName === "map-normal" || caseName === "map-narrow") {
      const initial = snap({ epoch: "synthetic-map", revision: 1, events: NORMAL_EVENTS });
      plan = [initial];
      send(first.id,initial);
      const state = await waitFor(() => (boardState().ready && boardState().stations === 10 ? boardState() : null), "normal board");
      assert("map-present", state.map && state.layout !== null, `layout=${state.layout}`);
      assert("default-view-map", doc().querySelector('[data-action="view-map"]')?.getAttribute("aria-pressed") === "true", "карта — вид по умолчанию");
      assert("stations-10", state.stations === 10, `stations=${state.stations}`);
      assert("status-text", state.statusTexts.length === 10 && state.statusTexts.every((text) => text.length > 0), "статус продублирован текстом");
      assert("no-unknown-stations", state.unknownStations === 0, `st-unknown=${state.unknownStations}`);
      assert("labels-clear-of-edges", state.labelEdgeOverlaps.length === 0, `overlaps=${state.labelEdgeOverlaps.join(",")}`);
      assert("labels-inside-viewbox", state.labelsInsideViewbox.length === 0, `outside=${state.labelsInsideViewbox.join(",")}`);
      if (state.layout === "wide") {
        assert("wide-fits-viewport", state.svgBottom !== null && state.svgBottom <= state.innerHeight,
          `svgBottom=${String(state.svgBottom)} innerHeight=${String(state.innerHeight)}`);
      }
      if (caseName === "map-narrow") {
        assert("narrow-no-horizontal-scroll", state.scrollWidth <= state.innerWidth, `scrollWidth=${state.scrollWidth} innerWidth=${state.innerWidth}`);
        assert("narrow-font-ge-11", state.fontPx !== null && state.fontPx >= 11, `fontPx=${state.fontPx}`);
        assert("narrow-layout", state.layout === "narrow", `layout=${state.layout}`);
      }
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "map-compact") {
      // Компактная радиальная компоновка: ширина задаётся ?w= (400/405/480/639 —
      // compact, 640+ — wide, менее 400 — narrow), ядро «Модель» обязательно,
      // подписи внутри viewBox и не пересекаются. ring=measured добавляет
      // измеренное кольцо (дуга + строка), ring=unknown — контроль без дуги.
      const measured = params.get("ring") === "measured";
      const ring = measured
        ? { status: "measured", numerator: 12000, denominator: 200000 }
        : { status: "unknown" };
      const initial = snap({ epoch: "synthetic-map-compact", revision: 1, events: NORMAL_EVENTS, ring });
      plan = [initial];
      send(first.id, initial);
      const expected = width >= 640 ? "wide" : width >= 400 ? "compact" : "narrow";
      const state = await waitFor(() => (boardState().ready && boardState().stations === 10 ? boardState() : null), "compact board");
      assert("compact-layout-class", state.layout === expected, `w=${String(width)} layout=${state.layout} ожидание=${expected}`);
      assert("compact-stations-10", state.stations === 10, `stations=${state.stations}`);
      assert("compact-labels-inside-viewbox", state.labelsInsideViewbox.length === 0, `outside=${state.labelsInsideViewbox.join(",")}`);
      assert("compact-labels-no-overlap", state.labelLabelOverlaps.length === 0, `overlaps=${state.labelLabelOverlaps.join(",")}`);
      assert("compact-labels-clear-of-edges", state.labelEdgeOverlaps.length === 0, `overlaps=${state.labelEdgeOverlaps.join(",")}`);
      if (state.layout !== "narrow") {
        assert("compact-core-present", state.coreName, "ядро «Модель» подписано внутри круга");
        assert("compact-fits-viewport", state.svgBottom !== null && state.svgBottom <= state.innerHeight,
          `svgBottom=${String(state.svgBottom)} innerHeight=${String(state.innerHeight)}`);
        assert("compact-ring-arc-only-when-measured", measured ? state.ringArc === 1 : state.ringArc === 0,
          `ringArc=${String(state.ringArc)} measured=${String(measured)}`);
        if (measured) {
          assert("compact-ring-arc-fraction",
            state.ringArcDasharray !== null && Math.abs(parseFloat(state.ringArcDasharray) - 6) < 0.05,
            `dasharray=${String(state.ringArcDasharray)} (12000/200000 = 6%)`);
          assert("compact-ring-line-percent",
            state.ringLine !== null && state.ringLine.includes("12000 / 200000") && state.ringLine.includes("6%"),
            `ringLine=${String(state.ringLine)}`);
        } else {
          assert("compact-ring-unknown-line",
            state.ringLine !== null && (state.ringLine.includes("нет данных") || state.ringLine.includes("no data")),
            `ringLine=${String(state.ringLine)}`);
        }
      }
      // is-working на ядре: появляется при running модели и снимается после done.
      // В узкой компоновке модель — обычный узел, поэтому проверка только для
      // широкой/компактной. Базовый набор без работающих инструментов: признак
      // должно переключать только ход модели.
      if (state.layout !== "narrow") {
        const base = NORMAL_EVENTS
          .filter((event) => event.station !== "model")
          .map((event) => (event.status === "running" ? { ...event, status: "done" } : event));
        const running = ev("k-model-run", "model", "station.model", "modelTurn", "running", 12);
        const finished = { ...running, status: "done" };
        plan = [
          snap({ epoch: "synthetic-map-compact-work", revision: 1, events: [...base, running], ring }),
          snap({ epoch: "synthetic-map-compact-work", revision: 2, events: [...base, finished], ring }),
        ];
        const working = await waitFor(() => {
          const s = boardState();
          return s.ready && s.workingCore ? s : null;
        }, "ядро работает в compact");
        assert("compact-is-working-on", working.workingCore, "класс is-working на ядре при running модели");
        const calm = await waitFor(() => {
          const s = boardState();
          return s.ready && !s.workingCore ? s : null;
        }, "ядро перестало работать");
        assert("compact-is-working-off", !calm.workingCore, "класс is-working снят после done");
      }
      // Переключение карта/список работает и в компактной компоновке.
      doc().querySelector('[data-action="view-list"]').click();
      const list = await waitFor(() => (boardState().ready && boardState().list ? boardState() : null), "compact list view");
      assert("compact-list-toggle", list.list && !list.map, "список вместо карты");
      doc().querySelector('[data-action="view-map"]').click();
      const mapAgain = await waitFor(() => (boardState().ready && boardState().map ? boardState() : null), "compact map again");
      assert("compact-map-toggle-back", mapAgain.map && !mapAgain.list, "карта вернулась");
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "map-empty") {
      const initial = snap({ epoch: "synthetic-empty", revision: 1, events: [] });
      plan = [initial];
      send(first.id,initial);
      const state = await waitFor(() => (boardState().ready && boardState().feedRows === 1 ? boardState() : null), "empty board");
      assert("empty-map-present", state.map, "карта без событий на месте");
      assert("empty-feed", doc().querySelector(".events .row.empty")?.textContent.includes("Событий нет") === true, "лента пуста");
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "map-list") {
      const initial = snap({ epoch: "synthetic-list", revision: 1, events: NORMAL_EVENTS });
      plan = [initial];
      send(first.id,initial);
      await waitFor(() => (boardState().ready && boardState().stations === 10 ? boardState() : null), "board");
      doc().querySelector('[data-action="view-list"]').click();
      const state = await waitFor(() => (boardState().ready && boardState().list ? boardState() : null), "list view");
      assert("list-visible", state.list && !state.map, "список вместо карты");
      assert("list-rows", doc().querySelectorAll(".stations .row").length === 10, "все станции в списке");
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "map-new-revision") {
      const rev1 = snap({ epoch: "synthetic-rev", revision: 1, events: [NORMAL_EVENTS[3]] });
      const rev2 = snap({ epoch: "synthetic-rev", revision: 2, events: [NORMAL_EVENTS[3], ev("k-files-2", "files", "tool.file-read", "toolCall", "running", 11)] });
      plan = [rev2, rev2];
      send(first.id,rev1);
      await waitFor(() => (boardState().ready && boardState().stations === 10 ? boardState() : null), "rev1 board");
      const lit = await waitFor(() => {
        const s = boardState();
        return s.highlightStations.length > 0 ? s : null;
      }, "highlight after revision 2");
      assert("highlight-only-files", JSON.stringify(lit.highlightStations) === JSON.stringify(["files"]), `stations=${JSON.stringify(lit.highlightStations)}`);
      assert("highlight-only-model-files", JSON.stringify(lit.highlightEdges) === JSON.stringify(["model-files"]), `edges=${JSON.stringify(lit.highlightEdges)}`);
      const cleared = await waitFor(() => {
        const s = boardState();
        return s.ready && s.highlightStations.length === 0 ? s : null;
      }, "highlight cleared after same revision");
      assert("highlight-cleared", cleared.highlightEdges.length === 0, "подсветка не переживает тик той же ревизии");
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "map-model-turn") {
      const turn1 = ev("k-turn-1", "model", "station.model", "modelTurn", "done", 20);
      const turn2 = ev("k-turn-2", "model", "station.model", "modelTurn", "running", 21);
      const rev1 = snap({ epoch: "synthetic-turn", revision: 1, events: [turn1] });
      const rev2 = snap({ epoch: "synthetic-turn", revision: 2, events: [turn1, turn2] });
      plan = [rev2];
      send(first.id,rev1);
      await waitFor(() => (boardState().ready && boardState().stations === 10 ? boardState() : null), "turn rev1");
      const lit = await waitFor(() => {
        const s = boardState();
        return s.highlightStations.length > 0 ? s : null;
      }, "highlight after model turn");
      assert("turn-only-backbone", JSON.stringify(lit.highlightEdges) === JSON.stringify(["you-model"]), `edges=${JSON.stringify(lit.highlightEdges)}`);
      assert("turn-no-branch", lit.highlightEdges.every((edge) => !edge.startsWith("model-")), "ни одной ветки к инструментам");
      assert("turn-station-model", JSON.stringify(lit.highlightStations) === JSON.stringify(["model"]), `stations=${JSON.stringify(lit.highlightStations)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "map-recovery") {
      const rev1 = snap({ epoch: "synthetic-recovery", revision: 1, events: [NORMAL_EVENTS[3]] });
      const busy = snap({ epoch: "synthetic-recovery", revision: 2, availability: "busy", events: [], degrade: "db-busy" });
      const rev3 = snap({ epoch: "synthetic-recovery", revision: 3, events: [NORMAL_EVENTS[3], ev("k-files-3", "files", "tool.file-read", "toolCall", "done", 12)] });
      plan = [busy, rev3];
      send(first.id,rev1);
      await waitFor(() => (boardState().ready && boardState().stations === 10 ? boardState() : null), "recovery rev1");
      const degraded = await waitFor(() => {
        const s = boardState();
        return s.ready && !s.map ? s : null;
      }, "busy state hides map");
      assert("busy-map-hidden", degraded.note !== null && degraded.note.includes("заня"), `note=${degraded.note}`);
      assert("busy-feed-hidden", degraded.feedRows === 0, "лента убрана");
      const recovered = await waitFor(() => {
        const s = boardState();
        return s.ready && s.map ? s : null;
      }, "map restored");
      assert("recovered-map", recovered.stations === 10, `stations=${recovered.stations}`);
      assert("recovered-no-highlight", recovered.highlightStations.length === 0 && recovered.highlightEdges.length === 0, "восстановление не проигрывает историю");
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "map-focus") {
      const events = [];
      for (let index = 0; index < 60; index += 1) {
        events.push(ev(`k-feed-${String(index)}`, "files", "tool.file-read", "toolCall", index % 2 === 0 ? "done" : "running", index + 1));
      }
      const initial = snap({ epoch: "synthetic-focus", revision: 1, events });
      plan = [initial, initial, initial, initial, initial, initial];
      send(first.id,initial);
      await waitFor(() => (boardState().ready && boardState().stations === 10 ? boardState() : null), "focus board");
      const button = doc().querySelector('[data-action="view-list"]');
      button.focus();
      doc().defaultView.scrollTo(0, 160);
      // Три тика опроса: начальный запрос + три ответа на опросы.
      const ticks = await waitFor(() => {
        if (replyCount < 4) return null;
        const s = boardState();
        return s.activeAction === "view-list" && s.scrollY === 160 ? s : null;
      }, "три тика опроса", 9000);
      assert("focus-kept", ticks.activeAction === "view-list", `activeElement=${ticks.activeAction}`);
      assert("scroll-kept", ticks.scrollY === 160, `scrollY=${ticks.scrollY}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "motion-pulse-out") {
      const rev1 = snap({ epoch: "synthetic-pulse-out", revision: 1, events: [ev("k-base", "files", "tool.file-read", "toolCall", "done", 1)] });
      const rev2 = snap({
        epoch: "synthetic-pulse-out", revision: 2,
        events: [ev("k-base", "files", "tool.file-read", "toolCall", "done", 1), ev("k-new", "shell", "tool.bash", "toolCall", "running", 2)],
      });
      plan = [rev2];
      send(first.id, rev1);
      await waitFor(() => (boardState().ready && boardState().stations === 10 ? boardState() : null), "pulse base");
      const lit = await waitFor(() => {
        const s = boardState();
        return s.pulseOut > 0 ? s : null;
      }, "пульс «туда» после нового события");
      assert("motion-pulse-out-present", lit.pulseOut >= 1, `pulses=${String(lit.pulseOut)}`);
      assert("motion-pulse-out-station", JSON.stringify(lit.highlightStations) === JSON.stringify(["shell"]),
        `stations=${JSON.stringify(lit.highlightStations)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "motion-pulse-back") {
      const running = ev("k-run", "shell", "tool.bash", "toolCall", "running", 3);
      const failed = { ...running, status: "error" };
      const rev1 = snap({ epoch: "synthetic-pulse-back", revision: 1, events: [running] });
      const rev2 = snap({ epoch: "synthetic-pulse-back", revision: 2, events: [failed] });
      plan = [rev2];
      send(first.id, rev1);
      await waitFor(() => (boardState().ready && boardState().stations === 10 ? boardState() : null), "pulse back base");
      const lit = await waitFor(() => {
        const s = boardState();
        return s.pulseBack > 0 ? s : null;
      }, "пульс «обратно» после завершения с ошибкой");
      assert("motion-pulse-back-present", lit.pulseBack >= 1, `pulses=${String(lit.pulseBack)}`);
      assert("motion-pulse-back-error-red", lit.pulseError >= 1, `red=${String(lit.pulseError)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "motion-breathing") {
      const rev1 = snap({ epoch: "synthetic-breathing", revision: 1, events: [ev("k-model", "model", "station.model", "modelTurn", "running", 4)] });
      const rev2 = snap({ epoch: "synthetic-breathing", revision: 2, events: [ev("k-model", "model", "station.model", "modelTurn", "done", 4)] });
      hold = true;
      plan = [rev2];
      send(first.id, rev1);
      const working = await waitFor(() => {
        const s = boardState();
        return s.ready && s.workingCore ? s : null;
      }, "ядро дышит на работе");
      assert("motion-breathing-on", working.workingCore, "класс is-working на ядре");
      const calm = await waitFor(() => {
        const s = boardState();
        return s.ready && !s.workingCore ? s : null;
      }, "дыхание исчезло после работы");
      assert("motion-breathing-off", !calm.workingCore, "класс is-working снят");
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "motion-answer-ring") {
      const turn = ev("k-turn", "model", "station.model", "modelTurn", "running", 5);
      const rev1 = snap({ epoch: "synthetic-answer-ring", revision: 1, events: [turn] });
      const done = { ...turn, status: "done" };
      const rev2 = snap({ epoch: "synthetic-answer-ring", revision: 2, events: [done] });
      const rev3 = snap({ epoch: "synthetic-answer-ring", revision: 3, events: [done] });
      hold = true;
      plan = [rev2];
      send(first.id, rev1);
      await waitFor(() => {
        const s = boardState();
        return s.ready && !s.workingCore ? s : null;
      }, "первый спокойный снимок");
      await new Promise((resolve) => setTimeout(resolve, 500));
      const quiet = boardState();
      assert("motion-answer-ring-single-pause", quiet.answerRings === 0, `rings=${String(quiet.answerRings)}`);
      plan.push(rev3);
      hold = false;
      const ring = await waitFor(() => {
        const s = boardState();
        return s.answerRings > 0 ? s : null;
      }, "кольцо после двух спокойных снимков");
      assert("motion-answer-ring-after-two-calm", ring.answerRings > 0, `rings=${String(ring.answerRings)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "motion-worn-spokes") {
      const events = [ev("k-model", "model", "station.model", "modelTurn", "done", 1)];
      for (let index = 0; index < 5; index += 1) {
        events.push(ev(`k-files-${String(index)}`, "files", "tool.file-read", "toolCall", "done", index + 2));
      }
      const rev = snap({ epoch: "synthetic-worn", revision: 1, events });
      plan = [rev];
      send(first.id, rev);
      await waitFor(() => (boardState().ready && boardState().stations === 10 ? boardState() : null), "worn spokes");
      const state = boardState();
      assert("motion-worn-spokes-thicker", state.edgeWidths["model-files"] > state.edgeWidths["you-model"],
        `files=${String(state.edgeWidths["model-files"])} backbone=${String(state.edgeWidths["you-model"])}`);
      assert("motion-worn-spokes-value", Math.abs(state.edgeWidths["model-files"] - 1.8) < 0.05,
        `files width=${String(state.edgeWidths["model-files"])} (ожидание ~1.8)`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "motion-route") {
      const rev = snap({
        epoch: "synthetic-route", revision: 1,
        events: [
          ev("k-you", "you", "station.you", "userMessage", "done", 1),
          ev("k-model", "model", "station.model", "modelTurn", "done", 2),
          ev("k-files", "files", "tool.file-read", "toolCall", "done", 3),
          ev("k-shell", "shell", "tool.bash", "toolCall", "done", 4),
          ev("k-network", "network", "tool.web-fetch", "toolCall", "done", 5),
        ],
      });
      plan = [rev];
      send(first.id, rev);
      await waitFor(() => (boardState().ready && boardState().routeLinks === 2 ? boardState() : null), "трасса маршрута");
      const state = boardState();
      assert("motion-route-links", state.routeLinks === 2, `links=${String(state.routeLinks)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "motion-clocks") {
      const rev = snap({
        epoch: "synthetic-clocks", revision: 1,
        events: [
          ev("k-f1", "files", "tool.file-read", "toolCall", "running", 6),
          ev("k-f2", "files", "tool.file-write", "toolCall", "running", 7),
        ],
      });
      plan = [rev];
      send(first.id, rev);
      const state = await waitFor(() => {
        const s = boardState();
        return s.ready && s.clocks > 0 ? s : null;
      }, "стрелки часов");
      assert("motion-clocks-two", state.clocks === 2, `clocks=${String(state.clocks)}`);
      assert("motion-clocks-periods", JSON.stringify(state.clockPeriods) === JSON.stringify(["60", "600"]),
        `periods=${JSON.stringify(state.clockPeriods)}`);
      assert("motion-clocks-count", state.counts.includes("×2"), `counts=${JSON.stringify(state.counts)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "motion-reduced-motion") {
      const rev1 = snap({ epoch: "synthetic-reduced", revision: 1, events: [] });
      const rev2 = snap({
        epoch: "synthetic-reduced", revision: 2,
        events: [
          ev("k-model", "model", "station.model", "modelTurn", "running", 8),
          ev("k-files", "files", "tool.file-read", "toolCall", "running", 9),
        ],
      });
      plan = [rev2];
      send(first.id, rev1);
      const state = await waitFor(() => {
        const s = boardState();
        return s.ready && s.stations === 10 && s.highlightStations.length > 0 ? s : null;
      }, "снимок при reduced-motion");
      assert("motion-reduced-motion-no-animated", state.animated === 0, `animated=${String(state.animated)}`);
      assert("motion-reduced-motion-no-pulses", state.pulseOut === 0 && state.pulseBack === 0 && state.answerRings === 0,
        `pulses=${String(state.pulseOut)}/${String(state.pulseBack)} rings=${String(state.answerRings)}`);
      assert("motion-reduced-motion-no-clocks", state.clocks === 0, `clocks=${String(state.clocks)}`);
      assert("motion-reduced-motion-status-text", state.statusTexts.length === 10 && state.statusTexts.every((text) => text.length > 0),
        "статусы на месте");
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "live-model-writing") {
      const rev = snap({
        epoch: "synthetic-live-writing", revision: 1,
        events: [
          ev("k-you", "you", "station.you", "userMessage", "done", 10),
          ev("k-model", "model", "station.model", "modelTurn", "running", 11),
        ],
      });
      plan = [rev];
      send(first.id, rev);
      const state = await waitFor(() => {
        const s = boardState();
        return s.ready && s.nowLine !== null ? s : null;
      }, "строка «Сейчас»");
      assert("live-now-line", state.nowLine !== null && state.nowLine.includes("Сейчас:") && state.nowLine.includes("Модель пишет"),
        `nowLine=${String(state.nowLine)}`);
      assert("live-core-working", state.workingCore, "ядро в состоянии работы");
      const modelIndex = STATIONS.indexOf("model");
      assert("live-model-status-writing", state.statusTexts[modelIndex] === "пишет ответ",
        `status=${String(state.statusTexts[modelIndex])}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "live-turn-ended") {
      const turn = ev("k-turn", "model", "station.model", "modelTurn", "running", 12);
      const rev1 = snap({ epoch: "synthetic-live-ended", revision: 1, events: [turn] });
      const done = { ...turn, status: "done" };
      const rev2 = snap({ epoch: "synthetic-live-ended", revision: 2, events: [done] });
      const rev3 = snap({ epoch: "synthetic-live-ended", revision: 3, events: [done] });
      plan = [rev2, rev3];
      send(first.id, rev1);
      const state = await waitFor(() => {
        const s = boardState();
        return s.ready && s.answerRings > 0 ? s : null;
      }, "кольцо после завершения хода");
      assert("live-turn-ring", state.answerRings > 0, `rings=${String(state.answerRings)}`);
      assert("live-turn-now-line-cleared", state.nowLine === null, `nowLine=${String(state.nowLine)}`);
      assert("live-turn-status-done", state.statusTexts[STATIONS.indexOf("model")] === "готово",
        `status=${String(state.statusTexts[STATIONS.indexOf("model")])}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "badge-boundary") {
      // Граница хода — последнее сообщение пользователя (kind=userMessage), а не
      // станция «Вы»: toolCall на «Вы» (AskUserQuestion) значок не скрывает.
      // Ошибки до границы не дают значка, новая ошибка после неё считается один
      // раз, следующий userMessage снимает значки, история ленты сохраняется.
      const you = (key, second) =>
        ev(key, "you", "station.you", "userMessage", "done", second);
      const ask = (key, second) =>
        ev(key, "you", "station.you", "toolCall", "done", second);
      const rev1 = snap({
        epoch: "synthetic-badge", revision: 1,
        events: [
          you("k-you-1", 1),
          ev("k-shell-err", "shell", "tool.bash", "toolCall", "error", 2),
          ask("k-ask-you", 3),
        ],
      });
      plan = [rev1];
      send(first.id, rev1);
      const kept = await waitFor(() => {
        const s = boardState();
        return s.ready && s.stations === 10 && s.binding === "epoch=synthetic-badge rev=1" ? s : null;
      }, "toolCall «Вы» не скрывает ошибку");
      assert("badge-toolcall-you-keeps", JSON.stringify(kept.alerts) === JSON.stringify(["1"]),
        `alerts=${JSON.stringify(kept.alerts)}`);
      assert("badge-history-kept", kept.feedRows === 3, `rows=${String(kept.feedRows)}`);
      const rev2 = snap({
        epoch: "synthetic-badge", revision: 2,
        events: [...rev1.events, you("k-you-2", 4)],
      });
      plan = [rev2];
      const clean = await waitFor(() => {
        const s = boardState();
        return s.ready && s.binding === "epoch=synthetic-badge rev=2" && s.alerts.length === 0 ? s : null;
      }, "следующий userMessage снимает значки");
      assert("badge-reset-after-you", clean.alerts.length === 0, `alerts=${JSON.stringify(clean.alerts)}`);
      assert("badge-history-kept-after-you", clean.feedRows === 4, `rows=${String(clean.feedRows)}`);
      const rev3 = snap({
        epoch: "synthetic-badge", revision: 3,
        events: [...rev2.events, ev("k-shell-err-2", "shell", "tool.bash", "toolCall", "error", 5)],
      });
      plan = [rev3];
      const newError = await waitFor(() => {
        const s = boardState();
        return s.ready && s.binding === "epoch=synthetic-badge rev=3" && s.alerts.length > 0 ? s : null;
      }, "новый счётчик после «Вы₂»");
      assert("badge-only-new-error", JSON.stringify(newError.alerts) === JSON.stringify(["1"]),
        `alerts=${JSON.stringify(newError.alerts)}`);
      const noYou = snap({
        epoch: "synthetic-badge-no-you", revision: 1,
        events: [
          ev("k-shell-alone", "shell", "tool.bash", "toolCall", "error", 6),
          ask("k-ask-alone", 7),
        ],
      });
      plan = [noYou];
      const noYouState = await waitFor(() => {
        const s = boardState();
        return s.ready && s.binding === "epoch=synthetic-badge-no-you rev=1" && s.alerts.length > 0 ? s : null;
      }, "окно без userMessage, но с toolCall «Вы»");
      assert("badge-without-you-visible", JSON.stringify(noYouState.alerts) === JSON.stringify(["1"]),
        `alerts=${JSON.stringify(noYouState.alerts)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "refresh-manual") {
      // Независимый шаг Refresh: в штатном опросе ручное обновление — отдельный
      // запрос, состояние остаётся готовым, история не проигрывается, опрос
      // продолжается. Разрешение в хосте не спрашивается и не требуется.
      const rev1 = snap({
        epoch: "synthetic-refresh", revision: 1,
        events: [
          ev("k-you", "you", "station.you", "userMessage", "done", 1),
          ev("k-model", "model", "station.model", "modelTurn", "running", 2),
        ],
      });
      plan = [rev1];
      send(first.id, rev1);
      await waitFor(() => {
        const s = boardState();
        return s.ready && s.badgeClass?.includes("ok")
          && s.binding === "epoch=synthetic-refresh rev=1" ? s : null;
      }, "начальный снимок");
      const baseline = rpcRequests;
      doc().querySelector('[data-action="refresh"]').click();
      const refreshed = await waitFor(() => {
        const s = boardState();
        return rpcRequests > baseline ? s : null;
      }, "ручной Refresh дал запрос");
      assert("refresh-request-issued", rpcRequests > baseline, `rpc=${String(rpcRequests)} baseline=${String(baseline)}`);
      assert("refresh-still-ready", refreshed.badgeClass?.includes("ok") === true
        && refreshed.binding === "epoch=synthetic-refresh rev=1", `binding=${String(refreshed.binding)}`);
      assert("refresh-no-replay", refreshed.pulseOut === 0 && refreshed.pulseBack === 0
        && refreshed.highlightStations.length === 0, "история не проиграна");
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS * 2 + 800));
      assert("refresh-poll-continues", rpcRequests > baseline, `rpc=${String(rpcRequests)} baseline=${String(baseline)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "rpc-deny-recover") {
      // Отказ RPC: закрытая подсказка без текста хоста, пауза опроса; ручной
      // «Обновить» с успешным ответом возобновляет штатный опрос, повторный
      // отказ снова ставит паузу.
      reject(first.id, RPC_DENY_CANARY);
      const failed = await waitFor(() => {
        const s = boardState();
        return s.ready && s.badgeClass?.includes("fail") && s.note !== null ? s : null;
      }, "закрытая подсказка об отказе");
      assert("deny-canary-hidden", doc().body.innerText.includes(RPC_DENY_CANARY) === false,
        "канарейка хоста не в DOM");
      assert("deny-hint-present", failed.note !== null && failed.note.includes("сохранённый")
        && failed.note.includes("get_board") && failed.note.includes("Обновить"),
      `note=${String(failed.note)}`);
      assert("deny-refresh-present", failed.refreshButton === true, "кнопка «Обновить» на месте");
      assert("deny-initial-one-request", rpcRequests === 1, `rpc=${String(rpcRequests)}`);
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS * 2 + 800));
      assert("deny-poll-stopped", rpcRequests === 1, `rpc за 2+ интервала=${String(rpcRequests)}`);
      const readySnap = snap({
        epoch: "synthetic-deny-recover", revision: 1,
        events: [
          ev("k-you", "you", "station.you", "userMessage", "done", 1),
          ev("k-model", "model", "station.model", "modelTurn", "running", 2),
        ],
      });
      plan = [readySnap];
      doc().querySelector('[data-action="refresh"]').click();
      const recovered = await waitFor(() => {
        const s = boardState();
        return s.ready && s.badgeClass?.includes("ok")
          && s.binding === "epoch=synthetic-deny-recover rev=1" ? s : null;
      }, "готовность после ручного «Обновить»");
      assert("deny-recover-one-request", rpcRequests === 2, `rpc=${String(rpcRequests)}`);
      assert("deny-recover-no-replay", recovered.pulseOut === 0 && recovered.pulseBack === 0
        && recovered.highlightStations.length === 0, "история не проиграна");
      denyNextOnce = true;
      const resumed = await waitFor(() => (rpcRequests >= 3 ? boardState() : null), "штатный опрос возобновлён", 6000);
      assert("deny-poll-resumed", rpcRequests >= 3, `rpc=${String(rpcRequests)}`);
      const paused = await waitFor(() => {
        const s = boardState();
        return s.ready && s.badgeClass?.includes("fail") ? s : null;
      }, "повторный отказ остаётся на паузе");
      assert("deny-again-closed-note", paused.note !== null && paused.note.includes("сохранённый")
        && doc().body.innerText.includes(RPC_DENY_CANARY) === false, `note=${String(paused.note)}`);
      const requestsAtPause = rpcRequests;
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS * 2 + 800));
      assert("deny-again-no-retry", rpcRequests === requestsAtPause, `rpc=${String(rpcRequests)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    await finish("FAIL", "unhandled case");
  }

  void run().then(
    () => {},
    (error) => finish(error.message.startsWith("Not verified") ? "NOT VERIFIED" : "FAIL", error.message),
  );
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  const path = url.pathname;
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
server.listen(0, "127.0.0.1", () => console.log(`Map stand: http://127.0.0.1:${server.address().port}/ (SHA-256 ${sha})`));
