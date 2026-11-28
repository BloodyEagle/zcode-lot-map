import scenarioA from "../../../fixtures/valid/scenario-a-bound.json" with { type: "json" };
import { parseBoardSnapshotV1 } from "../../contracts/board-snapshot";
import type { BoardSnapshotV1 } from "../../contracts/board-snapshot";
import { epochForSessionId, type CallBinding } from "../binding/bind-from-call-meta";

/**
 * Снимки этапа 2: содержимое по-прежнему фикстурное (SQLite-адаптера ещё нет),
 * но выдача управляется привязкой из метаданных текущего tools/call.
 *
 * Привязанный чат получает каноническую фикстуру A с эпохой, выведенной из
 * проверенного ID: два чата одной папки различимы по epoch, сам ID в DTO и UI
 * не входит. Доказанный отказ — пустой unbound-снимок с кодом причины:
 * «почти верная» история не показывается никогда (план §1).
 */

const boundTemplate: BoardSnapshotV1 = parseBoardSnapshotV1(scenarioA);

const unboundTemplate: BoardSnapshotV1 = parseBoardSnapshotV1({
  ...boundTemplate,
  epoch: "unbound",
  revision: 0,
  mode: "unbound",
  bind: { status: "failed", failReason: "no-call-metadata" },
  stations: boundTemplate.stations.map((station) => ({
    ...station,
    status: "unknown",
    lastActivityAt: null,
  })),
  events: [],
});

/** Один снимок на один вызов: привязка проверяется при каждом чтении. */
export function snapshotForBinding(binding: CallBinding): BoardSnapshotV1 {
  const candidate: BoardSnapshotV1 =
    binding.status === "ok"
      ? { ...boundTemplate, epoch: epochForSessionId(binding.sessionId) }
      : { ...unboundTemplate, bind: { status: "failed", failReason: binding.failReason } };
  // Защита поставки: снимок вне контракта не выдаётся — RPC падает вместо
  // передачи «почти верного» DTO (план §5, отрицательные проверки хоста).
  return parseBoardSnapshotV1(candidate);
}
