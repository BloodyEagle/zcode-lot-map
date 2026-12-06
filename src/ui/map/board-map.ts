import { STATION_ORDER } from "../../contracts/board-snapshot";
import type {
  BoardSnapshotV1,
  EventStatus,
  ModelActivityV1,
  StationId,
  StationStatus,
} from "../../contracts/board-snapshot";
import { createAgentOrbit } from "./agent-orbit";
import { svgEl } from "./svg-util";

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
/** Координата SVG с точностью десятых — как в оригинале. */
const n1 = (value: number): string => String(round1(value));
/** Момент на «часах» SVG: отрицательный — прошлое, положительный — будущее. */
const clockSec = (ms: number): string => `${(ms / 1000).toFixed(3)}s`;

// Тайминги оригинала (hooks/draw.ts, MIT) — перенесены вместе с функциями.
const PULSE_MS = 800;
/**
 * Ступень каскада. Буквално в оригинале `begin = k*45 - age` (draw.ts:70),
 * что даёт зазор ~5.6–6.6 px на типовой спице (путь ~94–106 px, dur 800 мс).
 * Пользователь выбрал 90 мс — заметное расстояние (~11–13 px); значение
 * согласовано, поэтому берём 90. Возраст по-прежнему вычитается.
 */
const PULSE_STAGGER_MS = 90;
const RIPPLE_MS = 450;
const GLOW_MS = 3200;
const DONE_MS = 1100;
const TRAIL_STOPS = 7;
const TRAIL_HOLD_MS = 40_000;
const TRAIL_FADE_MS = 20_000;
/** Изгиб звена маршрута по числу станций между концами. */
const BEND: readonly number[] = [0.5, 0.5, 0.4, 0.45, 0.55, 0.75];

/** Окружность из двух дуг — строительная единица иконок оригинала. */
function ringPath(x: number, y: number, r: number): string {
  return `M${n1(x - r)} ${n1(y)}a${n1(r)} ${n1(r)} 0 1 0 ${n1(2 * r)} 0a${n1(r)} ${n1(r)} 0 1 0 ${n1(-2 * r)} 0`;
}

/**
 * Иконки станций — пути оригинала (hooks/setup.ts, MIT), одна строка `d` на
 * иконку. Сопоставление id: network→web, other→hooks, остальные — по имени.
 */
const STATION_ICONS: Readonly<Record<StationId, string>> = {
  you: `${ringPath(0, -3.6, 3.4)}M-6.5 8c0-4 3-6.2 6.5-6.2s6.5 2.2 6.5 6.2`,
  model:
    "M-5 -5h10v10h-10zM-2 -8.5v3.5M2 -8.5v3.5M-2 5v3.5M2 5v3.5M-8.5 -2h3.5M-8.5 2h3.5M5 -2h3.5M5 2h3.5",
  memory: `M-5 4.5L0 -5L6 3.5M-5 4.5L6 3.5${ringPath(-5, 4.5, 2.1)}${ringPath(0, -5, 2.1)}${ringPath(6, 3.5, 2.1)}`,
  files: "M-5.5 -8h7.5l3.5 3.5v12.5h-11zM2 -8v3.5h3.5",
  shell: "M-7.5 -5l5 5l-5 5M0 6h7.5",
  network: `${ringPath(0, 0, 7.8)}M-7.8 0h15.6M0 -7.8c-4.2 4.2 -4.2 11.4 0 15.6M0 -7.8c4.2 4.2 4.2 11.4 0 15.6`,
  browser: "M-8.5 -6.5h17v13h-17zM-8.5 -2.8h17M-6.3 -4.7h.1M-3.8 -4.7h.1",
  agents: `M0 -4v3.5M0 -.5L-6 4M0 -.5L6 4${ringPath(0, -6, 2.1)}${ringPath(-6.5, 5.5, 2.1)}${ringPath(6.5, 5.5, 2.1)}`,
  skills: "M1.5 -8.5L-5.5 1h4.5l-1.5 7.5l7.5 -9.8h-4.5z",
  other: `M2.5 -5.5v8a4.2 4.2 0 1 1 -8.4 0v-1.5${ringPath(2.5, -7.3, 1.8)}`,
};

/** Где прямая от `from` к `to` встречается с окружностью радиуса `r` вокруг `from`. */
function edgePoint(from: Point, to: Point, r: number): Point {
  const d = Math.hypot(to.x - from.x, to.y - from.y) || 1;
  return { x: from.x + ((to.x - from.x) * r) / d, y: from.y + ((to.y - from.y) * r) / d };
}

/** Та же линия, сдвинутая поперёк — так несколько пульсов летят рядом. */
function asidePoints(a: Point, b: Point, off: number): [Point, Point] {
  const d = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const dx = (-(b.y - a.y) * off) / d;
  const dy = ((b.x - a.x) * off) / d;
  return [
    { x: a.x + dx, y: a.y + dy },
    { x: b.x + dx, y: b.y + dy },
  ];
}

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

