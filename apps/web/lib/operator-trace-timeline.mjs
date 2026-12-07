// Pure projection for a future independently authorized AssistX operator transport.
// This module is not an authorization check and never performs a network request.
// expectedAccount and expectedCorrelation must originate from the server-side
// verified identity and selected request, not from the response itself.
const ID = /^[A-Za-z0-9_.:/-]{1,128}$(?![\s\S])/;
const EVENT = /^[a-z][a-z0-9_]{0,31}(?:\.[a-z][a-z0-9_]{0,31}){1,3}$(?![\s\S])/;
const CLAIM = /^agentloop:[0-9a-f]{64}$(?![\s\S])/;
const MODEL = /^[ -~]{1,256}$(?![\s\S])/;
const KINDS = new Set([
  "agentloop.inference.started","agentloop.inference.received","agentloop.inference.unconfirmed",
  "agentloop.tool.started","agentloop.tool.received","agentloop.tool.unconfirmed",
  "agentloop.run.completed","agentloop.run.publication_denied","agentloop.run.denied",
  "agentloop.run.invalid_result","agentloop.run.invalid_tool_result","agentloop.run.tool_rejected",
  "agentloop.run.budget_exhausted","agentloop.run.repeated_tool",
]);
const PROFILES = new Set(["lfm3","inkling","qwen","ornith","omni","omni_text"]);
const TOOLS = new Set(["knowledge.read","trace.read","fleet.read"]);
const record = v => v !== null && typeof v === "object" && !Array.isArray(v);
const matches = (v, re) => typeof v === "string" && re.test(v);
const count = (v, max=1e13) => Number.isSafeInteger(v) && v >= 0 && v <= max;

const ROUTER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$(?![\s\S])/;
const DIGEST = /^[0-9a-f]{64}$(?![\s\S])/;
const RECEIPT_FIELDS = ["schema_version","source","hardware_attested","correlation_id","round",
  "router_request_id","response_sha256","node_id","runtime_instance_id","model_instance_id",
  "provider_model","artifact_fingerprint","usage","usage_source"];
const BINDING_FIELDS = ["node_id","runtime_instance_id","model_instance_id","provider_model","artifact_fingerprint"];

function projectCompletion(receipt, loop, correlation) {
  if (!record(receipt) || Object.keys(receipt).length !== RECEIPT_FIELDS.length ||
      !RECEIPT_FIELDS.every(k=>Object.hasOwn(receipt,k)) ||
      receipt.schema_version !== 1 || receipt.source !== "trusted_broker_reported_completion" ||
      receipt.hardware_attested !== false || !matches(correlation,CLAIM) ||
      receipt.correlation_id !== correlation || receipt.round !== loop.round ||
      receipt.model_instance_id !== loop.model_handle || !matches(receipt.router_request_id,ROUTER) ||
      !matches(receipt.response_sha256,DIGEST) || !BINDING_FIELDS.every(k=>matches(receipt[k],MODEL))) return null;
  const expected=loop.usage;
  if (expected) {
    if (receipt.usage_source !== "provider_reported" || !record(receipt.usage) ||
        Object.keys(receipt.usage).length !== 3 ||
        !["prompt_tokens","completion_tokens","total_tokens"].every(k=>Object.hasOwn(receipt.usage,k) && receipt.usage[k]===expected[k])) return null;
  } else if (receipt.usage !== null || receipt.usage_source !== null) return null;
  return {schema_version:1,source:"trusted_broker_reported_completion",hardware_attested:false,
    correlation_id:correlation,round:loop.round,router_request_id:receipt.router_request_id,
    response_sha256:receipt.response_sha256,
    ...Object.fromEntries(BINDING_FIELDS.map(k=>[k,receipt[k]])),
    usage:expected?{...expected}:null,usage_source:expected?"provider_reported":null};
}

