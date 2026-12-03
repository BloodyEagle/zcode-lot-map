#!/usr/bin/env node
// Живой read-only семплер тестовой базы P-G6 (§5.5 задания 0.3.0).
// Пишет в JSONL только числа: число строк model_usage сессии, сколько из них
// незавершённые, встречающиеся статусы, возраст последнего обновления
// assistant-сообщения и число tool_usage в статусе running.
// Никаких текстов, идентификаторов и путей в выводе нет.
// Запуск: bun --install=force run scripts/db-live-sample.mjs <db.sqlite> <session-id> <out.jsonl>
// Выходной файл не должен существовать: существующий файл не усекается, прогон
// падает с явной ошибкой (F3).
import { DatabaseSync } from "node:sqlite";
import { appendFileSync, writeFileSync } from "node:fs";

const [dbPath, sessionIdArg, outPath] = process.argv.slice(2);
if (!dbPath || !sessionIdArg || !outPath) {
  throw new Error("Expected: <db.sqlite> <session-id|auto> <out.jsonl>");
}
// auto — ежеминутно брать новейшую interactive-сессию (новая ещё не сохранена).
const autoSession = sessionIdArg === "auto";

// Только чтение: mode=ro, без immutable — база живая (журнал delete).
const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 300 });
// wx: существующий файл не усекается — падаем с понятной ошибкой (F3).
try {
  writeFileSync(outPath, "", { flag: "wx" });
} catch (error) {
  throw new Error(`output file already exists, refusing to overwrite: ${outPath} (${String(error)})`);
}

function readSample() {
  const sessionId = autoSession
    ? (db
        .prepare("SELECT id FROM session WHERE task_type = 'interactive' AND time_deleted IS NULL ORDER BY time_created DESC LIMIT 1")
        .get()?.id ?? null)
    : sessionIdArg;
  if (sessionId === null) {
    return { ts: new Date().toISOString(), sessionKnown: false, modelUsageTotal: 0, modelUsageOpen: 0, modelUsageStatuses: [], assistantAgeMs: null, runningTools: 0 };
  }
  const total = db.prepare("SELECT count(*) AS n FROM model_usage WHERE session_id = ?").get(sessionId)?.n ?? 0;
  const open = db
    .prepare("SELECT count(*) AS n FROM model_usage WHERE session_id = ? AND completed_at IS NULL")
    .get(sessionId)?.n ?? 0;
  const statuses = db
    .prepare("SELECT DISTINCT status FROM model_usage WHERE session_id = ? AND status IS NOT NULL ORDER BY status")
    .all(sessionId)
    .map((row) => row.status);
  const message = db
    .prepare(
      `SELECT id, time_updated FROM message
       WHERE session_id = ? AND json_valid(data) = 1 AND json_extract(data, '$.role') = 'assistant'
       ORDER BY sequence DESC, time_created DESC, id DESC LIMIT 1`,
    )
    .get(sessionId);
  let assistantAgeMs = null;
  if (message !== undefined) {
    const part = db
      .prepare("SELECT MAX(time_updated) AS t FROM part WHERE session_id = ? AND message_id = ?")
      .get(sessionId, message.id);
    const newest = Math.max(message.time_updated ?? 0, part?.t ?? 0);
    if (Number.isFinite(newest) && newest > 0) assistantAgeMs = Math.max(0, Date.now() - newest);
  }
  const runningTools = db
    .prepare("SELECT count(*) AS n FROM tool_usage WHERE session_id = ? AND status = 'running'")
    .get(sessionId)?.n ?? 0;
  return {
    ts: new Date().toISOString(),
    sessionKnown: true,
    modelUsageTotal: total,
    modelUsageOpen: open,
    modelUsageStatuses: statuses,
    assistantAgeMs,
    runningTools,
  };
}

const timer = setInterval(() => {
  let row;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      row = readSample();
      break;
    } catch (error) {
      // SQLITE_BUSY на живой базе: короткий повтор, данные не подменяем.
      if (!/busy|locked/i.test(String(error))) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);
    }
  }
  if (row !== undefined) appendFileSync(outPath, `${JSON.stringify(row)}\n`);
}, 300);

process.on("SIGINT", () => {
  clearInterval(timer);
  db.close();
  process.exit(0);
});
console.log(`db-live-sample: started (interval 300ms, output ${outPath})`);
