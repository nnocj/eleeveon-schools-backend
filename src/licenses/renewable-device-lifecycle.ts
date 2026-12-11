/** Major 2: renewable-only device inventory and conservative release. Does not
 * erase browser data, reassign the writer, bypass revocation, or issue leases. */
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { commercialMetadata } from '../billing/commercial-rules';
import { renewablePilotEnabled } from './renewable-subscription-renewal';
import { registeredOfflineDevice } from './offline-device-policy';
import { RENEWABLE_LEASE_SECONDS } from './renewable-independent-certificate';
type Actor={accountId:string;userId:string};
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
async function scope(tx:Prisma.TransactionClient,actor:Actor){
 if(!actor.userId||!renewablePilotEnabled(actor.accountId))throw Error('Renewable device management unavailable');
 await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${actor.accountId}))`;
 await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`independent-purchase:${actor.accountId}`}))`;
 const owner=await tx.userMembership.findFirst({where:{accountId:actor.accountId,userId:actor.userId,active:true,status:'active',endedAt:null,suspendedAt:null,role:{in:['owner','super_admin']},user:{active:true},account:{status:'active'}},select:{id:true}});
 if(!owner)throw Error('Active Owner required');
 const [ent,sub]=await Promise.all([tx.accountEntitlement.findUnique({where:{accountId:actor.accountId}}),tx.accountSubscription.findUnique({where:{accountId:actor.accountId}})]);
 if(!ent||!sub||ent.source!=='independent_subscription'||ent.subscriptionId!==sub.id||!ent.perpetualLicenseId||!commercialMetadata(sub.metadata).configuredIndependentSubscriptionV1||!['active','expired'].includes(sub.status)||sub.cancelledAt)throw Error('Renewable subscription requires review');
 await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`eleeveon-license:${ent.perpetualLicenseId}`}))`;
 const l=await tx.perpetualLicense.findFirst({where:{id:ent.perpetualLicenseId,accountId:actor.accountId}});
 if(!l||l.acquisitionMode!=='subscription'||l.status!=='active'||l.revokedAt||l.suspendedAt||l.ownershipStatus!=='pending'||l.ownershipCompletedAt||l.permanentTokenIssuedAt||!commercialMetadata(l.metadata).configuredIndependentSubscriptionV1)throw Error('Renewable license requires review');
 return {l,sub};
}
async function writer(tx:Prisma.TransactionClient,actor:Actor,licenseId:string,subscriptionId:string){
 const row=await tx.backupConnection.findUnique({where:{id:`google-drive:${actor.accountId}:journal-writer-v1`}});
 if(!row)return {state:'none' as const,deviceId:null};
 const origin=commercialMetadata(commercialMetadata(row.metadata).renewableWriterV1);
 if(row.accountId!==actor.accountId||row.provider!=='independent_journal_writer'||row.status!=='active'||origin.version!==1||origin.licenseId!==licenseId||origin.subscriptionId!==subscriptionId||!uuid(origin.installationId))return {state:'review' as const,deviceId:null};
 return {state:'registered' as const,deviceId:origin.installationId};
}
export async function renewableDeviceInventory(prisma:PrismaService,actor:Actor){
 return prisma.$transaction(async tx=>{
  const {l,sub}=await scope(tx,actor),w=await writer(tx,actor,l.id,sub.id);
  const [a,d]=await Promise.all([tx.licenseActivation.findMany({where:{licenseId:l.id,accountId:actor.accountId},select:{deviceId:true,deviceName:true,status:true,installationId:true,revokedAt:true,deactivatedAt:true,activatedAt:true,machineFingerprintHash:true},take:501}),tx.licenseDevice.findMany({where:{licenseId:l.id,accountId:actor.accountId},select:{accountId:true,licenseId:true,deviceId:true,status:true,revokedAt:true,machineFingerprintHash:true},take:501})]);
  if(a.length>500||d.length>500)throw Error('Inventory requires review');
  const devices=[...new Set([...a.map(x=>x.deviceId),...d.map(x=>x.deviceId)])].map(deviceId=>{const x=a.find(i=>i.deviceId===deviceId),y=d.find(i=>i.deviceId===deviceId);const active=!!x&&x.status==='active'&&!x.revokedAt&&!x.deactivatedAt&&x.installationId===deviceId&&registeredOfflineDevice(y??null,x,actor.accountId,l.id,deviceId);return {deviceId,name:x?.deviceName??null,activationStatus:x?.status??null,deviceStatus:y?.status??null,activatedAt:x?.activatedAt?.toISOString()??null,writer:w.deviceId===deviceId,releaseCandidate:active&&w.state!=='review'&&w.deviceId!==deviceId};});
  return {licenseId:l.id,deviceLimit:l.deviceLimit,activationLimit:l.activationLimit,activeDevices:d.filter(x=>x.status==='active').length,activeActivations:a.filter(x=>x.status==='active').length,writerState:w.state,devices,offlineRevocationMaximumSeconds:RENEWABLE_LEASE_SECONDS};
 },{isolationLevel:'Serializable',timeout:15000});
}
export async function releaseRenewableDevice(prisma:PrismaService,actor:Actor,input:{licenseId?:unknown;deviceId?:unknown;confirmPreservedWork?:unknown},clock=()=>new Date()){
 if(!input||typeof input.licenseId!=='string'||!input.licenseId||input.licenseId.length>128||!uuid(input.deviceId)||input.confirmPreservedWork!==true)throw Error('Explicit device release confirmation required');
 const deviceId=input.deviceId;
 return prisma.$transaction(async tx=>{
  const {l,sub}=await scope(tx,actor);if(l.id!==input.licenseId)throw Error('License identity mismatch');
  const w=await writer(tx,actor,l.id,sub.id);
  if(w.state==='review'||w.deviceId===deviceId)throw Error('Transfer or reconcile the authoritative writer before releasing this device');
  const [a,d]=await Promise.all([tx.licenseActivation.findUnique({where:{licenseId_deviceId:{licenseId:l.id,deviceId}}}),tx.licenseDevice.findUnique({where:{licenseId_deviceId:{licenseId:l.id,deviceId}}})]);
  if(!a||!d||a.accountId!==actor.accountId||d.accountId!==actor.accountId||a.licenseId!==l.id||d.licenseId!==l.id||a.deviceId!==deviceId||d.deviceId!==deviceId||a.installationId!==deviceId||!a.machineFingerprintHash||a.machineFingerprintHash!==d.machineFingerprintHash||a.revokedAt||d.revokedAt)throw Error('Device evidence mismatch');
  if(a.status==='deactivated'&&a.deactivatedAt&&d.status==='deactivated')return {licenseId:l.id,deviceId,deactivated:true,alreadyReleased:true,offlineRevocationMaximumSeconds:RENEWABLE_LEASE_SECONDS};
  if(a.status!=='active'||a.deactivatedAt||d.status!=='active')throw Error('Incomplete or revoked device registration requires review');
  if(await tx.backupConnection.count({where:{accountId:actor.accountId,provider:'independent_journal_upload',status:{not:'completed'}}}))throw Error('Pending journal publication prevents device release');
  // Do not strand accepted staff proposals. Old reservations lacking origin
  // evidence are ambiguous, so block release rather than guessing their device.
  const proposals=await tx.backupConnection.findMany({where:{accountId:actor.accountId,provider:'independent_renewable_staff_proposal'},take:501,select:{id:true,status:true,metadata:true}});
  if(proposals.length>500)throw Error('Proposal history requires review');
  for(const p of proposals){const origin=commercialMetadata(commercialMetadata(p.metadata).renewableProposalOriginV1);
   if(origin.version!==1||!uuid(origin.installationId)||origin.licenseId!==l.id||origin.subscriptionId!==sub.id)throw Error('Unresolved proposal origin prevents release');
   if(origin.installationId!==deviceId)continue;
   const prefix=`google-drive:${actor.accountId}:renewable-staff-proposal-v1:`;const tag=p.id.startsWith(prefix)?p.id.slice(prefix.length):'';
   if(p.status!=='completed'||!/^[a-f0-9]{64}$/.test(tag))throw Error('Pending staff proposal prevents device release');
   const published=await tx.backupConnection.findUnique({where:{id:`google-drive:${actor.accountId}:journal-upload-v1:proposal:${tag}`}});
   const proof=commercialMetadata(commercialMetadata(published?.metadata).renewablePublicationV1);
   if(!published||published.accountId!==actor.accountId||published.provider!=='independent_journal_upload'||published.status!=='completed'||!published.externalAccountId||!published.credentialReference||proof.version!==1||proof.tag!==tag||proof.licenseId!==l.id||proof.subscriptionId!==sub.id)throw Error('Unpublished staff proposal prevents release');
  }
  const now=clock();if(!Number.isFinite(+now))throw Error('Invalid device release time');
  await tx.licenseActivation.update({where:{id:a.id},data:{status:'deactivated',deactivatedAt:now}});
  await tx.licenseDevice.update({where:{id:d.id},data:{status:'deactivated'}});
  await tx.licenseValidationEvent.create({data:{accountId:actor.accountId,licenseId:l.id,activationId:a.id,deviceId,result:'deactivated',message:'Renewable device released by authenticated Owner; existing offline lease expires independently.'}});
  return {licenseId:l.id,deviceId,deactivated:true,alreadyReleased:false,offlineRevocationMaximumSeconds:RENEWABLE_LEASE_SECONDS};
 },{isolationLevel:'Serializable',timeout:15000});
}
