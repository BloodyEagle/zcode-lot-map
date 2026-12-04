import { readFileSync, statSync } from "node:fs";
import { resolveContextWindow } from "./db-path";

/**
 * Реестр моделей ZCode (0.3.4). Хост указывает файл env-переменной
 * ZCODE_BUILTIN_PROVIDER_CONFIG_FILE (запасной вариант —
 * ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE); личный конфиг провайдеров
 * (ZCODE_PERSONAL_PROVIDER_CONFIG_FILE) не читается никогда: в нём могут быть
 * секреты. Из файла берётся только config.modelConfigRules.modelRules[] и только
 * properties.contextWindow; правила идут по порядку, побеждает последнее
 * совпадение modelMatch (как оверлей в хосте).
 *
 * Только чтение, без сети и без записи. Битый JSON, файл или поле даёт null —
 * вызывающий переходит к ручной настройке окна.
 */

/** Предел размера файла реестра: 4 МБ (больше — не читаем). */
const MAX_REGISTRY_BYTES = 4 * 1024 * 1024;

export const MODEL_REGISTRY_ENV_KEYS = [
  "ZCODE_BUILTIN_PROVIDER_CONFIG_FILE",
  "ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE",
] as const;

/** Путь к реестру из окружения; пусто/нет файла — null. Личный конфиг не читаем. */
export function resolveModelRegistryPath(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const key of MODEL_REGISTRY_ENV_KEYS) {
    const value = env[key];
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed.length === 0) continue;
    try {
      if (!statSync(trimmed).isFile()) continue;
    } catch {
      continue;
    }
    return trimmed;
  }
  return null;
}

type CompiledRule = {
  readonly pattern: RegExp;
  readonly window: number;
};

type RegistryCache = {
  readonly key: string;
  readonly rules: readonly CompiledRule[];
};

let registryCache: RegistryCache | null = null;

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Компилирует правила реестра (последнее совпадение — как оверлей хоста).
 * Кэш — по пути, mtime и размеру. Битый файл/поле — null.
 */
function compiledRules(path: string, size: number, mtimeMs: number): readonly CompiledRule[] | null {
  const key = `${path}|${String(mtimeMs)}|${String(size)}`;
  if (registryCache !== null && registryCache.key === key) return registryCache.rules;
  let parsed: unknown;
  try {
    const bytes = readFileSync(path);
    if (bytes.byteLength > MAX_REGISTRY_BYTES) return null;
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
  const rules = (parsed as { config?: { modelConfigRules?: { modelRules?: unknown } } })?.config
    ?.modelConfigRules?.modelRules;
  if (!Array.isArray(rules)) return null;
  const compiled: CompiledRule[] = [];
  for (const rule of rules) {
    if (typeof rule !== "object" || rule === null) continue;
    const match = (rule as { modelMatch?: unknown }).modelMatch;
    const properties = (rule as { config?: { properties?: unknown } }).config?.properties;
    if (typeof match !== "string" || typeof properties !== "object" || properties === null) continue;
    const window = positiveInt((properties as { contextWindow?: unknown }).contextWindow);
    if (window === null) continue;
    try {
      compiled.push({ pattern: new RegExp(`^(?:${match})$`), window });
    } catch {
      // Невалидный regex пропускаем: правило не может совпасть.
    }
  }
  registryCache = { key, rules: compiled };
  return compiled;
}

/**
 * Окно контекста модели по реестру ZCode: последнее совпавшее правило.
 * modelId пуст/null, реестра нет, файл битый — null.
 */
export function contextWindowForModel(modelId: string | null, registryPath: string | null): number | null {
  if (modelId === null || registryPath === null) return null;
  let stat: { size: number; mtimeMs: number };
  try {
    const info = statSync(registryPath);
    if (!info.isFile() || info.size > MAX_REGISTRY_BYTES) return null;
    stat = { size: info.size, mtimeMs: info.mtimeMs };
  } catch {
    return null;
  }
  const rules = compiledRules(registryPath, stat.size, stat.mtimeMs);
  if (rules === null) return null;
  let found: number | null = null;
  for (const rule of rules) {
    if (rule.pattern.test(modelId)) found = rule.window;
  }
  return found;
}

/**
 * Окно для модели: сначала реестр ZCode, иначе — прежняя ручная настройка
 * ZCODE_LOT_MAP_CONTEXT_WINDOW (запасной вариант). Реестр не дал правило —
 * ручное число остаётся работать.
 */
export function resolveContextWindowForModel(
  modelId: string | null,
  env: NodeJS.ProcessEnv = process.env,
): number | null {
  const fromRegistry = contextWindowForModel(modelId, resolveModelRegistryPath(env));
  if (fromRegistry !== null) return fromRegistry;
  return resolveContextWindow(env)?.tokens ?? null;
}
