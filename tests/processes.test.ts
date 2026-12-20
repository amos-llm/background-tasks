import assert from "node:assert/strict";
import test from "node:test";
import { parseStat } from "../server/processes";

test("stat parser handles parentheses and spaces in process names", () => {
  const fields = ["S", "50", "100", ...Array(16).fill("0"), "1234", "0"];
  assert.deepEqual(parseStat("100 (test ) name) " + fields.join(" ")), { state: "S", ppid: 50, group: 100, start: "1234" });
});
