const test = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcryptjs");
const { AuthService } = require("../dist/auth/auth.service.js");
const { SchoolsGoogleService } = require("../dist/auth/schools-google.service.js");
process.env.SCHOOLS_GOOGLE_AUTH_ENABLED = "true";
process.env.SCHOOLS_GOOGLE_LINK_ENABLED = "true";
process.env.SCHOOLS_GOOGLE_CLIENT_ID = "123-example.apps.googleusercontent.com";
const actor = { id: "existing-user", accountId: "existing-school" };
const profile = {subject:"google-subject", email:"different@gmail.com", fullName:"Google Name", emailAuthoritative:true};
const password = "existing-password";
async function accounts(options={}) {
  const user = {id:actor.id, passwordHash:await bcrypt.hash(password, 4), lockedUntil:options.lockedUntil ?? null};
  const rows = [...(options.rows || [])];
  let created = 0, checked;
  const prisma = {
    appUser: {findFirst:async({where})=>{checked=where;return options.inactive ? null : user;}},
    schoolsGoogleIdentity: {
      findUnique:async({where})=>rows.find(r=>where.subject ? r.subject===where.subject : r.userId===where.userId) || null,
      create:async({data})=>{created++;const row={...data,createdAt:new Date()};rows.push(row);return row;},
    },
    $transaction:async(fn,opts)=>{assert.equal(opts.isolationLevel,"Serializable");return fn(prisma);},
  };
  const service=new AuthService(prisma,{}, {}, {});
  return {service,rows,created:()=>created,checked:()=>checked,user};
}
test("existing AppUser is linked without rewriting identity or school data",async()=>{
  const f=await accounts();const before={...f.user};
  const result=await f.service.linkGoogle(actor,profile,password);
  assert.equal(result.userId,actor.id);assert.equal(result.linked,true);
  assert.equal(f.rows[0].subject,profile.subject);assert.equal(f.rows[0].userId,actor.id);
  assert.deepEqual(f.user,before);assert.equal(f.checked().accountId,actor.accountId);
  assert.equal(f.checked().memberships.some.status,"active");
});
test("incorrect password makes no changes",async()=>{
  const f=await accounts();await assert.rejects(f.service.linkGoogle(actor,profile,"incorrect"));assert.equal(f.created(),0);
});
test("disabled or membership-inactive account cannot link",async()=>{
  const f=await accounts({inactive:true});await assert.rejects(f.service.linkGoogle(actor,profile,password));assert.equal(f.created(),0);
});
test("locked account cannot link",async()=>{
  const f=await accounts({lockedUntil:new Date(Date.now()+60000)});await assert.rejects(f.service.linkGoogle(actor,profile,password));assert.equal(f.created(),0);
});
test("Google subject linked to a different user cannot be reassigned",async()=>{
  const f=await accounts({rows:[{subject:profile.subject,userId:"other"}]});
  await assert.rejects(f.service.linkGoogle(actor,profile,password));assert.equal(f.created(),0);
});
test("existing Google link cannot be replaced",async()=>{
  const f=await accounts({rows:[{subject:"different",userId:actor.id}]});
  await assert.rejects(f.service.linkGoogle(actor,profile,password));assert.equal(f.created(),0);
});
test("same verified mapping is idempotent",async()=>{
  const f=await accounts({rows:[{subject:profile.subject,userId:actor.id,createdAt:new Date()}]});
  assert.equal((await f.service.linkGoogle(actor,profile,password)).linked,true);assert.equal(f.created(),0);
});
test("database uniqueness conflict cannot override an existing mapping",async()=>{
  const f=await accounts();f.service.prisma.$transaction=async()=>{throw Object.assign(new Error("unique"),{code:"P2002"});};
  await assert.rejects(f.service.linkGoogle(actor,profile,password),/conflict/i);assert.equal(f.created(),0);
});
test("link flag disabled denies mutations",async()=>{
  const f=await accounts();process.env.SCHOOLS_GOOGLE_LINK_ENABLED="false";
  try {await assert.rejects(f.service.linkGoogle(actor,profile,password));assert.equal(f.created(),0);}
  finally {process.env.SCHOOLS_GOOGLE_LINK_ENABLED="true";}
});
function challengeFixture() {
  const rows=new Map(), counters=new Map();
  const db={
    schoolsGoogleLinkRate:{
      async upsert({where,create}) {const r=counters.get(where.key)||{...create,attempts:0};r.attempts++;counters.set(where.key,r);return r;},
      async deleteMany(){return {count:0};},
    },
    schoolsGoogleChallenge:{
      async create({data}){rows.set(data.nonceHash,data);return data;},
      async deleteMany({where}){let count=0;for(const [key,r] of rows){
        const match=where.nonceHash ? key===where.nonceHash && r.browserHash===where.browserHash && r.purpose===where.purpose && r.expiresAt>where.expiresAt.gt : r.expiresAt<=where.expiresAt.lte;
        if(match){rows.delete(key);count++;}
      }return {count};},
    },
  };
  const service=new SchoolsGoogleService(db);
  let claims;
  service.verifier={async verifyIdToken(){return {getPayload:()=>claims};}};
  async function init(){const c=await service.linkChallenge(actor.id,actor.accountId);claims={iss:"https://accounts.google.com",aud:process.env.SCHOOLS_GOOGLE_CLIENT_ID,sub:profile.subject,email:profile.email,email_verified:true,nonce:c.nonce};return c;}
  return {service,init};
}
const credential="mock-credential-long-enough";
test("link challenge bound to existing user, school, browser and purpose",async()=>{
  const {service,init}=challengeFixture();const c=await init();
  await assert.rejects(service.verifyLink(credential,c.browser,"other",actor.accountId));
  await assert.rejects(service.verifyLink(credential,c.browser,actor.id,"other-school"));
  await assert.rejects(service.verifyLink(credential,"a".repeat(43),actor.id,actor.accountId));
  await assert.rejects(service.verify(credential,c.browser,"login"));
  assert.equal((await service.verifyLink(credential,c.browser,actor.id,actor.accountId)).subject,profile.subject);
  await assert.rejects(service.verifyLink(credential,c.browser,actor.id,actor.accountId));
});
test("five challenges per authenticated user per fixed window",async()=>{
  const {service,init}=challengeFixture();for(let i=0;i<5;i++) await init();
  await assert.rejects(init(),/Too many/);
  await service.linkChallenge("another-user",actor.accountId);
});
