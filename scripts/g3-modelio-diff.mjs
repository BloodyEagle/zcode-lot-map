#!/usr/bin/env node
// G3 (план §5): нормализованное сравнение фактических запросов провайдера
// из rollout-файлов одноразового профиля. Сравниваются tools + их схемы,
// system/developer, messages, вложения; отдельно — скан маркеров плагина.
// Печатает ТОЛЬКО названия различающихся полей, счётчики и хеш-префиксы —
// никаких тел запросов, заголовков, ключей и сырых ID.
// Запуск: node scripts/g3-modelio-diff.mjs profileRoot=C:\t\<g3-профиль> [label1=файл.jsonl ...]
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, basename } from "node:path";

const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const eq = a.indexOf("=");
  return eq < 0 ? [a, ""] : [a.slice(0, eq), a.slice(eq + 1)];
}));
const root = args.profileRoot;
if (!root) {
  console.error("usage: node scripts/g3-modelio-diff.mjs profileRoot=<dir>");
  process.exit(2);
}

const dir = join(root, ".zcode", "cli", "rollout");
const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
if (files.length === 0) {
  console.error("no rollout files in", dir);
  process.exit(2);
}

// Маркеры вклада плагина. Имя профиля и workspace не содержат «lot-map»,
// поэтому любое вхождение — сигнал (кроме canary в ходе с вложением).
const MARKERS = ["lot-map", "lot_map", "get_board", "dev-zcode", "ZCODE_PLUGIN", "G3QA-CANARY"];

const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 12);

// Маскировка различающегося сегмента: показываем ФОРМУ различия, не данные.
function mask(text) {
  return text
    .replace(/[0-9a-fA-F]{8,}/g, "⟪hex⟫")
    .replace(/\d+/g, "⟪n⟫")
    .slice(0, 100)
    .replace(/\s+/g, " ");
}

// Различие двух текстов: общий префикс/суффикс → средний сегмент.
function textDiff(a, b) {
  if (a === b) return null;
  let p = 0;
  const min = Math.min(a.length, b.length);
  while (p < min && a[p] === b[p]) p++;
  let s = 0;
  while (s < min - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const midA = a.slice(p, a.length - s);
  const midB = b.slice(p, b.length - s);
  return { at: p, a: mask(midA), b: mask(midB), aLen: midA.length, bLen: midB.length };
}

function partSignature(part) {
  // Подпись части сообщения: тип + хеш содержимого; для текста — хеш текста.
  const clone = { ...part };
  if (typeof clone.text === "string") {
    clone.textHash = sha(clone.text);
    delete clone.text;
  }
  return clone;
}

// Нормализованное представление одного model_io-запроса.
function describeRecord(rec) {
  const req = rec.request ?? {};
  const messages = req.messages ?? [];
  let body = req.body;
  let bodyKeys = [];
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { body = { __unparsed: true }; }
  }
  if (body && typeof body === "object") bodyKeys = Object.keys(body).sort();

  const msgsSig = messages.map((m) => ({
    role: m.role,
    parts: Array.isArray(m.content)
      ? m.content.map(partSignature)
      : { kind: typeof m.content, hash: sha(String(m.content ?? "")) },
    cacheControl: m.cacheControl ?? null,
  }));

  const toolNames = [...(req.toolNames ?? [])].sort();
  const tools = body?.tools;
  const toolsSig = Array.isArray(tools)
    ? tools.map((t) => ({ name: t?.name ?? t?.toolName ?? "«без имени»", sig: sha(JSON.stringify(t)) }))
    : undefined;

  // Вложения: части сообщений, которые не текст и не служебные блоки хода.
  const SERVICE = new Set(["text", "thinking", "redacted_thinking", "tool_use", "tool_result"]);
  const attachments = [];
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (!SERVICE.has(part?.type)) {
        attachments.push({ type: part?.type, name: part?.filename ?? part?.name ?? part?.mimeType ?? "?" });
      }
    }
  }

  // Скалярные поля body (не tools/system) — сравниваются построчно.
  const bodyScalars = {};
  if (body && typeof body === "object") {
    for (const [k, v] of Object.entries(body)) {
      if (k === "tools" || k === "system" || k === "messages") continue;
      bodyScalars[k] = sha(JSON.stringify(v));
    }
  }

  const blob = JSON.stringify({ body, messages: req.messages, toolNames: req.toolNames });
  const markers = {};
  for (const mk of MARKERS) {
    let count = 0, idx = 0;
    for (;;) {
      const hit = blob.indexOf(mk, idx);
      if (hit < 0) break;
      count++;
      idx = hit + mk.length;
    }
    if (count > 0) markers[mk] = count;
  }
  // Число вхождений canary с разбивкой: в тексте сообщения (ожидаемо) или вне его.
  return {
    file: rec.__file, querySource: rec.querySource, attempt: rec.attempt,
    model: rec.model ? `${rec.model.providerId}/${rec.model.modelId}` : "?",
    startedAt: rec.startedAt,
    toolNames,
    toolsSig,
    systemSig: body && "system" in body ? { hash: sha(JSON.stringify(body.system)), len: JSON.stringify(body.system).length } : null,
    msgsSig,
    msgsHash: sha(JSON.stringify(msgsSig)),
    attachments,
    bodyKeys,
    bodyScalars,
    markers,
  };
}

