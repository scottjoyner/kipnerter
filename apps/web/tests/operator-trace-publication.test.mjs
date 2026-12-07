import test from "node:test";
import assert from "node:assert/strict";
import {readOperatorTraceForPublication as publish} from "../lib/operator-trace-publication.mjs";

const owner="tailscale:"+"a".repeat(24), id="agentloop:"+"b".repeat(64);
const grant={scope:"fleet_operator",account_id:owner,grant_id:"lease:1",expires_at_ms:20000};
const raw={schema_version:1,source:"assistx_trace_index",scope:"fleet_operator",account_id:owner,correlation_id:id,truncated:false,events:[],private_payload:"PRIVATE"};
const options={correlationID:id,authorize:async()=>grant,readTimeline:async()=>raw,now:()=>1000};
const unavailable={status:"unavailable",readonly:true};
const clock=(...times)=>()=>times.shift();
test("only projected metadata published after two independent authorization checks",async()=>{
  let checks=0,reads=0;
  const result=await publish({...options,authorize:async()=>{checks++;return grant;},readTimeline:async req=>{
    reads++;assert.deepEqual(req,{correlation_id:id,account_id:owner,grant_id:"lease:1"});
    assert.ok(Object.isFrozen(req));return raw;
  }});
  assert.equal(checks,2);assert.equal(reads,1);assert.equal(result.status,"reported");
  assert.equal(result.timeline.correlation_id,id);
  for(const secret of [owner,"lease:1","PRIVATE"])assert.ok(!JSON.stringify(result).includes(secret));
});
test("invalid identity, scope or grant refuses before read",async()=>{
  for(const invalid of [null,{...grant,scope:"account"},{...grant,account_id:"tailscale:fixture"},
    {...grant,expires_at_ms:1000},{...grant,expires_at_ms:32000},{...grant,grant_id:""}]){
    let reads=0;
    assert.deepEqual(await publish({...options,authorize:async()=>invalid,readTimeline:async()=>{reads++;return raw;}}),unavailable);
    assert.equal(reads,0);
  }
});
test("response identity mismatch and private errors never publish",async()=>{
  for(const response of [{...raw,account_id:"tailscale:"+"c".repeat(24)},{...raw,correlation_id:"trace:other"}])
    assert.deepEqual(await publish({...options,readTimeline:async()=>response}),unavailable);
  assert.deepEqual(await publish({...options,readTimeline:async()=>{throw Error("PRIVATE");}}),unavailable);
});
test("revocation, replacement or mutation after read withholds publication",async()=>{
  for(const next of [null,{...grant,grant_id:"lease:2"},{...grant,account_id:"tailscale:"+"c".repeat(24)},{...grant,expires_at_ms:21000}]){
    let checks=0;
    assert.deepEqual(await publish({...options,authorize:async()=>++checks===1?grant:next}),unavailable);
  }
  const mutable={...grant};let checks=0;
  assert.deepEqual(await publish({...options,authorize:async()=>{if(++checks===2)mutable.account_id="tailscale:"+"c".repeat(24);return mutable;}}),unavailable);
});
test("deadline, expiry and rollback withhold publication",async()=>{
  for(const times of [[1000,1001,10000],[1000,1001,999],[1000,1001,1002,10000],[1000,1001,1002,999]])
    assert.deepEqual(await publish({...options,now:clock(...times)}),unavailable);
  assert.deepEqual(await publish({...options,authorize:async()=>({...grant,expires_at_ms:1003}),now:clock(1000,1001,1002,1003)}),unavailable);
});
