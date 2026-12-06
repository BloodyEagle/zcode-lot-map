import { statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

/**
 * Read-only открытие СУЩЕСТВУЮЩЕЙ БД нужного профиля и проверка обязательной
 * проекции (план §6). Никаких миграций, индексов, checkpoint, PRAGMA-записей
 * и `immutable` на живом WAL. Ошибка — короткий код без пути и SQL.
 *
 * Коды ошибок SQLite сняты с рантайма Node 24 (node:sqlite, SQLite 3.54):
 * errcode 5 = SQLITE_BUSY, 6 = SQLITE_LOCKED, 14 = SQLITE_CANTOPEN
 * (включая «WAL без доступных -wal/-shm в каталоге без прав на запись»).
 */

/** Код деградации источника данных — совпадает с DegradationCode контракта. */
export type DbFailureCode = "db-unavailable" | "db-busy" | "schema-unsupported" | "read-failed";

/** Ошибка доступа к БД с коротким кодом; деталей пути и SQL не содержит. */
export class DbAccessError extends Error {
  readonly code: DbFailureCode;

  constructor(code: DbFailureCode, short: string) {
    super(short);
    this.name = "DbAccessError";
    this.code = code;
  }
}

/**
 * Верхняя граница ожидания блокировки внутри одного запроса. При SQLITE_BUSY
 * провайдер делает ограниченное число повторов с паузой и затем отдаёт
 * деградацию db-busy; бесконечного ожидания нет (план §6).
 */
export const BUSY_TIMEOUT_MS = 200;

/**
 * Обязательная проекция: без этих таблиц/колонок история не читается.
 * Колонки сняты с реальной схемы 4.0.0 (PRAGMA, профиль этапа 2, schema v176);
 * проекция — минимально необходимая, не полный список колонок схемы.
 */
const REQUIRED_TABLES: Readonly<Record<string, readonly string[]>> = {
  session: ["id", "task_type", "parent_id", "time_created", "time_updated"],
  message: ["id", "session_id", "sequence", "time_created", "time_updated", "data"],
  part: ["id", "message_id", "session_id", "sequence", "time_created", "time_updated", "data"],
  tool_usage: ["id", "session_id", "tool_call_id", "tool_name", "status", "started_at"],
};

/**
 * Необязательная проекция: отсутствие отключает только конкретную метрику
 * (кольцо контекста, статус прав, фильтр удалённых сессий), не всю историю.
 */
const OPTIONAL_TABLES: Readonly<Record<string, readonly string[]>> = {
  session: ["time_deleted", "last_outcome"],
  // Живость runtime сессии (0.3.6-агенты): перезапуск не очищает last_outcome,
  // поэтому терминальный исход — только «последний исход», а не текущее
  // состояние. Строка присутствия — признак «runtime жив сейчас». owner_id не
  // читается (содержит внутренний UUID).
  session_runtime_presence: ["session_id"],
  tool_usage: ["approval_status", "completed_at", "duration_ms", "cancelled_by_user"],
  model_usage: [
    "session_id",
    "query_source",
    "status",
    "started_at",
    "first_token_at",
    "completed_at",
    "input_tokens",
    "provider_id",
    "model_id",
    "mode",
  ],
  // Ход целиком (0.3.7): статус и тайминги первого токена. Таблица
  // необязательна: без неё берётся model_usage, без обеих — только свежесть
  // assistant/частей. Служебные query_source не читаются: работа модели —
  // только main_turn (единый фильтр задан в read-session.ts).
  turn_usage: [
    "session_id",
    "status",
    "started_at",
    "first_model_start_at",
    "first_token_at",
    "completed_at",
  ],
};

export type SchemaProjection = {
  /** Все обязательные таблицы/колонки присутствуют. */
  readonly ok: boolean;
  /** Отсутствующие обязательные элементы в виде "таблица" или "таблица.колонка". */
  readonly missingRequired: readonly string[];
  /** Какие необязательные возможности доступны. */
  readonly optional: Readonly<Record<string, boolean>>;
};

function isSqliteError(error: unknown): error is { errcode?: unknown; message?: unknown } {
  return typeof error === "object" && error !== null && "errcode" in error;
}

function mapOpenError(error: unknown): DbAccessError {
  if (isSqliteError(error)) {
    const errcode = typeof error.errcode === "number" ? error.errcode : -1;
    if (errcode === 5 || errcode === 6) {
      return new DbAccessError("db-busy", "db-busy-open");
    }
  }
  // Нет файла, нет прав, недоступные WAL/SHM (CANTOPEN), повреждение —
  // всё это «источник недоступен»; права и содержимое не изменяются.
  return new DbAccessError("db-unavailable", "db-open-failed");
}

function mapQueryError(error: unknown): DbAccessError {
  if (isSqliteError(error)) {
    const errcode = typeof error.errcode === "number" ? error.errcode : -1;
    if (errcode === 5 || errcode === 6) {
      return new DbAccessError("db-busy", "db-busy-read");
    }
    if (errcode === 8) {
      return new DbAccessError("read-failed", "db-readonly-violation");
    }
  }
  return new DbAccessError("read-failed", "db-read-failed");
}

/**
 * Читает фактическую схему (sqlite_master + PRAGMA table_info) и сверяет
 * проекцию. Только чтение: индексы не создаются, схема не меняется.
 */
export function checkSchemaProjection(db: DatabaseSync): SchemaProjection {
  const tableColumns = new Map<string, Set<string>>();
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    for (const row of tables) {
      const name = (row as Record<string, unknown>)["name"];
      if (typeof name !== "string") continue;
      const columns = new Set<string>();
      for (const col of db.prepare(`PRAGMA table_info("${name.replace(/"/g, '""')}")`).all()) {
        const colName = (col as Record<string, unknown>)["name"];
        if (typeof colName === "string") columns.add(colName);
      }
      tableColumns.set(name, columns);
    }
  } catch (error) {
    throw mapQueryError(error);
  }

  const missingRequired: string[] = [];
  for (const [table, columns] of Object.entries(REQUIRED_TABLES)) {
    const presentColumns = tableColumns.get(table);
    if (presentColumns === undefined) {
      missingRequired.push(table);
      continue;
    }
    for (const column of columns) {
      if (!presentColumns.has(column)) missingRequired.push(`${table}.${column}`);
    }
  }

  const optional: Record<string, boolean> = {};
  for (const [table, columns] of Object.entries(OPTIONAL_TABLES)) {
    const presentColumns = tableColumns.get(table);
    for (const column of columns) {
      optional[`${table}.${column}`] = presentColumns?.has(column) ?? false;
    }
  }

  return { ok: missingRequired.length === 0, missingRequired, optional };
}

