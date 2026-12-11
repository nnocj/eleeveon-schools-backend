/** F8.2C2A: isolated first-purchase settlement. No HTTP route, Paystack
 * initialization, device registration or runtime access. Do not connect to the
 * public configurator until legacy entitlement/reconciliation paths are guarded.
 * F8.2C2B1 adds isolated same-rights post-expiry rollover.
 * F8.2C2B2A adds explicitly prepared early renewal and due-period promotion. */
import type { Prisma, AppPayment, SubscriptionPlan } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { capturePurchasedFeatures, commercialMetadata, commercialPeriodEnd, quotePublishedCommercial, validatedPurchasedFeatures } from '../billing/commercial-rules';
import { isNumericAppVersion, majorVersion, versionWithinRange } from './utils/version.util';
import { renewablePilotEnabled } from './renewable-subscription-renewal';
import { independentTrialIdentity } from './flex-access-policy';
import { registeredOfflineDevice } from './offline-device-policy';

const marker='configuredIndependentSubscriptionV1';
const method='independent_subscription';
const source='independent_subscription_payment';
const positive=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0&&v<=2147483647;
const limit=(v:unknown):v is number|null=>v===null||positive(v);
const identity=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=128;
const check=(ok:unknown,message:string)=>{if(!ok)throw Error(message);};
type Actor={accountId:string;userId:string};
type Snapshot={publicationVersion:string;planId:string;edition:string;period:string;durationDays?:number;students:number|null;deviceLimit:number;activationLimit:number;amount:number;mode:'test';maxSchools:number|null;maxBranches:number|null;maxUsers:number|null;maxTeachers:number|null;appVersion:string;major:number;minimumAppVersion:string|null;maximumAppVersion:string|null;updatePolicy:string;purchasedFeaturesV1:ReturnType<typeof capturePurchasedFeatures>};
function validateSnapshot(raw:unknown):Snapshot {
 const s=commercialMetadata(raw);
 check(identity(s.publicationVersion)&&identity(s.planId)&&['independent_essentials','independent_multi_device'].includes(String(s.edition))&&s.mode==='test','Invalid immutable subscription quote');
 check([s.students,s.maxSchools,s.maxBranches,s.maxUsers,s.maxTeachers].every(limit)&&positive(s.amount)&&positive(s.deviceLimit)&&positive(s.activationLimit)&&Number(s.activationLimit)<=Number(s.deviceLimit)&&(s.edition!=='independent_essentials'||s.deviceLimit===1),'Invalid subscription capacity');
 check(s.appVersion==='1.0.0'&&s.major===1&&['version_locked','continuous'].includes(String(s.updatePolicy))&&(s.minimumAppVersion===null||isNumericAppVersion(s.minimumAppVersion))&&(s.maximumAppVersion===null||isNumericAppVersion(s.maximumAppVersion))&&versionWithinRange('1.0.0',s.minimumAppVersion as string|null,s.maximumAppVersion as string|null),'Invalid subscription version');
 check(validatedPurchasedFeatures(s.purchasedFeaturesV1,String(s.planId))!==null,'Missing frozen features');
 commercialPeriodEnd(new Date('2026-01-01T00:00:00Z'),String(s.period),s.durationDays as number|undefined);
 return s as unknown as Snapshot;
}
/** Recompute the amount and rights from an authoritative published plan. */
export function renewablePurchaseSnapshot(plan:SubscriptionPlan,selection:unknown):Snapshot {
 const q=quotePublishedCommercial(plan,selection);
 check(q.acquisition==='subscription'&&q.acquisitionPath==='independent_subscription_preview'&&q.wholeGhs&&q.currency==='GHS'&&plan.syncPolicy==='platform_only','Not an eligible Independent subscription');
 check(plan.licensedMajorVersion===1&&majorVersion('1.0.0')===1,'Current browser version not entitled');
 return validateSnapshot({publicationVersion:q.version,planId:plan.id,edition:plan.deploymentMode,period:q.period,...(q.durationDays===undefined?{}:{durationDays:q.durationDays}),students:q.students,deviceLimit:plan.deviceLimit,activationLimit:plan.activationLimit,amount:q.amount,mode:'test',maxSchools:plan.maxSchools,maxBranches:plan.maxBranches,maxUsers:plan.maxUsers,maxTeachers:plan.maxTeachers,appVersion:'1.0.0',major:1,minimumAppVersion:plan.minimumAppVersion,maximumAppVersion:plan.maximumAppVersion,updatePolicy:plan.updatePolicy,purchasedFeaturesV1:capturePurchasedFeatures(plan)});
}
function pilot(actor:Actor){check(identity(actor.userId)&&renewablePilotEnabled(actor.accountId),'Renewable pilot unavailable');}
async function owner(tx:Prisma.TransactionClient,actor:Actor){
 pilot(actor);
 const m=await tx.userMembership.findFirst({where:{accountId:actor.accountId,userId:actor.userId,active:true,status:'active',endedAt:null,suspendedAt:null,role:{in:['owner','super_admin']},user:{active:true},account:{status:'active'}},select:{id:true}});
 check(m,'Active Owner membership required');
}
async function accountLock(tx:Prisma.TransactionClient,accountId:string){
 await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${accountId}))`;
 await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`independent-purchase:${accountId}`}))`;
}
/** Empty commercial baseline only. Trials, previous purchases, old Cloud data,
 * and subscription renewals require a reviewed conversion/rollover pathway. */
async function assertFreshAccount(tx:Prisma.TransactionClient,accountId:string,ignorePaymentId?:string){
 const [s,t,l,p,o,f,r,d]=await Promise.all([
  tx.accountSubscription.findUnique({where:{accountId},select:{id:true}}),
  tx.accountEntitlement.findUnique({where:{accountId},select:{id:true}}),
  tx.perpetualLicense.findFirst({where:{accountId},select:{id:true}}),
  tx.appPayment.findFirst({where:{accountId,...(ignorePaymentId?{id:{not:ignorePaymentId}}:{}),status:{in:['pending','requires_customer_action','paid']}},select:{id:true}}),
  tx.subscriptionChangeOrder.findFirst({where:{accountId},select:{id:true}}),
  tx.privateOfferAssignment.findFirst({where:{accountId,status:{in:['assigned','active','redeemed']}},select:{id:true}}),
  tx.accountPricingOverride.findFirst({where:{accountId,active:true},select:{id:true}}),
  tx.syncRecord.findFirst({where:{accountId,isDeleted:false},select:{id:true}}),
 ]);
 check(!s&&!t&&!l&&!p&&!o&&!f&&!r&&!d,'Existing commercial or school records require reviewed migration');
}
const trialKey='renewableTrialConversionV1';
type TrialBinding={licenseId:string;planId:string;trialEndsAt:string};
function trialBinding(raw:unknown):TrialBinding|null {
 if(raw===undefined)return null;
 const b=commercialMetadata(raw);
 check(identity(b.licenseId)&&identity(b.planId)&&typeof b.trialEndsAt==='string'&&Number.isFinite(Date.parse(b.trialEndsAt)),'Invalid trial conversion binding');
 return b as unknown as TrialBinding;
}
/** Trial plans and subscription plans are separate catalogue entries. Convert
 * in place only when every trial allowance and enabled feature is retained. */
