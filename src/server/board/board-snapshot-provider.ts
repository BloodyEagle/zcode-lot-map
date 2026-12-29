import {
  STATION_ORDER,
  parseBoardSnapshotV1,
  type BoardEventV1,
  type BoardRingV1,
  type BoardSnapshotV1,
  type EventStatus,
  type ModelActivityV1,
  type StationId,
} from "../../contracts/board-snapshot";
import { homedir } from "node:os";
import type { CallBinding } from "../binding/bind-from-call-meta";
import { epochForSessionId } from "../binding/bind-from-call-meta";
import { defaultDbCandidate, resolveDbPath } from "../db/db-path";
import { resolveContextWindowForModel } from "../db/model-registry";
import { checkSchemaProjection, openReadonlyDb, toDbAccessError } from "../db/readonly-db";
import {
  DEFAULT_LIMITS,
  readSessionData,
  sessionExists,
  type ReadLimits,
  type SessionWindowData,
} from "../db/read-session";
import {
  classifyTool,
  normalizeEpochMs,
  normalizeTime,
  opaqueKey,
  resolveToolRules,
  statusFromPartState,
  statusFromToolUsage,
  strongerStatus,
  type ToolRules,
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

// --- безопасная подпись действия (0.3.4) -------------------------------------
// Политика оригинала (MIT, hooks/classify.ts): показываем только то, что модель
// назвала сама (description), последние две части пути, host URL и имя skill.
// Команды, шаблоны, запросы, промпты, содержимое и output не читаются и не
// показываются никогда.

/** Текст как подпись: без управляющих/невидимых символов и переносов, одна строка, до 120 символов. */
function cleanDetail(text: string, max = 120): string {
  const flat = text
    .replace(/(?:(?![\u200c\u200d])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}])+/gu, " ")
    .replace(/ {2,}/g, " ")
    .trim();
  if (flat.length <= max) return flat;
  const chars = [...flat];
  return `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
}

/** Последние две части пути через `/`, без корня и имени пользователя. */
function lastTwoPath(path: string): string | null {
  const parts = path.replace(/\\/g, "/").split("/").filter((part) => part.length > 0);
  if (parts.length === 0) return null;
  return parts.slice(-2).join("/");
}

/** Хост без порта и скобок: буквы/цифры/точки/дефис или IPv6 в скобках. */
const URL_HOST_PATTERN = /^(?:[\p{L}\p{N}.-]+|\[[0-9a-f:.]+\])(?::\d+)?$/iu;

/** Схемы, в которых адрес не называет хост: показывается только схема. */
const HOSTLESS_URL_SCHEMES = new Set([
  "mailto",
  "data",
  "javascript",
  "tel",
  "sms",
  "blob",
  "about",
  "urn",
  "magnet",
  "view-source",
]);

/**
 * Только хост адреса (0.3.7, логика оригинального `hostOf`, MIT): логин,
 * пароль, путь и запрос не попадают в подпись. Адрес, который можно прочитать
 * двояко (`name:word/…@…`), отдаёт только схему; hostless-схема (`mailto`,
 * `data`, `javascript`, `about`, `tel`, `blob`, `urn`, `magnet`, `view-source`)
 * — свою схему. Ничего не опознано — null.
 */
function hostOfUrl(url: string): string | null {
  // `word:` без `//` и без порта: адрес без хоста (`mailto:`, `data:`) либо
  // логин с паролем без схемы. Известная hostless-схема показывается именем,
  // любое другое слово может быть логином — не показываем.
  const hostless = /^([a-z][a-z0-9+.-]*):(?![/\\]{2})(?!\d*(?:[/?#\\]|$))/i.exec(url)?.[1];
  if (hostless !== undefined && !/^(?:https?|wss?|ftp)$/i.test(hostless)) {
    return HOSTLESS_URL_SCHEMES.has(hostless.toLowerCase()) ? hostless : null;
  }
  // После `http`/`https`/`ws`/`wss`/`ftp` любое число слэшей (или ни одного)
  // идёт до хоста; для остальных схем — только `://`.
  const [, special = "", other = "", rest = ""] =
    /^(?:(https?|wss?|ftp):[/\\]*|([a-z][a-z0-9+.-]*):\/\/)?(.*)$/is.exec(url) ?? [];
  const scheme = special || other;
  // Обратный слэш завершает хост так же, как прямой.
  const end = rest.search(/[/?#\\]/);
  const first = end < 0 ? rest : rest.slice(0, end);
  const beyond = end < 0 ? "" : rest.slice(end);
  let host = first.split("@").pop() ?? "";
  if (!first.startsWith("[") && !first.includes("@") && first.includes(":") && beyond.includes("@")) {
    // `name:word` перед `@` дальше: хост с портом и `@` в пути либо логин с
    // паролем, содержащим `/`. Ни одно из прочтений не показываем.
    host = "";
  }
  if (URL_HOST_PATTERN.test(host)) return host.slice(0, 40);
  return scheme.length > 0 ? scheme : null;
}

/**
 * Подпись вызова по имени инструмента и безопасным скалярам. Возвращает null,
 * если безопасных полей нет — тогда в ленте остаётся тип инструмента.
 */
function detailFor(
  toolName: string | null,
  scalars: Readonly<{
    description: string | null;
    filePath: string | null;
    url: string | null;
    skill: string | null;
  }>,
): string | null {
  const name = toolName ?? "";
  if (name === "Bash" || name === "Shell") {
    return scalars.description === null ? null : cleanDetail(scalars.description);
  }
  if (name === "Read" || name === "Write" || name === "Edit" || name === "ApplyPatch") {
    return scalars.filePath === null ? null : lastTwoPath(scalars.filePath);
  }
  if (name === "WebFetch") {
    return scalars.url === null ? null : hostOfUrl(scalars.url);
  }
  if (name === "Agent") {
    return scalars.description === null ? null : cleanDetail(scalars.description);
  }
  if (name === "Skill") {
    return scalars.skill === null ? null : cleanDetail(scalars.skill);
  }
  return null;
}

/** Имя работающей модели: короткая подпись после последнего `/`, без даты и лишнего хвоста. */
export function normalizeModelName(modelId: string | null | undefined): string | null {
  if (typeof modelId !== "string") return null;
  const slash = modelId.lastIndexOf("/");
  let name = (slash >= 0 ? modelId.slice(slash + 1) : modelId).trim();
  name = name.replace(/-\d{8}$/, "").replace(/-\d{4}-\d{2}-\d{2}$/, "");
  name = name.trim();
  if (name.length === 0) return null;
  return name.length > 80 ? name.slice(0, 80) : name;
}

const CONTRACT_LIMITS: Readonly<{ eventsLimit: number }> = { eventsLimit: DEFAULT_LIMITS.messageWindow };

/**
 * Окно признака «модель генерирует» (0.3.7): первый токен не старше 5 минут.
 * Прежние 30 минут были грубы. Свежие части (стриминг) продлевают признак
 * сверх этого окна через ASSISTANT_ACTIVE_MS.
 */
const MODEL_FLIGHT_WINDOW_MS = 5 * 60 * 1000;

/**
 * Окно признака «модель думает/reasoning» (0.3.7): модель стартовала
 * (`first_model_start_at` не пустой или открытая running-строка model_usage),
 * но первый токен ещё не пришёл. Окно щедрое (30 мин — прежнее окно полёта):
 * у reasoning нет стриминга частей, который продлевал бы признак, а долгий
 * разбор допускается. Истёкшее окно — защита от «застрявшей» строки хостa.
 */
const MODEL_THINKING_WINDOW_MS = 30 * 60 * 1000;

/**
 * Порог «запрос в очереди» (0.3.7): ход начался, но модель не стартовала
 * (`first_model_start_at IS NULL`) и токена нет. 30 с — грейс на старт
 * модели; дольше — запрос в очереди хоста, а не работа.
 */
const MODEL_QUEUE_MS = 30_000;

/** Свежесть последнего assistant-сообщения (и его частей) для признака «модель пишет»: 6 секунд. */
const ASSISTANT_ACTIVE_MS = 6_000;

/**
 * Окно эвристики «модель между шагами» (0.3.4, локальный кандидат): после
 * сообщения пользователя или подтверждённого завершения инструмента шаг модели
 * считается идущим не дольше 5 минут. Только уже прочитанные данные окна.
 */
const MODEL_GAP_WINDOW_MS = 5 * 60 * 1000;

/** Окно «идущего» субагента: незавершённый ребёнок не старше 30 минут. */
const CHILD_ACTIVE_WINDOW_MS = 30 * 60 * 1000;
/**
 * Допуск при сравнении активности ребёнка с завершением последнего хода:
 * turn_usage.completed_at и session.time_updated пишутся в разных точках
 * финализации и могут расходиться на миллисекунды/доли секунды. Активность,
 * новее хода хотя бы на этот допуск, — признак перезапуска.
 */
const CHILD_RESTART_TOLERANCE_MS = 250;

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
  /** Состояние модели для подписи станции; `none` — поле снимка не добавляем. */
  readonly modelActivity: ModelActivityState;
};

function eventSortValue(event: BoardEventV1): string {
  return event.startedAt ?? event.endedAt ?? "";
}

/** Нормализованная сводка вызова для эвристики «модель между шагами». */
type GapCall = {
  readonly status: EventStatus;
  readonly toolName: string | null;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
};

/** Вызов станции «Вы» (вопрос пользователю) не считается шагом модели. */
const isAskUserQuestion = (toolName: string | null): boolean =>
  (toolName ?? "").toLowerCase() === "askuserquestion";

/** ISO-время контракта → epoch-ms; отсутствующее или невалидное — null. */
function epochOfTime(time: string | null): number | null {
  if (time === null) return null;
  const ms = Date.parse(time);
  return Number.isFinite(ms) ? ms : null;
}

type ClassifiedChild = {
  readonly status: EventStatus;
  readonly endedAt: string | null;
  /** Терминальный исход: ребёнок больше не считается незавершённым. */
  readonly terminal: boolean;
};

/**
 * Общая классификация исхода дочерней сессии (live-статусы): одна и та же для
 * события `childSession` и для проверки незавершённого ребёнка в `modelGapEvent`.
 * Живой runtime (`session_runtime_presence`) важнее исхода: хост не очищает
 * `last_outcome` при перезапуске той же сессии, поэтому прошлый
 * `error`/`interrupted`/`completed` — история, а не текущее состояние; пока
 * runtime зарегистрирован, ребёнок работает. Второй признак перезапуска —
 * персистентная активность самой дочерней сессии новее завершения её
 * последнего хода (`turn_usage.completed_at`): message/part трогают
 * `session.time_updated`, поэтому время исхода нельзя восстановить из него.
 * Без этих признаков: `completed` и `interrupted` → `done`; `error` →
 * `error`; для всех трёх `endedAt` = нормализованное `time_updated`. `NULL` и
 * незнакомые значения сохраняют прежнее окно: свежее время в пределах 30 минут
 * → `running`, старое или из будущего → `unknown`; в обоих случаях
 * `endedAt: null`.
 */
function classifyChild(child: SessionWindowData["children"][number], nowMs: number): ClassifiedChild {
  if (child.runtimeAlive) {
    return { status: "running", endedAt: null, terminal: false };
  }
  const outcome = child.lastOutcome;
  if (outcome === "completed" || outcome === "interrupted" || outcome === "error") {
    // Перезапуск после исхода: терминальная запись остаётся в session, но
    // возобновлённая сессия пишет новые message/part (они же поднимают
    // session.time_updated). Сравниваем с завершением последнего хода:
    // turn_usage.completed_at — единственная точка, где время исхода ещё
    // отличается от активности. Без turn_usage — запасное сравнение с
    // time_updated (работает только для tool_usage без part).
    if (child.lastTurnCompletedAt !== null) {
      const newest = Math.max(child.lastActivityAt ?? 0, child.timeUpdated ?? 0);
      if (newest > child.lastTurnCompletedAt + CHILD_RESTART_TOLERANCE_MS) {
        return { status: "running", endedAt: null, terminal: false };
      }
    } else if (
      child.lastActivityAt !== null &&
      child.timeUpdated !== null &&
      child.lastActivityAt > child.timeUpdated
    ) {
      return { status: "running", endedAt: null, terminal: false };
    }
    if (outcome === "error") {
      return { status: "error", endedAt: normalizeEpochMs(child.timeUpdated), terminal: true };
    }
    return { status: "done", endedAt: normalizeEpochMs(child.timeUpdated), terminal: true };
  }
  // Свежесть — по строке сессии и по персистентной активности самого ребёнка:
  // молчащая сессия с исходно старым time_updated в окне иначе выпала бы из
  // орбиты задолго до фактического окончания работы.
  const touched = Math.max(child.timeCreated ?? 0, child.timeUpdated ?? 0, child.lastActivityAt ?? 0);
  const fresh = touched <= nowMs && nowMs - touched <= CHILD_ACTIVE_WINDOW_MS;
  return { status: fresh ? "running" : "unknown", endedAt: null, terminal: false };
}

/**
 * Эвристика «модель между шагами» (0.3.4). Возвращает событие-заполнитель
 * `modelTurn running` или null. Правила:
 *  R1 — последнее несинтетическое сообщение пользователя новее последнего
 *       assistant-сообщения (или assistant-сообщений ещё нет); триггер — его время.
 *  R2 — после начала последнего assistant-сообщения инструмент или дочерняя
 *       сессия завершились подтверждённым `done` с `endedAt`; триггер — время
 *       завершения (вызов «Вы» не триггер; от ребёнка — только `completed`,
 *       остановка или ошибка сами по себе не создают триггер).
 * Берётся самый свежий подходящий триггер текущего хода; будущее, отсутствующее
 * время и истёкшее окно пропускаются. Заполнитель подавляется, пока идёт
 * инструмент текущего хода, не завершена (нет терминального исхода) его дочерняя
 * сессия или ожидает ответа более поздний AskUserQuestion. Новый шаг модели
 * сдвигает начало последнего assistant-сообщения и снимает заполнитель прежнего
 * хода.
 */
function modelGapEvent(
  data: SessionWindowData,
  calls: readonly GapCall[],
  nowMs: number,
): BoardEventV1 | null {
  let lastUserStart: number | null = null;
  let lastAssistantStart: number | null = null;
  for (const message of data.messages) {
    const time = epochOfTime(normalizeEpochMs(message.timeCreated));
    if (time === null) continue;
    if (message.role === "assistant") {
      if (lastAssistantStart === null || time > lastAssistantStart) lastAssistantStart = time;
    } else if (message.role === "user" && message.synthetic !== 1) {
      if (lastUserStart === null || time > lastUserStart) lastUserStart = time;
    }
  }

  let trigger: number | null = null;
  if (lastUserStart !== null && (lastAssistantStart === null || lastUserStart > lastAssistantStart)) {
    trigger = lastUserStart;
  }
  if (lastAssistantStart !== null) {
    for (const call of calls) {
      if (call.status !== "done" || call.endedAt === null || isAskUserQuestion(call.toolName)) continue;
      const ended = epochOfTime(call.endedAt);
      if (ended === null || ended <= lastAssistantStart) continue;
      if (trigger === null || ended > trigger) trigger = ended;
    }
    for (const child of data.children) {
      if (child.taskType !== "subagent_child" || child.lastOutcome !== "completed") continue;
      const ended = epochOfTime(normalizeEpochMs(child.timeUpdated));
      if (ended === null || ended <= lastAssistantStart) continue;
      if (trigger === null || ended > trigger) trigger = ended;
    }
  }
  if (trigger === null || trigger > nowMs || nowMs - trigger > MODEL_GAP_WINDOW_MS) return null;

  const turnStart = lastUserStart;
  const runningTool = calls.some((call) => {
    if (call.status !== "running") return false;
    if (call.toolName !== null && OWN_TOOL_NAMES.includes(call.toolName)) return false;
    const started = epochOfTime(call.startedAt);
    return started !== null && (turnStart === null || started >= turnStart);
  });
  if (runningTool) return null;
  const unfinishedChild = data.children.some((child) => {
    // Терминальный ребёнок (completed/interrupted/error) заполнитель не
    // подавляет: он не признак того, что модель родителя продолжила работу.
    if (child.taskType !== "subagent_child" || classifyChild(child, nowMs).terminal) return false;
    const created = epochOfTime(normalizeEpochMs(child.timeCreated));
    return created !== null && (turnStart === null || created >= turnStart);
  });
  if (unfinishedChild) return null;
  const askWaiting = calls.some((call) => {
    if (!isAskUserQuestion(call.toolName)) return false;
    const asked = epochOfTime(call.endedAt) ?? epochOfTime(call.startedAt);
    return asked !== null && (turnStart === null || asked > turnStart);
  });
  if (askWaiting) return null;

  return {
    key: opaqueKey("g", String(trigger)),
    kind: "modelTurn",
    station: "model",
    labelKey: "station.model",
    status: "running",
    startedAt: new Date(trigger).toISOString(),
    endedAt: null,
  };
}

/** Терминальные статусы хода: запрос завершён, независимо от причины. */
const TERMINAL_TURN_STATUSES: ReadonlySet<string> = new Set(["completed", "error", "cancelled"]);

type ModelActivityState = ModelActivityV1 | "none";

type ModelActivity = {
  /** Модель думает/генерирует: статус modelTurn может быть running. */
  readonly running: boolean;
  /** Запрос открыт (в очереди, thinking или генерирует): заполнитель «между шагами» не нужен. */
  readonly pending: boolean;
  /**
   * Точное состояние для подписи станции «Модель»: queue/thinking/writing/
   * pause; `none` — данных нет (поле снимка не добавляется). `pause` простав-
   * ляется в assembleEvents, когда реально появился заполнитель «между шагами».
   */
  readonly state: ModelActivityState;
};

/** Свежесть метки времени: не в будущем и не старше окна. */
const fresh = (at: number | null, windowMs: number, nowMs: number): boolean =>
  at !== null && at <= nowMs && nowMs - at <= windowMs;

/** Терминальные статусы строки model_usage. */
const TERMINAL_MODEL_STATUSES: ReadonlySet<string> = new Set(["completed", "error", "cancelled"]);

/**
 * Активность открытого хода (0.3.11): последнее assistant-сообщение сессии ещё
 * не получило `data.finish`. Хост крутит кольцо по живому состоянию сессии
 * (стриминг text/reasoning, инструмент running/pendingApproval, субагент); в
 * БД ближайший эквивалент — отсутствие `finish`, пока ход не завершён.
 *
 * Две защиты от «застрявших» сообщений (замер живой базы 4.2.3):
 * - окно MODEL_THINKING_WINDOW_MS от time_created сообщения: каждый шаг модели
 *   создаёт новое assistant-сообщение, старое без finish — мёртвый ход;
 * - терминальная строка turn_usage с completed_at не раньше time_created
 *   сообщения: ход уже окончен (прерван → cancelled, упал → error), а finish у
 *   сообщения не появится никогда. У живого хода сообщение новее завершения
 *   предыдущего хода.
 *
 * Подпись. Хост не пишет размышления и ответ инкрементально: всю фазу
 * генерации в БД висит только step-start, а reasoning/text/tool-части
 * сбрасываются одним пакетом в её конце. Поэтому в открытом ходе нет фазы
 * «пишет ответ»: пока в сообщении выполняется инструмент (state.status
 * running/pending, не собственное имя) — state none (подпись не заявляем, UI
 * показывает фолбэк «Модель работает»), иначе — thinking. Сам шаг остаётся
 * running в обоих случаях.
 *
 * @returns активность открытого хода; null — ход не открыт, у цепочки своего
 * мнения нет.
 */
function openTurnActivity(data: SessionWindowData, nowMs: number): ModelActivity | null {
  const last = data.messages.find((message) => message.role === "assistant");
  if (last === undefined || last.finish !== null) return null;
  const created = last.timeCreated;
  if (!fresh(created, MODEL_THINKING_WINDOW_MS, nowMs)) return null;
  const turn = data.modelTurn;
  if (
    turn !== null &&
    turn.status !== null &&
    TERMINAL_TURN_STATUSES.has(turn.status) &&
    turn.completedAt !== null &&
    created !== null &&
    turn.completedAt >= created
  ) {
    return null;
  }
  const toolRunning = data.parts.some(
    (part) =>
      part.messageId === last.id &&
      part.type === "tool" &&
      (part.stateStatus === "running" || part.stateStatus === "pending") &&
      (part.toolName === null || !OWN_TOOL_NAMES.includes(part.toolName)),
  );
  return { running: true, pending: true, state: toolRunning ? "none" : "thinking" };
}

/**
 * Эвристика «модель думает/генерирует» (0.3.7). Приоритет источников:
 * turn_usage (ход целиком) → model_usage (запрос) → открытый ход (0.3.11:
 * последнее assistant-сообщение без `data.finish`) → свежежесть assistant/частей.
 *
 * Состояния:
 * - writing — первый токен свежий (MODEL_FLIGHT_WINDOW_MS) или свежие части;
 * - thinking — модель стартовала (`first_model_start_at` не пустой либо
 *   открытая running-строка model_usage), токена/частей нет
 *   (MODEL_THINKING_WINDOW_MS);
 * - queue — ход начался, но модель не стартовала (`first_model_start_at IS
 *   NULL`) и токена/частей нет дольше MODEL_QUEUE_MS;
 * - pause — запроса нет, но свежий триггер (заполнитель modelGapEvent);
 * - none — терминальный ход/запрос без свежих частей, либо ход открыт, но
 *   выполняется инструмент, либо данных нет.
 *
 * Точный живой статус знает только хост: внутренняя очередь хоста и сам факт
 * reasoning по БД видны только косвенно (через `first_model_start_at`).
 */
function modelActivity(data: SessionWindowData, nowMs: number): ModelActivity {
  const assistantActive = fresh(data.assistantUpdatedAt, ASSISTANT_ACTIVE_MS, nowMs);
  const writing = assistantActive ? "writing" : "none";

  const turn = data.modelTurn;
  if (turn !== null) {
    if (turn.status !== null && TERMINAL_TURN_STATUSES.has(turn.status)) {
      // Терминальный ход: запроса нет. Свежие части — только хвост стриминга.
      // Открытая строка model_usage новее хода (например, ход ещё не записан) —
      // продолжаем с неё, иначе терминальный ход гасит живой запрос.
      if (data.openModelUsage === null) {
        const openTurn = openTurnActivity(data, nowMs);
        if (openTurn !== null) return openTurn;
        return { running: assistantActive, pending: false, state: writing };
      }
    }
    if (turn.status === null || turn.status === "running") {
      // writing: первый токен свежий.
      if (fresh(turn.firstTokenAt, MODEL_FLIGHT_WINDOW_MS, nowMs)) {
        return { running: true, pending: true, state: "writing" };
      }
      // thinking/reasoning: модель стартовала, токена ещё нет.
      if (
        turn.firstModelStartAtKnown &&
        turn.firstModelStartAt !== null &&
        fresh(turn.firstModelStartAt, MODEL_THINKING_WINDOW_MS, nowMs)
      ) {
        return { running: true, pending: true, state: "thinking" };
      }
      // Колонки first_model_start_at нет в схеме: отличить очередь от thinking
      // нельзя — безопасный вариант: открытый running-ход считается работой.
      if (!turn.firstModelStartAtKnown && fresh(turn.startedAt, MODEL_THINKING_WINDOW_MS, nowMs)) {
        return { running: true, pending: true, state: "thinking" };
      }
      // Грейс старта: ход начался, модель ещё не стартовала — рано считать
      // очередью, поэтому показываем работу (thinking).
      if (fresh(turn.startedAt, MODEL_QUEUE_MS, nowMs)) {
        return { running: true, pending: true, state: "thinking" };
      }
      // Очередь: модель не стартует дольше грейса. Свежие части (если хост их
      // пишет) всё же считаем генерацией.
      return { running: assistantActive, pending: true, state: writing === "writing" ? "writing" : "queue" };
    }
  }

  const open = data.openModelUsage;
  if (open !== null) {
    // Терминальный статус строки (расхождение с completed_at IS NULL): запрос
    // завершён — работы нет.
    if (open.status !== null && TERMINAL_MODEL_STATUSES.has(open.status)) {
      return { running: assistantActive, pending: false, state: writing };
    }
    // writing: первый токен свежий.
    if (fresh(open.firstTokenAt, MODEL_FLIGHT_WINDOW_MS, nowMs)) {
      return { running: true, pending: true, state: "writing" };
    }
    // model_usage пишется на старте запроса модели: открытая running-строка —
    // работа (thinking или generating), а не очередь. Ограничение: без
    // first_model_start_at очередь хоста отсюда не видна.
    if (fresh(open.startedAt, MODEL_THINKING_WINDOW_MS, nowMs)) {
      return { running: true, pending: true, state: "thinking" };
    }
    return { running: assistantActive, pending: true, state: writing };
  }

  const openTurn = openTurnActivity(data, nowMs);
  if (openTurn !== null) return openTurn;

  return { running: assistantActive, pending: false, state: writing };
}

function assembleEvents(
  data: SessionWindowData,
  limits: SnapshotLimits,
  nowMs: number,
  toolRules: ToolRules = resolveToolRules(),
): Assembled {
  const events: BoardEventV1[] = [];

  // Признак «модель думает/генерирует» (0.3.7): turn_usage → model_usage →
  // свежесть assistant/частей. Статус меняет только последний шаг; пока признак
  // держится, содержимое снимка не меняется и ревизия не растёт.
  const lastAssistantMessage = data.messages.find((message) => message.role === "assistant");
  const model = modelActivity(data, nowMs);
  const modelRunning = model.running;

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
    description: string | null;
    filePath: string | null;
    url: string | null;
    skill: string | null;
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
        description: null,
        filePath: null,
        url: null,
        skill: null,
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
    // Безопасные подписи: только эти четыре поля, по одному на часть; первое
    // непустое значение выигрывает (части одного вызова — один вызов).
    entry.description = entry.description ?? part.inputDescription;
    entry.filePath = entry.filePath ?? part.inputFilePath;
    entry.url = entry.url ?? part.inputUrl;
    entry.skill = entry.skill ?? part.inputSkill;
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

  const gapCalls: GapCall[] = [];
  for (const [key, entry] of calls) {
    // Слияние: terminal сильнее running; нет согласованной информации — unknown.
    const status =
      entry.partStatus !== null && entry.tuStatus !== null
        ? strongerStatus(entry.partStatus, entry.tuStatus)
        : (entry.tuStatus ?? entry.partStatus ?? "unknown");
    if (entry.startedAt === null && entry.endedAt === null && status === "unknown") {
      continue; // вызов без единого подтверждённого времени не рисуем
    }
    gapCalls.push({
      status,
      toolName: entry.toolName,
      startedAt: entry.startedAt,
      endedAt: status === "running" ? null : entry.endedAt,
    });
    const classified = classifyTool(entry.toolName, toolRules);
    const detail = detailFor(entry.toolName, entry);
    const event: BoardEventV1 = {
      key,
      kind: "toolCall",
      station: classified.station,
      labelKey: classified.labelKey,
      status,
      startedAt: entry.startedAt,
      endedAt: status === "running" ? null : entry.endedAt,
      ...(detail === null ? {} : { detail }),
    };
    if (entry.durationMs !== null && entry.durationMs >= 0) {
      event.aggregates = { durationMs: entry.durationMs };
    }
    events.push(event);
  }

  // Дети — по parent_id (0.3.4): объединённый список data.children (глубина 1,
  // дедуплицирован по id в read-session.ts). Исход классифицируется общей функцией
  // classifyChild: completed/interrupted — done, error — error, NULL и незнакомые
  // значения сохраняют прежнее окно (свежее — running, иначе unknown).
  for (const child of data.children) {
    if (child.taskType !== "subagent_child") continue;
    const classified = classifyChild(child, nowMs);
    // Имя задачи (0.3.9): сначала подпись родительского вызова Agent
    // (`state.input.description`), затем запасной заголовок дочерней сессии.
    // У реальных детей `session.title` — это начало промпта (`first_input`),
    // поэтому подпись вызова важнее: без неё в ленте стояло «Субагенты Агент
    // выполняется» или начало задания, и какой именно субагент работает, было не
    // прочитать. NULL/пусто — запасная подпись по labelKey.
    const detailSource = child.description ?? child.title;
    const detail = detailSource === null ? null : cleanDetail(detailSource);
    events.push({
      key: opaqueKey("cs", child.id),
      kind: "childSession",
      station: "agents",
      labelKey: "tool.agent",
      status: classified.status,
      startedAt: normalizeEpochMs(child.timeCreated),
      endedAt: classified.endedAt,
      ...(detail === null ? {} : { detail }),
    });
  }

  // Заполнитель «модель думает» между шагами (0.3.4): только когда нет ни
  // подтверждённого running, ни открытого запроса. Открытый запрос в очереди —
  // не «пауза между шагами», поэтому заполнитель подавляем (0.3.7). Ядро,
  // орбита и строка «Сейчас» уже строятся на status running — новых строк
  // интерфейса, полей DTO и labelKey не вводится.
  let activityState = model.state;
  if (!modelRunning && !model.pending) {
    const gap = modelGapEvent(data, gapCalls, nowMs);
    if (gap !== null) {
      events.push(gap);
      // Заполнитель «модель думает» — это пауза между шагами, а не генерация.
      activityState = "pause";
    }
  }

  const sorted = [...events].sort((a, b) => {
    const byTime = eventSortValue(a).localeCompare(eventSortValue(b));
    return byTime !== 0 ? byTime : a.key.localeCompare(b.key);
  });
  return { events: sorted, sourceEventCount: sorted.length, modelActivity: activityState };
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
  /**
   * Путь к реестру моделей ZCode (0.3.4) — проверочный канал для G4; по
   * умолчанию путь берётся из окружения серверного процесса.
   */
  readonly modelRegistryPath?: string;
  /**
   * Окно контекста модели (0.3.4) — проверочный канал для G4; по умолчанию
   * реестр ZCode с запасным ручным числом из настройки.
   */
  readonly contextWindowForModel?: (modelId: string | null) => number | null;
  /**
   * Дом профиля для авто-кандидата <home>\.zcode\cli\db\db.sqlite (0.3.4). По
   * умолчанию — os.homedir(); явный параметр (как now и dbPath) нужен
   * проверочным каналам и герметичным запускам без подмены окружения.
   */
  readonly homedir?: string;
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

    // Гейт профиля (0.3.4): путь — явный (приоритет настройки), "off" (явный
    // отказ) или авто-кандидат с доказательством принадлежности. В авто-режиме
    // не найдена сессия, нет файла, файл не база или схема чужая — «профиль не
    // подтверждён» с нулём событий: это подтверждённый путь, не деградация.
    // Соседние файлы не перебираются; данные других сессий не читаются.
    const resolved =
      options.dbPath !== undefined
        ? { kind: "path" as const, path: options.dbPath, source: "env" as const }
        : resolveDbPath();
    if (resolved.kind === "off") {
      return unboundSnapshot({ status: "failed", failReason: "profile-unavailable" });
    }
    const auto = resolved.kind === "auto";
    const dbPath =
      resolved.kind === "auto" ? defaultDbCandidate(options.homedir ?? homedir()) : resolved.path;

    let openedDb: OpenDb;
    try {
      openedDb = getDb(dbPath);
      if (auto && !sessionExists(openedDb.db, binding.sessionId)) {
        return unboundSnapshot({ status: "failed", failReason: "profile-unavailable" });
      }
    } catch (error) {
      if (auto) {
        return unboundSnapshot({ status: "failed", failReason: "profile-unavailable" });
      }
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
    // Знаменатель кольца — по модели последнего завершённого main_turn (та же
    // строка, что дала числитель): при смене модели процент не смешивается.
    // Явный options.contextWindow (проверки) выше реестра; ручное число —
    // запасной вариант, когда реестр не дал правило.
    const ringModelId = data.ringCandidate?.modelId ?? null;
    const registryEnv =
      options.modelRegistryPath === undefined
        ? process.env
        : { ...process.env, ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: options.modelRegistryPath };
    const windowTokens =
      options.contextWindow ??
      options.contextWindowForModel?.(ringModelId) ??
      resolveContextWindowForModel(ringModelId, registryEnv) ??
      null;
    const modelName = normalizeModelName(data.openModelUsage?.modelId ?? data.ringCandidate?.modelId) ?? null;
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
      ring: ringFrom(data.ringCandidate, windowTokens),
      ...(modelName === null ? {} : { modelName }),
      ...(assembled.modelActivity === "none"
        ? {}
        : { modelActivity: assembled.modelActivity }),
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
