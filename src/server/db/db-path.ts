import { join } from "node:path";

/**
 * Путь к session-БД профиля (0.3.4). Источник настройки — окружение серверного
 * процесса: ZCODE_SESSION_DB_PATH / ZCODE_SESSION_DB (формы CLI
 * storage.sessionDbPath). Значение доставляет хост через настройку плагина
 * (userConfig -> env в манифесте), не через запрос страницы.
 *
 * Три состояния настройки:
 *  - непустая строка — явный путь, открывается как раньше (приоритет настройки);
 *  - "off" (без учёта регистра и крайних пробелов) — не открывать никакую базу,
 *    отвечать profile-unavailable: явный отказ для тех, кому чтений не нужно;
 *  - пусто — авто: кандидат <homedir>\.zcode\cli\db\db.sqlite, но он принимается
 *    только с доказательством принадлежности (session_id привязки найден в
 *    таблице session). Не найден, файла нет, файл не база или схема не та —
 *    profile-unavailable с нулём событий (подтверждённый путь, не деградация).
 *
 * Дефолт через os.homedir() как «просто открыть файл» удалён (этап 3.5): хост
 * строит окружение сервера плагина чистым объектом без USERPROFILE (наблюдение
 * 4.0.0.10870), поэтому homedir() отражает машину, а не активный профиль
 * экземпляра — в перенаправленном профиле он молча открывал рабочую базу чужого
 * профиля. Теперь тот же путь — лишь кандидат и только с доказательством.
 *
 * Соседние файлы и каталоги не перебираются; данные других сессий не читаются.
 * Путь не выводится из %APPDATA%, cwd, каталога плагина или числа окон.
 */

export type ResolvedDbPath =
  | { readonly kind: "path"; readonly path: string; readonly source: "env" }
  | { readonly kind: "auto" }
  | { readonly kind: "off" };

const ENV_KEYS = ["ZCODE_SESSION_DB_PATH", "ZCODE_SESSION_DB"] as const;

export function resolveDbPath(env: NodeJS.ProcessEnv = process.env): ResolvedDbPath {
  for (const key of ENV_KEYS) {
    const value = env[key];
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.toLowerCase() === "off") return { kind: "off" };
    return { kind: "path", path: value, source: "env" };
  }
  return { kind: "auto" };
}

/** Кандидат авто-режима: стандартный путь session-БД активного профиля. */
export function defaultDbCandidate(home: string): string {
  return join(home, ".zcode", "cli", "db", "db.sqlite");
}

/** Режим анимаций панели (0.3.4): пусто — по системе, always/reduce — принудительно. */
export type ResolvedMotionMode = {
  readonly mode: "always" | "reduce";
  readonly source: "env";
};

/**
 * Режим анимаций (0.3.4). Единственный источник — окружение серверного
 * процесса: ZCODE_LOT_MAP_MOTION, тот же канал настройки плагина. Единственный
 * пользовательский канал — булев переключатель motion: хост подставляет его
 * строкой ("true"/"false"), поэтому принимаются "true", "1" и "on" (без учёта
 * регистра и крайних пробелов) → always; "always" и "reduce" — только для
 * прямых запусков; пусто, "false", "0", "off" и всё прочее → null (по
 * системной настройке). Перечень закрыт: в атрибут попадает только always
 * или reduce, инъекция в разметку невозможна.
 */
export function resolveMotionMode(env: NodeJS.ProcessEnv = process.env): ResolvedMotionMode | null {
  const value = env["ZCODE_LOT_MAP_MOTION"];
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "on") return { mode: "always", source: "env" };
  if (normalized === "always") return { mode: "always", source: "env" };
  if (normalized === "reduce") return { mode: "reduce", source: "env" };
  return null;
}

export type ResolvedContextWindow = {
  readonly tokens: number;
  readonly source: "env";
};

/**
 * Размер окна контекста модели в токенах (0.3.3). Единственный источник —
 * окружение серверного процесса: ZCODE_LOT_MAP_CONTEXT_WINDOW, тот же канал
 * настройки плагина, что и ZCODE_SESSION_DB_PATH. Принимается только
 * положительное целое; пустая строка, ноль, отрицательное и не-число → null,
 * кольцо остаётся «нет данных» (нулевое заполнение не выдаём за измерение).
 */
export function resolveContextWindow(env: NodeJS.ProcessEnv = process.env): ResolvedContextWindow | null {
  const value = env["ZCODE_LOT_MAP_CONTEXT_WINDOW"];
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) return null;
  const tokens = Number(value.trim());
  if (!Number.isSafeInteger(tokens) || tokens <= 0) return null;
  return { tokens, source: "env" };
}
