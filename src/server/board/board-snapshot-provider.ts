import {
  STATION_ORDER,
  parseBoardSnapshotV1,
  type BoardEventV1,
  type BoardRingV1,
  type BoardSnapshotV1,
  type EventStatus,
  type StationId,
} from "../../contracts/board-snapshot";
import type { CallBinding } from "../binding/bind-from-call-meta";
import { epochForSessionId } from "../binding/bind-from-call-meta";
import { resolveContextWindow, resolveDbPath } from "../db/db-path";
import { checkSchemaProjection, openReadonlyDb, toDbAccessError } from "../db/readonly-db";
import { DEFAULT_LIMITS, readSessionData, type ReadLimits, type SessionWindowData } from "../db/read-session";
import {
  classifyTool,
  normalizeEpochMs,
  normalizeTime,
  opaqueKey,
  statusFromPartState,
  statusFromToolUsage,
  strongerStatus,
} from "./classify";

/**
 * Поставщик снимка BoardSnapshotV1 из SQLite профиля (этап 3, G4).
 * Привязка — из метаданных текущего tools/call (G2); чтение — только после
 * подтверждения профиля, типа и принадлежности сессии (план §6). Изменённый
 * или недоступный источник даёт каноническую деградацию, никогда — «почти
 * верную» историю чужого чата; другой файл не ищется.
 */

/** Лимиты окна одного снимка. */
export type SnapshotLimits = Readonly<typeof DEFAULT_LIMITS>;

/** Короткий лимит сериализованного снимка (валидный DTO с неполным окном). */
const SNAPSHOT_BYTE_BUDGET = 524_288;

/**
 * Переопределение бюджета из окружения серверного процесса — проверочный
 * канал (G4-харнесс), не пользовательская настройка из страницы.
 */
function snapshotByteBudget(): number {
  const raw = Number(process.env["ZCODE_LOT_MAP_SNAPSHOT_BYTES"]);
  return Number.isInteger(raw) && raw > 0 ? raw : SNAPSHOT_BYTE_BUDGET;
}

/** Верхняя граница повторов при SQLITE_BUSY (пауза между попытками). */
const MAX_BUSY_RETRIES = 2;
const BUSY_RETRY_DELAY_MS = 100;

/**
 * Типы сессий, которые могут быть «текущим чатом» (наблюдение хоста 4.0.0:
 * interactive/fork/workflow_parent). Дочерние (subagent_child) и незнакомые
 * типы принадлежность не подтверждают — данные не выдаются.
 */
const MAIN_TASK_TYPES: ReadonlySet<string> = new Set(["interactive", "fork", "workflow_parent"]);

/**
 * Собственная служебная активность плагина (наблюдение: RPC панели оставляет
 * tool_usage-строки с именем mcp__plugin_lot-map_board__get_board) исключается
 * из событий на уровне запроса — она не отображается и не двигает ревизию.
 */
export const OWN_TOOL_NAMES: readonly string[] = ["mcp__plugin_lot-map_board__get_board"];

const UNKNOWN_STATIONS = STATION_ORDER.map((id) => ({ id, status: "unknown" as const, lastActivityAt: null }));

const CONTRACT_LIMITS: Readonly<{ eventsLimit: number }> = { eventsLimit: DEFAULT_LIMITS.messageWindow };

/** Окно признака «запрос модели в полёте»: последняя незавершённая строка не старше 30 минут. */
const MODEL_FLIGHT_WINDOW_MS = 30 * 60 * 1000;

/** Свежесть последнего assistant-сообщения (и его частей) для признака «модель пишет»: 6 секунд. */
const ASSISTANT_ACTIVE_MS = 6_000;

// --- канонические непривязанные снимки ---

function unboundSnapshot(
  bind: BoardSnapshotV1["bind"],
  availability: BoardSnapshotV1["availability"] = "ok",
): BoardSnapshotV1 {
  return parseBoardSnapshotV1({
    schemaVersion: 1,
    epoch: "unbound",
    revision: 0,
    mode: "unbound",
    availability,
    bind,
    coverage: { eventsLimit: CONTRACT_LIMITS.eventsLimit, truncatedEvents: false, windowFrom: null, windowTo: null },
    stations: UNKNOWN_STATIONS,
    events: [],
    ring: { status: "unknown" },
  });
}

