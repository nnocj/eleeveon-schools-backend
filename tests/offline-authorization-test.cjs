/** Run against the patched frontend: node tests/offline-authorization-test.cjs <frontend-root>. */
'use strict';
const assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs'),crypto=require('node:crypto');
const root=path.resolve(process.argv[2]||path.join(__dirname,'../frontend'));
const ts=require(require.resolve('typescript',{paths:[root]}));
require.extensions['.ts']=(mod,file)=>mod._compile(ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,file);
const storage=()=>{const map=new Map();return {getItem:k=>map.get(k)??null,setItem:(k,v)=>map.set(k,String(v)),removeItem:k=>map.delete(k)}};
global.localStorage=storage();global.sessionStorage=storage();global.window={localStorage,sessionStorage,location:{pathname:'/',search:''}};
const {resolveSavedLaunch,rememberIndependentLaunch}=require(path.join(root,'app/lib/offline/launchResolver.ts'));
const {verifyOfflineGrant}=require(path.join(root,'app/lib/auth/verifyOfflineGrant.ts'));
const branch={id:'branch-membership',accountId:'school-account',role:'branch_admin',schoolId:'school',branchId:'branch',active:true};
const teacher={id:'teacher-membership',accountId:'school-account',role:'teacher',schoolId:'school',branchId:'branch',teacherId:'teacher',active:true};
const user={id:'user',accountId:'school-account',memberships:[branch,teacher]};
const lookup=(u=user)=>resolveSavedLaunch({user:u,accountId:'school-account',account:{memberships:[{...teacher,id:'forged'}]},verifiedOffline:true});
(async()=>{
 localStorage.setItem('eleeveon_open_workspace',JSON.stringify({membership:{...branch,branchId:'wrong'},membershipId:branch.id}));
 localStorage.setItem('activeMembership',JSON.stringify(teacher));
 assert.equal(lookup()?.route,'/teacher');
 localStorage.removeItem('activeMembership');assert.equal(lookup(),null); // two signed roles, no valid preference
 assert.equal(lookup({...user,memberships:[branch]})?.route,'/branch-admin'); // sole authorized role
 localStorage.setItem('activeMembership',JSON.stringify({...branch,accountId:'other'}));
 assert.equal(lookup({...user,memberships:[]}),null); // unsigned account data cannot authorize
 window.location={pathname:'/independent/workspace',search:'?license=verified-licence'};
 rememberIndependentLaunch({userId:'user',accountId:'school-account',licenseId:'verified-licence'});
 assert.equal(lookup({...user,memberships:[branch],offlineGrantEdition:'independent',offlineGrantLicenseId:'verified-licence'})?.route,'/independent/workspace?license=verified-licence');
 assert.equal(lookup({...user,memberships:[branch],offlineGrantEdition:'cloud'})?.route,'/branch-admin');
 console.log('PASS: stale/foreign preferences cannot grant access; exact signed role and verified Independent route restore correctly');
 const {privateKey,publicKey}=crypto.generateKeyPairSync('rsa',{modulusLength:2048});
 const jwk=publicKey.export({format:'jwk'});const keys={test:jwk};
 const binding={userId:'user',accountId:'school-account',licenseId:'cloud:school-account',installationId:'fixture:123'};
 const now=Date.now();const payload={...binding,typ:'eleeveon.offline-grant.v1',grantId:'grant',membershipId:branch.id,role:'branch_admin',schoolId:'school',branchId:'branch',teacherId:null,edition:'cloud',permissionsRevision:'rev',issuedAt:new Date(now-1000).toISOString(),expiresAt:new Date(now+86400000).toISOString()};
 const token=p=>{const h=Buffer.from(JSON.stringify({alg:'RS256',typ:'JWT',kid:'test'})).toString('base64url');const b=Buffer.from(JSON.stringify(p)).toString('base64url');return h+'.'+b+'.'+crypto.sign('RSA-SHA256',Buffer.from(h+'.'+b),privateKey).toString('base64url');};
 const valid=token(payload);assert.equal((await verifyOfflineGrant(valid,binding,keys)).membershipId,branch.id);
 await assert.rejects(verifyOfflineGrant(valid,{...binding,accountId:'other'},keys));
 await assert.rejects(verifyOfflineGrant(valid,{...binding,installationId:'other'},keys));
 await assert.rejects(verifyOfflineGrant(token({...payload,expiresAt:new Date(now-10000).toISOString()}),binding,keys));
 await assert.rejects(verifyOfflineGrant(valid,binding,{}));
 const [h,b,s]=valid.split('.');await assert.rejects(verifyOfflineGrant(h+'.'+Buffer.from(JSON.stringify({...payload,role:'owner'})).toString('base64url')+'.'+s,binding,keys));
 console.log('PASS: signature, account, installation, expiry, trusted-key and tampered-role checks remain enforced');
})().catch(e=>{console.error(e);process.exitCode=1;});