/** Радиус сердцевины для радиальной компоновки. */
const coreRadiusOf = (layout: MapLayout): number =>
  layout === "wide" ? WIDE_CORE_RADIUS : COMPACT_CORE_RADIUS;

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
  /** Агрегат станции — используется, когда наблюдаемых событий нет. */
  readonly status: Readonly<Record<StationStatus, string>>;
  /** Точное состояние последнего события: работа/готово/ошибка/отказ/частично. */
  readonly eventStatus: Readonly<Record<EventStatus, string>>;
  /** Подпись станции «Модель» в состоянии running (фолбэк без modelActivity). */
  readonly modelWriting: string;
  /** Точные подписи активности модели: queue/thinking/writing/pause. */
  readonly modelActivity: Readonly<Record<ModelActivityV1, string>>;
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
  /**
   * Время новейшего нового события станции (epoch-мс) для компенсации возраста
   * пульса (как `age` в оригинале). null — возраст считать нулём.
   */
  readonly startedAt: Readonly<Record<StationId, number | null>>;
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
  /** «Сейчас» для стрелок часов, ореолов и гашения трассы маршрута. */
  readonly nowMs: number;
  /** Имя работающей модели для центра; null — локализованное «Модель». */
  readonly modelName: string | null;
  /** Активность модели (queue/thinking/writing/pause); null — поля нет в снимке. */
  readonly modelActivity: ModelActivityV1 | null;
  /**
   * Доля заполнения кольца контекста (min(N/D, 1)); null — кольцо не рисуем.
   * Только измеренное кольцо: «нет данных» не превращается в нулевую дугу.
   */
  readonly ringFraction: number | null;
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
  const startedAt = {} as Record<StationId, number | null>;
  for (const id of STATION_ORDER) startedAt[id] = null;
  const previousStatus = new Map(previous.events.map((event) => [event.key, event.status]));
  const previousStation = new Map(previous.stations.map((station) => [station.id, station.status]));
  const changed = new Set<StationId>();

  for (const event of next.events) {
    const before = previousStatus.get(event.key);
    if (before === undefined) {
      // Новое событие: пополнение станции, пульс «туда». События хронологичны,
      // поэтому последнее значение — новейшее время станции.
      started[event.station] += 1;
      if (event.startedAt !== null) {
        const at = Date.parse(event.startedAt);
        if (Number.isFinite(at)) startedAt[event.station] = at;
      }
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
    startedAt,
    ended: ended as Record<StationId, MotionEnded>,
    changed,
    workBefore: previous.events.some((event) => event.status === "running"),
    workAfter: next.events.some((event) => event.status === "running"),
  };
}

/**
 * Синтетическое движение для ручного запуска пульса (клик по станции, 0.3.6):
 * тот же путь эффектов, что и для нового события, — один пульс «туда» на станцию.
 */
export function manualPulseMotion(station: StationId): BoardMotion {
  const { started, ended } = zeroMotion();
  const startedAt = {} as Record<StationId, number | null>;
  for (const id of STATION_ORDER) startedAt[id] = null;
  started[station] = 1;
  return {
    started,
    startedAt,
    ended: ended as Record<StationId, MotionEnded>,
    changed: new Set([station]),
    workBefore: true,
    workAfter: true,
  };
}

