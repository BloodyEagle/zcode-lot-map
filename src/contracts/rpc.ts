/**
 * Контракт RPC первой версии (см. contract.lock.json → rpc).
 * Один app-only инструмент без входного sessionId, SQL, путей и URI.
 */

/** Имя сервера MCP, объявленное в plugin.json (mcpServers.board). */
export const SERVER_NAME = "lot-map";

/** Версия сервера; синхронно с manifest version (проверяет scripts/check-package.mjs). */
export const SERVER_VERSION = "0.3.10";

/** Единственный RPC первого пакета. */
export const GET_BOARD_TOOL_NAME = "get_board";

/** URI статической страницы панели; ресурс и surface ссылаются на одну страницу. */
export const APP_RESOURCE_URI = "ui://lot-map/panel.html";

/** Идентификатор surface в plugin.json (ui.surfaces[].id). */
export const BOARD_SURFACE_ID = "board";

/**
 * Видимость инструмента: строго ["app"] (page-only).
 * Пропуск или опечатка открывает default ["model","app"] — инструмент стал бы
 * виден модели (см. план §5, G3).
 */
export const APP_ONLY_VISIBILITY = ["app"] as const;
