import { describe, expect, it } from "vitest";
import {
  classifyTool,
  normalizeEpochMs,
  normalizeTime,
  opaqueKey,
  resolveMemoryToolRules,
  statusFromPartState,
  statusFromToolUsage,
  strongerStatus,
  type MemoryToolRules,
} from "../src/server/board/classify";

const emptyRules: MemoryToolRules = { exact: new Set(), prefixes: new Set() };

describe("resolveMemoryToolRules", () => {
  it("пусто/отсутствие настройки — пустые правила", () => {
    expect(resolveMemoryToolRules({})).toEqual({ exact: new Set(), prefixes: new Set() });
    expect(resolveMemoryToolRules({ ZCODE_LOT_MAP_MEMORY_TOOLS: "   " })).toEqual({
      exact: new Set(),
      prefixes: new Set(),
    });
  });

  it("CSV имён даёт точные имена и mcp__-префиксы в нижнем регистре", () => {
    const rules = resolveMemoryToolRules({ ZCODE_LOT_MAP_MEMORY_TOOLS: " MyMemory , other-tool " });
    expect([...rules.exact].sort()).toEqual(["mymemory", "other-tool"]);
    expect([...rules.prefixes].sort()).toEqual(["mcp__mymemory__", "mcp__other-tool__"]);
  });

  it("имя, занятое другой вшитой станцией, пропускается", () => {
    const rules = resolveMemoryToolRules({ ZCODE_LOT_MAP_MEMORY_TOOLS: "read,bash" });
    expect(rules.exact.size).toBe(0);
    expect(rules.prefixes.size).toBe(0);
  });

  it("суффикс session/sessions без вшитого правила пропускается", () => {
    const rules = resolveMemoryToolRules({ ZCODE_LOT_MAP_MEMORY_TOOLS: "notesession,somesessions" });
    expect(rules.exact.size).toBe(0);
  });

  it("невалидные имена молча игнорируются", () => {
    const rules = resolveMemoryToolRules({ ZCODE_LOT_MAP_MEMORY_TOOLS: "bad name!,ok-name" });
    expect([...rules.exact]).toEqual(["ok-name"]);
  });
});

describe("classifyTool", () => {
  it("null — станция other без подписи инструмента", () => {
    expect(classifyTool(null)).toEqual({ station: "other", labelKey: "station.other" });
  });

  it("встроенные имена — по закрытому перечню, без учёта регистра", () => {
    expect(classifyTool("Bash")).toEqual({ station: "shell", labelKey: "tool.bash" });
    expect(classifyTool("Read")).toEqual({ station: "files", labelKey: "tool.file-read" });
    expect(classifyTool("write")).toEqual({ station: "files", labelKey: "tool.file-write" });
    expect(classifyTool("edit")).toEqual({ station: "files", labelKey: "tool.file-edit" });
    expect(classifyTool("grep")).toEqual({ station: "files", labelKey: "tool.file-search" });
    expect(classifyTool("agent")).toEqual({ station: "agents", labelKey: "tool.agent" });
    expect(classifyTool("AskUserQuestion")).toEqual({ station: "you", labelKey: "station.you" });
    expect(classifyTool("WebFetch")).toEqual({ station: "network", labelKey: "tool.web-fetch" });
    expect(classifyTool("memory")).toEqual({ station: "memory", labelKey: "tool.memory" });
    expect(classifyTool("Skill")).toEqual({ station: "skills", labelKey: "tool.skill" });
  });

  it("MCP-имена — только по префиксу проверенного сервера", () => {
    expect(classifyTool("mcp__megamemory__list_sessions")).toEqual({
      station: "memory",
      labelKey: "tool.memory",
    });
    expect(classifyTool("mcp__plugin_pdf_get_view")).toEqual({
      station: "files",
      labelKey: "tool.file-read",
    });
    expect(classifyTool("mcp__node_repl__js")).toEqual({
      station: "browser",
      labelKey: "station.browser",
    });
    expect(classifyTool("mcp__web_reader__fetch")).toEqual({
      station: "network",
      labelKey: "tool.web-fetch",
    });
    expect(classifyTool("mcp__unknown__tool")).toEqual({
      station: "other",
      labelKey: "station.other",
    });
  });

  it("пользовательские правила станции «Память» — точные имена и префиксы", () => {
    const rules = resolveMemoryToolRules({ ZCODE_LOT_MAP_MEMORY_TOOLS: "mymem,other" });
    expect(classifyTool("MyMem", rules)).toEqual({ station: "memory", labelKey: "tool.memory" });
    expect(classifyTool("mcp__other__read", rules)).toEqual({
      station: "memory",
      labelKey: "tool.memory",
    });
  });

  it("хвост session/sessions без mcp__ — станция агентов", () => {
    expect(classifyTool("somesession")).toEqual({ station: "agents", labelKey: "tool.agent" });
    expect(classifyTool("list_sessions")).toEqual({ station: "agents", labelKey: "tool.agent" });
  });

  it("незнакомое имя — other", () => {
    expect(classifyTool("totally-unknown")).toEqual({ station: "other", labelKey: "station.other" });
    expect(classifyTool("totally-unknown", emptyRules)).toEqual({
      station: "other",
      labelKey: "station.other",
    });
  });
});