async function trialBaseline(tx:Prisma.TransactionClient,actor:Actor,s:Snapshot,now:Date,ignorePaymentId?:string){
 const [sub,ent,licenses,payment,order,offer,override,records]=await Promise.all([
  tx.accountSubscription.findUnique({where:{accountId:actor.accountId}}),
  tx.accountEntitlement.findUnique({where:{accountId:actor.accountId}}),
  tx.perpetualLicense.findMany({where:{accountId:actor.accountId},take:2}),
  tx.appPayment.findFirst({where:{accountId:actor.accountId,...(ignorePaymentId?{id:{not:ignorePaymentId}}:{}),status:{in:['pending','requires_customer_action','paid']}}}),
  tx.subscriptionChangeOrder.findFirst({where:{accountId:actor.accountId}}),
  tx.privateOfferAssignment.findFirst({where:{accountId:actor.accountId,status:{in:['assigned','active','redeemed']}}}),
  tx.accountPricingOverride.findFirst({where:{accountId:actor.accountId,active:true}}),
  tx.syncRecord.findFirst({where:{accountId:actor.accountId,isDeleted:false,tableName:{in:['students','teachers','assessments','assessmentEntries','attendance','scores']}}}),
 ]);
 check(!sub&&licenses.length===1&&!payment&&!order&&!offer&&!override&&!records,'Trial requires clean Independent commercial baseline');
 const candidate=licenses[0];
 await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`eleeveon-license:${candidate.id}`}))`;
 const l=await tx.perpetualLicense.findUnique({where:{id:candidate.id}});
 if(!l)throw Error('Trial unavailable');
 const trial=independentTrialIdentity(l,now);
 if(!trial||l.accountId!==actor.accountId||l.productCode!=='eleeveon_schools'||l.currency!=='GHS'||l.privateOfferId||l.pricingOverrideId||l.permanentTokenIssuedAt||l.licenseEdition!==s.edition||l.licensedMajorVersion!==s.major||l.entitledVersion!==s.appVersion||l.purchasedVersion!==s.appVersion)throw Error('Trial not eligible for renewable conversion');
 const metadata=commercialMetadata(commercialMetadata(l.metadata).configuredIndependentTrialV1);
 const before=validatedPurchasedFeatures(metadata.purchasedFeaturesV1,l.planId),after=validatedPurchasedFeatures(s.purchasedFeaturesV1,s.planId);
 check(before&&after&&Object.entries(before).every(([k,v])=>!v||after[k]===true),'Conversion cannot remove trial features');
 for(const [old,next] of [[l.maxStudents,s.students],[l.maxSchools,s.maxSchools],[l.maxBranches,s.maxBranches],[l.maxUsers,s.maxUsers],[l.maxTeachers,s.maxTeachers],[l.deviceLimit,s.deviceLimit],[l.activationLimit,s.activationLimit]]){
  check(limit(old)&&limit(next)&&(next===null||(old!==null&&Number(next)>=Number(old))),'Conversion cannot reduce trial capacity');
 }
 if(ent)check(ent.accountId===actor.accountId&&ent.planId===l.planId&&ent.perpetualLicenseId===l.id&&!ent.subscriptionId&&ent.source==='trial'&&ent.licenseModel==='trial'&&['active','expired'].includes(ent.status)&&commercialMetadata(ent.sourceDetails).independentTrial===true&&!ent.graceEndsAt,'Existing entitlement requires trial reconciliation');
 if(ent){
  const existingLimits:Record<string,unknown>={schools:ent.maxSchools,branches:ent.maxBranches,users:ent.maxUsers,students:ent.maxStudents,teachers:ent.maxTeachers,storageMb:ent.maxStorageMb,apiCallsPerMonth:ent.maxApiCallsPerMonth};
  check(Object.entries(commercialMetadata(ent.limitOverrides)).every(([k,v])=>Object.prototype.hasOwnProperty.call(existingLimits,k)&&v===existingLimits[k]),'Trial overrides require reconciliation');
 }
 const [priorPayment,agreement,version,invoice,devices,activations]=await Promise.all([
  tx.appPayment.findFirst({where:{perpetualLicenseId:l.id}}),tx.licensePurchaseAgreement.findFirst({where:{licenseId:l.id}}),tx.licenseVersionEntitlement.findFirst({where:{licenseId:l.id}}),tx.invoice.findFirst({where:{perpetualLicenseId:l.id}}),
  tx.licenseDevice.count({where:{licenseId:l.id,status:'active'}}),tx.licenseActivation.count({where:{licenseId:l.id,status:'active'}}),
 ]);
 check(!priorPayment&&!agreement&&!version&&!invoice&&devices<=s.deviceLimit&&activations<=s.activationLimit,'Trial commercial or device records require reconciliation');
 return {l,ent,metadata,bind:{licenseId:l.id,planId:l.planId,trialEndsAt:trial.trialEndsAt.toISOString()} as TrialBinding};
}
type RenewalBinding={subscriptionId:string;licenseId:string;periodId:string;previousEnd:string;early?:true;upgrade?:true};
const renewalKey='renewableRolloverV1';
function rights(s:Snapshot){const {publicationVersion,amount,...rest}=s;return rest;}
function binding(raw:unknown):RenewalBinding|null {
 if(raw===undefined)return null;
 const b=commercialMetadata(raw);
 check(identity(b.subscriptionId)&&identity(b.licenseId)&&identity(b.periodId)&&typeof b.previousEnd==='string'&&Number.isFinite(Date.parse(b.previousEnd)), 'Invalid renewal binding');
 check((b.early===undefined||b.early===true)&&(b.upgrade===undefined||b.upgrade===true)&&!(b.early&&b.upgrade),'Invalid renewal mode binding');
 return b as unknown as RenewalBinding;
}
/** Deliberately narrow: renew only a clean, previously settled subscription
 * with identical purchased rights. Early renewal is explicit; no trial
 * conversion, device mutation, plan changes or provider initialization. */
function compatibleRenewalUpgrade(old:Snapshot,next:Snapshot){
 const strip=(s:Snapshot)=>{const {students,deviceLimit,activationLimit,maxSchools,maxBranches,maxUsers,maxTeachers,period,durationDays,...rest}=rights(s);return rest;};
 const keys=['students','deviceLimit','activationLimit','maxSchools','maxBranches','maxUsers','maxTeachers'] as const;
 return isDeepStrictEqual(strip(old),strip(next))&&keys.every(k=>next[k]===null||(old[k]!==null&&Number(next[k])>=Number(old[k])))&&!isDeepStrictEqual(rights(old),rights(next));
}
async function rolloverBaseline(tx:Prisma.TransactionClient,actor:Actor,next:Snapshot,now:Date,ignorePaymentId?:string,early=false,scheduledId?:string,upgrade=false){
 const [sub,ent,licenses,otherPayment,order,offer,override]=await Promise.all([
  tx.accountSubscription.findUnique({where:{accountId:actor.accountId}}),
  tx.accountEntitlement.findUnique({where:{accountId:actor.accountId}}),
  tx.perpetualLicense.findMany({where:{accountId:actor.accountId},include:{versionEntitlements:true},take:2}),
  tx.appPayment.findFirst({where:{accountId:actor.accountId,...(ignorePaymentId?{id:{not:ignorePaymentId}}:{}),status:{in:['pending','requires_customer_action']}},select:{id:true}}),
  tx.subscriptionChangeOrder.findFirst({where:{accountId:actor.accountId,status:{in:['quoted','checkout_initializing','payment_pending','paid','scheduled']}},select:{id:true}}),
  tx.privateOfferAssignment.findFirst({where:{accountId:actor.accountId,status:{in:['assigned','active','redeemed']}},select:{id:true}}),
  tx.accountPricingOverride.findFirst({where:{accountId:actor.accountId,active:true},select:{id:true}}),
 ]);
 if(!sub||!ent||licenses.length!==1||otherPayment||order||offer||override)throw Error('Renewal requires a single clean existing subscription');
 const l=licenses[0];
 await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`eleeveon-license:${l.id}`}))`;
 const old=validateSnapshot(commercialMetadata(sub.metadata)[marker]);
 check(upgrade?!early&&compatibleRenewalUpgrade(old,next):isDeepStrictEqual(rights(old),rights(next)),upgrade?'Renewal upgrade requires unchanged package and non-decreasing limits':'Renewal cannot change purchased rights');
 check(sub.accountId===actor.accountId&&sub.planId===old.planId&&['active','expired'].includes(sub.status)&&!sub.cancelledAt&&!sub.cancelAtPeriodEnd&&!sub.autoRenew&&!sub.graceEndsAt&&sub.deploymentMode==='offline_local'&&sub.syncPolicy==='platform_only'&&sub.billingCycle===old.period&&sub.currentPeriodStart&&sub.currentPeriodEnd&&(early||+sub.currentPeriodEnd<=+now),'Prior subscription must have ended without cancellation or grace');
 check(l.accountId===actor.accountId&&l.planId===old.planId&&l.status==='active'&&l.acquisitionMode==='subscription'&&l.ownershipStatus==='pending'&&!l.ownershipCompletedAt&&!l.permanentTokenIssuedAt&&!l.revokedAt&&!l.suspendedAt&&l.requiresPeriodicValidation&&l.deploymentMode==='offline_local'&&l.syncPolicy==='platform_only'&&l.licenseEdition===old.edition&&l.entitledVersion===old.appVersion&&l.licensedMajorVersion===old.major&&l.deviceLimit===old.deviceLimit&&l.activationLimit===old.activationLimit&&l.maxStudents===old.students&&l.maxSchools===old.maxSchools&&l.maxBranches===old.maxBranches&&l.maxUsers===old.maxUsers&&l.maxTeachers===old.maxTeachers&&isDeepStrictEqual(commercialMetadata(l.metadata)[marker],old),'Existing renewable license requires review');
 check(ent.accountId===actor.accountId&&ent.planId===old.planId&&ent.subscriptionId===sub.id&&ent.perpetualLicenseId===l.id&&ent.source==='independent_subscription'&&ent.licenseModel==='subscription'&&['active','expired'].includes(ent.status)&&ent.deploymentMode==='offline_local'&&ent.syncPolicy==='platform_only'&&ent.validFrom&&ent.validUntil&&+ent.validFrom===+sub.currentPeriodStart!&&+ent.validUntil===+sub.currentPeriodEnd!&&!ent.graceEndsAt&&ent.maxStudents===old.students&&ent.maxSchools===old.maxSchools&&ent.maxBranches===old.maxBranches&&ent.maxUsers===old.maxUsers&&ent.maxTeachers===old.maxTeachers&&isDeepStrictEqual(ent.featureFlags,old.purchasedFeaturesV1.flags)&&isDeepStrictEqual(commercialMetadata(ent.metadata)[marker],old),'Existing entitlement requires review');
 const v=l.versionEntitlements[0];
 check(l.versionEntitlements.length===1&&v.accountId===actor.accountId&&v.licenseId===l.id&&v.planId===old.planId&&v.status==='active'&&v.version===old.appVersion&&v.majorVersion===old.major&&v.minimumAppVersion===old.minimumAppVersion&&v.maximumAppVersion===old.maximumAppVersion&&v.expiresAt&&+v.expiresAt===+sub.currentPeriodEnd!,'Version entitlement requires review');
 const periods=await tx.subscriptionPeriod.findMany({where:{accountId:actor.accountId,subscriptionId:sub.id,endsAt:{gte:sub.currentPeriodEnd!}},take:3});
 const baseline=periods.filter(row=>row.id!==scheduledId);
 if(baseline.length!==1||periods.length!==(scheduledId?2:1)|| (scheduledId&&!periods.some(row=>row.id===scheduledId&&row.status==='scheduled')))throw Error('Prior period missing or ambiguous');
 const p=baseline[0];
 check(p.planId===old.planId&&p.sourceType===source&&identity(p.sourceId)&&['active','expired'].includes(p.status)&&p.billingCycle===old.period&&+p.startsAt===+sub.currentPeriodStart!&&+p.endsAt===+sub.currentPeriodEnd!&&+commercialPeriodEnd(p.startsAt,old.period,old.durationDays)===+p.endsAt&&p.currency==='GHS'&&p.listAmount===old.amount&&p.amountPaid===old.amount&&p.creditUsed===0&&p.discountAmount===0&&isDeepStrictEqual(commercialMetadata(p.metadata)[marker],old),'Prior paid period requires review');
 const [receipts,receiptPeriods]=await Promise.all([tx.appPayment.findMany({where:{OR:[{id:p.sourceId!},{providerReference:p.sourceId!}]},take:2}),tx.subscriptionPeriod.findMany({where:{sourceId:p.sourceId},select:{id:true},take:2})]);
 if(receipts.length!==1||receiptPeriods.length!==1||receiptPeriods[0].id!==p.id)throw Error('Prior receipt missing or ambiguous');
 const r=receipts[0],m=commercialMetadata(r.metadata);
 check(r.id===p.sourceId&&r.providerReference===r.id&&r.status==='paid'&&r.subscriptionId===sub.id&&r.perpetualLicenseId===l.id&&r.paidAt&&+periodStart(r,r.paidAt)===+p.startsAt&&isDeepStrictEqual(paymentSnapshot(r,actor),old)&&m[marker]===true&&m.mode==='test'&&m.periodId===p.id&&m.publicationVersion===old.publicationVersion&&m.verifiedPaystackCurrency==='GHS'&&m.verifiedPaystackAmountKobo===old.amount*100,'Prior payment evidence requires review');
 return {sub,ent,l,v,p,bind:{subscriptionId:sub.id,licenseId:l.id,periodId:p.id,previousEnd:p.endsAt.toISOString(),...(early?{early:true as const}:{}),...(upgrade?{upgrade:true as const}:{})}};
}
export async function prepareRenewableRollover(prisma:PrismaService,actor:Actor,selection:unknown,payerEmail:string,clock=()=>new Date(),early=false,upgrade=false){
 pilot(actor);
 const planId=commercialMetadata(selection).planId;
 check(identity(planId)&&typeof payerEmail==='string'&&payerEmail.length<=254&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payerEmail.trim()),'Invalid renewal request');
 return prisma.$transaction(async tx=>{
  await accountLock(tx,actor.accountId);await owner(tx,actor);
  const plan=await tx.subscriptionPlan.findUnique({where:{id:planId as string}});
  if(!plan)throw Error('Published package unavailable');
  const s=renewablePurchaseSnapshot(plan,selection);
  const now=clock();check(Number.isFinite(+now),'Invalid renewal time');
  const {bind,p,sub}=await rolloverBaseline(tx,actor,s,now,undefined,early,undefined,upgrade);
  if(early)check(sub.status==='active'&&p.status==='active'&&+p.startsAt<=+now&&+now<Date.parse(bind.previousEnd),'Early renewal requires an unexpired paid period');
  return tx.appPayment.create({data:{accountId:actor.accountId,amount:s.amount,currency:'GHS',method,provider:'paystack',status:'pending',payerEmail:payerEmail.trim().toLowerCase(),metadata:{renewablePendingQuoteV1:s as unknown as Prisma.InputJsonObject,[renewalKey]:bind}}});
 },{isolationLevel:'Serializable',timeout:15000});
}
/** Explicit early-renewal entry point. No provider initialization or public route. */
export function prepareEarlyRenewableRollover(prisma:PrismaService,actor:Actor,selection:unknown,payerEmail:string,clock=()=>new Date()){
 return prepareRenewableRollover(prisma,actor,selection,payerEmail,clock,true);
}
/** Explicit same-plan capacity or duration change, only after expiry. */
export function prepareRenewableUpgradeRollover(prisma:PrismaService,actor:Actor,selection:unknown,payerEmail:string,clock=()=>new Date()){
 return prepareRenewableRollover(prisma,actor,selection,payerEmail,clock,false,true);
}
/** Read-only Owner quotation review. Preparation repeats every check in its own
 * serializable transaction; this response is not a reservation or entitlement. */
