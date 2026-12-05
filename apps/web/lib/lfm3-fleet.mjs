// Server-only LFM3 fleet routing. Never import this module into a client component.
// This module never auto-loads models, authorizes tools, or accepts client-provided URLs.
import { boundedJson } from "./stream-utils.mjs";

const MODEL_ID = /(?:^|[\/_-])lfm3[-_]?1[._-]?7b(?:$|[\/_-])/i;
const active = new Map();
const blockedUntil = new Map();
const lastSuccessfulAt = new Map();
const recentLatencyMs = new Map();
const failureCounts = new Map();
let roundRobinCursor = 0;
const SYSTEM_PROMPT = "You are Kipnerter, a helpful conversational assistant. Answer clearly and accurately. You cannot execute tools, browse private data, or act on the user's fleet through this public chat. Do not claim tool access.";
export const DISPLAY_MODEL = "LFM3-1.7B";
const OMNI_Q8_ID = "deathstar-lfm3-omni-2b-q8-rx480";
export function fleetDisplayModel(nodes = []) {
  return nodes.length && nodes.every(node => node.model === OMNI_Q8_ID) ? "LFM3 Omni 2B Q8" : DISPLAY_MODEL;
}

function privateHost(host) {
  const name = host.toLowerCase();
  if (/^[a-z0-9-]{1,63}$/.test(name) || name.endsWith(".ts.net")) return true;
  const parts = name.split(".");
  if (parts.length !== 4 || !parts.every(x => /^\d{1,3}$/.test(x) && +x <= 255)) return false;
  const [a, b] = parts.map(Number);
  return a === 10 || a === 127 || (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
}
export function endpointConfig(raw) {
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.length > 16) throw new Error("invalid endpoint configuration");
  const names = new Set();
  const origins = new Set();
  const nodes = parsed.map(row => {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("invalid endpoint");
    const { name, baseUrl, model, adapter = "lmstudio", maxInflight = 1, credentialEnv = null, role = "interactive", disableThinking = false, maxOutputTokens = null } = row;
    if (typeof name !== "string" || !/^[a-zA-Z0-9_-]{1,48}$/.test(name) || names.has(name)) throw new Error("invalid node name");
    names.add(name);
    if (typeof baseUrl !== "string" || baseUrl.length > 250) throw new Error("invalid endpoint URL");
    const url = new URL(baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search ||
        url.hash || !["", "/"].includes(url.pathname) || !privateHost(url.hostname)) {
      throw new Error("endpoint must be on the private fleet");
    }
    if (origins.has(url.origin)) throw new Error("duplicate endpoint origin");
    origins.add(url.origin);
    if (typeof model !== "string" || model.length > 128 || (!MODEL_ID.test(model) && model !== OMNI_Q8_ID)) throw new Error("endpoint must serve a reviewed LFM3 model");
    if (!["lmstudio", "openai"].includes(adapter) || !Number.isInteger(maxInflight) || maxInflight < 1 || maxInflight > 8) throw new Error("invalid endpoint adapter or limit");
    if (credentialEnv !== null && (typeof credentialEnv !== "string" || !/^KIPNERTER_LFM3_TOKEN_[A-Z0-9_]{1,48}$/.test(credentialEnv))) throw new Error("invalid per-node credential reference");
    if (!["interactive", "overflow"].includes(role)) throw new Error("invalid endpoint role");
    if (typeof disableThinking !== "boolean" || (maxOutputTokens !== null &&
        (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 32 || maxOutputTokens > 512))) throw new Error("invalid generation policy");
    if (model === OMNI_Q8_ID && (adapter !== "openai" || maxInflight !== 1 || !disableThinking || maxOutputTokens === null || maxOutputTokens > 128)) throw new Error("Omni Q8 requires reviewed generation policy");
    return { name, baseUrl: url.origin, model, adapter, maxInflight, credentialEnv, role, disableThinking, maxOutputTokens };
  });
  if (nodes.some(n => n.model === OMNI_Q8_ID) && nodes.some(n => n.model !== OMNI_Q8_ID)) throw new Error("mixed LFM3 model versions require separate rosters");
  return nodes;
}

