import { toDbAccessError, type SchemaProjection } from "./readonly-db";

/**
 * Один снимок — несколько параметризованных SELECT в одной короткой
 * read-транзакции по проверенному session_id (план §6). Извлекаются только
 * разрешённые скаляры через json_extract (с защитой json_valid): тексты,
 * аргументы, output, целые объекты data/state/metadata не читаются и не
 * выходят наружу. Базовый маршрут: окно message по sequence, затем part по
 * message ID, tool_usage по (session_id, tool_call_id), кольцо — последний
 * успешный основной запрос.
 */

/** Размеры окна; coverage.eventsLimit снимка = eventsLimit. */
export const DEFAULT_LIMITS = {
  /** Окно последних сообщений сессии (фикстуры contract: eventsLimit 200). */
  messageWindow: 200,
  /** Бюджет частей одного окна (включая части одного большого сообщения). */
  partBudget: 800,
  /** Окно записей tool_usage сессии. */
  toolWindow: 200,
  /** Предел проверенных дочерних сессий одного снимка (глубина 1). */
  childLimit: 50,
} as const;

export type ReadLimits = typeof DEFAULT_LIMITS;

export type SessionScalars = {
  readonly taskType: string | null;
  readonly parentId: string | null;
  readonly timeCreated: number | null;
  readonly timeUpdated: number | null;
  readonly timeDeleted: number | null;
  readonly lastOutcome: string | null;
};

export type WindowMessage = {
  readonly id: string;
  readonly sequence: number | null;
  readonly timeCreated: number | null;
  readonly timeUpdated: number | null;
  readonly role: string | null;
  readonly synthetic: number | null;
  /**
   * `data.finish` последнего assistant-сообщения (0.3.11): null означает и «поля
   * нет», и «null» — сообщение ещё не закрыто (ход открыт).
   */
  readonly finish: string | null;
};

export type WindowPart = {
  readonly id: string;
  readonly messageId: string;
  readonly sequence: number | null;
  readonly timeCreated: number | null;
  readonly timeUpdated: number | null;
  readonly type: string | null;
  readonly callId: string | null;
  readonly toolName: string | null;
  readonly stateStatus: string | null;
  readonly stateStart: string | number | null;
  readonly stateEnd: string | number | null;
  readonly childSessionId: string | null;
  /**
   * Безопасные скаляры state.input (0.3.4): только description, путь к файлу,
   * host URL и имя skill. Команды, шаблоны, запросы, промпты, содержимое и
   * output не читаются вовсе.
   */
  readonly inputDescription: string | null;
  readonly inputFilePath: string | null;
  readonly inputUrl: string | null;
  readonly inputSkill: string | null;
};

export type ToolUsageRow = {
  readonly toolCallId: string;
  readonly toolName: string | null;
  readonly status: string | null;
  readonly approvalStatus: string | null;
  readonly startedAt: number | null;
  readonly completedAt: number | null;
  readonly durationMs: number | null;
  readonly cancelledByUser: number | null;
};

export type RingCandidate = {
  readonly inputTokens: number | null;
  /** model_id той же строки — только для подписи центра и окна контекста. */
  readonly modelId: string | null;
};

/** Последняя незавершённая строка model_usage сессии (признак запроса в полёте). */
export type OpenModelUsage = {
  readonly status: string | null;
  readonly startedAt: number | null;
  /** Момент первого токена: отличает генерацию от очереди/до-первого-токена. */
  readonly firstTokenAt: number | null;
  /** model_id открытой строки: приоритетный источник имени работающей модели. */
  readonly modelId: string | null;
};

/**
 * Последняя строка turn_usage сессии (0.3.7): признак хода целиком. Приоритет
 * выше model_usage: статус хода и тайминги первого токена здесь полнее.
 */
export type ModelTurnUsage = {
  readonly status: string | null;
  readonly startedAt: number | null;
  readonly firstModelStartAt: number | null;
  /**
   * false — колонки `first_model_start_at` нет в схеме: тогда NULL означает
   * «неизвестно», а не «очередь». Провайдер в этом случае не отличает очередь
   * от thinking и выбирает безопасный вариант (открытый running-ход = работа).
   */
  readonly firstModelStartAtKnown: boolean;
  readonly firstTokenAt: number | null;
  readonly completedAt: number | null;
};

