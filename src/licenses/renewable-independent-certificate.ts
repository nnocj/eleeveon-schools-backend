/** F8.2B: server-only certificate contract. Not an HTTP endpoint or settlement
 * writer. Call only with authoritative rows read in a transaction after owner
 * authorization and device-slot coordination. F8.2C must wire the lifecycle. */
import { isDeepStrictEqual } from 'node:util';
import { commercialPeriodEnd, validatedPurchasedFeatures } from '../billing/commercial-rules';
import { registeredOfflineDevice, type OfflineDevice } from './offline-device-policy';
import { offlineVersionPolicy, type CertificateLicense } from './offline-certificate-eligibility';
import { signOfflineCertificate } from './offline-certificate-signing';
export const RENEWABLE_LEASE_SECONDS=7*86400;
const record=(v:unknown):Record<string,unknown>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};
const whole=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0;
const date=(v:unknown):v is Date=>v instanceof Date&&Number.isFinite(+v);
const id=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=128;
const requireProof=(ok:unknown,message:string)=>{if(!ok)throw Error(message);};
type License=CertificateLicense & Parameters<typeof offlineVersionPolicy>[0] & {planId:string;syncPolicy:string;revokedAt:Date|null;suspendedAt:Date|null;activationLimit:number|null};
type Subscription={id:string;accountId:string;planId:string;status:string;deploymentMode:string;syncPolicy:string;billingCycle:string;currentPeriodStart:Date|null;currentPeriodEnd:Date|null;cancelledAt:Date|null};
type Period={id:string;accountId:string;subscriptionId:string;planId:string;status:string;billingCycle:string;startsAt:Date;endsAt:Date;sourceType:string;sourceId:string|null;currency:string;listAmount:number;amountPaid:number;creditUsed:number;discountAmount:number;metadata:unknown};
type Payment={id:string;accountId:string;subscriptionId:string|null;perpetualLicenseId:string|null;purchaseAgreementId:string|null;provider:string|null;providerReference:string|null;method:string;status:string;currency:string;amount:number;paidAt:Date|null;failedAt:Date|null;cancelledAt:Date|null;metadata:unknown};
type Entitlement={accountId:string;planId:string|null;subscriptionId:string|null;perpetualLicenseId:string|null;status:string;source:string;licenseModel:string;deploymentMode:string;syncPolicy:string;validFrom:Date|null;validUntil:Date|null;maxSchools:number|null;maxBranches:number|null;maxUsers:number|null;maxStudents:number|null;maxTeachers:number|null;featureFlags:unknown};
type Activation={accountId:string;licenseId:string;deviceId:string;installationId:string|null;status:string;revokedAt:Date|null;deactivatedAt:Date|null;machineFingerprintHash:string|null};
export type RenewableEvidence={accountId:string;installationId:string;license:License;subscription:Subscription;period:Period;entitlement:Entitlement;payments:Payment[];activation:Activation|null;device:OfflineDevice|null;activeDeviceCount:number;activeActivationCount:number};
/** Immutable settlement marker contract: the future verified settlement writer
 * must create these markers atomically with the paid period. Never accept these
 * fields from checkout requests. Only one full verified payment per period is
 * supported in this increment; credits and split payments fail closed. */
