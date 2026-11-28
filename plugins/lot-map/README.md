# lot-map — спайковый пакет для ZCode Desktop (этап 1, G1)

Пакет поставляется через локальный marketplace: корень `plugins/` этого workspace
(см. `docs/g1-manual-checklist.md`).

## Состав

- `.zcode-plugin/plugin.json` — манифест: один stdio-сервер `board`, один surface
  `board` (`ui://lot-map/panel.html`, `availability: "session"`).
- `server/board-server.mjs` — собранный бандл (`scripts/build-spike.mjs`).
  В stdout только протокол MCP; при невозможности прочитать ресурс — короткий код
  в stderr и выход.
- `ui/panel.html` — статическая страница, офлайн, без внешних ресурсов.
- `runtime/node.exe` — поставляемый Windows x64 рантайм (скачивается
  `scripts/fetch-runtime.mjs`; в исходники не входит).

## Границы спайка

- Один app-only RPC `get_board` (`_meta.ui.visibility: ["app"]`) возвращает
  фиксированный снимок `BoardSnapshotV1` (фикстура `fixtures/valid/scenario-a-bound.json`).
- Не вызывает sampling, `ui/message`, `ui/update-model-context`; не регистрирует
  model-visible инструменты, skills, commands, hooks, agents, MCP instructions.
- Открытие страницы, `initialize`, `tools/list`, `resources/list` не открывают БД
  и не создают таймеров; БД в спайке не существует вовсе.
- Текущий workspace не исполняется: установленная копия живёт в кеше плагинов.

## Проверка перед установкой

```sh
node scripts/check-package.mjs
node scripts/print-descriptor.mjs
```

`print-descriptor` печатает фактический wire-дескриптор `get_board` —
visibility обязана быть строго `["app"]`.
