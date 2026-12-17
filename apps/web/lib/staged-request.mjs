// Offline client contract for AssistX mobile staging v1.
// No network access, credentials, owner assertion, or execution grant here.
// A future server-side bridge must independently bind the authenticated OIDC
// subject to the upstream owner before using either request.
const HANDLE = /^model:v1:[0-9a-f]{32}$(?![\s\S])/;
const REQUEST = /^kmr:[0-9a-f]{32}$(?![\s\S])/;
const STATES = Object.freeze({
  staged: "Staged · execution not authorized",
  queued: "Reported queued · execution unverified",
  running: "Reported running · completion unverified",
  completion_unverified: "Reported finished · response unverified",
  failed: "Reported failed · no verified response",
  cancelled: "Reported cancelled · no verified response",
  hold: "On hold · no verified response",
});
const MAX_BYTES = 1024 * 1024;
const utf8 = new TextEncoder();
function exactKeys(obj, keys) {
  return obj !== null && typeof obj === "object" && !Array.isArray(obj) &&
    Object.keys(obj).length === keys.length &&
    keys.every(key => Object.hasOwn(obj, key));
}
function matches(value, pattern) {
  return typeof value === "string" && pattern.test(value);
}
export function prepareStagedRequest({requestId, modelHandle, messages, temperature = 0.2, maxTokens = 4096}) {
  if (!matches(requestId, REQUEST) || !matches(modelHandle, HANDLE) ||
      !Array.isArray(messages) || messages.length < 1 || messages.length > 80 ||
      !Number.isFinite(temperature) || temperature < 0 || temperature > 2 ||
      !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 32768) {
    throw new TypeError("Invalid staged request");
  }
  // Array.from visits sparse entries; map would serialize holes as null.
  const copy = Array.from(messages, message => {
    if (!exactKeys(message, ["role", "content"]) ||
        !["system", "user", "assistant"].includes(message.role) ||
        typeof message.content !== "string" || message.content.length < 1 ||
        [...message.content].length > 64000 ||
        /[\uD800-\uDFFF]/u.test(message.content)) {
      throw new TypeError("Invalid staged message");
    }
    return {role: message.role, content: message.content};
  });
  if (copy.at(-1).role !== "user") throw new TypeError("Invalid staged message: final role must be user");
  const body = JSON.stringify({request_id: requestId, model_handle: modelHandle,
    messages: copy, temperature, max_tokens: maxTokens, stream: false});
  if (utf8.encode(body).length > MAX_BYTES) throw new TypeError("Staged request too large");
  // Only immutable strings are returned. Never regenerate a request ID on retry.
  return Object.freeze({requestId, body});
}
export function stagedStatusPath(requestId) {
  if (!matches(requestId, REQUEST)) throw new TypeError("Invalid request reference");
  return "/api/v1/model/requests/" + requestId;
}
export function decodeStagedStatus(payload, requestId) {
  if (!matches(requestId, REQUEST) ||
      !exactKeys(payload, ["schema_version", "request_id", "state", "completion_verified", "execution_authorized"]) ||
      payload.schema_version !== 1 || payload.request_id !== requestId ||
      typeof payload.state !== "string" || !Object.hasOwn(STATES, payload.state) ||
      payload.completion_verified !== false || payload.execution_authorized !== false) {
    throw new TypeError("Unverified staged status");
  }
  return Object.freeze({requestId, state: payload.state, label: STATES[payload.state]});
}
