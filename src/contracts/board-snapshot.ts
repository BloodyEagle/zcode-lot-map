import { z } from "zod";

/**
 * Канонический порядок станций. Снимок обязан содержать ровно этот набор
 * в этом порядке (см. contract.lock.json → stationOrder).
 */
export const STATION_ORDER = [
  "you",
  "model",
  "shell",
  "files",
  "browser",
  "network",
  "memory",
  "skills",
  "agents",
  "other",
] as const;

export type StationId = (typeof STATION_ORDER)[number];

/** Статус станции: без доказательства окончания активность не помечается как running. */
export type StationStatus = "idle" | "active" | "attention" | "unknown";

/** Режим привязки снимка. */
export type SnapshotMode = "current" | "selected" | "unbound";

/** Доступность данных. */
export type SnapshotAvailability = "ok" | "busy" | "unavailable" | "stale";

/** Статус привязки: успех, ожидание сохранения чата, доказанный отказ. */
export type BindStatusCode = "ok" | "waiting" | "failed";

/** Коды доказанных причин отказа привязки (короткие, без путей и деталей). */
export type BindFailReason =
  | "no-call-metadata"
  | "conflicting-metadata"
  | "invalid-metadata-type"
  | "unsupported-host"
  | "not-local"
  | "ownership-unproven"
  | "profile-unavailable";

/** Код деградации снимка. */
export type DegradationCode =
  | "db-busy"
  | "db-unavailable"
  | "schema-unsupported"
  | "read-failed";

export type EventKind = "userMessage" | "modelTurn" | "toolCall" | "childSession";

/**
 * Статус события. Права (denied) и инструментальная ошибка (error) —
 * разные состояния; нет данных — unknown, а не ноль.
 */
export type EventStatus = "running" | "done" | "error" | "denied" | "partial" | "unknown";

/**
 * Закрытый перечень фиксированных подписей UI.
 * station.* — подпись станции; tool.* — белый список известных инструментов.
 * Неизвестное имя инструмента не превращается в подпись: станция other.
 */
export const LABEL_KEYS = [
  "station.you",
  "station.model",
  "station.shell",
  "station.files",
  "station.browser",
  "station.network",
  "station.memory",
  "station.skills",
  "station.agents",
  "station.other",
  "tool.bash",
  "tool.file-read",
  "tool.file-write",
  "tool.file-edit",
  "tool.file-search",
  "tool.agent",
  "tool.web-fetch",
  "tool.web-search",
  "tool.memory",
  "tool.skill",
] as const;

export type LabelKey = (typeof LABEL_KEYS)[number];

const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
/** Непрозрачный ключ события: ограниченный алфавит, внутренние UUID не входят. */
const OPAQUE_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
const EPOCH_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

/** Верхняя граница окна событий одного снимка (см. contract.lock.json → limits). */
export const MAX_EVENTS_PER_SNAPSHOT = 500;

const timeOrNull = z.string().regex(ISO_UTC_PATTERN, "time must be ISO-8601 UTC (...Z)").nullable();

const EventSchema = z
  .strictObject({
    /** Непрозрачный ключ внутри привязки, уникален внутри epoch. */
    key: z.string().regex(OPAQUE_KEY_PATTERN, "event key must match ^[A-Za-z0-9._:-]{1,64}$"),
    kind: z.enum(["userMessage", "modelTurn", "toolCall", "childSession"]),
    station: z.enum(STATION_ORDER),
    labelKey: z.enum(LABEL_KEYS),
    status: z.enum(["running", "done", "error", "denied", "partial", "unknown"]),
    startedAt: timeOrNull,
    endedAt: timeOrNull,
    /**
     * Безопасная подпись действия (0.3.4): только description, последние две
     * части пути, host URL или имя skill. Сырые аргументы, команды, запросы,
     * промпты, содержимое и output сюда не попадают.
     */
    detail: z.string().min(1).max(120).nullable().optional(),
    /** Только проверенные агрегаты; durationMs — обе границы из одного источника. */
    aggregates: z
      .strictObject({
        durationMs: z.number().int().min(0).max(86_400_000).optional(),
      })
      .optional(),
  });

export type BoardEventV1 = z.infer<typeof EventSchema>;

const StationSchema = z.strictObject({
  id: z.enum(STATION_ORDER),
  status: z.enum(["idle", "active", "attention", "unknown"]),
  lastActivityAt: timeOrNull,
});

export type BoardStationV1 = z.infer<typeof StationSchema>;

/**
 * Необязательное кольцо контекста. unknown запрещает числитель и знаменатель:
 * нулевое заполнение вместо отсутствующих данных недопустимо.
 */
const RingSchema = z.strictObject({
  status: z.enum(["measured", "unknown"]),
  numerator: z.number().int().min(0).optional(),
  denominator: z.number().int().min(1).optional(),
});

export type BoardRingV1 = z.infer<typeof RingSchema>;

/**
 * Активность модели (0.3.7): уточняет подпись станции «Модель» сверх статуса
 * события. Опционально: отсутствие поля = «нет данных» (как у modelName).
 * queue — запрос в очереди/модель не стартовала; thinking — reasoning до
 * первого токена; writing — реальная генерация (первый токен/свежие части);
 * pause — пауза между шагами (заполнитель «модель думает»).
 */
