import { STATION_ORDER } from "../../contracts/board-snapshot";
import type { BoardSnapshotV1, EventStatus, StationId, StationStatus } from "../../contracts/board-snapshot";

/**
 * Геометрия и отрисовка карты станций. Модуль ничего не знает о RPC, опросе и
 * DOM страницы: получает готовый снимок и возвращает SVG-узел.
 * Линия на карте — статическая топология станций; пульс включается только для
 * станции с новым событием/сменой состояния в новой ревизии той же epoch.
 *
 * Три компоновки: широкая («Модель» в центре, станции по эллипсу вокруг неё),
 * компактная (та же радиальная схема, уменьшенная под реальный сайдбар 400–639 px)
 * и узкая (вертикальная магистраль, станции поочерёдно слева и справа). Выбор —
 * по фактической ширине окна в момент рендера; узкая компоновка рисуется в
 * масштабе 1:1 (ширина viewBox = окну).
 */

const SVG_NS = "http://www.w3.org/2000/svg";

/** Ширина окна, начиная с которой используется широкая компоновка. */
export const WIDE_BREAKPOINT_PX = 640;
/** Ширина окна, начиная с которой — компактная радиальная компоновка. */
export const COMPACT_BREAKPOINT_PX = 400;

export type MapLayout = "wide" | "compact" | "narrow";

export function resolveMapLayout(width: number): MapLayout {
  if (width >= WIDE_BREAKPOINT_PX) return "wide";
  if (width >= COMPACT_BREAKPOINT_PX) return "compact";
  return "narrow";
}

const WIDE_VIEWBOX = { width: 460, height: 430 } as const;
const WIDE_CENTER = { x: 230, y: 212 };
const WIDE_RX = 176;
const WIDE_RY = 164;
const WIDE_NODE_RADIUS = 22;
/** Сердцевина с «Моделью»: радиус узла и ступица, где начинаются спицы. */
const WIDE_CORE_RADIUS = 40;

interface Point {
  readonly x: number;
  readonly y: number;
}

type NodePoint = Point & { readonly side?: "left" | "right" };

/** Широкая компоновка: Модель в центре, остальные станции — по эллипсу вокруг неё. */
const RADIAL_STATIONS: ReadonlyArray<Exclude<StationId, "model">> = STATION_ORDER.filter(
  (id): id is Exclude<StationId, "model"> => id !== "model",
);

const round1 = (value: number): number => Math.round(value * 10) / 10;

function widePositions(): Record<StationId, Point> {
  const positions = { model: { ...WIDE_CENTER } } as Record<StationId, Point>;
  const step = (2 * Math.PI) / RADIAL_STATIONS.length;
  RADIAL_STATIONS.forEach((id, index) => {
    const angle = index * step;
    positions[id] = {
      x: round1(WIDE_CENTER.x + WIDE_RX * Math.sin(angle)),
      y: round1(WIDE_CENTER.y - WIDE_RY * Math.cos(angle)),
    };
  });
  return positions;
}

/**
 * Компактная радиальная компоновка (400–639 px): та же схема «Модель в центре»,
 * уменьшенная под реальный сайдбар. viewBox не шире 400, узлы и ядро меньше,
 * двухстрочные подписи помещаются внутрь viewBox и не задевают чужие узлы.
 */
const COMPACT_VIEWBOX = { width: 400, height: 344 } as const;
const COMPACT_CENTER = { x: 200, y: 172 };
const COMPACT_RX = 136;
const COMPACT_RY = 124;
const COMPACT_NODE_RADIUS = 15;
const COMPACT_CORE_RADIUS = 30;

function compactPositions(): Record<StationId, Point> {
  const positions = { model: { ...COMPACT_CENTER } } as Record<StationId, Point>;
  const step = (2 * Math.PI) / RADIAL_STATIONS.length;
  RADIAL_STATIONS.forEach((id, index) => {
    const angle = index * step;
    positions[id] = {
      x: round1(COMPACT_CENTER.x + COMPACT_RX * Math.sin(angle)),
      y: round1(COMPACT_CENTER.y - COMPACT_RY * Math.cos(angle)),
    };
  });
  return positions;
}

