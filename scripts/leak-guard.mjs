/**
 * Leak-guard: второй слой проверки поверх zod-guard (слой описан в
 * fixtures/README.md). Ищет в строковых значениях паттерны, запрещённые
 * контрактом (contract.lock.json → forbiddenContent): внутренние UUID,
 * пути, ключи, длинные base64. Используется scripts/check-package.mjs
 * и будущей QA-проверкой G2/G3.
 */

export const LEAK_PATTERNS = [
  { id: "uuid", re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i },
  { id: "windows-path", re: /\b[A-Za-z]:\\/ },
  { id: "home-path", re: /(^|[\s"'])~[\\/]/ },
  { id: "api-key-prefix", re: /\bsk-[A-Za-z0-9]{16,}\b/ },
  { id: "long-base64", re: /\b[A-Za-z0-9+/]{40,}={0,2}\b/ },
];

/**
 * Обходит значение и возвращает находки в виде "путь: паттерн".
 * Проверяются строковые значения, не имена ключей.
 * @param {unknown} value
 * @returns {string[]}
 */
export function findLeaks(value) {
  const out = [];
  walk(value, "(root)", out);
  return out;
}

function walk(value, path, out) {
  if (typeof value === "string") {
    for (const pattern of LEAK_PATTERNS) {
      if (pattern.re.test(value)) {
        out.push(`${path}: ${pattern.id}`);
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      walk(value[index], `${path}[${String(index)}]`, out);
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      walk(child, `${path}.${key}`, out);
    }
  }
}