export const MODEL_ACTIVITY = ["queue", "thinking", "writing", "pause"] as const;
export type ModelActivityV1 = (typeof MODEL_ACTIVITY)[number];

export const BoardSnapshotV1Schema = z
  .strictObject({
    schemaVersion: z.literal(1),
    /** Непрозрачное поколение привязки; смена — новый epoch и revision с нуля. */
    epoch: z.string().regex(EPOCH_PATTERN, "epoch must match ^[A-Za-z0-9._:-]{1,64}$"),
    /** Монотонный счётчик внутри epoch; время чтения в сравнении не участвует. */
    revision: z.number().int().min(0),
    mode: z.enum(["current", "selected", "unbound"]),
    availability: z.enum(["ok", "busy", "unavailable", "stale"]),
    bind: z.strictObject({
      status: z.enum(["ok", "waiting", "failed"]),
      failReason: z
        .enum([
          "no-call-metadata",
          "conflicting-metadata",
          "invalid-metadata-type",
          "unsupported-host",
          "not-local",
          "ownership-unproven",
          "profile-unavailable",
        ])
        .optional(),
    }),
    degrade: z
      .strictObject({
        code: z.enum(["db-busy", "db-unavailable", "schema-unsupported", "read-failed"]),
      })
      .optional(),
    coverage: z.strictObject({
      eventsLimit: z.number().int().min(1).nullable(),
      truncatedEvents: z.boolean(),
      windowFrom: timeOrNull,
      windowTo: timeOrNull,
    }),
    stations: z.array(StationSchema).length(STATION_ORDER.length),
    events: z.array(EventSchema).max(MAX_EVENTS_PER_SNAPSHOT),
    ring: z.union([RingSchema, z.null()]),
    /**
     * Имя работающей модели (0.3.4): короткая подпись для центра карты.
     * Не текст промпта и не аргумент; источник — model_usage.model_id.
     */
    modelName: z.string().min(1).max(80).nullable().optional(),
    /** Активность модели (0.3.7): queue/thinking/writing/pause; отсутствует, когда данных нет. */
    modelActivity: z.enum(MODEL_ACTIVITY).optional(),
  })
  .refine(
    (v) =>
      v.stations.length === STATION_ORDER.length &&
      STATION_ORDER.every((id, index) => v.stations[index]?.id === id),
    { message: "stations must be exactly the canonical set in canonical order" },
  )
  .refine((v) => new Set(v.events.map((e) => e.key)).size === v.events.length, {
    message: "event keys must be unique within a snapshot",
  })
  .refine(
    (v) =>
      v.events.every((e) => !e.labelKey.startsWith("station.") || e.labelKey === `station.${e.station}`),
    { message: "station.* labelKey must match the event station" },
  )
  .refine(
    (v) => (v.mode === "unbound" ? v.bind.status !== "ok" : v.bind.status === "ok"),
    { message: "bind status must match mode (unbound cannot be ok)" },
  )
  .refine(
    (v) => v.mode === "unbound" || v.events.every((e) => e.key.length > 0),
    { message: "events in a bound snapshot must have non-empty keys" },
  )
  .refine(
    (v) => {
      if (v.ring === null) return true;
      if (v.ring.status === "measured") {
        return (
          typeof v.ring.numerator === "number" &&
          typeof v.ring.denominator === "number" &&
          v.ring.numerator >= 0 &&
          v.ring.denominator > 0
        );
      }
      return v.ring.numerator === undefined && v.ring.denominator === undefined;
    },
    {
      message:
        "ring: status measured requires numerator+denominator; status unknown forbids them",
    },
  )
  .refine(
    (v) =>
      v.events.every(
        (e) => e.endedAt === null || e.startedAt === null || e.startedAt <= e.endedAt,
      ),
    { message: "event endedAt must not precede startedAt" },
  );

export type BoardSnapshotV1 = z.infer<typeof BoardSnapshotV1Schema>;

/** Ошибка разбора снимка: список коротких сообщений, без содержимого значения. */
export class BoardSnapshotParseError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`board snapshot does not match BoardSnapshotV1: ${issues.length} issue(s)`);
    this.name = "BoardSnapshotParseError";
    this.issues = issues;
  }
}

function issueLines(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

/** Строгий разбор: неизвестные поля, неверные перечисления и времена отклоняются. */
export function parseBoardSnapshotV1(value: unknown): BoardSnapshotV1 {
  const result = BoardSnapshotV1Schema.safeParse(value);
  if (!result.success) {
    throw new BoardSnapshotParseError(issueLines(result.error));
  }
  return result.data;
}

export type SnapshotParseResult =
  | { ok: true; snapshot: BoardSnapshotV1 }
  | { ok: false; issues: readonly string[] };

/** Вариант без исключения — для страницы и отрицательных фикстур. */
export function safeParseBoardSnapshotV1(value: unknown): SnapshotParseResult {
  const result = BoardSnapshotV1Schema.safeParse(value);
  if (!result.success) {
    return { ok: false, issues: issueLines(result.error) };
  }
  return { ok: true, snapshot: result.data };
}