/** Узкая компоновка: вертикальная магистраль и отводы к станциям по сторонам. */
const NARROW_NODE_RADIUS = 18;
/** Отвод от магистрали: с запасом под двухстрочную подпись самой длинной станции. */
const NARROW_BRANCH_DX = 56;
const NARROW_YOU_Y = 36;
const NARROW_MODEL_Y = 96;
const NARROW_FIRST_STATION_Y = 164;
const NARROW_STATION_GAP = 56;
const NARROW_BOTTOM_PADDING = 16;

const TOOL_STATIONS: ReadonlyArray<Exclude<StationId, "you" | "model">> = STATION_ORDER.filter(
  (id) => id !== "you" && id !== "model",
);

function narrowPositions(width: number): Record<StationId, NodePoint> {
  const trunkX = width / 2;
  const positions = {
    you: { x: trunkX, y: NARROW_YOU_Y },
    model: { x: trunkX, y: NARROW_MODEL_Y },
  } as Record<StationId, NodePoint>;
  TOOL_STATIONS.forEach((id, index) => {
    const side: "left" | "right" = index % 2 === 0 ? "left" : "right";
    positions[id] = {
      x: trunkX + (side === "left" ? -NARROW_BRANCH_DX : NARROW_BRANCH_DX),
      y: NARROW_FIRST_STATION_Y + index * NARROW_STATION_GAP,
      side,
    };
  });
  return positions;
}

function narrowHeight(): number {
  const lastY = NARROW_FIRST_STATION_Y + (TOOL_STATIONS.length - 1) * NARROW_STATION_GAP;
  // Двухстрочная подпись под последним узлом: строка статуса (30) и нижний отступ.
  return lastY + NARROW_NODE_RADIUS + 30 + NARROW_BOTTOM_PADDING;
}

/** Статическая топология: Вы → Модель → инструментальные станции. */
const EDGE_PAIRS: ReadonlyArray<readonly [StationId, StationId]> = [
  ["you", "model"],
  ["model", "files"],
  ["model", "shell"],
  ["model", "memory"],
  ["model", "agents"],
  ["model", "browser"],
  ["model", "network"],
  ["model", "skills"],
  ["model", "other"],
];

export interface MapStrings {
  readonly mapLabel: string;
  readonly station: Readonly<Record<StationId, string>>;
  /** Агрегат станции — используется, когда наблюдённых событий нет. */
  readonly status: Readonly<Record<StationStatus, string>>;
  /** Точное состояние последнего события: работа/готово/ошибка/отказ/частично. */
  readonly eventStatus: Readonly<Record<EventStatus, string>>;
  /** Подпись станции «Модель» в состоянии running. */
  readonly modelWriting: string;
}

/** Завершение работы на станции: всего и с ошибкой/отказом. */
export interface MotionEnded {
  readonly total: number;
  readonly errors: number;
}

/**
 * Движение между двумя принятыми снимками. null — историю не проигрываем
 * (первое открытие, перепривязка, восстановление, деградация).
 */
export interface BoardMotion {
  /** Число новых ключей событий по станциям в этой ревизии. */
  readonly started: Readonly<Record<StationId, number>>;
  /** События, перешедшие в terminal-статус (total) и в error/denied (errors). */
  readonly ended: Readonly<Record<StationId, MotionEnded>>;
  /** Станции с новым событием или сменой агрегата — акцент подсветки. */
  readonly changed: ReadonlySet<StationId>;
  /** Была ли работа в предыдущем снимке. */
  readonly workBefore: boolean;
  /** Есть ли работа в текущем снимке. */
  readonly workAfter: boolean;
}