function loadFile(file) {
  const text = readFileSync(join(dir, file), "utf8");
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const rec = JSON.parse(line);
    rec.__file = file;
    out.push(rec);
  }
  return out;
}

// Сравнение двух описаний; возвращает список различий (только названия полей).
function diffDescriptions(a, b, out = [], path = "") {
  if (a === b) return out;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    out.push(path);
    return out;
  }
  const keys = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
  for (const k of keys) {
    if (k === "startedAt" || k === "file") continue; // заведомо нестабильные
    if (k === "toolNames" || k === "toolsSig") {
      const an = (a.toolNames ?? []).join(",");
      const bn = (b.toolNames ?? []).join(",");
      if (an !== bn) {
        const setA = new Set(a.toolNames ?? []), setB = new Set(b.toolNames ?? []);
        const onlyA = [...setA].filter((x) => !setB.has(x));
        const onlyB = [...setB].filter((x) => !setA.has(x));
        out.push(`tools: только в ${a.file}: ${JSON.stringify(onlyA)}; только в ${b.file}: ${JSON.stringify(onlyB)}`);
      }
      const sigA = JSON.stringify(a.toolsSig ?? null), sigB = JSON.stringify(b.toolsSig ?? null);
      if (sigA !== sigB) {
        const mA = new Map((a.toolsSig ?? []).map((t) => [t.name, t.sig]));
        const mB = new Map((b.toolsSig ?? []).map((t) => [t.name, t.sig]));
        const changed = [...mA.keys()].filter((n) => mB.has(n) && mB.get(n) !== mA.get(n));
        out.push(`tools/schemas: изменились схемы у ${JSON.stringify(changed)}`);
      }
      continue;
    }
    diffDescriptions(a?.[k], b?.[k], out, path ? `${path}.${k}` : k);
  }
  return out;
}

const byFile = new Map(files.map((f) => [f, loadFile(f)]));
const descriptions = [];
for (const [file, recs] of byFile) {
  for (const rec of recs) descriptions.push(describeRecord(rec));
}
descriptions.sort((x, y) => String(x.startedAt).localeCompare(String(y.startedAt)));

const mains = descriptions.filter((d) => d.querySource === "main_turn");
const titles = descriptions.filter((d) => d.querySource === "session_title");
const others = descriptions.filter((d) => d.querySource !== "main_turn" && d.querySource !== "session_title");

console.log(`Файлов rollout: ${files.length}; записей: main_turn=${mains.length} session_title=${titles.length} прочие=${others.length}`);
console.log("Порядок (по startedAt):");
for (const d of mains) {
  console.log(`  ${d.startedAt} ${d.file} model=${d.model} tools=${d.toolNames.length} system=${d.systemSig ? d.systemSig.hash : "-"} msgs=${d.msgsHash} attach=${d.attachments.length}`);
}

console.log("\n== Попарные различия main_turn (только названия полей) ==");
for (let i = 0; i < mains.length; i++) {
  for (let j = i + 1; j < mains.length; j++) {
    const diffs = diffDescriptions(mains[i], mains[j]);
    console.log(`[${i}↔${j}] ${basename(mains[i].file)} vs ${basename(mains[j].file)}: ${diffs.length === 0 ? "различий нет" : diffs.join(" | ")}`);
  }
}

