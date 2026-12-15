import { App } from "@modelcontextprotocol/ext-apps";
import { STATION_ORDER, safeParseBoardSnapshotV1 } from "../../contracts/board-snapshot";
import type {
  BindFailReason,
  BoardSnapshotV1,
  DegradationCode,
  EventStatus,
  LabelKey,
  SnapshotAvailability,
  SnapshotMode,
  StationId,
  StationStatus,
} from "../../contracts/board-snapshot";
import { BOARD_SURFACE_ID, GET_BOARD_TOOL_NAME, SERVER_VERSION } from "../../contracts/rpc";
import { computeMotion, manualPulseMotion, renderBoardMap, resolveMapLayout, type BoardMotion } from "../map/board-map";

/**
 * Bootstrap страницы панели (спайк этапа 1).
 * Один App на страницу; обработчики до connect; после connect — capability check
 * и первый явный app-only запрос. Отсутствие ontoolresult при ручном открытии —
 * норма: снимок получаем сами. Таймеров и опроса нет.
 */

type PanelStatus =
  | { state: "connecting" }
  | { state: "ready" }
  | { state: "rpc-failed" }
  | { state: "invalid-snapshot"; issuePath: string; issueCount: number }
  | { state: "wrong-surface" };

const STATION_LABELS_RU: Record<StationId, string> = {
  you: "Вы",
  model: "Модель",
  shell: "Shell",
  files: "Файлы",
  browser: "Браузер",
  network: "Сеть",
  memory: "Память",
  skills: "Skills",
  agents: "Субагенты",
  other: "Прочее",
};

const STATION_LABELS_EN: Record<StationId, string> = {
  you: "You",
  model: "Model",
  shell: "Shell",
  files: "Files",
  browser: "Browser",
  network: "Network",
  memory: "Memory",
  skills: "Skills",
  agents: "Subagents",
  other: "Other",
};

const LABEL_KEY_LABELS_RU: Record<LabelKey, string> = {
  "station.you": "Вы",
  "station.model": "Модель",
  "station.shell": "Shell",
  "station.files": "Файлы",
  "station.browser": "Браузер",
  "station.network": "Сеть",
  "station.memory": "Память",
  "station.skills": "Skills",
  "station.agents": "Субагенты",
  "station.other": "Прочее",
  "tool.bash": "Bash",
  "tool.file-read": "Чтение файла",
  "tool.file-write": "Запись файла",
  "tool.file-edit": "Правка файла",
  "tool.file-search": "Поиск по файлам",
  "tool.agent": "Агент",
  "tool.web-fetch": "WebFetch",
  "tool.web-search": "WebSearch",
  "tool.memory": "Память",
  "tool.skill": "Skill",
};

const LABEL_KEY_LABELS_EN: Record<LabelKey, string> = {
  "station.you": "You",
  "station.model": "Model",
  "station.shell": "Shell",
  "station.files": "Files",
  "station.browser": "Browser",
  "station.network": "Network",
  "station.memory": "Memory",
  "station.skills": "Skills",
  "station.agents": "Subagents",
  "station.other": "Other",
  "tool.bash": "Bash",
  "tool.file-read": "File read",
  "tool.file-write": "File write",
  "tool.file-edit": "File edit",
  "tool.file-search": "File search",
  "tool.agent": "Agent",
  "tool.web-fetch": "WebFetch",
  "tool.web-search": "WebSearch",
  "tool.memory": "Memory",
  "tool.skill": "Skill",
};

const EVENT_STATUS_LABELS_RU: Record<EventStatus, string> = {
  running: "выполняется",
  done: "готово",
  error: "ошибка",
  denied: "отказано в праве",
  partial: "частично",
  unknown: "нет данных",
};

const EVENT_STATUS_LABELS_EN: Record<EventStatus, string> = {
  running: "running",
  done: "done",
  error: "error",
  denied: "denied",
  partial: "partial",
  unknown: "unknown",
};

const STATION_STATUS_LABELS_RU: Record<StationStatus, string> = {
  idle: "пауза",
  active: "в работе",
  attention: "нужно внимание",
  unknown: "нет данных",
};

const STATION_STATUS_LABELS_EN: Record<StationStatus, string> = {
  idle: "idle",
  active: "active",
  attention: "attention",
  unknown: "unknown",
};

const MODE_LABELS_RU: Record<SnapshotMode, string> = {
  current: "текущий чат",
  selected: "выбранный чат",
  unbound: "привязка не определена",
};

const MODE_LABELS_EN: Record<SnapshotMode, string> = {
  current: "current chat",
  selected: "selected chat",
  unbound: "not bound",
};

const AVAILABILITY_LABELS_RU: Record<SnapshotAvailability, string> = {
  ok: "данные доступны",
  busy: "занято (BUSY)",
  unavailable: "недоступны",
  stale: "устаревший снимок",
};

