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
function nativeCapacity(value) {
  if (value === null) return null;
  if (!isRecord(value) || value.admission_applied !== false || typeof value.observed_at !== "string" || !Array.isArray(value.runtimes) || value.runtimes.length !== 4) throw new TypeError("invalid native capacity");
  const age = Date.now() - Date.parse(value.observed_at);
  if (!Number.isFinite(age) || age > 660000 || age < -10000) return null;
  const seen = new Set();
  const runtimes = value.runtimes.map(row => {
    const r = pick(row, ["runtime_id", "model_id", "capacity_verified", "parallel_slots", "context_per_slot", "idle_slots"]);
    if (typeof r.runtime_id !== "string" || !/^[a-z0-9-]{1,80}$/.test(r.runtime_id) || seen.has(r.runtime_id) || typeof r.model_id !== "string" || !/^[a-z0-9.-]{1,120}$/.test(r.model_id) || typeof r.capacity_verified !== "boolean") throw new TypeError("invalid capacity identity");
    seen.add(r.runtime_id);
    const counts = [r.parallel_slots, r.context_per_slot, r.idle_slots];
    if (r.capacity_verified ? (!counts.every(Number.isInteger) || r.parallel_slots < 1 || r.parallel_slots > 64 || r.context_per_slot < 1 || r.context_per_slot > 2000000 || r.idle_slots < 0 || r.idle_slots > r.parallel_slots) : counts.some(x => x !== null)) throw new TypeError("invalid slot capacity");
    return r;
  });
  return {observed_at: value.observed_at, admission_applied: false, runtimes};
}
export function projectAgentRounds(value) {
  if (!Array.isArray(value) || value.length > 6) throw new TypeError("invalid agent rounds");
  const seen = new Set(), profiles = new Set();
  const rows = value.map(row => {
    if (!isRecord(row) || !["lfm3","inkling","qwen","ornith","omni"].includes(row.profile) ||
        !Number.isInteger(row.round) || row.round < 1 || row.round > 6 || seen.has(row.round)) {
      throw new TypeError("invalid agent round identity");
    }
    seen.add(row.round); profiles.add(row.profile);
    const usage = row.usage;
    if (usage === null && row.usage_source === null) {
      return {profile:row.profile, round:row.round, usage:null, usage_source:null};
    }
    if (!isRecord(usage) || row.usage_source !== "provider_reported" ||
        ![usage.prompt_tokens,usage.completion_tokens].every(n => Number.isInteger(n) && n >= 0 && n <= 1e9) ||
        !Number.isInteger(usage.total_tokens) || usage.total_tokens !== usage.prompt_tokens + usage.completion_tokens) {
      throw new TypeError("invalid reported usage");
    }
    return {profile:row.profile, round:row.round, usage_source:"provider_reported",
            usage:{prompt_tokens:usage.prompt_tokens,completion_tokens:usage.completion_tokens,total_tokens:usage.total_tokens}};
  });
  if (profiles.size > 1) throw new TypeError("conflicting profiles");
  return rows.sort((a,b)=>a.round-b.round);
}
export function projectControlPlaneSection(section, document) {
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
    if (section === "traces" && /^agentloop:[0-9a-f]{64}$/.test(row.correlation_id) && Object.hasOwn(row, "agent_rounds")) {
      try { projected.agent_rounds = projectAgentRounds(row.agent_rounds); } catch { /* optional evidence unavailable */ }
    }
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
