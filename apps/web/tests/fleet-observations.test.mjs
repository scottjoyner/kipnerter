import test from "node:test";
import assert from "node:assert/strict";
import {projectFleetObservations,observationFreshness} from "../lib/fleet-observations.mjs";
import {readBoundedPortalSection} from "../lib/portal-projection.mjs";
function fixture(now=Date.now()) {
  const t=Math.floor(now/1000);
  return {status:"reported",readonly:true,source:"fleet_observation_summary",observed_at:new Date(t*1000).toISOString(),
    streams:[{stream:"x1-370:hermes",initial_coverage_s:t-60,observed_through_s:t,age_s:0,records_retained:1}],
    agent_usage:[{stream:"x1-370:hermes",kind:"session_cumulative",provider:"lmstudio",model:"fixture",records:1,input_tokens:123,output_tokens:45,api_calls:1,unknown_input:0,unknown_output:0}],
    runtime_timing:[{host:"x1-370",phase:"generation",samples:1,reported_tokens:45,median_tokens_per_second:22.97,observed_s:t,model_attribution:null}],
    agent_scope:"fixture",timing_scope:"fixture"};
}
test("bounded polling uses typed projection and exposes partial coverage",async()=>{
  const p=await readBoundedPortalSection("fleet-observations",Response.json(fixture()));
  assert.equal(p.status,"partial");assert.equal(p.agent_usage[0].input_tokens,123);
  assert.ok(p.missing_streams.includes("xwing:hermes"));assert.ok(p.missing_runtime_phases.includes("xwing:prompt"));
});
test("HTTP success unavailable is not observed data",()=>{
  assert.deepEqual(projectFleetObservations({status:"unavailable",readonly:true}),{status:"unavailable",readonly:true});
});
test("reject stale, future and secret-bearing envelopes",()=>{
  for(const dt of [-91000,11000]) assert.throws(()=>projectFleetObservations(fixture(Date.now()+dt)));
  const f=fixture();f.agent_usage[0].raw_prompt="PRIVATE_CANARY";assert.throws(()=>projectFleetObservations(f));
});
test("reject duplicate streams, invalid counters, invented attribution and foreign rows",()=>{
  for(const mutate of [
    f=>f.streams.push({...f.streams[0]}),f=>f.agent_usage[0].input_tokens=-1,
    f=>f.runtime_timing[0].model_attribution="invented",f=>f.agent_usage[0].stream="xwing:hermes"
  ]){const f=fixture();mutate(f);assert.throws(()=>projectFleetObservations(f));}
});
test("old source data omitted and freshness ages independently",()=>{
  const now=Date.now(),f=fixture(now);f.runtime_timing[0].observed_s-=100;
  const p=projectFleetObservations(f,now);assert.equal(p.runtime_timing.length,0);
  assert.ok(p.missing_runtime_phases.includes("x1-370:generation"));
  assert.equal(observationFreshness(p,now+91000),false);
  f.streams[0].observed_through_s-=100;f.streams[0].initial_coverage_s-=100;f.streams[0].age_s=100;
  assert.equal(projectFleetObservations(f,now).status,"unavailable");
});
