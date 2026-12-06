#!/usr/bin/env node
// Сборка спайка этапа 1: бандл сервера + инлайн страницы.
// Запуск: npm run build [-- <новый каталог marketplace>].
// Без аргумента обновляет только бандлы в plugins/lot-map/.
// Универсальный пакет 0.3.6: один артефакт на все ОС, Node даёт хост (Desktop fallback),
// поэтому runtime/ в пакет не входит. Флаг --with-runtime — только явный dev-вариант
// для старого Windows-артефакта 0.3.5 (копирует plugins/lot-map/runtime/node.exe).
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sourceMarketplace = join(root, "plugins");
const argv = process.argv.slice(2);
const out = argv.find((arg) => !arg.startsWith("--"));
const withRuntime = argv.includes("--with-runtime");
const marketplace = out === undefined ? sourceMarketplace : resolve(out);
const plugin = join(marketplace, "lot-map");
const licensePolicy = JSON.parse(readFileSync(join(root, "scripts", "package-licenses.json"), "utf8"));
const htmlLimitBytes = JSON.parse(readFileSync(join(root, "contract.lock.json"), "utf8")).limits
  .htmlResourceBytes;

function auditBundle(label, result, allowBuiltins) {
  const outputs = Object.values(result.metafile.outputs);
  if (outputs.length !== 1 || result.outputFiles.length !== 1) {
    throw new Error(`unexpected esbuild output for ${label}`);
  }
  const [output] = outputs;
  const bundled = {};
  const embedded = {};

  function requireNotice(name, version) {
    if (!Object.hasOwn(licensePolicy.packages, name) || licensePolicy.packages[name] !== version) {
      throw new Error(`${label}: no reviewed license for ${name}@${version}`);
    }
  }

  for (const dependency of output.imports) {
    if (dependency.external && !(allowBuiltins && isBuiltin(dependency.path))) {
      throw new Error(`${label}: unpackaged external dependency ${dependency.path}`);
    }
  }
  for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
    if (bytesInOutput === 0) continue;
    const pkg = input.replaceAll("\\", "/").match(/^(?:.*\/)?node_modules\/((?:@[^/]+\/)?[^/]+)\//);
    if (!pkg) continue;
    const [dir, name] = pkg;
    const { version } = JSON.parse(readFileSync(resolve(root, dir, "package.json"), "utf8"));
    requireNotice(name, version);
    bundled[name] = { version, bytesInOutput: (bundled[name]?.bytesInOutput ?? 0) + bytesInOutput };

    // Published SDK chunks can already contain other packages, invisible to the outer metafile.
    const mapPath = resolve(root, `${input}.map`);
    if (!existsSync(mapPath)) continue;
    const { sources } = JSON.parse(readFileSync(mapPath, "utf8"));
    for (const source of sources) {
      if (!source.includes("/node_modules/")) continue;
      const origin = source.match(/\/\.pnpm\/([^/]+)\/node_modules\/((?:@[^/]+\/)?[^/]+)\//);
      if (!origin) throw new Error(`${label}: cannot attribute embedded source ${source}`);
      const [, storeEntry, embeddedName] = origin;
      const prefix = `${embeddedName.replace("/", "+")}@`;
      if (!storeEntry.startsWith(prefix)) throw new Error(`${label}: invalid embedded origin ${source}`);
      const embeddedVersion = storeEntry.slice(prefix.length).split("_", 1)[0];
      requireNotice(embeddedName, embeddedVersion);
      embedded[embeddedName] = embeddedVersion;
    }
  }
  return { bundled, embeddedMapSources: embedded };
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// 1. Сервер: единый ESM-бандл под поставляемый Node (node_modules не нужны).
const server = await build({
  absWorkingDir: root,
  entryPoints: [join(root, "src", "server", "main.ts")],
  outfile: join(sourceMarketplace, "lot-map", "server", "board-server.mjs"),
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  minify: false,
  sourcemap: false,
  legalComments: "none",
  metafile: true,
  write: false,
  logLevel: "warning",
});

// 2. Страница: IIFE-бандл, инлайнится в шаблон — один офлайн-файл без внешних ресурсов.
const page = await build({
  absWorkingDir: root,
  entryPoints: [join(root, "src", "ui", "bootstrap", "panel-app.ts")],
  bundle: true,
  platform: "browser",
  target: "es2022",
  format: "iife",
  minify: true,
  sourcemap: false,
  legalComments: "none",
  metafile: true,
  write: false,
  logLevel: "warning",
});
const serverAudit = auditBundle("server", server, true);
const uiAudit = auditBundle("ui", page, false);
const serverJs = server.outputFiles[0].contents;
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

const size = Buffer.byteLength(html, "utf8");
if (size > htmlLimitBytes) {
  throw new Error(`panel.html exceeds the package limit: ${String(size)} > ${String(htmlLimitBytes)} bytes`);
}

if (out !== undefined) {
  // An explicit staging path must be new; never replace an existing candidate.
  if (!existsSync(marketplace)) mkdirSync(marketplace, { recursive: true });
  // Universal package: manifest, README, licenses/NOTICE only. The built server/UI are
  // written to the staging tree below; runtime/ is never copied unless --with-runtime.
  const files = [
    "marketplace.json",
    "lot-map/.zcode-plugin/plugin.json",
    "lot-map/README.md",
    ...Object.keys(licensePolicy.files).map((file) => `lot-map/${file}`),
  ];
  if (withRuntime) {
    const runtimeExe = join(sourceMarketplace, "lot-map", "runtime", "node.exe");
    if (!existsSync(runtimeExe)) {
      throw new Error("--with-runtime: plugins/lot-map/runtime/node.exe not found (run scripts/fetch-runtime.mjs)");
    }
    files.push("lot-map/runtime/node.exe");
    if (existsSync(join(sourceMarketplace, "lot-map", "runtime", "LICENSE"))) {
      files.push("lot-map/runtime/LICENSE");
    }
  }
  for (const file of files) {
    const target = join(marketplace, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(sourceMarketplace, file), target);
  }
}
const serverPath = join(plugin, "server", "board-server.mjs");
const panelPath = join(plugin, "ui", "panel.html");
mkdirSync(dirname(serverPath), { recursive: true });
mkdirSync(dirname(panelPath), { recursive: true });
writeFileSync(serverPath, serverJs);
writeFileSync(panelPath, html);
console.log(`board-server.mjs: built; panel.html: ${String(size)} bytes (limit ${String(htmlLimitBytes)})`);
console.log(JSON.stringify({
  server: { sha256: sha256(serverJs), ...serverAudit },
  ui: { sha256: sha256(html), inlineJsSha256: sha256(pageJs), ...uiAudit },
}, null, 2));
