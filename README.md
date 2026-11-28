# zcode-lot-map

Порт lot-map на ZCode Desktop как MCP App: панель метаданных одного чата рядом
с чатом, без обращений к модели. План — [plan/lot-map-zcode-implementation-plan.md](plan/lot-map-zcode-implementation-plan.md).
Политики: ZCode Desktop panel only, без терминального рендера и LLM/token-накладки.

## Статус

Выполнены этапы 0–1 (контракт + спайковый пакет). Реальная история чатов **не
читается**; привязка (G2), модельный дифф (G3) и SQLite-адаптер (G4) — этапы 2–3.

## Структура

| Каталог | Назначение |
|---|---|
| `contract.lock.json` | Локфайл интегратора: DTO `BoardSnapshotV1/1`, перечисления, правила, baseline, канарки |
| `src/contracts/` | Типы DTO + zod-guard (`board-snapshot.ts`), константы RPC (`rpc.ts`) |
| `fixtures/` | Синтетические фикстуры: `valid/` (канонические снимки), `invalid/` (нарушения контракта с канарками) — см. `fixtures/README.md` |
| `src/server/` | `transport/server-factory.ts` (регистрации), `main.ts` (stdio-вход), `board/binding-snapshot.ts` (синтетический снимок для этапа 2) |
| `src/ui/` | `bootstrap/panel-app.ts` (страница: handlers до connect, capability check, первый app-only запрос), `panel-template.html` |
| `plugins/` | Поставка: `marketplace.json` + `lot-map/.zcode-plugin/plugin.json`; артефакты сборки и runtime кладутся сюда |
| `scripts/` | `build-spike.mjs`, `fetch-runtime.mjs`, `check-package.mjs`, `print-descriptor.mjs`, `leak-guard.mjs` |
| `docs/g1-manual-checklist.md` | Шаги ручной проверки G1 в Desktop |

## Команды

```sh
npm install && npm run build && npm run fetch-runtime && npm run check-package
npm run print-descriptor
```

Ручная установка и проверка — `docs/g1-manual-checklist.md`. Не запускать ничего
из workspace как плагин: установленная копия живёт в кеше ZCode.

## Границы (не входить без отдельного решения)

- Никаких model-visible инструментов, skills, commands, hooks, agents, MCP
  instructions; sampling / `ui/message` / `ui/update-model-context` не вызываются.
- Открытие страницы, `initialize`, discovery — без чтения БД и таймеров.
- В stdout сервера только протокол; логи — короткие коды без путей.
- Не править `contract.lock.json` без согласования с потребителями (план §2).
