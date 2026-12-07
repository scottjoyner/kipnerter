import test from "node:test";
import assert from "node:assert/strict";
import {captureExecutionSelection as select,projectExecutionAccounting as project} from "../lib/operator-execution-accounting.mjs";
import {readExecutionAccountingForPublication as publish} from "../lib/operator-trace-publication.mjs";

const owner="tailscale:"+"a".repeat(24), cid="agentloop:"+"b".repeat(64), mid="kmr:"+"c".repeat(32);
const selection=select([mid],[cid]);
const fixture=()=>({scope:"selected_receipt_batch",hardware_attested:false,selected_projections:2,
  completion_observations:3,unattributed_observations:1,unique_router_ids:1,counted_executions:1,
  conflicting_router_ids:0,missing_usage_router_ids:0,duplicate_attributed_observations:1,
  prompt_tokens:8,completion_tokens:2,total_tokens:10,
  groups:[{node_id:"node",runtime_instance_id:"runtime",model_instance_id:"instance",
    provider_model:"model",artifact_fingerprint:"artifact",executions:1,prompt_tokens:8,completion_tokens:2,total_tokens:10}]});
const grant={scope:"fleet_operator",account_id:owner,grant_id:"lease:1",expires_at_ms:20000};
const unavailable={status:"unavailable",readonly:true};
const options={mobileIDs:[mid],specialistIDs:[cid],authorize:async()=>grant,readAccounting:async()=>fixture(),now:()=>1000};
test("selection bounded, canonical, immutable and duplicate-free",()=>{
  assert.ok(Object.isFrozen(selection)&&Object.isFrozen(selection.mobile_ids));
  for (const [m,s] of [[[],[]],[[mid,mid],[]],[["bad"],[cid]],[[],[cid+"\\n"]],[Array(65).fill(mid),[]],[Array(1),[]]]) assert.equal(select(m,s),null);
});
test("accounting conserves observations and groups, strips extra metadata",()=>{
  const raw=fixture();raw.account_id=owner;raw.raw_payload="PRIVATE";raw.groups[0].raw_payload="PRIVATE";
  const result=project(raw,selection);
  assert.deepEqual(result,fixture());
  assert.ok(!JSON.stringify(result).includes(owner)&&!JSON.stringify(result).includes("PRIVATE"));
  for (const changes of [{scope:"fleet"},{hardware_attested:true},{selected_projections:3},
    {total_tokens:99},{completion_observations:4},{counted_executions:2},{unique_router_ids:-1},
    {prompt_tokens:Number.MAX_SAFE_INTEGER},{groups:[raw.groups[0],raw.groups[0]]}])
    assert.equal(project({...raw,...changes},selection),null);
  const bad=fixture();bad.groups[0].runtime_instance_id="";assert.equal(project(bad,selection),null);
});
test("unknown usage distinct from counted zero",()=>{
  const raw=fixture();
  raw.counted_executions=0;raw.missing_usage_router_ids=1;raw.groups=[];
  raw.prompt_tokens=raw.completion_tokens=raw.total_tokens=null;
  assert.deepEqual(project(raw,selection),raw);
  raw.total_tokens=0;assert.equal(project(raw,selection),null);
  const zero=fixture();
  for (const k of ["prompt_tokens","completion_tokens","total_tokens"]) zero[k]=zero.groups[0][k]=0;
  assert.equal(project(zero,selection).total_tokens,0);
});
test("publication passes immutable selection and independently checks same grant twice",async()=>{
  let checks=0,reads=0;
  const ids=[mid];
  const result=await publish({...options,mobileIDs:ids,authorize:async()=>{checks++;ids[0]="changed";return grant;},
    readAccounting:async req=>{reads++;assert.deepEqual(req,{...selection,account_id:owner,grant_id:"lease:1"});
      assert.ok(Object.isFrozen(req)&&Object.isFrozen(req.mobile_ids));return fixture();}});
  assert.equal(checks,2);assert.equal(reads,1);assert.deepEqual(result,{status:"reported",readonly:true,accounting:fixture()});
});
test("invalid grants and selections prevent reads; revocation and malformed results prevent publication",async()=>{
  let reads=0;
  for(const next of [null,{...grant,scope:"account"},{...grant,expires_at_ms:1000}])
    assert.deepEqual(await publish({...options,authorize:async()=>next,readAccounting:async()=>{reads++;return fixture();}}),unavailable);
  assert.deepEqual(await publish({...options,mobileIDs:[mid,mid],readAccounting:async()=>{reads++;return fixture();}}),unavailable);
  assert.equal(reads,0);
  for(const next of [null,{...grant,grant_id:"lease:2"},{...grant,account_id:"tailscale:"+"d".repeat(24)}]){
    let calls=0;
    assert.deepEqual(await publish({...options,authorize:async()=>++calls===1?grant:next}),unavailable);
  }
  assert.deepEqual(await publish({...options,readAccounting:async()=>({...fixture(),total_tokens:11})}),unavailable);
  assert.deepEqual(await publish({...options,readAccounting:async()=>{throw Error("PRIVATE");}}),unavailable);
});
test("publication deadline and clock rollback reject results",async()=>{
  for(const times of [[1000,1001,10000],[1000,1001,999],[1000,1001,1002,10000],[1000,1001,1002,999]])
    assert.deepEqual(await publish({...options,now:()=>times.shift()}),unavailable);
});