const AVAILABILITY_LABELS_EN: Record<SnapshotAvailability, string> = {
  ok: "available",
  busy: "busy",
  unavailable: "unavailable",
  stale: "stale",
};

/** Коды причин отказа привязки — короткие проверенные формулировки, без путей и деталей. */
const BIND_FAIL_LABELS_RU: Record<BindFailReason, string> = {
  "no-call-metadata": "нет метаданных вызова",
  "conflicting-metadata": "метаданные вызова противоречивы",
  "invalid-metadata-type": "неверный тип метаданных вызова",
  "unsupported-host": "неизвестная версия или режим хоста",
  "not-local": "чат не локальный",
  "ownership-unproven": "принадлежность чату не доказана",
  "profile-unavailable":
    "профиль не подтверждён: база чата не найдена автоматически. Откройте панель рядом с сохранённым чатом или задайте полный путь sessionDbPath в настройках плагина",
};

const BIND_FAIL_LABELS_EN: Record<BindFailReason, string> = {
  "no-call-metadata": "no call metadata",
  "conflicting-metadata": "conflicting call metadata",
  "invalid-metadata-type": "invalid metadata type",
  "unsupported-host": "unknown host version or mode",
  "not-local": "not a local chat",
  "ownership-unproven": "chat ownership unproven",
  "profile-unavailable":
    "profile not confirmed: chat database not found automatically. Open the panel next to a saved chat or set the full sessionDbPath in the plugin settings",
};

/** Коды деградации снимка — закрытый словарь без путей и деталей. */
const DEGRADE_LABELS_RU: Record<DegradationCode, string> = {
  "db-busy": "база занята, читаем повторно",
  "db-unavailable": "база недоступна",
  "schema-unsupported": "схема базы не поддерживается",
  "read-failed": "чтение базы не удалось",
};

const DEGRADE_LABELS_EN: Record<DegradationCode, string> = {
  "db-busy": "database busy, retrying",
  "db-unavailable": "database unavailable",
  "schema-unsupported": "database schema is not supported",
  "read-failed": "database read failed",
};

/** Процент заполнения кольца: целое, без округления вверх за пределы окна. */
function ringPercent(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.min(100, Math.round((numerator / denominator) * 100));
}

/**
 * Доля заполнения дуги карты: min(N/D, 1). Только измеренное кольцо с годным
 * знаменателем; иначе null — дуга не рисуется («нет данных» ≠ нулевое кольцо).
 */
function ringFractionOf(snapshot: BoardSnapshotV1 | null): number | null {
  const ring = snapshot?.ring;
  if (ring === null || ring === undefined || ring.status !== "measured") return null;
  if (typeof ring.numerator !== "number" || typeof ring.denominator !== "number") return null;
  if (ring.denominator <= 0 || ring.numerator < 0) return null;
  return Math.min(ring.numerator / ring.denominator, 1);
}

const TEXT_RU = {
  title: "lot-map — карта чата",
  statusReady: "готово",
  statusConnecting: "подключение…",
  statusRpcFailed: "RPC get_board отклонён",
  rpcRecoverNote:
    "Откройте сохранённый чат. Если хост запрашивает разрешение, разрешите lot-map → get_board. Нажмите «Обновить», чтобы запросить один снимок.",
  statusInvalidSnapshot: "снимок не соответствует контракту",
  statusWrongSurface: "поверхность не подтверждена — данные не запрашиваются",
  bindOk: "привязка подтверждена",
  bindWaiting: "ожидание сохранения чата",
  refresh: "Обновить",
  viewLabel: "Вид",
  viewMap: "Карта",
  viewList: "Список",
  mapLabel: "Карта станций чата",
  modelWriting: "пишет ответ",
  modelBusy: "Модель пишет",
  modelActivityQueue: "в очереди",
  modelActivityThinking: "думает",
  modelActivityWriting: "пишет ответ",
  modelActivityPause: "пауза",
  modelActivityNowQueue: "Модель в очереди",
  modelActivityNowThinking: "Модель думает",
  modelActivityNowWriting: "Модель пишет",
  modelActivityNowPause: "Модель на паузе",
  nowPrefix: "Сейчас:",
  topologyNote: "Линии — схема станций; подсветка — наблюдаемое событие.",
  boardHiddenUnbound: "Карта и лента убраны: привязка к чату не подтверждена",
  stateBusy: "база занята, читаем повторно",
  stateUnavailable: "данные недоступны",
  staleNote: "устаревший снимок",
  stationsHeading: "Станции",
  eventsHeading: "События",
  newMessage: "новое сообщение",
  noEvents: "Событий нет",
  eventsSummary: (shown: number, total: number): string =>
    `Показаны последние ${String(shown)} из ${String(total)} событий`,
  ringUnknown: "Контекст: нет данных",
  ringMeasured: (numerator: number, denominator: number): string =>
    `Контекст: ${String(numerator)} / ${String(denominator)} · ${String(ringPercent(numerator, denominator))}%`,
} as const;

