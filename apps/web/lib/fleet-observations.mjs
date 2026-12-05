// Browser-safe projection. No topology secrets, prompts or execution authority.
const STREAMS = ["x1-370:hermes","x1-370:opencode","x1-370:opencode-isolated","xwing:hermes","xwing:opencode"];
const PHASES = ["x1-370:prompt","x1-370:generation","xwing:prompt","xwing:generation"];
const record = v => v !== null && typeof v === "object" && !Array.isArray(v);
const integer = v => Number.isSafeInteger(v) && v >= 0 && v <= 1e14;
const label = v => typeof v === "string" && !v.startsWith("/") && /^[A-Za-z0-9_.:/@+ -]{1,120}$/.test(v);
const exact = (v,keys) => record(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v,k));
function requireValue(ok) { if (!ok) throw new TypeError("invalid fleet observations"); }
export function observationFreshness(value, now=Date.now()) {
  const age = now - Date.parse(value?.observed_at);
  return Number.isFinite(age) && age >= -10000 && age <= 90000;
}
export function projectFleetObservations(doc, now=Date.now()) {
  requireValue(record(doc) && doc.readonly === true);
  if (doc.status === "unavailable") {
    requireValue(exact(doc,["status","readonly"]));
    return {status:"unavailable",readonly:true};
  }
  requireValue(exact(doc,["status","source","observed_at","readonly","streams","agent_usage","runtime_timing","agent_scope","timing_scope"])
    && doc.status === "reported" && doc.source === "fleet_observation_summary" && observationFreshness(doc,now)
    && Array.isArray(doc.streams) && doc.streams.length >= 1 && doc.streams.length <= 5
    && Array.isArray(doc.agent_usage) && doc.agent_usage.length <= 256
    && Array.isArray(doc.runtime_timing) && doc.runtime_timing.length <= 4
    && ["agent_scope","timing_scope"].every(k => typeof doc[k] === "string" && doc[k].length <= 300));
  const observed = Math.floor(Date.parse(doc.observed_at)/1000);
  const streams=new Map(), groups=new Set(), phases=new Set();
  for (const row of doc.streams) {
    requireValue(exact(row,["stream","initial_coverage_s","observed_through_s","age_s","records_retained"])
      && STREAMS.includes(row.stream) && !streams.has(row.stream)
      && ["initial_coverage_s","observed_through_s","age_s","records_retained"].every(k=>integer(row[k]))
      && row.initial_coverage_s<=row.observed_through_s && row.observed_through_s<=observed+10
      && row.age_s===Math.max(0,observed-row.observed_through_s));
    streams.set(row.stream,row);
  }
  for (const row of doc.agent_usage) {
    requireValue(exact(row,["stream","kind","provider","model","records","input_tokens","output_tokens","api_calls","unknown_input","unknown_output"])
      && streams.has(row.stream) && row.kind===(row.stream.endsWith(":hermes")?"session_cumulative":"assistant_message_usage")
      && label(row.provider) && label(row.model)
      && ["records","input_tokens","output_tokens","unknown_input","unknown_output"].every(k=>integer(row[k]))
      && row.records<=streams.get(row.stream).records_retained && row.unknown_input<=row.records && row.unknown_output<=row.records
      && (row.kind==="session_cumulative"?integer(row.api_calls):row.api_calls===null));
    const key=JSON.stringify([row.stream,row.kind,row.provider,row.model]);
    requireValue(!groups.has(key));groups.add(key);
  }
  for (const row of doc.runtime_timing) {
    requireValue(exact(row,["host","phase","samples","reported_tokens","median_tokens_per_second","observed_s","model_attribution"]));
    const key=row.host+":"+row.phase;
    requireValue(PHASES.includes(key)&&!phases.has(key)&&row.model_attribution===null
      && ["samples","reported_tokens","observed_s"].every(k=>integer(row[k]))&&row.observed_s<=observed+10
      && typeof row.median_tokens_per_second==="number"&&Number.isFinite(row.median_tokens_per_second)
      && row.median_tokens_per_second>=0&&row.median_tokens_per_second<=1e7);
    phases.add(key);
  }
  const fresh=doc.streams.filter(r=>r.age_s<=90);
  const freshNames=new Set(fresh.map(r=>r.stream));
  const timing=doc.runtime_timing.filter(r=>observed-r.observed_s<=90);
  const missing_streams=STREAMS.filter(s=>!freshNames.has(s));
  const missing_runtime_phases=PHASES.filter(p=>!timing.some(r=>r.host+":"+r.phase===p));
  if (!fresh.length) return {status:"unavailable",readonly:true};
  return {status:missing_streams.length||missing_runtime_phases.length?"partial":"reported",
    readonly:true,source:doc.source,observed_at:doc.observed_at,
    streams:fresh,agent_usage:doc.agent_usage.filter(r=>freshNames.has(r.stream)),runtime_timing:timing,
    agent_scope:"Last 24h by record creation; Hermes counters cumulative by session; no cross-source sum.",
    timing_scope:"Bounded log windows; timing phases are not request counts; model attribution unverified.",
    missing_streams,missing_runtime_phases};
}
