import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { buildBoardServer } from "./transport/server-factory";
import { createSnapshotProvider } from "./board/board-snapshot-provider";
import { resolveMotionMode } from "./db/db-path";

// Точка входа stdio-сервера. В stdout — только протокол MCP; никаких логов.
// initialize/discovery не трогают ничего, кроме регистраций ниже.
// Бандл лежит в <корень плагина>/server/, страница — в <корень плагина>/ui/.
const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

let panelHtml: string;
try {
  panelHtml = readFileSync(join(pluginRoot, "ui", "panel.html"), "utf8");
} catch {
  // Короткий код без пути и деталей (план §6); G1 локализует это как
  // «сервер не стартовал», в отличие от «панель есть, но RPC отказал».
  process.stderr.write("lot-map: panel-resource-missing\n");
  process.exit(1);
}

// 0.3.4 «анимации всегда»: настройка motion доставляется в страницу без смены
// контракта — атрибутом на корневом теге. Без настройки страница не меняется;
// тег <html не найден — ничего не вставляется.
panelHtml = applyMotionAttribute(panelHtml);

/**
 * Вставляет data-lot-map-motion в первый тег <html. Значение — только "always"
 * или "reduce" из закрытого перечня, поэтому инъекция в разметку невозможна.
 */
function applyMotionAttribute(html: string): string {
  const resolved = resolveMotionMode();
  if (resolved === null) return html;
  const at = html.indexOf("<html");
  if (at === -1) return html;
  const head = "<html".length;
  return `${html.slice(0, at)}<html data-lot-map-motion="${resolved.mode}"${html.slice(at + head)}`;
}

serveStdio(() => buildBoardServer(panelHtml, createSnapshotProvider()));