const TEXT_EN = {
  title: "lot-map — chat map",
  statusReady: "ready",
  statusConnecting: "connecting…",
  statusRpcFailed: "RPC get_board failed",
  rpcRecoverNote:
    'Open a saved chat. If the host asks for permission, allow lot-map → get_board. Press "Refresh" to request one snapshot.',
  statusInvalidSnapshot: "snapshot violates the contract",
  statusWrongSurface: "surface not verified — no data requested",
  bindOk: "binding verified",
  bindWaiting: "waiting for the chat to be stored",
  refresh: "Refresh",
  viewLabel: "View",
  viewMap: "Map",
  viewList: "List",
  mapLabel: "Chat station map",
  modelWriting: "writing",
  modelBusy: "Model is writing",
  modelActivityQueue: "queued",
  modelActivityThinking: "thinking",
  modelActivityWriting: "writing",
  modelActivityPause: "pause",
  modelActivityNowQueue: "Model queued",
  modelActivityNowThinking: "Model thinking",
  modelActivityNowWriting: "Model writing",
  modelActivityNowPause: "Model paused",
  nowPrefix: "Now:",
  topologyNote: "Lines show station topology; highlights mark observed events.",
  boardHiddenUnbound: "Map and feed hidden: chat binding not confirmed",
  stateBusy: "database busy, retrying",
  stateUnavailable: "data unavailable",
  staleNote: "stale snapshot",
  stationsHeading: "Stations",
  eventsHeading: "Events",
  newMessage: "new message",
  noEvents: "No events",
  eventsSummary: (shown: number, total: number): string =>
    `Showing last ${String(shown)} of ${String(total)} events`,
  ringUnknown: "Context: no data",
  ringMeasured: (numerator: number, denominator: number): string =>
    `Context: ${String(numerator)} / ${String(denominator)} · ${String(ringPercent(numerator, denominator))}%`,
} as const;

const app = new App({ name: "lot-map panel", version: SERVER_VERSION }, {});
let status: PanelStatus = { state: "connecting" };
let snapshot: BoardSnapshotV1 | null = null;
/**
 * Гейт принадлежности страницы (уточнение приёмки этапа 2): пока
 * experimental["zcode/surface"].id не подтверждён как "board", get_board не
 * вызывается и данные не показываются — включая ранний ontoolresult.
 */
let surfaceVerified = false;
let bootstrapStarted = false;
// G5: ручное обновление и опрос видимой страницы. Пока запрос в работе,
// повторные нажатия и тики объединяются.
const POLL_INTERVAL_MS = 2000;
// 0.3.4: ответ RPC, который не пришёл вовсе (хост держит запрос прав), не
// должен вечно держать inflight и блокировать опрос и «Обновить». Тайм-аут —
// как отказ RPC: закрытая подсказка, остановленный опрос, освобождённый inflight;
// поздний ответ этой попытки игнорируется по токену попытки.
const RPC_TIMEOUT_MS = 45_000;
let inflight = false;
// Токен попытки: увеличивается на каждый запуск fetchSnapshot, поэтому ответ
// отменённой/просроченной попытки отбрасывается даже внутри одной привязки.
let rpcAttempt = 0;
// Последняя принятая привязка не теряется при очистке снимка из-за ошибки.
let acceptedEpoch: string | undefined;
let bindingGeneration = 0;
let pendingRefresh = false;
let pollTimer: number | null = null;
// G6 (план §5): после отказа RPC автоопрос остановлен и сам не возобновляется
// (в том числе по visibility/pageshow) — паузу снимает только успешное чтение,
// например ручной Refresh. Ручные нажатия не блокируются.
let autoPaused = false;

// Представление: карта — вид по умолчанию при любой ширине (узкая компоновка
// рисуется в масштабе 1:1). Подсветка, вычисленная для новой ревизии той же
// epoch, потребляется первым же рендером.
const EVENTS_UI_LIMIT = 60;
let view: "map" | "list" = "map";
let pendingMotion: BoardMotion | null = null;
// «Ответ готов»: кольцо только после двух подряд снимков без работы, чтобы
// пауза между инструментом и моделью не давала ложного кольца. Первое открытие,
// перепривязка и восстановление историю не проигрывают.
let workSeen = false;
let calmSnapshots = 0;
let answerDue = false;
// Ключ рендера: при равенстве предыдущему перерисовка пропускается, поэтому
// фокус и прокрутка не сбрасываются каждым тиком опроса.
let lastRenderKey: string | null = null;

