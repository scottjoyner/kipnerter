import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = path => readFileSync(new URL(path, import.meta.url), "utf8");

test("home and /chat reuse one public chat component and API contract", () => {
  const home = source("../app/page.js");
  const chat = source("../app/chat/page.js");
  const component = source("../app/HomeChat.js");
  assert.match(home, /import HomeChat from ["']\.\/HomeChat["']/);
  assert.match(chat, /import HomeChat from ["']\.\.\/HomeChat["']/);
  assert.match(home, /return <HomeChat \/>/);
  assert.match(chat, /return <HomeChat \/>/);
  assert.match(component, /fetch\(["']\/api\/chat\/completions["']/);
  assert.match(component, /href=["']\/chat["']/);
  assert.match(component, /href=["']\/fleet["']/);
  assert.doesNotMatch(chat, /FleetConsole|api\/portal|getServerSession/);
});

test("operator console is still session-gated and never exposed through public /chat", () => {
  const protectedPage = source("../app/fleet/page.js");
  const consoleComponent = source("../app/chat/console.js");
  assert.match(protectedPage, /getServerSession\(authOptions\)/);
  assert.match(protectedPage, /isAllowed\(session\?\.user\?\.email, session\?\.user\?\.id\)/);
  assert.match(protectedPage, /if \(isAllowed\(session\?\.user\?\.email, session\?\.user\?\.id\)\) \{\s*return <FleetConsole email=\{session\.user\.email\} initialTab=\{traceView \? "traces" : "chat"\} \/>/);
  assert.match(protectedPage, /const callback = traceView \? "\/fleet\?view=traces" : "\/fleet";/);
  assert.match(protectedPage, /callbackUrl=\$\{encodeURIComponent\(callback\)\}/);
  assert.match(consoleComponent, /\/api\/portal\//);
  assert.match(consoleComponent, /callbackUrl=%2Ffleet/);
  assert.doesNotMatch(protectedPage, /KIPNERTER_LFM3_ENDPOINTS|Bearer |api\/chat\/completions/);
});

test("end-to-end portal smoke distinguishes public chat and authenticated operator console", () => {
  const smoke = source("../../../scripts/portal_e2e_smoke.py");
  assert.ok(smoke.includes('request(base + "/fleet")'));
  assert.ok(smoke.includes('for public_path in ("/", "/chat"):'));
  assert.ok(smoke.includes('b"Message Kipnerter"'));
  assert.ok(smoke.includes('b"Sign in with Tailscale identity"'));
});
