import { describe, expect, it } from "vitest";
import {
  defaultDbCandidate,
  resolveContextWindow,
  resolveDbPath,
  resolveMotionMode,
} from "../src/server/db/db-path";

describe("resolveDbPath", () => {
  it("пусто — auto", () => {
    expect(resolveDbPath({})).toEqual({ kind: "auto" });
    expect(resolveDbPath({ ZCODE_SESSION_DB_PATH: "   " })).toEqual({ kind: "auto" });
  });

  it("непустая строка — явный путь (ZCODE_SESSION_DB_PATH в приоритете)", () => {
    expect(resolveDbPath({ ZCODE_SESSION_DB_PATH: "C:\\db.sqlite" })).toEqual({
      kind: "path",
      path: "C:\\db.sqlite",
      source: "env",
    });
    expect(
      resolveDbPath({ ZCODE_SESSION_DB_PATH: "first", ZCODE_SESSION_DB: "second" }),
    ).toEqual({ kind: "path", path: "first", source: "env" });
    expect(resolveDbPath({ ZCODE_SESSION_DB: "second" })).toEqual({
      kind: "path",
      path: "second",
      source: "env",
    });
  });

  it("off (без учёта регистра и пробелов) — явный отказ", () => {
    expect(resolveDbPath({ ZCODE_SESSION_DB_PATH: " Off " })).toEqual({ kind: "off" });
  });
});

describe("defaultDbCandidate", () => {
  it("стандартный путь активного профиля", () => {
    expect(defaultDbCandidate("C:\\Users\\u")).toBe(
      ["C:\\Users\\u", ".zcode", "cli", "db", "db.sqlite"].join("\\"),
    );
  });
});

describe("resolveMotionMode", () => {
  it("true/1/on/always → always; reduce → reduce", () => {
    for (const value of ["true", "1", "on", "TRUE", " always "]) {
      expect(resolveMotionMode({ ZCODE_LOT_MAP_MOTION: value })).toEqual({
        mode: "always",
        source: "env",
      });
    }
    expect(resolveMotionMode({ ZCODE_LOT_MAP_MOTION: "reduce" })).toEqual({
      mode: "reduce",
      source: "env",
    });
  });

  it("false/0/off/пусто/незнакомое → null", () => {
    for (const value of [undefined, "", "  ", "false", "0", "off", "sometimes"]) {
      expect(resolveMotionMode({ ZCODE_LOT_MAP_MOTION: value })).toBeNull();
    }
  });
});

describe("resolveContextWindow", () => {
  it("только положительное целое", () => {
    expect(resolveContextWindow({ ZCODE_LOT_MAP_CONTEXT_WINDOW: "128000" })).toEqual({
      tokens: 128000,
      source: "env",
    });
    expect(resolveContextWindow({ ZCODE_LOT_MAP_CONTEXT_WINDOW: " 1000 " })).toEqual({
      tokens: 1000,
      source: "env",
    });
  });

  it("пусто/ноль/отрицательное/не-число → null", () => {
    for (const value of [undefined, "", "  ", "0", "-5", "1.5", "abc"]) {
      expect(resolveContextWindow({ ZCODE_LOT_MAP_CONTEXT_WINDOW: value })).toBeNull();
    }
  });
});
