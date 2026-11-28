#!/usr/bin/env node
// Проверка собранного пакета перед установкой (шаг G1-подготовки).
// Запуск: node scripts/check-package.mjs. Выход 1 — есть проблемы.
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { findLeaks } from "./leak-guard.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const lock = JSON.parse(readFileSync(join(root, "contract.lock.json"), "utf8"));
const pluginDir = join(root, "plugins", "lot-map");
const problems = [];
const warnings = [];

function check(condition, message) {
  if (!condition) problems.push(message);
}

// 1. Манифест плагина.
const manifestPath = join(pluginDir, ".zcode-plugin", "plugin.json");
check(existsSync(manifestPath), "missing .zcode-plugin/plugin.json");
if (existsSync(manifestPath)) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  check(manifest.name === "lot-map", "manifest.name must be lot-map");
  check(manifest.version === "0.1.0", "manifest.version must be 0.1.0");

  const forbiddenKeys = ["skills", "commands", "hooks", "agents", "instructions"];
  for (const key of forbiddenKeys) {
    check(!(key in manifest), `manifest must not declare "${key}" (план §3.1)`);
  }

  const servers = manifest.mcpServers ?? {};
  check(typeof servers.board === "object", "mcpServers.board missing");
  check(
    typeof servers.board?.command === "string" &&
      servers.board.command.includes("${ZCODE_PLUGIN_ROOT}/runtime/node.exe"),
    "mcpServers.board.command must use the delivered runtime (${ZCODE_PLUGIN_ROOT}/runtime/node.exe)",
  );

  const surfaces = manifest.ui?.surfaces ?? [];
  check(surfaces.length === 1, "exactly one surface expected");
  const surface = surfaces[0];
  if (surface !== undefined) {
    check(surface.id === lock.surface.id, "surface.id mismatch");
    check(surface.server === lock.surface.server, "surface.server mismatch");
    check(surface.resourceUri === lock.resource.uri, "surface.resourceUri must match the contract resource");
    check(surface.availability === "session", "surface.availability must be session");
  }
}

// 2. Локальный marketplace.
const marketplacePath = join(root, "plugins", "marketplace.json");
const marketplace = JSON.parse(readFileSync(marketplacePath, "utf8"));
const entry = (marketplace.plugins ?? []).find((item) => item.name === "lot-map");
check(entry !== undefined, "marketplace entry lot-map missing");
if (entry !== undefined) {
  check(entry.source === "./lot-map", "marketplace entry source must be ./lot-map");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  check(entry.version === manifest.version, "marketplace version must match the manifest");
}

// 3. Артефакты сборки.
const serverBundlePath = join(pluginDir, "server", "board-server.mjs");
check(existsSync(serverBundlePath), "server/board-server.mjs missing — run scripts/build-spike.mjs");
const panelPath = join(pluginDir, "ui", "panel.html");
check(existsSync(panelPath), "ui/panel.html missing — run scripts/build-spike.mjs");
if (existsSync(serverBundlePath)) {
  const bundle = readFileSync(serverBundlePath, "utf8");
  check(bundle.includes("get_board"), "bundle must register get_board");
  check(bundle.includes(lock.resource.uri), "bundle must reference the panel resource URI");
  check(!bundle.includes("__PANEL_BUNDLE__"), "bundle must not contain the template placeholder");
}
let panelBytes = 0;
if (existsSync(panelPath)) {
  panelBytes = statSync(panelPath).size;
  check(panelBytes <= lock.limits.htmlResourceBytes, "panel.html exceeds the 4 MiB host limit");
  check(!readFileSync(panelPath, "utf8").includes("__PANEL_BUNDLE__"), "panel.html still contains the template placeholder");
}

// 4. Поставляемый рантайм.
const runtimeExe = join(pluginDir, "runtime", "node.exe");
if (!existsSync(runtimeExe)) {
  warnings.push("runtime/node.exe missing — run scripts/fetch-runtime.mjs before installing");
}

// 5. Канарки и leak-паттерны по текстовым артефактам пакета (fixtures не сканируются:
//    invalid-фикстуры содержат канарки намеренно).
const textExtensions = new Set([".json", ".md", ".html", ".mjs", ".js", ".txt"]);
const scanned = [];
function scanTree(dir) {
  for (const name of readdirSync(dir)) {
    const fullPath = join(dir, name);
    const stats = statSync(fullPath);
    if (stats.isDirectory()) {
      if (name === "runtime") continue;
      scanTree(fullPath);
      continue;
    }
    if (!textExtensions.has(name.slice(name.lastIndexOf(".")))) continue;
    scanned.push(fullPath);
  }
}
scanTree(join(root, "plugins"));
for (const filePath of scanned) {
  const text = readFileSync(filePath, "utf8");
  for (const canary of lock.canaries.values) {
    if (text.includes(canary)) problems.push(`canary leaked into ${filePath.slice(root.length + 1)}: ${canary}`);
  }
  for (const leak of findLeaks(text)) {
    warnings.push(`leak-guard (${filePath.slice(root.length + 1)}): ${leak}`);
  }
}

// 6. Отчёт.
const rel = (p) => p.slice(root.length + 1);
console.log(`checked files: ${scanned.map(rel).join(", ")}`);
console.log(`panel.html: ${String(panelBytes)} bytes (limit ${String(lock.limits.htmlResourceBytes)})`);
for (const warning of warnings) console.log(`WARN: ${warning}`);
if (problems.length > 0) {
  for (const problem of problems) console.log(`FAIL: ${problem}`);
  process.exit(1);
}
console.log("check-package: OK");
