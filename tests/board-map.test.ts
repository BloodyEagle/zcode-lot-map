import { describe, expect, it } from "vitest";
import { parseBoardSnapshotV1, STATION_ORDER, type BoardEventV1, type BoardSnapshotV1 } from "../src/contracts/board-snapshot";
import { normalizeModelName } from "../src/server/board/board-snapshot-provider";
import { computeMotion, manualPulseMotion, resolveMapLayout } from "../src/ui/map/board-map";

function snapshot(overrides: Partial<BoardSnapshotV1> = {}): BoardSnapshotV1 {
  return parseBoardSnapshotV1({
    schemaVersion: 1,
    epoch: "s-01234567",
    revision: 1,
    mode: "unbound",
    availability: "ok",
    bind: { status: "failed", failReason: "no-call-metadata" },
    coverage: { eventsLimit: 500, truncatedEvents: false, windowFrom: null, windowTo: null },
    stations: STATION_ORDER.map((id) => ({ id, status: "idle" as const, lastActivityAt: null })),
    events: [],
    ring: null,
    ...overrides,
  });
}

function event(overrides: Partial<BoardEventV1> = {}): BoardEventV1 {
  return {
    key: "e-1",
    kind: "toolCall",
    station: "shell",
    labelKey: "tool.bash",
    status: "running",
    startedAt: "2026-01-02T03:04:05.000Z",
    endedAt: null,
    ...overrides,
  };
}

describe("resolveMapLayout", () => {
  it("wide от 640, compact от 400, иначе narrow", () => {
    expect(resolveMapLayout(640)).toBe("wide");
    expect(resolveMapLayout(1200)).toBe("wide");
    expect(resolveMapLayout(639)).toBe("compact");
    expect(resolveMapLayout(400)).toBe("compact");
    expect(resolveMapLayout(399)).toBe("narrow");
    expect(resolveMapLayout(0)).toBe("narrow");
  });
});

describe("computeMotion", () => {
  it("нет предыдущего снимка, другая epoch, ревизия не выросла, деградация — null", () => {
    const next = snapshot();
    expect(computeMotion(null, next)).toBeNull();
    expect(computeMotion(snapshot({ epoch: "s-old" }), next)).toBeNull();
    expect(computeMotion(snapshot({ revision: 2 }), next)).toBeNull();
    expect(computeMotion(snapshot({ availability: "busy" }), next)).toBeNull();
    expect(computeMotion(snapshot(), snapshot({ availability: "stale" }))).toBeNull();
  });

  it("новое событие — пополнение станции и пульс", () => {
    const previous = snapshot({ revision: 1 });
    const next = snapshot({ revision: 2, events: [event({ key: "e-1", station: "shell" })] });
    const motion = computeMotion(previous, next);
    expect(motion).not.toBeNull();
    expect(motion?.started.shell).toBe(1);
    expect(motion?.started.files).toBe(0);
    expect(motion?.changed.has("shell")).toBe(true);
    expect(motion?.workBefore).toBe(false);
    expect(motion?.workAfter).toBe(true);
  });

  it("переход в terminal — завершение; error/denied считаются ошибкой", () => {
    const previous = snapshot({ revision: 1, events: [event({ key: "e-1", status: "running" })] });
    const next = snapshot({
      revision: 2,
      events: [event({ key: "e-1", status: "error", endedAt: "2026-01-02T03:04:06.000Z" })],
    });
    const motion = computeMotion(previous, next);
    expect(motion?.ended.shell.total).toBe(1);
    expect(motion?.ended.shell.errors).toBe(1);
    expect(motion?.started.shell).toBe(0);
  });

  it("смена статуса станции добавляет её в changed", () => {
    const previous = snapshot({ revision: 1 });
    const next = snapshot({
      revision: 2,
      stations: STATION_ORDER.map((id) => ({
        id,
        status: id === "files" ? ("active" as const) : ("idle" as const),
        lastActivityAt: null,
      })),
    });
    expect(computeMotion(previous, next)?.changed.has("files")).toBe(true);
  });
});

describe("manualPulseMotion", () => {
  it("один пульс на выбранную станцию", () => {
    const motion = manualPulseMotion("network");
    expect(motion.started.network).toBe(1);
    expect(motion.changed).toEqual(new Set(["network"]));
    expect(motion.workBefore).toBe(true);
    expect(motion.workAfter).toBe(true);
    for (const id of STATION_ORDER) {
      expect(motion.ended[id].total).toBe(0);
    }
  });
});

describe("normalizeModelName", () => {
  it("последний сегмент пути, без даты и лишнего хвоста", () => {
    expect(normalizeModelName("vendor/model-20260102")).toBe("model");
    expect(normalizeModelName("vendor/model-2026-01-02")).toBe("model");
    expect(normalizeModelName("vendor/model")).toBe("model");
    expect(normalizeModelName("model")).toBe("model");
    expect(normalizeModelName("  vendor/model  ")).toBe("model");
  });

  it("null/undefined/пусто — null", () => {
    expect(normalizeModelName(null)).toBeNull();
    expect(normalizeModelName(undefined)).toBeNull();
    expect(normalizeModelName("")).toBeNull();
    expect(normalizeModelName("   ")).toBeNull();
    expect(normalizeModelName("/")).toBeNull();
  });

  it("длина ограничена 80 символами", () => {
    expect(normalizeModelName("a".repeat(100))).toHaveLength(80);
  });
});
