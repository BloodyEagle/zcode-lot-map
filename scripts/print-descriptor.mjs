#!/usr/bin/env node
// Печать фактического wire-дескриптора get_board (план §4: «явно проверить
// метаданные зарегистрированного дескриптора»). Прогоняет собранный
// board-server.mjs по stdio и читает tools/list — ровно то, что увидит хост.
// Запуск: node scripts/print-descriptor.mjs (после npm run build). Выход 1 — НЕ устанавливать.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const lock = JSON.parse(readFileSync(join(root, "contract.lock.json"), "utf8"));
const serverPath = join(root, "plugins", "lot-map", "server", "board-server.mjs");

const child = spawn(process.execPath, [serverPath], { stdio: ["pipe", "pipe", "pipe"] });
let stderrText = "";
child.stderr.on("data", (chunk) => {
  stderrText += chunk.toString("utf8");
});
let buffer = "";
const pending = new Map();
let nextId = 1;
child.stdout.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  for (;;) {
    const nl = buffer.indexOf("\n");
    if (nl < 0) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line.length === 0) continue;
    const message = JSON.parse(line);
    if (message.id !== undefined && pending.has(message.id)) {
      pending.get(message.id)(message);
    }
  }
});
function request(method, params, timeoutMs = 10000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout waiting for ${method}`));
    }, timeoutMs);
    pending.set(id, (message) => {
      clearTimeout(timer);
      pending.delete(id);
      resolve(message);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
}

try {
  const init = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "print-descriptor", version: "0.1.0" },
  });
  const serverInfo = init.result?.serverInfo;
  if (serverInfo?.name !== lock.server?.name && serverInfo?.name !== "lot-map") {
    console.error(`FAIL: unexpected serverInfo ${JSON.stringify(serverInfo)}`);
    process.exit(1);
  }
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  const list = await request("tools/list", {});
  const tools = list.result?.tools ?? [];
  const descriptor = tools.find((tool) => tool.name === "get_board");
  if (descriptor === undefined) {
    console.error("print-descriptor: get_board not found among registered tools");
    process.exit(1);
  }
  const visibility = descriptor._meta?.ui?.visibility;
  const resourceUri = descriptor._meta?.ui?.resourceUri;

  console.log(JSON.stringify(descriptor, null, 2));

  let failed = false;
  if (JSON.stringify(visibility) !== JSON.stringify(lock.rpc.get_board.visibility)) {
    console.error(`FAIL: visibility is ${JSON.stringify(visibility)}, expected ${JSON.stringify(lock.rpc.get_board.visibility)}`);
    failed = true;
  }
  if (resourceUri !== lock.resource.uri) {
    console.error(`FAIL: _meta.ui.resourceUri is ${JSON.stringify(resourceUri)}, expected ${lock.resource.uri}`);
    failed = true;
  }
  if (stderrText.length > 0) {
    console.error(`FAIL: server wrote to stderr: ${stderrText.slice(0, 200)}`);
    failed = true;
  }
  if (failed) {
    console.error('print-descriptor: descriptor does not satisfy the contract — НЕ устанавливать (риск default ["model","app"])');
    process.exit(1);
  }
  console.log('print-descriptor: get_board is strictly page-only (visibility ["app"])');
} catch (error) {
  console.error(`print-descriptor failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
} finally {
  child.stdin.end();
  child.kill();
}
