# zcode-lot-map

Порт lot-map на ZCode Desktop как MCP App: панель метаданных одного чата рядом
с чатом, без обращений к модели. План — [plan/lot-map-zcode-implementation-plan.md](plan/lot-map-zcode-implementation-plan.md).
Политики: ZCode Desktop panel only, без терминального рендера и LLM/token-накладки.

## Статус

Этапы 0–3 закрыты: контракт, привязка (G2/G3), SQLite-адаптер (G4) и доставка
обновлений (G5) работают на реальных данных только для чтения. Текущий этап —
графическая карта станций (план §7): SVG-карта как основной вид, лента событий,
переключение «Карта / Список», расширенная классификация инструментов.
Текущий кандидат — `0.3.2`: граница значка по сообщению пользователя
(`kind=userMessage`), отдельное предложение «Обновить» в подсказке при отказе RPC.
[Сводка приёмки](docs/mvp-032-acceptance-summary.md) описывает проверку на Desktop
и её ограничения.

## Структура

| Каталог | Назначение |
|---|---|
| `contract.lock.json` | Локфайл интегратора: DTO `BoardSnapshotV1/1`, перечисления, правила, baseline, канарки |
| `src/contracts/` | Типы DTO + zod-guard (`board-snapshot.ts`), константы RPC (`rpc.ts`) |
| `fixtures/` | Синтетические фикстуры: `valid/` (канонические снимки), `invalid/` (нарушения контракта с канарками) — см. `fixtures/README.md` |
| `src/server/` | `transport/server-factory.ts` (регистрации), `main.ts` (stdio-вход), `db/` (read-only SQLite), `board/` (снимок + классификация инструментов) |
| `src/ui/` | `bootstrap/panel-app.ts` (страница: RPC/жизненный цикл, тема, i18n), `map/board-map.ts` (геометрия и SVG-карта), `panel-template.html` |
| `plugins/` | Исходные манифесты и место артефактов локальной сборки: `marketplace.json` + `lot-map/.zcode-plugin/plugin.json`. Может содержать старые бандлы, поэтому как источник установки не используется |
| `scripts/` | `build-spike.mjs`, `fetch-runtime.mjs`, `check-package.mjs`, `print-descriptor.mjs`, `leak-guard.mjs` |
| `docs/g1-manual-checklist.md` | Шаги ручной проверки G1 в Desktop |

## Команды

```sh
npm install && npm run build && npm run fetch-runtime && npm run check-package
npm run print-descriptor
```

Ручная установка и проверка — `docs/g1-manual-checklist.md`. Не запускать ничего
из workspace как плагин: установленная копия живёт в кеше ZCode.

## Установка

Источник установки — корень утверждённого каталога кандидата с `marketplace.json`
(например `<candidate-dir>\marketplace`), а не исходный
`plugins/` и не подпапка `lot-map/`. Корень добавляется через UI
(Plugin Marketplace → Marketplace sources), затем Install/Update для `lot-map`.
Публичное распространение не объявляется.

## Границы (не входить без отдельного решения)

- Никаких model-visible инструментов, skills, commands, hooks, agents, MCP
  instructions; sampling / `ui/message` / `ui/update-model-context` не вызываются.
- Открытие страницы, `initialize`, discovery — без чтения БД и таймеров.
- В stdout сервера только протокол; логи — короткие коды без путей.
- Не править `contract.lock.json` без согласования с потребителями (план §2).