// Различающиеся сегменты сообщений: показываем ФОРМУ, не содержимое.
function msgTexts(rec) {
  const body = rec.request.body;
  let sys = "";
  if (typeof body === "string") { try { sys = JSON.stringify(JSON.parse(body).system); } catch { sys = "?"; } }
  else if (body && typeof body === "object") sys = JSON.stringify(body.system);
  return { sys };
}

// Нестабильные поля: что именно различается, если system различается.
for (let i = 0; i < mains.length; i++) {
  for (let j = i + 1; j < mains.length; j++) {
    const a = mains[i].systemSig, b = mains[j].systemSig;
    if (a && b && a.hash !== b.hash) {
      const recA = byFile.get(mains[i].file).find((r) => r.querySource === "main_turn");
      const recB = byFile.get(mains[j].file).find((r) => r.querySource === "main_turn");
      const sysA = msgTexts(recA).sys;
      const sysB = msgTexts(recB).sys;
      const td = textDiff(sysA, sysB);
      console.log(`system[${i}↔${j}] различается: сегмент ${td?.aLen}/${td?.bLen} симв. на позиции ${td?.at}: «${td?.a}» vs «${td?.b}»`);
    }
  }
}

// Пользовательский ввод и системные блоки внутри messages: пары 0↔1 и 1↔2.
function msgSegment(rec, idx) {
  const m = rec.request.messages?.[idx];
  if (!m) return "«нет сообщения»";
  if (typeof m.content === "string") return mask(m.content);
  return JSON.stringify(m.content.map(partSignature)).slice(0, 120);
}
const r0 = byFile.get(mains[0].file).find((r) => r.querySource === "main_turn");
const r1 = byFile.get(mains[1].file).find((r) => r.querySource === "main_turn");
console.log("\n== Разбор пары контроль-1 ↔ контроль-2 (замаскированные сегменты) ==");
console.log("кол-во messages:", r0.request.messages.length, "vs", r1.request.messages.length);
for (let idx = 0; idx < Math.max(r0.request.messages.length, r1.request.messages.length); idx++) {
  const a = msgSegment(r0, idx), b = msgSegment(r1, idx);
  if (a !== b) console.log(`  msg[${idx}]: К1: «${a}» | К2: «${b}»`);
}
if (mains.length > 2) {
  const r2 = byFile.get(mains[2].file).find((r) => r.querySource === "main_turn");
  console.log("== Разбор пары контроль-2 ↔ ход-с-плагином (замаскированные сегменты) ==");
  for (let idx = 0; idx < Math.max(r1.request.messages.length, r2.request.messages.length); idx++) {
    const a = msgSegment(r1, idx), b = msgSegment(r2, idx);
    if (a !== b) console.log(`  msg[${idx}]: К2: «${a}» | П: «${b}»`);
  }
}

// Контекст вхождений маркеров (замаскированный, ±60 символов).
console.log("\n== Контекст вхождений маркеров ==");
for (const d of descriptions) {
  const rec = byFile.get(d.file).find((r) => r.querySource === d.querySource && r.attempt === d.attempt);
  const blob = JSON.stringify({ body: rec.request.body, messages: rec.request.messages, toolNames: rec.request.toolNames });
  for (const mk of MARKERS) {
    const hit = blob.indexOf(mk);
    if (hit >= 0) console.log(`  ${basename(d.file)} [${d.querySource}] «${mk}»: …${mask(blob.slice(Math.max(0, hit - 60), hit + mk.length + 60))}…`);
  }
}

console.log("\n== session_title (вторично) ==");
for (let i = 0; i < titles.length; i++) {
  for (let j = i + 1; j < titles.length; j++) {
    const diffs = diffDescriptions(titles[i], titles[j]);
    console.log(`[${i}↔${j}]: ${diffs.length === 0 ? "различий нет" : diffs.join(" | ")}`);
  }
}

console.log("\n== Скан маркеров плагина (вхождения в request целиком) ==");
let anyMarker = false;
for (const d of descriptions) {
  const parts = Object.entries(d.markers).map(([k, v]) => `${k}:${v}`);
  if (parts.length > 0) anyMarker = true;
  console.log(`  ${basename(d.file)} [${d.querySource}]: ${parts.length ? parts.join(", ") : "0"}`);
}
if (!anyMarker) console.log("  — ни одного вхождения во всех записях");

console.log("\n== Вложения (не-текстовые части сообщений) ==");
for (const d of mains) {
  console.log(`  ${basename(d.file)}: ${d.attachments.length === 0 ? "нет" : JSON.stringify(d.attachments)}`);
}
