import { defineConfig } from "vitest/config";

/**
 * Конфигурация юнит-тестов. Среда node: тесты — только над чистыми функциями
 * и утилитами (без БД, браузера и сети). Интеграционные харнессы
 * scripts/g4-*.mjs и scripts/g6-*.mjs сюда не входят и остаются нетронутыми.
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
  },
});
