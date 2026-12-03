# zcode-lot-map

Порт lot-map на ZCode Desktop как MCP App: панель метаданных одного чата рядом
с чатом, без обращений к модели. План — [plan/lot-map-zcode-implementation-plan.md](plan/lot-map-zcode-implementation-plan.md).
Политики: ZCode Desktop panel only, без терминального рендера и LLM/token-накладки.

## Статус

Этапы 0–3 закрыты: контракт, привязка (G2/G3), SQLite-адаптер (G4) и доставка
обновлений (G5) работают на реальных данных только для чтения. Текущий этап —
графическая карта станций (план §7): SVG-карта как основной вид, лента событий,
переключение «Карта / Список», расширенная классификация инструментов.
Опубликованный релиз — [v0.3.3](https://github.com/BloodyEagle/zcode-lot-map/releases/tag/v0.3.3)
с архивом `lot-map-0.3.3-windows-x64.zip` и `SHA256SUMS.txt`: компактная
радиальная карта от 400 px и измеренное кольцо контекста. Предыдущая версия —
[v0.3.2](https://github.com/BloodyEagle/zcode-lot-map/releases/tag/v0.3.2).
В сайдбаре Desktop панель имеет ширину около 405 px — по умолчанию видна
компактная радиальная карта «модель в центре» (400–639 px); от 640 px — широкая,
ниже 400 px — узкая.

### Кольцо контекста — приближение

Индикатор контекста у выбора модели считает сам ZCode; плагин не читает ни
окно модели, ни выходные токены. Показанное кольцо — измеренное приближение:
числитель — `input_tokens` последнего **завершённого** основного хода,
знаменатель — окно модели из настройки `contextWindow` (токены). Кольцо не
равно индикатору хоста и обновляется только по завершении хода. Без настройки
или без завершённого хода — «нет данных».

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

Готовый пакет публикуется в релизе
[v0.3.3](https://github.com/BloodyEagle/zcode-lot-map/releases/tag/v0.3.3):

1. Скачать `lot-map-0.3.3-windows-x64.zip` и `SHA256SUMS.txt` со страницы релиза.
2. Сверить SHA-256 архива с `SHA256SUMS.txt`.
3. Распаковать архив; корень маркетплейса — каталог с `marketplace.json`.
4. Добавить этот корень через UI (Plugin Marketplace → Marketplace sources), затем Install/Update для `lot-map`.
5. В настройках плагина задать `sessionDbPath` — полный абсолютный путь к SQLite-базе сессий своего профиля (например `C:\<profile>\.zcode\cli\db\db.sqlite`). Там же можно задать `contextWindow` — размер окна контекста модели в токенах (например `200000`); без него кольцо контекста остаётся «нет данных».
6. Открыть панель «Карта чата» рядом с сохранённым чатом.

Локальная сборка — тот же путь для разработчика: источник установки берётся из
каталога кандидата с `marketplace.json` (например `<candidate-dir>\marketplace`), а не
исходного `plugins/` и не подпапки `lot-map/`. Порядок сборки — в «Команды» и
[docs/g1-manual-checklist.md](docs/g1-manual-checklist.md).

## Границы (не входить без отдельного решения)

- Никаких model-visible инструментов, skills, commands, hooks, agents, MCP
  instructions; sampling / `ui/message` / `ui/update-model-context` не вызываются.
- Открытие страницы, `initialize`, discovery — без чтения БД и таймеров.
- В stdout сервера только протокол; логи — короткие коды без путей.
- Не править `contract.lock.json` без согласования с потребителями (план §2).
