import { createHash } from "node:crypto";
import type { EventStatus, LabelKey, StationId } from "../../contracts/board-snapshot";

/**
 * Классификация сохранённых метаданных в канонические станции и статусы
 * (план §6). Правила зафиксированы здесь и в фикстурах:
 *  - подпись только из закрытого перечня labelKey; неизвестное имя инструмента
 *    не становится подписью (station other);
 *  - имена MCP (`mcp__…`) — только по префиксу проверенного сервера, остальные
 *    и незнакомые строки → other/station.other;
 *  - права (denied) и инструментальная ошибка (error) — разные состояния;
 *  - конфликт статусов: terminal-статус сильнее running (part running против
 *    tool_usage terminal → terminal; переход terminal→running не обычный);
 *  - нет согласованной информации → unknown;
 *  - durationMs — только обе границы из одного источника.
 */

/**
 * Встроенные имена ZCode (без префикса `mcp__`) → станция и подпись.
 * Точное совпадение без учёта регистра.
 */
const BUILTIN_TOOL_MAP: Readonly<Record<string, { station: StationId; labelKey: LabelKey }>> = {
  bash: { station: "shell", labelKey: "tool.bash" },
  read: { station: "files", labelKey: "tool.file-read" },
  write: { station: "files", labelKey: "tool.file-write" },
  edit: { station: "files", labelKey: "tool.file-edit" },
  glob: { station: "files", labelKey: "tool.file-search" },
  grep: { station: "files", labelKey: "tool.file-search" },
  agent: { station: "agents", labelKey: "tool.agent" },
  task: { station: "agents", labelKey: "tool.agent" },
  sendmessage: { station: "agents", labelKey: "tool.agent" },
  respondtocoordinator: { station: "agents", labelKey: "tool.agent" },
  taskoutput: { station: "agents", labelKey: "tool.agent" },
  taskstop: { station: "agents", labelKey: "tool.agent" },
  askuserquestion: { station: "you", labelKey: "station.you" },
  webfetch: { station: "network", labelKey: "tool.web-fetch" },
  websearch: { station: "network", labelKey: "tool.web-search" },
  memory: { station: "memory", labelKey: "tool.memory" },
  skill: { station: "skills", labelKey: "tool.skill" },
  todowrite: { station: "model", labelKey: "station.model" },
  todoread: { station: "model", labelKey: "station.model" },
  enterplanmode: { station: "model", labelKey: "station.model" },
  exitplanmode: { station: "model", labelKey: "station.model" },
  croncreate: { station: "model", labelKey: "station.model" },
  cronupdate: { station: "model", labelKey: "station.model" },
  crondelete: { station: "model", labelKey: "station.model" },
  cronlist: { station: "model", labelKey: "station.model" },
  cronpauseself: { station: "model", labelKey: "station.model" },
  offpeakcreate: { station: "model", labelKey: "station.model" },
  offpeaklist: { station: "model", labelKey: "station.model" },
};

/**
 * Префиксы MCP-серверов → станция и подпись. Сравнение по началу строки без
 * учёта регистра; применяются только к именам с префиксом `mcp__`.
 */
const MCP_PREFIX_MAP: ReadonlyArray<{ prefix: string; station: StationId; labelKey: LabelKey }> = [
  { prefix: "mcp__codegraph__", station: "files", labelKey: "tool.file-search" },
  { prefix: "mcp__plugin_documents_", station: "files", labelKey: "tool.file-read" },
  { prefix: "mcp__plugin_pdf_", station: "files", labelKey: "tool.file-read" },
  { prefix: "mcp__plugin_spreadsheets_", station: "files", labelKey: "tool.file-read" },
  { prefix: "mcp__plugin_presentations_", station: "files", labelKey: "tool.file-read" },
  { prefix: "mcp__node_repl__", station: "browser", labelKey: "station.browser" },
  { prefix: "mcp__web_reader__", station: "network", labelKey: "tool.web-fetch" },
  { prefix: "mcp__plugin_image-search_", station: "network", labelKey: "tool.web-search" },
];

/** Незнакомое имя или имя без доказанной станции — станция other без подписи инструмента. */
const OTHER_TOOL: { station: StationId; labelKey: LabelKey } = {
  station: "other",
  labelKey: "station.other",
};

/** Станция «Память» для пользовательских имён (настройка memoryTools). */
const MEMORY_TOOL: { station: StationId; labelKey: LabelKey } = {
  station: "memory",
  labelKey: "tool.memory",
};

