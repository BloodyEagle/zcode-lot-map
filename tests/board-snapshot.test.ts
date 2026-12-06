import { describe, expect, it } from "vitest";
import {
  BoardSnapshotParseError,
  MAX_EVENTS_PER_SNAPSHOT,
  parseBoardSnapshotV1,
  safeParseBoardSnapshotV1,
  STATION_ORDER,
  type BoardEventV1,
  type BoardSnapshotV1,
} from "../src/contracts/board-snapshot";

function stations() {
  return STATION_ORDER.map((id) => ({ id, status: "idle" as const, lastActivityAt: null }));
}

function validSnapshot(): BoardSnapshotV1 {
  return {
    schemaVersion: 1,
    epoch: "s-01234567",
    revision: 3,
    mode: "unbound",
    availability: "ok",
    bind: { status: "failed", failReason: "no-call-metadata" },
    coverage: { eventsLimit: 500, truncatedEvents: false, windowFrom: null, windowTo: null },
    stations: stations(),
    events: [],
    ring: null,
  };
}

function event(overrides: Partial<BoardEventV1> = {}): BoardEventV1 {
  return {
    key: "e-1",
    kind: "toolCall",
    station: "shell",
    labelKey: "tool.bash",
    status: "done",
    startedAt: "2026-01-02T03:04:05.000Z",
    endedAt: "2026-01-02T03:04:06.000Z",
    ...overrides,
  };
}

describe("parseBoardSnapshotV1 / safeParseBoardSnapshotV1", () => {
  it("валидный снимок разбирается и возвращается как есть", () => {
    const snapshot = validSnapshot();
    expect(parseBoardSnapshotV1(snapshot)).toEqual(snapshot);
    expect(safeParseBoardSnapshotV1(snapshot)).toEqual({ ok: true, snapshot });
  });

  it("неизвестное поле отклоняется", () => {
    const value = { ...validSnapshot(), extra: true };
    expect(() => parseBoardSnapshotV1(value)).toThrow(BoardSnapshotParseError);
    expect(safeParseBoardSnapshotV1(value).ok).toBe(false);
  });

  it("станции обязаны быть каноническим набором в каноническом порядке", () => {
    const reordered = validSnapshot();
    reordered.stations = [...reordered.stations.slice(1), reordered.stations[0]];
    const result = safeParseBoardSnapshotV1(reordered);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.join("\n")).toContain("canonical");
  });

  it("дубль ключа события отклоняется", () => {
    const snapshot = validSnapshot();
    snapshot.events = [event(), event()];
    expect(safeParseBoardSnapshotV1(snapshot).ok).toBe(false);
  });

  it("подпись station.* должна совпадать со станцией события", () => {
    const snapshot = validSnapshot();
    snapshot.events = [event({ key: "e-1", station: "shell", labelKey: "station.files" })];
    expect(safeParseBoardSnapshotV1(snapshot).ok).toBe(false);
  });

  it("endedAt раньше startedAt отклоняется", () => {
    const snapshot = validSnapshot();
    snapshot.events = [
      event({
        startedAt: "2026-01-02T03:04:06.000Z",
        endedAt: "2026-01-02T03:04:05.000Z",
      }),
    ];
    expect(safeParseBoardSnapshotV1(snapshot).ok).toBe(false);
  });

  it("unbound не может иметь bind.status ok", () => {
    const snapshot = validSnapshot();
    snapshot.bind = { status: "ok" };
    expect(safeParseBoardSnapshotV1(snapshot).ok).toBe(false);
  });

  it("кольцо: measured требует numerator+denominator, unknown запрещает их", () => {
    const measured = validSnapshot();
    measured.ring = { status: "measured", numerator: 25, denominator: 100 };
    expect(safeParseBoardSnapshotV1(measured).ok).toBe(true);

    const unknownWithNumbers = validSnapshot();
    unknownWithNumbers.ring = { status: "unknown", numerator: 25, denominator: 100 };
    expect(safeParseBoardSnapshotV1(unknownWithNumbers).ok).toBe(false);

    const measuredWithoutDenominator = validSnapshot();
    measuredWithoutDenominator.ring = { status: "measured", numerator: 25 };
    expect(safeParseBoardSnapshotV1(measuredWithoutDenominator).ok).toBe(false);
  });

  it("лимит событий — MAX_EVENTS_PER_SNAPSHOT", () => {
    const snapshot = validSnapshot();
    snapshot.events = Array.from({ length: MAX_EVENTS_PER_SNAPSHOT }, (_, index) =>
      event({ key: `e-${index}` }),
    );
    expect(safeParseBoardSnapshotV1(snapshot).ok).toBe(true);

    snapshot.events = [...snapshot.events, event({ key: "overflow" })];
    expect(safeParseBoardSnapshotV1(snapshot).ok).toBe(false);
  });
});