describe("strongerStatus", () => {
  it("ранг terminal > running > unknown, при равенстве возвращает первый", () => {
    expect(strongerStatus("denied", "error")).toBe("denied");
    expect(strongerStatus("error", "done")).toBe("error");
    expect(strongerStatus("done", "partial")).toBe("done");
    expect(strongerStatus("partial", "running")).toBe("partial");
    expect(strongerStatus("running", "unknown")).toBe("running");
    expect(strongerStatus("done", "done")).toBe("done");
  });
});

describe("statusFromToolUsage", () => {
  it("маппинг колонки tool_usage.status", () => {
    expect(statusFromToolUsage("completed", null)).toBe("done");
    expect(statusFromToolUsage("error", null)).toBe("error");
    expect(statusFromToolUsage("denied", null)).toBe("denied");
    expect(statusFromToolUsage("running", null)).toBe("running");
    expect(statusFromToolUsage("cancelled", null)).toBe("partial");
  });

  it("неизвестное значение и null — unknown", () => {
    expect(statusFromToolUsage("something-else", null)).toBe("unknown");
    expect(statusFromToolUsage(null, null)).toBe("unknown");
  });

  it("approvalStatus denied сильнее статуса инструмента", () => {
    expect(statusFromToolUsage("completed", "denied")).toBe("denied");
    expect(statusFromToolUsage("running", "denied")).toBe("denied");
  });
});

describe("statusFromPartState", () => {
  it("только известные значения, остальное — unknown", () => {
    expect(statusFromPartState("completed")).toBe("done");
    expect(statusFromPartState("error")).toBe("error");
    expect(statusFromPartState("running")).toBe("running");
    expect(statusFromPartState("partial")).toBe("unknown");
    expect(statusFromPartState(null)).toBe("unknown");
  });
});

describe("normalizeTime / normalizeEpochMs", () => {
  it("число — epoch-ms в ISO UTC", () => {
    expect(normalizeTime(0)).toBe("1970-01-01T00:00:00.000Z");
    expect(normalizeTime(Date.UTC(2026, 0, 2, 3, 4, 5))).toBe("2026-01-02T03:04:05.000Z");
  });

  it("строка ISO — канонический ISO UTC", () => {
    expect(normalizeTime("2026-01-02T03:04:05Z")).toBe("2026-01-02T03:04:05.000Z");
  });

  it("невалидная строка, null, undefined, NaN — null", () => {
    expect(normalizeTime("не дата")).toBeNull();
    expect(normalizeTime(null)).toBeNull();
    expect(normalizeTime(undefined)).toBeNull();
    expect(normalizeTime(Number.NaN)).toBeNull();
  });

  it("normalizeEpochMs: null → null, 0 → ISO", () => {
    expect(normalizeEpochMs(null)).toBeNull();
    expect(normalizeEpochMs(0)).toBe("1970-01-01T00:00:00.000Z");
  });
});

describe("opaqueKey", () => {
  it("формат prefix-16 hex, детерминированно", () => {
    const key = opaqueKey("g", "internal-uuid-1234");
    expect(key).toMatch(/^g-[0-9a-f]{16}$/);
    expect(opaqueKey("g", "internal-uuid-1234")).toBe(key);
  });

  it("разные внутренние ID — разные ключи, ID не попадает в ключ", () => {
    const a = opaqueKey("m", "11111111-2222-3333-4444-555555555555");
    const b = opaqueKey("m", "99999999-8888-7777-6666-555555555555");
    expect(a).not.toBe(b);
    expect(a).not.toContain("11111111");
  });
});