function headers(token) {
  return { Accept: "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
}
function fetchSignal(signal, milliseconds) {
  const timeout = AbortSignal.timeout(milliseconds);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
export function isLoaded(entry, node) {
  if (!entry || entry.type === "embedding") return false;
  return (entry.key === node.model || entry.id === node.model ||
    (Array.isArray(entry.loaded_instances) && entry.loaded_instances.some(x => x?.id === node.model))) &&
    Array.isArray(entry.loaded_instances) && entry.loaded_instances.length > 0;
}
export async function endpointReady(node, { fetchImpl = fetch, token = "", signal } = {}) {
  const path = node.adapter === "lmstudio" ? "/api/v1/models" : "/v1/models";
  const res = await fetchImpl(node.baseUrl + path, {
    method: "GET", headers: headers(token), signal: fetchSignal(signal, 3000),
    redirect: "error", cache: "no-store",
  });
  const doc = await boundedJson(res, 128000);
  if (node.adapter === "lmstudio") return Array.isArray(doc.models) && doc.models.some(m => isLoaded(m, node));
  // OpenAI-compatible model listings do not prove residency; a successful
  // generation is required before reporting actual inference success.
  return Array.isArray(doc.data) && doc.data.some(m => m?.id === node.model);
}
function orderedNodes(nodes) {
  const now = Date.now();
  const candidates = [...nodes].filter(n => (blockedUntil.get(n.name) || 0) < now &&
    (active.get(n.name) || 0) < n.maxInflight);
  // Keep requests distributed when several eligible nodes have equal load.
  const offset = roundRobinCursor++ % Math.max(1, candidates.length);
  const order = new Map(candidates.map((n, index) => [n.name, (index - offset + candidates.length) % candidates.length]));
  return candidates.sort((a, b) => (a.role === "overflow" ? 1 : 0) - (b.role === "overflow" ? 1 : 0) ||
    (active.get(a.name) || 0) / a.maxInflight -
    (active.get(b.name) || 0) / b.maxInflight || order.get(a.name) - order.get(b.name));
}
export function fleetRuntimeSnapshot(node) {
  const inFlight = active.get(node.name) || 0;
  const remainingCooldownMs = Math.max(0, (blockedUntil.get(node.name) || 0) - Date.now());
  return {
    inFlight,
    maxInflight: node.maxInflight,
    cooldown: remainingCooldownMs > 0,
    lastLatencyMs: recentLatencyMs.get(node.name) ?? null,
  };
}
function registerFailure(node) {
  const failures = Math.min(5, (failureCounts.get(node.name) || 0) + 1);
  failureCounts.set(node.name, failures);
  blockedUntil.set(node.name, Date.now() + Math.min(30000, 3000 * (2 ** (failures - 1))));
}
function registerSuccess(node, startedAt) {
  lastSuccessfulAt.set(node.name, Date.now());
  const latency = Math.max(0, Date.now() - startedAt);
  const previous = recentLatencyMs.get(node.name);
  recentLatencyMs.set(node.name, Math.round(previous === undefined ? latency : 0.3 * latency + 0.7 * previous));
  failureCounts.delete(node.name);
  blockedUntil.delete(node.name);
}
function reserve(node) {
  if ((blockedUntil.get(node.name) || 0) > Date.now() ||
      (active.get(node.name) || 0) >= node.maxInflight) return false;
  active.set(node.name, (active.get(node.name) || 0) + 1);
  return true;
}
function release(node) { active.set(node.name, Math.max(0, (active.get(node.name) || 1) - 1)); }

export function validateMessages(messages) {
  if (!Array.isArray(messages) || !messages.length || messages.length > 12) throw new Error("invalid message count");
  const clean = messages.map(m => {
    if (!m || !["user", "assistant"].includes(m.role) || typeof m.content !== "string" ||
        !m.content.trim() || m.content.length > 4000) throw new Error("invalid message");
    return { role: m.role, content: m.content.trim() };
  });
  if (clean.at(-1).role !== "user") throw new Error("last message must be user");
  // A dozen individually valid messages can exceed a 1536-token CPU slot.
  // Keep the newest contiguous turns within a conservative UTF-8 byte budget;
  // never silently truncate the latest user prompt.
  const budgetBytes = 5000;
  const recent = [];
  let used = 0;
  for (let i = clean.length - 1; i >= 0; i--) {
    const cost = new TextEncoder().encode(clean[i].content).byteLength + 24;
    if (used + cost > budgetBytes) {
      if (!recent.length) throw new Error("last message exceeds LFM3 context budget");
      break;
    }
    recent.unshift(clean[i]);
    used += cost;
  }
  return [{ role: "system", content: SYSTEM_PROMPT }, ...recent];
}
// Context-bound admission is per worker: CPU overflow has 1536 tokens,
// while the current GPU research lanes use 2048. Byte-based budgets are
// deliberately stricter than either model window to leave space for special
// tokens, chat templates, and response tokens.
export function fitNodeContext(payload, node) {
  const byteCap = node.role === "overflow" ? 900 : 1300;
  const encoder = new TextEncoder();
  let bytes = encoder.encode(payload[0].content).byteLength + 32;
  const selected = [];
  for (let i = payload.length - 1; i >= 1; i--) {
    const cost = encoder.encode(payload[i].content).byteLength + 40;
    if (bytes + cost > byteCap) {
      // Never silently shorten a user's newest message.
      if (!selected.length) return null;
      break;
    }
    selected.unshift(payload[i]);
    bytes += cost;
  }
  return [payload[0], ...selected];
}

// Private-operator diagnostics: discover only *configured* LFM3 candidates.
// An OpenAI model-list entry is catalog evidence, not loaded-model proof;
// only a successful generation in this process can upgrade it to "served".
export async function discoverFleetNodes(nodes, {
  fetchImpl = fetch, resolveToken = null, token = "", signal,
} = {}) {
  if (!Array.isArray(nodes) || nodes.length > 16) throw new Error("invalid fleet roster");
  return Promise.all(nodes.map(async node => {
    const summary = {
      name: node.name, role: node.role, ...fleetRuntimeSnapshot(node),
      state: "unavailable",
    };
    try {
      const key = resolveToken ? resolveToken(node) : token;
      if (node.credentialEnv && !key) {
        summary.state = "missing-credential";
        return summary;
      }
      const advertised = await endpointReady(node, { fetchImpl, token: key, signal });
      if (advertised) {
        summary.state = node.adapter === "lmstudio" ? "loaded" : "catalog-listed";
        const success = lastSuccessfulAt.get(node.name);
        if (typeof success === "number" && Date.now() - success < 3600000) {
          summary.state = "served";
          summary.lastSuccessAt = new Date(success).toISOString();
        }
      }
    } catch {
      // Unavailable hosts remain unqualified, and error details are not
      // returned to a client.
    }
    return summary;
  }));
}

export async function completeFleetChat(messages, {
  nodes, fetchImpl = fetch, token = "", resolveToken = null, signal,
} = {}) {
  const payload = validateMessages(messages);
  if (signal?.aborted) return { status: 499, error: "Request cancelled." };
  if (!Array.isArray(nodes) || nodes.length === 0) return { status: 503, error: "LFM3 fleet is not configured." };
  // A newest prompt that does not fit *any* configured model context is a
  // client-size error, not evidence that GPUs are down. Do this before
  // discovering or reserving workers, and never truncate the user's turn.
  if (!nodes.some(node => fitNodeContext(payload, node) !== null)) {
    return { status: 413, error: "The latest message exceeds the available LFM3 context window. Shorten the message." };
  }
  let hadFree = false;
  const itinerary = orderedNodes(nodes);
  const deadlineAt = Date.now() + 43000; // iOS client timeout is 55s; reserve room for network overhead.
  for (const [index, node] of itinerary.entries()) {
    if (signal?.aborted) return { status: 499, error: "Request cancelled." };
    if (Date.now() >= deadlineAt - 1000) break;
    hadFree = true;
    if (!reserve(node)) continue;
    try {
      const startedAt = Date.now();
      const nodeToken = resolveToken ? resolveToken(node) : token;
      if (node.credentialEnv && !nodeToken) continue;
      const ready = await endpointReady(node, { fetchImpl, token: nodeToken, signal });
      if (signal?.aborted) return { status: 499, error: "Request cancelled." };
      if (!ready) {
        registerFailure(node);
        continue;
      }
      if (signal?.aborted) return { status: 499, error: "Request cancelled." };
      if (Date.now() >= deadlineAt - 1000) break;
      const attemptsLeft = itinerary.length - index;
      const attemptMs = Math.min(42000, Math.max(1000,
        Math.floor((deadlineAt - Date.now() - 1000) / attemptsLeft)));
      const fitted = fitNodeContext(payload, node);
      if (!fitted) continue; // This node cannot hold the latest user turn.
      const upstream = await fetchImpl(node.baseUrl + "/v1/chat/completions", {
        method: "POST", signal: fetchSignal(signal, attemptMs),
        // Never follow a model-server redirect to an unapproved host with
        // private fleet payloads or credentials.
        redirect: "error",
        headers: { ...headers(nodeToken), "Content-Type": "application/json" },
        body: JSON.stringify({ model: node.model, messages: fitted, stream: false,
          max_tokens: node.maxOutputTokens ?? (node.role === "overflow" ? 256 : 512),
          temperature: 0.1, top_k: 50, repeat_penalty: 1.1,
          ...(node.disableThinking === true ? { chat_template_kwargs: { enable_thinking: false } } : {}) }),
        cache: "no-store",
      });
      if (signal?.aborted) return { status: 499, error: "Request cancelled." };
      if (!upstream.ok) {
        registerFailure(node);
        continue;
      }
      const response = await boundedJson(upstream, 128000);
      if (signal?.aborted) return { status: 499, error: "Request cancelled." };
      const choice = response?.choices?.[0];
      // Older adapters may omit model and finish_reason. Reject explicit
      // contradictory identity or non-chat terminal reasons rather than
      // crediting them as successful LFM3 responses.
      if ((response.model !== undefined && response.model !== node.model) ||
          (choice?.finish_reason !== undefined && !["stop", "length"].includes(choice.finish_reason)) ||
          (Array.isArray(choice?.message?.tool_calls) && choice.message.tool_calls.length)) {
        registerFailure(node);
        continue;
      }
      const content = choice?.message?.content;
      if (typeof content !== "string" || !content.trim() || content.length > 16000) {
        registerFailure(node);
        continue;
      }
      registerSuccess(node, startedAt);
      return { status: 200, reply: content, model: fleetDisplayModel([node]), runtime: node.name };
    } catch (error) {
      if (signal?.aborted) return { status: 499, error: "Request cancelled." };
      registerFailure(node);
      // Network or runtime failures can use another LFM3 node. Never switch model families.
    } finally {
      release(node);
    }
  }
  return { status: 503, error: hadFree ? "No verified LFM3 fleet runtime responded." : "All configured LFM3 runtimes are busy or unavailable." };
}