/** Станция «Браузер» для пользовательских имён (настройка browserTools). */
const BROWSER_TOOL: { station: StationId; labelKey: LabelKey } = {
  station: "browser",
  labelKey: "station.browser",
};

/** Значение по умолчанию для настройки `memoryTools` (0.3.9). */
export const DEFAULT_MEMORY_TOOLS = "mcp__megamemory__";

/** Значение по умолчанию для настройки `browserTools` (0.3.9). */
export const DEFAULT_BROWSER_TOOLS =
  "mcp__chrome_dev__,mcp__chrome-devtools__,mcp__firefox__,mcp__firefox-devtools__,mcp__yandex-devtools__,mcp__yandex-browser__,mcp__playwright__";

/**
 * Пользовательские правила станции (настройки `memoryTools` / `browserTools`).
 * Поддерживаются явные `mcp__`-префиксы (основной формат) и короткие имена
 * без `mcp__` (обратная совместимость с 0.3.6). Конфликты с вшитыми правилами
 * других станций и невалидные записи молча пропускаются.
 */
export interface StationToolRules {
  /** Точные имена (без учёта регистра). */
  readonly exact: ReadonlySet<string>;
  /** Префиксы `mcp__…`. */
  readonly prefixes: ReadonlySet<string>;
}

/** Псевдоним для обратной совместимости с 0.3.6. */
export type MemoryToolRules = StationToolRules;

/** Объединённые пользовательские правила классификации инструментов. */
export interface ToolRules {
  readonly memory: StationToolRules;
  readonly browser: StationToolRules;
}

const TOOL_NAME_PATTERN = /^[a-z0-9][a-z0-9_.:-]*$/;
const MCP_PREFIX_PATTERN = /^mcp__[a-z0-9][a-z0-9_.:-]*$/;

function resolveStationToolRules(
  envKey: string,
  defaultCsv: string,
  targetStation: "memory" | "browser",
  env: NodeJS.ProcessEnv = process.env,
): StationToolRules {
  const exact = new Set<string>();
  const prefixes = new Set<string>();
  const raw = env[envKey] === undefined ? defaultCsv : env[envKey];
  if (typeof raw !== "string" || raw.trim().length === 0) return { exact, prefixes };
  for (const part of raw.split(",")) {
    const name = part.trim().toLowerCase();
    if (!TOOL_NAME_PATTERN.test(name)) continue;
    if (name.startsWith("mcp__")) {
      if (!MCP_PREFIX_PATTERN.test(name)) continue;
      const conflict = MCP_PREFIX_MAP.some(
        (rule) =>
          rule.station !== targetStation &&
          (rule.prefix.startsWith(name) || name.startsWith(rule.prefix)),
      );
      if (conflict) continue;
      prefixes.add(name);
      continue;
    }
    const prefix = `mcp__${name}__`;
    const builtin = BUILTIN_TOOL_MAP[name];
    const existingPrefix = MCP_PREFIX_MAP.find((rule) => rule.prefix === prefix);
    // Конфликт с вшитым правилом другой станции: имя пропускается целиком.
    if (builtin !== undefined && builtin.station !== targetStation) continue;
    if (existingPrefix !== undefined && existingPrefix.station !== targetStation) continue;
    // Суффикс session/sessions — вшитое правило станции agents.
    if (builtin === undefined && (name.endsWith("session") || name.endsWith("sessions"))) continue;
    if (builtin === undefined) exact.add(name);
    if (existingPrefix === undefined) prefixes.add(prefix);
  }
  return { exact, prefixes };
}

/**
 * Разбирает правила станции «Память» из `ZCODE_LOT_MAP_MEMORY_TOOLS`.
 * @param env Переменные окружения (по умолчанию `process.env`).
 * @returns Множества точных имён и `mcp__`-префиксов станции `memory`.
 */
export function resolveMemoryToolRules(env: NodeJS.ProcessEnv = process.env): StationToolRules {
  return resolveStationToolRules("ZCODE_LOT_MAP_MEMORY_TOOLS", DEFAULT_MEMORY_TOOLS, "memory", env);
}

/**
 * Разбирает правила станции «Браузер» из `ZCODE_LOT_MAP_BROWSER_TOOLS`.
 * @param env Переменные окружения (по умолчанию `process.env`).
 * @returns Множества точных имён и `mcp__`-префиксов станции `browser`.
 */
export function resolveBrowserToolRules(env: NodeJS.ProcessEnv = process.env): StationToolRules {
  return resolveStationToolRules("ZCODE_LOT_MAP_BROWSER_TOOLS", DEFAULT_BROWSER_TOOLS, "browser", env);
}