/** Привязанный снимок в деградации: источник недоступен или несовместим. */
function degradedSnapshot(
  epoch: string,
  code: "db-busy" | "db-unavailable" | "schema-unsupported" | "read-failed",
): BoardSnapshotV1 {
  const availability: BoardSnapshotV1["availability"] = code === "db-busy" ? "busy" : "unavailable";
  const content: Omit<BoardSnapshotV1, "revision"> = {
    schemaVersion: 1,
    epoch,
    mode: "current",
    availability,
    bind: { status: "ok" },
    degrade: { code },
    coverage: { eventsLimit: CONTRACT_LIMITS.eventsLimit, truncatedEvents: false, windowFrom: null, windowTo: null },
    stations: UNKNOWN_STATIONS,
    events: [],
    ring: { status: "unknown" },
  };
  return parseBoardSnapshotV1({ ...content, revision: nextRevision(epoch, content) });
}

/**
 * Кольцо контекста: числитель — input_tokens последнего завершённого основного
 * хода, знаменатель — окно модели из настройки. Это приближение индикатора
 * хоста (не равно ему и обновляется только по завершённому ходу). Без хода или
 * без годного окна — «нет данных»: нулевое заполнение недопустимо.
 */
function ringFrom(
  candidate: SessionWindowData["ringCandidate"],
  windowTokens: number | null,
): BoardRingV1 {
  if (candidate === null || windowTokens === null) return { status: "unknown" };
  const numerator = candidate.inputTokens;
  if (numerator === null || numerator < 0) return { status: "unknown" };
  return { status: "measured", numerator, denominator: windowTokens };
}

// --- сборка событий из окна данных ---
type Assembled = {
  readonly events: readonly BoardEventV1[];
  readonly sourceEventCount: number;
};

function eventSortValue(event: BoardEventV1): string {
  return event.startedAt ?? event.endedAt ?? "";
}

