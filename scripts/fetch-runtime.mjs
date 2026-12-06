#!/usr/bin/env node
// LEGACY dev-инструмент, необязательный для universal-пакета 0.3.6.
// Скачивает закреплённый Node runtime только для старого Windows-артефакта 0.3.5
// (plugins/lot-map/runtime/node.exe + LICENSE, только Windows x64, PowerShell).
// В universal-пакете Node не бандлится: манифест использует command "node", а Node
// предоставляет хост (ZCode Desktop fallback). Поэтому в сборке/check-package этот
// скрипт не участвует; скрипт сохранён для воспроизводимости релиза 0.3.5.
// Запуск вручную: node scripts/fetch-runtime.mjs. Требует сеть и PowerShell.
// Результат: plugins/lot-map/runtime/node.exe + LICENSE. В git-исходники не входит.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const NODE_VERSION = "24.22.3";
const DIST_BASE = `https://nodejs.org/dist/v${NODE_VERSION}`;
const ARCHIVE_NAME = `node-v${NODE_VERSION}-win-x64.zip`;
const ARCHIVE_URL = `${DIST_BASE}/${ARCHIVE_NAME}`;

const root = join(tmpdir(), `lot-map-runtime-fetch-${String(Date.now())}`);
const zipPath = join(root, ARCHIVE_NAME);
const stagePath = join(root, "stage");
const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const runtimeDir = join(projectRoot, "plugins", "lot-map", "runtime");

function fail(message) {
  console.error(`fetch-runtime: ${message}`);
  try { rmSync(root, { recursive: true, force: true }); } catch { /* чистка необязательна */ }
  process.exit(1);
}

mkdirSync(root, { recursive: true });

// 1. Контрольная сумма официального SHASUMS256.txt.
const shasumsUrl = `${DIST_BASE}/SHASUMS256.txt`;
const shasumsResponse = await fetch(shasumsUrl);
if (!shasumsResponse.ok) fail(`cannot download ${shasumsUrl}: ${String(shasumsResponse.status)}`);
const shasums = await shasumsResponse.text();
const sumLine = shasums.split("\n").find((line) => line.includes(` ${ARCHIVE_NAME}`));
if (sumLine === undefined) fail(`no sha256 entry for ${ARCHIVE_NAME} in SHASUMS256.txt`);
const expectedSha = sumLine.trim().split(/\s+/)[0];

// 2. Архив в отдельный временный каталог.
console.log(`fetch-runtime: downloading ${ARCHIVE_URL}`);
const zipResponse = await fetch(ARCHIVE_URL);
if (!zipResponse.ok) fail(`cannot download ${ARCHIVE_URL}: ${String(zipResponse.status)}`);
const zipBuffer = Buffer.from(await zipResponse.arrayBuffer());
writeFileSync(zipPath, zipBuffer);

// 3. Проверка sha256.
const actualSha = createHash("sha256").update(zipBuffer).digest("hex");
if (actualSha !== expectedSha) {
  fail(`sha256 mismatch: expected ${expectedSha}, got ${actualSha}`);
}
console.log(`fetch-runtime: sha256 verified (${actualSha})`);

// 4. Распаковка (PowerShell обязателен на Windows).
const powershell = spawnSync(
  "powershell.exe",
  [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${stagePath}' -Force`,
  ],
  { encoding: "utf8" },
);
if (powershell.status !== 0) {
  fail(`Expand-Archive failed: ${String(powershell.stderr ?? "").slice(0, 400)}`);
}
const unpackedExe = join(stagePath, `node-v${NODE_VERSION}-win-x64`, "node.exe");
const unpackedLicense = join(stagePath, `node-v${NODE_VERSION}-win-x64`, "LICENSE");
if (!existsSync(unpackedExe)) fail("node.exe not found in the unpacked archive");

// 5. Кладём только node.exe и LICENSE в plugins/lot-map/runtime (legacy Windows-путь).
mkdirSync(runtimeDir, { recursive: true });
copyFileSync(unpackedExe, join(runtimeDir, "node.exe"));
if (existsSync(unpackedLicense)) {
  copyFileSync(unpackedLicense, join(runtimeDir, "LICENSE"));
} else {
  console.log("fetch-runtime: LICENSE not found in archive (notice: Node is MIT)");
}

const exeBytes = readFileSync(join(runtimeDir, "node.exe")).byteLength;
console.log(`fetch-runtime: LEGACY dev tool — Node нужен только для Windows-артефакта 0.3.5;`);
console.log(`fetch-runtime: universal-пакет 0.3.6 использует command "node" и этот шаг пропускает.`);
console.log(`fetch-runtime: node v${NODE_VERSION} placed in ${runtimeDir}`);
console.log(`fetch-runtime: node.exe size ${String(Math.round(exeBytes / (1024 * 1024)))} MiB — зафиксируйте размер в отчёте G1 (план §4)`);
rmSync(root, { recursive: true, force: true });