function readSurfaceId(): string | undefined {
  const fromCaps = app.getHostCapabilities()?.experimental?.["zcode/surface"];
  const fromCtx: unknown = app.getHostContext()?.["zcode/surface"];
  for (const value of [fromCaps, fromCtx]) {
    if (typeof value === "object" && value !== null) {
      const id = (value as { id?: unknown }).id;
      if (typeof id === "string" && id.length > 0) return id;
    }
  }
  return undefined;
}

function hasRunning(snapshot: BoardSnapshotV1): boolean {
  return snapshot.events.some((event) => event.status === "running");
}

/** Считает спокойные снимки после работы; answerDue — одноразовый сигнал кольцу. */
function trackWork(previous: BoardSnapshotV1 | null, next: BoardSnapshotV1): void {
  const usable = next.availability === "ok" && next.bind.status === "ok";
  if (previous === null || previous.epoch !== next.epoch || !usable) {
    workSeen = hasRunning(next);
    calmSnapshots = 0;
    answerDue = false;
    return;
  }
  if (hasRunning(next)) {
    workSeen = true;
    calmSnapshots = 0;
    answerDue = false;
    return;
  }
  if (!workSeen) {
    calmSnapshots = 0;
    return;
  }
  calmSnapshots += 1;
  if (calmSnapshots >= 2) {
    answerDue = true;
    workSeen = false;
    calmSnapshots = 0;
  }
}

function applySnapshot(value: unknown): void {
  const parsed = safeParseBoardSnapshotV1(value);
  if (parsed.ok) {
    // Движение (пульсы) — только при новой ревизии той же epoch; перепривязка,
    // первое открытие и восстановление после ошибки историю не проигрывают.
    pendingMotion = computeMotion(snapshot, parsed.snapshot);
    trackWork(snapshot, parsed.snapshot);
    // Оба пути принимают привязку здесь. A → B → A меняет поколение дважды.
    if (parsed.snapshot.epoch !== acceptedEpoch) {
      acceptedEpoch = parsed.snapshot.epoch;
      bindingGeneration += 1;
    }
    snapshot = parsed.snapshot;
    status = { state: "ready" };
  } else {
    // В DOM не выводим тексты issues: они могут цитировать проверяемое значение.
    // Только путь и количество нарушений — короткая локализуемая причина.
    const firstPath = (parsed.issues[0] ?? "").split(":")[0] ?? "(root)";
    snapshot = null;
    pendingMotion = null;
    status = { state: "invalid-snapshot", issuePath: firstPath, issueCount: parsed.issues.length };
  }
  render();
}

async function fetchSnapshot(): Promise<void> {
  if (inflight) {
    // Не более одного запроса: нажатие/тик во время запроса объединяются.
    pendingRefresh = true;
    return;
  }
  const generation = bindingGeneration;
  rpcAttempt += 1;
  const attempt = rpcAttempt;
  inflight = true;
  let timedOut = false;
  const timer = window.setTimeout(() => {
    timedOut = true;
    // Тайм-аут (0.3.4): та же закрытая подсказка и остановленный опрос, что при
    // отказе RPC; inflight освобождается, чтобы «Обновить» работал. Поздний
    // ответ этой попытки игнорируется — по timedOut и по токену attempt.
    // Объединённое перечитывание снимается: пока запрос висел, тик опроса или
    // нажатие могли выставить pendingRefresh, и без сброса оно отправило бы
    // лишний запрос после восстановления (замечание приёмки 0.3.4).
    status = { state: "rpc-failed" };
    snapshot = null;
    pendingMotion = null;
    answerDue = false;
    stopPolling();
    autoPaused = true;
    pendingRefresh = false;
    render();
    inflight = false;
  }, RPC_TIMEOUT_MS);
  try {
    const result = await app.callServerTool({ name: GET_BOARD_TOOL_NAME, arguments: {} });
    if (timedOut || attempt !== rpcAttempt || generation !== bindingGeneration) return;
    applySnapshot(result.structuredContent);
    // Успешное чтение снимает паузу после отказа (план §5).
    if (status.state === "ready") {
      autoPaused = false;
      startPolling();
    }
  } catch {
    if (timedOut || attempt !== rpcAttempt || generation !== bindingGeneration) return;
    // Отказ RPC, включая отказ в праве: показать закрытую подсказку, остановить
    // автоматические RPC, не запрашивать разрешение в цикле (план §5). Текст
    // хоста в DOM не выводим — только фиксированная инструкция.
    status = { state: "rpc-failed" };
    snapshot = null;
    pendingMotion = null;
    answerDue = false;
    stopPolling();
    autoPaused = true;
    pendingRefresh = false;
    render();
  } finally {
    window.clearTimeout(timer);
    // Просроченная попытка не снимает защиту «не более одного запроса» с новой
    // попытки: поздний ответ приходит, когда inflight уже принадлежит попытке,
    // запущенной после «Обновить» (замечание приёмки 0.3.4). `return` внутри
    // `finally` подавлял бы исключение из `try`, поэтому ветка — условный блок.
    if (attempt === rpcAttempt) {
      inflight = false;
      // Объединённое повторное чтение — только для видимой страницы.
      if (pendingRefresh && document.visibilityState === "visible" && surfaceVerified) {
        pendingRefresh = false;
        void fetchSnapshot();
      }
    }
  }
}