function assembleEvents(data: SessionWindowData, limits: SnapshotLimits, nowMs: number): Assembled {
  const events: BoardEventV1[] = [];

  // Признак «модель работает» (§3): запрос в полёте ИЛИ свежее обновление
  // последнего assistant-сообщения. Статус меняет только последний шаг; пока
  // признак держится, содержимое снимка не меняется и ревизия не растёт.
  const lastAssistantMessage = data.messages.find((message) => message.role === "assistant");
  const flight = data.openModelUsage;
  const flightActive =
    flight !== null &&
    flight.startedAt !== null &&
    flight.startedAt <= nowMs &&
    nowMs - flight.startedAt <= MODEL_FLIGHT_WINDOW_MS;
  const assistantActive =
    data.assistantUpdatedAt !== null &&
    data.assistantUpdatedAt <= nowMs &&
    nowMs - data.assistantUpdatedAt <= ASSISTANT_ACTIVE_MS;
  const modelRunning = flightActive || assistantActive;

  // You — факт подходящей записи пользователя без её текста; синтетические
  // записи (вставки окружения) станцией You не считаются.
  for (const message of data.messages) {
    if (message.role === "user" && message.synthetic !== 1) {
      events.push({
        key: opaqueKey("m", message.id),
        kind: "userMessage",
        station: "you",
        labelKey: "station.you",
        status: "done",
        startedAt: normalizeEpochMs(message.timeCreated),
        endedAt: null,
      });
    }
    // Model — подтверждённый основной шаг (строка assistant-сообщения).
    if (message.role === "assistant") {
      const isLast = lastAssistantMessage !== undefined && message.id === lastAssistantMessage.id;
      events.push({
        key: opaqueKey("m", message.id),
        kind: "modelTurn",
        station: "model",
        labelKey: "station.model",
        status: isLast && modelRunning ? "running" : "done",
        startedAt: normalizeEpochMs(message.timeCreated),
        endedAt: null,
      });
    }
  }

  // Вызовы: объединение part и tool_usage по (session_id, callID) — одна
  // запись на вызов, непарные строки с обеих сторон учитываются отдельно.
  type CallCandidate = {
    partStatus: EventStatus | null;
    tuStatus: EventStatus | null;
    toolName: string | null;
    startedAt: string | null;
    endedAt: string | null;
    durationMs: number | null;
  };
  const calls = new Map<string, CallCandidate>();

  const partEntry = (key: string): CallCandidate => {
    let entry = calls.get(key);
    if (entry === undefined) {
      entry = {
        partStatus: null,
        tuStatus: null,
        toolName: null,
        startedAt: null,
        endedAt: null,
        durationMs: null,
      };
      calls.set(key, entry);
    }
    return entry;
  };

  for (const part of data.parts) {
    if (part.type !== "tool") continue;
    const key = opaqueKey("c", part.callId ?? `part:${part.id}`);
    const entry = partEntry(key);
    const status = statusFromPartState(part.stateStatus);
    // Приоритет имени: tool_usage сильнее part (реестр хоста); при нескольких
    // частях одного вызова берётся самая свежая по времени обновления.
    entry.partStatus = entry.partStatus === null ? status : strongerStatus(entry.partStatus, status);
    entry.toolName = entry.toolName ?? part.toolName;
    const start = normalizeTime(part.stateStart);
    const end = normalizeTime(part.stateEnd);
    if (entry.startedAt === null && start !== null) entry.startedAt = start;
    if (
      status === "done" ||
      status === "error" ||
      status === "denied" ||
      status === "partial"
    ) {
      if (end !== null) entry.endedAt = end;
      if (start !== null && end !== null && start <= end) {
        entry.durationMs = Date.parse(end) - Date.parse(start);
      }
    }
  }

  for (const usage of data.toolUsage) {
    const key = opaqueKey("c", usage.toolCallId);
    const entry = partEntry(key);
    entry.tuStatus = statusFromToolUsage(usage.status, usage.approvalStatus);
    // Имя и время из реестра хоста сильнее JSON-части; расходится — реестр.
    entry.toolName = usage.toolName ?? entry.toolName;
    const started = normalizeEpochMs(usage.startedAt);
    if (started !== null) entry.startedAt = started;
    const terminal = entry.tuStatus === "done" || entry.tuStatus === "error" || entry.tuStatus === "denied";
    const completed = normalizeEpochMs(usage.completedAt);
    if (terminal) {
      if (completed !== null) entry.endedAt = completed;
      // durationMs — обе границы из одного источника (колонки tool_usage).
      if (usage.durationMs !== null && usage.durationMs >= 0) {
        entry.durationMs = usage.durationMs;
      } else if (
        entry.durationMs === null &&
        usage.startedAt !== null &&
        usage.completedAt !== null &&
        usage.startedAt <= usage.completedAt
      ) {
        entry.durationMs = usage.completedAt - usage.startedAt;
      }
    }
  }

  for (const [key, entry] of calls) {
    // Слияние: terminal сильнее running; нет согласованной информации — unknown.
    const status =
      entry.partStatus !== null && entry.tuStatus !== null
        ? strongerStatus(entry.partStatus, entry.tuStatus)
        : (entry.tuStatus ?? entry.partStatus ?? "unknown");
    if (entry.startedAt === null && entry.endedAt === null && status === "unknown") {
      continue; // вызов без единого подтверждённого времени не рисуем
    }
    const classified = classifyTool(entry.toolName);
    const event: BoardEventV1 = {
      key,
      kind: "toolCall",
      station: classified.station,
      labelKey: classified.labelKey,
      status,
      startedAt: entry.startedAt,
      endedAt: status === "running" ? null : entry.endedAt,
    };
    if (entry.durationMs !== null && entry.durationMs >= 0) {
      event.aggregates = { durationMs: entry.durationMs };
    }
    events.push(event);
  }

  // Дети — только по проверенной связи (metadata.childSessionId + parent_id +
  // task_type ребёнка); предел числа, глубина 1.
  const childById = new Map(data.children.map((child) => [child.id, child]));
  for (const part of data.parts) {
    if (part.childSessionId === null) continue;
    const child = childById.get(part.childSessionId);
    if (child === undefined || child.taskType !== "subagent_child") continue;
    const done = child.lastOutcome === "completed";
    events.push({
      key: opaqueKey("cs", child.id),
      kind: "childSession",
      station: "agents",
      labelKey: "tool.agent",
      status: done ? "done" : "unknown",
      startedAt: normalizeEpochMs(child.timeCreated),
      endedAt: done ? normalizeEpochMs(child.timeUpdated) : null,
    });
  }

  const sorted = [...events].sort((a, b) => {
    const byTime = eventSortValue(a).localeCompare(eventSortValue(b));
    return byTime !== 0 ? byTime : a.key.localeCompare(b.key);
  });
  return { events: sorted, sourceEventCount: sorted.length };
}

// --- станции и финальная сборка снимка ---