export async function previewRenewableCheckout(prisma:PrismaService,actor:Actor,action:unknown,selection:unknown,clock=()=>new Date()){
 pilot(actor);
 const planId=commercialMetadata(selection).planId;
 check(identity(planId),'Invalid purchase request');
 return prisma.$transaction(async tx=>{
  await accountLock(tx,actor.accountId);await owner(tx,actor);
  const plan=await tx.subscriptionPlan.findUnique({where:{id:planId as string}});
  if(!plan)throw Error('Published package unavailable');
  const s=renewablePurchaseSnapshot(plan,selection),now=clock();check(Number.isFinite(+now),'Invalid review time');
  if(action==='purchase')await assertFreshAccount(tx,actor.accountId);
  else if(action==='trial_conversion')await trialBaseline(tx,actor,s,now);
  else if(action==='renewal'||action==='early_renewal'||action==='renewal_upgrade'){
   const early=action==='early_renewal';
   const {bind,p,sub}=await rolloverBaseline(tx,actor,s,now,undefined,early,undefined,action==='renewal_upgrade');
   if(early)check(sub.status==='active'&&p.status==='active'&&+p.startsAt<=+now&&+now<Date.parse(bind.previousEnd),'Early renewal requires an unexpired paid period');
  }else throw Error('Invalid subscription action');
  return {action,planId:s.planId,version:s.publicationVersion,edition:s.edition,period:s.period,...(s.durationDays===undefined?{}:{durationDays:s.durationDays}),students:s.students,deviceLimit:s.deviceLimit,activationLimit:s.activationLimit,amount:s.amount,currency:'GHS' as const,mode:'test' as const,authorization:false as const};
 },{isolationLevel:'Serializable',timeout:15000});
}
/** Creates only a pending internal payment record; does NOT initialize Paystack. */
export async function prepareRenewablePurchase(prisma:PrismaService,actor:Actor,selection:unknown,payerEmail:string){
 pilot(actor);
 const planId=commercialMetadata(selection).planId;
 check(identity(planId)&&typeof payerEmail==='string'&&payerEmail.length<=254&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payerEmail.trim()),'Invalid purchase request');
 return prisma.$transaction(async tx=>{
  await accountLock(tx,actor.accountId);await owner(tx,actor);await assertFreshAccount(tx,actor.accountId);
  const plan=await tx.subscriptionPlan.findUnique({where:{id:planId as string}});
  if(!plan)throw Error('Published package unavailable');
  const s=renewablePurchaseSnapshot(plan,selection);
  return tx.appPayment.create({data:{accountId:actor.accountId,amount:s.amount,currency:'GHS',method,provider:'paystack',status:'pending',payerEmail:payerEmail.trim().toLowerCase(),metadata:{renewablePendingQuoteV1:s as unknown as Prisma.InputJsonObject}}});
 },{isolationLevel:'Serializable',timeout:15000});
}
/** Explicit conversion preparation; no payment or entitlement mutation. */
export async function prepareRenewableTrialConversion(prisma:PrismaService,actor:Actor,selection:unknown,payerEmail:string,clock=()=>new Date()){
 pilot(actor);
 const planId=commercialMetadata(selection).planId;
 check(identity(planId)&&typeof payerEmail==='string'&&payerEmail.length<=254&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payerEmail.trim()),'Invalid purchase request');
 return prisma.$transaction(async tx=>{
  await accountLock(tx,actor.accountId);await owner(tx,actor);
  const plan=await tx.subscriptionPlan.findUnique({where:{id:planId as string}});
  if(!plan)throw Error('Published package unavailable');
  const s=renewablePurchaseSnapshot(plan,selection);
  const {bind}=await trialBaseline(tx,actor,s,clock());
  return tx.appPayment.create({data:{accountId:actor.accountId,amount:s.amount,currency:'GHS',method,provider:'paystack',status:'pending',payerEmail:payerEmail.trim().toLowerCase(),metadata:{renewablePendingQuoteV1:s as unknown as Prisma.InputJsonObject,[trialKey]:bind}}});
 },{isolationLevel:'Serializable',timeout:15000});
}
function paymentSnapshot(payment:AppPayment,actor:Actor){
 check(payment.accountId===actor.accountId&&payment.provider==='paystack'&&payment.method===method&&payment.currency==='GHS'&&!payment.invoiceId&&!payment.licenseInstallmentId&&!payment.purchaseAgreementId&&!payment.failedAt&&!payment.cancelledAt,'Payment scope mismatch');
 const s=validateSnapshot(commercialMetadata(payment.metadata).renewablePendingQuoteV1);
 check(payment.amount===s.amount&&(!payment.providerReference||payment.providerReference===payment.id),'Payment amount or reference mismatch');
 return s;
}
/** Internal provider request preparation only. No HTTP call or public route.
 * Future initializer must add a server-owned callback and persist its outcome. */