export interface MapRenderOptions {
  readonly strings: MapStrings;
  /** Движение относительно предыдущего принятого снимка; null — без пульсов. */
  readonly motion: BoardMotion | null;
  /** Одноразковый сигнал «ответ готов» (два спокойных снимка после работы). */
  readonly answerRing: boolean;
  readonly reducedMotion: boolean;
  /** Компоновка; выбирается по ширине окна в момент рендера. */
  readonly layout: MapLayout;
  /** Фактическая ширина окна: она же ширина viewBox узкой компоновки. */
  readonly width: number;
  /** «Сейчас» для стрелок часов и гашения трассы маршрута. */
  readonly nowMs: number;
  /**
   * Доля заполнения кольца контекста (min(N/D, 1)); null — кольцо не рисуем.
   * Только измеренное кольцо: «нет данных» не превращается в нулевую дугу.
   */
  readonly ringFraction: number | null;
}

function setAttrs(node: SVGElement, attrs: Readonly<Record<string, string>>): void {
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
}

function svgEl(tag: string, attrs: Readonly<Record<string, string>>): SVGElement {
  const node = document.createElementNS(SVG_NS, tag) as SVGElement;
  setAttrs(node, attrs);
  return node;
}

/** Прямая связь между двумя узлами. */
function straightPath(from: Point, to: Point): string {
  return `M ${from.x} ${from.y} L ${to.x} ${to.y}`;
}

/**
 * Узкая компоновка: магистраль «Вы — Модель» продолжается до последней станции,
 * ветка «Модель — X» — горизонтальный отвод от магистрали к узлу X.
 */
function narrowEdgePath(from: StationId, to: StationId, positions: Record<StationId, NodePoint>): string {
  const trunk = positions.model;
  if (from === "you") {
    const bottom = positions[TOOL_STATIONS[TOOL_STATIONS.length - 1]].y;
    return `M ${trunk.x} ${positions.you.y} L ${trunk.x} ${bottom}`;
  }
  const node = positions[to];
  return `M ${trunk.x} ${node.y} L ${node.x} ${node.y}`;
}

/**
 * Магистраль «Вы — Модель» подсвечивается событием любого из двух узлов; ветка
 * «Модель — X» принадлежит только станции X.
 */
function edgeIsActive(
  from: StationId,
  to: StationId,
  highlight: ReadonlySet<StationId>,
): boolean {
  if (from === "you") return highlight.has("you") || highlight.has("model");
  return highlight.has(to);
}

/** Терминальные статусы события: из них работа не «заканчивается» повторно. */
const TERMINAL_EVENT_STATUSES: ReadonlySet<EventStatus> = new Set(["done", "partial", "error", "denied"]);

function zeroMotion(): {
  started: Record<StationId, number>;
  ended: Record<StationId, { total: number; errors: number }>;
} {
  const started = {} as Record<StationId, number>;
  const ended = {} as Record<StationId, { total: number; errors: number }>;
  for (const id of STATION_ORDER) {
    started[id] = 0;
    ended[id] = { total: 0, errors: 0 };
  }
  return { started, ended };
}

/**
 * Движение только для принятой новой ревизии той же epoch: первое открытие,
 * перепривязка и восстановление историю не проигрывают. Деградированный снимок
 * (busy/unavailable/stale) несёт пустые события в той же epoch, поэтому такая
 * пара тоже не даёт движения. Возвращает null, если движение не нужно.
 */
