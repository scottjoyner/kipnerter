// Server-only verification of an independently issued AssistX gateway assertion.
// This module neither signs nor forwards requests. A NextAuth session is NOT
// an AssistX owner grant. The private issuer must authenticate the human itself.
import { createHash, createPublicKey, timingSafeEqual, verify } from "node:crypto";
import { validatedTsidpIssuer } from "./tsidp-config.mjs";
import { stagedStatusPath } from "./staged-request.mjs";

const DOMAIN = Buffer.from("assistx-kipnerter-owner-assertion-v1\0");
const POST_PATH = "/api/v1/model/requests";
const ASCII = /^[!-~]{1,160}$(?![\s\S])/;
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9._+@-]{0,159}$(?![\s\S])/;
const SHA = /^[0-9a-f]{64}$(?![\s\S])/;
const KEYS = ["aud", "body_sha256", "exp", "iat", "method", "owner_issuer", "owner_subject", "path"];
function denied() { throw new Error("Independent owner binding unavailable"); }
function exactKeys(obj, keys) {
  return obj && typeof obj === "object" && !Array.isArray(obj) &&
    Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k));
}
function text(value, pattern = ASCII) {
  return typeof value === "string" && pattern.test(value);
}
function decode(encoded) {
  if (typeof encoded !== "string" || !/^[A-Za-z0-9_-]+$(?![\s\S])/.test(encoded)) denied();
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.toString("base64url") !== encoded) denied();
  return bytes;
}
function sha(bytes) { return createHash("sha256").update(bytes).digest("hex"); }

// Server-owned explicit tuples, not the cross product of email and subject
// allowlists. Map only exact configured issuer, stable subject and email.
// Do not load bindings from request body, query, cookie or browser headers.
export function resolveOwnerBinding({session, oidcIssuer, bindings}) {
  const issuer = validatedTsidpIssuer(oidcIssuer);
  if (!issuer || issuer !== oidcIssuer || !Array.isArray(bindings) ||
      bindings.length < 1 || bindings.length > 32 ||
      !text(session?.user?.id) || !text(session?.user?.email, LOGIN)) denied();
  const seen = new Set(), owners = new Set();
  let match;
  for (const b of bindings) {
    if (!exactKeys(b, ["oidcIssuer", "oidcSubject", "email", "ownerIssuer", "ownerLogin"]) ||
        b.oidcIssuer !== issuer || !text(b.oidcSubject) || !text(b.email, LOGIN) ||
        b.email !== b.email.toLowerCase() || !text(b.ownerIssuer) ||
        !text(b.ownerLogin, LOGIN) || b.ownerLogin !== b.ownerLogin.toLowerCase()) denied();
    const identity = JSON.stringify([b.oidcIssuer, b.oidcSubject]);
    const owner = JSON.stringify([b.ownerIssuer, b.ownerLogin]);
    if (seen.has(identity) || owners.has(owner)) denied();
    seen.add(identity); owners.add(owner);
    if (b.oidcSubject === session.user.id && b.email === session.user.email.toLowerCase()) match = b;
  }
  if (!match) denied();
  return Object.freeze({owner_issuer: match.ownerIssuer, owner_subject: match.ownerLogin});
}

export function verifyIndependentOwnerAssertion({assertion, session, oidcIssuer, bindings,
  publicKeyPem, publicKeySha256, audience, method, requestId, body, now}) {
  try {
    const owner = resolveOwnerBinding({session, oidcIssuer, bindings});
    if (!text(audience) || !text(publicKeySha256, SHA) ||
        !Number.isSafeInteger(now) || now < 1 ||
        typeof session.expires !== "string" || !Number.isFinite(Date.parse(session.expires)) ||
        Date.parse(session.expires) <= now * 1000 ||
        typeof assertion !== "string" || assertion.length > 8192 ||
        !Buffer.isBuffer(body) || body.length > 1024 * 1024) denied();
    let path;
    if (method === "GET" && body.length === 0) path = stagedStatusPath(requestId);
    else if (method === "POST" && body.length > 0) {
      stagedStatusPath(requestId);
      const parsed = JSON.parse(body.toString("utf8"));
      if (parsed?.request_id !== requestId || parsed?.stream !== false) denied();
      path = POST_PATH;
    } else denied();
    const key = createPublicKey(publicKeyPem);
    if (key.asymmetricKeyType !== "ed25519") denied();
    const jwk = key.export({format: "jwk"});
    const rawKey = decode(jwk.x);
    if (rawKey.length !== 32 || !timingSafeEqual(Buffer.from(sha(rawKey), "hex"), Buffer.from(publicKeySha256, "hex"))) denied();
    const parts = assertion.split(".");
    if (parts.length !== 2) denied();
    const raw = decode(parts[0]), signature = decode(parts[1]);
    if (signature.length !== 64 || !verify(null, Buffer.concat([DOMAIN, raw]), key, signature)) denied();
    const claims = JSON.parse(raw.toString("utf8"));
    if (!exactKeys(claims, KEYS) ||
        !raw.equals(Buffer.from(JSON.stringify(Object.fromEntries(KEYS.map(k => [k, claims[k]]))))) ||
        claims.aud !== audience || claims.owner_issuer !== owner.owner_issuer ||
        claims.owner_subject !== owner.owner_subject || claims.method !== method ||
        claims.path !== path || claims.body_sha256 !== sha(body) ||
        !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) ||
        claims.iat > now || now >= claims.exp || claims.exp > claims.iat + 30) denied();
    // Never return a permission, session token, or assertion to the browser.
    return Object.freeze({owner, path, method, bodySha256: claims.body_sha256, expiresAt: claims.exp});
  } catch { denied(); }
}
