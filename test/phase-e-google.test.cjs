// Mocked unit tests for the new challenge/identity service; no real Google or database traffic.
const assert = require("node:assert/strict");
const test = require("node:test");
const { createHash } = require("node:crypto");
const { SchoolsGoogleService } = require("../dist/auth/schools-google.service.js");
// Run after npm run build, with Google SDK installed. The verifier is replaced by a test double.
const cid = "123-example.apps.googleusercontent.com";
process.env.SCHOOLS_GOOGLE_AUTH_ENABLED = "true";
process.env.SCHOOLS_GOOGLE_CLIENT_ID = cid;
function fixture() {
  const rows = new Map();
  const db = { schoolsGoogleChallenge: {
    async create({data}) { rows.set(data.nonceHash,data); return data; },
    async deleteMany({where}) {
      let count=0;
      for (const [key,r] of rows) {
        const matches=where.nonceHash ? key===where.nonceHash && r.browserHash===where.browserHash && r.purpose===where.purpose && r.expiresAt>where.expiresAt.gt : r.expiresAt<=where.expiresAt.lte;
        if(matches){rows.delete(key);count++;}
      }
      return {count};
    },
  }};
  const service = new SchoolsGoogleService(db);
  let claims;
  service.verifier = { async verifyIdToken({audience}) {
    assert.equal(audience,cid); return {getPayload:()=>claims};
  }};
  async function init(purpose="login", overrides={}) {
    const c=await service.challenge(purpose);
    claims={iss:"https://accounts.google.com",aud:cid,sub:"stable-google-id",email:"example@gmail.com",email_verified:true,name:"Example",nonce:c.nonce,...overrides};
    return c;
  }
  return {service,init,rows};
}
const credential="mock-credential-that-is-long-enough";
test("valid identity and single-use challenge",async()=>{
  const {service,init}=fixture(); const c=await init();
  const profile=await service.verify(credential,c.browser,"login");
  assert.equal(profile.subject,"stable-google-id"); assert.equal(profile.emailAuthoritative,true);
  await assert.rejects(service.verify(credential,c.browser,"login"));
});
test("wrong browser rejected",async()=>{
  const {service,init}=fixture(); await init();
  await assert.rejects(service.verify(credential,"a".repeat(43),"login"));
});
test("wrong purpose rejected",async()=>{
  const {service,init}=fixture(); const c=await init("register");
  await assert.rejects(service.verify(credential,c.browser,"login"));
});
test("incorrect nonce rejected",async()=>{
  const {service,init}=fixture(); const c=await init("login",{nonce:"a".repeat(43)});
  await assert.rejects(service.verify(credential,c.browser,"login"));
});
test("unverified email rejected",async()=>{
  const {service,init}=fixture(); const c=await init("login",{email_verified:false});
  await assert.rejects(service.verify(credential,c.browser,"login"));
});
test("wrong issuer rejected",async()=>{
  const {service,init}=fixture(); const c=await init("login",{iss:"https://evil.example"});
  await assert.rejects(service.verify(credential,c.browser,"login"));
});
test("wrong audience rejected",async()=>{
  const {service,init}=fixture(); const c=await init("login",{aud:"other"});
  await assert.rejects(service.verify(credential,c.browser,"login"));
});
test("expired challenge rejected",async()=>{
  const {service,init,rows}=fixture(); const c=await init();
  for(const r of rows.values()) r.expiresAt=new Date(0);
  await assert.rejects(service.verify(credential,c.browser,"login"));
});
test("third-party email not authoritative",async()=>{
  const {service,init}=fixture(); const c=await init("register",{email:"user@example.org"});
  assert.equal((await service.verify(credential,c.browser,"register")).emailAuthoritative,false);
});
test("Workspace email authoritative",async()=>{
  const {service,init}=fixture(); const c=await init("register",{email:"user@example.org",hd:"example.org"});
  assert.equal((await service.verify(credential,c.browser,"register")).emailAuthoritative,true);
});
test("concurrent replay succeeds only once",async()=>{
  const {service,init}=fixture(); const c=await init();
  const results=await Promise.allSettled([service.verify(credential,c.browser,"login"),service.verify(credential,c.browser,"login")]);
  assert.equal(results.filter(x=>x.status==="fulfilled").length,1);
});
test("feature flag off",async()=>{
  const {service}=fixture(); process.env.SCHOOLS_GOOGLE_AUTH_ENABLED="false";
  try { await assert.rejects(service.challenge("login")); } finally {process.env.SCHOOLS_GOOGLE_AUTH_ENABLED="true";}
});
