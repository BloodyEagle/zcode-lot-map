import { createHash } from "node:crypto";
import type { BindFailReason } from "../../contracts/board-snapshot";

/**
 * Привязка снимка к чату строго по метаданным текущего tools/call (план §5, G2).
 * Входной sessionId, SQL, пути и URI не существуют; stateKey, widget state и
 * клиентский флаг bound авторизацией не считаются. Идентичность проверяется
 * при каждом вызове: глобального «последнего выбранного» здесь нет.
 *
 * Наблюдение хоста 4.0.0 (plan/lot-map-zcode-port-audit.md): UI-вызов несёт
 * `_meta.session_id` и `_meta["com.zcode/request-context"].session_id` —
 * две копии одного значения trace; `runtime_scope` — константа маршрута "main";
 * `remote_session_id` присутствует только у remote-вызовов.
 */

/** Ключ дублирующей формы метаданных запроса. */
export const REQUEST_CONTEXT_META_KEY = "com.zcode/request-context";

/** Единственный известный маршрут UI-вызова; обязателен для хоста 4.0.0.10870. */
export const KNOWN_RUNTIME_SCOPE = "main";

/** Итог привязки одного вызова: доказанный успех или доказанный отказ. */
export type CallBinding =
  | { readonly status: "ok"; readonly sessionId: string; readonly epoch: string }
  | { readonly status: "failed"; readonly failReason: BindFailReason };

/**
 * Непрозрачное поколение привязки: первые 8 hex SHA-256 от проверенного ID.
 * Сам ID ни в DTO, ни в UI, ни в логах не появляется.
 */
export function epochForSessionId(sessionId: string): string {
  const hex = createHash("sha256").update(sessionId, "utf8").digest("hex");
  return `s-${hex.slice(0, 8)}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Идентификатор — непустая строка; пустая строка и не-строки отклоняются. */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isPresent(value: unknown): boolean {
  return value !== undefined;
}

export function bindFromCallMeta(meta: unknown): CallBinding {
  // Нет оболочки _meta или она не объект — метаданных вызова нет.
  if (!isPlainObject(meta)) {
    return { status: "failed", failReason: "no-call-metadata" };
  }
  const ctxForm = meta[REQUEST_CONTEXT_META_KEY];
  // Оболочка второй формы сломана — неизвестная версия хоста.
  if (isPresent(ctxForm) && !isPlainObject(ctxForm)) {
    return { status: "failed", failReason: "unsupported-host" };
  }
  const top = meta.session_id;
  const ctx = isPlainObject(ctxForm) ? ctxForm.session_id : undefined;
  const forms = [top, ctx].filter(isPresent);

  // 1. Типы: каждое присутствующее значение — непустая строка.
  for (const value of forms) {
    if (!isNonEmptyString(value)) {
      return { status: "failed", failReason: "invalid-metadata-type" };
    }
  }
  // 2. Ни одной формы — привязать нечем.
  if (forms.length === 0) {
    return { status: "failed", failReason: "no-call-metadata" };
  }
  // 3. Ровно одна из двух известных форм — неизвестная оболочка хоста:
  //    проверенный хост всегда кладёт обе копии одного значения.
  if (forms.length === 1) {
    return { status: "failed", failReason: "unsupported-host" };
  }
  // 4. Конфликт копий — принадлежность не доказана.
  if (top !== ctx) {
    return { status: "failed", failReason: "conflicting-metadata" };
  }
  // Обе формы присутствуют и уже прошли проверку типа выше; явное сужение
  // нужно компилятору, а не  runtime (поведение не меняется).
  if (!isNonEmptyString(top) || !isNonEmptyString(ctx)) {
    return { status: "failed", failReason: "invalid-metadata-type" };
  }
  // 5. Локальность: remote-вызов не является локальным чатом.
  const remote = meta.remote_session_id;
  if (isPresent(remote)) {
    if (!isNonEmptyString(remote)) {
      return { status: "failed", failReason: "invalid-metadata-type" };
    }
    return { status: "failed", failReason: "not-local" };
  }
  // 6. Маршрут: проверенный хост 4.0.0.10870 всегда кладёт runtime_scope:"main".
  // Само значение подтверждает маршрут вызова, а не принадлежность чату и не
  // отсутствие сабагента; отсутствие поля — неизвестная версия хоста.
  const scope = meta.runtime_scope;
  if (!isPresent(scope)) {
    return { status: "failed", failReason: "unsupported-host" };
  }
  if (typeof scope !== "string") {
    return { status: "failed", failReason: "invalid-metadata-type" };
  }
  if (scope !== KNOWN_RUNTIME_SCOPE) {
    return { status: "failed", failReason: "unsupported-host" };
  }
  const sessionId: string = top;
  return { status: "ok", sessionId, epoch: epochForSessionId(sessionId) };
}
