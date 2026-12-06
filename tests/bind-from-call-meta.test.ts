import { describe, expect, it } from "vitest";
import {
  bindFromCallMeta,
  epochForSessionId,
  KNOWN_RUNTIME_SCOPE,
  REQUEST_CONTEXT_META_KEY,
} from "../src/server/binding/bind-from-call-meta";

const okMeta = {
  session_id: "session-abc",
  [REQUEST_CONTEXT_META_KEY]: { session_id: "session-abc" },
  runtime_scope: KNOWN_RUNTIME_SCOPE,
};

describe("epochForSessionId", () => {
  it("s- + 8 hex SHA-256, детерминированно", () => {
    const epoch = epochForSessionId("session-abc");
    expect(epoch).toMatch(/^s-[0-9a-f]{8}$/);
    expect(epochForSessionId("session-abc")).toBe(epoch);
    expect(epochForSessionId("session-abc")).not.toBe(epochForSessionId("session-other"));
  });
});

describe("bindFromCallMeta", () => {
  it("корректные метаданные — ok с непрозрачным epoch", () => {
    expect(bindFromCallMeta(okMeta)).toEqual({
      status: "ok",
      sessionId: "session-abc",
      epoch: epochForSessionId("session-abc"),
    });
  });

  it("нет оболочки/не объект — no-call-metadata", () => {
    expect(bindFromCallMeta(null)).toEqual({ status: "failed", failReason: "no-call-metadata" });
    expect(bindFromCallMeta("строка")).toEqual({ status: "failed", failReason: "no-call-metadata" });
    expect(bindFromCallMeta({})).toEqual({ status: "failed", failReason: "no-call-metadata" });
  });

  it("только одна из двух форм — unsupported-host", () => {
    expect(bindFromCallMeta({ session_id: "s", runtime_scope: KNOWN_RUNTIME_SCOPE })).toEqual({
      status: "failed",
      failReason: "unsupported-host",
    });
    expect(
      bindFromCallMeta({
        [REQUEST_CONTEXT_META_KEY]: { session_id: "s" },
        runtime_scope: KNOWN_RUNTIME_SCOPE,
      }),
    ).toEqual({ status: "failed", failReason: "unsupported-host" });
  });

  it("сломанная оболочка второй формы — unsupported-host", () => {
    expect(
      bindFromCallMeta({ session_id: "s", [REQUEST_CONTEXT_META_KEY]: 42, runtime_scope: "main" }),
    ).toEqual({ status: "failed", failReason: "unsupported-host" });
  });

  it("конфликт копий sessionId — conflicting-metadata", () => {
    expect(
      bindFromCallMeta({
        session_id: "s1",
        [REQUEST_CONTEXT_META_KEY]: { session_id: "s2" },
        runtime_scope: KNOWN_RUNTIME_SCOPE,
      }),
    ).toEqual({ status: "failed", failReason: "conflicting-metadata" });
  });

  it("непустая строка sessionId — invalid-metadata-type", () => {
    expect(
      bindFromCallMeta({
        session_id: "",
        [REQUEST_CONTEXT_META_KEY]: { session_id: "" },
        runtime_scope: KNOWN_RUNTIME_SCOPE,
      }),
    ).toEqual({ status: "failed", failReason: "invalid-metadata-type" });
    expect(
      bindFromCallMeta({
        session_id: 7,
        [REQUEST_CONTEXT_META_KEY]: { session_id: 7 },
        runtime_scope: KNOWN_RUNTIME_SCOPE,
      }),
    ).toEqual({ status: "failed", failReason: "invalid-metadata-type" });
  });

  it("remote_session_id — not-local (или неверный тип)", () => {
    expect(bindFromCallMeta({ ...okMeta, remote_session_id: "r" })).toEqual({
      status: "failed",
      failReason: "not-local",
    });
    expect(bindFromCallMeta({ ...okMeta, remote_session_id: 7 })).toEqual({
      status: "failed",
      failReason: "invalid-metadata-type",
    });
  });

  it("отсутствует/неверный runtime_scope — unsupported-host / invalid-metadata-type", () => {
    const { runtime_scope: _scope, ...noScope } = okMeta;
    expect(bindFromCallMeta(noScope)).toEqual({ status: "failed", failReason: "unsupported-host" });
    expect(bindFromCallMeta({ ...okMeta, runtime_scope: "side" })).toEqual({
      status: "failed",
      failReason: "unsupported-host",
    });
    expect(bindFromCallMeta({ ...okMeta, runtime_scope: 7 })).toEqual({
      status: "failed",
      failReason: "invalid-metadata-type",
    });
  });
});