export async function prepareRenewableCheckoutRequest(prisma:PrismaService,actor:Actor,paymentId:string,clock=()=>new Date(),claim=false){
 pilot(actor);check(identity(paymentId),'Invalid payment identity');
 return prisma.$transaction(async tx=>{
  await accountLock(tx,actor.accountId);await owner(tx,actor);
  const p=await tx.appPayment.findUnique({where:{id:paymentId}});
  if(!p)throw Error('Purchase unavailable');
  const s=paymentSnapshot(p,actor),m=commercialMetadata(p.metadata),r=binding(m[renewalKey]),t=trialBinding(m[trialKey]);
  check(p.status==='pending'&&!p.providerReference&&!p.authorizationUrl&&!p.accessCode&&!p.paidAt&&!p.subscriptionId&&!p.perpetualLicenseId&&typeof p.payerEmail==='string'&&p.payerEmail.length<=254&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.payerEmail)&&!(r&&t),'Payment is not a clean pending checkout');
  if(t){const current=await trialBaseline(tx,actor,s,clock(),p.id);check(isDeepStrictEqual(t,current.bind),'Trial binding changed');}
  else if(r){const current=await rolloverBaseline(tx,actor,s,clock(),p.id,r.early===true,undefined,r.upgrade===true);check(isDeepStrictEqual(r,current.bind),'Renewal binding changed');}
  else await assertFreshAccount(tx,actor.accountId,p.id);
  const references=await tx.appPayment.findMany({where:{OR:[{id:p.id},{providerReference:p.id}]},select:{id:true},take:2});
  check(references.length===1&&references[0].id===p.id,'Ambiguous payment reference');
  if(claim){
   check(m.renewableCheckoutAttemptV1===undefined,'Checkout initialization already attempted; verify the same payment');
   check(/^[A-Za-z0-9.=-]+$/.test(p.id),'Invalid provider reference');
   await tx.appPayment.update({where:{id:p.id},data:{metadata:{...m,renewableCheckoutAttemptV1:{startedAt:clock().toISOString(),initiatedByUserId:actor.userId}} as Prisma.InputJsonObject}});
  }
  return {email:p.payerEmail!,amount:s.amount*100,currency:'GHS',reference:p.id,metadata:{accountId:actor.accountId,paymentId:p.id,planId:s.planId,purchaseType:method,publication:s.publicationVersion,mode:'test'}};
 },{isolationLevel:'Serializable',timeout:15000});
}
/** Early payments never consume the remaining paid time. Late payments start
 * at actual payment time, rather than backdating a lapsed subscription. */
