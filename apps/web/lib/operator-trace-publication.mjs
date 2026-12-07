// Server-side orchestration only. Do not call from browser code.
// The injected authorizer must independently authenticate the human, check
// current operator entitlement and return a short-lived grant identity.
// The injected reader must independently enforce that authorization at
// AssistX's ingress. A shared monitor bearer is not an operator grant.
// Neither callback can be provided by an HTTP client or browser.
import { projectOperatorTimeline, specialistTraceAccounting } from "./operator-trace-timeline.mjs";
import { captureExecutionSelection, projectExecutionAccounting } from "./operator-execution-accounting.mjs";

const ACCOUNT = /^tailscale:[0-9a-f]{24}$(?![\s\S])/;
const ID = /^[A-Za-z0-9_.:/-]{1,128}$(?![\s\S])/;
const GRANT = /^[A-Za-z0-9_.:/-]{1,160}$(?![\s\S])/;
const matches = (v,re) => typeof v==="string" && re.test(v);
const unavailable = () => ({status:"unavailable",readonly:true});
const validTime = v => Number.isSafeInteger(v) && v>=0;
const MAX_READ_MS=9000, MAX_GRANT_MS=30000;

function captureGrant(g,at) {
  if (!g || g.scope!=="fleet_operator" || !matches(g.account_id,ACCOUNT) ||
      !matches(g.grant_id,GRANT) || !validTime(g.expires_at_ms) ||
      g.expires_at_ms<=at || g.expires_at_ms-at>MAX_GRANT_MS) return null;
  // Copy before awaiting: mutation of a grant object cannot change the binding.
  return Object.freeze({scope:g.scope,account_id:g.account_id,grant_id:g.grant_id,expires_at_ms:g.expires_at_ms});
}

export async function readOperatorTraceForPublication({correlationID, authorize, readTimeline, now=Date.now}={}) {
  try {
    if (!matches(correlationID,ID) || typeof authorize!=="function" || typeof readTimeline!=="function") return unavailable();
    const start=now();
    if (!validTime(start)) return unavailable();
    const first=await authorize();
    const checked=now();
    if (!validTime(checked) || checked<start || checked-start>=MAX_READ_MS) return unavailable();
    const grant=captureGrant(first,checked);
    if (!grant) return unavailable();
    const raw=await readTimeline(Object.freeze({correlation_id:correlationID,account_id:grant.account_id,grant_id:grant.grant_id}));
    const readAt=now();
    if (!validTime(readAt) || readAt<checked || readAt-start>=MAX_READ_MS || readAt>=grant.expires_at_ms) return unavailable();
    // Only allowlisted metadata is retained before the final authorization check.
    const timeline=projectOperatorTimeline(raw,grant.account_id,correlationID);
    if (!timeline) return unavailable();
    const accounting=specialistTraceAccounting(raw,grant.account_id,correlationID);
    const next=await authorize();
    const end=now();
    if (!validTime(end) || end<readAt || end-start>=MAX_READ_MS || end>=grant.expires_at_ms) return unavailable();
    const confirmed=captureGrant(next,end);
    if (!confirmed || confirmed.account_id!==grant.account_id || confirmed.grant_id!==grant.grant_id ||
        confirmed.expires_at_ms!==grant.expires_at_ms) return unavailable();
    return {status:"reported",readonly:true,timeline,accounting};
  } catch {
    // Do not expose raw upstream errors, grant IDs, account IDs or credentials.
    return unavailable();
  }
}


// Reader is an independently authorized, server-only ingress adapter.
// It must bind the selected query, authenticated account and grant; a shared
// monitor bearer cannot substitute for that operator identity.
export async function readExecutionAccountingForPublication({mobileIDs=[],specialistIDs=[],authorize,readAccounting,now=Date.now}={}) {
  try {
    const selection=captureExecutionSelection(mobileIDs,specialistIDs);
    if (!selection || typeof authorize!=="function" || typeof readAccounting!=="function") return unavailable();
    const start=now();
    if (!validTime(start)) return unavailable();
    const first=await authorize();
    const checked=now();
    if (!validTime(checked) || checked<start || checked-start>=MAX_READ_MS) return unavailable();
    const grant=captureGrant(first,checked);
    if (!grant) return unavailable();
    const raw=await readAccounting(Object.freeze({...selection,account_id:grant.account_id,grant_id:grant.grant_id}));
    const readAt=now();
    if (!validTime(readAt) || readAt<checked || readAt-start>=MAX_READ_MS || readAt>=grant.expires_at_ms) return unavailable();
    const accounting=projectExecutionAccounting(raw,selection);
    if (!accounting) return unavailable();
    const next=await authorize();
    const end=now();
    if (!validTime(end) || end<readAt || end-start>=MAX_READ_MS || end>=grant.expires_at_ms) return unavailable();
    const confirmed=captureGrant(next,end);
    if (!confirmed || confirmed.account_id!==grant.account_id || confirmed.grant_id!==grant.grant_id ||
        confirmed.expires_at_ms!==grant.expires_at_ms) return unavailable();
    return {status:"reported",readonly:true,accounting};
  } catch { return unavailable(); }
}
