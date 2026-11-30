const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DriveService}=require('../dist/src/drive/drive.service.js');
const actor={id:'owner',accountId:'a',role:'super_admin',activeMembershipId:'m'};
function fixture(){
 const membership={id:'m',accountId:'a',role:'super_admin',active:true,status:'active',endedAt:null,suspendedAt:null};
 const user={active:true,accountId:'a',account:{status:'active'},memberships:[membership]};
 const license={accountId:'a',status:'active',revokedAt:null,suspendedAt:null};
 const entitlement={status:'active',syncPolicy:'platform_only',perpetualLicense:license};
 let reads=0;
 const service=new DriveService({appUser:{findUnique:async()=>user},accountEntitlement:{findUnique:async()=>entitlement},backupConnection:{findUnique:async()=>{reads++;return null}}});
 return {service,user,membership,license,entitlement,reads:()=>reads};
}
test('active Owner can read Drive status',async()=>{const f=fixture();assert.equal((await f.service.status(actor)).connected,false);assert.equal(f.reads(),1)});
for(const [name,mutate] of Object.entries({
 'disabled user':f=>f.user.active=false,
 'different user account':f=>f.user.accountId='b',
 'disabled account':f=>f.user.account.status='disabled',
 'inactive membership':f=>f.membership.active=false,
 'ended membership':f=>f.membership.endedAt=new Date(),
 'suspended membership':f=>f.membership.suspendedAt=new Date(),
 'changed role':f=>f.membership.role='teacher',
 'different membership account':f=>f.membership.accountId='b',
 'revoked license':f=>f.license.revokedAt=new Date(),
 'suspended license':f=>f.license.suspendedAt=new Date(),
 'different license account':f=>f.license.accountId='b',
 'expired entitlement':f=>f.entitlement.validUntil=new Date(0),
 'cloud entitlement':f=>f.entitlement.syncPolicy='full',
}))test(name+' cannot access Owner Drive status',async()=>{const f=fixture();mutate(f);await assert.rejects(f.service.status(actor),e=>e.getStatus()===403);assert.equal(f.reads(),0)});
for(const role of ['teacher','branch_admin'])test(role+' cannot access Owner Drive status',async()=>{const f=fixture();await assert.rejects(f.service.status({...actor,role}),e=>e.getStatus()===403);assert.equal(f.reads(),0)});