function periodStart(payment:AppPayment,paidAt:Date):Date{
 const b=binding(commercialMetadata(payment.metadata)[renewalKey]);
 return b?.early?new Date(Math.max(+paidAt,Date.parse(b.previousEnd))):paidAt;
}
/** Provider response must be retrieved server-side; never accept it from a client. */
export function verifyRenewableReceipt(payment:AppPayment,actor:Actor,response:unknown,now=new Date()){
 const s=paymentSnapshot(payment,actor),r=commercialMetadata(response),v=commercialMetadata(r.data),m=commercialMetadata(v.metadata);
 check(r.status===true&&v.status==='success'&&v.domain==='test'&&v.currency==='GHS'&&v.reference===payment.id&&v.amount===s.amount*100&&m.accountId===actor.accountId&&m.paymentId===payment.id&&m.planId===s.planId&&m.purchaseType===method&&m.publication===s.publicationVersion&&m.mode==='test','Verified Paystack receipt mismatch');
 const paidAt=new Date(typeof v.paid_at==='string'?v.paid_at:'');
 check(Number.isFinite(+now)&&Number.isFinite(+paidAt)&&+paidAt>=+payment.createdAt&&+paidAt<=+now,'Invalid provider payment time');
 const startsAt=periodStart(payment,paidAt);
 const end=commercialPeriodEnd(startsAt,s.period,s.durationDays);
 check(payment.status==='paid'||+end>+now,'Paid period already ended; support reconciliation required');
 return {s,paidAt,startsAt,end,amountKobo:s.amount*100};
}
/** Only the server-stored initiating Owner is eligible for automatic webhook
 * settlement. Old or incomplete attempts require authenticated Owner review. */
