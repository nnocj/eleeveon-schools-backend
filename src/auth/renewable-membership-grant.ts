/** Pilot-only paired device certificate and membership grant. No portal or API authorization. */
import type { Prisma } from '@prisma/client';
import { renewRegisteredSubscription } from '../licenses/renewable-subscription-renewal';
import { issueOfflineGrant } from './offline-grant-issuer';
export async function issueRenewableMembership(tx:Prisma.TransactionClient,args:{accountId:string;userId:string;membershipId:string;licenseId:string;installationId:string},keys:{certificate:{keyId:string;privateKeyPem:string};grant:{keyId:string;privateKeyPem:string}}){
 if(!args.membershipId||args.membershipId.length>128)throw Error('Membership required');
 // Locks and paid-period evidence are checked in the shared renewal routine.
 // This path may only use an already registered device, never allocate a slot.
 const envelope=await renewRegisteredSubscription(tx,args,keys.certificate,undefined,false,args.membershipId);
 const m=await tx.userMembership.findFirst({where:{id:args.membershipId,accountId:args.accountId,userId:args.userId,active:true,status:'active',endedAt:null,suspendedAt:null,user:{active:true},account:{status:'active'}}});
 if(!m||m.id!==args.membershipId||m.accountId!==args.accountId||m.userId!==args.userId)throw Error('Membership unavailable');
 const c=JSON.parse(envelope.payload);
 const role=m.role==='super_admin'?'owner':m.role;
 if(role!=='owner'&&role!=='branch_admin'&&role!=='teacher')throw Error('Unsupported membership role');
 if(role!=='owner'&&(!m.schoolId||!m.branchId))throw Error('Branch scope required');
 if(role==='teacher'&&(c.edition!=='independent_multi_device'||!m.teacherId))throw Error('Teacher scope unavailable');
 if(c.edition!=='independent_essentials'&&c.edition!=='independent_multi_device')throw Error('Invalid edition');
 const grant=issueOfflineGrant({accountId:args.accountId,userId:args.userId,membershipId:m.id,role,schoolId:m.schoolId,branchId:m.branchId,teacherId:role==='teacher'?m.teacherId:null,licenseId:args.licenseId,edition:c.edition,installationId:args.installationId,permissionsRevision:m.updatedAt.toISOString(),expiresAt:new Date(c.expiresAt*1000).toISOString(),renewable:{subscriptionId:c.subscriptionId,periodId:c.periodId}},keys.grant.privateKeyPem,keys.grant.keyId);
 return {envelope,grant,keyId:keys.grant.keyId};
}
