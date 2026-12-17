import test from "node:test";
import assert from "node:assert/strict";
import {prepareStagedRequest, stagedStatusPath, decodeStagedStatus} from "../lib/staged-request.mjs";

const requestId = "kmr:" + "a".repeat(32);
const modelHandle = "model:v1:" + "b".repeat(32);
const input = () => ({requestId, modelHandle, messages: [{role: "user", content: "synthetic message"}]});
const receipt = () => ({schema_version: 1, request_id: requestId, state: "staged", completion_verified: false, execution_authorized: false});
test("exact nonstreaming AssistX staging wire is immutable and independent of source edits", () => {
  const draft = input(); const prepared = prepareStagedRequest(draft);
  draft.messages[0].content = "changed";
  assert.deepEqual(JSON.parse(prepared.body), {request_id: requestId, model_handle: modelHandle,
    messages: [{role: "user", content: "synthetic message"}], temperature: 0.2, max_tokens: 4096, stream: false});
  assert.ok(Object.isFrozen(prepared));
  assert.equal(prepareStagedRequest(input()).body, prepared.body);
});
test("invalid handle, path, role, budget and oversized payload are rejected", () => {
  for (const changes of [{requestId: "../other"}, {modelHandle: "auto/local"},
    {temperature: Infinity}, {maxTokens: 32769}, {maxTokens: 2.5}, {messages: []},
    {messages: [{role: "tool", content: "synthetic"}]},
    {messages: [{role: "user", content: "x", extra: true}]},
    {messages: [{role: "user", content: "\uD800"}]},
    {messages: Array.from({length: 80}, () => ({role: "user", content: "x".repeat(64000)}))}]) {
    assert.throws(() => prepareStagedRequest({...input(), ...changes}));
  }
  assert.equal(stagedStatusPath(requestId), "/api/v1/model/requests/" + requestId);
  assert.throws(() => stagedStatusPath(requestId + "?x=1"));
  assert.throws(() => stagedStatusPath(requestId + "\n"));
  assert.throws(() => prepareStagedRequest({...input(), modelHandle: modelHandle + "\n"}));
});
test("every known state is explicitly unverified and cannot become an answer", () => {
  for (const state of ["staged", "queued", "running", "completion_unverified", "failed", "cancelled", "hold"]) {
    const result = decodeStagedStatus({...receipt(), state}, requestId);
    assert.equal(result.state, state);
    assert.ok(Object.isFrozen(result));
    assert.ok(!Object.hasOwn(result, "answer"));
  }
});
test("foreign, privileged, malformed and unexpected receipts fail closed", () => {
  for (const changes of [{request_id: "kmr:" + "c".repeat(32)}, {schema_version: "1"},
    {completion_verified: true}, {execution_authorized: true}, {state: "completed"},
    {state: "__proto__"}, {state: ["staged"]}, {answer: "synthetic"}]) {
    assert.throws(() => decodeStagedStatus({...receipt(), ...changes}, requestId));
  }
});

test("sparse message arrays cannot serialize null messages", () => {
  assert.throws(() => prepareStagedRequest({...input(), messages: new Array(1)}));
  const messages = [{role: "user", content: "fixture"}];
  messages.length = 2;
  assert.throws(() => prepareStagedRequest({...input(), messages}));
});

test("staged histories must end in a user message, matching the native client", () => {
  for (const role of ["system","assistant"]) {
    assert.throws(() => prepareStagedRequest({...input(), messages:[{role,content:"fixture"}]}), /Invalid staged message/);
    assert.throws(() => prepareStagedRequest({...input(), messages:[{role:"user",content:"question"},{role,content:"fixture"}]}), /Invalid staged message/);
  }
  const messages = [{role:"system",content:"context"},{role:"user",content:"first"},{role:"assistant",content:"reply"},{role:"user",content:"follow-up"}];
  assert.deepEqual(JSON.parse(prepareStagedRequest({...input(),messages}).body).messages,messages);
});
