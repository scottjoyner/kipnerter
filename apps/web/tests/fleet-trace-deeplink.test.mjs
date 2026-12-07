import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const page = readFileSync(new URL("../app/fleet/page.js", import.meta.url), "utf8");
const consolePage = readFileSync(new URL("../app/chat/console.js", import.meta.url), "utf8");
test("trace destination is fixed and survives authentication", () => {
  assert.ok(page.includes('params?.view === "traces"'));
  assert.ok(page.includes('traceView ? "/fleet?view=traces" : "/fleet"'));
  assert.ok(page.includes('encodeURIComponent(callback)'));
  assert.ok(page.indexOf('if (isAllowed(') < page.indexOf('<FleetConsole'));
  assert.ok(page.includes('initialTab={traceView ? "traces" : "chat"}'));
});
test("console only permits the trace view as an alternate initial tab", () => {
  assert.ok(consolePage.includes('initialTab = "chat"'));
  assert.ok(consolePage.includes('useState(initialTab === "traces" ? "traces" : "chat")'));
});
