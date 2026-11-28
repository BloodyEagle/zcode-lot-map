#!/usr/bin/env node
// Сборка спайка этапа 1: бандл сервера + инлайн страницы.
// Запуск: node scripts/build-spike.mjs (после npm install).
// Артефакты: plugins/lot-map/server/board-server.mjs, plugins/lot-map/ui/panel.html.
import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const htmlLimitBytes = JSON.parse(readFileSync(join(root, "contract.lock.json"), "utf8")).limits
  .htmlResourceBytes;

// 1. Сервер: единый ESM-бандл под поставляемый Node (node_modules не нужны).
await build({
  entryPoints: [join(root, "src", "server", "main.ts")],
  outfile: join(root, "plugins", "lot-map", "server", "board-server.mjs"),
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  minify: false,
  sourcemap: false,
  legalComments: "none",
  logLevel: "warning",
});

// 2. Страница: IIFE-бандл, инлайнится в шаблон — один офлайн-файл без внешних ресурсов.
const page = await build({
  entryPoints: [join(root, "src", "ui", "bootstrap", "panel-app.ts")],
  bundle: true,
  platform: "browser",
  target: "es2022",
  format: "iife",
  minify: true,
  sourcemap: false,
  legalComments: "none",
  write: false,
  logLevel: "warning",
});
if (!page.outputFiles || page.outputFiles.length !== 1) {
  throw new Error("unexpected esbuild output for the page bundle");
}
const pageJs = page.outputFiles[0].text;
if (pageJs.includes("</script")) {
  throw new Error('page bundle contains "</script" — inline embedding is unsafe');
}

const templatePath = join(root, "src", "ui", "panel-template.html");
const template = readFileSync(templatePath, "utf8");
if (!template.includes("__PANEL_BUNDLE__")) {
  throw new Error("panel template placeholder missing");
}
const html = template.split("__PANEL_BUNDLE__").join(pageJs);

const outUiDir = join(root, "plugins", "lot-map", "ui");
mkdirSync(outUiDir, { recursive: true });
const panelPath = join(outUiDir, "panel.html");
writeFileSync(panelPath, html);

const size = Buffer.byteLength(html, "utf8");
if (size > htmlLimitBytes) {
  throw new Error(`panel.html exceeds the host limit: ${String(size)} > ${String(htmlLimitBytes)} bytes`);
}
console.log(`board-server.mjs: built; panel.html: ${String(size)} bytes (limit ${String(htmlLimitBytes)})`);
