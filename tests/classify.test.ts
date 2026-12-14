import { describe, expect, it } from "vitest";
import {
  classifyTool,
  normalizeEpochMs,
  normalizeTime,
  opaqueKey,
  resolveBrowserToolRules,
  resolveMemoryToolRules,
  resolveToolRules,
  statusFromPartState,
  statusFromToolUsage,
  strongerStatus,
  type ToolRules,
} from "../src/server/board/classify";

const emptyRules: ToolRules = {
  memory: { exact: new Set(), prefixes: new Set() },
  browser: { exact: new Set(), prefixes: new Set() },
};

describe("resolveMemoryToolRules", () => {
  it("отсутствие настройки (undefined) — дефолтный префикс mcp__megamemory__", () => {
    const rules = resolveMemoryToolRules({});
    expect([...rules.exact]).toEqual([]);
    expect([...rules.prefixes]).toEqual(["mcp__megamemory__"]);
  });

  it("пустая строка и пробелы — пустые правила (дефолт не подставляется)", () => {
    expect(resolveMemoryToolRules({ ZCODE_LOT_MAP_MEMORY_TOOLS: "" })).toEqual({
      exact: new Set(),
      prefixes: new Set(),
    });
    expect(resolveMemoryToolRules({ ZCODE_LOT_MAP_MEMORY_TOOLS: "   " })).toEqual({
      exact: new Set(),
      prefixes: new Set(),
    });
  });

  it("явные mcp__-префиксы принимаются, голые mcp__/mcp___ и конфликты отбрасываются", () => {
    const rules = resolveMemoryToolRules({
      ZCODE_LOT_MAP_MEMORY_TOOLS:
        " MCP__CustomMem__ , mcp__other-mem__ , mcp__ , mcp___ , mcp__codegraph__ , mcp__node_repl__ ",
    });
    expect([...rules.exact]).toEqual([]);
    expect([...rules.prefixes].sort()).toEqual(["mcp__custommem__", "mcp__other-mem__"]);
  });

  it("CSV коротких имён даёт точные имена и mcp__-префиксы в нижнем регистре", () => {
    const rules = resolveMemoryToolRules({ ZCODE_LOT_MAP_MEMORY_TOOLS: " MyMemory , other-tool " });
    expect([...rules.exact].sort()).toEqual(["mymemory", "other-tool"]);
    expect([...rules.prefixes].sort()).toEqual(["mcp__mymemory__", "mcp__other-tool__"]);
  });

  it("имя, занятое другой вшитой станцией, пропускается", () => {
    const rules = resolveMemoryToolRules({ ZCODE_LOT_MAP_MEMORY_TOOLS: "read,bash,node_repl" });
    expect(rules.exact.size).toBe(0);
    expect(rules.prefixes.size).toBe(0);
  });

  it("суффикс session/sessions без вшитого правила пропускается", () => {
    const rules = resolveMemoryToolRules({ ZCODE_LOT_MAP_MEMORY_TOOLS: "notesession,somesessions" });
    expect(rules.exact.size).toBe(0);
    expect(rules.prefixes.size).toBe(0);
  });

  it("невалидные имена молча игнорируются", () => {
    const rules = resolveMemoryToolRules({ ZCODE_LOT_MAP_MEMORY_TOOLS: "bad name!,ok-name" });
    expect([...rules.exact]).toEqual(["ok-name"]);
    expect([...rules.prefixes]).toEqual(["mcp__ok-name__"]);
  });
});