export function renewableWebhookActor(payment:AppPayment,now=new Date()):Actor|null {
 const a=commercialMetadata(commercialMetadata(payment.metadata).renewableCheckoutAttemptV1);
 const started=typeof a.startedAt==='string'?Date.parse(a.startedAt):NaN;
 if(process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_WEBHOOK_MODE!=='test'||process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_CHECKOUT_MODE!=='test'||!renewablePilotEnabled(payment.accountId)||payment.method!==method||payment.provider!=='paystack'||!identity(payment.id)||!identity(a.initiatedByUserId)||!Number.isFinite(started)||started<+payment.createdAt||started>+now||!['pending','requires_customer_action','paid'].includes(payment.status)|| (payment.providerReference!==null&&payment.providerReference!==payment.id))return null;
 return {accountId:payment.accountId,userId:a.initiatedByUserId};
}
function assertWebhookActor(payment:AppPayment,actor:Actor,now=new Date()){
 check(isDeepStrictEqual(renewableWebhookActor(payment,now),actor),'Webhook settlement authorization changed; Owner review required');
}
function retainedCheckoutAttempt(payment:AppPayment):Prisma.InputJsonObject{
 const a=commercialMetadata(payment.metadata).renewableCheckoutAttemptV1;
 return a===undefined?{}:{renewableCheckoutAttemptV1:a as Prisma.InputJsonValue};
}
/** Server-only call. No injection of a client-provided verifier or receipt. */
export async function settleRenewablePurchase(prisma:PrismaService,actor:Actor,paymentId:string,webhook=false){
 pilot(actor);check(identity(paymentId),'Invalid payment identity');
 const payment=await prisma.appPayment.findFirst({where:{id:paymentId,accountId:actor.accountId,method,provider:'paystack'}});
 if(!payment)throw Error('Purchase unavailable');
 paymentSnapshot(payment,actor);
 if(webhook)assertWebhookActor(payment,actor);
 // Authorize before contacting the provider as well as inside the write transaction.
 await prisma.$transaction(tx=>owner(tx,actor));
 const key=process.env.PAYSTACK_TEST_SECRET_KEY||process.env.PAYSTACK_SECRET_KEY;
 check(key?.startsWith('sk_test_'),'Test Paystack credential required');
 const res=await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(payment.id)}`,{headers:{Authorization:`Bearer ${key}`},redirect:'error',signal:AbortSignal.timeout(15000)});
 if(!res.ok)throw Error('Paystack verification unavailable');
 const receipt:unknown=await res.json();
 return prisma.$transaction(tx=>writeVerifiedPurchase(tx,actor,payment,receipt,new Date(),webhook),{isolationLevel:'Serializable',timeout:15000});
}
/** Transaction core (internal, exported for isolated tests). Receipt argument
 * must come from the direct provider request above, not an HTTP request body. */
export async function writeVerifiedPurchase(tx:Prisma.TransactionClient,actor:Actor,observed:AppPayment,receipt:unknown,now=new Date(),webhook=false){
 pilot(actor);await accountLock(tx,actor.accountId);await owner(tx,actor);
 const current=await tx.appPayment.findUnique({where:{id:observed.id}});
 if(!current)throw Error('Purchase unavailable');
 if(webhook){assertWebhookActor(current,actor,now);check(isDeepStrictEqual(commercialMetadata(current.metadata).renewableCheckoutAttemptV1,commercialMetadata(observed.metadata).renewableCheckoutAttemptV1),'Checkout attempt changed during verification');}
 const s=paymentSnapshot(current,actor);
 check(isDeepStrictEqual(s,paymentSnapshot(observed,actor)),'Purchase changed during verification');
 const renew=binding(commercialMetadata(current.metadata)[renewalKey]);
 check(isDeepStrictEqual(renew,binding(commercialMetadata(observed.metadata)[renewalKey])),'Renewal binding changed during verification');
 const trial=trialBinding(commercialMetadata(current.metadata)[trialKey]);
 check(!(trial&&renew)&&isDeepStrictEqual(trial,trialBinding(commercialMetadata(observed.metadata)[trialKey])),'Trial binding changed during verification');
 const references=await tx.appPayment.findMany({where:{OR:[{id:current.id},{providerReference:current.id}]},select:{id:true},take:2});
 check(references.length===1&&references[0].id===current.id,'Ambiguous payment reference');
 const prior=await tx.subscriptionPeriod.findMany({where:{sourceId:current.id},take:2});
 const verified=verifyRenewableReceipt(current,actor,receipt,now);
 if(current.status==='paid'){
  const m=commercialMetadata(current.metadata);
  check(prior.length===1&&prior[0].accountId===actor.accountId&&prior[0].subscriptionId===current.subscriptionId&&prior[0].sourceType===source&&prior[0].planId===s.planId&&prior[0].billingCycle===s.period&&prior[0].currency==='GHS'&&prior[0].listAmount===s.amount&&prior[0].creditUsed===0&&prior[0].discountAmount===0&&['active','expired','scheduled'].includes(prior[0].status)&&isDeepStrictEqual(commercialMetadata(prior[0].metadata)[marker],s)&&m.periodId===prior[0].id&&m[marker]===true&&m.mode==='test'&&m.publicationVersion===s.publicationVersion&&m.verifiedPaystackCurrency==='GHS'&&m.verifiedPaystackAmountKobo===verified.amountKobo&&current.providerReference===current.id&&!!current.perpetualLicenseId&&!!current.paidAt&&+current.paidAt===+verified.paidAt&&+prior[0].startsAt===+verified.startsAt&&+prior[0].endsAt===+verified.end&&prior[0].amountPaid===s.amount,'Stored settlement requires reconciliation');
  if(prior[0].status==='scheduled'){
   check(renew?.early&&+verified.paidAt<+verified.startsAt,'Unexpected scheduled settlement');
   if(+now>=+verified.startsAt){
    check(+now<+verified.end,'Scheduled paid period ended; support reconciliation required');
    return writeRollover(tx,actor,current,s,renew!,verified,now,prior[0].id);
   }
  }
  return {paymentId:current.id,licenseId:current.perpetualLicenseId!,periodId:prior[0].id,created:false};
 }
 check(['pending','requires_customer_action'].includes(current.status)&&!current.paidAt&&!current.subscriptionId&&!current.perpetualLicenseId&&prior.length===0,'Purchase requires reconciliation');
 if(renew)return writeRollover(tx,actor,current,s,renew,verified,now);
 const conversion=trial?await trialBaseline(tx,actor,s,now,current.id):null;
 if(conversion)check(isDeepStrictEqual(trial,conversion.bind),'Trial binding changed during verification');
 else await assertFreshAccount(tx,actor.accountId,current.id);
 // A price edit or withdrawal must not change the already captured paid rights.
 const plan=await tx.subscriptionPlan.findUnique({where:{id:s.planId},select:{id:true}});
 check(plan,'Paid package unavailable; retain receipt for support');
 const {paidAt,end}=verified;
 const limits={maxSchools:s.maxSchools,maxBranches:s.maxBranches,maxUsers:s.maxUsers,maxStudents:s.students,maxTeachers:s.maxTeachers};
 const deploymentMode='offline_local',syncPolicy='platform_only',updatePolicy=s.updatePolicy;
 const snapshot=s as unknown as Prisma.InputJsonObject;
 const secret=`ELV-${randomBytes(24).toString('base64url')}`;
 const subscription=await tx.accountSubscription.create({data:{accountId:actor.accountId,planId:s.planId,status:'active',billingCycle:s.period,currentPeriodStart:paidAt,currentPeriodEnd:end,nextBillingDate:end,autoRenew:false,deploymentMode,syncPolicy,updatePolicy,metadata:{[marker]:snapshot}}});
 const licenseData={accountId:actor.accountId,planId:s.planId,licenseKeyHash:createHash('sha256').update(secret).digest('hex'),licenseKeyPrefix:secret.slice(0,12),status:'active',purchasedVersion:s.appVersion,entitledVersion:s.appVersion,licensedMajorVersion:s.major,...limits,deviceLimit:s.deviceLimit,activationLimit:s.activationLimit,syncPolicy,updatePolicy,requiresPeriodicValidation:true,validationIntervalDays:7,offlineGraceDays:0,currency:'GHS',listAmount:s.amount,amountPaid:s.amount,balanceRemaining:0,purchasedAt:paidAt,activatedAt:paidAt,acquisitionMode:'subscription',deploymentMode,licenseEdition:s.edition,ownershipStatus:'pending',ownershipCompletedAt:null,createdByUserId:actor.userId,metadata:{[marker]:snapshot,...(conversion?{convertedTrial:conversion.metadata as Prisma.InputJsonObject}:{})}};
 const license=conversion?await tx.perpetualLicense.update({where:{id:conversion.l.id},data:licenseData}):await tx.perpetualLicense.create({data:licenseData});
 const period=await tx.subscriptionPeriod.create({data:{accountId:actor.accountId,subscriptionId:subscription.id,planId:s.planId,billingCycle:s.period,startsAt:paidAt,endsAt:end,sourceType:source,sourceId:current.id,currency:'GHS',listAmount:s.amount,amountPaid:s.amount,creditUsed:0,discountAmount:0,status:'active',metadata:{[marker]:snapshot}}});
 await tx.licenseVersionEntitlement.create({data:{accountId:actor.accountId,licenseId:license.id,planId:s.planId,version:s.appVersion,majorVersion:s.major,minimumAppVersion:s.minimumAppVersion,maximumAppVersion:s.maximumAppVersion,status:'active',expiresAt:end,metadata:{source,periodId:period.id}}});
 const entitlementData={accountId:actor.accountId,planId:s.planId,subscriptionId:subscription.id,perpetualLicenseId:license.id,source:'independent_subscription',status:'active',validFrom:paidAt,validUntil:end,...limits,featureFlags:s.purchasedFeaturesV1.flags,licenseModel:'subscription',deploymentMode,syncPolicy,updatePolicy,entitledVersion:s.appVersion,metadata:{[marker]:snapshot}};
 if(conversion?.ent)await tx.accountEntitlement.update({where:{id:conversion.ent.id},data:{...entitlementData,sourceDetails:{},limitOverrides:{},version:{increment:1},rebuiltAt:now}});
 else await tx.accountEntitlement.create({data:entitlementData});
 await tx.appPayment.update({where:{id:current.id},data:{status:'paid',paidAt,providerReference:current.id,subscriptionId:subscription.id,perpetualLicenseId:license.id,metadata:{...retainedCheckoutAttempt(current),renewablePendingQuoteV1:snapshot,...(trial?{[trialKey]:trial}:{}),[marker]:true,mode:'test',periodId:period.id,publicationVersion:s.publicationVersion,verifiedPaystackCurrency:'GHS',verifiedPaystackAmountKobo:verified.amountKobo}}});
 return {paymentId:current.id,licenseId:license.id,periodId:period.id,created:true};
}

/** Same transaction as receipt verification, never called by legacy checkout. */
async function writeRollover(tx:Prisma.TransactionClient,actor:Actor,current:AppPayment,s:Snapshot,renew:RenewalBinding,verified:ReturnType<typeof verifyRenewableReceipt>,now:Date,scheduledId?:string){
 const {sub,ent,l,v,p,bind}=await rolloverBaseline(tx,actor,s,now,current.id,renew.early===true,scheduledId,renew.upgrade===true);
 check(isDeepStrictEqual(renew,bind)&&(renew.early||+verified.paidAt>=+p.endsAt),'Renewal boundary changed or payment predates expiry');
 const {paidAt,startsAt,end}=verified;
 check(+startsAt>=+p.endsAt&&+end>+now,'Renewal period unavailable');
 const snapshot=s as unknown as Prisma.InputJsonObject;
 const scheduled=+startsAt>+now;
 check(!scheduledId||(!scheduled&&current.status==='paid'&&current.subscriptionId===sub.id&&current.perpetualLicenseId===l.id),'Scheduled renewal linkage mismatch');
 // Store verified future payment without replacing current access. Only one
 // future period is allowed by rolloverBaseline under the account lock.
 const period=scheduledId
  ? await tx.subscriptionPeriod.update({where:{id:scheduledId},data:{status:'active'}})
  : await tx.subscriptionPeriod.create({data:{accountId:actor.accountId,subscriptionId:sub.id,planId:s.planId,billingCycle:s.period,startsAt,endsAt:end,sourceType:source,sourceId:current.id,currency:'GHS',listAmount:s.amount,amountPaid:s.amount,creditUsed:0,discountAmount:0,status:scheduled?'scheduled':'active',metadata:{[marker]:snapshot}}});
 if(!scheduled){
  // Historical paid periods remain intact; only lifecycle status changes.
  await tx.subscriptionPeriod.update({where:{id:p.id},data:{status:'expired'}});
  await tx.accountSubscription.update({where:{id:sub.id},data:{status:'active',billingCycle:s.period,currentPeriodStart:startsAt,currentPeriodEnd:end,nextBillingDate:end,entitlementVersion:{increment:1},metadata:{...commercialMetadata(sub.metadata) as Prisma.InputJsonObject,[marker]:snapshot}}});
  await tx.perpetualLicense.update({where:{id:l.id},data:{listAmount:s.amount,amountPaid:s.amount,...(renew.upgrade?{maxStudents:s.students,maxSchools:s.maxSchools,maxBranches:s.maxBranches,maxUsers:s.maxUsers,maxTeachers:s.maxTeachers,deviceLimit:s.deviceLimit,activationLimit:s.activationLimit,upgradedAt:now}:{}),metadata:{...commercialMetadata(l.metadata) as Prisma.InputJsonObject,[marker]:snapshot}}});
  await tx.licenseVersionEntitlement.update({where:{id:v.id},data:{expiresAt:end,metadata:{source,periodId:period.id}}});
  await tx.accountEntitlement.update({where:{id:ent.id},data:{status:'active',validFrom:startsAt,validUntil:end,...(renew.upgrade?{maxStudents:s.students,maxSchools:s.maxSchools,maxBranches:s.maxBranches,maxUsers:s.maxUsers,maxTeachers:s.maxTeachers}:{}),version:{increment:1},rebuiltAt:now,metadata:{...commercialMetadata(ent.metadata) as Prisma.InputJsonObject,[marker]:snapshot}}});
 }
 if(!scheduledId)await tx.appPayment.update({where:{id:current.id},data:{status:'paid',paidAt,providerReference:current.id,subscriptionId:sub.id,perpetualLicenseId:l.id,metadata:{...retainedCheckoutAttempt(current),renewablePendingQuoteV1:snapshot,[renewalKey]:renew,[marker]:true,mode:'test',periodId:period.id,publicationVersion:s.publicationVersion,verifiedPaystackCurrency:'GHS',verifiedPaystackAmountKobo:verified.amountKobo}}});
 return {paymentId:current.id,licenseId:l.id,periodId:period.id,created:!scheduledId};
}

/** Major 2: Owner-facing lifecycle inspection. This is commercial status only,
 * never a grant. Paid-through is derived from exact settled period evidence;
 * a scheduled payment cannot grant early or extended access. */
async function lifecyclePeriodProof(tx:Prisma.TransactionClient,actor:Actor,period:Prisma.SubscriptionPeriodGetPayload<{}>,subId:string,licenseId:string,s:Snapshot,now:Date){
 check(period.accountId===actor.accountId&&period.subscriptionId===subId&&period.planId===s.planId&&period.sourceType===source&&identity(period.sourceId)&&period.billingCycle===s.period&&period.currency==='GHS'&&period.listAmount===s.amount&&period.amountPaid===s.amount&&period.creditUsed===0&&period.discountAmount===0&&+commercialPeriodEnd(period.startsAt,s.period,s.durationDays)===+period.endsAt&&isDeepStrictEqual(commercialMetadata(period.metadata)[marker],s),'Lifecycle period evidence requires review');
 const [receipts,links]=await Promise.all([tx.appPayment.findMany({where:{OR:[{id:period.sourceId!},{providerReference:period.sourceId!}]},take:2}),tx.subscriptionPeriod.findMany({where:{sourceId:period.sourceId},select:{id:true},take:2})]);
 check(receipts.length===1&&links.length===1&&links[0].id===period.id,'Lifecycle payment evidence ambiguous');
 const p=receipts[0],m=commercialMetadata(p.metadata);
 check(p.id===period.sourceId&&p.providerReference===p.id&&p.status==='paid'&&p.subscriptionId===subId&&p.perpetualLicenseId===licenseId&&p.paidAt&&Number.isFinite(+p.paidAt)&&+p.paidAt>=+p.createdAt&&+p.paidAt<=+now&&+periodStart(p,p.paidAt)===+period.startsAt&&isDeepStrictEqual(paymentSnapshot(p,actor),s)&&m[marker]===true&&m.mode==='test'&&m.periodId===period.id&&m.publicationVersion===s.publicationVersion&&m.verifiedPaystackCurrency==='GHS'&&m.verifiedPaystackAmountKobo===s.amount*100,'Lifecycle verified payment unavailable');
 return p;
}
async function lifecycleStatusInTransaction(tx:Prisma.TransactionClient,actor:Actor,clock:()=>Date){
 pilot(actor);
  await accountLock(tx,actor.accountId);await owner(tx,actor);
  const sub=await tx.accountSubscription.findUnique({where:{accountId:actor.accountId}});
  const ent=await tx.accountEntitlement.findUnique({where:{accountId:actor.accountId}});
  check(sub&&ent&&ent.source==='independent_subscription'&&ent.subscriptionId===sub.id&&identity(ent.perpetualLicenseId),'Renewable lifecycle unavailable');
  const l=await tx.perpetualLicense.findFirst({where:{id:ent!.perpetualLicenseId!,accountId:actor.accountId}});
  check(l&&l.acquisitionMode==='subscription'&&l.ownershipStatus==='pending'&&!l.ownershipCompletedAt&&!l.permanentTokenIssuedAt&&l.status==='active'&&!l.revokedAt&&!l.suspendedAt&&sub!.currentPeriodStart&&sub!.currentPeriodEnd&&['active','expired'].includes(sub!.status)&&!sub!.cancelledAt&&!sub!.cancelAtPeriodEnd&&!sub!.autoRenew&&!sub!.graceEndsAt&&['active','expired'].includes(ent!.status)&&!ent!.graceEndsAt,'Renewable lifecycle requires review');
  const s=validateSnapshot(commercialMetadata(sub!.metadata)[marker]);
  check(l!.planId===s.planId&&sub!.planId===s.planId&&ent!.planId===s.planId&&l!.licenseEdition===s.edition&&l!.deploymentMode==='offline_local'&&sub!.deploymentMode==='offline_local'&&ent!.deploymentMode==='offline_local'&&l!.syncPolicy==='platform_only'&&sub!.syncPolicy==='platform_only'&&ent!.syncPolicy==='platform_only'&&ent!.licenseModel==='subscription'&&ent!.validFrom&&ent!.validUntil&&+ent!.validFrom===+sub!.currentPeriodStart!&&+ent!.validUntil===+sub!.currentPeriodEnd!&&isDeepStrictEqual(commercialMetadata(l!.metadata)[marker],s)&&isDeepStrictEqual(commercialMetadata(ent!.metadata)[marker],s)&&isDeepStrictEqual(ent!.featureFlags,s.purchasedFeaturesV1.flags),'Lifecycle entitlement linkage mismatch');
  check(l!.maxStudents===s.students&&ent!.maxStudents===s.students&&l!.maxSchools===s.maxSchools&&ent!.maxSchools===s.maxSchools&&l!.maxBranches===s.maxBranches&&ent!.maxBranches===s.maxBranches&&l!.maxUsers===s.maxUsers&&ent!.maxUsers===s.maxUsers&&l!.maxTeachers===s.maxTeachers&&ent!.maxTeachers===s.maxTeachers&&l!.deviceLimit===s.deviceLimit&&l!.activationLimit===s.activationLimit&&l!.entitledVersion===s.appVersion&&l!.licensedMajorVersion===s.major,'Lifecycle purchased limits mismatch');
  const now=clock();check(Number.isFinite(+now),'Invalid lifecycle time');
  const periods=await tx.subscriptionPeriod.findMany({where:{accountId:actor.accountId,subscriptionId:sub!.id,endsAt:{gte:sub!.currentPeriodEnd!}},take:3});
  const current=periods.filter(p=>p.status==='active'||p.status==='expired'),future=periods.filter(p=>p.status==='scheduled');
  check(current.length===1&&future.length<=1&&current.length+future.length===periods.length&&+current[0].startsAt===+sub!.currentPeriodStart!&&+current[0].endsAt===+sub!.currentPeriodEnd!&&sub!.billingCycle===s.period&&+current[0].startsAt<=+now,'Lifecycle current period ambiguous');
  const p=current[0];await lifecyclePeriodProof(tx,actor,p,sub!.id,l!.id,s,now);
  let scheduled:null|{periodId:string;paymentId:string;startsAt:string;endsAt:string;amount:number}=null;
  if(future.length){const n=future[0],quote=validateSnapshot(commercialMetadata(n.metadata)[marker]);
   check(+n.startsAt===+p.endsAt&&isDeepStrictEqual(rights(s),rights(quote)),'Scheduled rights or boundary mismatch');
   const receipt=await lifecyclePeriodProof(tx,actor,n,sub!.id,l!.id,quote,now);
   check(receipt.paidAt&&+receipt.paidAt<+n.startsAt&&isDeepStrictEqual(binding(commercialMetadata(receipt.metadata)[renewalKey]),{subscriptionId:sub!.id,licenseId:l!.id,periodId:p.id,previousEnd:p.endsAt.toISOString(),early:true}),'Scheduled payment binding requires review');
   scheduled={periodId:n.id,paymentId:receipt.id,startsAt:n.startsAt.toISOString(),endsAt:n.endsAt.toISOString(),amount:quote.amount};
  }
  const ended=+p.endsAt<=+now;
  const state=!ended&&sub!.status==='active'&&ent!.status==='active'&&p.status==='active'?'paid':!ended?'review_required':scheduled&&Date.parse(scheduled.endsAt)<=+now?'scheduled_period_ended':scheduled?'prepaid_due':'expired';
  return {accountId:actor.accountId,licenseId:l!.id,subscriptionId:sub!.id,edition:s.edition,state,paidThrough:p.endsAt.toISOString(),currentPeriodId:p.id,scheduled,studentLimit:s.students,deviceLimit:s.deviceLimit,activationLimit:s.activationLimit,version:s.appVersion,checkedAt:now.toISOString(),gracePolicy:'no_additional_access' as const,authorization:false as const};
}
export async function renewableLifecycleStatus(prisma:PrismaService,actor:Actor,clock=()=>new Date()){
 return prisma.$transaction(tx=>lifecycleStatusInTransaction(tx,actor,clock),{isolationLevel:'Serializable',timeout:15000});
}
/** Online, narrowly scoped recovery evidence, never a signed lease or membership
 * grant. Grace covers read-only summary only; export survives ordinary expiry.
 * No server data download, write permissions, device registration or payment. */
export async function expiredRenewableOwnerRecovery(prisma:PrismaService,actor:Actor,input:{installationId?:unknown;licenseId?:unknown;action?:unknown},clock=()=>new Date(),env:NodeJS.ProcessEnv=process.env){
 pilot(actor);
 const installationId=input?.installationId,licenseId=input?.licenseId,action=input?.action;
 check(typeof installationId==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(installationId)&&typeof licenseId==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(licenseId)&&(action==='summary'||action==='export'),'Invalid recovery request');
 const id=installationId as string,lic=licenseId as string;
 const raw=env.COMMERCIAL_RENEWABLE_OWNER_READONLY_GRACE_DAYS??'0';
 check(/^(0|[1-9]|[12][0-9]|30)$/.test(raw),'Invalid grace policy configuration');
 const graceDays=Number(raw);
 return prisma.$transaction(async tx=>{
  const view=await lifecycleStatusInTransaction(tx,actor,clock);
  check(view.state==='expired'&&view.licenseId===lic&&!view.scheduled,'Expired subscription recovery unavailable; reconcile prepaid periods first');
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`eleeveon-license:${lic}`}))`;
  const [a,d]=await Promise.all([tx.licenseActivation.findUnique({where:{licenseId_deviceId:{licenseId:lic,deviceId:id}}}),tx.licenseDevice.findUnique({where:{licenseId_deviceId:{licenseId:lic,deviceId:id}}})]);
  check(a&&a.accountId===actor.accountId&&a.licenseId===lic&&a.deviceId===id&&a.installationId===id&&a.status==='active'&&!a.revokedAt&&!a.deactivatedAt&&registeredOfflineDevice(d,a,actor.accountId,lic,id),'Registered active recovery device required');
  const now=clock(),end=Date.parse(view.paidThrough),graceEnd=end+graceDays*86400000;
  check(Number.isFinite(+now)&&+now>=end&&+now>=Date.parse(view.checkedAt),'Invalid recovery time');
  check(action!=='summary'||+now<graceEnd,'Read-only grace period ended');
  const expiresAt=Math.min(+now+120000,action==='summary'?graceEnd:Infinity);
  return {kind:'expired_owner_recovery_v1' as const,accountId:actor.accountId,userId:actor.userId,licenseId:lic,subscriptionId:view.subscriptionId,periodId:view.currentPeriodId,installationId:id,action:action as 'summary'|'export',paidThrough:view.paidThrough,graceEndsAt:new Date(graceEnd).toISOString(),checkedAt:now.toISOString(),expiresAt:new Date(expiresAt).toISOString(),workspaceAuthorization:false as const,writeAuthorization:false as const};
 },{isolationLevel:'Serializable',timeout:15000});
}
/** Promote only an already paid, due future period using the existing direct
 * provider verification. No charge, new checkout, or fabricated receipt. */
export async function reconcileRenewableLifecycle(prisma:PrismaService,actor:Actor){
 const view=await renewableLifecycleStatus(prisma,actor);
 if(view.state!=='prepaid_due'||!view.scheduled)return view;
 await settleRenewablePurchase(prisma,actor,view.scheduled.paymentId);
 return renewableLifecycleStatus(prisma,actor);
}
