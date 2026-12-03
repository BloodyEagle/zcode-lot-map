/**
 * Путь к session-БД профиля (план §6). Единственный подтверждённый источник —
 * окружение серверного процесса: ZCODE_SESSION_DB_PATH / ZCODE_SESSION_DB
 * (формы CLI storage.sessionDbPath). Значение доставляет хост через настройку
 * плагина (userConfig -> env в манифесте), не через запрос страницы.
 *
 * Дефолт через os.homedir() удалён (этап 3.5): хост строит окружение сервера
 * плагина как чистый объект без USERPROFILE (наблюдение 4.0.0.10870), поэтому
 * homedir() отражает машину, а не активный профиль экземпляра — в
 * перенаправленном профиле такой «дефолт» открывал рабочую БД чужого профиля.
 * Принадлежность файла активному профилю без явного пути не доказуема.
 *
 * Путь не выводится из %APPDATA%, cwd, каталога плагина или числа окон.
 * null = подтверждённого пути нет: снимок отвечает «профиль не подтверждён»
 * с нулём событий, SQLite не открывается, соседние файлы не перебираются.
 */

export type ResolvedDbPath = {
  readonly path: string;
  readonly source: "env";
};

const ENV_KEYS = ["ZCODE_SESSION_DB_PATH", "ZCODE_SESSION_DB"] as const;

export function resolveDbPath(env: NodeJS.ProcessEnv = process.env): ResolvedDbPath | null {
  for (const key of ENV_KEYS) {
    const value = env[key];
    if (typeof value === "string" && value.length > 0) {
      return { path: value, source: "env" };
    }
  }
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