/**
 * Единственный query_source, который считается работой модели (0.3.7). Служебные
 * источники (compact, session_title, goal_summary_title,
 * target_completion_verification и прочие) не считаются работой и не должны
 * вытеснять настоящий открытый запрос. Правило едино для кольца и для признака
 * «модель работает».
 */
const MODEL_WORK_QUERY_SOURCE = "main_turn";

/** Строка ребёнка, прочитанная из session, до определения живости runtime. */
type ChildSessionDraft = {
  readonly id: string;
  readonly taskType: string | null;
  readonly lastOutcome: string | null;
  readonly timeCreated: number | null;
  readonly timeUpdated: number | null;
  /**
   * Заголовок дочерней сессии (0.3.8) — единственный доступный источник имени
   * задачи: у ребёнка нет ни собственных частей в окне, ни чужого
   * `state.input.description` для большинства строк. Это скаляр строки
   * `session`; `message.data`/`part.data` по-прежнему не читаются вовсе.
   * У реальных детей заголовок — первая строка ввода (`title_source` =
   * `first_input`), то есть в ленту попадает начало задания, обрезанное
   * `cleanDetail` до 120 символов, а не задание целиком. NULL/пусто —
   * подписи нет (остаётся запасная «Агент»).
   */
  readonly title: string | null;
  /**
   * Имя задачи из родительского вызова Agent (0.3.9) — `state.input.description`
   * части с `metadata.childSessionId` = id ребёнка. Это короткая подпись, которую
   * задаёт вызывающая сторона (например, «Map plan42 diff: db/tools/digest»).
   * У реальных детей `session.title` — начало промпта (`title_source` =
   * `first_input`), поэтому для имени задачи он не годится. Подпись берётся из
   * частей окна сообщений; если вызов вне окна — null, и остаётся запасной
   * заголовок `title`. Читается только скалярное поле description; `part.data`
   * целиком не разбирается.
   */
  readonly description: string | null;
};

export type ChildSessionRow = ChildSessionDraft & {
  /**
   * Живость runtime на момент снимка (0.3.6): строка есть в
   * session_runtime_presence. Перезапуск не очищает last_outcome, поэтому
   * присутствие отличает «снова работает» от «завершился с исходом».
   * Без необязательной таблицы — false.
   */
  readonly runtimeAlive: boolean;
  /**
   * Последняя персистентная активность самой дочерней сессии (0.3.6): максимум
   * по message/part/tool_usage. Агрекат без содержимого; null — строк нет.
   */
  readonly lastActivityAt: number | null;
  /**
   * Момент завершения последнего хода ребёнка (0.3.7): MAX(turn_usage.completed_at).
   * message/part трогают session.time_updated, поэтому время исхода нельзя
   * восстановить из него — turn_usage даёт точку завершения последнего хода,
   * относительно которой «активность новее исхода» отличает перезапуск.
   * Без таблицы/колонки — null.
   */
  readonly lastTurnCompletedAt: number | null;
};

export type SessionWindowData = {
  /** Строка сессии; null — в этой БД сессии нет («ожидание сохранения»). */
  readonly session: SessionScalars | null;
  readonly messages: readonly WindowMessage[];
  readonly parts: readonly WindowPart[];
  readonly toolUsage: readonly ToolUsageRow[];
  readonly ringCandidate: RingCandidate | null;
  /** Последняя строка turn_usage сессии (приоритетный признак хода). */
  readonly modelTurn: ModelTurnUsage | null;
  /** Последняя незавершённая строка model_usage (completed_at IS NULL). */
  readonly openModelUsage: OpenModelUsage | null;
  /** Свежесть последнего assistant-сообщения и его частей (epoch-ms). */
  readonly assistantUpdatedAt: number | null;
  readonly children: readonly ChildSessionRow[];
};