export function computeMotion(
  previous: BoardSnapshotV1 | null,
  next: BoardSnapshotV1,
): BoardMotion | null {
  if (previous === null || previous.epoch !== next.epoch) return null;
  if (next.revision <= previous.revision) return null;
  if (previous.availability !== "ok" || next.availability !== "ok") return null;

  const { started, ended } = zeroMotion();
  const previousStatus = new Map(previous.events.map((event) => [event.key, event.status]));
  const previousStation = new Map(previous.stations.map((station) => [station.id, station.status]));
  const changed = new Set<StationId>();

  for (const event of next.events) {
    const before = previousStatus.get(event.key);
    if (before === undefined) {
      // Новое событие: пополнение станции, пульс «туда».
      started[event.station] += 1;
      changed.add(event.station);
      continue;
    }
    if (TERMINAL_EVENT_STATUSES.has(event.status) && !TERMINAL_EVENT_STATUSES.has(before)) {
      const slot = ended[event.station];
      slot.total += 1;
      if (event.status === "error" || event.status === "denied") slot.errors += 1;
    }
  }
  for (const station of next.stations) {
    if (previousStation.get(station.id) !== station.status) changed.add(station.id);
  }

  return {
    started,
    ended: ended as Record<StationId, MotionEnded>,
    changed,
    workBefore: previous.events.some((event) => event.status === "running"),
    workAfter: next.events.some((event) => event.status === "running"),
  };
}

