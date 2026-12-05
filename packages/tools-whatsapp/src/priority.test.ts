import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadPriorityList, PRIORITY_FILE, priorityListOf } from "./priority.js";

describe("priority list", () => {
  it("matches a number however the phone is written in the file", () => {
    const list = priorityListOf([{ name: "Leyla", phone: "+90 (555) 111-0002" }]);
    expect(list.match("905551110002")).toBe("Leyla");
    expect(list.match("905551110009")).toBeUndefined();
    expect(list.match(null)).toBeUndefined();
  });

  it("loads from the data directory and treats a missing file as an empty list", () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-priority-"));
    expect(loadPriorityList(dir).size).toBe(0);
    writeFileSync(join(dir, PRIORITY_FILE), JSON.stringify({ contacts: [{ name: "Parsa", phone: "905551110001" }] }));
    expect(loadPriorityList(dir).match("905551110001")).toBe("Parsa");
  });

  it("rejects a priority file with the wrong shape", () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-priority-"));
    writeFileSync(join(dir, PRIORITY_FILE), JSON.stringify({ contacts: [{ name: "No phone" }] }));
    expect(() => loadPriorityList(dir)).toThrow(/not valid/);
  });
});
