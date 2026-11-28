import { App } from "@modelcontextprotocol/ext-apps";
import { safeParseBoardSnapshotV1 } from "../../contracts/board-snapshot";
import type {
  BindFailReason,
  BoardEventV1,
  BoardSnapshotV1,
  EventStatus,
  LabelKey,
  SnapshotAvailability,
  SnapshotMode,
  StationId,
  StationStatus,
} from "../../contracts/board-snapshot";
import { BOARD_SURFACE_ID, GET_BOARD_TOOL_NAME, SERVER_VERSION } from "../../contracts/rpc";

/**
 * Bootstrap страницы панели (спайк этапа 1).
 * Один App на страницу; обработчики до connect; после connect — capability check
 * и первый явный app-only запрос. Отсутствие ontoolresult при ручном открытии —
 * норма: снимок получаем сами. Таймеров и опроса нет.
 */

type PanelStatus =
  | { state: "connecting" }
  | { state: "ready" }
  | { state: "rpc-failed"; code: string }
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
  other: "Другое",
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
  "station.other": "Другое",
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
  idle: "ожидание",
  active: "активна",
  attention: "внимание",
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
  "profile-unavailable": "локальный профиль недоступен",
};

const BIND_FAIL_LABELS_EN: Record<BindFailReason, string> = {
  "no-call-metadata": "no call metadata",
  "conflicting-metadata": "conflicting call metadata",
  "invalid-metadata-type": "invalid metadata type",
  "unsupported-host": "unknown host version or mode",
  "not-local": "not a local chat",
  "ownership-unproven": "chat ownership unproven",
  "profile-unavailable": "local profile unavailable",
};

const TEXT_RU = {
  title: "lot-map — карта чата (спайк)",
  statusReady: "готово",
  statusConnecting: "подключение…",
  statusRpcFailed: "RPC get_board отклонён",
  statusInvalidSnapshot: "снимок не соответствует контракту",
  statusWrongSurface: "поверхность не подтверждена — данные не запрашиваются",
  bindOk: "привязка подтверждена",
  bindWaiting: "ожидание сохранения чата",
  bindFailed: "не удалось привязать",
  stationsHeading: "Станции",
  eventsHeading: "События",
  noEvents: "Событий нет",
  ringUnknown: "Кольцо: нет данных",
  ringMeasured: (numerator: number, denominator: number): string =>
    `Кольцо: ${String(numerator)} / ${String(denominator)}`,
} as const;