/** Собирает SVG-карту из снимка. Текст — только из закрытых словарей подписей. */
export function renderBoardMap(snapshot: BoardSnapshotV1, options: MapRenderOptions): SVGSVGElement {
  const { strings, motion, answerRing, reducedMotion, layout, width, nowMs, ringFraction } = options;
  const statusById = new Map(snapshot.stations.map((station) => [station.id, station.status]));
  // Состояние узла — по последнему наблюдённому событию станции (события в
  // снимке хронологические); без событий — «нет данных», а не «покой».
  const lastEventStatus = new Map<StationId, EventStatus>();
  const runningCount = {} as Record<StationId, number>;
  const runningStartedAt = {} as Record<StationId, number | null>;
  const alertCount = {} as Record<StationId, number>;
  const stationEventTotal = {} as Record<StationId, number>;
  for (const id of STATION_ORDER) {
    runningCount[id] = 0;
    runningStartedAt[id] = null;
    alertCount[id] = 0;
    stationEventTotal[id] = 0;
  }
  // Граница хода — последнее сообщение пользователя (kind=userMessage), а не
  // любое событие станции «Вы»: toolCall на «Вы» (AskUserQuestion) не должен
  // скрывать ошибку. Сначала находим границу отдельным проходом, затем считаем
  // ошибки и отказы строго после этой отметки: в одном проходе граница
  // обновлялась уже после добавления ошибки, и значок оставался от предыдущего
  // хода. Сравнение строгое (>) — равная отметка не «после».
  let lastYouAt: string | null = null;
  for (const event of snapshot.events) {
    if (event.kind !== "userMessage") continue;
    const time = event.startedAt ?? event.endedAt;
    if (time !== null && (lastYouAt === null || time > lastYouAt)) lastYouAt = time;
  }
  for (const event of snapshot.events) {
    lastEventStatus.set(event.station, event.status);
    stationEventTotal[event.station] += 1;
    const time = event.startedAt ?? event.endedAt;
    if (event.status === "running") {
      runningCount[event.station] += 1;
      if (event.startedAt !== null) {
        const startedMs = Date.parse(event.startedAt);
        if (Number.isFinite(startedMs)) {
          const known = runningStartedAt[event.station];
          if (known === null || startedMs > known) runningStartedAt[event.station] = startedMs;
        }
      }
    } else if (
      (event.status === "error" || event.status === "denied") &&
      time !== null &&
      (lastYouAt === null || time > lastYouAt)
    ) {
      // Ошибка/отказ после последнего сообщения пользователя — значок до следующего.
      alertCount[event.station] += 1;
    }
  }
  const working = snapshot.events.some((event) => event.status === "running");

  const nodeState = (id: StationId, stationStatus: StationStatus): string => {
    const last = lastEventStatus.get(id);
    if (last === undefined) return strings.status[stationStatus];
    // Последнее событие есть, но его состояние неизвестно — это «нет данных»,
    // а не «покой»: агрегат станции здесь не выдаём за наблюдение.
    if (last === "unknown") return strings.status.unknown;
    if (id === "model" && last === "running") return strings.modelWriting;
    return strings.eventStatus[last];
  };
  const nodeStateClass = (id: StationId, stationStatus: StationStatus): string => {
    const last = lastEventStatus.get(id);
    if (last === undefined) return `st-${stationStatus}`;
    return last === "unknown" ? "st-unknown" : `st-${last}`;
  };

  const positions: Record<StationId, NodePoint> =
    layout === "wide"
      ? widePositions()
      : layout === "compact"
        ? compactPositions()
        : narrowPositions(width);
  const radius = layout === "wide" ? WIDE_NODE_RADIUS : layout === "compact" ? COMPACT_NODE_RADIUS : NARROW_NODE_RADIUS;
  const viewBox =
    layout === "wide"
      ? `0 0 ${String(WIDE_VIEWBOX.width)} ${String(WIDE_VIEWBOX.height)}`
      : layout === "compact"
        ? `0 0 ${String(COMPACT_VIEWBOX.width)} ${String(COMPACT_VIEWBOX.height)}`
        : `0 0 ${String(width)} ${String(narrowHeight())}`;

  const svg = document.createElementNS(SVG_NS, "svg") as SVGSVGElement;
  setAttrs(svg, {
    class: `map-svg map-svg--${layout}`,
    viewBox,
    role: "img",
    "aria-label": strings.mapLabel,
  });

  if (layout === "wide" || layout === "compact") {
    // Контуры вокруг сердцевины: пунктирные эллипсы, как на исходной карте.
    const center = layout === "wide" ? WIDE_CENTER : COMPACT_CENTER;
    const rings = layout === "wide" ? [[66, 62], [104, 97], [142, 132]] : [[50, 48], [80, 76], [110, 104]];
    const contours = svgEl("g", { class: "map-contours" });
    for (const [rx, ry] of rings) {
      contours.append(
        svgEl("ellipse", {
          class: "map-contour",
          cx: String(center.x),
          cy: String(center.y),
          rx: String(rx),
          ry: String(ry),
        }),
      );
    }
    svg.append(contours);
  }

  // Трасса маршрута: последние не более пяти станций по хронологии, без «Вы»
  // и «Модели». Звено рождается вместе со своим событием; держится 40 с и
  // гаснет за 20 с (общая жизнь 60 с, отрицательная задержка по возрасту).
  const routeVisits: Array<{ station: StationId; time: string }> = [];
  for (const event of snapshot.events) {
    if (event.station === "you" || event.station === "model") continue;
    const time = event.startedAt ?? event.endedAt;
    if (time === null) continue;
    const last = routeVisits[routeVisits.length - 1];
    if (last !== undefined && last.station === event.station) last.time = time;
    else routeVisits.push({ station: event.station, time });
  }
  const routeTrace = routeVisits.slice(-5);
  if (routeTrace.length > 1) {
    const route = svgEl("g", { class: "map-route" });
    for (let index = 1; index < routeTrace.length; index += 1) {
      const from = routeTrace[index - 1];
      const to = routeTrace[index];
      const link = svgEl("path", {
        class: "map-route-link",
        d: straightPath(positions[from.station], positions[to.station]),
        pathLength: "100",
      });
      if (!reducedMotion) {
        const ageSec = Math.max(0, (nowMs - Date.parse(to.time)) / 1000);
        link.setAttribute("style", `animation-delay: -${ageSec.toFixed(3)}s;`);
      }
      route.append(link);
    }
    svg.append(route);
  }

  const changed = motion?.changed ?? null;
  const edges = svgEl("g", { class: "map-edges" });
  for (const [from, to] of EDGE_PAIRS) {
    const active = changed !== null && edgeIsActive(from, to, changed);
    const d =
      layout === "narrow" ? narrowEdgePath(from, to, positions) : straightPath(positions[from], positions[to]);
    const wornWidth = round1(1.5 + (2.5 * Math.min(stationEventTotal[to], 40)) / 40);
    const edge = svgEl("path", {
      class: active ? "map-edge is-highlight" : "map-edge",
      d,
      "data-edge": `${from}-${to}`,
    });
    edge.setAttribute("style", `--edge-w: ${String(wornWidth)}px;`);
    edges.append(edge);
  }
  svg.append(edges);

  const corePosition = positions.model;

  // Измеренное кольцо контекста: статичная тонкая дуга вокруг ядра (не анимация —
  // prefers-reduced-motion её не убирает). Доля — min(N/D, 1); при «нет данных»
  // дуги нет, чтобы нулевое заполнение не выдавалось за измерение.
  if (ringFraction !== null && layout !== "narrow") {
    const coreRadius = layout === "wide" ? WIDE_CORE_RADIUS : COMPACT_CORE_RADIUS;
    const fraction = Math.min(Math.max(ringFraction, 0), 1);
    const arc = svgEl("circle", {
      class: "map-ring-arc",
      cx: String(corePosition.x),
      cy: String(corePosition.y),
      r: String(coreRadius + 6),
      pathLength: "100",
      transform: `rotate(-90 ${String(corePosition.x)} ${String(corePosition.y)})`,
    });
    arc.setAttribute("style", `stroke-dasharray: ${String(round1(fraction * 100))} 100;`);
    svg.append(arc);
  }

  // Линейные иконки станций: одна-две фигуры, цвет контура берётся от класса
  // состояния узла (CSS), заливки нет.
  const iconFor = (id: StationId): SVGGElement => {
    const icon = svgEl("g", { class: "map-node-icon" }) as SVGGElement;
    const add = (tag: string, attrs: Readonly<Record<string, string>>): void => {
      icon.append(svgEl(tag, attrs));
    };
    switch (id) {
      case "you":
        add("circle", { cx: "0", cy: "-3.5", r: "3" });
        add("path", { d: "M -6 7 Q 0 1 6 7" });
        break;
      case "model":
        add("path", { d: "M 0 -8 L 2.2 -2.2 L 8 0 L 2.2 2.2 L 0 8 L -2.2 2.2 L -8 0 L -2.2 -2.2 Z" });
        break;
      case "shell":
        add("path", { d: "M -5 4 L -1 0 L -5 -4" });
        add("path", { d: "M 1 5 L 6 5" });
        break;
      case "files":
        add("rect", { x: "-5", y: "-7", width: "10", height: "14" });
        add("path", { d: "M -5 -2 L 5 -2" });
        break;
      case "browser":
        add("circle", { cx: "0", cy: "0", r: "7" });
        add("path", { d: "M -7 0 L 7 0 M 0 -7 L 0 7" });
        break;
      case "network":
        add("circle", { cx: "-5", cy: "4", r: "1.6" });
        add("circle", { cx: "5", cy: "4", r: "1.6" });
        add("circle", { cx: "0", cy: "-4", r: "1.6" });
        add("path", { d: "M -3.8 3.2 L -1 0.4 M 3.8 3.2 L 1 0.4" });
        break;
      case "memory":
        add("rect", { x: "-6", y: "-5", width: "12", height: "10" });
        add("path", { d: "M -3 -5 L -3 -8 M 0 -5 L 0 -8 M 3 -5 L 3 -8" });
        break;
      case "skills":
        add("path", { d: "M 1 -8 L -4 1 L 0 1 L -1 8 L 4 -1 L 0 -1 Z" });
        break;
      case "agents":
        add("circle", { cx: "-3.2", cy: "0", r: "3.4" });
        add("circle", { cx: "3.2", cy: "0", r: "3.4" });
        break;
      case "other":
        add("circle", { cx: "-4.5", cy: "0", r: "1.3" });
        add("circle", { cx: "0", cy: "0", r: "1.3" });
        add("circle", { cx: "4.5", cy: "0", r: "1.3" });
        break;
    }
    return icon;
  };

  // Пульс «туда»/«обратно»: светящаяся точка летит от ядра к станции и но́зад.
  // В узкой компоновке ветка идёт по магистрали, затем по короткому отводу.
  const pulse = (
    station: StationId,
    direction: "out" | "back",
    delayMs: number,
    failed: boolean,
  ): SVGCircleElement => {
    const node = positions[station];
    const fromX = direction === "out" ? corePosition.x : node.x;
    const fromY = direction === "out" ? corePosition.y : node.y;
    const dx = direction === "out" ? node.x - corePosition.x : corePosition.x - node.x;
    const dy = direction === "out" ? node.y - corePosition.y : corePosition.y - node.y;
    const branch = layout === "narrow" && Math.abs(dx) > 0.5;
    const classes = ["map-pulse", `map-pulse--${direction}`];
    if (branch) classes.push("map-pulse--branch");
    if (direction === "back" && failed) classes.push("map-pulse--error");
    const dot = svgEl("circle", {
      class: classes.join(" "),
      cx: String(fromX),
      cy: String(fromY),
      r: "3",
    }) as SVGCircleElement;
    dot.setAttribute(
      "style",
      `--dx: ${String(round1(dx))}px; --dy: ${String(round1(dy))}px; animation-delay: ${String(delayMs)}ms;`,
    );
    dot.addEventListener("animationend", () => dot.remove());
    return dot;
  };

  const nodes = svgEl("g", { class: "map-nodes" });
  for (const id of STATION_ORDER) {
    const status = statusById.get(id) ?? "unknown";
    const position = positions[id];
    // В широкой и компактной компоновке «Модель» — сердцевина кольца, а не узел на нём.
    const isCore = layout !== "narrow" && id === "model";
    const coreRadius = layout === "wide" ? WIDE_CORE_RADIUS : COMPACT_CORE_RADIUS;
    const nodeRadius = isCore ? coreRadius : radius;
    const isHighlight = changed !== null && changed.has(id);
    const groupClasses = [`map-station ${nodeStateClass(id, status)}`];
    if (isHighlight) groupClasses.push("is-highlight");
    if (isCore && working) groupClasses.push("is-working");
    const group = svgEl("g", { class: groupClasses.join(" "), "data-station": id });
    if (layout === "narrow" && position.side !== undefined) {
      group.setAttribute("data-side", position.side);
    }

    const title = svgEl("title", {});
    title.textContent = `${strings.station[id]} — ${nodeState(id, status)}`;
    group.append(title);

    const icon = iconFor(id);
    icon.setAttribute("transform", `translate(${String(position.x)} ${String(position.y)})`);
    group.append(icon);

    group.append(
      svgEl("circle", {
        class: "map-node-ring",
        cx: String(position.x),
        cy: String(position.y),
        r: String(nodeRadius),
      }),
    );
    group.append(
      svgEl("circle", {
        class: "map-node-core",
        cx: String(position.x),
        cy: String(position.y),
        r: String(nodeRadius - 6),
      }),
    );

    // Стрелки часов: внутренняя — оборот за минуту, внешняя — за десять;
    // отрицательная задержка равна возрасту самого позднего running-события.
    if (runningCount[id] > 0 && !reducedMotion) {
      const startedMs = runningStartedAt[id];
      if (startedMs !== null) {
        const ageSec = Math.max(0, (nowMs - startedMs) / 1000);
        for (const [period, inner, outer] of [[60, 4, 8], [600, 9, 13]] as const) {
          const clock = svgEl("path", {
            class: "map-clock",
            d: `M ${position.x} ${position.y - nodeRadius - inner} L ${position.x} ${position.y - nodeRadius - outer} M ${position.x} ${position.y + nodeRadius + outer} L ${position.x} ${position.y + nodeRadius + inner}`,
            "data-period": String(period),
          });
          clock.setAttribute(
            "style",
            `animation-duration: ${String(period)}s; animation-delay: -${ageSec.toFixed(3)}s;`,
          );
          group.append(clock);
        }
      }
    }

    if (runningCount[id] > 1) {
      const count = svgEl("text", {
        class: "map-node-count",
        x: String(position.x + nodeRadius * 0.75),
        y: String(position.y - nodeRadius * 0.7),
        "text-anchor": "middle",
      });
      count.textContent = `×${String(runningCount[id])}`;
      group.append(count);
    }

    if (alertCount[id] > 0) {
      const alert = svgEl("text", {
        class: "map-node-alerts",
        x: String(position.x - nodeRadius * 0.75),
        y: String(position.y - nodeRadius * 0.7),
        "text-anchor": "middle",
      });
      alert.textContent = String(alertCount[id]);
      group.append(alert);
    }

    // Подписи: в широкой компоновке stationы подписаны под узлом (как в
    // оригинале), сердцевина — внутри своего круга; в компактной и узкой —
    // двухстрочная подпись центрируется у узла, чтобы длинный статус не обрезался
    // краем viewBox и не задевал чужие узлы.
    let labelX: number;
    let labelAnchor: "start" | "middle" | "end";
    let nameY: number;
    let statusY: number;
    if (isCore) {
      labelX = position.x;
      labelAnchor = "middle";
      nameY = position.y - 2;
      statusY = position.y + 16;
    } else {
      labelX = position.x;
      labelAnchor = "middle";
      if (layout === "wide") {
        nameY = position.y + nodeRadius + 15;
        statusY = position.y + nodeRadius + 29;
      } else if (layout === "compact") {
        nameY = position.y + nodeRadius + 13;
        statusY = position.y + nodeRadius + 25;
      } else {
        nameY = position.y + nodeRadius + 14;
        statusY = position.y + nodeRadius + 27;
      }
    }

    const name = svgEl("text", {
      class: `map-node-name${isCore ? " map-core-name" : ""}`,
      x: String(labelX),
      y: String(nameY),
      "text-anchor": labelAnchor,
    });
    name.textContent = strings.station[id];
    group.append(name);

    const statusText = svgEl("text", {
      class: `map-node-status${isCore ? " map-core-status" : ""}`,
      x: String(labelX),
      y: String(statusY),
      "text-anchor": labelAnchor,
    });
    statusText.textContent = nodeState(id, status);
    group.append(statusText);

    nodes.append(group);
  }
  svg.append(nodes);

  // Эффекты: пульсы по разнице снимков и одно кольцо «ответ готов». Элементы
  // живут до animationend и удаляются сами; на покоящейся карте их нет.
  const effects = svgEl("g", { class: "map-effects" });
  if (motion !== null && !reducedMotion) {
    for (const id of STATION_ORDER) {
      const startedCount = motion.started[id];
      for (let index = 0; index < Math.min(startedCount, 3); index += 1) {
        effects.append(pulse(id, "out", index * 120, false));
      }
      const ended = motion.ended[id];
      for (let index = 0; index < Math.min(ended.total, 3); index += 1) {
        effects.append(pulse(id, "back", index * 120, ended.errors > 0));
      }
    }
  }
  if (answerRing && !reducedMotion) {
    const ring = svgEl("circle", {
      class: "map-answer-ring",
      cx: String(corePosition.x),
      cy: String(corePosition.y),
      r: String(
        layout === "wide"
          ? WIDE_CORE_RADIUS - 2
          : layout === "compact"
            ? COMPACT_CORE_RADIUS - 2
            : NARROW_NODE_RADIUS + 4,
      ),
    });
    ring.addEventListener("animationend", () => ring.remove());
    effects.append(ring);
  }
  svg.append(effects);
  return svg;
}
