const test = require("node:test");
const assert = require("node:assert/strict");
const { AuthService } = require("../dist/auth/auth.service.js");
const profile = {subject:"google-subject",email:"test@gmail.com",fullName:"Test",emailAuthoritative:true};
function fixture({identity=null,existing=null,lockedUntil=null}={}) {
  let registered, refreshed;
  const prisma={
    schoolsGoogleIdentity:{findUnique:async()=>identity},
    appUser:{findFirst:async()=>existing,findUnique:async()=>({lockedUntil})},
  };
  const service=new AuthService(prisma,{}, {}, {});
  service.registerInternal=async(dto,p)=>{registered={dto,p};return registered;};
  service.refreshForUser=async(id)=>{refreshed=id;return {id};};
  return {service,registered:()=>registered,refreshed:()=>refreshed};
}
test("existing email is never linked or registered again",async()=>{
  const f=fixture({existing:{id:"legacy"}});
  await assert.rejects(f.service.registerWithGoogle(profile,{accountName:"School"}));
  assert.equal(f.registered(),undefined);
});
test("unlinked Google sign-in never falls back to email",async()=>{
  const f=fixture({existing:{id:"legacy"}});
  await assert.rejects(f.service.loginWithGoogle(profile));
  assert.equal(f.refreshed(),undefined);
});
test("known subject maps only to its Schools user",async()=>{
  const f=fixture({identity:{userId:"linked"}});
  assert.deepEqual(await f.service.loginWithGoogle(profile),{id:"linked"});
});
test("locked linked account rejected",async()=>{
  const f=fixture({identity:{userId:"linked"},lockedUntil:new Date(Date.now()+60000)});
  await assert.rejects(f.service.loginWithGoogle(profile));
});
test("duplicate Google subject refused on registration",async()=>{
  const f=fixture({identity:{userId:"linked"}});
  await assert.rejects(f.service.registerWithGoogle(profile,{accountName:"School"}));
});
test("third-party email cannot create a Google-only account",async()=>{
  const f=fixture();
  await assert.rejects(f.service.registerWithGoogle({...profile,emailAuthoritative:false},{accountName:"School"}));
});
test("new registration retains commercial intent and uses random password",async()=>{
  const f=fixture();
  const result=await f.service.registerWithGoogle(profile,{accountName:"School",selectedPlanId:"plan-1"});
  assert.equal(result.dto.email,profile.email);assert.equal(result.dto.selectedPlanId,"plan-1");
  assert.equal(result.p.subject,profile.subject);assert.match(result.dto.password,/^[A-Za-z0-9_-]{43}$/);
});
