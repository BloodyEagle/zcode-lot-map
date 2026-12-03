import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { buildBoardServer } from "./transport/server-factory";
import { createSnapshotProvider } from "./board/board-snapshot-provider";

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

serveStdio(() => buildBoardServer(panelHtml, createSnapshotProvider()));