/** Собирает SVG-карту из снимка. Текст — только из закрытых словарей подписей. */
export function renderBoardMap(snapshot: BoardSnapshotV1, options: MapRenderOptions): SVGSVGElement {
  const {
    strings,
    motion,
    answerRing,
    reducedMotion,
    layout,
    width,
    nowMs,
    ringFraction,
    modelName,
    modelActivity,
  } = options;
  const statusById = new Map(snapshot.stations.map((station) => [station.id, station.status]));
  // Состояние узла — по последнему наблюдаемому событию станции (события в
  // снимке хронологические); без событий — «нет данных», а не «покой».
  const lastEventStatus = new Map<StationId, EventStatus>();
  const runningCount = {} as Record<StationId, number>;
  /** Самое раннее начало выполняющейся работы — фаза расходящегося кольца. */
  const runningStartedAt = {} as Record<StationId, number | null>;
  const alertCount = {} as Record<StationId, number>;
  const stationEventTotal = {} as Record<StationId, number>;
  /** Время последнего события станции — для ореола «недавно работала». */
  const lastEventAt = {} as Record<StationId, number | null>;
  for (const id of STATION_ORDER) {
    runningCount[id] = 0;
    runningStartedAt[id] = null;
    alertCount[id] = 0;
    stationEventTotal[id] = 0;
    lastEventAt[id] = null;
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
    if (time !== null) {
      const timeMs = Date.parse(time);
      if (Number.isFinite(timeMs)) {
        const known = lastEventAt[event.station];
        if (known === null || timeMs > known) lastEventAt[event.station] = timeMs;
      }
    }
    if (event.status === "running") {
      runningCount[event.station] += 1;
      if (event.startedAt !== null) {
        const startedMs = Date.parse(event.startedAt);
        if (Number.isFinite(startedMs)) {
          const known = runningStartedAt[event.station];
          if (known === null || startedMs < known) runningStartedAt[event.station] = startedMs;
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
    // Точная подпись модели (0.3.7) — из modelActivity; без поля (старый
    // снимок/нет данных) остаётся прежняя подпись «пишет ответ».
    if (id === "model" && modelActivity !== null) return strings.modelActivity[modelActivity];
    if (id === "model" && last === "running") return strings.modelWriting;
    return strings.eventStatus[last];
  };
  const nodeStateClass = (id: StationId, stationStatus: StationStatus): string => {
    const last = lastEventStatus.get(id);
    if (last === undefined) return `st-${stationStatus}`;
    return last === "unknown" ? "st-unknown" : `st-${last}`;
  };
  // Видимую подпись статуса не рисуем, когда состояние — unknown: неактивная
  // станция без наблюдений и последнее событие с неизвестным статусом. Класс
  // узла (стиль кольца, иконка) и всплывающая подсказка остаются прежними.
  const nodeStateHidden = (id: StationId, stationStatus: StationStatus): boolean => {
    const last = lastEventStatus.get(id);
    return last === "unknown" || (last === undefined && stationStatus === "unknown");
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

  const svg = svgEl("svg", {
    class: `map-svg map-svg--${layout}`,
    viewBox,
    role: "img",
    "aria-label": strings.mapLabel,
  }) as SVGSVGElement;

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

  // Трасса маршрута (0.3.4, как в оригинале): последние TRAIL_STOPS станций по
  // хронологии, подряд идущие повторы схлопываются, «Модель» исключена, «Вы»
  // включена. Звено — квадратичная кривая через точку изгиба; держится 40 с и
  // гаснет за 20 с (SMIL от времени события, не от задержки рендера).
  const routeVisits: Array<{ station: StationId; time: string }> = [];
  for (const event of snapshot.events) {
    if (event.station === "model") continue;
    const time = event.startedAt ?? event.endedAt;
    if (time === null) continue;
    const last = routeVisits[routeVisits.length - 1];
    if (last !== undefined && last.station === event.station) last.time = time;
    else routeVisits.push({ station: event.station, time });
  }
  const routeTrace = routeVisits.slice(-TRAIL_STOPS);
  const radialIndex = (id: StationId): number => RADIAL_STATIONS.indexOf(id as Exclude<StationId, "model">);
  const ringAt = (angle: number, factor = 1): Point => ({
    x: round1(
      (layout === "wide" ? WIDE_CENTER.x : COMPACT_CENTER.x) +
        (layout === "wide" ? WIDE_RX : COMPACT_RX) * factor * Math.sin(angle),
    ),
    y: round1(
      (layout === "wide" ? WIDE_CENTER.y : COMPACT_CENTER.y) -
        (layout === "wide" ? WIDE_RY : COMPACT_RY) * factor * Math.cos(angle),
    ),
  });
  const turnAngle = (index: number): number => (index * 2 * Math.PI) / RADIAL_STATIONS.length;
  const nodeForCurve = layout === "wide" ? WIDE_NODE_RADIUS : COMPACT_NODE_RADIUS;
  /** Звено маршрута: кривая через точку изгиба, концы обрезаны по окружностям узлов. */
  const legPath = (fromIndex: number, toIndex: number): { d: string; end: Point } => {
    const n = RADIAL_STATIONS.length;
    let steps = (((toIndex - fromIndex) % n) + n) % n;
    if (steps > n / 2) steps -= n;
    const bendFactor = BEND[Math.abs(steps)] ?? 0.5;
    const bend = ringAt(turnAngle(fromIndex + steps / 2), bendFactor);
    const a = edgePoint(positions[RADIAL_STATIONS[fromIndex]!], bend, nodeForCurve + 4);
    const b = edgePoint(positions[RADIAL_STATIONS[toIndex]!], bend, nodeForCurve + 4);
    return { d: `M${n1(a.x)} ${n1(a.y)}Q${n1(bend.x)} ${n1(bend.y)} ${n1(b.x)} ${n1(b.y)}`, end: b };
  };
  if (routeTrace.length > 1) {
    const route = svgEl("g", { class: "map-route" });
    for (let k = 1; k < routeTrace.length; k += 1) {
      const from = routeTrace[k - 1]!;
      const to = routeTrace[k]!;
      const toMs = Date.parse(to.time);
      const age = Number.isFinite(toMs) ? nowMs - toMs : 0;
      if (age >= TRAIL_HOLD_MS + TRAIL_FADE_MS) continue;
      const opacity = n1(0.12 + (0.5 * k) / (routeTrace.length - 1));
      const isHead = k === routeTrace.length - 1;
      const curved = layout !== "narrow";
      const leg = curved
        ? legPath(radialIndex(from.station), radialIndex(to.station))
        : { d: straightPath(positions[from.station], positions[to.station]), end: positions[to.station] };
      const d = leg.d;
      const link = svgEl("path", {
        class: "map-route-link",
        d,
        fill: "none",
        "stroke-width": isHead ? "1.5" : "1.1",
        "stroke-linecap": "round",
        opacity,
        ...(isHead && !reducedMotion
          ? { pathLength: "1", "stroke-dasharray": "1 1", "stroke-dashoffset": "1" }
          : {}),
      });
      if (!reducedMotion) {
        link.append(
          svgEl("animate", {
            attributeName: "opacity",
            values: `${opacity};0`,
            begin: clockSec(TRAIL_HOLD_MS - age),
            dur: clockSec(TRAIL_FADE_MS),
            fill: "freeze",
          }),
        );
        if (isHead) {
          link.append(
            svgEl("animate", {
              attributeName: "stroke-dashoffset",
              values: "1;0",
              begin: clockSec(toMs - nowMs),
              dur: ".5s",
              fill: "freeze",
            }),
          );
        }
      }
      route.append(link);
      if (isHead) {
        const end = leg.end;
        const dot = svgEl("circle", {
          class: "map-route-dot",
          cx: n1(end.x),
          cy: n1(end.y),
          r: "2.4",
          opacity: ".85",
        });
        if (!reducedMotion) {
          dot.append(
            svgEl("animate", {
              attributeName: "opacity",
              values: ".85;0",
              begin: clockSec(TRAIL_HOLD_MS - age),
              dur: clockSec(TRAIL_FADE_MS),
              fill: "freeze",
            }),
          );
        }
        route.append(dot);
      }
    }
    svg.append(route);
  }

  const changed = motion?.changed ?? null;
  const edges = svgEl("g", { class: "map-edges" });
  // Спицы: от ступицы ядра (core+8) до края узла; износ — по числу событий
  // станции (log2), поверх базовой линии — цветная линия той же толщины.
  // Спица «Вы — Модель» — от края узла «Вы» до ступицы ядра: у этой пары
  // конец `to` — само ядро, и прежняя формула давала путь нулевой длины (0.3.4).
  const radial = layout !== "narrow";
  const corePoint = positions.model;
  const hubRadius = layout === "wide" ? WIDE_CORE_RADIUS + 8 : COMPACT_CORE_RADIUS + 8;
  for (const [from, to] of EDGE_PAIRS) {
    const active = changed !== null && edgeIsActive(from, to, changed);
    const d = radial
      ? (() => {
          const fromYou = from === "you";
          const a = fromYou
            ? edgePoint(positions[from], corePoint, radius)
            : edgePoint(corePoint, positions[to], hubRadius);
          const b = fromYou
            ? edgePoint(corePoint, positions[from], hubRadius)
            : edgePoint(positions[to], corePoint, radius);
          return `M${n1(a.x)} ${n1(a.y)}L${n1(b.x)} ${n1(b.y)}`;
        })()
      : narrowEdgePath(from, to, positions);
    const worn = Math.min(1, Math.log2(1 + stationEventTotal[to]) / 7);
    const wornWidth = round1(1 + 2.6 * worn);
    const edge = svgEl("path", {
      class: active ? "map-edge is-highlight" : "map-edge",
      d,
      "data-edge": `${from}-${to}`,
    });
    edge.setAttribute("style", `--edge-w: ${String(wornWidth)}px;`);
    edges.append(edge);
    if (worn > 0) {
      const overlay = svgEl("path", {
        class: "map-edge-worn",
        d,
        "data-station": to,
      });
      overlay.setAttribute(
        "style",
        `--edge-w: ${String(wornWidth)}px; opacity: ${n1(worn * 0.55)};`,
      );
      edges.append(overlay);
    }
  }
  svg.append(edges);

  const corePosition = positions.model;

  // Линейные иконки станций: путь оригинала, цвет контура берётся от класса
  // состояния узла (CSS), заливки нет.
  const iconFor = (id: StationId): SVGGElement => {
    const icon = svgEl("g", { class: "map-node-icon" }) as SVGGElement;
    icon.append(svgEl("path", { d: STATION_ICONS[id], "stroke-width": "1.25" }));
    return icon;
  };

  // Пульс «туда» — как в оригинале (hooks/draw.ts:65-79): три кружка
  // r=radius*(1-0.27k), begin=k*45-age, dur=PULSE_MS, пик прозрачности
  // 1-0.36k (keyTimes 0;.82;1). Кружки выводятся от маленькой к большой,
  // чтобы большая была сверху. Задержка — CSS animation-delay (SMIL begin в
  // живом webview не работает), значение совпадает с оригиналом.
  const pulsePath = (a: Point, b: Point): string => `M${n1(a.x)} ${n1(a.y)}L${n1(b.x)} ${n1(b.y)}`;
  const pulseGroup = (
    station: StationId,
    a: Point,
    b: Point,
    direction: "out" | "back",
    failed: boolean,
    ageMs = 0,
  ): SVGGElement => {
    const classes = ["map-pulse", `map-pulse--${direction}`];
    if (station === "memory") classes.push("map-pulse--memory");
    if (layout === "narrow" && Math.abs(b.x - a.x) > 0.5) classes.push("map-pulse--branch");
    if (direction === "back" && failed) classes.push("map-pulse--error");
    const group = svgEl("g", {
      class: classes.join(" "),
      "data-pulse-path-length": n1(Math.hypot(b.x - a.x, b.y - a.y) || 1),
      "data-pulse-stagger-ms": String(PULSE_STAGGER_MS),
    }) as SVGGElement;
    if (direction === "back") {
      // Возврат — один кружок, без хвоста.
      const dot = svgEl("circle", { r: "2.6", opacity: "0" });
      dot.append(
        svgEl("animateMotion", { path: pulsePath(a, b), begin: "0s", dur: clockSec(PULSE_MS), fill: "freeze" }),
      );
      dot.append(
        svgEl("animate", {
          attributeName: "opacity",
          values: "1;1;0",
          keyTimes: "0;.82;1",
          begin: "0s",
          dur: clockSec(PULSE_MS),
          fill: "freeze",
        }),
      );
      group.append(dot);
      return group;
    }
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    for (let k = 2; k >= 0; k -= 1) {
      const peak = n1(1 - 0.36 * k);
      const delayMs = PULSE_STAGGER_MS * k - ageMs;
      const dot = svgEl("circle", {
        cx: n1(a.x),
        cy: n1(a.y),
        r: n1(3.8 * (1 - 0.27 * k)),
        opacity: "0",
        "data-pulse-index": String(k),
        "data-pulse-delay-ms": n1(delayMs),
      });
      dot.style.setProperty("--lm-pulse-dx", `${n1(dx)}px`);
      dot.style.setProperty("--lm-pulse-dy", `${n1(dy)}px`);
      dot.style.setProperty("--lm-pulse-peak", peak);
      dot.style.animation = `lm-pulse-move ${clockSec(PULSE_MS)} linear 1 forwards`;
      dot.style.animationDelay = `${n1(delayMs)}ms`;
      group.append(dot);
    }
    return group;
  };

  /** Рябь в точке прилёта — в момент прилёта лидера (как `PULSE_MS - age`). */
  const rippleCircle = (at: Point, nodeRadiusValue: number, failed: boolean, ageMs = 0): SVGCircleElement => {
    const circle = svgEl("circle", {
      class: failed ? "map-ripple map-ripple--error" : "map-ripple",
      cx: n1(at.x),
      cy: n1(at.y),
      r: n1(nodeRadiusValue),
      opacity: "0",
    }) as SVGCircleElement;
    const begin = clockSec(PULSE_MS - ageMs);
    circle.append(
      svgEl("animate", {
        attributeName: "r",
        values: `${n1(nodeRadiusValue)};${n1(nodeRadiusValue + 11)}`,
        begin,
        dur: clockSec(RIPPLE_MS),
        fill: "freeze",
      }),
    );
    circle.append(
      svgEl("animate", {
        attributeName: "opacity",
        values: ".7;0",
        begin,
        dur: clockSec(RIPPLE_MS),
        fill: "freeze",
      }),
    );
    return circle;
  };

  /** Вспышка-луч вдоль спицы в момент старта вызова. */
  const beamLine = (a: Point, b: Point, failed: boolean): SVGLineElement => {
    const line = svgEl("line", {
      class: failed ? "map-beam map-beam--error" : "map-beam",
      x1: n1(a.x),
      y1: n1(a.y),
      x2: n1(b.x),
      y2: n1(b.y),
      opacity: "0",
    }) as SVGLineElement;
    line.append(
      svgEl("animate", {
        attributeName: "opacity",
        values: ".75;0",
        begin: "0s",
        dur: clockSec(GLOW_MS / 2),
        fill: "freeze",
      }),
    );
    return line;
  };

  /**
   * Путь пульса и концы луча. Радиальные компоновки: от ступицы ядра до края
   * узла. Узкая: магистраль, затем отвод (ломаная линия — animateMotion её
   * проходит целиком).
   */
  const pulseGeometry = (
    id: StationId,
  ): { readonly d: string; readonly from: Point; readonly to: Point; readonly rim: Point } => {
    const node = positions[id];
    if (layout === "narrow") {
      const trunk = positions.model;
      const offTrunk = Math.abs(node.x - trunk.x) > 0.5;
      const mid = { x: trunk.x, y: node.y };
      const d = offTrunk
        ? `M${n1(trunk.x)} ${n1(trunk.y)}L${n1(mid.x)} ${n1(mid.y)}L${n1(node.x)} ${n1(node.y)}`
        : `M${n1(trunk.x)} ${n1(trunk.y)}L${n1(node.x)} ${n1(node.y)}`;
      return { d, from: trunk, to: node, rim: node };
    }
    const hub = layout === "wide" ? WIDE_CORE_RADIUS + 8 : COMPACT_CORE_RADIUS + 8;
    const a = edgePoint(corePosition, node, hub);
    const b = edgePoint(node, corePosition, radius);
    return { d: pulsePath(a, b), from: a, to: b, rim: node };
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
    const titleName = isCore ? modelName ?? strings.station.model : strings.station[id];
    title.textContent = `${titleName} — ${nodeState(id, status)}`;
    group.append(title);

    // Слои узла (снизу вверх): подложка (ореол/дуги) → кольцо → ядро → иконка →
    // орбита/бейджи → подписи. Иконка обязана идти после заливки кольца, иначе
    // её закрывает круг; ореол и дуги — до кольца, иначе ореол подкрашивает иконку.
    const coreName = isCore ? modelName ?? strings.station.model : strings.station[id];

    /** Дуга-стрелка: оборот `lapMs`, фаза — от возраста работы. */
    const handArc = (r: number, width: number, lapMs: number, once: boolean, elapsedMs: number): SVGCircleElement => {
      const arc = svgEl("circle", {
        class: "map-clock",
        cx: String(position.x),
        cy: String(position.y),
        r: String(r),
        "data-period": String(lapMs / 1000),
        "stroke-width": String(width),
        pathLength: "1",
        "stroke-dasharray": "1 1",
        "stroke-dashoffset": "1",
        transform: `rotate(-90 ${String(position.x)} ${String(position.y)})`,
      }) as SVGCircleElement;
      arc.append(
        svgEl("animate", {
          attributeName: "stroke-dashoffset",
          values: "1;0",
          begin: clockSec(-(once ? Math.min(elapsedMs, lapMs) : elapsedMs % lapMs)),
          dur: clockSec(lapMs),
          ...(once ? { fill: "freeze" } : { repeatCount: "indefinite" }),
        }),
      );
      return arc;
    };

    if (isCore) {
      // Дыхание ореола ядра (оригинал): при любой работе — 1600 мс и пик .24,
      // в покое — 4800 мс и пик .12. При reduce — статичный ореол.
      const period = working ? 1600 : 4800;
      const coreHalo = svgEl("circle", {
        class: "map-core-halo",
        cx: String(position.x),
        cy: String(position.y),
        r: String(coreRadius + 6),
        opacity: reducedMotion ? (working ? ".16" : ".08") : ".08",
      });
      if (!reducedMotion) {
        coreHalo.append(
          svgEl("animate", {
            attributeName: "r",
            values: `${String(coreRadius + 3)};${String(coreRadius + 13)};${String(coreRadius + 3)}`,
            begin: clockSec(-(nowMs % period)),
            dur: clockSec(period),
            repeatCount: "indefinite",
          }),
        );
        coreHalo.append(
          svgEl("animate", {
            attributeName: "opacity",
            values: working ? ".05;.24;.05" : ".05;.12;.05",
            begin: clockSec(-(nowMs % period)),
            dur: clockSec(period),
            repeatCount: "indefinite",
          }),
        );
      }
      group.append(coreHalo);
      // Дуги-стрелки ядра — только когда работает сама модель.
      const modelElapsed =
        runningCount[id] > 0 && runningStartedAt[id] !== null ? Math.max(0, nowMs - runningStartedAt[id]!) : null;
      if (modelElapsed !== null && !reducedMotion) {
        group.append(handArc(coreRadius + 10, 2.2, 60_000, false, modelElapsed));
        group.append(handArc(coreRadius + 15, 1.2, 600_000, true, modelElapsed));
      }
    } else if (runningCount[id] > 0) {
      // Ореол работающей станции (статичен и при reduce — это состояние).
      group.append(
        svgEl("circle", {
          class: "map-halo",
          cx: String(position.x),
          cy: String(position.y),
          r: String(nodeRadius + 10),
          opacity: ".16",
        }),
      );
      const started = runningStartedAt[id];
      if (!reducedMotion && started !== null) {
        const elapsed = Math.max(0, nowMs - started);
        // Расходящееся кольцо.
        const beat = svgEl("circle", {
          class: "map-beat",
          cx: String(position.x),
          cy: String(position.y),
          r: String(nodeRadius),
        });
        beat.append(
          svgEl("animate", {
            attributeName: "r",
            values: `${String(nodeRadius)};${String(nodeRadius + 15)}`,
            begin: clockSec(-(elapsed % 1400)),
            dur: "1.4s",
            repeatCount: "indefinite",
          }),
        );
        beat.append(
          svgEl("animate", {
            attributeName: "opacity",
            values: ".9;0",
            begin: clockSec(-(elapsed % 1400)),
            dur: "1.4s",
            repeatCount: "indefinite",
          }),
        );
        group.append(beat);
        group.append(handArc(nodeRadius + 4, 2.2, 60_000, false, elapsed));
        group.append(handArc(nodeRadius + 8, 1.2, 600_000, true, elapsed));
      }
    } else {
      // Недавно закончившая станция: ореол гаснет за 3.2 с (только анимации).
      const lastMs = lastEventAt[id];
      if (!reducedMotion && lastMs !== null) {
        const age = nowMs - lastMs;
        if (age >= 0 && age < GLOW_MS) {
          const halo = svgEl("circle", {
            class: "map-halo",
            cx: String(position.x),
            cy: String(position.y),
            r: String(nodeRadius + 10),
            opacity: "0",
          });
          halo.append(
            svgEl("animate", {
              attributeName: "opacity",
              values: ".3;0",
              begin: clockSec(-age),
              dur: clockSec(GLOW_MS),
              fill: "freeze",
            }),
          );
          group.append(halo);
        }
      }
    }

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

    const icon = iconFor(id);
    if (isCore) {
      // Иконка чипа — эмблема в верхней части ядра; подписи сдвинуты вниз.
      icon.setAttribute(
        "transform",
        layout === "wide"
          ? `translate(${String(position.x)} ${String(position.y)}) translate(0 -15)`
          : `translate(${String(position.x)} ${String(position.y)}) translate(0 -11) scale(0.8)`,
      );
    } else {
      icon.setAttribute("transform", `translate(${String(position.x)} ${String(position.y)})`);
    }
    group.append(icon);

    // Кольцо «модель думает» (0.3.4): вращающаяся дуга вокруг ядра, радиус
    // больше дуг-стрелок (core+20), чтобы не пересекаться с ними.
    if (isCore && working && !reducedMotion) {
      const orbit = svgEl("circle", {
        class: "map-working-orbit",
        cx: String(position.x),
        cy: String(position.y),
        r: String(coreRadius + 20),
        pathLength: "100",
      });
      orbit.setAttribute("style", "stroke-dasharray: 28 72;");
      group.append(orbit);
    }

    if (runningCount[id] > 1) {
      const badge = svgEl("circle", {
        class: "map-badge",
        cx: String(round1(position.x + nodeRadius * 0.74)),
        cy: String(round1(position.y - nodeRadius * 0.74)),
        r: layout === "wide" ? "8" : "7",
      });
      group.append(badge);
      const count = svgEl("text", {
        class: "map-node-count",
        x: String(round1(position.x + nodeRadius * 0.74)),
        y: String(round1(position.y - nodeRadius * 0.74 + 3)),
        "text-anchor": "middle",
      });
      count.textContent = `×${String(runningCount[id])}`;
      group.append(count);
    }

    if (alertCount[id] > 0) {
      const badge = svgEl("circle", {
        class: "map-badge map-badge--fault",
        cx: String(round1(position.x - nodeRadius * 0.74)),
        cy: String(round1(position.y - nodeRadius * 0.74)),
        r: layout === "compact" ? "6.5" : "7.5",
      });
      group.append(badge);
      const alert = svgEl("text", {
        class: "map-node-alerts",
        x: String(round1(position.x - nodeRadius * 0.74)),
        y: String(round1(position.y - nodeRadius * 0.74 + 3.1)),
        "text-anchor": "middle",
      });
      const alertLabel = String(alertCount[id]);
      alert.textContent = alertLabel;
      alert.setAttribute("data-alert-len", String(alertLabel.length));
      group.append(alert);
    }

    // Аватары работающих субагентов: только станция «agents», только текущие
    // running-события childSession. Орбита идёт после бейджей и до подписей,
    // чтобы подпись оставалась сверху.
    if (id === "agents") {
      const orbit = createAgentOrbit({
        events: snapshot.events,
        center: position,
        // 0.3.6: орбита отодвинута от узла на +10 px (nodeRadius + 9 → + 19),
        // чтобы аватары не липнули к кольцу станции и подписям.
        orbitRadius: nodeRadius + 19,
        avatarSize: layout === "wide" ? 14 : 10,
        nowMs,
        reducedMotion,
      });
      if (orbit !== null) group.append(orbit);
    }

    // Подписи: в широкой компоновке станции подписаны под узлом (как в
    // оригинале), сердцевина — внутри своего круга; в компактной и узкой —
    // двухстрочная подпись центрируется у узлу, чтобы длинный статус не обрезался
    // краем viewBox и не задевал чужие узлы.
    let labelX: number;
    let labelAnchor: "start" | "middle" | "end";
    let nameY: number;
    let statusY: number;
    if (isCore) {
      labelX = position.x;
      labelAnchor = "middle";
      // compact: подпись и статус ядра разнесены чуть шире, чем в широкой
      // (12 px против 14 px у имени), чтобы bbox не соприкасался.
      nameY = layout === "wide" ? position.y + 6 : position.y + 5;
      statusY = layout === "wide" ? position.y + 20 : position.y + 19;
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

    // Имя модели в центре: динамический размер и обрезка по ширине ядра.
    let displayName = coreName;
    let coreFontSize: number | null = null;
    if (isCore) {
      const base = layout === "wide" ? 14 : 12;
      const budget = coreRadius * 1.5;
      const size = Math.max(8, Math.min(base, budget / (0.62 * Math.max(1, displayName.length))));
      coreFontSize = round1(size);
      // Небольшой допуск на округление: «opus-4.6» обязано влезть целиком.
      const maxChars = Math.floor(budget / (0.62 * coreFontSize) + 0.05);
      if (displayName.length > maxChars && maxChars > 1) {
        displayName = `${displayName.slice(0, maxChars - 1)}…`;
      }
    }

    const name = svgEl("text", {
      class: `map-node-name${isCore ? " map-core-name" : ""}`,
      x: String(labelX),
      y: String(nameY),
      "text-anchor": labelAnchor,
    });
    if (coreFontSize !== null) {
      // Инлайн-стиль: CSS-правило .map-core-name сильнее presentation-атрибута.
      name.setAttribute("style", `font-size: ${String(coreFontSize)}px;`);
    }
    name.textContent = displayName;
    group.append(name);

    if (!nodeStateHidden(id, status)) {
      const statusText = svgEl("text", {
        class: `map-node-status${isCore ? " map-core-status" : ""}`,
        x: String(labelX),
        y: String(statusY),
        "text-anchor": labelAnchor,
      });
      statusText.textContent = nodeState(id, status);
      group.append(statusText);
    }

    nodes.append(group);
  }
  svg.append(nodes);

  // Измеренное кольцо контекста — после группы узлов, чтобы ореол ядра
  // (r до core+13) не подкрашивал дугу. Статично, не анимация.
  if (ringFraction !== null && layout !== "narrow") {
    const fraction = Math.min(Math.max(ringFraction, 0), 1);
    // Тонкий трек под измеренной дугой (как в оригинале).
    svg.append(
      svgEl("circle", {
        class: "map-ring-track",
        cx: String(corePosition.x),
        cy: String(corePosition.y),
        r: String(coreRadiusOf(layout) + 6),
      }),
    );
    const arc = svgEl("circle", {
      class: "map-ring-arc",
      cx: String(corePosition.x),
      cy: String(corePosition.y),
      r: String(coreRadiusOf(layout) + 6),
      pathLength: "100",
      transform: `rotate(-90 ${String(corePosition.x)} ${String(corePosition.y)})`,
    });
    arc.setAttribute("style", `stroke-dasharray: ${String(round1(fraction * 100))} 100;`);
    svg.append(arc);
  }

  // Эффекты (0.3.4): пульсы по разнице снимков, луч вдоль спицы, рябь в точке
  // прилёта и одно кольцо «ответ готов». SMIL fill=freeze оставляет их
  // прозрачными — отдельного удаления нет, карта пересобирается на ревизию.
  const effects = svgEl("g", { class: "map-effects" });
  if (motion !== null && !reducedMotion) {
    for (const id of STATION_ORDER) {
      const geo = pulseGeometry(id);
      // Компенсация возраста (как `age` в оригинале): событие, увиденное через
      // опрос, продолжает полёт, а не начинает его заново.
      const startedAt = motion.startedAt[id];
      const ageMs = startedAt === null || startedAt === undefined ? 0 : Math.max(0, nowMs - startedAt);
      const outCount = Math.min(motion.started[id], 3);
      for (let index = 0; index < outCount; index += 1) {
        const lane = (index - (outCount - 1) / 2) * 5;
        const [a, b] = asidePoints(geo.from, geo.to, lane);
        effects.append(pulseGroup(id, a, b, "out", false, ageMs));
        effects.append(rippleCircle(geo.rim, radius, false, ageMs));
        effects.append(beamLine(geo.from, geo.to, false));
      }
      const ended = motion.ended[id];
      const backCount = Math.min(ended.total, 3);
      for (let index = 0; index < backCount; index += 1) {
        const lane = (index - (backCount - 1) / 2) * 5;
        const [b, a] = asidePoints(geo.from, geo.to, lane);
        effects.append(pulseGroup(id, b, a, "back", ended.errors > 0));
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
          ? WIDE_CORE_RADIUS
          : layout === "compact"
            ? COMPACT_CORE_RADIUS
            : NARROW_NODE_RADIUS + 4,
      ),
      opacity: "0",
    });
    ring.append(
      svgEl("animate", {
        attributeName: "r",
        values: `${String(
          layout === "wide" ? WIDE_CORE_RADIUS : layout === "compact" ? COMPACT_CORE_RADIUS : NARROW_NODE_RADIUS + 4,
        )};${String(
          (layout === "wide" ? WIDE_CORE_RADIUS : layout === "compact" ? COMPACT_CORE_RADIUS : NARROW_NODE_RADIUS + 4) + 38,
        )}`,
        begin: "0s",
        dur: clockSec(DONE_MS),
        fill: "freeze",
      }),
    );
    ring.append(
      svgEl("animate", {
        attributeName: "opacity",
        values: ".6;0",
        begin: "0s",
        dur: clockSec(DONE_MS),
        fill: "freeze",
      }),
    );
    effects.append(ring);
  }
  svg.append(effects);
  return svg;
}
