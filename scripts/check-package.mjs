#!/usr/bin/env node
// Проверка собранного пакета перед установкой (шаг G1-подготовки).
// Запуск: npm run check-package [-- <каталог marketplace>]. Выход 1 — есть проблемы.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findLeaks } from "./leak-guard.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const lock = JSON.parse(readFileSync(join(root, "contract.lock.json"), "utf8"));
const licensePolicy = JSON.parse(readFileSync(join(root, "scripts", "package-licenses.json"), "utf8"));
const marketplaceDir = resolve(process.argv[2] ?? join(root, "plugins"));
const problems = [];
const warnings = [];

function check(condition, message) {
  if (!condition) problems.push(message);
}

// Universal package 0.3.6: no bundled Node runtime. Node comes from the host
// (Desktop fallback / system Node), so there are no required runtime files.
const required = new Set([
  "marketplace.json",
  "lot-map/.zcode-plugin/plugin.json",
  "lot-map/README.md",
  "lot-map/server/board-server.mjs",
  "lot-map/ui/panel.html",
  ...Object.keys(licensePolicy.files).map((file) => `lot-map/${file}`),
]);
const found = new Set();

function scanTree(dir, prefix = "") {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const path = `${prefix}${item.name}`;
    if (item.isDirectory() && [...required].some((name) => name.startsWith(`${path}/`))) {
      scanTree(join(dir, item.name), `${path}/`);
    } else if (item.isFile() && required.has(path)) {
      found.add(path);
    } else {
      problems.push(`unexpected package entry: ${path}`);
    }
  }
}
if (existsSync(marketplaceDir)) scanTree(marketplaceDir);
for (const path of required) check(found.has(path), `missing ${path}`);
const readText = (path) => readFileSync(join(marketplaceDir, path), "utf8");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// 1. Манифест плагина.
const manifestPath = "lot-map/.zcode-plugin/plugin.json";
const manifest = found.has(manifestPath) ? JSON.parse(readText(manifestPath)) : undefined;
if (manifest !== undefined) {
  check(manifest.name === "lot-map", "manifest.name must be lot-map");
  check(typeof manifest.version === "string" && /^\d+\.\d+\.\d+$/.test(manifest.version),
    "manifest.version must be a release version");

  const forbiddenKeys = ["skills", "commands", "hooks", "agents", "instructions"];
  for (const key of forbiddenKeys) {
    check(!(key in manifest), `manifest must not declare "${key}" (план §3.1)`);
  }

  const servers = manifest.mcpServers ?? {};
  check(typeof servers.board === "object", "mcpServers.board missing");
  const boardCommand = servers.board?.command;
  check(boardCommand === "node", 'mcpServers.board.command must be "node" (host-provided Node)');
  const boardArgs = servers.board?.args ?? [];
  const boardCwd = servers.board?.cwd;
  check(Array.isArray(boardArgs) && boardArgs.some((arg) => String(arg).includes("${ZCODE_PLUGIN_ROOT}")),
    "mcpServers.board.args must reference ${ZCODE_PLUGIN_ROOT}");
  check(boardArgs.some((arg) => String(arg).includes("server/board-server.mjs")),
    "mcpServers.board.args must point at server/board-server.mjs");
  check(typeof boardCwd === "string" && boardCwd.includes("${ZCODE_PLUGIN_ROOT}"),
    "mcpServers.board.cwd must reference ${ZCODE_PLUGIN_ROOT}");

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
if (found.has("marketplace.json")) {
  const marketplace = JSON.parse(readText("marketplace.json"));
  const entry = (marketplace.plugins ?? []).find((item) => item.name === "lot-map");
  check(entry !== undefined, "marketplace entry lot-map missing");
  if (entry !== undefined) {
    check(entry.source === "./lot-map", "marketplace entry source must be ./lot-map");
    if (manifest !== undefined) {
      check(entry.version === manifest.version, "marketplace version must match the manifest");
    }
  }
}

// 3. Артефакты сборки.
const serverBundlePath = "lot-map/server/board-server.mjs";
const panelPath = "lot-map/ui/panel.html";
if (found.has(serverBundlePath)) {
  const bundle = readText(serverBundlePath);
  check(bundle.includes("get_board"), "bundle must register get_board");
  check(bundle.includes(lock.resource.uri), "bundle must reference the panel resource URI");
  check(!bundle.includes("__PANEL_BUNDLE__"), "bundle must not contain the template placeholder");
  if (manifest !== undefined) {
    check(bundle.includes(`SERVER_VERSION = ${JSON.stringify(manifest.version)};`),
      "server version must match the manifest (rebuild before staging)");
  }
}
let panelBytes = 0;
if (found.has(panelPath)) {
  const panel = readText(panelPath);
  panelBytes = Buffer.byteLength(panel);
  check(panelBytes <= lock.limits.htmlResourceBytes, "panel.html exceeds the 4 MiB package limit");
  check(!panel.includes("__PANEL_BUNDLE__"), "panel.html still contains the template placeholder");
}

// 4. Лицензии в готовом пакете. Нормализуются только окончания строк.
for (const [file, expected] of Object.entries(licensePolicy.files)) {
  const path = `lot-map/${file}`;
  if (!found.has(path)) continue;
  const text = readText(path).replaceAll("\r\n", "\n");
  check(sha256(text) === expected, `incomplete or changed license text: ${path}`);
}

// 5. Канарки и leak-паттерны по текстовым артефактам пакета.
const textExtensions = new Set([".json", ".md", ".html", ".mjs", ".js", ".txt"]);
const paths = [...found].sort();
const rows = [];
for (const path of paths) {
  const bytes = readFileSync(join(marketplaceDir, path));
  rows.push([path, bytes.length, sha256(bytes)]);
  if (!textExtensions.has(extname(path))) continue;
  const text = bytes.toString("utf8");
  for (const canary of lock.canaries.values) {
    if (text.includes(canary)) problems.push(`canary leaked into ${path}: ${canary}`);
  }
  for (const leak of findLeaks(text)) warnings.push(`leak-guard (${path}): ${leak}`);
}
const pluginPrefix = "lot-map/";
const pluginRows = rows.filter(([path]) => path.startsWith(pluginPrefix))
  .map(([path, size, hash]) => [path.slice(pluginPrefix.length), size, hash]);
const pluginBytes = pluginRows.reduce((total, [, size]) => total + size, 0);
check(pluginBytes <= 100 * 1024 * 1024, "plugin exceeds the 100 MiB package limit");

// 6. Отчёт. Пути сортируются, а SHA файлов считаются по исходным байтам.
console.log(`panel.html: ${String(panelBytes)} bytes (limit ${String(lock.limits.htmlResourceBytes)})`);
console.log(`lot-map: ${String(pluginBytes)} bytes`);
for (const warning of warnings) console.log(`WARN: ${warning}`);
if (problems.length > 0) {
  for (const problem of problems) console.log(`FAIL: ${problem}`);
  process.exit(1);
}
const manifestDigest = (entries) => sha256(`${entries.map((row) => JSON.stringify(row)).join("\n")}\n`);
console.log(JSON.stringify({
  pluginSha256: manifestDigest(pluginRows),
  marketplaceSha256: manifestDigest(rows),
  files: rows,
}, null, 2));
console.log("check-package: OK");