/** Проверка наличия JSON-функций SQLite (нужны для проекции part/message). */
function checkJsonFunctions(db: DatabaseSync): void {
  try {
    const row = db.prepare("SELECT json_extract('{}','$.probe') AS value").get();
    if (!row || (row as Record<string, unknown>)["value"] !== null) {
      throw new DbAccessError("schema-unsupported", "json1-unexpected-result");
    }
  } catch (error) {
    if (error instanceof DbAccessError) throw error;
    // Занято (BUSY при открытии под чужой блокировкой) — не путать со схемой.
    if (isSqliteError(error) && (error.errcode === 5 || error.errcode === 6)) {
      throw new DbAccessError("db-busy", "db-busy-open");
    }
    throw new DbAccessError("schema-unsupported", "json1-missing");
  }
}

/**
 * Открывает существующую БД только для чтения. Файл не создаётся; при
 * отсутствии, недоступности sidecar WAL или отказе прав — явная деградация.
 */
export function openReadonlyDb(path: string): DatabaseSync {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) {
      throw new DbAccessError("db-unavailable", "db-not-a-file");
    }
  } catch (error) {
    if (error instanceof DbAccessError) throw error;
    throw new DbAccessError("db-unavailable", "db-missing");
  }

  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, {
      readOnly: true,
      allowExtension: false,
      enableForeignKeyConstraints: false,
      timeout: BUSY_TIMEOUT_MS,
    });
  } catch (error) {
    throw mapOpenError(error);
  }

  try {
    checkJsonFunctions(db);
    const projection = checkSchemaProjection(db);
    if (!projection.ok) {
      throw new DbAccessError("schema-unsupported", "projection-incompatible");
    }
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/** Оборачивает ошибку запроса в типизированную деградацию. */
export function toDbAccessError(error: unknown): DbAccessError {
  if (error instanceof DbAccessError) return error;
  return mapQueryError(error);
}
