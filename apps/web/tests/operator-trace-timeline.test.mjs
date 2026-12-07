import test from "node:test";
import assert from "node:assert/strict";
import {projectOperatorTimeline as project,specialistTraceAccounting as account} from "../lib/operator-trace-timeline.mjs";

const owner="tailscale:"+"a".repeat(24);
const id="agentloop:"+"b".repeat(64);
const event=(stage,round,ts,usage)=>({ts_ms:ts,event_type:"agentloop.inference."+stage,
  agent_loop:{profile:"qwen",round,model_handle:"fixture",...(usage?{
    usage_source:"provider_reported",usage:{prompt_tokens:usage[0],completion_tokens:usage[1],total_tokens:usage[0]+usage[1]}}:{})}});
const timeline=(events,extra={})=>({schema_version:1,source:"assistx_trace_index",scope:"fleet_operator",
  account_id:owner,correlation_id:id,truncated:false,events,...extra});
const summarize=(events,extra)=>account(timeline(events,extra),owner,id);
test("same-timestamp events and fractional median match native semantics",()=>{
  const r=summarize([event("received",1,100,[8,2]),event("started",1,100),event("started",2,200),event("received",2,301,[10,5])]);
  assert.equal(r.total_tokens,25);assert.equal(r.median_received_interval_ms,50.5);
  assert.deepEqual(r.received_intervals_ms,[0,101]);
});
test("missing usage and zero are distinct; timing survives missing usage",()=>{
  const zero=summarize([event("started",1,1),event("received",1,1,[0,0])]);
  assert.equal(zero.total_tokens,0);assert.equal(zero.median_received_interval_ms,0);
  const unknown=summarize([event("started",1,1),event("received",1,5)]);
  assert.equal(unknown.total_tokens,null);assert.equal(unknown.missing_usage_rounds,1);
  assert.equal(unknown.median_received_interval_ms,4);
});
test("unconfirmed and unresolved stages contribute neither known usage nor latency",()=>{
  const r=summarize([event("started",1,1),event("unconfirmed",1,2),event("started",2,3)]);
  assert.equal(r.unconfirmed_rounds,1);assert.equal(r.unresolved_rounds,1);
  assert.equal(r.total_tokens,null);assert.equal(r.median_received_interval_ms,null);
});
test("duplicates, missing starts, contradictions and mixed binding withhold totals",()=>{
  const start=event("started",1,1), end=event("received",1,2,[1,2]);
  const mixed=structuredClone(end);mixed.agent_loop.model_handle="other";
  const absent=structuredClone(end);delete absent.agent_loop;
  for(const events of [[start,end,end],[end],[start,end,event("unconfirmed",1,3)],[start,mixed],[start,absent]]) assert.equal(summarize(events),null);
});
test("account, trace, source, ordering and bounded event count are enforced",()=>{
  const t=timeline([]);
  assert.equal(project(t,"tailscale:other",id),null);
  assert.equal(project(t,owner,"trace:other"),null);
  assert.equal(project({...t,scope:"account"},owner,id),null);
  assert.equal(project({...t,source:"other"},owner,id),null);
  assert.equal(project(timeline([event("started",1,2),event("received",1,1)]),owner,id),null);
  assert.equal(project(timeline(Array(101).fill(event("started",1,1))),owner,id),null);
  assert.equal(summarize([event("started",1,1)],{truncated:true}),null);
});
test("unknown event metadata and invalid usage rejected; private payload stripped",()=>{
  const e=event("received",1,2,[1,2]);e.raw_prompt="PRIVATE";e.agent_loop.raw="PRIVATE";
  const t=project(timeline([e]),owner,id);
  assert.ok(t);assert.ok(!JSON.stringify(t).includes("PRIVATE"));assert.ok(!Object.hasOwn(t,"account_id"));
  e.agent_loop.usage.total_tokens=999;assert.equal(project(timeline([e]),owner,id),null);
  const unsupported=event("started",1,1);unsupported.event_type="agentloop.invented.event";
  assert.equal(project(timeline([unsupported]),owner,id),null);
  const tool={ts_ms:1,event_type:"agentloop.tool.started",agent_loop:{profile:"qwen",round:1,model_handle:"fixture",tool:"shell.exec"}};
  assert.equal(project(timeline([tool]),owner,id),null);
});


function receiptEvent(usage=[8,2]) {
  const e=event("received",1,2,usage);
  e.agent_loop.completion_evidence={
    schema_version:1,source:"trusted_broker_reported_completion",hardware_attested:false,
    correlation_id:id,round:1,router_request_id:"12345678-1234-4234-8234-123456789abc",
    response_sha256:"c".repeat(64),node_id:"node",runtime_instance_id:"runtime",
    model_instance_id:"fixture",provider_model:"model",artifact_fingerprint:"artifact",
    usage:usage?{...e.agent_loop.usage}:null,usage_source:usage?"provider_reported":null};
  return e;
}
test("broker metadata is preserved only with matching trace and round usage",()=>{
  const e=receiptEvent();
  e.agent_loop.profile="omni_text";
  const t=project(timeline([e]),owner,id);
  assert.deepEqual(t.events[0].agent_loop.completion_evidence,e.agent_loop.completion_evidence);
  assert.equal(t.events[0].agent_loop.profile,"omni_text");
  assert.equal(Object.hasOwn(t,"account_id"),false);
  assert.equal(summarize([event("started",1,1),receiptEvent()]).total_tokens,10);
});
test("broker projection rejects false attestation, malformed or contradictory identities and counts",()=>{
  for (const change of [
    {hardware_attested:true},{round:2},{correlation_id:"agentloop:"+"d".repeat(64)},
    {model_instance_id:"wrong"},{router_request_id:"bad"},{response_sha256:"bad"},
    {source:"untrusted"},{usage_source:null},{usage:{prompt_tokens:7,completion_tokens:3,total_tokens:10}},
    {raw_payload:"PRIVATE"}
  ]) {
    const e=receiptEvent();Object.assign(e.agent_loop.completion_evidence,change);
    assert.equal(project(timeline([e]),owner,id),null);
  }
  const start=receiptEvent();start.event_type="agentloop.inference.started";delete start.agent_loop.usage;delete start.agent_loop.usage_source;
  assert.equal(project(timeline([start]),owner,id),null);
});
test("duplicate router identities are rejected, unknown usage and legacy traces remain distinct",()=>{
  const a=receiptEvent(),b=receiptEvent();b.ts_ms=3;
  assert.equal(project(timeline([a,b]),owner,id),null);
  const unknown=receiptEvent(null);
  assert.equal(project(timeline([unknown]),owner,id).events[0].agent_loop.completion_evidence.usage,null);
  assert.equal(summarize([event("started",1,1),unknown]).total_tokens,null);
  assert.equal(summarize([event("started",1,1),event("received",1,2,[0,0])]).total_tokens,0);
  assert.equal(Object.hasOwn(project(timeline([a],{truncated:true}),owner,id).events[0].agent_loop,"completion_evidence"),false);
});