/**
 * Разбирает все пользовательские правила классификации инструментов.
 * @param env Переменные окружения (по умолчанию `process.env`).
 * @returns Правила для станций `memory` и `browser`.
 */
export function resolveToolRules(env: NodeJS.ProcessEnv = process.env): ToolRules {
  return {
    memory: resolveMemoryToolRules(env),
    browser: resolveBrowserToolRules(env),
  };
}

/** Предвычисленные правила классификации по умолчанию (без env-переопределений). */
export const DEFAULT_TOOL_RULES: ToolRules = resolveToolRules({});

/** Приоритет статусов при конфликте источников: terminal > running > unknown. */
const STATUS_RANK: Readonly<Record<EventStatus, number>> = {
  denied: 5,
  error: 4,
  done: 3,
  partial: 2,
  running: 1,
  unknown: 0,
};

export function strongerStatus(a: EventStatus, b: EventStatus): EventStatus {
  return STATUS_RANK[a] >= STATUS_RANK[b] ? a : b;
}

/**
 * Статус по колонке tool_usage.status (реальные значения сняты со схемы 4.0.0:
 * running/completed/…; неизвестное значение → unknown, а не ноль).
 */
export function statusFromToolUsage(status: string | null, approvalStatus: string | null): EventStatus {
  if (approvalStatus === "denied") return "denied";
  switch (status) {
    case "completed":
      return "done";
    case "error":
      return "error";
    case "denied":
      return "denied";
    case "running":
      return "running";
    case "cancelled":
      return "partial";
    default:
      return "unknown";
  }
}

/** Статус по JSON-части part.data.$.state.status. */
export function statusFromPartState(status: string | null): EventStatus {
  switch (status) {
    case "completed":
      return "done";
    case "error":
      return "error";
    case "running":
      return "running";
    default:
      return "unknown";
  }
}

/**
 * Станция и подпись по имени инструмента (приоритет у tool_usage.tool_name —
 * реестра хоста; имя из part.data.$.tool — запасной источник). Совпадение
 * без учёта регистра — имена хоста стабильны, но чувствительность к регистру
 * наблюдений не доказана; произвольная строка подписью не становится.
 */
export function classifyTool(
  toolName: string | null,
  rules: ToolRules = DEFAULT_TOOL_RULES,
): { station: StationId; labelKey: LabelKey } {
  if (toolName === null) return OTHER_TOOL;
  const name = toolName.toLowerCase();
  // Имена MCP: сначала префиксы проверенных серверов. Встроенные правила к
  // ним не применяются, поэтому mcp__megamemory__list_sessions — память,
  // а не «агенты» по суффиксу session.
  if (name.startsWith("mcp__")) {
    for (const rule of MCP_PREFIX_MAP) {
      if (name.startsWith(rule.prefix)) return { station: rule.station, labelKey: rule.labelKey };
    }
    // Пользовательские MCP-префиксы (приоритет: memory раньше browser).
    for (const prefix of rules.memory.prefixes) {
      if (name.startsWith(prefix)) return MEMORY_TOOL;
    }
    for (const prefix of rules.browser.prefixes) {
      if (name.startsWith(prefix)) return BROWSER_TOOL;
    }
    return OTHER_TOOL;
  }
  const mapped = BUILTIN_TOOL_MAP[name];
  if (mapped !== undefined) return mapped;
  // Пользовательские точные имена (приоритет: memory раньше browser).
  if (rules.memory.exact.has(name)) return MEMORY_TOOL;
  if (rules.browser.exact.has(name)) return BROWSER_TOOL;
  // Работа с сессиями хоста (имена без mcp__-префикса) — станция агентов.
  if (name.endsWith("session") || name.endsWith("sessions")) {
    return { station: "agents", labelKey: "tool.agent" };
  }
  return OTHER_TOOL;
}

/** ISO-8601 UTC контракта или null: число трактуется как epoch-ms. */
export function normalizeTime(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    return Number.isFinite(value) ? new Date(value).toISOString() : null;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

/** Время колонки (epoch-ms) или null. */
export function normalizeEpochMs(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

/**
 * Непрозрачный ключ события внутри привязки: короткий SHA-256 от внутреннего
 * идентификатора. Сам ID (UUID) в DTO не входит — совпадает с подходом
 * epochForSessionId; leak-guard ловит UUID-паттерн в ключах.
 */
export function opaqueKey(prefix: string, internalId: string): string {
  const hex = createHash("sha256").update(internalId, "utf8").digest("hex");
  return `${prefix}-${hex.slice(0, 16)}`;
}
