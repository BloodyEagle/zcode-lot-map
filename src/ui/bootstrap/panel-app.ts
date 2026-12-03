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
import { computeMotion, renderBoardMap, resolveMapLayout, type BoardMotion } from "../map/board-map";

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
  agents: "Агенты",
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
  agents: "Agents",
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
  "station.agents": "Агенты",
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
  "station.agents": "Agents",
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
  "profile-unavailable": "профиль не подтверждён",
};

const BIND_FAIL_LABELS_EN: Record<BindFailReason, string> = {
  "no-call-metadata": "no call metadata",
  "conflicting-metadata": "conflicting call metadata",
  "invalid-metadata-type": "invalid metadata type",
  "unsupported-host": "unknown host version or mode",
  "not-local": "not a local chat",
  "ownership-unproven": "chat ownership unproven",
  "profile-unavailable": "profile not confirmed",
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
  nowPrefix: "Сейчас:",
  topologyNote: "Линии — схема станций; подсветка — наблюдённое событие.",
  boardHiddenUnbound: "Карта и лента убраны: привязка к чату не подтверждена",
  stateBusy: "база занята, читаем повторно",
  stateUnavailable: "данные недоступны",
  staleNote: "устаревший снимок",
  stationsHeading: "Станции",
  eventsHeading: "События",
  noEvents: "Событий нет",
  eventsSummary: (shown: number, total: number): string =>
    `Показаны последние ${String(shown)} из ${String(total)} событий`,
  ringUnknown: "Кольцо: нет данных",
  ringMeasured: (numerator: number, denominator: number): string =>
    `Кольцо: ${String(numerator)} / ${String(denominator)} · ${String(ringPercent(numerator, denominator))}%`,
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
  nowPrefix: "Now:",
  topologyNote: "Lines show station topology; highlights mark observed events.",
  boardHiddenUnbound: "Map and feed hidden: chat binding not confirmed",
  stateBusy: "database busy, retrying",
  stateUnavailable: "data unavailable",
  staleNote: "stale snapshot",
  stationsHeading: "Stations",
  eventsHeading: "Events",
  noEvents: "No events",
  eventsSummary: (shown: number, total: number): string =>
    `Showing last ${String(shown)} of ${String(total)} events`,
  ringUnknown: "Ring: no data",
  ringMeasured: (numerator: number, denominator: number): string =>
    `Ring: ${String(numerator)} / ${String(denominator)} · ${String(ringPercent(numerator, denominator))}%`,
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
let inflight = false;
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
  inflight = true;
  try {
    const result = await app.callServerTool({ name: GET_BOARD_TOOL_NAME, arguments: {} });
    if (generation !== bindingGeneration) return;
    applySnapshot(result.structuredContent);
    // Успешное чтение снимает паузу после отказа (план §5).
    if (status.state === "ready") {
      autoPaused = false;
      startPolling();
    }
  } catch {
    if (generation !== bindingGeneration) return;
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
    inflight = false;
    // Объединённое повторное чтение — только для видимой страницы.
    if (pendingRefresh && document.visibilityState === "visible" && surfaceVerified) {
      pendingRefresh = false;
      void fetchSnapshot();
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

function shortTime(iso: string | null): string {
  if (iso === null) return "—";
  return `${iso.slice(11, 19)}Z`;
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

function prefersReducedMotion(): boolean {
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
    ring: current?.ring?.status === "measured" ? [current.ring.numerator ?? null, current.ring.denominator ?? null] : null,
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

  const root = document.getElementById("root");
  if (root === null) return;
  // Фокус и прокрутка сохраняются через перерисовку: тому же действию
  // (data-action) возвращается фокус без смены прокрутки.
  const focusedAction =
    document.activeElement instanceof HTMLElement
      ? document.activeElement.getAttribute("data-action")
      : null;
  const scrollY = window.scrollY;
  const restore = (): void => {
    if (focusedAction !== null) {
      const target = root.querySelector<HTMLElement>(`[data-action="${CSS.escape(focusedAction)}"]`);
      target?.focus({ preventScroll: true });
    }
    if (scrollY !== 0) window.scrollTo(0, scrollY);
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

  // Строка «Сейчас: …» — активные станции с числом выполняющихся событий;
  // скрыта, когда работы нет. Только текст из закрытых словарей.
  if (current !== null && current.bind.status === "ok") {
    const runningNow = current.events.filter((event) => event.status === "running");
    const parts: string[] = [];
    for (const id of STATION_ORDER) {
      let count = 0;
      for (const event of runningNow) if (event.station === id) count += 1;
      if (count === 0) continue;
      parts.push(id === "model" ? t.modelBusy : `${stationLabels[id]} (${String(count)})`);
    }
    if (parts.length > 0) root.append(el("div", "now-line", `${t.nowPrefix} ${parts.join(" · ")}`));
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
  if (current.availability === "stale") {
    root.append(el("p", "state-note", t.staleNote));
  }

  // Движение потребляется первым рендером: смена темы и вида его не повторяет.
  const motion = pendingMotion;
  pendingMotion = null;
  const ring = answerDue;
  answerDue = false;

  const board = el("section", "board", "");
  if (view === "map") {
    board.append(
      renderBoardMap(current, {
        strings: {
          mapLabel: t.mapLabel,
          station: stationLabels,
          status: stationStatusLabels,
          eventStatus: eventStatusLabels,
          modelWriting: t.modelWriting,
        },
        motion,
        answerRing: ring,
        reducedMotion: prefersReducedMotion(),
        layout,
        width,
        nowMs: Date.now(),
        ringFraction: ringFractionOf(current),
      }),
    );
    board.append(el("p", "topology-note", t.topologyNote));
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
    board.append(stations);
  }

  const events = el("section", "events", "");
  events.append(el("h2", "heading", t.eventsHeading));
  if (current.events.length === 0) {
    events.append(el("div", "row empty", t.noEvents));
  } else {
    const total = current.events.length;
    const visible = current.events.slice(Math.max(0, total - EVENTS_UI_LIMIT));
    for (const event of visible) {
      const row = el("div", "row", "");
      row.append(el("span", "row-time", shortTime(event.startedAt ?? event.endedAt)));
      row.append(el("span", "row-label", labelKeyLabels[event.labelKey]));
      row.append(el("span", `row-status st-${event.status}`, eventStatusLabels[event.status]));
      events.append(row);
    }
    if (total > visible.length) {
      events.append(el("div", "row empty", t.eventsSummary(visible.length, total)));
    }
  }
  board.append(events);
  root.append(board);
  restore();
}