function buildStations(events: readonly BoardEventV1[]): BoardSnapshotV1["stations"] {
  return STATION_ORDER.map((id: StationId) => {
    const stationEvents = events.filter((event) => event.station === id);
    if (stationEvents.length === 0) {
      return { id, status: "unknown" as const, lastActivityAt: null };
    }
    const hasRunning = stationEvents.some((event) => event.status === "running");
    const last = stationEvents[stationEvents.length - 1];
    const status = hasRunning ? "active" : last.status === "error" || last.status === "denied" ? "attention" : "idle";
    const times = stationEvents
      .map((event) => event.startedAt ?? event.endedAt)
      .filter((time): time is string => time !== null)
      .sort();
    return { id, status, lastActivityAt: times.length > 0 ? times[times.length - 1]! : null };
  });
}

function windowBounds(events: readonly BoardEventV1[]): { from: string | null; to: string | null } {
  const times = events
    .map((event) => event.startedAt ?? event.endedAt)
    .filter((time): time is string => time !== null)
    .sort();
  return { from: times.length > 0 ? times[0]! : null, to: times.length > 0 ? times[times.length - 1]! : null };
}

function trimToBudget(
  candidate: Omit<BoardSnapshotV1, "revision">,
  sourceEventCount: number,
  byteBudget: number,
): Omit<BoardSnapshotV1, "revision"> {
  let events = [...candidate.events];
  let truncated = sourceEventCount > events.length;
  // Окно: последние eventsLimit событий (источник упорядочен по возрастанию).
  // null контракт допускает, но в кандидате всегда число; коэрция сохраняет
  // прежнюю семантику (`length - null` === `length - 0`).
  const eventsLimit = candidate.coverage.eventsLimit ?? 0;
  if (events.length > eventsLimit) {
    events = events.slice(events.length - eventsLimit);
    truncated = truncated || sourceEventCount > events.length;
  }
  const compose = (list: readonly BoardEventV1[]): Omit<BoardSnapshotV1, "revision"> => {
    const bounds = windowBounds(list);
    return { ...candidate, events: [...list], coverage: { ...candidate.coverage, truncatedEvents: truncated, windowFrom: bounds.from, windowTo: bounds.to } };
  };
  let composed = compose(events);
  // Предел UTF-8-байтов сериализованного снимка: валидный DTO с неполным
  // окном, не обрезанный JSON (план §4).
  while (Buffer.byteLength(JSON.stringify(composed), "utf8") > byteBudget && composed.events.length > 1) {
    composed = compose(composed.events.slice(1));
  }
  return composed;
}

// --- ревизия: монотонный счётчик содержимого внутри epoch ---

let revisionState: { epoch: string; revision: number; hash: string } | null = null;

function nextRevision(epoch: string, content: Omit<BoardSnapshotV1, "revision">): number {
  const hash = JSON.stringify(content);
  if (revisionState === null || revisionState.epoch !== epoch) {
    revisionState = { epoch, revision: 0, hash };
    return 0;
  }
  if (revisionState.hash !== hash) {
    revisionState = { epoch, revision: revisionState.revision + 1, hash };
  }
  return revisionState.revision;
}

// --- провайдер ---

export type SnapshotProvider = (binding: CallBinding) => BoardSnapshotV1;

export interface SnapshotProviderOptions {
  readonly limits?: Readonly<Partial<ReadLimits>>;
  /** Путь к БД — только для проверок; по умолчанию resolveDbPath из окружения. */
  readonly dbPath?: string;
  /**
   * Часы «сейчас» для правил свежести (§3). По умолчанию — время процесса; при
   * незаданном значении проверочный канал ZCODE_LOT_MAP_NOW_MS фиксирует «сейчас»
   * для фикстур (как ZCODE_LOT_MAP_SNAPSHOT_BYTES для бюджета).
   */
  readonly now?: () => number;
  /**
   * Окно контекста модели в токенах для измеренного кольца (0.3.3). По умолчанию
   * — ZCODE_LOT_MAP_CONTEXT_WINDOW из окружения; null/негодное значение — кольцо
   * «нет данных». Явный параметр (как now) нужен проверочным каналам.
   */
  readonly contextWindow?: number;
}

/** Часы по умолчанию: явный параметр, иначе фиксированная «сейчас» из окружения. */
function defaultClock(): () => number {
  return () => {
    const raw = Number(process.env["ZCODE_LOT_MAP_NOW_MS"]);
    return Number.isFinite(raw) && raw > 0 ? raw : Date.now();
  };
}

