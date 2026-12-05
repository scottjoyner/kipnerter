import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { prepareStagedRequest } from "../lib/staged-request.mjs";
import { resolveOwnerBinding, verifyIndependentOwnerAssertion } from "../lib/web-owner-binding.mjs";

const issuer = "https://fixture.example.ts.net";
const now = 1800000000;
const session = {user: {id: "user:123", email: "fixture@example.test"}, expires: new Date((now + 60)*1000).toISOString()};
const bindings = [{oidcIssuer: issuer, oidcSubject: "user:123", email: "fixture@example.test",
  ownerIssuer: "independent-gateway", ownerLogin: "fixture@example.test"}];
const requestId = "kmr:" + "a".repeat(32);
const body = Buffer.from(prepareStagedRequest({requestId, modelHandle: "model:v1:"+"b".repeat(32),
  messages: [{role: "user", content: "synthetic"}]}).body);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
function fixture(method="POST") {
  const {privateKey, publicKey} = generateKeyPairSync("ed25519");
  const requestBody = method === "GET" ? Buffer.alloc(0) : body;
  const args = {session, oidcIssuer: issuer, bindings, publicKeyPem: publicKey.export({type:"spki",format:"pem"}),
    publicKeySha256: sha(Buffer.from(publicKey.export({format:"jwk"}).x,"base64url")),
    audience: "fixture-api", method, requestId, body: requestBody, now};
  const claims = {aud: args.audience, body_sha256: sha(requestBody), exp: now+20, iat: now, method,
    owner_issuer: bindings[0].ownerIssuer, owner_subject: bindings[0].ownerLogin,
    path: method === "GET" ? "/api/v1/model/requests/"+requestId : "/api/v1/model/requests"};
  function issue(changes={}) {
    const bytes = Buffer.from(JSON.stringify({...claims,...changes}));
    return bytes.toString("base64url")+"."+sign(null,Buffer.concat([Buffer.from("assistx-kipnerter-owner-assertion-v1\0"),bytes]),privateKey).toString("base64url");
  }
  return {args:{...args, assertion:issue()},issue};
}
test("explicit paired identity rejects independently allowlisted cross-pair", () => {
  assert.equal(resolveOwnerBinding({session,oidcIssuer:issuer,bindings}).owner_subject,"fixture@example.test");
  const other={...bindings[0],oidcSubject:"user:456",email:"second@example.test",ownerLogin:"second@example.test"};
  assert.throws(()=>resolveOwnerBinding({session:{...session,user:{id:"user:456",email:session.user.email}},oidcIssuer:issuer,bindings:[...bindings,other]}));
  assert.throws(()=>resolveOwnerBinding({session,oidcIssuer:issuer,bindings:[...bindings,{...other,ownerLogin:bindings[0].ownerLogin}]}));
  assert.throws(()=>resolveOwnerBinding({session,oidcIssuer:issuer,bindings:[]}));
});
test("independent proof verifies exact POST and GET and returns no execution permission",()=>{
  for (const method of ["POST","GET"]) {
    const {args}=fixture(method);const checked=verifyIndependentOwnerAssertion(args);
    assert.equal(checked.method,method);assert.equal(checked.bodySha256,sha(args.body));
    assert.equal(checked.owner.owner_subject,session.user.email);
    assert.ok(!Object.hasOwn(checked,"execution_authorized"));
  }
});
test("independent proof rejects substituted owner, wire, route, time and authority",()=>{
  const {args,issue}=fixture();
  for (const changes of [{owner_subject:"other@example.test"},{owner_issuer:"other"},{aud:"other"},
    {body_sha256:"0".repeat(64)},{path:"/api/v1/model/chat/completions"},{method:"GET"},
    {iat:now+1},{exp:now},{exp:now+31},{extra:true}]) {
    assert.throws(()=>verifyIndependentOwnerAssertion({...args,assertion:issue(changes)}));
  }
  for (const changes of [{publicKeySha256:"0".repeat(64)}, {body:Buffer.from("{}")}, {requestId:"kmr:"+"c".repeat(32)},
    {oidcIssuer:"https://other.example.ts.net"},{now:now+21},{assertion:"invalid"},
    {session:{...session,expires:new Date(now*1000).toISOString()}}]) {
    assert.throws(()=>verifyIndependentOwnerAssertion({...args,...changes}));
  }
});