/** Опрос ведёт только таймер и только пока страница видима. */
function startPolling(): void {
  if (pollTimer !== null) return;
  pollTimer = window.setInterval(() => {
    if (document.visibilityState !== "visible") return;
    if (!surfaceVerified) return;
    void fetchSnapshot();
  }, POLL_INTERVAL_MS);
}

function stopPolling(): void {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
}

function startBootstrapIfSurfaceVerified(): void {
  if (bootstrapStarted) return;
  if (readSurfaceId() !== BOARD_SURFACE_ID) return;
  surfaceVerified = true;
  bootstrapStarted = true;
  render();
  void fetchSnapshot();
  startPolling();
}

// Пауза при скрытии/teardown; возобновление — с полным снимком (снимки всегда
// полные). Таймеры останавливаются при выгрузке страницы.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && surfaceVerified && !autoPaused) {
    void fetchSnapshot();
  }
});
window.addEventListener("pagehide", () => {
  pendingRefresh = false;
  stopPolling();
});
window.addEventListener("pageshow", () => {
  if (surfaceVerified && !autoPaused) {
    startPolling();
    void fetchSnapshot();
  }
});
// Компоновка карты зависит от ширины окна; в ключ рендера входит только её
// вид (wide/narrow), поэтому перерисовка происходит при смене компоновки.
window.addEventListener("resize", () => {
  render();
});
// 0.3.4: без принудительной настройки анимации следуют системной; её смена —
// перерисовка. При атрибуте always/reduce значение фиксировано и рендер сам
// отсекается ключом.
window.matchMedia("(prefers-reduced-motion: reduce)").addEventListener("change", () => {
  render();
});

// 0.3.6: клик по станции — ручной запуск пульса «туда» (тот же механизм, что и
// для нового события). Обработчик делегирован на document: карта
// пересобирается каждый рендер, поэтому он вешается один раз.
document.addEventListener("click", (event) => {
  if (!surfaceVerified) return;
  const target = event.target;
  if (!(target instanceof Element)) return;
  const station = target.closest(".map-station");
  if (station === null) return;
  const id = station.getAttribute("data-station");
  if (id === null || !STATION_ORDER.includes(id as StationId)) return;
  pendingMotion = manualPulseMotion(id as StationId);
  render();
});

// Обработчики до connect — данные не теряются при ручном открытии.
app.ontoolresult = (result: { structuredContent?: unknown }): void => {
  if (!surfaceVerified) return;
  applySnapshot(result.structuredContent);
};
app.onhostcontextchanged = (): void => {
  startBootstrapIfSurfaceVerified();
  render();
};

// Top-level await несовместим с IIFE-бандлом страницы: bootstrap — фоновой
// async-блок с тем же порядком (connect → capability check → гейт поверхности →
// первый RPC только на своей поверхности).
void (async (): Promise<void> => {
  await app.connect();
  // Capability check: спайку обязательные возможности не нужны — widget state и
  // подписки не используются. Читаем и учитываем факт (этап 4 использует явно).
  void app.getHostCapabilities();
  startBootstrapIfSurfaceVerified();
  if (!surfaceVerified) {
    status = { state: "wrong-surface" };
  }
  render();
})();

function isRu(locale: string | undefined): boolean {
  return typeof locale === "string" && locale.toLowerCase().startsWith("ru");
}

