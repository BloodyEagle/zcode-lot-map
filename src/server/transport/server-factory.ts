import { McpServer } from "@modelcontextprotocol/server";
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import {
  APP_ONLY_VISIBILITY,
  APP_RESOURCE_URI,
  GET_BOARD_TOOL_NAME,
  SERVER_NAME,
  SERVER_VERSION,
} from "../../contracts/rpc";
import type { BoardSnapshotV1 } from "../../contracts/board-snapshot";
import { bindFromCallMeta, type CallBinding } from "../binding/bind-from-call-meta";

/**
 * Поставщик снимка: на каждый tools/call — своя привязка из _meta запроса и
 * чтение SQLite профиля (этап 3); initialize/discovery БД не открывают.
 */
export type SnapshotProvider = (binding: CallBinding) => BoardSnapshotV1;

/**
 * Собирает сервер панели: один статический ресурс (страница) и один app-only
 * инструмент. Никаких model-visible инструментов, инструкций и подписок.
 */
export function buildBoardServer(panelHtml: string, snapshot: SnapshotProvider): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  registerAppResource(server, "panel", APP_RESOURCE_URI, {}, async () => ({
    contents: [
      { uri: APP_RESOURCE_URI, mimeType: RESOURCE_MIME_TYPE, text: panelHtml },
    ],
  }));

  // _meta передаётся через переменную: у закреплённого SDK тип поля _meta.ui
  // может не объявлять visibility, но по схеме MCP Apps она допустима.
  // Фактический wire-дескриптор проверяет scripts/print-descriptor.mjs:
  // visibility обязана быть строго ["app"], иначе хост применит default ["model","app"].
  const toolMeta = {
    ui: { resourceUri: APP_RESOURCE_URI, visibility: [...APP_ONLY_VISIBILITY] },
  };

  registerAppTool(
    server,
    GET_BOARD_TOOL_NAME,
    {
      title: "Board snapshot",
      description: "App-only board snapshot for the panel. Not visible to the model.",
      inputSchema: z.object({}),
      _meta: toolMeta,
    },
    (args, ctx) => {
      // Привязка — только из метаданных текущего вызова; аргументы роли не играют.
      const data = snapshot(bindFromCallMeta(ctx.mcpReq._meta));
      return { content: [], structuredContent: { ...data } };
    },
  );

  return server;
}