describe("resolveBrowserToolRules", () => {
  it("отсутствие настройки (undefined) — все 7 дефолтных mcp__-префиксов браузера", () => {
    const rules = resolveBrowserToolRules({});
    expect([...rules.exact]).toEqual([]);
    expect([...rules.prefixes].sort()).toEqual([
      "mcp__chrome-devtools__",
      "mcp__chrome_dev__",
      "mcp__firefox-devtools__",
      "mcp__firefox__",
      "mcp__playwright__",
      "mcp__yandex-browser__",
      "mcp__yandex-devtools__",
    ]);
  });

  it("пустая строка и пробелы — пустые правила (дефолт не подставляется)", () => {
    expect(resolveBrowserToolRules({ ZCODE_LOT_MAP_BROWSER_TOOLS: "" })).toEqual({
      exact: new Set(),
      prefixes: new Set(),
    });
    expect(resolveBrowserToolRules({ ZCODE_LOT_MAP_BROWSER_TOOLS: "   " })).toEqual({
      exact: new Set(),
      prefixes: new Set(),
    });
  });

  it("явные mcp__-префиксы и короткие имена в нижнем регистре", () => {
    const rules = resolveBrowserToolRules({
      ZCODE_LOT_MAP_BROWSER_TOOLS: " MCP__My_Browser__ , CustomBrowser ",
    });
    expect([...rules.exact]).toEqual(["custombrowser"]);
    expect([...rules.prefixes].sort()).toEqual(["mcp__custombrowser__", "mcp__my_browser__"]);
  });

  it("конфликты с другими станциями, session/sessions и голый mcp__ пропускаются", () => {
    const rules = resolveBrowserToolRules({
      ZCODE_LOT_MAP_BROWSER_TOOLS:
        "read,bash,memory,mcp__codegraph__,notesession,somesessions,mcp__,mcp___",
    });
    expect(rules.exact.size).toBe(0);
    expect(rules.prefixes.size).toBe(0);
  });

  it("невалидные имена молча игнорируются", () => {
    const rules = resolveBrowserToolRules({ ZCODE_LOT_MAP_BROWSER_TOOLS: "bad name!,ok-browser" });
    expect([...rules.exact]).toEqual(["ok-browser"]);
    expect([...rules.prefixes]).toEqual(["mcp__ok-browser__"]);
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

  it("встроенные координатор и фоновые задачи — станция agents", () => {
    for (const name of ["RespondToCoordinator", "TaskOutput", "TaskStop"]) {
      expect(classifyTool(name)).toEqual({ station: "agents", labelKey: "tool.agent" });
    }
  });

  it("встроенные инструменты планирования, todo и расписаний — станция model", () => {
    for (const name of [
      "TodoWrite",
      "TodoRead",
      "EnterPlanMode",
      "ExitPlanMode",
      "CronCreate",
      "CronUpdate",
      "CronDelete",
      "CronList",
      "CronPauseSelf",
      "OffPeakCreate",
      "OffPeakList",
    ]) {
      expect(classifyTool(name)).toEqual({ station: "model", labelKey: "station.model" });
    }
  });

  it("MCP-имена — по префиксу проверенного сервера и дефолтным правилам", () => {
    expect(classifyTool("mcp__megamemory__understand")).toEqual({
      station: "memory",
      labelKey: "tool.memory",
    });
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
    for (const name of [
      "mcp__chrome_dev__click",
      "mcp__chrome-devtools__navigate_page",
      "mcp__firefox__take_snapshot",
      "mcp__firefox-devtools__list_pages",
      "mcp__yandex-devtools__click",
      "mcp__yandex-browser__navigate",
      "mcp__playwright__browser_click",
    ]) {
      expect(classifyTool(name)).toEqual({
        station: "browser",
        labelKey: "station.browser",
      });
    }
    expect(classifyTool("mcp__web_reader__fetch")).toEqual({
      station: "network",
      labelKey: "tool.web-fetch",
    });
    expect(classifyTool("mcp__unknown__tool")).toEqual({
      station: "other",
      labelKey: "station.other",
    });
  });

  it("очищенные настройки memoryTools/browserTools отключают дефолты, сохраняя вшитые", () => {
    const cleared = resolveToolRules({
      ZCODE_LOT_MAP_MEMORY_TOOLS: "",
      ZCODE_LOT_MAP_BROWSER_TOOLS: "",
    });
    expect(classifyTool("mcp__megamemory__understand", cleared)).toEqual({
      station: "other",
      labelKey: "station.other",
    });
    expect(classifyTool("mcp__chrome_dev__click", cleared)).toEqual({
      station: "other",
      labelKey: "station.other",
    });
    expect(classifyTool("memory", cleared)).toEqual({
      station: "memory",
      labelKey: "tool.memory",
    });
    expect(classifyTool("mcp__node_repl__js", cleared)).toEqual({
      station: "browser",
      labelKey: "station.browser",
    });
  });

  it("пользовательские правила станции «Память» — точные имена и префиксы", () => {
    const rules = resolveToolRules({ ZCODE_LOT_MAP_MEMORY_TOOLS: "mymem,other" });
    expect(classifyTool("MyMem", rules)).toEqual({ station: "memory", labelKey: "tool.memory" });
    expect(classifyTool("mcp__other__read", rules)).toEqual({
      station: "memory",
      labelKey: "tool.memory",
    });
  });

  it("при совпадении префикса или имени в memoryTools и browserTools побеждает memory", () => {
    const overlap = resolveToolRules({
      ZCODE_LOT_MAP_MEMORY_TOOLS: "mcp__shared__,sharedtool",
      ZCODE_LOT_MAP_BROWSER_TOOLS: "mcp__shared__,sharedtool",
    });
    expect(classifyTool("mcp__shared__call", overlap)).toEqual({
      station: "memory",
      labelKey: "tool.memory",
    });
    expect(classifyTool("sharedtool", overlap)).toEqual({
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
