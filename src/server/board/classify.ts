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
  askuserquestion: { station: "you", labelKey: "station.you" },
  webfetch: { station: "network", labelKey: "tool.web-fetch" },
  websearch: { station: "network", labelKey: "tool.web-search" },
  memory: { station: "memory", labelKey: "tool.memory" },
  skill: { station: "skills", labelKey: "tool.skill" },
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
  { prefix: "mcp__megamemory__", station: "memory", labelKey: "tool.memory" },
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

/**
 * Правила станции «Память» из настройки memoryTools (0.3.6, §6). Значение —
 * CSV имён/MCP-серверов без `mcp__`. Семантика аддитивна к вшитым `memory` и
 * `mcp__megamemory__`; неизвестные/пустые имена молча игнорируются; имя, уже
 * занятое другой станцией (например, `read` → files), пропускается и не
 * перекрывает вшитое правило.
 */
export interface MemoryToolRules {
  /** Точные имена (без учёта регистра) → станция «Память». */
  readonly exact: ReadonlySet<string>;
  /** Префиксы `mcp__<имя>__` → станция «Память». */
  readonly prefixes: ReadonlySet<string>;
}

const MEMORY_TOOL_NAME = /^[a-z0-9][a-z0-9_.:-]*$/;

export function resolveMemoryToolRules(env: NodeJS.ProcessEnv = process.env): MemoryToolRules {
  const exact = new Set<string>();
  const prefixes = new Set<string>();
  const raw = env["ZCODE_LOT_MAP_MEMORY_TOOLS"];
  if (typeof raw !== "string" || raw.trim().length === 0) return { exact, prefixes };
  for (const part of raw.split(",")) {
    const name = part.trim().toLowerCase();
    if (!MEMORY_TOOL_NAME.test(name)) continue;
    const prefix = `mcp__${name}__`;
    const builtin = BUILTIN_TOOL_MAP[name];
    const existingPrefix = MCP_PREFIX_MAP.find((rule) => rule.prefix === prefix);
    // Конфликт с вшитым правилом другой станции: имя пропускается целиком.
    if (builtin !== undefined && builtin.station !== "memory") continue;
    if (existingPrefix !== undefined && existingPrefix.station !== "memory") continue;
    // Суффикс session/sessions — вшитое правило станции agents.
    if (builtin === undefined && (name.endsWith("session") || name.endsWith("sessions"))) continue;
    if (builtin === undefined) exact.add(name);
    if (existingPrefix === undefined) prefixes.add(prefix);
  }
  return { exact, prefixes };
}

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
  memoryRules: MemoryToolRules = { exact: new Set(), prefixes: new Set() },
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
    // 0.3.6: пользовательские MCP-префиксы станции «Память».
    for (const prefix of memoryRules.prefixes) {
      if (name.startsWith(prefix)) return MEMORY_TOOL;
    }
    return OTHER_TOOL;
  }
  const mapped = BUILTIN_TOOL_MAP[name];
  if (mapped !== undefined) return mapped;
  // 0.3.6: пользовательские точные имена станции «Память».
  if (memoryRules.exact.has(name)) return MEMORY_TOOL;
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
