/** Bounded, allowlisted projection for authenticated polling of private API.
 * The same 128 KB streaming cap is used by authenticated SSE. Never forward
 * an arbitrary upstream JSON object to the browser.
 */
import { boundedJson } from "./stream-utils.mjs";

const SECTION = Object.freeze({
  overview: { key: "integrations", limit: 12,
    top: ["source", "observer_status", "observer_observed_at", "readonly"],
    row: ["id", "status", "gateway_status", "local_status", "source", "latency_ms"] },
  nodes: { key: "nodes", limit: 100,
    top: ["status", "tailscale_status", "assistx_status", "assistx_observed_at", "observer_observed_at"],
    row: ["name", "source", "models", "last_seen", "inflight", "tailscale_online"] },
  models: { key: "models", limit: 100,
    top: ["status", "source", "assistx_status", "runtime_status", "observer_observed_at",
          "fleet_runtime_status", "fleet_runtime_observed_at", "fleet_runtime_nodes", "native_capacity"],
    row: ["id", "name", "nodes", "source", "status", "loaded_instances", "independently_verified"] },
  traces: { key: "traces", limit: 25,
    top: ["status", "source", "observer_observed_at", "last_event_at"],
    row: ["correlation_id", "outcome", "events", "last_ts_ms", "duration_ms"] },
  sessions: { key: "sessions", limit: 50,
    top: ["status", "source", "observer_observed_at"],
    row: ["id", "agent", "status", "model", "created_utc", "ended_utc",
          "model_verified", "archive_verified", "harvest_hold"] },
});

const REQUIRED = Object.freeze({
  overview: ["id", "status"],
  nodes: ["name", "source"],
  models: ["id", "name", "source", "status"],
  traces: ["correlation_id", "outcome"],
  sessions: ["id", "agent", "status"],
});
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const primitive = value => value === null || typeof value === "boolean" ||
  (typeof value === "string" && value.length <= 512) ||
  (typeof value === "number" && Number.isFinite(value) && Math.abs(value) < 1e15);
function scalar(value) {
  if (!primitive(value)) throw new TypeError("invalid projected telemetry value");
  return value;
}
function pick(row, keys) {
  if (!isRecord(row)) throw new TypeError("unexpected telemetry row");
  return Object.fromEntries(keys.filter(key => Object.hasOwn(row, key))
    .map(key => [key, scalar(row[key])]));
}
function boundedNames(value, limit) {
  if (!Array.isArray(value) || value.length > limit) throw new TypeError("unbounded node labels");
  return value.map(item => {
    if (typeof item !== "string" || item.length > 160) throw new TypeError("invalid node label");
    return item;
  });
}
function runtimeEntry(entry, keys) {
  return pick(entry, keys);
}
function runtimeNode(row) {
  const output = pick(row, ["node", "ssh", "model_binding"]);
  output.native = runtimeEntry(row.native, ["status", "catalog_entries", "loaded_instances"]);
  output.openai = runtimeEntry(row.openai, ["status", "advertised_entries"]);
  output.processes = runtimeEntry(row.processes, ["status", "llama_server_count", "lmstudio_child_count"]);
  return output;
}
// Keep this observation-only identity contract aligned with the gateway.
const NATIVE_CAPACITY_MODELS = new Map([
  ["x1-lfm3", "lfm3-1.7b-x1-fast"],
  ["x1-r9700-bonsai", "bonsai2-27b-r9700"],
  ["xwing-ornith", "ornith-1.5-35b-rocm-128k-x2"],
  ["deathstar-rx480", "deathstar-lfm3-omni-2b-q8-rx480"],
]);
function nativeCapacity(value) {
  if (value === null) return null;
  if (!isRecord(value) || value.admission_applied !== false || typeof value.observed_at !== "string" || !Array.isArray(value.runtimes) || value.runtimes.length !== NATIVE_CAPACITY_MODELS.size) throw new TypeError("invalid native capacity");
  const age = Date.now() - Date.parse(value.observed_at);
  if (!Number.isFinite(age) || age > 660000 || age < -10000) return null;
  const seen = new Set();
  const runtimes = value.runtimes.map(row => {
    const r = pick(row, ["runtime_id", "model_id", "capacity_verified", "parallel_slots", "context_per_slot", "idle_slots"]);
    if (!NATIVE_CAPACITY_MODELS.has(r.runtime_id) || seen.has(r.runtime_id) || r.model_id !== NATIVE_CAPACITY_MODELS.get(r.runtime_id) || typeof r.capacity_verified !== "boolean") throw new TypeError("invalid capacity identity");
    seen.add(r.runtime_id);
    const counts = [r.parallel_slots, r.context_per_slot, r.idle_slots];
    if (r.capacity_verified ? (!counts.every(Number.isInteger) || r.parallel_slots < 1 || r.parallel_slots > 64 || r.context_per_slot < 1 || r.context_per_slot > 2000000 || r.idle_slots < 0 || r.idle_slots > r.parallel_slots) : counts.some(x => x !== null)) throw new TypeError("invalid slot capacity");
    return r;
  });
  return {observed_at: value.observed_at, admission_applied: false, runtimes};
}
export function projectControlPlaneSection(section, document) {
  if (section === "fleet-observations") return projectFleetObservations(document);
  const spec = Object.hasOwn(SECTION, section) ? SECTION[section] : null;
  if (!spec || !isRecord(document)) throw new TypeError("unsupported control-plane section");
  const rows = document[spec.key];
  if (!Array.isArray(rows) || rows.length > spec.limit) {
    throw new TypeError("invalid control-plane rows");
  }
  const out = {};
  for (const field of spec.top) {
    if (!Object.hasOwn(document, field)) continue;
    if (section === "models" && field === "observer_observed_at") {
      const obs = document[field];
      if (!isRecord(obs)) throw new TypeError("invalid model observer reading");
      out[field] = pick(obs, ["assistx", "lmstudio"]);
    } else if (section === "models" && field === "native_capacity") {
      out[field] = nativeCapacity(document[field]);
    } else if (section === "models" && field === "fleet_runtime_nodes") {
      const runtime = document[field];
      if (!Array.isArray(runtime) || runtime.length > 6) throw new TypeError("unbounded fleet witnesses");
      out[field] = runtime.map(runtimeNode);
    } else {
      out[field] = scalar(document[field]);
    }
  }
  out[spec.key] = rows.map(row => {
    if (!isRecord(row) || REQUIRED[section].some(key =>
      typeof row[key] !== "string" || !row[key] || row[key].length > 160
    )) throw new TypeError("malformed telemetry row");
    const projected = {};
    for (const field of spec.row) {
      if (!Object.hasOwn(row ?? {}, field)) continue;
      projected[field] = section === "nodes" && field === "models"
        ? boundedNames(row[field], 12) : scalar(row[field]);
    }
    if (!isRecord(row)) throw new TypeError("malformed telemetry row");
    return projected;
  });
  if (section === "overview" && out.readonly !== true) {
    throw new TypeError("not a read-only projection");
  }
  return out;
}
export async function readBoundedPortalSection(section, response) {
  return projectControlPlaneSection(section, await boundedJson(response));
}