/** Локальное время HH:MM:SS без «Z»: DTO остаётся UTC, меняется только показ. */
const localTimeFormatter = new Intl.DateTimeFormat(undefined, {
  hourCycle: "h23",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function shortTime(iso: string | null): string {
  if (iso === null) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  return localTimeFormatter.format(new Date(ms));
}

function el(tag: string, className: string, text: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function setView(next: "map" | "list"): void {
  if (view === next) return;
  view = next;
  render();
}

/**
 * Эффективное состояние анимаций (0.3.4): атрибут страницы от сервера важнее
 * системной настройки. "always" — полные анимации, "reduce" — без анимаций,
 * иначе — системное значение.
 */
function prefersReducedMotion(): boolean {
  const forced = document.documentElement.getAttribute("data-lot-map-motion");
  if (forced === "always") return false;
  if (forced === "reduce") return true;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function render(): void {
  const hostContext = app.getHostContext();
  const ru = isRu(hostContext?.locale);
  const theme = hostContext?.theme === "dark" ? "dark" : "light";
  const width = window.innerWidth;
  const layout = resolveMapLayout(width);
  const current = snapshot;
  // Ключ рендера: при равенстве предыдущему перерисовка пропускается, поэтому
  // фокус и прокрутка не сбрасываются каждым тиком опроса.
  const renderKey = JSON.stringify({
    status,
    epoch: current?.epoch ?? null,
    revision: current?.revision ?? null,
    availability: current?.availability ?? null,
    mode: current?.mode ?? null,
    bindStatus: current?.bind.status ?? null,
    bindFailReason: current?.bind.failReason ?? null,
    view,
    theme,
    locale: hostContext?.locale ?? null,
    pendingMotion: pendingMotion !== null,
    answerRing: answerDue,
    layout,
    modelName: current?.modelName ?? null,
    ring: current?.ring?.status === "measured" ? [current.ring.numerator ?? null, current.ring.denominator ?? null] : null,
    motion: prefersReducedMotion() ? "reduce" : "full",
  });
  if (renderKey === lastRenderKey) return;
  lastRenderKey = renderKey;
  document.documentElement.dataset.theme = theme;

  const t = ru ? TEXT_RU : TEXT_EN;
  const stationLabels = ru ? STATION_LABELS_RU : STATION_LABELS_EN;
  const labelKeyLabels = ru ? LABEL_KEY_LABELS_RU : LABEL_KEY_LABELS_EN;
  const eventStatusLabels = ru ? EVENT_STATUS_LABELS_RU : EVENT_STATUS_LABELS_EN;
  const stationStatusLabels = ru ? STATION_STATUS_LABELS_RU : STATION_STATUS_LABELS_EN;
  const modeLabels = ru ? MODE_LABELS_RU : MODE_LABELS_EN;
  const availabilityLabels = ru ? AVAILABILITY_LABELS_RU : AVAILABILITY_LABELS_EN;
  const bindFailLabels = ru ? BIND_FAIL_LABELS_RU : BIND_FAIL_LABELS_EN;
  const degradeLabels = ru ? DEGRADE_LABELS_RU : DEGRADE_LABELS_EN;
  // Подписи активности модели (0.3.7): queue/thinking/writing/pause.
  const modelActivityLabels = {
    queue: t.modelActivityQueue,
    thinking: t.modelActivityThinking,
    writing: t.modelActivityWriting,
    pause: t.modelActivityPause,
  } as const;
  const modelActivityNow = {
    queue: t.modelActivityNowQueue,
    thinking: t.modelActivityNowThinking,
    writing: t.modelActivityNowWriting,
    pause: t.modelActivityNowPause,
  } as const;

  const root = document.getElementById("root");
  if (root === null) return;
  // Фокус и прокрутка сохраняются через перерисовку: тому же действию
  // (data-action) возвращается фокус без смены прокрутки.
  const focusedAction =
    document.activeElement instanceof HTMLElement
      ? document.activeElement.getAttribute("data-action")
      : null;
  // Прокручивается только .events-rows; окно страницы непрокручно. Якорь —
  // строка события и её позиция внутри контейнера, а не числовая позиция:
  // новые строки сверху не должны сдвигать просматриваемую.
  const rowsHost = root.querySelector<HTMLElement>(".events-rows");
  const scrollTop = rowsHost?.scrollTop ?? 0;
  let anchorKey: string | null = null;
  let anchorViewportTop = 0;
  if (rowsHost !== null && scrollTop !== 0) {
    for (const row of rowsHost.querySelectorAll<HTMLElement>("[data-event-key]")) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom < 0) continue;
      anchorKey = row.dataset.eventKey ?? null;
      anchorViewportTop = rect.top;
      break;
    }
  }
  const restore = (): void => {
    if (focusedAction !== null) {
      const target = root.querySelector<HTMLElement>(`[data-action="${CSS.escape(focusedAction)}"]`);
      target?.focus({ preventScroll: true });
    }
    const host = root.querySelector<HTMLElement>(".events-rows");
    if (host === null) return;
    if (anchorKey !== null) {
      const target = root.querySelector<HTMLElement>(`[data-event-key="${CSS.escape(anchorKey)}"]`);
      if (target !== null) {
        // Новый контейнер ещё не прокручен: rect.top — позиция при scrollTop=0.
        const topAtZero = target.getBoundingClientRect().top;
        host.scrollTop = topAtZero - anchorViewportTop;
        return;
      }
    }
    host.scrollTop = scrollTop;
  };
  root.replaceChildren();

  const header = el("header", "header", "");
  header.append(el("h1", "title", t.title));
  let statusText: string;
  let statusClass: string;
  if (status.state === "ready") {
    statusText = t.statusReady;
    statusClass = "ok";
  } else if (status.state === "connecting") {
    statusText = t.statusConnecting;
    statusClass = "wait";
  } else if (status.state === "wrong-surface") {
    statusText = t.statusWrongSurface;
    statusClass = "fail";
  } else if (status.state === "rpc-failed") {
    statusText = t.statusRpcFailed;
    statusClass = "fail";
  } else {
    statusText = `${t.statusInvalidSnapshot} (${status.issuePath}, ${String(status.issueCount)})`;
    statusClass = "fail";
  }
  const badge = el("span", `badge ${statusClass}`, statusText);
  // Служебная привязка — в атрибуте title значка, а не в видимой строке.
  badge.title = current === null ? "" : `epoch=${current.epoch} rev=${String(current.revision)}`;
  header.append(badge);

  // Переключатель «Карта / Список»: кнопки доступны с клавиатуры, стрелки внутри
  // группы переключают вид. Карта — вид по умолчанию.
  const toggle = el("div", "view-toggle", "");
  toggle.setAttribute("role", "group");
  toggle.setAttribute("aria-label", t.viewLabel);
  for (const item of [
    { id: "map" as const, label: t.viewMap },
    { id: "list" as const, label: t.viewList },
  ]) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "toggle-btn";
    button.textContent = item.label;
    button.setAttribute("data-action", `view-${item.id}`);
    button.setAttribute("aria-pressed", String(view === item.id));
    button.addEventListener("click", () => setView(item.id));
    toggle.append(button);
  }
  toggle.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    setView(view === "map" ? "list" : "map");
  });
  header.append(toggle);

  // G5: ручное обновление — тот же RPC, один запрос, устаревшие ответы
  // отбрасываются; объединение с опросом через pendingRefresh.
  const refreshButton = document.createElement("button");
  refreshButton.type = "button";
  refreshButton.className = "refresh-btn";
  refreshButton.textContent = t.refresh;
  refreshButton.setAttribute("data-action", "refresh");
  refreshButton.addEventListener("click", () => {
    if (surfaceVerified) void fetchSnapshot();
  });
  header.append(refreshButton);
  root.append(header);

  // Слот «Сейчас» — постоянный (фиксированная высота), чтобы появление строки
  // не сдвигало карту; сама строка — только когда работа есть.
  if (current !== null && current.bind.status === "ok") {
    const nowSlot = el("div", "now-slot", "");
    const runningNow = current.events.filter((event) => event.status === "running");
    const parts: string[] = [];
    for (const id of STATION_ORDER) {
      let count = 0;
      for (const event of runningNow) if (event.station === id) count += 1;
      if (count === 0) continue;
      // Подпись модели — из modelActivity (0.3.7); если поля нет (старый
      // снимок/нет данных), остаётся прежняя «Модель пишет».
      if (id === "model") {
        const activity = current.modelActivity;
        parts.push(activity == null ? t.modelBusy : modelActivityNow[activity]);
      } else {
        parts.push(`${stationLabels[id]} (${String(count)})`);
      }
    }
    if (parts.length > 0) nowSlot.append(el("div", "now-line", `${t.nowPrefix} ${parts.join(" · ")}`));
    root.append(nowSlot);
  }

  // Неподтверждённая привязка и отказ RPC: старой карты и ленты нет,
  // показывается понятное состояние (план §7).
  if (current === null || current.bind.status !== "ok") {
    pendingMotion = null;
    answerDue = false;
    const note =
      current === null
        ? status.state === "rpc-failed"
          ? t.rpcRecoverNote
          : statusText
        : current.bind.status === "waiting"
          ? t.bindWaiting
          : `${t.boardHiddenUnbound}${
              current.bind.status === "failed" && current.bind.failReason !== undefined
                ? ` · ${bindFailLabels[current.bind.failReason]}`
                : ""
            }`;
    root.append(el("p", "state-note", note));
    restore();
    return;
  }

  // Деградация сервера: карта и лента убираются, причина — из закрытого
  // словаря кодов. Устаревший снимок показывается с явной пометкой.
  if (current.availability === "busy" || current.availability === "unavailable") {
    pendingMotion = null;
    answerDue = false;
    const codeLabel = current.degrade === undefined ? undefined : degradeLabels[current.degrade.code];
    const note =
      current.availability === "busy"
        ? codeLabel ?? t.stateBusy
        : `${t.stateUnavailable}${codeLabel === undefined ? "" : ` · ${codeLabel}`}`;
    root.append(el("p", "state-note", note));
    restore();
    return;
  }

  // Слот примечания фиксированной высоты: появление/снятие не двигает карту.
  const stateSlot = el("div", "state-slot", "");
  if (current.availability === "stale") stateSlot.append(el("p", "state-note", t.staleNote));
  root.append(stateSlot);

  const meta = el("section", "meta", "");
  meta.append(
    el(
      "div",
      "meta-line",
      `${modeLabels[current.mode]} · ${availabilityLabels[current.availability]} · ${t.bindOk}`,
    ),
  );
  if (current.ring === null) {
    // кольцо не измерялось — строка не выводится вовсе
  } else if (current.ring.status === "unknown") {
    meta.append(el("div", "meta-line", t.ringUnknown));
  } else if (
    typeof current.ring.numerator === "number" &&
    typeof current.ring.denominator === "number"
  ) {
    meta.append(el("div", "meta-line", t.ringMeasured(current.ring.numerator, current.ring.denominator)));
  }
  root.append(meta);

  // Движение потребляется первым рендером: смена темы и вида его не повторяет.
  const motion = pendingMotion;
  pendingMotion = null;
  const ring = answerDue;
  answerDue = false;

  const board = el("section", "board", "");
  const boardTop = el("div", "board-top", "");
  if (view === "map") {
    board.append(
      renderBoardMap(current, {
        strings: {
          mapLabel: t.mapLabel,
          station: stationLabels,
          status: stationStatusLabels,
          eventStatus: eventStatusLabels,
          modelWriting: t.modelWriting,
          modelActivity: modelActivityLabels,
        },
        motion,
        answerRing: ring,
        reducedMotion: prefersReducedMotion(),
        layout,
        width,
        nowMs: Date.now(),
        modelName: current.modelName ?? null,
        modelActivity: current.modelActivity ?? null,
        ringFraction: ringFractionOf(current),
      }),
    );
    boardTop.append(el("p", "topology-note", t.topologyNote));
  } else {
    const stations = el("section", "stations", "");
    stations.append(el("h2", "heading", t.stationsHeading));
    for (const station of current.stations) {
      const row = el("div", "row", "");
      row.append(el("span", "row-label", stationLabels[station.id]));
      row.append(el("span", `row-status st-${station.status}`, stationStatusLabels[station.status]));
      row.append(el("span", "row-time", shortTime(station.lastActivityAt)));
      stations.append(row);
    }
    boardTop.append(stations);
  }
  board.append(boardTop);

  const events = el("section", "events", "");
  events.append(el("h2", "heading", t.eventsHeading));
  const rows = el("div", "events-rows", "");
  if (current.events.length === 0) {
    rows.append(el("div", "row empty", t.noEvents));
  } else {
    const total = current.events.length;
    // Новые сверху (0.3.4): последние EVENTS_UI_LIMIT выводятся от нового к
    // старому. Порядок событий в DTO не меняется — разворачивается только вывод.
    const visible = current.events.slice(Math.max(0, total - EVENTS_UI_LIMIT)).reverse();
    for (const event of visible) {
      const row = el("div", "row", "");
      row.setAttribute("data-event-key", event.key);
      // childSession несёт detail — имя задачи: с 0.3.9 это подпись
      // родительского вызова Agent, с 0.3.8 — заголовок дочерней сессии;
      // без явного detail остаётся запасная подпись «Агент».
      const detail =
        event.kind === "toolCall" || event.kind === "childSession"
          ? (event.detail ?? labelKeyLabels[event.labelKey])
          : event.kind === "modelTurn"
            ? (current.modelName ?? labelKeyLabels[event.labelKey])
            : event.kind === "userMessage"
              ? t.newMessage
              : labelKeyLabels[event.labelKey];
      // Запасная подпись -station.* совпадает с названием станции: выводить её
      // второй раз незачем («Память Память»). Явный detail и имя модели —
      // наоборот, показываются всегда: они отличаются от станции по смыслу.
      const stationLabel = stationLabels[event.station];
      // Повтор — только запасная подпись без явного detail; имя модели, описание
      // и «новое сообщение» всегда показываются, даже если совпали со станцией.
      const redundantDetail = event.detail == null
        && (event.kind === "toolCall" || event.kind === "childSession")
        && detail === stationLabel
        && detail === labelKeyLabels[event.labelKey];
      row.append(el("span", "row-time", shortTime(event.startedAt ?? event.endedAt)));
      row.append(el("span", "row-station", stationLabel));
      if (!redundantDetail) {
        const detailNode = el("span", "row-detail", detail);
        detailNode.title = detail;
        row.append(detailNode);
      }
      row.append(el("span", `row-status st-${event.status}`, eventStatusLabels[event.status]));
      rows.append(row);
    }
    if (total > visible.length) {
      rows.append(el("div", "row empty", t.eventsSummary(visible.length, total)));
    }
  }
  events.append(rows);
  board.append(events);
  root.append(board);
  restore();
}
