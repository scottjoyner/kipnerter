import test from "node:test";
import assert from "node:assert/strict";
import {projectControlPlaneSection as project} from "../lib/portal-projection.mjs";
import {readSanitizedControlPlaneSnapshot} from "../lib/portal-stream-snapshot.mjs";
const ts = Math.floor(Date.now()/1000);
const s = {streams:[{stream:"xwing:hermes",initial_coverage_s:ts-86400,observed_through_s:ts,age_s:0,records_retained:1},{stream:"x1-370:opencode",initial_coverage_s:ts-86400,observed_through_s:ts,age_s:0,records_retained:1}],agent_usage:[{stream:"xwing:hermes",kind:"session_cumulative",provider:"lmstudio",model:"fixture-model",records:1,input_tokens:100,output_tokens:20,api_calls:2,unknown_input:0,unknown_output:0}],runtime_timing:[{host:"xwing",phase:"generation",samples:1,reported_tokens:20,median_tokens_per_second:7.5,observed_s:ts,model_attribution:null}]};
const payload={status:"reported",readonly:true,source:"fleet_observation_summary",observed_at:new Date().toISOString(),streams:s.streams,agent_usage:s.agent_usage,runtime_timing:s.runtime_timing};
const check=d=>project("fleet-observations",d);
test("real snapshot projection",()=>assert.equal(check(payload).agent_usage.length,s.agent_usage.length));
test("unknown fields not forwarded",()=>{const d=structuredClone(payload);d.agent_usage[0].raw_prompt="private";assert.ok(!JSON.stringify(check(d)).includes("private"));});
test("stale snapshot unavailable",()=>assert.equal(check({...payload,observed_at:"2000-01-01T00:00:00Z"}).status,"unavailable"));
test("wrong provenance unavailable",()=>assert.equal(check({...payload,source:"other"}).status,"unavailable"));
test("unknown stream unavailable",()=>{const d=structuredClone(payload);d.streams[0].stream="other";assert.equal(check(d).status,"unavailable");});
test("duplicate stream unavailable",()=>{const d=structuredClone(payload);d.streams[1]=d.streams[0];assert.equal(check(d).status,"unavailable");});
test("no invented model attribution",()=>{const d=structuredClone(payload);d.runtime_timing[0].model_attribution="guessed";assert.equal(check(d).status,"unavailable");});
test("negative usage rejected",()=>{const d=structuredClone(payload);d.agent_usage[0].output_tokens=-1;assert.equal(check(d).status,"unavailable");});
test("no gateway credential exposure",()=>{const d={...payload,token:"secret-canary"};assert.ok(!JSON.stringify(check(d)).includes("secret-canary"));});
test("SSE reads same bounded contract and isolates other failures",async()=>{const calls=[];const out=await readSanitizedControlPlaneSnapshot("test-only","http://localhost",undefined,async(url,opts)=>{calls.push(url.pathname);assert.equal(opts.headers.Authorization,"Bearer test-only");if(url.pathname.endsWith("/fleet-observations"))return new Response(JSON.stringify(payload));throw Error("unavailable");});assert.equal(calls.length,6);assert.equal(out["fleet-observations"].status,"reported");assert.equal(out.traces.status,"unavailable");});

test("source age must reconcile to generation time, not request time",()=>{
  const d=structuredClone(payload);const generated=Math.floor(Date.parse(d.observed_at)/1000);
  d.streams[0].observed_through_s=generated-20;d.streams[0].age_s=20;
  assert.equal(check(d).status,"reported");
  for(const age of [0,19,21,-1]) { d.streams[0].age_s=age; assert.equal(check(d).status,"unavailable"); }
});
test("coverage counts preserve missing input and output independently",()=>{
  const d=structuredClone(payload);d.agent_usage[0].unknown_input=1;
  const row=check(d).agent_usage[0];assert.equal(row.unknown_input,1);assert.equal(row.unknown_output,0);
  d.agent_usage[0].unknown_output=2;assert.equal(check(d).status,"unavailable");
});

test("observation clock boundaries use both snapshot and reader clocks", t => {
  const now=1800000000;
  t.mock.method(Date,"now",()=>now*1000);
  for (const [generatedOffset,rowOffset,valid] of [[-30,-20,true],[-30,-19,false],[5,10,true],[5,11,false]]) {
    for (const kind of ["stream","timing"]) {
      const d=structuredClone(payload), generated=now+generatedOffset;
      d.observed_at=new Date(generated*1000).toISOString();
      for (const row of d.streams) Object.assign(row,{initial_coverage_s:now-100,observed_through_s:generated,age_s:0});
      d.runtime_timing[0].observed_s=generated;
      if(kind==="stream") Object.assign(d.streams[0],{observed_through_s:now+rowOffset,age_s:Math.max(0,generated-now-rowOffset)});
      else d.runtime_timing[0].observed_s=now+rowOffset;
      assert.equal(check(d).status,valid?"reported":"unavailable",`${kind} ${generatedOffset} ${rowOffset}`);
    }
  }
});