function projectFleetObservations(d) {
  const unavailable = { status: "unavailable", readonly: true };
  if (!isRecord(d) || d.status !== "reported" || d.readonly !== true ||
      d.source !== "fleet_observation_summary") return unavailable;
  const observed = Date.parse(d.observed_at);
  const now = Date.now();
  const latestObservation = Math.min(observed, now)/1000+10;
  if (!Number.isFinite(observed) || observed < now-90000 || observed > now+10000) return unavailable;
  const safeLabel = v => typeof v === "string" && /^[A-Za-z0-9_.:/@+ -]{1,120}$/.test(v) && !v.startsWith("/");
  const count = v => Number.isSafeInteger(v) && v >= 0 && v <= 1e14;
  const known = new Set(["x1-370:hermes","x1-370:opencode","x1-370:opencode-isolated","xwing:hermes","xwing:opencode"]);
  const streams = new Map();
  const groups = new Set(), phases = new Set();
  if (!Array.isArray(d.streams) || !d.streams.length || d.streams.length > 5 ||
      !Array.isArray(d.agent_usage) || d.agent_usage.length > 256 ||
      !Array.isArray(d.runtime_timing) || d.runtime_timing.length > 4) return unavailable;
  try {
    const ss = d.streams.map(r => {
      const x = pick(r, ["stream","initial_coverage_s","observed_through_s","age_s","records_retained"]);
      if (!known.has(x.stream) || streams.has(x.stream) || !["initial_coverage_s","observed_through_s","age_s","records_retained"].every(k=>count(x[k])) ||
          x.initial_coverage_s > x.observed_through_s || x.observed_through_s > latestObservation ||
          x.age_s !== Math.max(0, Math.floor(observed/1000) - x.observed_through_s)) throw Error("stream");
      streams.set(x.stream,x); return x;
    });
    const aa = d.agent_usage.map(r => {
      const x = pick(r,["stream","kind","provider","model","records","input_tokens","output_tokens","api_calls","unknown_input","unknown_output"]);
      const key = JSON.stringify([x.stream,x.kind,x.provider,x.model]);
      if (!streams.has(x.stream) || groups.has(key) || x.kind !== (x.stream.endsWith(":hermes")?"session_cumulative":"assistant_message_usage") ||
          !safeLabel(x.provider) || !safeLabel(x.model) || !["records","input_tokens","output_tokens","unknown_input","unknown_output"].every(k=>count(x[k])) ||
          Math.max(x.unknown_input,x.unknown_output)>x.records || x.records>streams.get(x.stream).records_retained ||
          (x.kind==="session_cumulative"?!count(x.api_calls):x.api_calls!==null)) throw Error("usage");
      groups.add(key); return x;
    });
    const tt = d.runtime_timing.map(r => {
      const x = pick(r,["host","phase","samples","reported_tokens","median_tokens_per_second","observed_s","model_attribution"]);
      const key = x.host+":"+x.phase;
      if (!["x1-370","xwing"].includes(x.host) || !["prompt","generation"].includes(x.phase) || phases.has(key) || x.model_attribution!==null ||
          !["samples","reported_tokens","observed_s"].every(k=>count(x[k])) || x.observed_s>latestObservation ||
          typeof x.median_tokens_per_second!=="number" || !Number.isFinite(x.median_tokens_per_second) || x.median_tokens_per_second<0 || x.median_tokens_per_second>1e7) throw Error("timing");
      phases.add(key); return x;
    });
    return {status:"reported",readonly:true,source:d.source,observed_at:d.observed_at,streams:ss,agent_usage:aa,runtime_timing:tt,
      agent_scope:"Last 24h by record creation; Hermes counters cumulative by session; no cross-source sum.",
      timing_scope:"Bounded log windows; timing phases are not request counts; model attribution unverified."};
  } catch { return unavailable; }
}