const TEXT_EN = {
  title: "lot-map — chat map (spike)",
  statusReady: "ready",
  statusConnecting: "connecting…",
  statusRpcFailed: "RPC get_board failed",
  statusInvalidSnapshot: "snapshot violates the contract",
  statusWrongSurface: "surface not verified — no data requested",
  bindOk: "binding verified",
  bindWaiting: "waiting for the chat to be stored",
  bindFailed: "binding failed",
  stationsHeading: "Stations",
  eventsHeading: "Events",
  noEvents: "No events",
  ringUnknown: "Ring: no data",
  ringMeasured: (numerator: number, denominator: number): string =>
    `Ring: ${String(numerator)} / ${String(denominator)}`,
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

function shortCode(error: unknown): string {
  const raw = error instanceof Error ? error.message : "unknown";
  return raw.replace(/\s+/g, " ").slice(0, 120);
}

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

function applySnapshot(value: unknown): void {
  const parsed = safeParseBoardSnapshotV1(value);
  if (parsed.ok) {
    snapshot = parsed.snapshot;
    status = { state: "ready" };
  } else {
    // В DOM не выводим тексты issues: они могут цитировать проверяемое значение.
    // Только путь и количество нарушений — короткая локализуемая причина.
    const firstPath = (parsed.issues[0] ?? "").split(":")[0] ?? "(root)";
    snapshot = null;
    status = { state: "invalid-snapshot", issuePath: firstPath, issueCount: parsed.issues.length };
  }
  render();
}

async function runBootstrap(): Promise<void> {
  render();
  try {
    const result = await app.callServerTool({ name: GET_BOARD_TOOL_NAME, arguments: {} });
    applySnapshot(result.structuredContent);
  } catch (error) {
    status = { state: "rpc-failed", code: shortCode(error) };
    snapshot = null;
    render();
  }
}

function startBootstrapIfSurfaceVerified(): void {
  if (bootstrapStarted) return;
  if (readSurfaceId() !== BOARD_SURFACE_ID) return;
  surfaceVerified = true;
  bootstrapStarted = true;
  void runBootstrap();
}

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

function render(): void {
  const hostContext = app.getHostContext();
  const ru = isRu(hostContext?.locale);
  const theme = hostContext?.theme === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = theme;

  const t = ru ? TEXT_RU : TEXT_EN;
  const stationLabels = ru ? STATION_LABELS_RU : STATION_LABELS_EN;
  const labelKeyLabels = ru ? LABEL_KEY_LABELS_RU : LABEL_KEY_LABELS_EN;
  const eventStatusLabels = ru ? EVENT_STATUS_LABELS_RU : EVENT_STATUS_LABELS_EN;
  const stationStatusLabels = ru ? STATION_STATUS_LABELS_RU : STATION_STATUS_LABELS_EN;
  const modeLabels = ru ? MODE_LABELS_RU : MODE_LABELS_EN;
  const availabilityLabels = ru ? AVAILABILITY_LABELS_RU : AVAILABILITY_LABELS_EN;

  const root = document.getElementById("root");
  if (root === null) return;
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
    statusText = `${t.statusRpcFailed} (${status.code})`;
    statusClass = "fail";
  } else {
    statusText = `${t.statusInvalidSnapshot} (${status.issuePath}, ${String(status.issueCount)})`;
    statusClass = "fail";
  }
  header.append(el("span", `badge ${statusClass}`, statusText));
  root.append(header);

  if (snapshot !== null) {
    const meta = el("section", "meta", "");
    const bindText =
      snapshot.bind.status === "ok"
        ? t.bindOk
        : snapshot.bind.status === "waiting"
          ? t.bindWaiting
          : t.bindFailed;
    const bindFailLabels = ru ? BIND_FAIL_LABELS_RU : BIND_FAIL_LABELS_EN;
    const bindFailText =
      snapshot.bind.status === "failed" && snapshot.bind.failReason !== undefined
        ? ` · ${bindFailLabels[snapshot.bind.failReason]}`
        : "";
    meta.append(
      el(
        "div",
        "meta-line",
        `${modeLabels[snapshot.mode]} · ${availabilityLabels[snapshot.availability]} · ${bindText}${bindFailText} · epoch=${snapshot.epoch} rev=${String(snapshot.revision)}`,
      ),
    );
    if (snapshot.ring === null) {
      // кольцо не измерялось — строка не выводится вовсе
    } else if (snapshot.ring.status === "unknown") {
      meta.append(el("div", "meta-line", t.ringUnknown));
    } else if (
      typeof snapshot.ring.numerator === "number" &&
      typeof snapshot.ring.denominator === "number"
    ) {
      meta.append(el("div", "meta-line", t.ringMeasured(snapshot.ring.numerator, snapshot.ring.denominator)));
    }
    root.append(meta);

    const stations = el("section", "stations", "");
    stations.append(el("h2", "heading", t.stationsHeading));
    for (const station of snapshot.stations) {
      const row = el("div", "row", "");
      row.append(el("span", "row-label", stationLabels[station.id]));
      row.append(el("span", `row-status st-${station.status}`, stationStatusLabels[station.status]));
      row.append(el("span", "row-time", shortTime(station.lastActivityAt)));
      stations.append(row);
    }
    root.append(stations);

    const events = el("section", "events", "");
    events.append(el("h2", "heading", t.eventsHeading));
    if (snapshot.events.length === 0) {
      events.append(el("div", "row empty", t.noEvents));
    } else {
      for (const event of snapshot.events as readonly BoardEventV1[]) {
        const row = el("div", "row", "");
        row.append(el("span", "row-time", shortTime(event.startedAt ?? event.endedAt)));
        row.append(el("span", "row-label", labelKeyLabels[event.labelKey]));
        row.append(el("span", `row-status st-${event.status}`, eventStatusLabels[event.status]));
        events.append(row);
      }
    }
    root.append(events);
  }
}