export function renewableIndependentClaims(e:RenewableEvidence,now=new Date()) {
 const {license:l,subscription:s,period:p,entitlement:t,activation:a,device:d}=e;
 requireProof(date(now)&&id(e.accountId)&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(e.installationId),'Invalid certificate context');
 requireProof(id(l.id)&&id(s.id)&&id(p.id)&&id(l.planId)&&[l,s,p,t].every(x=>x.accountId===e.accountId)&&s.planId===l.planId&&p.planId===l.planId&&t.planId===l.planId&&p.subscriptionId===s.id&&t.subscriptionId===s.id&&t.perpetualLicenseId===l.id,'Subscription account or plan mismatch');
 requireProof(l.productCode==='eleeveon_schools'&&l.status==='active'&&l.acquisitionMode==='subscription'&&l.ownershipStatus==='pending'&&l.ownershipCompletedAt===null&&l.requiresPeriodicValidation===true&&!l.revokedAt&&!l.suspendedAt&&l.deploymentMode==='offline_local'&&l.syncPolicy==='platform_only'&&['independent_essentials','independent_multi_device'].includes(l.licenseEdition??''),'Renewable license unavailable');
 requireProof(s.status==='active'&&!s.cancelledAt&&s.deploymentMode==='offline_local'&&s.syncPolicy==='platform_only'&&t.status==='active'&&t.source==='independent_subscription'&&t.licenseModel==='subscription'&&t.deploymentMode==='offline_local'&&t.syncPolicy==='platform_only','Subscription entitlement unavailable');
 requireProof(p.status==='active'&&p.sourceType==='independent_subscription_payment'&&id(p.sourceId)&&p.billingCycle===s.billingCycle&&date(p.startsAt)&&date(p.endsAt)&&date(s.currentPeriodStart)&&date(s.currentPeriodEnd)&&date(t.validFrom)&&date(t.validUntil)&&+p.startsAt<=+now&&+p.endsAt>+now&&+p.startsAt===+s.currentPeriodStart!&&+p.endsAt===+s.currentPeriodEnd!&&+p.startsAt===+t.validFrom!&&+p.endsAt===+t.validUntil!,'Paid period unavailable');
 const snap=record(record(p.metadata).configuredIndependentSubscriptionV1);
 requireProof(id(snap.publicationVersion)&&snap.planId===l.planId&&snap.edition===l.licenseEdition&&snap.period===p.billingCycle&&snap.students===l.maxStudents&&snap.deviceLimit===l.deviceLimit&&snap.amount===p.amountPaid&&snap.mode==='test','Invalid immutable subscription quote');
 requireProof(+commercialPeriodEnd(p.startsAt,p.billingCycle,snap.durationDays as number|undefined)===+p.endsAt,'Paid period duration mismatch');
 requireProof(p.currency==='GHS'&&whole(p.listAmount)&&whole(p.amountPaid)&&p.creditUsed===0&&Number.isSafeInteger(p.discountAmount)&&p.discountAmount>=0&&p.listAmount-p.discountAmount===p.amountPaid,'Invalid paid amount');
 const receipts=e.payments.filter(x=>x.id===p.sourceId||x.providerReference===p.sourceId);
 requireProof(receipts.length===1,'Missing or ambiguous settlement receipt');
 const r=receipts[0],m=record(r.metadata);
 requireProof(r.id===p.sourceId&&r.providerReference===r.id&&r.accountId===e.accountId&&r.subscriptionId===s.id&&r.perpetualLicenseId===l.id&&r.purchaseAgreementId===null&&r.provider==='paystack'&&r.method==='independent_subscription'&&r.status==='paid'&&r.currency==='GHS'&&r.amount===p.amountPaid&&date(r.paidAt)&&+r.paidAt!<=+now&&!r.failedAt&&!r.cancelledAt&&m.configuredIndependentSubscriptionV1===true&&m.mode==='test'&&m.periodId===p.id&&m.publicationVersion===snap.publicationVersion&&m.verifiedPaystackCurrency==='GHS'&&Number.isSafeInteger(r.amount*100)&&m.verifiedPaystackAmountKobo===r.amount*100,'Verified subscription payment required');
 const limits={schools:l.maxSchools,branches:l.maxBranches,users:l.maxUsers,students:l.maxStudents,teachers:l.maxTeachers,devices:l.deviceLimit};
 requireProof(Object.values(limits).every(v=>v===null||whole(v))&&t.maxSchools===l.maxSchools&&t.maxBranches===l.maxBranches&&t.maxUsers===l.maxUsers&&t.maxStudents===l.maxStudents&&t.maxTeachers===l.maxTeachers,'Entitlement limits mismatch');
 requireProof(whole(l.deviceLimit)&&whole(l.activationLimit)&&l.activationLimit!<=l.deviceLimit!&&(l.licenseEdition!=='independent_essentials'||l.deviceLimit===1)&&whole(e.activeDeviceCount)&&whole(e.activeActivationCount)&&e.activeDeviceCount<=l.deviceLimit!&&e.activeActivationCount<=l.activationLimit!,'Device capacity exceeded');
 requireProof(a&&a.accountId===e.accountId&&a.licenseId===l.id&&a.deviceId===e.installationId&&a.installationId===e.installationId&&a.status==='active'&&!a.revokedAt&&!a.deactivatedAt&&registeredOfflineDevice(d,a,e.accountId,l.id,e.installationId),'Device registration unavailable');
 requireProof(l.versionEntitlements?.length===1,'Renewable version entitlement required');
 const versionPolicy=offlineVersionPolicy(l,now), issuedAt=Math.floor(+now/1000),paidThrough=Math.floor(+p.endsAt/1000);
 const expiresAt=Math.min(paidThrough,issuedAt+RENEWABLE_LEASE_SECONDS,versionPolicy.validUntil??Infinity);
 requireProof(expiresAt>issuedAt,'Renewable lease expired');
 const purchased=validatedPurchasedFeatures(snap.purchasedFeaturesV1,l.planId);
 requireProof(purchased!==null&&isDeepStrictEqual(purchased,t.featureFlags),'Purchased feature entitlement mismatch');
 // Never derive purchased rights from a mutable catalogue or client request.
 const featurePolicy={v:1 as const,flags:{reports:purchased!.reports,attendance:purchased!.attendance,communications:purchased!.communications},validUntil:paidThrough};
 return {featurePolicy,v:1 as const,licenseId:l.id,accountId:e.accountId,installationId:e.installationId,edition:l.licenseEdition,issuedAt,notBefore:issuedAt,expiresAt,acquisition:'independent_subscription' as const,subscriptionId:s.id,periodId:p.id,paidThrough,entitledMajorVersion:l.licensedMajorVersion!,versionPolicy,limits};
}
/** Test-only signing boundary. Not called by existing permanent issuer. */
export function signRenewableIndependentCertificate(e:RenewableEvidence,keys:{keyId:string;privateKeyPem:string},now=new Date()){
 if(process.env.PAYSTACK_MODE!=='test')throw Error('Renewable signing requires isolated test payment mode');
 return signOfflineCertificate({claims:renewableIndependentClaims(e,now),...keys});
}
