// Pure bounded projection, not authentication or a complete fleet measurement.
const MOBILE = /^kmr:[0-9a-f]{32}$(?![\s\S])/;
const SPECIALIST = /^agentloop:[0-9a-f]{64}$(?![\s\S])/;
const LABEL = /^[ -~]{1,256}$(?![\s\S])/;
const KEYS = ["node_id","runtime_instance_id","model_instance_id","provider_model","artifact_fingerprint"];
const COUNTS = ["completion_observations","unattributed_observations","unique_router_ids",
  "counted_executions","conflicting_router_ids","missing_usage_router_ids","duplicate_attributed_observations"];
const TOKENS = ["prompt_tokens","completion_tokens","total_tokens"];
const object = v => v !== null && typeof v === "object" && !Array.isArray(v);
const integer = (v,max) => Number.isSafeInteger(v) && v >= 0 && v <= max;
const matches = (v,re) => typeof v === "string" && re.test(v);

export function captureExecutionSelection(mobileIDs, specialistIDs) {
  if (!Array.isArray(mobileIDs) || !Array.isArray(specialistIDs) ||
      mobileIDs.length + specialistIDs.length < 1 || mobileIDs.length + specialistIDs.length > 64 ||
      !Array.from(mobileIDs).every(v=>matches(v,MOBILE)) ||
      !Array.from(specialistIDs).every(v=>matches(v,SPECIALIST)) ||
      new Set(mobileIDs).size !== mobileIDs.length || new Set(specialistIDs).size !== specialistIDs.length) return null;
  return Object.freeze({mobile_ids:Object.freeze([...mobileIDs]),specialist_ids:Object.freeze([...specialistIDs])});
}

export function projectExecutionAccounting(raw, selection) {
  const selected = captureExecutionSelection(selection?.mobile_ids,selection?.specialist_ids);
  if (!selected || !object(raw) || raw.scope !== "selected_receipt_batch" || raw.hardware_attested !== false ||
      raw.selected_projections !== selected.mobile_ids.length+selected.specialist_ids.length) return null;
  const bound=selected.mobile_ids.length+6*selected.specialist_ids.length;
  if (!COUNTS.every(k=>integer(raw[k],bound)) ||
      raw.completion_observations!==raw.unattributed_observations+raw.unique_router_ids+raw.duplicate_attributed_observations ||
      raw.unique_router_ids!==raw.counted_executions+raw.conflicting_router_ids+raw.missing_usage_router_ids ||
      !Array.isArray(raw.groups) || raw.groups.length>raw.counted_executions) return null;
  const seen=new Set(), groups=[];
  let executions=0,prompt=0,completion=0;
  for (const group of raw.groups) {
    if (!object(group) || !KEYS.every(k=>matches(group[k],LABEL)) ||
        !integer(group.executions,bound) || group.executions===0) return null;
    const key=JSON.stringify(KEYS.map(k=>group[k]));
    if (seen.has(key)) return null;
    seen.add(key);
    const limit=group.executions*1e9;
    if (!integer(group.prompt_tokens,limit) || !integer(group.completion_tokens,limit) ||
        group.total_tokens!==group.prompt_tokens+group.completion_tokens) return null;
    executions+=group.executions;prompt+=group.prompt_tokens;completion+=group.completion_tokens;
    if (executions>raw.counted_executions) return null;
    groups.push({...Object.fromEntries(KEYS.map(k=>[k,group[k]])),executions:group.executions,
      prompt_tokens:group.prompt_tokens,completion_tokens:group.completion_tokens,total_tokens:group.total_tokens});
  }
  if (executions!==raw.counted_executions) return null;
  const totals=executions?[prompt,completion,prompt+completion]:[null,null,null];
  if (!TOKENS.every((k,i)=>raw[k]===totals[i])) return null;
  return {scope:"selected_receipt_batch",hardware_attested:false,selected_projections:raw.selected_projections,
    ...Object.fromEntries(COUNTS.map(k=>[k,raw[k]])),...Object.fromEntries(TOKENS.map((k,i)=>[k,totals[i]])),groups};
}