type Row = Record<string, unknown>;

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function columnExprs(optional: SchemaProjection["optional"]): [string, string] {
  return [
    optional["session.time_deleted"] ? "time_deleted" : "NULL",
    optional["session.last_outcome"] ? "last_outcome" : "NULL",
  ];
}

/**
 * Точечная принадлежность (0.3.4): найдена ли сессия в этой БД. Только чтение,
 * одна строка; ошибка SQLite транслируется в деградацию. Отличается от чтения
 * окна тем, что не читает сообщения, части и вызовы: нужно лишь доказательство
 * для авто-выбора кандиата.
 */
export function sessionExists(db: import("node:sqlite").DatabaseSync, sessionId: string): boolean {
  try {
    const row = db.prepare("SELECT 1 FROM session WHERE id = ? LIMIT 1").get(sessionId);
    return row !== undefined;
  } catch (error) {
    throw toDbAccessError(error);
  }
}

/**
 * Читает окно данных сессии. Все запросы параметризованы; идентификатор
 * сессии не попадает в текст SQL. Ошибка SQLite транслируется в деградацию.
 */
export function readSessionData(
  db: import("node:sqlite").DatabaseSync,
  sessionId: string,
  ownToolNames: readonly string[],
  optional: SchemaProjection["optional"],
  limits: ReadLimits = DEFAULT_LIMITS,
): SessionWindowData {
  try {
    db.exec("BEGIN DEFERRED");
  } catch (error) {
    throw toDbAccessError(error);
  }

  try {
    // 1. Принадлежность: строка сессии этой БД (удалённые не считаются).
    const [deletedExpr, outcomeExpr] = columnExprs(optional);
    const deletedFilter = optional["session.time_deleted"] ? " AND time_deleted IS NULL" : "";
    const sessionRow = db
      .prepare(
        `SELECT task_type, parent_id, time_created, time_updated, ${deletedExpr} AS time_deleted, ${outcomeExpr} AS last_outcome
         FROM session WHERE id = ?${deletedFilter}`,
      )
      .get(sessionId) as Row | undefined;
    const session: SessionScalars | null = sessionRow
      ? {
          taskType: asString(sessionRow["task_type"]),
          parentId: asString(sessionRow["parent_id"]),
          timeCreated: asNumber(sessionRow["time_created"]),
          timeUpdated: asNumber(sessionRow["time_updated"]),
          timeDeleted: asNumber(sessionRow["time_deleted"]),
          lastOutcome: asString(sessionRow["last_outcome"]),
        }
      : null;

    // 2. Окно последних сообщений по (sequence, time_created, id) — DESC.
    const messages = (
      db
        .prepare(
          `SELECT id, sequence, time_created, time_updated,
                  CASE WHEN json_valid(data) = 1 THEN json_extract(data, '$.role') END AS role,
                  CASE WHEN json_valid(data) = 1 THEN json_extract(data, '$.synthetic') END AS synthetic,
                  CASE WHEN json_valid(data) = 1 THEN json_extract(data, '$.finish') END AS finish
           FROM message WHERE session_id = ?
           ORDER BY sequence DESC, time_created DESC, id DESC LIMIT ?`,
        )
        .all(sessionId, limits.messageWindow) as Row[]
    ).map((row) => ({
      id: String(row["id"] ?? ""),
      sequence: asNumber(row["sequence"]),
      timeCreated: asNumber(row["time_created"]),
      timeUpdated: asNumber(row["time_updated"]),
      role: asString(row["role"]),
      synthetic: asNumber(row["synthetic"]),
      finish: asString(row["finish"]),
    }));

    // 3. Части только сообщений окна, курсором по индексу части.
    const parts: WindowPart[] = [];
    if (messages.length > 0) {
      const ids = messages.map((message) => message.id);
      const placeholders = ids.map(() => "?").join(",");
      const partRows = db
        .prepare(
          `SELECT id, message_id, sequence, time_created, time_updated,
                  CASE WHEN json_valid(data) = 1 THEN json_extract(data, '$.type') END AS type,
                  CASE WHEN json_valid(data) = 1 THEN json_extract(data, '$.callID') END AS call_id,
                  CASE WHEN json_valid(data) = 1 THEN json_extract(data, '$.tool') END AS tool_name,
                  CASE WHEN json_valid(data) = 1 THEN json_extract(data, '$.state.status') END AS state_status,
                  CASE WHEN json_valid(data) = 1 THEN json_extract(data, '$.state.time.start') END AS state_start,
                  CASE WHEN json_valid(data) = 1 THEN json_extract(data, '$.state.time.end') END AS state_end,
                  CASE WHEN json_valid(data) = 1 THEN json_extract(data, '$.metadata.childSessionId') END AS child_session_id,
                  CASE WHEN json_valid(data) = 1 THEN json_extract(data, '$.state.input.description') END AS input_description,
                  CASE WHEN json_valid(data) = 1 THEN COALESCE(json_extract(data, '$.state.input.file_path'), json_extract(data, '$.state.input.path'), json_extract(data, '$.state.input.filePath')) END AS input_file_path,
                  CASE WHEN json_valid(data) = 1 THEN json_extract(data, '$.state.input.url') END AS input_url,
                  CASE WHEN json_valid(data) = 1 AND json_extract(data, '$.tool') = 'Skill' THEN COALESCE(json_extract(data, '$.state.input.skill'), json_extract(data, '$.state.input.name')) END AS input_skill
           FROM part WHERE session_id = ? AND message_id IN (${placeholders})
           ORDER BY message_id, sequence LIMIT ?`,
        )
        .all(sessionId, ...ids, limits.partBudget) as Row[];
      for (const row of partRows) {
        parts.push({
          id: String(row["id"] ?? ""),
          messageId: String(row["message_id"] ?? ""),
          sequence: asNumber(row["sequence"]),
          timeCreated: asNumber(row["time_created"]),
          timeUpdated: asNumber(row["time_updated"]),
          type: asString(row["type"]),
          callId: asString(row["call_id"]),
          toolName: asString(row["tool_name"]),
          stateStatus: asString(row["state_status"]),
          stateStart: (row["state_start"] as string | number | null) ?? null,
          stateEnd: (row["state_end"] as string | number | null) ?? null,
          childSessionId: asString(row["child_session_id"]),
          inputDescription: asString(row["input_description"]),
          inputFilePath: asString(row["input_file_path"]),
          inputUrl: asString(row["input_url"]),
          inputSkill: asString(row["input_skill"]),
        });
      }
    }

    // 4. Вызовы сессии; собственная служебная активность плагина исключается
    //    на уровне запроса (план §6: она не отображается и не двигает ревизию).
    //    NULL-имя не отбрасывается: NOT IN с NULL исключил бы строку целиком.
    const toolRows = db
      .prepare(
        `SELECT tool_call_id, tool_name, status,
                ${optional["tool_usage.approval_status"] ? "approval_status" : "NULL"} AS approval_status,
                started_at,
                ${optional["tool_usage.completed_at"] ? "completed_at" : "NULL"} AS completed_at,
                ${optional["tool_usage.duration_ms"] ? "duration_ms" : "NULL"} AS duration_ms,
                ${optional["tool_usage.cancelled_by_user"] ? "cancelled_by_user" : "NULL"} AS cancelled_by_user
         FROM tool_usage
         WHERE session_id = ?
           AND (tool_name IS NULL OR tool_name NOT IN (${ownToolNames.map(() => "?").join(",")}))
         ORDER BY started_at DESC, tool_call_id DESC LIMIT ?`,
      )
      .all(sessionId, ...ownToolNames, limits.toolWindow) as Row[];
    const toolUsage: ToolUsageRow[] = toolRows.map((row) => ({
      toolCallId: String(row["tool_call_id"] ?? ""),
      toolName: asString(row["tool_name"]),
      status: asString(row["status"]),
      approvalStatus: asString(row["approval_status"]),
      startedAt: asNumber(row["started_at"]),
      completedAt: asNumber(row["completed_at"]),
      durationMs: asNumber(row["duration_ms"]),
      cancelledByUser: asNumber(row["cancelled_by_user"]),
    }));

    // 5. Кольцо — необязательное: последний завершённый основной запрос.
    //    Читаются input_tokens и model_id (только для подписи центра и окна
    //    контекста); provider_id/mode не читаются. Guard требует все колонки,
    //    используемые SQL (query_source/status/started_at/input_tokens); без
    //    любой из них кандидат пропускается, а снимок не ломается. model_id —
    //    необязателен.
    let ringCandidate: RingCandidate | null = null;
    if (
      optional["model_usage.session_id"] &&
      optional["model_usage.query_source"] &&
      optional["model_usage.status"] &&
      optional["model_usage.started_at"] &&
      optional["model_usage.input_tokens"]
    ) {
      const modelExpr = optional["model_usage.model_id"] ? "model_id" : "NULL";
      const ringRow = db
        .prepare(
          `SELECT input_tokens, ${modelExpr} AS model_id
           FROM model_usage
           WHERE session_id = ? AND query_source = ? AND status = 'completed'
           ORDER BY started_at DESC LIMIT 1`,
        )
        .get(sessionId, MODEL_WORK_QUERY_SOURCE) as Row | undefined;
      if (ringRow) {
        ringCandidate = {
          inputTokens: asNumber(ringRow["input_tokens"]),
          modelId: asString(ringRow["model_id"]),
        };
      }
    }

    // 6. Признаки работы модели (только перечисленные скаляры). Приоритет
    //    источников: turn_usage (ход целиком) → model_usage (запрос) → свежесть
    //    assistant/частей. Тексты, идентификаторы и содержимое data не читаются.
    //    6a. turn_usage: последний ход сессии. Таблица и обязательные колонки
    //        необязательны; first_model_start_at/first_token_at/completed_at
    //        при отсутствии читаются как NULL (признак деградирует, снимок нет).
    let modelTurn: ModelTurnUsage | null = null;
    if (
      optional["turn_usage.session_id"] &&
      optional["turn_usage.status"] &&
      optional["turn_usage.started_at"]
    ) {
      const firstModelStartExpr = optional["turn_usage.first_model_start_at"]
        ? "first_model_start_at"
        : "NULL";
      const firstTokenExpr = optional["turn_usage.first_token_at"] ? "first_token_at" : "NULL";
      const completedExpr = optional["turn_usage.completed_at"] ? "completed_at" : "NULL";
      const turnRow = db
        .prepare(
          `SELECT status, started_at,
                  ${firstModelStartExpr} AS first_model_start_at,
                  ${firstTokenExpr} AS first_token_at,
                  ${completedExpr} AS completed_at
           FROM turn_usage WHERE session_id = ?
           ORDER BY started_at DESC LIMIT 1`,
        )
        .get(sessionId) as Row | undefined;
      if (turnRow !== undefined) {
        modelTurn = {
          status: asString(turnRow["status"]),
          startedAt: asNumber(turnRow["started_at"]),
          firstModelStartAt: asNumber(turnRow["first_model_start_at"]),
          firstModelStartAtKnown: optional["turn_usage.first_model_start_at"],
          firstTokenAt: asNumber(turnRow["first_token_at"]),
          completedAt: asNumber(turnRow["completed_at"]),
        };
      }
    }

    // 6b. model_usage: последняя незавершённая строка запроса.
    let openModelUsage: OpenModelUsage | null = null;
    if (
      optional["model_usage.session_id"] &&
      optional["model_usage.status"] &&
      optional["model_usage.started_at"] &&
      optional["model_usage.completed_at"]
    ) {
      const modelExpr = optional["model_usage.model_id"] ? "model_id" : "NULL";
      const firstTokenExpr = optional["model_usage.first_token_at"] ? "first_token_at" : "NULL";
      // Служебные источники (session_title, compact и новые) не считаются
      // работой модели: при наличии колонки отсекаем единственный рабочий
      // query_source в SQL до сортировки и LIMIT 1, чтобы более свежий
      // служебный запрос не вытеснил настоящий открытый. Без колонки — прежняя
      // эвристика выбора.
      const sourceFilter = optional["model_usage.query_source"] ? " AND query_source = ?" : "";
      const params: import("node:sqlite").SQLInputValue[] = [sessionId];
      if (optional["model_usage.query_source"]) params.push(MODEL_WORK_QUERY_SOURCE);
      const openRow = db
        .prepare(
          `SELECT status, started_at, ${firstTokenExpr} AS first_token_at, ${modelExpr} AS model_id
           FROM model_usage
           WHERE session_id = ? AND completed_at IS NULL${sourceFilter}
           ORDER BY started_at DESC LIMIT 1`,
        )
        .get(...params) as Row | undefined;
      if (openRow !== undefined) {
        openModelUsage = {
          status: asString(openRow["status"]),
          startedAt: asNumber(openRow["started_at"]),
          firstTokenAt: asNumber(openRow["first_token_at"]),
          modelId: asString(openRow["model_id"]),
        };
      }
    }

    let assistantUpdatedAt: number | null = null;
    const lastAssistant = messages.find((message) => message.role === "assistant");
    if (lastAssistant !== undefined) {
      let newest = lastAssistant.timeUpdated;
      for (const part of parts) {
        if (part.messageId !== lastAssistant.id) continue;
        if (part.timeUpdated !== null && (newest === null || part.timeUpdated > newest)) {
          newest = part.timeUpdated;
        }
      }
      assistantUpdatedAt = newest;
    }

    // 7. Дети — по parent_id (0.3.4): строки session с parent_id этой сессии и
    //    task_type 'subagent_child'. Точная связь metadata.childSessionId из частей
    //    окна только дополняет тот же список; дедупликация по id. Глубина 1.
    // 0.3.9: имена задач детей — из родительских вызовов Agent
    // (`state.input.description` + `metadata.childSessionId`). Части окна уже
    // прочитаны; берём первую непустую подпись на ребёнка.
    const childDescriptionById = new Map<string, string>();
    for (const part of parts) {
      if (part.childSessionId === null || part.inputDescription === null) continue;
      if (part.inputDescription.length === 0) continue;
      if (!childDescriptionById.has(part.childSessionId)) {
        childDescriptionById.set(part.childSessionId, part.inputDescription);
      }
    }
    const childById = new Map<string, ChildSessionDraft>();
    const pushChild = (row: Row): void => {
      const id = String(row["id"] ?? "");
      if (id.length === 0 || childById.has(id)) return;
      childById.set(id, {
        id,
        taskType: asString(row["task_type"]),
        lastOutcome: asString(row["last_outcome"]),
        timeCreated: asNumber(row["time_created"]),
        timeUpdated: asNumber(row["time_updated"]),
        title: asString(row["title"]),
        description: childDescriptionById.get(id) ?? null,
      });
    };
    const childRows = db
      .prepare(
        `SELECT id, task_type, ${outcomeExpr} AS last_outcome, time_created, time_updated, title
         FROM session WHERE parent_id = ? AND task_type = 'subagent_child'${deletedFilter}
         ORDER BY time_created DESC LIMIT ?`,
      )
      .all(sessionId, limits.childLimit) as Row[];
    for (const row of childRows) pushChild(row);
    const childIds = [...new Set(parts.map((part) => part.childSessionId).filter((id) => id !== null))];
    if (childIds.length > 0) {
      const placeholders = childIds.map(() => "?").join(",");
      const linkedRows = db
        .prepare(
          `SELECT id, task_type, ${outcomeExpr} AS last_outcome, time_created, time_updated, title
           FROM session WHERE parent_id = ? AND id IN (${placeholders})${deletedFilter}`,
        )
        .all(sessionId, ...childIds) as Row[];
      for (const row of linkedRows) pushChild(row);
    }
    // 8. Живость runtime детей (0.3.6): session_runtime_presence — строка есть,
    //    пока runtime сессии зарегистрирован (хост удаляет её при освобождении).
    //    Перезапуск не очищает last_outcome, поэтому присутствие отличает
    //    «снова работает» от «завершился с исходом». Таблица необязательна:
    //    без неё поведение прежнее (все дети false).
    const liveChildIds = new Set<string>();
    const childIdsForPresence = [...childById.keys()];
    if (optional["session_runtime_presence.session_id"] && childIdsForPresence.length > 0) {
      const presenceRows = db
        .prepare(
          `SELECT session_id FROM session_runtime_presence WHERE session_id IN (${childIdsForPresence.map(() => "?").join(",")})`,
        )
        .all(...childIdsForPresence) as Row[];
      for (const row of presenceRows) {
        const id = asString(row["session_id"]);
        if (id !== null) liveChildIds.add(id);
      }
    }
    // 9. Персистентная активность самих детей (0.3.6): последние message/part/
    //    tool_usage по session_id. Перезапуск не меняет session-строку, но
    //    возобновлённая сессия пишет новые строки; строка новее terminal-записи
    //    (time_updated) отличает «снова работает» от «завершился с исходом».
    //    Читаются только session_id и агрегат времени, без содержимого.
    const childActivity = new Map<string, number>();
    if (childIdsForPresence.length > 0) {
      const placeholders = childIdsForPresence.map(() => "?").join(",");
      const activitySql: readonly string[] = [
        `SELECT session_id, MAX(time_created) AS last_at FROM message WHERE session_id IN (${placeholders}) GROUP BY session_id`,
        `SELECT session_id, MAX(time_created) AS last_at FROM part WHERE session_id IN (${placeholders}) GROUP BY session_id`,
        `SELECT session_id, MAX(${optional["tool_usage.completed_at"] ? "COALESCE(completed_at, started_at)" : "started_at"}) AS last_at FROM tool_usage WHERE session_id IN (${placeholders}) GROUP BY session_id`,
      ];
      for (const sql of activitySql) {
        for (const row of db.prepare(sql).all(...childIdsForPresence) as Row[]) {
          const id = asString(row["session_id"]);
          const at = asNumber(row["last_at"]);
          if (id === null || at === null) continue;
          childActivity.set(id, Math.max(childActivity.get(id) ?? 0, at));
        }
      }
    }
    // 10. Момент завершения последнего хода детей (0.3.7): turn_usage. Нужен,
    //     потому что message/part обновляют session.time_updated (host делает
    //     update session set time_updated = max(time_updated, время строки)), и
    //     время терминального исхода из session уже не восстановить.
    const childTurnEnd = new Map<string, number>();
    if (
      optional["turn_usage.session_id"] &&
      optional["turn_usage.completed_at"] &&
      childIdsForPresence.length > 0
    ) {
      const placeholders = childIdsForPresence.map(() => "?").join(",");
      const turnRows = db
        .prepare(
          `SELECT session_id, MAX(completed_at) AS completed_at
           FROM turn_usage WHERE session_id IN (${placeholders}) AND completed_at IS NOT NULL
           GROUP BY session_id`,
        )
        .all(...childIdsForPresence) as Row[];
      for (const row of turnRows) {
        const id = asString(row["session_id"]);
        const at = asNumber(row["completed_at"]);
        if (id === null || at === null) continue;
        childTurnEnd.set(id, at);
      }
    }
    const children = [...childById.values()]
      .sort((a, b) => (b.timeCreated ?? 0) - (a.timeCreated ?? 0))
      .slice(0, limits.childLimit)
      .map((child) => ({
        ...child,
        runtimeAlive: liveChildIds.has(child.id),
        lastActivityAt: childActivity.get(child.id) ?? null,
        lastTurnCompletedAt: childTurnEnd.get(child.id) ?? null,
      }));

    db.exec("COMMIT");
    return {
      session,
      messages,
      parts,
      toolUsage,
      ringCandidate,
      modelTurn,
      openModelUsage,
      assistantUpdatedAt,
      children,
    };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Транзакция могла не открыться — повторы безопасны.
    }
    throw toDbAccessError(error);
  }
}
