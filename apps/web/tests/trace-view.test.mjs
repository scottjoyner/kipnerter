import test from "node:test";
import assert from "node:assert/strict";
import { filterTraceRows, resolveTraceSelection, traceDuration } from "../lib/trace-view.mjs";
const rows = [
  { key:"assistx:same", source:"assistx", id:"same", kind:"AssistX trace", status:"completed", duration_ms:0 },
  { key:"launcher:same", source:"launcher", id:"same", kind:"Hermes job", status:"failed", model:"Qwen" },
];
test("source and outcome filter independently even for identical raw IDs", () => {
  assert.equal(filterTraceRows(rows, {query:"SAME"}).length, 2);
  assert.deepEqual(filterTraceRows(rows, {source:"launcher", outcome:"failed"}), [rows[1]]);
  assert.deepEqual(filterTraceRows(rows, {query:"qwen"}), [rows[1]]);
  assert.deepEqual(filterTraceRows(rows, {source:"assistx", outcome:"failed"}), []);
});
test("details are source namespaced and expire with snapshot", () => {
  assert.equal(resolveTraceSelection(rows, "launcher:same"), rows[1]);
  assert.equal(resolveTraceSelection([rows[0]], "launcher:same"), null);
  assert.equal(resolveTraceSelection([], "assistx:same"), null);
});
test("duration never turns missing or invalid data into zero", () => {
  assert.equal(traceDuration(0), "0 ms");
  for (const value of [null, undefined, -1, "5", NaN]) assert.equal(traceDuration(value), "Unknown");
});
