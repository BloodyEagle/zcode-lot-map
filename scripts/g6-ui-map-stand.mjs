// Запуск: node scripts/g6-ui-map-stand.mjs <panel.html> <sha256> <trace.jsonl> (Bun опционален)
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
  // ID запросов в порядке прихода: сценариям нужно ответить на конкретный
  // (например, на первый из двух) — counter rpcRequests их не различает.
  const rpcRequestIds = [];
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
  // 0.3.6: выражения/движения лица и палитра ZCode — тот же набор, что в UI.
  const FACE_EXPRESSIONS = ["pill", "dots", "happy", "sleepy", "focused", "sad", "confused"];
  const FACE_MOTIONS = ["scanning", "morph", "float", "shake", "hop", "dot-float"];
  const FACE_PALETTE = ["#54B9A6", "#F19D38", "#6464EF", "#885CF5", "#3C82F6", "#ED712E", "#EB4699", "#5BC67A", "#EA4045"];
  // Минуты — в пределах 0–59: фикстура на 60+ событий не должна давать
  // невалидное время вида 12:60:00Z (гигиена QA 0.3.4).
  const ev = (key, station, labelKey, kind, status, minute) => {
    const mm = String(minute % 60).padStart(2, "0");
    return {
      key, kind, station, labelKey, status,
      startedAt: `2026-11-29T12:${mm}:00Z`,
      endedAt: `2026-11-29T12:${mm}:00Z`,
      aggregates: { durationMs: 1000 },
    };
  };
  // Свежее время для сценариев, зависящих от возраста (трасса, ореолы):
  // фиксированные 2026-11-29 уже старше 40 секунд и трасса гаснет.
  const evNow = (key, station, labelKey, kind, status, offsetSec) => {
    const iso = new Date(Date.now() + offsetSec * 1000).toISOString();
    return { key, kind, station, labelKey, status, startedAt: iso, endedAt: iso, aggregates: { durationMs: 1000 } };
  };
  // Дочерняя сессия станции «agents» с временем от текущего момента: возраст
  // события не должен зависеть от фиксированной даты фикстуры. endOffsetSec =
  // null — терминального времени нет (running).
  const childNow = (key, status, startOffsetSec, endOffsetSec = null) => ({
    key, kind: "childSession", station: "agents", labelKey: "tool.agent", status,
    startedAt: new Date(Date.now() + startOffsetSec * 1000).toISOString(),
    endedAt: endOffsetSec === null ? null : new Date(Date.now() + endOffsetSec * 1000).toISOString(),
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

  const snap = ({ epoch, revision, availability = "ok", events, statusById = NORMAL_STATION_STATUS, degrade = undefined, ring = { status: "unknown" }, modelName = undefined, modelActivity = undefined }) => ({
    schemaVersion: 1, epoch, revision, mode: "current", availability,
    bind: { status: "ok" },
    ...(degrade === undefined ? {} : { degrade: { code: degrade } }),
    coverage: { eventsLimit: 500, truncatedEvents: false, windowFrom: null, windowTo: null },
    stations: stationRows(statusById),
    ring,
    ...(modelName === undefined ? {} : { modelName }),
    ...(modelActivity === undefined ? {} : { modelActivity }),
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
      rpcRequestIds: rpcRequestIds.slice(),
      nowLine: node.querySelector(".now-line")?.textContent ?? null,
      workingCore: node.querySelector(".map-station[data-station='model'].is-working") !== null,
      coreName: node.querySelector(".map-core-name") !== null,
      coreNameText: node.querySelector(".map-core-name")?.textContent ?? null,
      smil: smilElements(node),
      icons: node.querySelectorAll(".map-node-icon").length,
      iconShapes: [...node.querySelectorAll(".map-node-icon")].every((el) => el.querySelector("path,rect,circle") !== null),
      badgeCircles: node.querySelectorAll(".map-badge").length,
      alertBadges: node.querySelectorAll(".map-badge--fault").length,
      halos: node.querySelectorAll(".map-halo").length,
      beats: node.querySelectorAll(".map-beat").length,
      coreHalos: node.querySelectorAll(".map-core-halo").length,
      handArcs: [...node.querySelectorAll(".map-clock")].filter(
        (el) => el.getAttribute("stroke-dasharray") === "1 1" && el.querySelector("animate") !== null,
      ).length,
      curveLegs: [...node.querySelectorAll(".map-route-link")].filter((el) => (el.getAttribute("d") ?? "").includes("Q")).length,
      routeLegs: [...node.querySelectorAll(".map-route-link")].map((el) => ({
        d: el.getAttribute("d"),
        width: el.getAttribute("stroke-width"),
        dashoffset: el.getAttribute("stroke-dashoffset"),
        opacity: el.getAttribute("opacity"),
      })),
      routeDots: [...node.querySelectorAll(".map-route-dot")].map((el) => el.getAttribute("r")),
      iconAboveRing: [...node.querySelectorAll(".map-station")].every((group) => {
        const kids = [...group.children];
        const ring = kids.findIndex((el) => el.classList.contains("map-node-ring"));
        const icon = kids.findIndex((el) => el.classList.contains("map-node-icon"));
        return ring === -1 || icon === -1 ? false : icon > ring;
      }),
      eventsScrollTop: node.querySelector(".events-rows")?.scrollTop ?? null,
      mapTop: svg === null ? null : svg.getBoundingClientRect().top,
      nowLineHeight: node.querySelector(".now-slot")?.getBoundingClientRect().height ?? null,
      documentScrollable: node.documentElement.scrollHeight > node.defaultView.innerHeight,
      rowTimes: [...node.querySelectorAll(".events .row .row-time")].map((el) => el.textContent.trim()),
      rowStations: [...node.querySelectorAll(".events .row .row-station")].map((el) => el.textContent.trim()),
      rowDetails: [...node.querySelectorAll(".events .row .row-detail")].map((el) => el.textContent.trim()),
      ringArc: node.querySelectorAll(".map-ring-arc").length,
      ringArcDasharray: node.querySelector(".map-ring-arc")?.style.getPropertyValue("stroke-dasharray") ?? null,
      // Панель с 0.3.4 называет строку «Контекст»/«Context»; «Кольцо»/«Ring» —
      // старые подписи, оставлены для совместимости со старыми трассами.
      ringLine: [...node.querySelectorAll(".meta-line")].map((el) => el.textContent)
        .find((text) => text.includes("Кольцо") || text.includes("Ring") || text.includes("Контекст") || text.includes("Context")) ?? null,
      pulseOut: node.querySelectorAll(".map-pulse--out").length,
      pulseBack: node.querySelectorAll(".map-pulse--back").length,
      pulseError: node.querySelectorAll(".map-pulse--error").length,
      answerRings: node.querySelectorAll(".map-answer-ring").length,
      clocks: node.querySelectorAll(".map-clock").length,
      clockPeriods: [...node.querySelectorAll(".map-clock")].map((el) => el.dataset.period),
      counts: [...node.querySelectorAll(".map-node-count")].map((el) => el.textContent),
      alerts: [...node.querySelectorAll(".map-node-alerts")].map((el) => el.textContent),
      alertStyles: [...node.querySelectorAll(".map-node-alerts")].map((el) => ({
        text: el.textContent,
        fill: getComputedStyle(el).fill,
        stroke: getComputedStyle(el).stroke,
        strokeWidth: getComputedStyle(el).strokeWidth,
        fontSize: getComputedStyle(el).fontSize,
        len: el.getAttribute("data-alert-len"),
        box: elementViewboxBox(node, el),
      })),
      alertBadgeBox: (() => {
        const badge = node.querySelector(".map-badge--fault");
        if (badge === null) return null;
        return { cx: Number(badge.getAttribute("cx")), cy: Number(badge.getAttribute("cy")), r: Number(badge.getAttribute("r")) };
      })(),
      routeLinks: node.querySelectorAll(".map-route-link").length,
      edgeWidths,
      animated: animatedElements(node),
      feedRows: node.querySelectorAll(".events .row").length,
      feedKeys: [...node.querySelectorAll(".events .row[data-event-key]")].map((row) => row.dataset.eventKey),
      workingOrbit: node.querySelectorAll(".map-working-orbit").length,
      orbitTransform: (() => {
        const orbit = node.querySelector(".map-working-orbit");
        return orbit === null ? null : getComputedStyle(orbit).transform;
      })(),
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
      // Размер карты (0.3.4, правки приёмки): рисунок карты не должен зависеть
      // от числа событий в ленте — сжиматься может только список.
      mapWidth: svg === null ? null : svg.getBoundingClientRect().width,
      mapHeight: svg === null ? null : svg.getBoundingClientRect().height,
      mapSvgHeightCss: svg === null ? null : getComputedStyle(svg).height,
      boardTopFlexShrink: node.querySelector(".board-top") === null
        ? null
        : getComputedStyle(node.querySelector(".board-top")).flexShrink,
      boardTopHeight: node.querySelector(".board-top") === null
        ? null
        : node.querySelector(".board-top").getBoundingClientRect().height,
      boardFlexShrink: node.querySelector(".board") === null
        ? null
        : getComputedStyle(node.querySelector(".board")).flexShrink,
      eventsHeight: node.querySelector(".events") === null
        ? null
        : node.querySelector(".events").getBoundingClientRect().height,
      // Список событий виден всегда (0.3.4, п. 3.1): заголовок и не меньше трёх
      // строк целиком в окне панели; карта не перекрывает список и сама в окне.
      eventsRowsHeight: node.querySelector(".events-rows")?.clientHeight ?? null,
      eventsScrollable: (() => {
        const rows = node.querySelector(".events-rows");
        return rows === null ? null : rows.scrollHeight > rows.clientHeight;
      })(),
      rowHeight: (() => {
        const row = node.querySelector(".events .row[data-event-key]");
        return row === null ? null : row.getBoundingClientRect().height;
      })(),
      visibleRows: (() => {
        const rowsBox = node.querySelector(".events-rows");
        if (rowsBox === null) return 0;
        const box = rowsBox.getBoundingClientRect();
        return [...node.querySelectorAll(".events .row[data-event-key]")].filter((row) => {
          const rect = row.getBoundingClientRect();
          return rect.height > 0
            && rect.top >= box.top - 0.5 && rect.bottom <= box.bottom + 0.5
            && rect.top >= -0.5 && rect.bottom <= node.defaultView.innerHeight + 0.5;
        }).length;
      })(),
      headingVisible: (() => {
        const heading = node.querySelector(".events .heading");
        if (heading === null) return false;
        const rect = heading.getBoundingClientRect();
        return rect.height > 0 && rect.top >= -0.5 && rect.bottom <= node.defaultView.innerHeight + 0.5
          && rect.left >= -0.5 && rect.right <= node.defaultView.innerWidth + 0.5;
      })(),
      mapInsideViewport: svg === null ? null : (() => {
        const rect = svg.getBoundingClientRect();
        return rect.top >= -0.5 && rect.left >= -0.5
          && rect.bottom <= node.defaultView.innerHeight + 0.5 && rect.right <= node.defaultView.innerWidth + 0.5;
      })(),
      mapOverlapsEvents: svg === null || node.querySelector(".events") === null
        ? null
        : svg.getBoundingClientRect().bottom > node.querySelector(".events").getBoundingClientRect().top + 1,
      stationRound: (() => {
        const ring = node.querySelector(".map-station .map-node-ring");
        if (ring === null) return null;
        const rect = ring.getBoundingClientRect();
        return Math.abs(rect.width - rect.height) <= 1;
      })(),
      // Спица «Вы — Модель» (0.3.4, п. 3.2): длина и концы статической спицы;
      // центры и радиусы берутся у колец узлов, концы пути — из атрибута d.
      edgeCount: node.querySelectorAll(".map-edge").length,
      edgeLengths: [...node.querySelectorAll(".map-edge")].map((edge) => ({
        edge: edge.dataset.edge,
        length: edge.getTotalLength(),
      })),
      youModel: (() => {
        const edge = node.querySelector('.map-edge[data-edge="you-model"]');
        const you = node.querySelector('.map-station[data-station="you"] .map-node-ring');
        const core = node.querySelector('.map-station[data-station="model"] .map-node-ring');
        if (edge === null || you === null || core === null) return null;
        const numbers = (edge.getAttribute("d") ?? "").match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
        if (numbers.length < 4) return null;
        return {
          length: edge.getTotalLength(),
          ends: [{ x: numbers[0], y: numbers[1] }, { x: numbers[2], y: numbers[3] }],
          you: { x: Number(you.getAttribute("cx")), y: Number(you.getAttribute("cy")), r: Number(you.getAttribute("r")) },
          core: { x: Number(core.getAttribute("cx")), y: Number(core.getAttribute("cy")), r: Number(core.getAttribute("r")) },
        };
      })(),
      // Статус прижат вправо во всех строках (0.3.4, п. 3.3): правые края и высоты.
      statusRights: [...node.querySelectorAll(".events .row[data-event-key] .row-status")]
        .map((status) => status.getBoundingClientRect().right),
      rowBoxHeights: [...node.querySelectorAll(".events .row[data-event-key]")]
        .map((row) => row.getBoundingClientRect().height),
      // Строки ленты для сценария «модель думает»: станция и классы статуса.
      feedRowStations: [...node.querySelectorAll(".events .row[data-event-key]")].map(
        (row) => row.querySelector(".row-station")?.textContent.trim() ?? "",
      ),
      feedRowStatusClasses: [...node.querySelectorAll(".events .row[data-event-key]")].map(
        (row) => row.querySelector(".row-status")?.className ?? "",
      ),
      // Узлы станций: классы и подпись состояния (сценарий «Субагенты», 0.3.4).
      stationNodes: [...node.querySelectorAll(".map-station")].map((group) => ({
        station: group.dataset.station,
        classes: group.getAttribute("class") ?? "",
        statusText: group.querySelector(".map-node-status")?.textContent.trim() ?? "",
      })),
      // Аватары работающих субагентов (орбита станции «Субагенты»).
      agentAvatars: [...node.querySelectorAll("[data-agent-avatar]")].map((el) => {
        const computed = getComputedStyle(el);
        return {
          key: el.dataset.agentKey,
          status: el.dataset.agentStatus,
          index: Number(el.dataset.orbitIndex),
          count: Number(el.dataset.orbitCount),
          radius: Number(el.dataset.orbitRadius),
          size: Number(el.dataset.orbitSize),
          angle: Number(el.dataset.orbitAngle),
          x: Number(el.dataset.orbitX),
          y: Number(el.dataset.orbitY),
          motion: el.dataset.orbitMotion,
          expression: el.querySelector(".lm-face")?.dataset.expression ?? null,
          faceMotion: el.querySelector(".lm-face")?.dataset.motion ?? null,
          // Фактически видимый клип (CSS-цикл переключает opacity .lm-face-clip).
          visibleClip: (() => {
            const clips = [...el.querySelectorAll(".lm-face-clip")];
            const visible = clips.find((clip) => Number(getComputedStyle(clip).opacity) > 0.5);
            return visible === undefined
              ? null
              : {
                  clip: Number(visible.dataset.faceClip),
                  expression: visible.dataset.eyeExpression,
                  motion: visible.dataset.motion,
                };
          })(),
          faceOrder: el.dataset.faceOrder ?? null,
          facePhase: Number(el.dataset.facePhase),
          faceClips: el.dataset.faceClips ?? null,
          faceNowMs: Number(el.dataset.faceNowMs),
          faceColor: el.dataset.faceColor ?? null,
          faceBodyColor: (() => {
            const face = el.querySelector(".lm-face");
            return face === null ? null : getComputedStyle(face).getPropertyValue("--lm-face-body").trim();
          })(),
          blinkDelay: (() => {
            const lids = el.querySelector(".lm-face-lids");
            return lids === null ? null : getComputedStyle(lids).animationDelay;
          })(),
          glanceDelay: (() => {
            const eyes = el.querySelector(".lm-face-eyes");
            return eyes === null ? null : getComputedStyle(eyes).animationDelay;
          })(),
          offsetPath: computed.offsetPath,
          offsetDistance: computed.offsetDistance,
          animationName: computed.animationName,
          animationDuration: computed.animationDuration,
        };
      }),
      agentMotions: [...node.querySelectorAll(".map-agent-orbit__item")].filter(
        (el) => getComputedStyle(el).animationName.includes("lm-agent-orbit"),
      ).length,
      agentBlinkAnimations: [...node.querySelectorAll(".lm-face-lids")].map((el) => getComputedStyle(el).animationName),
      agentGlanceAnimations: [...node.querySelectorAll(".lm-face-eyes")].map((el) => getComputedStyle(el).animationName),
      agentCenter: (() => {
        const ring = node.querySelector('.map-station[data-station="agents"] .map-node-ring');
        return ring === null ? null : { x: Number(ring.getAttribute("cx")), y: Number(ring.getAttribute("cy")) };
      })(),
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

  // Габариты элемента в координатах viewBox: экранный rect приводим обратной
  // матрицей SVG. getBBox не учитывает CSS motion path (offset-path), поэтому
  // для аватаров на орбите используем getBoundingClientRect.
  // Перевод экранного rect в координаты viewBox — один источник для подписей,
  // аватаров и бейджей.
  function rectViewboxBox(node, rect) {
    const svg = node.querySelector(".map-svg");
    if (svg === null) return null;
    const ctm = svg.getScreenCTM();
    if (ctm === null) return null;
    const inverse = ctm.inverse();
    const a = new DOMPoint(rect.left, rect.top).matrixTransform(inverse);
    const b = new DOMPoint(rect.right, rect.bottom).matrixTransform(inverse);
    return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
  }

  function elementViewboxBox(node, el) {
    const svg = node.querySelector(".map-svg");
    const box = rectViewboxBox(node, el.getBoundingClientRect());
    if (svg === null || box === null) return null;
    const parts = (svg.getAttribute("viewBox") ?? "0 0 0 0").split(/\s+/).map(Number);
    return { ...box, viewboxW: parts[2] ?? 0, viewboxH: parts[3] ?? 0 };
  }

  // Разрывы между отсортированными углами аваторов: для N равноудалённых это
  // ровно 360/N. Последний разрыв замыкает окружность.
  function angleGaps(angles) {
    const sorted = [...angles].map(Number).sort((a, b) => a - b);
    const gaps = [];
    for (let index = 0; index < sorted.length; index += 1) {
      const next = sorted[(index + 1) % sorted.length];
      gaps.push(index === sorted.length - 1 ? 360 - sorted[index] + sorted[0] : next - sorted[index]);
    }
    return gaps;
  }

  // 0.3.6: фактический зазор между частицами пульса — серия экранных
  // позиций в координатах viewBox (не только data-атрибуты). Возвращает также
  // проекции на направление пути, чтобы проверить порядок большая→маленькая.
  async function samplePulseGaps(durationMs = 1400, stepMs = 50) {
    const samples = [];
    const deadline = Date.now() + durationMs;
    for (;;) {
      // Сортируем по data-pulse-index: pts[0] — лидер (k=0), дальше по хвосту.
      const circles = [...doc().querySelectorAll(".map-pulse--out circle")]
        .sort((a, b) => Number(a.dataset.pulseIndex) - Number(b.dataset.pulseIndex));
      if (circles.length === 3) {
        const items = circles.map((circle) => {
          const box = rectViewboxBox(doc(), circle.getBoundingClientRect());
          return box === null
            ? null
            : { opacity: Number(getComputedStyle(circle).opacity), x: box.x + box.w / 2, y: box.y + box.h / 2 };
        });
        if (items.every((item) => item !== null)) {
          const [a, b, c] = items;
          samples.push({
            op: items.map((item) => item.opacity),
            pts: items.map((item) => ({ x: item.x, y: item.y })),
            g01: Math.hypot(a.x - b.x, a.y - b.y),
            g12: Math.hypot(b.x - c.x, b.y - c.y),
          });
        }
      }
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, stepMs));
    }
    return samples;
  }

  // 0.3.6: ролик лица в момент faceNowMs. faceClips уже в переставленном
  // порядке; тот же алгоритм, что в agent-orbit.ts — проверяем детерминизм.
  function faceClipAt(avatar) {
    const clips = String(avatar.faceClips).split(",").map((part) => {
      const [expression, motion, ms] = part.split(":");
      return { expression, motion, ms: Number(ms) };
    });
    const total = clips.reduce((sum, clip) => sum + clip.ms, 0);
    let t = (avatar.faceNowMs + avatar.facePhase) % total;
    for (const clip of clips) {
      if (t < clip.ms) return clip;
      t -= clip.ms;
    }
    return clips[clips.length - 1];
  }

  // Реальные габариты аватаров в координатах viewBox по data-agent-key:
  // центр bbox обязан лежать на радиусе орбиты от центра станции.
  function avatarViewboxBoxes(node) {
    const boxes = new Map();
    node.querySelectorAll("[data-agent-avatar]").forEach((el) => {
      boxes.set(el.dataset.agentKey, elementViewboxBox(node, el));
    });
    return boxes;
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

  // SMIL не гасится CSS-выключателями, поэтому считаем его отдельно: при
  // reduce/always-reduce JS обязан создавать ноль таких элементов.
  function smilElements(node) {
    return node.querySelectorAll("animate, animateMotion, animateTransform").length;
  }

  // Геометрия: ни одна подпись узла не должна пересекаться с линией карты.
  // Линии сэмплируются по длине (getPointAtLength), подписи приводятся к
  // пользовательской системе координат SVG — грубый bbox кривой дал бы ложные
  // пересечения из-за контрольных точек.
  function labelEdgeOverlaps(node) {
    const svg = node.querySelector(".map-svg");
    if (svg === null) return [];
    const hits = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    const labels = [...node.querySelectorAll(".map-node-name, .map-node-status")]
      .map((el) => rectViewboxBox(node, el.getBoundingClientRect()))
      .filter((box) => box !== null);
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

  // Красный счётчик ошибок: текст, длина, шрифт и габариты внутри красного круга.
  const assertFaultBadge = (prefix, state, expected, tolerance = 0.5) => {
    const style = state.alertStyles.length === 1 ? state.alertStyles[0] : null;
    const badge = state.alertBadgeBox;
    assert(`${prefix}-shown`,
      state.alertBadges === 1 && JSON.stringify(state.alerts) === JSON.stringify([expected.text]),
      `alerts=${JSON.stringify(state.alerts)}`);
    assert(`${prefix}-style`,
      style !== null && style.text === expected.text && style.len === expected.len
        && (style.stroke === "none" || style.strokeWidth === "0px") && style.fontSize === expected.fontSize,
      `style=${JSON.stringify(style)}`);
    const box = style?.box ?? null;
    assert(`${prefix}-inside`,
      badge !== null && box !== null
        && [[box.x, box.y], [box.x + box.w, box.y], [box.x, box.y + box.h], [box.x + box.w, box.y + box.h]]
          .every(([x, y]) => Math.hypot(x - badge.cx, y - badge.cy) <= badge.r + tolerance),
      `badge=${JSON.stringify(badge)} box=${JSON.stringify(box)} tol=${String(tolerance)}`);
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
    if (!node.URL.startsWith(`${location.origin}/panel.html`) || panelDocument) return;
    panelDocument = node;
    const motionParam = params.get("motion");
    const forceSystemFull = params.get("systemfull") === "1";
    if (motionParam !== null || forceSystemFull) {
      // Принудительное значение prefers-reduced-motion до первого рендера.
      // full — хост может отдавать reduce, тогда тем же поздним !important
      // возвращаем работу анимациям (только QA-стенд, не продукт).
      // systemfull=1 — принудительно полные анимации БЕЗ стендовой вставки:
      // продукт решает сам (для сценария атрибута reduce).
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
      if (motionParam === "full") {
        const style = node.createElement("style");
        // Только орбита — её анимация остаётся CSS. Стрелки, пульсы, кольцо
        // ответа и трасса переведены на SMIL: дублировать их CSS поверх нельзя.
        style.textContent = `
@media (prefers-reduced-motion: reduce) {
  .map-edge { transition: stroke-width 0.4s ease !important; }
  .map-working-orbit { animation: lm-spin 1.6s linear infinite !important; }
}`;
        node.head.append(style);
      }
      if (motionParam === "reduce") {
        // Полная имитация системного reduce: CSS-медиазапрос, в отличие от
        // window.matchMedia, подменой не меняется, поэтому гасим анимации явно.
        // Атрибут always важнее системы — его исключение сохраняем.
        const style = node.createElement("style");
        style.textContent = `html:not([data-lot-map-motion="always"]) * { animation: none !important; transition: none !important; }`;
        node.head.append(style);
      }
    }
    log("panel-load", { width, height: frame.getBoundingClientRect().height });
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
      rpcRequestIds.push(id);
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
      "map-narrow", "map-empty", "map-list", "map-compact", "map-unknown-label",
      "motion-pulse-out", "pulse-cascade-three", "pulse-click-trigger", "motion-pulse-back", "motion-answer-ring", "motion-breathing",
      "motion-worn-spokes", "motion-route", "motion-clocks", "motion-reduced-motion",
      "motion-orbit", "motion-orbit-reduce", "motion-orbit-narrow",
      "motion-always", "motion-reduce", "feed-newest-first",
      "live-model-writing", "model-activity", "model-activity-frame", "live-turn-ended", "badge-boundary", "badges-fault-boundary", "refresh-manual",
      "rpc-deny-recover", "rpc-no-response", "rpc-no-response-late", "rpc-no-response-poll",
      "render-icons", "render-badges", "render-curves", "motion-working-hands",
      "time-local-no-z", "events-only-scroll", "model-name-center", "ring-auto-window",
      "feed-action-detail", "map-size-stable", "model-gap-thinking", "agents-running",
      "agents-orbit-one", "agents-orbit-three", "agents-orbit-cap", "agents-orbit-done",
      "agents-orbit-disappear", "agents-orbit-toolcall", "agents-orbit-reduce",
      "agents-orbit-compact", "agents-orbit-narrow", "agents-orbit-wide",
      "agents-faces-order", "agents-eyes-desync", "agents-faces-rich", "agents-faces-live",
      "agents-orbit-colors",
      "badges-fault-two", "badges-fault-three",
      "badges-fault-two-digits", "badges-fault-three-digits",
    ].includes(caseName)) {
      await finish("SKIP", `unknown case ${caseName}`);
      return;
    }
    status.textContent = "Running: " + caseName;
    const motionAttr = params.get("motionattr");
  const slowTimers = params.get("slow") === "1";
  const forceSystemFull = params.get("systemfull") === "1";
  const panelQuery = new URLSearchParams();
  if (motionAttr !== null) panelQuery.set("motionattr", motionAttr);
  if (slowTimers) panelQuery.set("slow", "1");
  if (forceSystemFull) panelQuery.set("systemfull", "1");
  const queryString = panelQuery.toString();
  frame.src = queryString === "" ? "/panel.html" : `/panel.html?${queryString}`;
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

    if (caseName === "map-unknown-label") {
      // 0.3.7: неактивная станция (агрегат unknown, событий нет) не получает
      // видимой подписи «нет данных» под узлом; остальные статусы и класс узла
      // остаются. Событие на станции с unknown-агрегатом даёт подпись по
      // последнему событию, как и раньше.
      const statusById = {
        ...NORMAL_STATION_STATUS,
        shell: "unknown",
        browser: "unknown",
        agents: "unknown",
        other: "unknown",
      };
      const initial = snap({
        epoch: "synthetic-unknown-label", revision: 1, statusById,
        events: [ev("k-unknown-you", "you", "station.you", "userMessage", "done", 1)],
      });
      plan = [initial];
      send(first.id, initial);
      const state = await waitFor(() => (boardState().ready && boardState().stations === 10 ? boardState() : null), "карта unknown");
      const byStation = new Map(state.stationNodes.map((entry) => [entry.station, entry]));
      const hidden = ["shell", "browser", "agents", "other"];
      const shown = ["you", "model", "files", "network", "memory", "skills"];
      assert("unknown-label-hidden",
        hidden.every((id) => byStation.get(id)?.statusText === ""),
        `статусы=${JSON.stringify(state.stationNodes.map((entry) => [entry.station, entry.statusText]))}`);
      assert("unknown-label-class-kept",
        hidden.every((id) => (byStation.get(id)?.classes ?? "").split(/\s+/).includes("st-unknown")),
        `классы=${JSON.stringify(state.stationNodes.map((entry) => [entry.station, entry.classes]))}`);
      assert("unknown-label-others-kept",
        state.statusTexts.length === shown.length && shown.every((id) => (byStation.get(id)?.statusText ?? "") !== ""),
        `статусы=${JSON.stringify(state.stationNodes.map((entry) => [entry.station, entry.statusText]))}`);
      assert("unknown-label-no-unknown-text",
        state.statusTexts.every((text) => text !== "нет данных" && text !== "unknown"),
        `статусы=${JSON.stringify(state.statusTexts)}`);
      // Всплывающая подсказка остаётся: доступность не скрывает отсутствие данных.
      const shellTitle = doc().querySelector('.map-station[data-station="shell"] title')?.textContent ?? null;
      assert("unknown-label-title-kept", shellTitle !== null && shellTitle.includes("нет данных"),
        `title=${String(shellTitle)}`);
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
      const mapTopBefore = boardState().mapTop;
      doc().querySelector(".events-rows").scrollTop = 160;
      // Три тика опроса: начальный запрос + три ответа на опросы.
      const ticks = await waitFor(() => {
        if (replyCount < 4) return null;
        const s = boardState();
        return s.activeAction === "view-list" && s.eventsScrollTop === 160 ? s : null;
      }, "три тика опроса", 9000);
      assert("focus-kept", ticks.activeAction === "view-list", `activeElement=${ticks.activeAction}`);
      assert("scroll-kept", ticks.eventsScrollTop === 160, `eventsScrollTop=${String(ticks.eventsScrollTop)}`);
      assert("map-top-stable", Math.abs((ticks.mapTop ?? 0) - (mapTopBefore ?? 0)) < 0.5,
        `mapTop ${String(mapTopBefore)} → ${String(ticks.mapTop)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "motion-pulse-out") {
      const rev1 = snap({ epoch: "synthetic-pulse-out", revision: 1, events: [ev("k-base", "files", "tool.file-read", "toolCall", "done", 1)] });
      plan = [rev1];
      send(first.id, rev1);
      await waitFor(() => (boardState().ready && boardState().stations === 10 ? boardState() : null), "pulse base");
      // Свежие часы + принудительный рендер через Refresh: возраст пульса ≈ 0,
      // как на момент отрисовки в оригинале.
      const rev2 = snap({
        epoch: "synthetic-pulse-out", revision: 2,
        events: [ev("k-base", "files", "tool.file-read", "toolCall", "done", 1), evNow("k-new", "shell", "tool.bash", "toolCall", "running", 0)],
      });
      plan = [rev2];
      doc().querySelector('[data-action="refresh"]').click();
      const lit = await waitFor(() => {
        const s = boardState();
        return s.pulseOut > 0 ? s : null;
      }, "пульс «туда» после нового события");
      assert("motion-pulse-out-present", lit.pulseOut >= 1, `pulses=${String(lit.pulseOut)}`);
      assert("motion-pulse-out-three-circles",
        doc().querySelectorAll(".map-pulse--out circle").length === 3,
        `circles=${String(doc().querySelectorAll(".map-pulse--out circle").length)}`);
      assert("motion-pulse-out-ripple", doc().querySelectorAll(".map-ripple").length >= 1, "рябь в точке прилёта");
      assert("motion-pulse-out-station", JSON.stringify(lit.highlightStations) === JSON.stringify(["shell"]),
        `stations=${JSON.stringify(lit.highlightStations)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "pulse-cascade-three") {
      // Паритет с оригиналом (hooks/draw.ts:65-79): три кружка
      // r=3.8*(1-0.27k), begin=k*45-age, dur=800, пик 1-0.36k; DOM-порядок от
      // маленькой к большой; зазор ≈ 45 мс пути.
      const rev1 = snap({ epoch: "synthetic-pulse-cascade", revision: 1, events: [ev("k-base", "files", "tool.file-read", "toolCall", "done", 1)] });
      plan = [rev1];
      send(first.id, rev1);
      await waitFor(() => (boardState().ready && boardState().stations === 10 ? boardState() : null), "каскад base");
      const rev2 = snap({
        epoch: "synthetic-pulse-cascade", revision: 2,
        events: [ev("k-base", "files", "tool.file-read", "toolCall", "done", 1), evNow("k-new", "shell", "tool.bash", "toolCall", "running", 0)],
      });
      plan = [rev2];
      doc().querySelector('[data-action="refresh"]').click();
      await waitFor(() => (boardState().pulseOut > 0 ? boardState() : null), "каскад пульса");
      const groups = [...doc().querySelectorAll(".map-pulse--out")];
      assert("pulse-cascade-three-groups", groups.length === 1, `groups=${String(groups.length)}`);
      const group = groups[0];
      const pathLength = Number(group.dataset.pulsePathLength);
      const stagger = Number(group.dataset.pulseStaggerMs);
      assert("pulse-cascade-three-stagger", stagger === 90, `stagger=${String(stagger)}`);
      const dots = [...group.querySelectorAll("circle")];
      assert("pulse-cascade-three-count", dots.length === 3, `circles=${String(dots.length)}`);
      const domIndices = dots.map((dot) => Number(dot.dataset.pulseIndex));
      assert("pulse-cascade-three-dom-order",
        domIndices.join(",") === "2,1,0",
        `dom=${JSON.stringify(domIndices)} (оригинал рисует маленькую→большую)`);
      const rows = [...dots]
        .sort((a, b) => Number(a.dataset.pulseIndex) - Number(b.dataset.pulseIndex))
        .map((dot) => ({
          index: Number(dot.dataset.pulseIndex),
          delayMs: Number(dot.dataset.pulseDelayMs),
          animationDelayMs: (() => {
            const value = getComputedStyle(dot).animationDelay;
            return Number(value.replace("s", "")) * 1000;
          })(),
          radius: Number(dot.getAttribute("r")),
        }));
      assert("pulse-cascade-three-radii",
        rows.map((row) => row.radius).join(",") === "3.8,2.8,1.7",
        `radii=${rows.map((row) => row.radius).join(",")}`);
      // begin = k*45 - age: относительные сдвиги ровно 45 мс, лидер не в будущем.
      const steps = rows.slice(1).map((row, index) => row.delayMs - rows[index].delayMs);
      assert("pulse-cascade-three-steps",
        steps.length === 2 && steps.every((step) => Math.abs(step - 90) <= 2),
        `steps=${JSON.stringify(steps)}`);
      assert("pulse-cascade-three-age-compensated", rows[0].delayMs <= 1,
        `leaderDelay=${String(rows[0].delayMs)}`);
      assert("pulse-cascade-three-animation-delay",
        rows.every((row) => Math.abs(row.animationDelayMs - row.delayMs) <= 2),
        `animationDelay=${JSON.stringify(rows.map((row) => row.animationDelayMs))}`);

      // Фактический зазор: серии экранных позиций в координатах viewBox.
      const origin = { x: Number(dots[0].getAttribute("cx")), y: Number(dots[0].getAttribute("cy")) };
      const dx = Number.parseFloat(dots[0].style.getPropertyValue("--lm-pulse-dx")) || 0;
      const dy = Number.parseFloat(dots[0].style.getPropertyValue("--lm-pulse-dy")) || 0;
      const dirLength = Math.hypot(dx, dy) || 1;
      const project = (point) => ((point.x - origin.x) * dx + (point.y - origin.y) * dy) / dirLength;
      const samples = await samplePulseGaps();
      const visible01 = samples.filter((sample) => sample.op[0] > 0.1 && sample.op[1] > 0.1);
      const visible12 = samples.filter((sample) => sample.op[1] > 0.1 && sample.op[2] > 0.1);
      const expectedGap = (stagger / 800) * pathLength;
      assert("pulse-cascade-three-live-samples", samples.length > 0, `samples=${String(samples.length)}`);
      assert("pulse-cascade-three-live-gap01",
        visible01.length > 0 && Math.min(...visible01.map((sample) => sample.g01)) >= expectedGap * 0.5,
        `gaps=${JSON.stringify(visible01.map((sample) => Math.round(sample.g01)))} expected=${expectedGap.toFixed(2)}`);
      assert("pulse-cascade-three-live-gap12",
        visible12.length > 0 && Math.min(...visible12.map((sample) => sample.g12)) >= expectedGap * 0.5,
        `gaps=${JSON.stringify(visible12.map((sample) => Math.round(sample.g12)))} expected=${expectedGap.toFixed(2)}`);
      const mean01 = visible01.reduce((sum, sample) => sum + sample.g01, 0) / Math.max(1, visible01.length);
      const mean12 = visible12.reduce((sum, sample) => sum + sample.g12, 0) / Math.max(1, visible12.length);
      assert("pulse-cascade-three-live-target",
        visible01.length > 0 && visible12.length > 0
          && Math.abs(mean01 - expectedGap) <= 2 && Math.abs(mean12 - expectedGap) <= 2,
        `mean01=${mean01.toFixed(2)} mean12=${mean12.toFixed(2)} expected=${expectedGap.toFixed(2)}`);
      // Порядок проверяем попарно: лидер гаснет раньше, чем стартует маленькая.
      const order01 = visible01.every((sample) => project(sample.pts[0]) > project(sample.pts[1]));
      const order12 = visible12.every((sample) => project(sample.pts[1]) > project(sample.pts[2]));
      assert("pulse-cascade-three-live-order",
        visible01.length > 0 && visible12.length > 0 && order01 && order12,
        `order01=${String(order01)} order12=${String(order12)} proj01=${JSON.stringify(visible01.slice(0, 3).map((sample) => sample.pts.map((point) => Math.round(project(point)))))} proj12=${JSON.stringify(visible12.slice(0, 3).map((sample) => sample.pts.map((point) => Math.round(project(point)))))}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "pulse-click-trigger") {
      // 0.3.6: клик по станции — ручной пульс «туда» тем же механизмом.
      const rev = snap({
        epoch: "synthetic-pulse-click", revision: 1,
        statusById: { ...NORMAL_STATION_STATUS, shell: "active" },
        events: [ev("k-base", "files", "tool.file-read", "toolCall", "done", 1)],
      });
      plan = [rev];
      send(first.id, rev);
      await waitFor(() => (boardState().ready && boardState().stations === 10 ? boardState() : null), "клик base");
      assert("pulse-click-none-before", boardState().pulseOut === 0, `pulses=${String(boardState().pulseOut)}`);
      const station = doc().querySelector('.map-station[data-station="shell"]');
      assert("pulse-click-station-present", station !== null, "станция shell на карте");
      station.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      const lit = await waitFor(() => (boardState().pulseOut > 0 ? boardState() : null), "пульс после клика");
      assert("pulse-click-present", lit.pulseOut === 1, `pulses=${String(lit.pulseOut)}`);
      assert("pulse-click-three-circles",
        doc().querySelectorAll(".map-pulse--out circle").length === 3,
        `circles=${String(doc().querySelectorAll(".map-pulse--out circle").length)}`);
      assert("pulse-click-highlight", JSON.stringify(lit.highlightStations) === JSON.stringify(["shell"]),
        `stations=${JSON.stringify(lit.highlightStations)}`);
      const samples = await samplePulseGaps();
      const visible01 = samples.filter((sample) => sample.op[0] > 0.1 && sample.op[1] > 0.1);
      const visible12 = samples.filter((sample) => sample.op[1] > 0.1 && sample.op[2] > 0.1);
      const group = doc().querySelector(".map-pulse--out");
      const pathLength = Number(group?.dataset.pulsePathLength ?? "0");
      const staggerMs = Number(group?.dataset.pulseStaggerMs ?? "90");
      const expectedGap = (staggerMs / 800) * pathLength;
      const mean01 = visible01.reduce((sum, sample) => sum + sample.g01, 0) / Math.max(1, visible01.length);
      assert("pulse-click-live-gap",
        group !== null && visible01.length > 0 && visible12.length > 0
          && Math.abs(mean01 - expectedGap) <= 2
          && Math.min(...visible12.map((sample) => sample.g12)) >= expectedGap * 0.5,
        `mean01=${mean01.toFixed(2)} expected=${expectedGap.toFixed(2)} gaps12=${JSON.stringify(visible12.map((sample) => Math.round(sample.g12)))}`);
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
      // Возврат — один кружок (спецоднение к оригиналу), красный при ошибке.
      assert("motion-pulse-back-single",
        doc().querySelectorAll(".map-pulse--back circle animateMotion").length === 1,
        `animateMotion=${String(doc().querySelectorAll(".map-pulse--back circle animateMotion").length)}`);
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
      // Новый износ: 1 + 2.6*log2(1+5)/7 ≈ 1.96.
      assert("motion-worn-spokes-value", Math.abs(state.edgeWidths["model-files"] - 1.96) < 0.05,
        `files width=${String(state.edgeWidths["model-files"])} (ожидание ~1.96)`);
      assert("motion-worn-spokes-overlay",
        doc().querySelectorAll(".map-edge-worn[data-station='files']").length === 1
          && doc().querySelector(".map-edge-worn[data-station='files']")?.style.getPropertyValue("opacity") !== "",
        "цветная линия поверх спицы");
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "motion-route") {
      const rev = snap({
        epoch: "synthetic-route", revision: 1,
        events: [
          evNow("k-you", "you", "station.you", "userMessage", "done", -25),
          evNow("k-model", "model", "station.model", "modelTurn", "done", -20),
          evNow("k-files", "files", "tool.file-read", "toolCall", "done", -15),
          evNow("k-shell", "shell", "tool.bash", "toolCall", "done", -10),
          evNow("k-network", "network", "tool.web-fetch", "toolCall", "done", -5),
        ],
      });
      plan = [rev];
      send(first.id, rev);
      // you, files, shell, network (model исключён) → 4 станции, 3 звена.
      await waitFor(() => (boardState().ready && boardState().routeLinks === 3 ? boardState() : null), "трасса маршрута");
      const state = boardState();
      assert("motion-route-links", state.routeLinks === 3, `links=${String(state.routeLinks)}`);
      assert("motion-route-stops", state.routeLinks <= 7, `links=${String(state.routeLinks)}`);
      assert("motion-route-curved", state.curveLegs === state.routeLinks,
        `curve=${String(state.curveLegs)} из ${String(state.routeLinks)}`);
      const headEl = [...doc().querySelectorAll(".map-route-link")].at(-1);
      const head = state.routeLegs.at(-1);
      assert("motion-route-head-draw",
        head !== undefined && head.width === "1.5" && head.dashoffset === "1"
          && headEl?.querySelector("animate") !== null,
        `head=${JSON.stringify(head)}`);
      assert("motion-route-head-dot", state.routeDots.length === 1 && state.routeDots[0] === "2.4",
        `dots=${JSON.stringify(state.routeDots)}`);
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
      assert("motion-clocks-handarcs", state.handArcs === 2,
        `handArcs=${String(state.handArcs)} (dasharray "1 1" + animate)`);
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
      assert("motion-reduced-motion-no-smil", state.smil === 0, `smil=${String(state.smil)}`);
      assert("motion-reduced-motion-no-pulses", state.pulseOut === 0 && state.pulseBack === 0 && state.answerRings === 0,
        `pulses=${String(state.pulseOut)}/${String(state.pulseBack)} rings=${String(state.answerRings)}`);
      assert("motion-reduced-motion-no-clocks", state.clocks === 0, `clocks=${String(state.clocks)}`);
      // 0.3.7: у неактивной станции (other: unknown, без событий) видимой
      // подписи нет — остаются девять непустых статусов, класс st-unknown на месте.
      const otherNode = state.stationNodes.find((entry) => entry.station === "other");
      assert("motion-reduced-motion-status-text",
        state.statusTexts.length === 9 && state.statusTexts.every((text) => text.length > 0),
        `статусы=${JSON.stringify(state.statusTexts)}`);
      assert("motion-reduced-motion-unknown-label-hidden", otherNode?.statusText === "",
        `other statusText=${String(otherNode?.statusText)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "motion-orbit") {
      // Кольцо «модель думает» (0.3.4). Запуск с motion=full (система может
      // быть reduce — стенд возвращает анимации). Кольцо внутри ядра, радиус
      // больше дуги контекста, матрица transform меняется, дуга неподвижна;
      // после успокоения модели кольца нет.
      const turn = ev("k-orbit", "model", "station.model", "modelTurn", "running", 3);
      const done = { ...turn, status: "done" };
      const ring = { status: "measured", numerator: 50, denominator: 200 };
      const rev1 = snap({ epoch: "synthetic-orbit", revision: 1, events: [turn], ring });
      const rev2 = snap({ epoch: "synthetic-orbit", revision: 2, events: [done], ring });
      hold = true;
      plan = [rev2];
      send(first.id, rev1);
      const lit = await waitFor(() => {
        const s = boardState();
        return s.ready && s.workingOrbit > 0 ? s : null;
      }, "кольцо работает");
      assert("motion-orbit-present", lit.workingOrbit === 1, `orbit=${String(lit.workingOrbit)}`);
      assert("motion-orbit-inside-model",
        doc().querySelector('.map-station[data-station="model"] .map-working-orbit') !== null,
        "кольцо внутри g[data-station=model]");
      assert("motion-orbit-radius-beyond-context", (() => {
        const orbit = doc().querySelector(".map-working-orbit");
        const arc = doc().querySelector(".map-ring-arc");
        if (orbit === null || arc === null) return false;
        return Number(orbit.getAttribute("r")) > Number(arc.getAttribute("r"));
      })(), "радиус кольца больше дуги контекста");
      const t1 = lit.orbitTransform;
      const dash1 = doc().querySelector(".map-ring-arc")?.style.getPropertyValue("stroke-dasharray") ?? null;
      await new Promise((resolve) => setTimeout(resolve, 200));
      const after = boardState();
      assert("motion-orbit-rotates", t1 !== null && after.orbitTransform !== null && t1 !== after.orbitTransform,
        `transform ${String(t1)} → ${String(after.orbitTransform)}`);
      assert("motion-orbit-context-arc-still",
        after.ringArc === 1
          && (doc().querySelector(".map-ring-arc")?.style.getPropertyValue("stroke-dasharray") ?? null) === dash1,
        "дуга контекста на месте и неподвижна");
      const calm = await waitFor(() => {
        const s = boardState();
        return s.ready && s.workingOrbit === 0 ? s : null;
      }, "кольцо снято после успокоения");
      assert("motion-orbit-removed", calm.workingOrbit === 0, `orbit=${String(calm.workingOrbit)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "motion-orbit-reduce" || caseName === "motion-orbit-narrow") {
      // Кольца нет при принудительном reduce и в узкой компоновке (ядра нет).
      const narrow = caseName === "motion-orbit-narrow";
      const turn = ev("k-orbit", "model", "station.model", "modelTurn", "running", 3);
      const rev = snap({ epoch: "synthetic-orbit-off", revision: 1, events: [turn] });
      plan = [rev];
      send(first.id, rev);
      await waitFor(() => {
        const s = boardState();
        return s.ready && s.stations === 10 ? s : null;
      }, narrow ? "узкая компоновка с работающей моделью" : "снимок при reduce");
      await new Promise((resolve) => setTimeout(resolve, 400));
      const state = boardState();
      assert(narrow ? "motion-orbit-narrow-absent" : "motion-orbit-reduce-absent",
        state.workingOrbit === 0, `orbit=${String(state.workingOrbit)}`);
      // В узкой компоновке ядра нет, но станция модели — обычный узел, поэтому
      // её ореол/стрелки (SMIL) законны; при reduce SMIL запрещён.
      if (!narrow) assert("motion-orbit-reduce-no-smil", state.smil === 0, `smil=${String(state.smil)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "motion-always") {
      // Системный reduce (motion=reduce) + атрибут always от сервера: атрибут
      // важнее системы — анимации есть, кольцо вращается.
      const turn = ev("k-always", "model", "station.model", "modelTurn", "running", 3);
      const rev = snap({ epoch: "synthetic-always", revision: 1, events: [turn] });
      plan = [rev];
      send(first.id, rev);
      const lit = await waitFor(() => {
        const s = boardState();
        return s.ready && s.animated > 0 && s.workingOrbit > 0 ? s : null;
      }, "анимации при always поверх системного reduce");
      assert("motion-always-animated", lit.animated > 0, `animated=${String(lit.animated)}`);
      const t1 = lit.orbitTransform;
      await new Promise((resolve) => setTimeout(resolve, 200));
      const t2 = boardState().orbitTransform;
      assert("motion-always-orbit-rotates", t1 !== null && t2 !== null && t1 !== t2,
        `transform ${String(t1)} → ${String(t2)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "motion-reduce") {
      // Системный full (systemfull=1) + атрибут reduce: анимируемых элементов
      // ноль — атрибут гасит анимации независимо от системы.
      const rev = snap({
        epoch: "synthetic-reduce-attr", revision: 1,
        events: [ev("k-red", "files", "tool.file-read", "toolCall", "running", 3)],
      });
      plan = [rev];
      send(first.id, rev);
      await waitFor(() => {
        const s = boardState();
        return s.ready && s.stations === 10 ? s : null;
      }, "снимок при принудительном reduce");
      await new Promise((resolve) => setTimeout(resolve, 300));
      const state = boardState();
      assert("motion-reduce-no-animated", state.animated === 0, `animated=${String(state.animated)}`);
      assert("motion-reduce-no-smil", state.smil === 0, `smil=${String(state.smil)}`);
      assert("motion-reduce-no-orbit", state.workingOrbit === 0, `orbit=${String(state.workingOrbit)}`);
      assert("motion-reduce-no-effects",
        state.pulseOut === 0 && state.pulseBack === 0 && state.answerRings === 0 && state.clocks === 0,
        "ни пульсов, ни колец, ни стрелок");
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "feed-newest-first") {
      // Лента «новые сверху» (0.3.4): порядок DOM — от нового к старому, у
      // строк есть data-event-key; при добавлении новых событий сверху
      // просматриваемая строка остаётся на месте (якорь прокрутки). Лента из
      // 60 строк — чтобы прокрутка действительно была.
      const events = [];
      for (let index = 0; index < 60; index += 1) {
        events.push(ev(`k-old-${String(index)}`, "files", "tool.file-read", "toolCall", "done", index + 1));
      }
      const rev1 = snap({ epoch: "synthetic-feed", revision: 1, events });
      plan = [rev1];
      send(first.id, rev1);
      const state = await waitFor(() => {
        const s = boardState();
        return s.ready && s.feedKeys.length === 60 ? s : null;
      }, "лента из 60 строк");
      assert("feed-newest-first",
        JSON.stringify(state.feedKeys.slice(0, 3)) === JSON.stringify(["k-old-59", "k-old-58", "k-old-57"]),
        `первые=${JSON.stringify(state.feedKeys.slice(0, 3))}`);
      assert("feed-keys-attached", doc().querySelectorAll("[data-event-key]").length === 60,
        "у строк ленты есть data-event-key");
      const anchorRow = doc().querySelector('[data-event-key="k-old-30"]');
      doc().querySelector(".events-rows").scrollTop = 160;
      await new Promise((resolve) => setTimeout(resolve, 120));
      const beforeTop = anchorRow.getBoundingClientRect().top;
      const beforeScroll = boardState().eventsScrollTop;
      assert("feed-scrolled", beforeScroll > 0, `eventsScrollTop=${String(beforeScroll)}`);
      const rev2 = snap({
        epoch: "synthetic-feed", revision: 2,
        events: [...events, ev("k-newer-1", "memory", "tool.memory", "toolCall", "done", 61),
          ev("k-newer-2", "agents", "tool.agent", "toolCall", "done", 62)],
      });
      plan = [rev2];
      const moved = await waitFor(() => {
        const s = boardState();
        return s.ready && s.feedKeys[0] === "k-newer-2" ? s : null;
      }, "две новые строки сверху");
      const afterTop = doc().querySelector('[data-event-key="k-old-30"]').getBoundingClientRect().top;
      assert("feed-anchor-kept", Math.abs(afterTop - beforeTop) < 1.5,
        `top ${beforeTop.toFixed(1)} → ${afterTop.toFixed(1)}, eventsScrollTop ${String(beforeScroll)} → ${String(moved.eventsScrollTop)}`);
      assert("feed-newest-first-after",
        JSON.stringify(moved.feedKeys.slice(0, 3)) === JSON.stringify(["k-newer-2", "k-newer-1", "k-old-59"]),
        `первые=${JSON.stringify(moved.feedKeys.slice(0, 3))}`);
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

    if (caseName === "model-activity") {
      // 0.3.7: подпись станции «Модель» из modelActivity (queue/thinking/
      // writing/pause); отсутствие поля — фолбэк на статус («пишет ответ»).
      const modelIndex = STATIONS.indexOf("model");
      const nodeLabel = { queue: "в очереди", thinking: "думает", writing: "пишет ответ", pause: "пауза" };
      const nowLabel = { thinking: "Модель думает", writing: "Модель пишет", pause: "Модель на паузе" };
      let firstSend = true;
      const deliver = (rev) => {
        if (firstSend) {
          firstSend = false;
          send(first.id, rev);
        } else {
          plan = [rev];
        }
      };
      for (const activity of ["queue", "thinking", "writing", "pause"]) {
        const epoch = `synthetic-activity-${activity}`;
        deliver(snap({
          epoch, revision: 1,
          modelActivity: activity,
          events: [
            ev("k-you", "you", "station.you", "userMessage", "done", 10),
            ev("k-model", "model", "station.model", "modelTurn", activity === "queue" ? "done" : "running", 11),
          ],
        }));
        const state = await waitFor(() => {
          const s = boardState();
          return s.ready && s.binding === `epoch=${epoch} rev=1` ? s : null;
        }, `модель: ${activity}`);
        assert(`activity-${activity}-node`, state.statusTexts[modelIndex] === nodeLabel[activity],
          `status=${String(state.statusTexts[modelIndex])} (ожидание ${nodeLabel[activity]})`);
        if (activity === "queue") {
          assert("activity-queue-now-absent",
            state.nowLine === null || !state.nowLine.includes("Модель"),
            `nowLine=${String(state.nowLine)}`);
        } else {
          assert(`activity-${activity}-now`,
            state.nowLine !== null && state.nowLine.includes(nowLabel[activity]),
            `nowLine=${String(state.nowLine)}`);
        }
      }
      deliver(snap({
        epoch: "synthetic-activity-absent", revision: 1,
        events: [
          ev("k-you", "you", "station.you", "userMessage", "done", 10),
          ev("k-model", "model", "station.model", "modelTurn", "running", 11),
        ],
      }));
      const absentState = await waitFor(() => {
        const s = boardState();
        return s.ready && s.binding === "epoch=synthetic-activity-absent rev=1" ? s : null;
      }, "модель без modelActivity");
      assert("activity-absent-fallback", absentState.statusTexts[modelIndex] === "пишет ответ",
        `status=${String(absentState.statusTexts[modelIndex])}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "model-activity-frame") {
      // Кадр для одного значения modelActivity: ?activity=queue|thinking|writing|pause.
      const activity = params.get("activity") ?? "thinking";
      const rev = snap({
        epoch: `synthetic-activity-frame-${activity}`, revision: 1,
        modelActivity: activity,
        events: [
          ev("k-you", "you", "station.you", "userMessage", "done", 10),
          ev("k-model", "model", "station.model", "modelTurn", activity === "queue" ? "done" : "running", 11),
        ],
      });
      plan = [rev];
      send(first.id, rev);
      await waitFor(() => {
        const s = boardState();
        return s.ready && s.binding === `epoch=synthetic-activity-frame-${activity} rev=1` ? s : null;
      }, `кадр модели: ${activity}`);
      await finish("PASS", `activity=${activity}`);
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

    if (caseName === "rpc-no-response") {
      // Хост не отвечает вовсе (0.3.4): тайм-аут RPC 45 с сжат серверной
      // вставкой до 300 мс. Просроченный запрос не должен висеть: rpc-failed,
      // подсказка, кнопка «Обновить», остановленный опрос; поздний ответ этой
      // попытки отбрасывается; «Обновить» с успешным ответом восстанавливает.
      const failed = await waitFor(() => {
        const s = boardState();
        return s.ready && s.badgeClass?.includes("fail") && s.note !== null ? s : null;
      }, "rpc-failed после тайм-аута", 10000);
      assert("rpc-no-response-failed", failed.badgeClass?.includes("fail") === true, `badge=${String(failed.badgeText)}`);
      assert("rpc-no-response-hint",
        failed.note !== null && failed.note.includes("Обновить") && failed.note.includes("get_board"),
        `note=${String(failed.note)}`);
      assert("rpc-no-response-refresh", failed.refreshButton === true, "кнопка «Обновить» на месте");
      const requestsAtFail = rpcRequests;
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS * 2 + 800));
      assert("rpc-no-response-poll-stopped", rpcRequests === requestsAtFail,
        `rpc за 2+ интервала=${String(rpcRequests)}`);
      // Поздний ответ просроченной попытки не применяется.
      const lateSnap = snap({
        epoch: "synthetic-late-after-timeout", revision: 1,
        events: [ev("k-late", "shell", "tool.bash", "toolCall", "done", 1)],
      });
      send(first.id, lateSnap);
      await new Promise((resolve) => setTimeout(resolve, 400));
      const afterLate = boardState();
      assert("rpc-no-response-late-ignored",
        afterLate.badgeClass?.includes("fail") === true
          && afterLate.binding !== "epoch=synthetic-late-after-timeout rev=1",
        `badge=${String(afterLate.badgeText)} binding=${String(afterLate.binding)}`);
      // «Обновить» с успешным ответом снимает паузу и возобновляет опрос.
      const readySnap = snap({
        epoch: "synthetic-no-response-recovered", revision: 1,
        events: [ev("k-rec", "model", "station.model", "modelTurn", "running", 1)],
      });
      plan = [readySnap];
      doc().querySelector('[data-action="refresh"]').click();
      const recovered = await waitFor(() => {
        const s = boardState();
        return s.ready && s.badgeClass?.includes("ok")
          && s.binding === "epoch=synthetic-no-response-recovered rev=1" ? s : null;
      }, "восстановление после тайм-аута");
      assert("rpc-no-response-recovered", recovered.badgeClass?.includes("ok") === true,
        `binding=${String(recovered.binding)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "rpc-no-response-late") {
      // Поздний ответ просроченной попытки (замечание приёмки 0.3.4): первый
      // запрос держится стендом → rpc-failed; «Обновить» — второй запрос, тоже
      // держится; стенд отвечает на первый (чужая epoch) — состояние и привязка
      // не меняются; повторное «Обновить» во время второго запроса не даёт
      // нового запроса; ответ на второй → ready и ровно один объединённый
      // запрос. Раньше finally просроченной попытки снимал inflight с новой
      // попытки и отправлял дубликат.
      hold = true;
      plan = [];
      const failed = await waitFor(() => {
        const s = boardState();
        return s.ready && s.badgeClass?.includes("fail") && s.note !== null ? s : null;
      }, "rpc-failed после тайм-аута", 9000);
      assert("rpc-no-response-late-failed", failed.badgeClass?.includes("fail") === true, `badge=${String(failed.badgeText)}`);
      assert("rpc-no-response-late-single-request", rpcRequests === 1, `rpc=${String(rpcRequests)}`);
      doc().querySelector('[data-action="refresh"]').click();
      await waitFor(() => (rpcRequestIds.length >= 2 ? rpcRequestIds[1] : null), "второй запрос", 9000);
      assert("rpc-no-response-late-second-request", rpcRequests === 2, `rpc=${String(rpcRequests)}`);
      // Поздний ответ на первый запрос — с чужой epoch. Ожидания короткие:
      // второй запрос живёт только 300 мс (slow=1), и все шаги должны успеть
      // до его тайм-аута.
      send(rpcRequestIds[0], snap({
        epoch: "synthetic-late-foreign", revision: 1,
        events: [ev("k-late-foreign", "shell", "tool.bash", "toolCall", "done", 1)],
      }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      const afterLate = boardState();
      assert("rpc-no-response-late-ignored",
        afterLate.badgeClass?.includes("fail") === true
          && afterLate.binding !== "epoch=synthetic-late-foreign rev=1",
        `badge=${String(afterLate.badgeText)} binding=${String(afterLate.binding)}`);
      // Повторное «Обновить» во время второго запроса — новый запрос не отправляется.
      doc().querySelector('[data-action="refresh"]').click();
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert("rpc-no-response-late-no-extra-request", rpcRequests === 2, `rpc=${String(rpcRequests)}`);
      // Ответ на второй запрос → ready; после него ровно один объединённый запрос.
      send(rpcRequestIds[1], snap({
        epoch: "synthetic-late-recovered", revision: 1,
        events: [ev("k-late-rec", "model", "station.model", "modelTurn", "running", 1)],
      }));
      const recovered = await waitFor(() => {
        const s = boardState();
        return s.ready && s.badgeClass?.includes("ok")
          && s.binding === "epoch=synthetic-late-recovered rev=1" ? s : null;
      }, "готовность после ответа на второй запрос");
      assert("rpc-no-response-late-recovered", recovered.badgeClass?.includes("ok") === true,
        `binding=${String(recovered.binding)}`);
      const combined = await waitFor(() => (rpcRequests >= 3 ? rpcRequests : null), "объединённый запрос", 2000);
      assert("rpc-no-response-late-one-combined", combined === 3, `rpc=${String(combined)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "rpc-no-response-poll") {
      // Зависший запрос опроса (замечание приёмки 0.3.4): успешный первый
      // снимок, опрос идёт; следующий запрос опроса держится стендом, тик во
      // время полёта выставляет объединённое перечитывание; тайм-аут →
      // rpc-failed, опрос остановлен; «Обновить» → ровно один новый запрос (без
      // дубликата из унаследованного pendingRefresh), опрос возобновлён.
      hold = true;
      plan = [];
      send(first.id, snap({
        epoch: "synthetic-poll-ok", revision: 1,
        events: [
          ev("k-poll-you", "you", "station.you", "userMessage", "done", 1),
          ev("k-poll-model", "model", "station.model", "modelTurn", "running", 2),
        ],
      }));
      await waitFor(() => {
        const s = boardState();
        return s.ready && s.badgeClass?.includes("ok") && s.binding === "epoch=synthetic-poll-ok rev=1" ? s : null;
      }, "начальный снимок");
      await waitFor(() => (rpcRequestIds.length >= 2 ? rpcRequestIds[1] : null), "запрос опроса", 9000);
      assert("rpc-no-response-poll-request-held", rpcRequests === 2, `rpc=${String(rpcRequests)}`);
      const failed = await waitFor(() => {
        const s = boardState();
        return s.ready && s.badgeClass?.includes("fail") && s.note !== null ? s : null;
      }, "rpc-failed после тайм-аута", 9000);
      assert("rpc-no-response-poll-failed", failed.badgeClass?.includes("fail") === true, `badge=${String(failed.badgeText)}`);
      const atFail = rpcRequests;
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS * 2 + 800));
      assert("rpc-no-response-poll-stopped", rpcRequests === atFail, `rpc=${String(rpcRequests)}`);
      doc().querySelector('[data-action="refresh"]').click();
      await waitFor(() => (rpcRequestIds.length >= 3 ? rpcRequestIds[2] : null), "запрос после «Обновить»", 9000);
      assert("rpc-no-response-poll-single", rpcRequests === 3, `rpc=${String(rpcRequests)}`);
      send(rpcRequestIds[2], snap({
        epoch: "synthetic-poll-recovered", revision: 1,
        events: [ev("k-poll-rec", "model", "station.model", "modelTurn", "running", 3)],
      }));
      const recovered = await waitFor(() => {
        const s = boardState();
        return s.ready && s.badgeClass?.includes("ok")
          && s.binding === "epoch=synthetic-poll-recovered rev=1" ? s : null;
      }, "готовность после «Обновить»");
      assert("rpc-no-response-poll-recovered", recovered.badgeClass?.includes("ok") === true,
        `binding=${String(recovered.binding)}`);
      // Дубликата нет: следующий запрос приходит только от возобновлённого
      // опроса (интервал сжат до 200 мс, поэтому окно 100 мс его не ловит).
      const atRecovery = rpcRequests;
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert("rpc-no-response-poll-no-duplicate", rpcRequests === atRecovery,
        `rpc=${String(rpcRequests)} (сразу после восстановления ${String(atRecovery)})`);
      const resumed = await waitFor(() => (rpcRequests >= atRecovery + 1 ? rpcRequests : null), "опрос возобновлён", 6000);
      assert("rpc-no-response-poll-resumed", resumed >= atRecovery + 1, `rpc=${String(resumed)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "render-icons") {
      // 10 иконок во всех компоновках; у каждой есть фигура, и она идёт после
      // заливки кольца в DOM (иначе круг её закрывает).
      const rev = snap({ epoch: "synthetic-icons", revision: 1, events: NORMAL_EVENTS });
      plan = [rev];
      send(first.id, rev);
      const state = await waitFor(() => (boardState().ready && boardState().stations === 10 ? boardState() : null), "иконки");
      assert("render-icons-ten", state.icons === 10, `icons=${String(state.icons)}`);
      assert("render-icons-shapes", state.iconShapes, "у каждой иконки есть path/rect/circle");
      assert("render-icons-above-ring", state.iconAboveRing, "иконка после map-node-ring в DOM");
      assert("render-icons-labels-inside", state.labelsInsideViewbox.length === 0,
        `outside=${state.labelsInsideViewbox.join(",")}`);
      const coreIcon = doc().querySelector('.map-station[data-station="model"] .map-node-icon path');
      assert("render-icons-core-chip", coreIcon !== null && (coreIcon.getAttribute("d") ?? "").length > 0,
        "чип в ядре как эмблема");
      // Спица «Вы — Модель» (0.3.4, п. 3.2): в wide/compact конец `to` — само
      // ядро; путь не должен быть нулевой длины. Проверяется статическая спица,
      // не звено маршрута: ровно девять .map-edge, у каждого длина > 20, у
      // you-model концы — на радиусе узла «Вы» и на радиусе ступицы ядра.
      assert("render-icons-edges", state.edgeCount === 9, `edges=${String(state.edgeCount)}`);
      const shortEdge = state.edgeLengths.find(({ length }) => !(length > 20));
      assert("render-icons-edge-length", state.edgeLengths.length === 9 && shortEdge === undefined,
        `lengths=${state.edgeLengths.map(({ edge, length }) => `${edge}:${length.toFixed(1)}`).join(",")}`);
      const youModel = state.youModel;
      const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
      const onRadius = (end, center, radius) => Math.abs(distance(end, center) - radius) <= 2;
      const youModelOk = youModel !== null
        && ((onRadius(youModel.ends[0], youModel.you, youModel.you.r)
          && onRadius(youModel.ends[1], youModel.core, youModel.core.r + 8))
          || (onRadius(youModel.ends[1], youModel.you, youModel.you.r)
            && onRadius(youModel.ends[0], youModel.core, youModel.core.r + 8)));
      assert("render-icons-you-model", youModelOk && youModel.length > 20,
        youModel === null
          ? "спица you-model не найдена"
          : `len=${youModel.length.toFixed(1)} ends=${JSON.stringify(youModel.ends)} you=${JSON.stringify(youModel.you)} core=${JSON.stringify(youModel.core)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "render-badges") {
      // ×N с кружком позади текста; красный счётчик с кружком после сообщения «Вы».
      const rev = snap({
        epoch: "synthetic-badges", revision: 1,
        events: [
          ev("k-you", "you", "station.you", "userMessage", "done", 1),
          ev("k-f1", "files", "tool.file-read", "toolCall", "running", 2),
          ev("k-f2", "files", "tool.file-write", "toolCall", "running", 3),
          ev("k-shell-err", "shell", "tool.bash", "toolCall", "error", 4),
        ],
      });
      plan = [rev];
      send(first.id, rev);
      const state = await waitFor(() => (boardState().ready && boardState().badgeCircles > 0 ? boardState() : null), "бейджи");
      assert("render-badges-count", state.counts.includes("×2"), `counts=${JSON.stringify(state.counts)}`);
      const group = doc().querySelector('.map-station[data-station="files"]');
      const kids = group === null ? [] : [...group.children];
      const badgeIndex = kids.findIndex((el) => el.classList.contains("map-badge"));
      const textIndex = kids.findIndex((el) => el.classList.contains("map-node-count"));
      assert("render-badges-circle-behind", badgeIndex >= 0 && textIndex > badgeIndex,
        `badge=${String(badgeIndex)} text=${String(textIndex)}`);
      assert("render-badges-fault", state.alertBadges === 1 && state.alerts.includes("1"),
        `alerts=${JSON.stringify(state.alerts)}`);
      assert("render-badges-alert-style", (() => {
        const styles = state.alertStyles;
        if (styles.length !== 1) return false;
        const style = styles[0];
        const badge = doc().querySelector(".map-badge--fault");
        const failFill = badge === null ? null : getComputedStyle(badge).fill;
        return style.text === "1" && style.len === "1"
          && (style.stroke === "none" || style.strokeWidth === "0px")
          && style.fontSize === "10px"
          && (failFill === null || style.fill !== failFill);
      })(), `alertStyles=${JSON.stringify(state.alertStyles)}`);
      assert("render-badges-alert-inside", (() => {
        const badge = state.alertBadgeBox;
        const box = state.alertStyles.length === 1 ? state.alertStyles[0].box : null;
        if (badge === null || box === null) return false;
        const tol = 0.5;
        return [
          [box.x, box.y],
          [box.x + box.w, box.y],
          [box.x, box.y + box.h],
          [box.x + box.w, box.y + box.h],
        ].every(([x, y]) => Math.hypot(x - badge.cx, y - badge.cy) <= badge.r + tol);
      })(), `badge=${JSON.stringify(state.alertBadgeBox)} box=${JSON.stringify(state.alertStyles[0]?.box ?? null)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "badges-fault-boundary") {
      // Граница хода для красного счётчика: новый userMessage снимает старый
      // бейдж. lastYouAt и семантику счётчика здесь не трогаем.
      const rev1 = snap({
        epoch: "synthetic-badges-boundary", revision: 1,
        events: [
          ev("k-you-1", "you", "station.you", "userMessage", "done", 1),
          ev("k-shell-err", "shell", "tool.bash", "toolCall", "error", 2),
        ],
      });
      plan = [rev1];
      send(first.id, rev1);
      const bad = await waitFor(() => {
        const s = boardState();
        return s.ready && s.binding === "epoch=synthetic-badges-boundary rev=1" ? s : null;
      }, "бейдж после ошибки");
      assert("badges-fault-boundary-shown", bad.alertBadges === 1 && JSON.stringify(bad.alerts) === JSON.stringify(["1"]),
        `alerts=${JSON.stringify(bad.alerts)}`);
      const rev2 = snap({
        epoch: "synthetic-badges-boundary", revision: 2,
        events: [...rev1.events, ev("k-you-2", "you", "station.you", "userMessage", "done", 3)],
      });
      plan = [rev2];
      const clean = await waitFor(() => {
        const s = boardState();
        return s.ready && s.binding === "epoch=synthetic-badges-boundary rev=2" && s.alerts.length === 0 ? s : null;
      }, "новый userMessage снимает бейдж");
      assert("badges-fault-boundary-reset", clean.alertBadges === 0 && clean.alerts.length === 0,
        `alerts=${JSON.stringify(clean.alerts)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    // Красный счётчик: userMessage, затем N ошибок. Одна цифра — 10px,
    // две — 8.5px, три — 7px (data-alert-len = длина строки числа).
    const faultBadgeCase = async (count) => {
      // Время — от текущего момента с шагом в секунду: при >60 событиях минуты
      // ev() заворачиваются на 0–59 и часть ошибок оказалась бы «до» границы.
      const events = [evNow("k-you-fault", "you", "station.you", "userMessage", "done", 0)];
      for (let index = 0; index < count; index += 1) {
        events.push(evNow(`k-shell-err-${String(index)}`, "shell", "tool.bash", "toolCall", "error", index + 1));
      }
      const epoch = `synthetic-badges-fault-${String(count)}`;
      const rev = snap({ epoch, revision: 1, events });
      plan = [rev];
      send(first.id, rev);
      return waitFor(() => {
        const state = boardState();
        return state.ready && state.binding === `epoch=${epoch} rev=1` && state.alertBadges === 1 ? state : null;
      }, `бейдж с ${String(count)} ошибками`);
    };

    if (caseName === "badges-fault-two") {
      const state = await faultBadgeCase(2);
      assertFaultBadge("badges-fault-two", state, { text: "2", len: "1", fontSize: "10px" });
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "badges-fault-three") {
      const state = await faultBadgeCase(3);
      assertFaultBadge("badges-fault-three", state, { text: "3", len: "1", fontSize: "10px" });
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "badges-fault-two-digits") {
      const state = await faultBadgeCase(12);
      assertFaultBadge("badges-fault-two-digits", state, { text: "12", len: "2", fontSize: "8.5px" });
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "badges-fault-three-digits") {
      const state = await faultBadgeCase(123);
      // 7px — самый крупный трёхзначный вариант: эмм-бокс цифр чуть шире круга
      // (угол ~8.3 против r=7.5), поэтому допуск 1px; сами глифы меньше бокса.
      assertFaultBadge("badges-fault-three-digits", state, { text: "123", len: "3", fontSize: "7px" }, 1);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "render-curves") {
      const rev = snap({
        epoch: "synthetic-curves", revision: 1,
        events: [
          evNow("k-you", "you", "station.you", "userMessage", "done", -20),
          evNow("k-model", "model", "station.model", "modelTurn", "done", -16),
          evNow("k-files", "files", "tool.file-read", "toolCall", "done", -12),
          evNow("k-shell", "shell", "tool.bash", "toolCall", "done", -8),
        ],
      });
      plan = [rev];
      send(first.id, rev);
      const state = await waitFor(() => (boardState().ready && boardState().routeLinks >= 2 ? boardState() : null), "кривые маршрута");
      assert("render-curves-all-q", state.curveLegs === state.routeLinks,
        `curve=${String(state.curveLegs)} из ${String(state.routeLinks)}`);
      const link = doc().querySelector(".map-route-link");
      const computed = link === null ? null : getComputedStyle(link).stroke;
      const trailVar = getComputedStyle(doc().documentElement).getPropertyValue("--trail").trim();
      const hexToRgb = (hex) => {
        const m = /^#([0-9a-f]{6})$/i.exec(hex);
        if (m === null) return null;
        const n = Number.parseInt(m[1], 16);
        return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
      };
      assert("render-curves-trail-color", computed !== null && computed === hexToRgb(trailVar),
        `stroke=${String(computed)} --trail=${trailVar}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "motion-working-hands") {
      const turn = ev("k-work", "files", "tool.file-read", "toolCall", "running", 3);
      const rev = snap({ epoch: "synthetic-hands", revision: 1, events: [turn] });
      plan = [rev];
      send(first.id, rev);
      const lit = await waitFor(() => {
        const s = boardState();
        return s.ready && s.beats > 0 && s.clocks > 0 ? s : null;
      }, "ореол, кольцо, стрелки");
      assert("motion-working-halo", lit.halos >= 1, `halos=${String(lit.halos)}`);
      assert("motion-working-beat", lit.beats === 1, `beats=${String(lit.beats)}`);
      assert("motion-working-two-clocks", lit.clocks === 2, `clocks=${String(lit.clocks)}`);
      assert("motion-working-smil", lit.smil > 0, `smil=${String(lit.smil)}`);
      // Принудительный reduce: JS не создаёт ни SMIL, ни  orbиты.
      doc().documentElement.setAttribute("data-lot-map-motion", "reduce");
      doc().dispatchEvent(new Event("resize"));
      const calm = await waitFor(() => {
        const s = boardState();
        return s.ready && s.smil === 0 ? s : null;
      }, "reduce гасит SMIL");
      assert("motion-working-reduce-no-smil", calm.smil === 0, `smil=${String(calm.smil)}`);
      assert("motion-working-reduce-no-clocks", calm.clocks === 0, `clocks=${String(calm.clocks)}`);
      assert("motion-working-reduce-static-halo", calm.halos >= 1, `halos=${String(calm.halos)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "time-local-no-z") {
      const iso = "2026-12-03T12:03:00Z";
      const rev = snap({
        epoch: "synthetic-time", revision: 1,
        events: [{ ...ev("k-time", "shell", "tool.bash", "toolCall", "done", 1), startedAt: iso, endedAt: iso }],
      });
      plan = [rev];
      send(first.id, rev);
      const state = await waitFor(() => (boardState().ready && boardState().rowTimes.length === 1 ? boardState() : null), "строка времени");
      const view = doc().defaultView;
      const expected = new view.Intl.DateTimeFormat(undefined, {
        hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit",
      }).format(new Date(iso));
      const zone = new view.Intl.DateTimeFormat(undefined, { timeZoneName: "longOffset" }).formatToParts(new Date(iso))
        .find((part) => part.type === "timeZoneName")?.value ?? "?";
      assert("time-local-format", /^\d{2}:\d{2}:\d{2}$/.test(state.rowTimes[0] ?? ""), `time=${String(state.rowTimes[0])}`);
      assert("time-local-no-z", !state.rowTimes[0]?.includes("Z"), `time=${String(state.rowTimes[0])}`);
      assert("time-local-equals-browser", state.rowTimes[0] === expected,
        `time=${String(state.rowTimes[0])} expected=${expected} (${zone})`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "events-only-scroll") {
      const events = [];
      for (let index = 0; index < 60; index += 1) {
        events.push(ev(`k-ev-${String(index)}`, "files", "tool.file-read", "toolCall", "done", index + 1));
      }
      const rev1 = snap({ epoch: "synthetic-scroll", revision: 1, events });
      plan = [rev1];
      send(first.id, rev1);
      const base = await waitFor(() => (boardState().ready && boardState().feedRows === 60 ? boardState() : null), "лента со скроллом");
      assert("events-page-not-scrollable", base.documentScrollable === false,
        `scrollHeight>innerHeight=${String(base.documentScrollable)}`);
      assert("events-window-scroll-zero", base.scrollY === 0, `scrollY=${String(base.scrollY)}`);
      const topBefore = base.mapTop;
      const heightBefore = base.nowLineHeight;
      doc().querySelector(".events-rows").scrollTop = 160;
      await new Promise((resolve) => setTimeout(resolve, 120));
      const scrolled = boardState();
      assert("events-rows-scrolled", scrolled.eventsScrollTop === 160, `eventsScrollTop=${String(scrolled.eventsScrollTop)}`);
      assert("events-map-top-stable", Math.abs((scrolled.mapTop ?? 0) - (topBefore ?? 0)) < 0.5,
        `mapTop ${String(topBefore)} → ${String(scrolled.mapTop)}`);
      // Размер карты не зависит от прокрутки и заполненности списка (0.3.4,
      // правки приёмки): сжатие карты при 60 строках было дефектом.
      assert("events-map-size-stable", Math.abs((scrolled.mapHeight ?? 0) - (base.mapHeight ?? 0)) <= 1
        && Math.abs((scrolled.mapWidth ?? 0) - (base.mapWidth ?? 0)) <= 1,
        `map ${String(base.mapWidth)}×${String(base.mapHeight)} → ${String(scrolled.mapWidth)}×${String(scrolled.mapHeight)}`);
      // Появление строки «Сейчас» не двигает карту.
      const rev2 = snap({
        epoch: "synthetic-scroll", revision: 2,
        events: [...events, ev("k-now", "model", "station.model", "modelTurn", "running", 61)],
      });
      plan = [rev2];
      const nowShown = await waitFor(() => {
        const s = boardState();
        return s.ready && s.nowLine !== null ? s : null;
      }, "строка «Сейчас»");
      assert("events-now-line-height-stable", Math.abs((nowShown.nowLineHeight ?? 0) - (heightBefore ?? 0)) < 0.5,
        `nowSlot ${String(heightBefore)} → ${String(nowShown.nowLineHeight)}`);
      assert("events-now-map-top-stable", Math.abs((nowShown.mapTop ?? 0) - (topBefore ?? 0)) < 0.5,
        `mapTop ${String(topBefore)} → ${String(nowShown.mapTop)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "model-name-center") {
      const short = snap({ epoch: "synthetic-model-name", revision: 1, events: [], modelName: "opus-4.6" });
      plan = [short];
      send(first.id, short);
      const named = await waitFor(() => (boardState().ready && boardState().coreNameText !== null ? boardState() : null), "имя модели");
      assert("model-name-short", named.coreNameText === "opus-4.6", `core=${String(named.coreNameText)}`);
      const coreGroup = doc().querySelector('.map-station[data-station="model"]');
      assert("model-name-title", (coreGroup?.querySelector("title")?.textContent ?? "").includes("opus-4.6"),
        `title=${coreGroup?.querySelector("title")?.textContent ?? ""}`);
      const long = snap({ epoch: "synthetic-model-name", revision: 2, events: [], modelName: "provider/very-long-model-name-20261203-extra" });
      plan = [long];
      const fitted = await waitFor(() => {
        const s = boardState();
        return s.ready && s.coreNameText !== null && s.coreNameText !== "opus-4.6" ? s : null;
      }, "длинное имя уложено");
      const nameNode = doc().querySelector(".map-core-name");
      const box = nameNode?.getBBox() ?? null;
      const ring = doc().querySelector('.map-station[data-station="model"] .map-node-ring');
      const r = ring === null ? null : Number(ring.getAttribute("r"));
      assert("model-name-long-fits", box !== null && r !== null && box.width <= r * 2 && box.height <= r * 2,
        `bbox=${box === null ? "null" : `${box.width.toFixed(1)}x${box.height.toFixed(1)}`} r=${String(r)}`);
      const fallback = snap({ epoch: "synthetic-model-name-fallback", revision: 1, events: [] });
      plan = [fallback];
      const plain = await waitFor(() => {
        const s = boardState();
        return s.ready && s.coreNameText !== null && s.coreNameText !== fitted.coreNameText ? s : null;
      }, "запасная «Модель»");
      assert("model-name-fallback", plain.coreNameText === "Модель" || plain.coreNameText === "Model",
        `core=${String(plain.coreNameText)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "ring-auto-window") {
      const rev = snap({
        epoch: "synthetic-ring-auto", revision: 1, events: NORMAL_EVENTS,
        ring: { status: "measured", numerator: 270900, denominator: 1000000 },
      });
      plan = [rev];
      send(first.id, rev);
      const state = await waitFor(() => (boardState().ready && boardState().ringArc === 1 ? boardState() : null), "авто-окно");
      assert("ring-auto-line", state.ringLine !== null && state.ringLine.includes("270900 / 1000000")
        && state.ringLine.includes("27%"), `line=${String(state.ringLine)}`);
      const dash = Number.parseFloat((state.ringArcDasharray ?? "0").split(",")[0] ?? "0");
      // round1(270900/1000000*100) = 27.1; 54% от ручных 500000 быть не должно.
      assert("ring-auto-arc", Math.abs(dash - 27.1) < 0.05, `dasharray=${String(state.ringArcDasharray)} (не 54 от ручных 500000)`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "feed-action-detail") {
      const rev = snap({
        epoch: "synthetic-detail", revision: 1,
        events: [
          { ...ev("k-you", "you", "station.you", "userMessage", "done", 1) },
          { ...ev("k-files", "files", "tool.file-read", "toolCall", "done", 2), detail: "tests/session.test.ts" },
          { ...ev("k-shell", "shell", "tool.bash", "toolCall", "done", 3), detail: "Run the whole test suite…" },
          { ...ev("k-model", "model", "station.model", "modelTurn", "done", 4) },
          // Строка без подписи: запасная подпись -station.* совпадает со
          // станцией — второй раз её выводить не должны (0.3.4, правки приёмки).
          { ...ev("k-memory", "memory", "station.memory", "toolCall", "done", 5) },
        ],
        modelName: "opus-4.6",
      });
      plan = [rev];
      send(first.id, rev);
      const state = await waitFor(() => (boardState().ready && boardState().feedKeys.length === 5 ? boardState() : null), "подпись действия");
      assert("feed-detail-station", JSON.stringify(state.rowStations) === JSON.stringify(["Память", "Модель", "Shell", "Файлы", "Вы"]),
        `stations=${JSON.stringify(state.rowStations)}`);
      assert("feed-detail-values",
        state.rowDetails[0] === "opus-4.6"
          && state.rowDetails[1] === "Run the whole test suite…"
          && state.rowDetails[2] === "tests/session.test.ts"
          && state.rowDetails[3] === "новое сообщение",
        `details=${JSON.stringify(state.rowDetails)}`);
      assert("feed-detail-count", state.rowDetails.length === 4,
        `row-detail=${String(state.rowDetails.length)} (у строки «Память» повтора нет)`);
      assert("feed-detail-no-canary", doc().body.innerText.includes("CANARY") === false, "канарок аргументов нет");
      assert("feed-detail-no-station-repeat",
        state.rowDetails.every((detail) => !state.rowStations.includes(detail)),
        `details=${JSON.stringify(state.rowDetails)} stations=${JSON.stringify(state.rowStations)}`);
      // Статус прижат вправо во всех строках — и с подписью, и без неё (0.3.4,
      // п. 3.3): правые края совпадают (допуск 1 px), высоты строк равны.
      const rights = state.statusRights;
      const heights = state.rowBoxHeights;
      const rightSpread = rights.length === 5 ? Math.max(...rights) - Math.min(...rights) : null;
      const heightSpread = heights.length === 5 ? Math.max(...heights) - Math.min(...heights) : null;
      assert("feed-status-aligned", rightSpread !== null && rightSpread <= 1,
        `rights=${rights.map((right) => right.toFixed(1)).join(",")}`);
      assert("feed-row-heights-equal", heightSpread !== null && heightSpread <= 1,
        `heights=${heights.map((height) => height.toFixed(1)).join(",")}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "model-gap-thinking") {
      // «Модель думает» между шагами (0.3.4, п. 3.4): событие-заполнитель
      // modelTurn running сверху ленты, завершённые шаги до него. Ядро, орбита
      // и строка «Сейчас: Модель пишет» уже строятся на status running.
      const rev = snap({
        epoch: "synthetic-model-gap", revision: 1,
        events: [
          ev("k-gap-done-1", "files", "tool.file-read", "toolCall", "done", 1),
          ev("k-gap-done-2", "shell", "tool.bash", "toolCall", "done", 2),
          ev("k-gap-you", "you", "station.you", "userMessage", "done", 3),
          { ...ev("k-gap-model", "model", "station.model", "modelTurn", "running", 4) },
        ],
        modelName: "opus-4.6",
      });
      plan = [rev];
      send(first.id, rev);
      const state = await waitFor(
        () => (boardState().ready && boardState().feedKeys.length === 4 ? boardState() : null),
        "заполнитель модели",
      );
      const runningRows = state.feedRowStatusClasses
        .map((className, index) => ({ className, index }))
        .filter(({ className }) => className.split(/\s+/).includes("st-running"));
      assert("model-gap-single-running",
        runningRows.length === 1 && state.feedRowStations[runningRows[0].index] === "Модель",
        `running=${JSON.stringify(runningRows)} stations=${JSON.stringify(state.feedRowStations)}`);
      assert("model-gap-top-two", runningRows.length === 1 && runningRows[0].index < 2,
        `index=${String(runningRows[0]?.index)}`);
      assert("model-gap-now-line", (state.nowLine ?? "").includes("Модель пишет"),
        `now=${String(state.nowLine)}`);
      assert("model-gap-core-working", state.workingCore === true, `is-working=${String(state.workingCore)}`);
      assert("model-gap-orbit", state.workingOrbit > 0, `orbit=${String(state.workingOrbit)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "agents-running") {
      const AGENTS_LABEL = "Субагенты";
      // Станция «Субагенты» (0.3.4, п. 3.1): снимок с завершёнными Файлы и Shell
      // и одним идущим субагентом. Лента, узел и строка «Сейчас» — на running.
      const rev = snap({
        epoch: "synthetic-agents-running", revision: 1,
        events: [
          ev("k-agents-files", "files", "tool.file-read", "toolCall", "done", 1),
          ev("k-agents-shell", "shell", "tool.bash", "toolCall", "done", 2),
          ev("k-agents-child", "agents", "tool.agent", "childSession", "running", 3),
        ],
      });
      plan = [rev];
      send(first.id, rev);
      const state = await waitFor(
        () => (boardState().ready && boardState().feedKeys.length === 3 ? boardState() : null),
        `станция ${AGENTS_LABEL}`,
      );
      const agentRow = state.feedRowStations.indexOf(AGENTS_LABEL);
      assert("agents-feed-row-running",
        agentRow >= 0 && state.feedRowStatusClasses[agentRow].split(/\s+/).includes("st-running"),
        `rows=${JSON.stringify(state.feedRowStations)} classes=${JSON.stringify(state.feedRowStatusClasses)}`);
      const agentNode = state.stationNodes.find((entry) => entry.station === "agents");
      assert("agents-node-running",
        agentNode !== undefined && agentNode.classes.split(/\s+/).includes("st-running"),
        `classes=${String(agentNode?.classes)}`);
      const agentRowEl = [...doc().querySelectorAll(".events .row[data-event-key]")]
        .find((row) => row.querySelector(".row-station")?.textContent.trim() === AGENTS_LABEL);
      const rowStatusText = agentRowEl?.querySelector(".row-status")?.textContent.trim() ?? null;
      assert("agents-status-label-matches",
        agentNode !== undefined && rowStatusText !== null && agentNode.statusText === rowStatusText,
        `узел=${String(agentNode?.statusText)} строка=${String(rowStatusText)}`);
      assert("agents-now-line", (state.nowLine ?? "").includes(`${AGENTS_LABEL} (1)`),
        `now=${String(state.nowLine)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "agents-orbit-wide") {
      // Широкая компоновка (w=700): радиус 41 (0.3.6, nodeRadius + 19) и размер 14
      // ни разу не проверялись (one/three шли на 405/700 с другими раскладками).
      const rev = snap({
        epoch: "synthetic-agents-orbit-wide", revision: 1,
        statusById: { ...NORMAL_STATION_STATUS, agents: "active" },
        events: [childNow("k-agent-wide", "running", -60)],
      });
      plan = [rev];
      send(first.id, rev);
      const state = await waitFor(
        () => (boardState().ready && boardState().agentAvatars.length === 1 ? boardState() : null),
        "один аватар в широкой компоновке",
      );
      const avatar = state.agentAvatars[0];
      assert("orbit-wide-layout", state.layout === "wide", `layout=${String(state.layout)}`);
      assert("orbit-wide-count", state.agentAvatars.length === 1, `avatars=${String(state.agentAvatars.length)}`);
      assert("orbit-wide-radius-size", avatar.radius === 41 && avatar.size === 14,
        `radius=${String(avatar.radius)} size=${String(avatar.size)}`);
      assert("orbit-wide-offset-path",
        typeof avatar.offsetPath === "string" && avatar.offsetPath !== "none" && avatar.offsetPath.startsWith("path("),
        `offsetPath=${String(avatar.offsetPath)}`);
      const wideBoxes = avatarViewboxBoxes(doc());
      const wideBox = wideBoxes.get(avatar.key) ?? null;
      assert("orbit-wide-on-radius-box",
        state.agentCenter !== null && wideBox !== null
          && Math.abs(Math.hypot(wideBox.x + wideBox.w / 2 - state.agentCenter.x, wideBox.y + wideBox.h / 2 - state.agentCenter.y) - avatar.radius) <= 0.5,
        `center=${JSON.stringify(state.agentCenter)} box=${JSON.stringify(wideBox)} radius=${String(avatar.radius)}`);
      // 0.3.6: +10 px не должны вывести аватар за viewBox (широкая компоновка).
      assert("orbit-wide-inside-viewbox",
        wideBox !== null && wideBox.x >= -0.5 && wideBox.y >= -0.5
          && wideBox.x + wideBox.w <= wideBox.viewboxW + 0.5
          && wideBox.y + wideBox.h <= wideBox.viewboxH + 0.5,
        `box=${JSON.stringify(wideBox)}`);
      assert("orbit-wide-duration", avatar.animationDuration === "12s",
        `animationDuration=${String(avatar.animationDuration)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "agents-orbit-one") {
      const rev = snap({
        epoch: "synthetic-agents-orbit-one", revision: 1,
        statusById: { ...NORMAL_STATION_STATUS, agents: "active" },
        events: [childNow("k-agent-1", "running", -60)],
      });
      plan = [rev];
      send(first.id, rev);
      const state = await waitFor(
        () => (boardState().ready && boardState().agentAvatars.length === 1 ? boardState() : null),
        "один аватар на орбите",
      );
      const avatar = state.agentAvatars[0];
      assert("orbit-one-count", state.agentAvatars.length === 1, `avatars=${String(state.agentAvatars.length)}`);
      assert("orbit-one-index-count", avatar.index === 0 && avatar.count === 1,
        `index=${String(avatar.index)} count=${String(avatar.count)}`);
      assert("orbit-one-status-expression",
        avatar.status === "running" && FACE_EXPRESSIONS.includes(avatar.expression),
        `status=${String(avatar.status)} expression=${String(avatar.expression)}`);
      assert("orbit-one-motion", avatar.motion === "css", `motion=${String(avatar.motion)}`);
      assert("orbit-one-css-motion", state.agentMotions === 1, `agentMotions=${String(state.agentMotions)}`);
      assert("orbit-one-duration", avatar.animationDuration === "12s",
        `animationDuration=${String(avatar.animationDuration)}`);
      assert("orbit-one-angle-range", avatar.angle >= 0 && avatar.angle < 360, `angle=${String(avatar.angle)}`);
      assert("orbit-one-inside-station",
        doc().querySelector('.map-station[data-station="agents"] [data-agent-avatar]') !== null,
        "аватар вне g[data-station=agents]");
      assert("orbit-one-blink",
        state.agentBlinkAnimations.length === 1 && state.agentBlinkAnimations[0].includes("lm-face-blink"),
        `blink=${JSON.stringify(state.agentBlinkAnimations)}`);
      assert("orbit-one-glance",
        state.agentGlanceAnimations.length === 1 && state.agentGlanceAnimations[0].includes("lm-face-glance"),
        `glance=${JSON.stringify(state.agentGlanceAnimations)}`);
      assert("orbit-one-offset-path",
        typeof avatar.offsetPath === "string" && avatar.offsetPath !== "none" && avatar.offsetPath.startsWith("path("),
        `offsetPath=${String(avatar.offsetPath)}`);
      const oneBoxes = avatarViewboxBoxes(doc());
      const oneBox = oneBoxes.get(avatar.key) ?? null;
      assert("orbit-one-on-radius-box",
        state.agentCenter !== null && oneBox !== null
        && Math.abs(Math.hypot(oneBox.x + oneBox.w / 2 - state.agentCenter.x, oneBox.y + oneBox.h / 2 - state.agentCenter.y) - avatar.radius) <= 0.5,
        `center=${JSON.stringify(state.agentCenter)} box=${JSON.stringify(oneBox)} radius=${String(avatar.radius)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "agents-orbit-three") {
      const rev = snap({
        epoch: "synthetic-agents-orbit-three", revision: 1,
        statusById: { ...NORMAL_STATION_STATUS, agents: "active" },
        events: [
          childNow("k-agent-a", "running", -180),
          childNow("k-agent-b", "running", -120),
          childNow("k-agent-c", "running", -60),
        ],
      });
      plan = [rev];
      send(first.id, rev);
      const state = await waitFor(
        () => (boardState().ready && boardState().agentAvatars.length === 3 ? boardState() : null),
        "три аватара на орбите",
      );
      const avatars = state.agentAvatars;
      assert("orbit-three-count", avatars.length === 3, `avatars=${String(avatars.length)}`);
      assert("orbit-three-indices", avatars.map((entry) => entry.index).join(",") === "0,1,2",
        `indices=${avatars.map((entry) => entry.index).join(",")}`);
      assert("orbit-three-count-field", avatars.every((entry) => entry.count === 3),
        `counts=${avatars.map((entry) => entry.count).join(",")}`);
      const gaps = angleGaps(avatars.map((entry) => entry.angle));
      assert("orbit-three-120", gaps.length === 3 && gaps.every((gap) => Math.abs(gap - 120) <= 0.2),
        `gaps=${gaps.map((gap) => gap.toFixed(2)).join(",")}`);
      assert("orbit-three-motions", state.agentMotions === 3, `agentMotions=${String(state.agentMotions)}`);
      assert("orbit-three-duration",
        avatars.every((entry) => entry.animationDuration === "12s"),
        `durations=${JSON.stringify(avatars.map((entry) => entry.animationDuration))}`);
      assert("orbit-three-status-expression",
        avatars.every((entry) => entry.status === "running" && FACE_EXPRESSIONS.includes(entry.expression)),
        `statuses=${avatars.map((entry) => entry.status).join(",")} expressions=${avatars.map((entry) => entry.expression).join(",")}`);
      assert("orbit-three-offset-path",
        avatars.every((entry) => typeof entry.offsetPath === "string" && entry.offsetPath !== "none" && entry.offsetPath.startsWith("path(")),
        `offsetPaths=${JSON.stringify(avatars.map((entry) => entry.offsetPath))}`);
      const threeBoxes = avatarViewboxBoxes(doc());
      assert("orbit-three-on-radius-box",
        state.agentCenter !== null && avatars.every((entry) => {
          const box = threeBoxes.get(entry.key) ?? null;
          return box !== null
            && Math.abs(Math.hypot(box.x + box.w / 2 - state.agentCenter.x, box.y + box.h / 2 - state.agentCenter.y) - entry.radius) <= 0.5;
        }),
        `center=${JSON.stringify(state.agentCenter)} boxes=${JSON.stringify([...threeBoxes.entries()])} radii=${avatars.map((entry) => entry.radius).join(",")}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "agents-orbit-cap") {
      const events = [];
      for (let index = 0; index < 10; index += 1) {
        events.push(childNow(`k-agent-${String(index)}`, "running", -300 + index * 10));
      }
      const rev = snap({
        epoch: "synthetic-agents-orbit-cap", revision: 1,
        statusById: { ...NORMAL_STATION_STATUS, agents: "active" },
        events,
      });
      plan = [rev];
      send(first.id, rev);
      const state = await waitFor(
        () => (boardState().ready && boardState().agentAvatars.length === 8 ? boardState() : null),
        "восемь аватаров (лимит)",
      );
      const avatars = state.agentAvatars;
      assert("orbit-cap-count", avatars.length === 8, `avatars=${String(avatars.length)}`);
      assert("orbit-cap-count-field", avatars.every((entry) => entry.count === 8),
        `counts=${avatars.map((entry) => entry.count).join(",")}`);
      assert("orbit-cap-station-badge", state.counts.includes("×10"),
        `counts=${JSON.stringify(state.counts)}`);
      // Лимит 8 — это 8 самых новых: k-agent-0/1 старше и не должны попасть.
      assert("orbit-cap-newest-keys",
        avatars.map((entry) => entry.key).join(",") === "k-agent-2,k-agent-3,k-agent-4,k-agent-5,k-agent-6,k-agent-7,k-agent-8,k-agent-9",
        `keys=${JSON.stringify(avatars.map((entry) => entry.key))}`);
      const gaps = angleGaps(avatars.map((entry) => entry.angle));
      assert("orbit-cap-45", gaps.length === 8 && gaps.every((gap) => Math.abs(gap - 45) <= 0.2),
        `gaps=${gaps.map((gap) => gap.toFixed(2)).join(",")}`);
      const capBoxes = avatarViewboxBoxes(doc());
      assert("orbit-cap-on-radius-box", state.agentCenter !== null && avatars.every((entry) => {
        const box = capBoxes.get(entry.key) ?? null;
        return box !== null
          && Math.abs(Math.hypot(box.x + box.w / 2 - state.agentCenter.x, box.y + box.h / 2 - state.agentCenter.y) - entry.radius) <= 0.5;
      }), `center=${JSON.stringify(state.agentCenter)} boxes=${JSON.stringify([...capBoxes.entries()])} radii=${avatars.map((entry) => entry.radius).join(",")}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "agents-orbit-done") {
      const rev = snap({
        epoch: "synthetic-agents-orbit-done", revision: 1,
        statusById: { ...NORMAL_STATION_STATUS, agents: "active" },
        events: [
          childNow("k-agent-done", "done", -120, -30),
          childNow("k-agent-unknown", "unknown", -90),
          childNow("k-agent-running", "running", -60),
        ],
      });
      plan = [rev];
      send(first.id, rev);
      const state = await waitFor(
        () => (boardState().ready && boardState().agentAvatars.length === 1 ? boardState() : null),
        "только running-аватар",
      );
      const keys = state.agentAvatars.map((entry) => entry.key);
      assert("orbit-done-single", state.agentAvatars.length === 1, `avatars=${String(state.agentAvatars.length)}`);
      assert("orbit-done-only-running", keys.length === 1 && keys[0] === "k-agent-running",
        `keys=${JSON.stringify(keys)}`);
      assert("orbit-done-no-terminal",
        state.agentAvatars.every((entry) => entry.status === "running"),
        `statuses=${JSON.stringify(state.agentAvatars.map((entry) => entry.status))}`);
      const agentNode = state.stationNodes.find((entry) => entry.station === "agents");
      assert("orbit-done-station-running",
        agentNode !== undefined && agentNode.classes.split(/\s+/).includes("st-running"),
        `classes=${String(agentNode?.classes)}`);
      const doneBoxes = avatarViewboxBoxes(doc());
      const doneBox = doneBoxes.get(state.agentAvatars[0].key) ?? null;
      assert("orbit-done-on-radius-box",
        state.agentCenter !== null && doneBox !== null
          && Math.abs(Math.hypot(doneBox.x + doneBox.w / 2 - state.agentCenter.x, doneBox.y + doneBox.h / 2 - state.agentCenter.y) - state.agentAvatars[0].radius) <= 0.5,
        `center=${JSON.stringify(state.agentCenter)} box=${JSON.stringify(doneBox)} radius=${String(state.agentAvatars[0].radius)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "agents-orbit-disappear") {
      const startedIso = new Date(Date.now() - 60_000).toISOString();
      const endedIso = new Date(Date.now() - 5_000).toISOString();
      const makeEvent = (status) => ({
        key: "k-agent-gone", kind: "childSession", station: "agents", labelKey: "tool.agent",
        status, startedAt: startedIso, endedAt: status === "running" ? null : endedIso,
        aggregates: { durationMs: 1000 },
      });
      const step = (revision, status) => snap({
        epoch: "synthetic-agents-disappear", revision,
        statusById: { ...NORMAL_STATION_STATUS, agents: "active" },
        events: status === null ? [] : [makeEvent(status)],
      });
      const rev1 = step(1, "running");
      plan = [rev1];
      send(first.id, rev1);
      const running = await waitFor(
        () => (boardState().ready && boardState().binding === "epoch=synthetic-agents-disappear rev=1"
          && boardState().agentAvatars.length === 1 ? boardState() : null),
        "шаг 1: running",
      );
      assert("orbit-disappear-running", running.agentAvatars.length === 1 && running.agentMotions === 1,
        `avatars=${String(running.agentAvatars.length)} motions=${String(running.agentMotions)}`);
      const expectGone = async (revision, status, label, stationClass) => {
        plan = [step(revision, status)];
        const state = await waitFor(
          () => (boardState().ready && boardState().binding === `epoch=synthetic-agents-disappear rev=${String(revision)}`
            && boardState().agentAvatars.length === 0 ? boardState() : null),
          `шаг ${String(revision)}: ${label}`,
        );
        assert(`orbit-disappear-${label}-avatars`, state.agentAvatars.length === 0,
          `avatars=${String(state.agentAvatars.length)}`);
        assert(`orbit-disappear-${label}-motions`, state.agentMotions === 0,
          `agentMotions=${String(state.agentMotions)}`);
        assert(`orbit-disappear-${label}-group-removed`,
          doc().querySelector(".map-agent-orbit") === null,
          "старая группа .map-agent-orbit осталась в DOM");
        const agentNode = state.stationNodes.find((entry) => entry.station === "agents");
        assert(`orbit-disappear-${label}-station`,
          agentNode !== undefined && agentNode.classes.split(/\s+/).includes(stationClass),
          `classes=${String(agentNode?.classes)} status=${String(agentNode?.statusText)}`);
      };
      // ?step=N останавливает сценарий на терминальном шаге N (кадры done/error/
      // unknown); без параметра сценарий идёт до конца, как раньше.
      const stopAt = Number(params.get("step") ?? "0");
      await expectGone(2, "done", "done", "st-done");
      if (stopAt === 2) { await finish(results.every((row) => row.ok) ? "PASS" : "FAIL"); return; }
      await expectGone(3, "error", "error", "st-error");
      if (stopAt === 3) { await finish(results.every((row) => row.ok) ? "PASS" : "FAIL"); return; }
      await expectGone(4, "unknown", "unknown", "st-unknown");
      if (stopAt === 4) { await finish(results.every((row) => row.ok) ? "PASS" : "FAIL"); return; }
      await expectGone(5, null, "removed", "st-active");
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "agents-orbit-toolcall") {
      const rev = snap({
        epoch: "synthetic-agents-orbit-toolcall", revision: 1,
        statusById: { ...NORMAL_STATION_STATUS, agents: "active" },
        events: [ev("k-agents-tool", "agents", "tool.agent", "toolCall", "running", 3)],
      });
      plan = [rev];
      send(first.id, rev);
      const state = await waitFor(
        () => (boardState().ready && boardState().feedKeys.includes("k-agents-tool") ? boardState() : null),
        "toolCall на станции agents",
      );
      assert("orbit-toolcall-no-avatars", state.agentAvatars.length === 0,
        `avatars=${String(state.agentAvatars.length)}`);
      assert("orbit-toolcall-no-motions", state.agentMotions === 0,
        `agentMotions=${String(state.agentMotions)}`);
      assert("orbit-toolcall-no-group", doc().querySelector(".map-agent-orbit") === null,
        "группа орбиты создана для toolCall");
      const agentNode = state.stationNodes.find((entry) => entry.station === "agents");
      assert("orbit-toolcall-station-present",
        agentNode !== undefined && agentNode.classes.split(/\s+/).includes("st-running"),
        `classes=${String(agentNode?.classes)}`);
      // Лента фиксируется до и после паузы: toolCall не должен ни менять её
      // состав, ни порождать новое событие/аватар.
      const feedBefore = {
        keys: state.feedKeys.slice(),
        stations: state.feedRowStations.slice(),
        details: state.rowDetails.slice(),
        rows: state.feedRows,
      };
      await new Promise((resolve) => setTimeout(resolve, 1200));
      const after = boardState();
      assert("orbit-toolcall-feed-unchanged",
        JSON.stringify(after.feedKeys) === JSON.stringify(feedBefore.keys)
          && JSON.stringify(after.feedRowStations) === JSON.stringify(feedBefore.stations)
          && JSON.stringify(after.rowDetails) === JSON.stringify(feedBefore.details),
        `до=${JSON.stringify(feedBefore)} после=${JSON.stringify({ keys: after.feedKeys, stations: after.feedRowStations, details: after.rowDetails })}`);
      assert("orbit-toolcall-no-new-event",
        after.feedRows === feedBefore.rows && after.feedKeys.length === feedBefore.keys.length,
        `rows ${String(feedBefore.rows)}→${String(after.feedRows)} keys ${feedBefore.keys.length}→${after.feedKeys.length}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "agents-orbit-reduce") {
      // Reduce обязан быть принудительно включён через ?motion=reduce: иначе
      // панель рисует CSS-режим и сценарий молча проверял бы не то состояние.
      if (params.get("motion") !== "reduce") {
        assert("orbit-reduce-forced", false,
          `case запущен с motion=${String(params.get("motion"))}, а нужен motion=reduce`);
        await finish("FAIL", "case запущен не с motion=reduce");
        return;
      }
      const rev = snap({
        epoch: "synthetic-agents-orbit-reduce", revision: 1,
        statusById: { ...NORMAL_STATION_STATUS, agents: "active" },
        events: [
          childNow("k-agent-a", "running", -180),
          childNow("k-agent-b", "running", -120),
          childNow("k-agent-c", "running", -60),
        ],
      });
      plan = [rev];
      send(first.id, rev);
      const state = await waitFor(
        () => (boardState().ready && boardState().agentAvatars.length === 3 ? boardState() : null),
        "три аватара при reduce",
      );
      const avatars = state.agentAvatars;
      const center = state.agentCenter;
      if (!avatars.every((entry) => entry.motion === "static")) {
        assert("orbit-reduce-static-guard", false,
          `data-orbit-motion не static: ${avatars.map((entry) => entry.motion).join(",")}`);
        await finish("FAIL", "reduce не применён к аватарам");
        return;
      }
      assert("orbit-reduce-count", avatars.length === 3, `avatars=${String(avatars.length)}`);
      assert("orbit-reduce-static", avatars.every((entry) => entry.motion === "static"),
        `motions=${avatars.map((entry) => entry.motion).join(",")}`);
      assert("orbit-reduce-no-css-motion", state.agentMotions === 0, `agentMotions=${String(state.agentMotions)}`);
      assert("orbit-reduce-no-animation-name",
        avatars.every((entry) => entry.animationName === "none"),
        `names=${JSON.stringify(avatars.map((entry) => entry.animationName))}`);
      assert("orbit-reduce-no-blink",
        state.agentBlinkAnimations.length === 3 && state.agentBlinkAnimations.every((name) => name === "none"),
        `blink=${JSON.stringify(state.agentBlinkAnimations)}`);
      assert("orbit-reduce-no-glance",
        state.agentGlanceAnimations.length === 3 && state.agentGlanceAnimations.every((name) => name === "none"),
        `glance=${JSON.stringify(state.agentGlanceAnimations)}`);
      assert("orbit-reduce-no-animated", state.animated === 0, `animated=${String(state.animated)}`);
      assert("orbit-reduce-no-smil", state.smil === 0, `smil=${String(state.smil)}`);
      const gaps = angleGaps(avatars.map((entry) => entry.angle));
      assert("orbit-reduce-120", gaps.length === 3 && gaps.every((gap) => Math.abs(gap - 120) <= 0.2),
        `gaps=${gaps.map((gap) => gap.toFixed(2)).join(",")}`);
      const angleSet = [...new Set(avatars.map((entry) => entry.angle))].sort((a, b) => a - b);
      assert("orbit-reduce-angle-set",
        angleSet.length === 3 && angleSet.every((angle, index) => Math.abs(angle - [0, 120, 240][index]) <= 0.2),
        `angles=${JSON.stringify(angleSet)}`);
      assert("orbit-reduce-on-radius", center !== null && avatars.every((entry) =>
        Math.abs(Math.hypot(entry.x - center.x, entry.y - center.y) - entry.radius) <= 0.5),
        `center=${JSON.stringify(center)} radii=${avatars.map((entry) => `${String(entry.x)},${String(entry.y)}→${String(entry.radius)}`).join(" ")}`);
      const reduceBoxes = avatarViewboxBoxes(doc());
      assert("orbit-reduce-on-radius-box", center !== null && avatars.every((entry) => {
        const box = reduceBoxes.get(entry.key) ?? null;
        return box !== null
          && Math.abs(Math.hypot(box.x + box.w / 2 - center.x, box.y + box.h / 2 - center.y) - entry.radius) <= 0.5;
      }), `center=${JSON.stringify(center)} boxes=${JSON.stringify([...reduceBoxes.entries()])} radii=${avatars.map((entry) => entry.radius).join(",")}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "agents-orbit-compact") {
      const rev = snap({
        epoch: "synthetic-agents-orbit-compact", revision: 1,
        statusById: { ...NORMAL_STATION_STATUS, agents: "active" },
        events: [
          childNow("k-agent-a", "running", -120),
          childNow("k-agent-b", "running", -60),
        ],
      });
      plan = [rev];
      send(first.id, rev);
      const state = await waitFor(
        () => (boardState().ready && boardState().agentAvatars.length === 2 ? boardState() : null),
        "два аватара в compact",
      );
      const avatars = state.agentAvatars;
      assert("orbit-compact-layout", state.layout === "compact", `layout=${String(state.layout)}`);
      assert("orbit-compact-count", avatars.length === 2, `avatars=${String(avatars.length)}`);
      assert("orbit-compact-radius-size",
        avatars.every((entry) => entry.radius === 34 && entry.size === 10),
        `radius/size=${avatars.map((entry) => `${String(entry.radius)}/${String(entry.size)}`).join(",")}`);
      const center = state.agentCenter;
      const gaps = angleGaps(avatars.map((entry) => entry.angle));
      assert("orbit-compact-equidistant",
        center !== null && gaps.length === 2 && gaps.every((gap) => Math.abs(gap - 180) <= 0.2)
          && avatars.every((entry) => Math.abs(Math.hypot(entry.x - center.x, entry.y - center.y) - entry.radius) <= 0.5),
        `gaps=${gaps.map((gap) => gap.toFixed(2)).join(",")} center=${JSON.stringify(center)}`);
      const boxesMap = avatarViewboxBoxes(doc());
      const boxes = [...boxesMap.values()];
      assert("orbit-compact-inside-viewbox", boxes.length === 2 && boxes.every((box) => box !== null
        && box.x >= -0.5 && box.y >= -0.5
        && box.x + box.w <= box.viewboxW + 0.5 && box.y + box.h <= box.viewboxH + 0.5),
        `boxes=${JSON.stringify(boxes)}`);
      assert("orbit-compact-on-radius-box", center !== null && avatars.every((entry) => {
        const box = boxesMap.get(entry.key) ?? null;
        return box !== null
          && Math.abs(Math.hypot(box.x + box.w / 2 - center.x, box.y + box.h / 2 - center.y) - entry.radius) <= 0.5;
      }), `center=${JSON.stringify(center)} boxes=${JSON.stringify([...boxesMap.entries()])} radii=${avatars.map((entry) => entry.radius).join(",")}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "agents-orbit-narrow") {
      const rev = snap({
        epoch: "synthetic-agents-orbit-narrow", revision: 1,
        statusById: { ...NORMAL_STATION_STATUS, agents: "active" },
        events: [
          childNow("k-agent-a", "running", -120),
          childNow("k-agent-b", "running", -60),
        ],
      });
      plan = [rev];
      send(first.id, rev);
      const state = await waitFor(
        () => (boardState().ready && boardState().agentAvatars.length === 2 ? boardState() : null),
        "два аватара в narrow",
      );
      const avatars = state.agentAvatars;
      assert("orbit-narrow-layout", state.layout === "narrow", `layout=${String(state.layout)}`);
      assert("orbit-narrow-count", avatars.length === 2, `avatars=${String(avatars.length)}`);
      assert("orbit-narrow-radius-size",
        avatars.every((entry) => entry.radius === 37 && entry.size === 10),
        `radius/size=${avatars.map((entry) => `${String(entry.radius)}/${String(entry.size)}`).join(",")}`);
      const center = state.agentCenter;
      const gaps = angleGaps(avatars.map((entry) => entry.angle));
      assert("orbit-narrow-equidistant",
        center !== null && gaps.length === 2 && gaps.every((gap) => Math.abs(gap - 180) <= 0.2)
          && avatars.every((entry) => Math.abs(Math.hypot(entry.x - center.x, entry.y - center.y) - entry.radius) <= 0.5),
        `gaps=${gaps.map((gap) => gap.toFixed(2)).join(",")} center=${JSON.stringify(center)}`);
      const boxesMap = avatarViewboxBoxes(doc());
      const boxes = [...boxesMap.values()];
      assert("orbit-narrow-inside-viewbox", boxes.length === 2 && boxes.every((box) => box !== null
        && box.x >= -0.5 && box.y >= -0.5
        && box.x + box.w <= box.viewboxW + 0.5 && box.y + box.h <= box.viewboxH + 0.5),
        `boxes=${JSON.stringify(boxes)}`);
      assert("orbit-narrow-on-radius-box", center !== null && avatars.every((entry) => {
        const box = boxesMap.get(entry.key) ?? null;
        return box !== null
          && Math.abs(Math.hypot(box.x + box.w / 2 - center.x, box.y + box.h / 2 - center.y) - entry.radius) <= 0.5;
      }), `center=${JSON.stringify(center)} boxes=${JSON.stringify([...boxesMap.entries()])} radii=${avatars.map((entry) => entry.radius).join(",")}`);
      const agentNode = state.stationNodes.find((entry) => entry.station === "agents");
      assert("orbit-narrow-labels-present",
        agentNode !== undefined && agentNode.statusText.length > 0 && state.labelsInsideViewbox.length === 0,
        `status=${String(agentNode?.statusText)} outside=${JSON.stringify(state.labelsInsideViewbox)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "agents-faces-order") {
      // 0.3.6: два одновременных агента — разные порядок роликов и/или фаза.
      const rev = snap({
        epoch: "synthetic-faces-order", revision: 1,
        statusById: { ...NORMAL_STATION_STATUS, agents: "active" },
        events: [
          childNow("k-face-order-a", "running", -120),
          childNow("k-face-order-b", "running", -60),
        ],
      });
      plan = [rev];
      send(first.id, rev);
      const state = await waitFor(
        () => (boardState().ready && boardState().agentAvatars.length === 2 ? boardState() : null),
        "два аватара",
      );
      const [a, b] = state.agentAvatars;
      assert("faces-order-count", state.agentAvatars.length === 2, `avatars=${String(state.agentAvatars.length)}`);
      assert("faces-order-differ",
        a.faceOrder !== b.faceOrder || a.facePhase !== b.facePhase,
        `orderA=${String(a.faceOrder)} orderB=${String(b.faceOrder)} phaseA=${String(a.facePhase)} phaseB=${String(b.facePhase)}`);
      assert("faces-order-permutation", state.agentAvatars.every((entry) => {
        const order = String(entry.faceOrder).split(",").map(Number);
        return order.length === 8 && new Set(order).size === 8 && order.every((value) => value >= 0 && value < 8);
      }), `orders=${JSON.stringify(state.agentAvatars.map((entry) => entry.faceOrder))}`);
      assert("faces-order-clips", state.agentAvatars.every((entry) => {
        const clips = String(entry.faceClips).split(",");
        return clips.length === 8 && clips.every((part) => {
          const [expression, motion] = part.split(":");
          return FACE_EXPRESSIONS.includes(expression) && FACE_MOTIONS.includes(motion);
        });
      }), `clips=${JSON.stringify(state.agentAvatars.map((entry) => entry.faceClips))}`);
      assert("faces-order-schedule", state.agentAvatars.every((entry) => {
        const clip = faceClipAt(entry);
        return clip.expression === entry.expression && clip.motion === entry.faceMotion;
      }), `expressions=${JSON.stringify(state.agentAvatars.map((entry) => [entry.expression, entry.faceMotion]))}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "agents-eyes-desync") {
      // 0.3.6: фазы моргания/взгляда двух одновременных агентов не совпадают.
      const rev = snap({
        epoch: "synthetic-eyes-desync", revision: 1,
        statusById: { ...NORMAL_STATION_STATUS, agents: "active" },
        events: [
          childNow("k-eyes-a", "running", -120),
          childNow("k-eyes-b", "running", -60),
        ],
      });
      plan = [rev];
      send(first.id, rev);
      const state = await waitFor(
        () => (boardState().ready && boardState().agentAvatars.length === 2 ? boardState() : null),
        "два аватара",
      );
      const blinks = state.agentAvatars.map((entry) => entry.blinkDelay);
      const glances = state.agentAvatars.map((entry) => entry.glanceDelay);
      assert("eyes-desync-blink", new Set(blinks).size === 2, `blink=${JSON.stringify(blinks)}`);
      assert("eyes-desync-glance", new Set(glances).size === 2, `glance=${JSON.stringify(glances)}`);
      assert("eyes-desync-phase",
        state.agentAvatars[0].facePhase !== state.agentAvatars[1].facePhase || blinks[0] !== blinks[1],
        `phase=${JSON.stringify(state.agentAvatars.map((entry) => entry.facePhase))}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "agents-faces-rich") {
      // 0.3.6: расписание проигрывается — по новой ревизии на опрос (2 с),
      // поэтому видно несколько выражений и движений; детерминизм проверяем
      // прямым пересчётом ролика по data-face-clips/phase/now-ms.
      const epoch = "synthetic-faces-rich";
      const events = [childNow("k-face-rich", "running", -60)];
      const statusById = { ...NORMAL_STATION_STATUS, agents: "active" };
      plan = [snap({ epoch, revision: 1, statusById, events })];
      send(first.id, plan.shift());
      await waitFor(
        () => (boardState().ready && boardState().agentAvatars.length === 1 ? boardState() : null),
        "один аватар",
      );
      for (let revision = 2; revision <= 16; revision += 1) {
        plan.push(snap({ epoch, revision, statusById, events }));
      }
      const seen = new Set();
      const deadline = Date.now() + 34_000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const state = boardState();
        const avatar = state.agentAvatars[0];
        if (avatar !== undefined) seen.add(`${String(avatar.expression)}|${String(avatar.faceMotion)}`);
      }
      const expressions = new Set([...seen].map((pair) => pair.split("|")[0]));
      const motions = new Set([...seen].map((pair) => pair.split("|")[1]));
      assert("faces-rich-expressions", expressions.size >= 4, `expressions=${JSON.stringify([...expressions])} seen=${String(seen.size)}`);
      assert("faces-rich-motions", motions.size >= 3, `motions=${JSON.stringify([...motions])}`);
      const last = boardState().agentAvatars[0];
      const clip = faceClipAt(last);
      assert("faces-rich-schedule",
        clip.expression === last.expression && clip.motion === last.faceMotion,
        `clip=${JSON.stringify(clip)} dom=${String(last.expression)}/${String(last.faceMotion)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "agents-faces-live") {
      // 0.3.6-фикс: живой хост — снимок стабилен (ревизия 1), панель не
      // перерисовывается, но видимое выражение/движение обязаны идти по
      // расписанию. Проверяем фактический CSS-цикл (opacity .lm-face-clip),
      // а не только наличие атрибутов.
      const epoch = "synthetic-faces-live";
      const events = [childNow("k-face-live", "running", -60)];
      const statusById = { ...NORMAL_STATION_STATUS, agents: "active" };
      plan = [snap({ epoch, revision: 1, statusById, events })];
      send(first.id, plan.shift());
      const initial = await waitFor(
        () => (boardState().ready && boardState().agentAvatars.length === 1 ? boardState() : null),
        "один аватар",
      );
      const avatar = initial.agentAvatars[0];
      const order = String(avatar.faceOrder).split(",").map(Number);
      const clips = String(avatar.faceClips).split(",").map((part) => part.split(":"));
      const seen = [];
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        const visible = boardState().agentAvatars[0]?.visibleClip ?? null;
        if (visible !== null && seen[seen.length - 1]?.clip !== visible.clip) seen.push(visible);
      }
      const distinct = new Set(seen.map((entry) => entry.clip));
      assert("faces-live-switch", distinct.size >= 4,
        `seen=${JSON.stringify(seen.map((entry) => entry.clip))}`);
      // Последовательность видимых клипов — ровно перестановка из data-face-order.
      const expected = order.map(String);
      const rotations = expected.map((_, offset) =>
        [...expected.slice(offset), ...expected.slice(0, offset)].join(","));
      const actual = seen.map((entry) => String(entry.clip)).join(",");
      assert("faces-live-order",
        rotations.some((rotation) => actual.includes(rotation)),
        `actual=${actual} expected=${JSON.stringify(expected)}`);
      // Видимое выражение/движение совпадает с данным клипом.
      assert("faces-live-fields", seen.every((entry) => {
        const clip = clips[order.indexOf(entry.clip)];
        return clip !== undefined && clip[0] === entry.expression && clip[1] === entry.motion;
      }), `seen=${JSON.stringify(seen)} clips=${String(avatar.faceClips)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "agents-orbit-colors") {
      // 0.3.6 §5a: цвет из палитры ZCode, одновременные агенты различимы,
      // один ключ хранит цвет между ревизиями.
      const epoch = "synthetic-orbit-colors";
      const events = [
        childNow("k-color-a", "running", -180),
        childNow("k-color-b", "running", -120),
        childNow("k-color-c", "running", -60),
      ];
      const statusById = { ...NORMAL_STATION_STATUS, agents: "active" };
      plan = [snap({ epoch, revision: 1, statusById, events })];
      send(first.id, plan.shift());
      const firstState = await waitFor(
        () => (boardState().ready && boardState().agentAvatars.length === 3 ? boardState() : null),
        "три аватара",
      );
      const colors1 = Object.fromEntries(firstState.agentAvatars.map((entry) => [entry.key, entry.faceColor]));
      assert("orbit-colors-count", firstState.agentAvatars.length === 3, `avatars=${String(firstState.agentAvatars.length)}`);
      assert("orbit-colors-palette",
        firstState.agentAvatars.every((entry) => FACE_PALETTE.includes(entry.faceColor)),
        `colors=${JSON.stringify(firstState.agentAvatars.map((entry) => entry.faceColor))}`);
      assert("orbit-colors-distinct",
        new Set(firstState.agentAvatars.map((entry) => entry.faceColor)).size === 3,
        `colors=${JSON.stringify(firstState.agentAvatars.map((entry) => entry.faceColor))}`);
      assert("orbit-colors-body-var",
        firstState.agentAvatars.every((entry) => String(entry.faceBodyColor).toLowerCase() === entry.faceColor.toLowerCase()),
        `body=${JSON.stringify(firstState.agentAvatars.map((entry) => entry.faceBodyColor))}`);
      plan = [snap({ epoch, revision: 2, statusById, events })];
      const secondState = await waitFor(() => {
        const state = boardState();
        return state.ready && state.agentAvatars.length === 3
          && state.agentAvatars[0].faceNowMs !== firstState.agentAvatars[0].faceNowMs
          ? state
          : null;
      }, "повторный рендер");
      const colors2 = Object.fromEntries(secondState.agentAvatars.map((entry) => [entry.key, entry.faceColor]));
      assert("orbit-colors-stable", JSON.stringify(colors1) === JSON.stringify(colors2),
        `rev1=${JSON.stringify(colors1)} rev2=${JSON.stringify(colors2)}`);
      await finish(results.every((row) => row.ok) ? "PASS" : "FAIL");
      return;
    }

    if (caseName === "map-size-stable") {
      // Размер карты не зависит от числа событий (правки приёмки 0.3.4): при
      // полном списке из 60 строк сжимается только список, рисунок карты —
      // нет. Сравнение с допуском 1 px (округление getBoundingClientRect).
      const few = [];
      for (let index = 0; index < 4; index += 1) {
        few.push(ev(`k-few-${String(index)}`, "files", "tool.file-read", "toolCall", "done", index + 1));
      }
      const many = [];
      for (let index = 0; index < 60; index += 1) {
        many.push(ev(`k-many-${String(index)}`, "files", "tool.file-read", "toolCall", "done", index + 1));
      }
      const rev1 = snap({ epoch: "synthetic-map-size", revision: 1, events: few });
      plan = [rev1];
      send(first.id, rev1);
      const small = await waitFor(() => (boardState().ready && boardState().feedRows === 4 ? boardState() : null), "4 события");
      const rev2 = snap({ epoch: "synthetic-map-size", revision: 2, events: many });
      plan = [rev2];
      const big = await waitFor(() => (boardState().ready && boardState().feedKeys.length === 60 ? boardState() : null), "60 событий");
      assert("map-size-width-stable",
        small.mapWidth !== null && big.mapWidth !== null && Math.abs(small.mapWidth - big.mapWidth) <= 1,
        `mapWidth ${String(small.mapWidth)} → ${String(big.mapWidth)}`);
      assert("map-size-height-stable",
        small.mapHeight !== null && big.mapHeight !== null && Math.abs(small.mapHeight - big.mapHeight) <= 1,
        `mapHeight ${String(small.mapHeight)} → ${String(big.mapHeight)}`);
      assert("map-size-map-not-shrunk", big.mapHeight !== null && small.mapHeight !== null
        && big.mapHeight >= small.mapHeight - 1, `mapHeight ${String(small.mapHeight)} → ${String(big.mapHeight)}`);
      // Список событий виден всегда (0.3.4, п. 3.1): при 4 и 60 событиях
      // заголовок и не меньше трёх строк целиком в окне, карта целиком в окне
      // и не перекрывает список; карта не искажена. Пока места хватает, размер
      // карты не зависит от числа событий; при нехватке карта уступает после
      // минимума списка (flex-shrink SVG), поэтому обе высоты совпадают.
      const both = [["4", small], ["60", big]];
      assert("list-visible-min",
        both.every(([, state]) => state.headingVisible === true && state.visibleRows >= 3),
        `4: heading=${String(small.headingVisible)} rows=${String(small.visibleRows)}; 60: heading=${String(big.headingVisible)} rows=${String(big.visibleRows)}`);
      assert("list-fits-viewport",
        both.every(([, state]) => state.eventsRowsHeight !== null && state.rowHeight !== null
          && state.eventsRowsHeight >= state.rowHeight * 3 - 1),
        `4: rowsH=${String(small.eventsRowsHeight)} rowH=${String(small.rowHeight)}; 60: rowsH=${String(big.eventsRowsHeight)} rowH=${String(big.rowHeight)}`);
      assert("map-inside-viewport", both.every(([, state]) => state.mapInsideViewport === true),
        `4=${String(small.mapInsideViewport)} 60=${String(big.mapInsideViewport)}`);
      assert("map-clear-of-list", both.every(([, state]) => state.mapOverlapsEvents === false),
        `4=${String(small.mapOverlapsEvents)} 60=${String(big.mapOverlapsEvents)}`);
      assert("map-not-distorted", both.every(([, state]) => state.stationRound === true),
        `4=${String(small.stationRound)} 60=${String(big.stationRound)}`);
      const scrollBox = doc().querySelector(".events-rows");
      scrollBox.scrollTop = 160;
      await new Promise((resolve) => setTimeout(resolve, 50));
      const scrolled = boardState();
      assert("list-really-scrolls",
        big.eventsScrollable === true && scrolled.eventsScrollTop > 0
          && scrolled.mapWidth !== null && big.mapWidth !== null
          && scrolled.mapHeight !== null && big.mapHeight !== null
          && Math.abs(scrolled.mapWidth - big.mapWidth) <= 1 && Math.abs(scrolled.mapHeight - big.mapHeight) <= 1,
        `scrollable=${String(big.eventsScrollable)} scrollTop=${String(scrolled.eventsScrollTop)} map=${String(big.mapWidth)}x${String(big.mapHeight)} → ${String(scrolled.mapWidth)}x${String(scrolled.mapHeight)}`);
      assert("window-not-scrollable", big.documentScrollable === false && big.scrollY === 0,
        `documentScrollable=${String(big.documentScrollable)} scrollY=${String(big.scrollY)}`);
      // Подпись под картой (.board-top) — не карта: измеряется её собственная
      // высота и flex-shrink; SVG — прямой ребёнок .board (п. 3.6).
      assert("topology-note-height-stable",
        small.boardTopHeight !== null && big.boardTopHeight !== null
        && Math.abs(small.boardTopHeight - big.boardTopHeight) <= 1,
        `topology-note ${String(small.boardTopHeight)} → ${String(big.boardTopHeight)}`);
      assert("map-size-svg-no-shrink",
        big.mapWidth !== null && big.mapHeight !== null && big.mapHeight > 0
        && Math.abs((big.mapHeight / big.mapWidth) - (small.mapHeight / small.mapWidth)) < 0.01,
        `пропорция ${String(small.mapHeight)}/${String(small.mapWidth)} → ${String(big.mapHeight)}/${String(big.mapWidth)}`);
      assert("topology-note-no-shrink", big.boardTopFlexShrink === "0",
        `topology-note flex-shrink=${String(big.boardTopFlexShrink)}`);
      assert("map-size-map-reads-viewbox", big.mapHeight !== null && big.mapSvgHeightCss !== null
        && Math.abs(big.mapHeight - parseFloat(big.mapSvgHeightCss)) <= 1,
        `rect=${String(big.mapHeight)} css=${String(big.mapSvgHeightCss)}`);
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

// - slow=1 — сжатие длинных таймеров (RPC_TIMEOUT_MS 45 с → 300 мс) до старта.
//   setInterval сжимается тоже (интервал опроса 2 с → 200 мс): иначе за 300 мс
//   тайм-аута ни один тик опроса не попал бы на зависший запрос, и сценарий
//   rpc-no-response-poll не проверял бы сброс pendingRefresh.
const SLOW_TIMER_STUB = `<script>(function(){var s=window.setTimeout,i=window.setInterval;window.setTimeout=function(f,m){if(typeof m==='number'&&m>=10000)m=300;return s.call(window,f,m);};window.setInterval=function(f,m){if(typeof m==='number'&&m>=1000)m=200;return i.call(window,f,m);};})();</script>`;

// Серверная декорация отдаваемой панели (только QA-стенд, не продукт):
//  - motionattr=always|reduce — как вставка атрибута сервером до старта приложения;
//  - slow=1 — сжатие длинных таймеров (RPC_TIMEOUT_MS 45 с → 300 мс) до старта.
const decoratePanel = (html, { motionAttr, slow }) => {
  let out = html;
  if (motionAttr === "always" || motionAttr === "reduce") {
    out = out.replace("<html", `<html data-lot-map-motion="${motionAttr}"`);
  }
  if (slow) out = out.replace("<script>", `${SLOW_TIMER_STUB}<script>`);
  return out;
};

const server = createServer(async (request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  const path = url.pathname;
  response.setHeader("Cache-Control", "no-store");
  if (request.method === "GET" && (path === "/" || path === "/panel.html" || path === "/host.js")) {
    response.setHeader("Content-Type", path === "/host.js" ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8");
    if (path === "/panel.html") {
      const motionAttr = url.searchParams.get("motionattr");
      const slow = url.searchParams.get("slow") === "1";
      response.end(decoratePanel(panel.toString("utf8"), { motionAttr, slow }));
      return;
    }
    response.end(path === "/host.js" ? `(${host.toString()})();` : page);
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