interface OpenDb {
  readonly path: string;
  readonly db: import("node:sqlite").DatabaseSync;
  readonly optional: Readonly<Record<string, boolean>>;
}

/**
 * Создаёт поставщик снимка: привязка проверяется при каждом чтении, соединение
 * открывается лениво (initialize/discovery БД не открывают) и держится без
 * открытых транзакций между вызовами.
 */
export function createSnapshotProvider(options: SnapshotProviderOptions = {}): SnapshotProvider {
  const limits: SnapshotLimits = { ...DEFAULT_LIMITS, ...options.limits };
  const clock = options.now ?? defaultClock();
  const contextWindow = options.contextWindow ?? resolveContextWindow()?.tokens ?? null;
  let opened: OpenDb | null = null;
  let openedPath: string | null = null;

  const getDb = (path: string): OpenDb => {
    if (opened !== null && openedPath === path) return opened;
    const db = openReadonlyDb(path);
    const projection = checkSchemaProjection(db);
    opened = { path, db, optional: projection.optional };
    openedPath = path;
    return opened;
  };

  return (binding: CallBinding): BoardSnapshotV1 => {
    if (binding.status === "failed") {
      return unboundSnapshot({ status: "failed", failReason: binding.failReason });
    }
    const epoch = epochForSessionId(binding.sessionId);

    // Гейт профиля (план §6): путь БД должен прийти из подтверждённого
    // источника — окружения сервера (обычно канал настройки плагина). Без него
    // принадлежность любого файла активному профилю не доказуема: ноль событий
    // и «профиль не подтверждён» до открытия SQLite; другой файл не ищется.
    const dbPath = options.dbPath ?? resolveDbPath()?.path ?? null;
    if (dbPath === null) {
      return unboundSnapshot({ status: "failed", failReason: "profile-unavailable" });
    }

    let openedDb: OpenDb;
    try {
      openedDb = getDb(dbPath);
    } catch (error) {
      const access = toDbAccessError(error);
      return degradedSnapshot(epoch, access.code);
    }

    // Backoff с верхней границей: короткая пауза между попытками, не более
    // MAX_BUSY_RETRIES; бесконечного ретрая нет (план §6).
    let data: SessionWindowData | null = null;
    let failure: "db-busy" | "db-unavailable" | "schema-unsupported" | "read-failed" | null = null;
    for (let attempt = 0; attempt <= MAX_BUSY_RETRIES && data === null; attempt += 1) {
      if (attempt > 0) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, BUSY_RETRY_DELAY_MS);
      }
      try {
        data = readSessionData(openedDb.db, binding.sessionId, OWN_TOOL_NAMES, openedDb.optional, limits);
      } catch (error) {
        const access = toDbAccessError(error);
        if (access.code !== "db-busy") {
          failure = access.code;
          break;
        }
        failure = "db-busy";
      }
    }
    if (data === null) {
      return degradedSnapshot(epoch, failure ?? "read-failed");
    }

    // Принадлежность: сессии в этой БД нет — «ожидание сохранения», не выбор
    // другой строки (план §5). Тип сессии не подтверждает главный чат —
    // данные не выдаются.
    if (data.session === null) {
      return unboundSnapshot({ status: "waiting" });
    }
    if (data.session.taskType === null || !MAIN_TASK_TYPES.has(data.session.taskType)) {
      return unboundSnapshot({ status: "failed", failReason: "ownership-unproven" });
    }

    const assembled = assembleEvents(data, limits, clock());
    const candidate: Omit<BoardSnapshotV1, "revision"> = {
      schemaVersion: 1,
      epoch,
      mode: "current",
      availability: "ok",
      bind: { status: "ok" },
      coverage: {
        eventsLimit: limits.messageWindow,
        truncatedEvents: false,
        windowFrom: null,
        windowTo: null,
      },
      stations: buildStations(assembled.events),
      events: [...assembled.events],
      ring: ringFrom(data.ringCandidate, contextWindow),
    };
    const withRevision = trimToBudget(candidate, assembled.sourceEventCount, snapshotByteBudget());
    const snapshot: BoardSnapshotV1 = {
      ...withRevision,
      revision: nextRevision(epoch, withRevision),
    };
    // Защита поставки: снимок вне контракта не выдаётся (план §5).
    return parseBoardSnapshotV1(snapshot);
  };
}
