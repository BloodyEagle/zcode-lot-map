# Фикстуры lot-map (этап 0, синтетические)

Все данные здесь синтетические. Реальная БД, конфиги, токены и rollout пользователя
в проект не копируются (план §3.4).

- `valid/` — канонические снимки `BoardSnapshotV1`; каждый должен проходить
  `parseBoardSnapshotV1` из `src/contracts/board-snapshot.ts`.
- `invalid/` — нарушения контракта; каждый файл должен быть **отклонён** guard'ом.
- Канарки (см. `contract.lock.json → canaries`) лежат в запрещённых полях invalid-фикстур.
  В ответах, DOM, ошибках, логах и ресурсах их быть не должно — это проверяет
  `scripts/check-package.mjs` по собранному пакету.

## Валидные сценарии

| Файл | Сценарий | Ключевая семантика |
|---|---|---|
| `scenario-a-bound.json` | Чат A привязан | Базовый снимок; **используется как константа спайка этапа 1** (`src/server/board/constant-snapshot.ts`). Длинный вызов bash — `running`, чтение файла — мгновенный `done`. |
| `scenario-b-bound.json` | Чат B (та же папка, что A) | Ошибка модельного шага → станция `model: attention`. A и B не пересекаются — матрица привязки этапа 2 (G2). |
| `scenario-c-selected.json` | Чат C (другая папка) | `mode: selected` — явно выбранный чат. C не доступен из A/B. |
| `unbound-waiting.json` | Новый чат до первого сообщения | `bind.status: waiting` — «ожидание сохранения», не «не удалось привязать»; событий нет, повтор после появления метаданных. |
| `unbound-failed.json` | Привязка не удалась | `bind.status: failed` + короткая причина `failReason` без деталей. |
| `empty-history.json` | Привязанный чат без истории | Привязка есть, событий нет; все станции `unknown`. |
| `long-call-running.json` | Длинный вызов | `running` без `endedAt`, `durationMs` отсутствует (нет обеих границ). |
| `instant-call.json` | Мгновенный вызов | `startedAt == endedAt`, `durationMs: 0` — обе границы из одного источника. |
| `unknown-tool.json` | Неизвестный tool | Произвольная строка не становится подписью: `station: other`, `labelKey: station.other`. |
| `status-conflict.json` | Конфликт статусов | Итог после правила `terminal > running` (`part running` vs `tool_usage terminal` → `done`). Переход terminal→running не считается обычным переходом. |
| `two-model-attempts.json` | Две попытки модели | Первая попытка `error`, итоговый шаг `done`; станция по последнему подтверждённому результату. |
| `missing-optional.json` | Нет optional-полей | Нет `aggregates`, нет `degrade`, `eventsLimit: null`. |
| `stale-epoch.json` | Поздний ответ / старое поколение | Тот же `epoch`, что у A, но `availability: stale`; клиент обязан отбрасывать снимок, чей `epoch` не совпал с текущим поколением, и игнорировать поздний ответ. |

## Invalid-фикстуры (guard обязан отклонить)

| Файл | Нарушение | Слой |
|---|---|---|
| `unknown-top-level-fields.json` | Лишние поля верхнего уровня с канарками (`sessionId`, `directory`, `promptText`) | zod strictObject |
| `event-forbidden-fields.json` | Лишние поля события с канарками (`rawToolName`, `toolArguments`, `mcpServer`) | zod strictObject |
| `label-key-not-enum.json` | `labelKey` вне закрытого перечня | zod enum |
| `status-not-enum.json` | `status: "success"` вне перечня | zod enum |
| `time-format-invalid.json` | Время не ISO-8601 UTC | zod regex |
| `ring-zero-fill.json` | Кольцо `unknown` с числами (нулевое заполнение вместо отсутствия данных) | refine |
| `revision-negative.json` | Отрицательный `revision` | zod int/min |
| `station-set-incomplete.json` | 9 станций вместо 10 | zod length + refine |
| `corrupted-truncated.json` | Повреждённый (обрезанный) JSON | JSON.parse |
| `leak-uuid-event-key.json` | Внутренний UUID в ключе события: **проходит zod** (матчится opaque-паттерном), ловится отдельным слоем leak-guard | leak-guard (`scripts/leak-guard.mjs`, паттерн `uuid`) |

## Инварианты (полный список — contract.lock.json → rules)

- Нет данных → `unknown`, а не ноль.
- Неизвестное имя инструмента → `other`; подписи только из закрытого перечня `labelKey`.
- Права (`denied`) и инструментальная ошибка (`error`) — разные состояния.
- `durationMs` — только обе границы из одного проверенного источника.
- `revision` монотонен внутри `epoch`; время чтения в сравнении ревизий не участвует.
- Снимок содержит ровно 10 станций в каноническом порядке.
