/** F8.2C1: read-only pilot renewal boundary. Never creates a paid period,
 * activates a device, writes settlement evidence or changes a permanent license. */
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { signRenewableIndependentCertificate } from './renewable-independent-certificate';

export function renewablePilotEnabled(accountId:string,env:NodeJS.ProcessEnv=process.env):boolean {
  return !!accountId && env.PAYSTACK_MODE==='test' && env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_TEST_ACCOUNT===accountId;
}
export async function renewRegisteredSubscription(tx:Prisma.TransactionClient,args:{accountId:string;userId:string;licenseId:string;installationId:string},keys:{keyId:string;privateKeyPem:string},clock=()=>new Date(), registerNew=false, scopedMembershipId?:string, reactivateReleased=false) {
  if(!renewablePilotEnabled(args.accountId)||!args.userId||!args.licenseId||args.licenseId.length>128||!(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(args.installationId)))throw Error('Renewable pilot unavailable');
  // Same account lock as configured checkout; same per-license lock as activation.
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${args.accountId}))`;
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`eleeveon-license:${args.licenseId}`}))`;
  if(scopedMembershipId && (registerNew||reactivateReleased))throw Error('Staff membership cannot register a device');
  const membership=await tx.userMembership.findFirst({where:{accountId:args.accountId,userId:args.userId,active:true,status:'active',endedAt:null,suspendedAt:null,...(scopedMembershipId?{id:scopedMembershipId,role:{in:['owner','super_admin','branch_admin','teacher']}}:{role:{in:['owner','super_admin']}}),user:{active:true},account:{status:'active'}},select:{id:true}});
  if(!membership)throw Error(scopedMembershipId?'Active scoped membership required':'Active Owner membership required');
  const [license,subscription,entitlement]=await Promise.all([
    tx.perpetualLicense.findFirst({where:{id:args.licenseId,accountId:args.accountId},include:{versionEntitlements:true}}),
    tx.accountSubscription.findUnique({where:{accountId:args.accountId}}),
    tx.accountEntitlement.findUnique({where:{accountId:args.accountId}}),
  ]);
  if(!license||!subscription||!entitlement||license.acquisitionMode!=='subscription'||entitlement.perpetualLicenseId!==license.id||entitlement.subscriptionId!==subscription.id||!subscription.currentPeriodStart||!subscription.currentPeriodEnd)throw Error('Renewable entitlement unavailable');
  const now=clock();
  if(!Number.isFinite(+now)||+subscription.currentPeriodStart>+now||+subscription.currentPeriodEnd<=+now)throw Error('Paid subscription period unavailable');
  // Reject overlapping active periods, not just an arbitrary findFirst match.
  const periods=await tx.subscriptionPeriod.findMany({where:{accountId:args.accountId,subscriptionId:subscription.id,status:'active',startsAt:{lte:now},endsAt:{gt:now}},take:2});
  if(periods.length!==1||!periods[0].sourceId)throw Error('Missing or ambiguous paid period');
  const period=periods[0];
  const [payments,activation,device,activeDeviceCount,activeActivationCount,receiptPeriods]=await Promise.all([
    // Global lookup prevents the same provider reference being used for two schools.
    tx.appPayment.findMany({where:{OR:[{id:period.sourceId!},{providerReference:period.sourceId!}]},take:2}),
    tx.licenseActivation.findUnique({where:{licenseId_deviceId:{licenseId:license.id,deviceId:args.installationId}}}),
    tx.licenseDevice.findUnique({where:{licenseId_deviceId:{licenseId:license.id,deviceId:args.installationId}}}),
    tx.licenseDevice.count({where:{licenseId:license.id,status:'active'}}),
    tx.licenseActivation.count({where:{licenseId:license.id,status:'active'}}),
    tx.subscriptionPeriod.findMany({where:{sourceId:period.sourceId},select:{id:true},take:2}),
  ]);
  if(receiptPeriods.length!==1||receiptPeriods[0].id!==period.id||payments.length!==1||payments[0].licenseInstallmentId!==null)throw Error('Missing or reused settlement receipt');
  // A new registration is allowed only when BOTH records are absent. Never
  // reactivate a revoked/deactivated or half-registered device through this path.
  if(registerNew && !activation && !device){
    const fingerprint=createHash('sha256').update(args.installationId).digest('hex');
    const registration={accountId:args.accountId,licenseId:license.id,deviceId:args.installationId,status:'active',revokedAt:null,machineFingerprintHash:fingerprint};
    const prospectiveActivation={...registration,installationId:args.installationId,deactivatedAt:null};
    // Prove all commercial evidence and prospective slot counts before any write.
    // Signing failure also occurs before writes; outer serializable transaction
    // returns the certificate only after both registrations and audit commit.
    const issuedAt=clock();
    const envelope=signRenewableIndependentCertificate({accountId:args.accountId,installationId:args.installationId,license,subscription,period,entitlement,payments,activation:prospectiveActivation,device:registration,activeDeviceCount:activeDeviceCount+1,activeActivationCount:activeActivationCount+1},keys,issuedAt);
    const description={platform:'browser-pwa',deviceName:'Eleeveon Schools PWA',appVersion:license.entitledVersion};
    const created=await tx.licenseActivation.create({data:{...prospectiveActivation,...description,activatedAt:issuedAt,lastCheckedAt:issuedAt,validationRequired:true}});
    await tx.licenseDevice.create({data:{...registration,...description,firstSeenAt:issuedAt,lastSeenAt:issuedAt}});
    await tx.licenseValidationEvent.create({data:{accountId:args.accountId,licenseId:license.id,activationId:created.id,deviceId:args.installationId,appVersion:license.entitledVersion,result:'activated',message:'Renewable pilot browser registered.'}});
    return envelope;
  }
  if(reactivateReleased){
    if(registerNew||scopedMembershipId||!activation||!device)throw Error('Existing released registration required');
    const fingerprint=createHash('sha256').update(args.installationId).digest('hex');
    if(activation.accountId!==args.accountId||device.accountId!==args.accountId||activation.licenseId!==license.id||device.licenseId!==license.id||activation.deviceId!==args.installationId||device.deviceId!==args.installationId||activation.installationId!==args.installationId||activation.revokedAt||device.revokedAt||activation.machineFingerprintHash!==fingerprint||device.machineFingerprintHash!==fingerprint||activation.replacedByActivationId)throw Error('Released registration identity mismatch');
    // A repeated response after commit is safe, but no automatic reactivation of
    // an unknown, suspended, revoked or partially released registration is allowed.
    if(activation.status==='active'&&device.status==='active'&&!activation.deactivatedAt){return signRenewableIndependentCertificate({accountId:args.accountId,installationId:args.installationId,license,subscription,period,entitlement,payments,activation,device,activeDeviceCount,activeActivationCount},keys,clock());}
    if(activation.status!=='deactivated'||device.status!=='deactivated'||!activation.deactivatedAt)throw Error('Released registration required');
    const evidence=await tx.licenseValidationEvent.findFirst({where:{accountId:args.accountId,licenseId:license.id,activationId:activation.id,deviceId:args.installationId,result:'deactivated',message:'Renewable device released by authenticated Owner; existing offline lease expires independently.',validatedAt:{gte:activation.deactivatedAt}},orderBy:{validatedAt:'desc'},select:{id:true}});
    if(!evidence)throw Error('Owner release evidence missing');
    const issuedAt=clock();
    const envelope=signRenewableIndependentCertificate({accountId:args.accountId,installationId:args.installationId,license,subscription,period,entitlement,payments,activation:{...activation,status:'active',deactivatedAt:null},device:{...device,status:'active'},activeDeviceCount:activeDeviceCount+1,activeActivationCount:activeActivationCount+1},keys,issuedAt);
    await tx.licenseActivation.update({where:{id:activation.id},data:{status:'active',deactivatedAt:null,lastCheckedAt:issuedAt,validationRequired:true}});
    await tx.licenseDevice.update({where:{id:device.id},data:{status:'active',lastSeenAt:issuedAt}});
    await tx.licenseValidationEvent.create({data:{accountId:args.accountId,licenseId:license.id,activationId:activation.id,deviceId:args.installationId,appVersion:license.entitledVersion,result:'activated',message:'Previously released renewable browser reactivated by authenticated Owner.'}});
    return envelope;
  }
  // Recheck time after reads; do not issue a lease crossing the paid boundary.
  return signRenewableIndependentCertificate({accountId:args.accountId,installationId:args.installationId,license,subscription,period,entitlement,payments,activation,device,activeDeviceCount,activeActivationCount},keys,clock());
}