export function projectOperatorTimeline(raw, expectedAccount, expectedCorrelation) {
  if (!record(raw) || !matches(expectedAccount, ID) || !matches(expectedCorrelation, ID) ||
      raw.schema_version !== 1 || raw.source !== "assistx_trace_index" || raw.scope !== "fleet_operator" ||
      raw.account_id !== expectedAccount || raw.correlation_id !== expectedCorrelation ||
      typeof raw.truncated !== "boolean" || !Array.isArray(raw.events) || raw.events.length > 100) return null;
  let previous = -1;
  const events = [];
  const routerIDs = new Set();
  for (const e of raw.events) {
    if (!record(e) || !count(e.ts_ms) || e.ts_ms < previous || !matches(e.event_type, EVENT)) return null;
    previous = e.ts_ms;
    const out = {ts_ms:e.ts_ms,event_type:e.event_type};
    if (Object.hasOwn(e,"agent_loop")) {
      const a=e.agent_loop;
      if (!record(a) || !KINDS.has(e.event_type) || !PROFILES.has(a.profile) ||
          !count(a.round,6) || a.round === 0 || !matches(a.model_handle,MODEL)) return null;
      const loop={profile:a.profile,round:a.round,model_handle:a.model_handle};
      if (e.event_type.startsWith("agentloop.tool.")) {
        if (!TOOLS.has(a.tool)) return null;
        loop.tool=a.tool;
      } else if (Object.hasOwn(a,"tool")) return null;
      if (Object.hasOwn(a,"usage") || Object.hasOwn(a,"usage_source")) {
        const u=a.usage;
        if (e.event_type !== "agentloop.inference.received" || a.usage_source !== "provider_reported" ||
            !record(u) || !count(u.prompt_tokens,1e9) || !count(u.completion_tokens,1e9) ||
            u.total_tokens !== u.prompt_tokens+u.completion_tokens) return null;
        loop.usage_source="provider_reported";
        loop.usage={prompt_tokens:u.prompt_tokens,completion_tokens:u.completion_tokens,total_tokens:u.total_tokens};
      }
      if (Object.hasOwn(a,"completion_evidence")) {
        if (e.event_type !== "agentloop.inference.received") return null;
        const receipt=projectCompletion(a.completion_evidence,loop,expectedCorrelation);
        if (!receipt || routerIDs.has(receipt.router_request_id)) return null;
        routerIDs.add(receipt.router_request_id);
        if (!raw.truncated) loop.completion_evidence=receipt;
      }
      out.agent_loop=loop;
    }
    events.push(out);
  }
  return {schema_version:1,source:"assistx_trace_index",scope:"fleet_operator",
    correlation_id:expectedCorrelation,truncated:raw.truncated,events};
}

// Per-trace known usage only; never a cross-trace or fleet total. Intervals
// measure journal events, not model generation speed or hardware residency.
export function specialistTraceAccounting(raw, expectedAccount, expectedCorrelation) {
  const t=projectOperatorTimeline(raw,expectedAccount,expectedCorrelation);
  if (!t || t.truncated || !matches(t.correlation_id,CLAIM)) return null;
  const loops=t.events.filter(e=>e.event_type.startsWith("agentloop."));
  const binding=loops[0]?.agent_loop;
  if (!binding) return null;
  const seen=new Set(), starts=new Map(), received=new Map(), unconfirmed=new Map();
  for (const e of loops) {
    const a=e.agent_loop;
    if (!a || a.profile!==binding.profile || a.model_handle!==binding.model_handle) return null;
    const stage=JSON.stringify([a.round,e.event_type]);
    if (seen.has(stage)) return null;
    seen.add(stage);
    if (e.event_type==="agentloop.inference.started") starts.set(a.round,e.ts_ms);
    if (e.event_type==="agentloop.inference.received") received.set(a.round,e);
    if (e.event_type==="agentloop.inference.unconfirmed") unconfirmed.set(a.round,e.ts_ms);
  }
  let input=0,output=0,known=0,missing=0;
  const intervals=[];
  for (const [round,e] of received) {
    if (!starts.has(round) || starts.get(round)>e.ts_ms || unconfirmed.has(round)) return null;
    intervals.push(e.ts_ms-starts.get(round));
    const u=e.agent_loop.usage;
    if (!u) { missing++; continue; }
    known++;input+=u.prompt_tokens;output+=u.completion_tokens;
  }
  for (const [round,stamp] of unconfirmed) if (!starts.has(round)||starts.get(round)>stamp) return null;
  intervals.sort((a,b)=>a-b);
  const n=intervals.length,m=Math.floor(n/2);
  return {profile:binding.profile,model_handle:binding.model_handle,started_rounds:starts.size,
    counted_rounds:known,missing_usage_rounds:missing,unconfirmed_rounds:unconfirmed.size,
    unresolved_rounds:starts.size-received.size-unconfirmed.size,
    prompt_tokens:known?input:null,completion_tokens:known?output:null,total_tokens:known?input+output:null,
    received_intervals_ms:intervals,median_received_interval_ms:n?(n%2?intervals[m]:(intervals[m-1]+intervals[m])/2):null};
}
