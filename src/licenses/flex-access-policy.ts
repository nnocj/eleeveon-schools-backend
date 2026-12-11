import type { Prisma } from '@prisma/client';
import { flexBalance, type FlexRow } from './flex-ledger';

/** Staging-only conditional access. Never changes ownership or issues a permanent certificate. */
export const FLEX_ACCESS_MAX_MS = 7 * 86400000;
export function flexAccessTestEnabled() {
  return process.env.COMMERCIAL_FLEX_CONDITIONAL_ACCESS === 'test' && process.env.PAYSTACK_MODE === 'test';
}
export function flexAccessLeaseMs():number {
  const value=process.env.COMMERCIAL_FLEX_TEST_LEASE_DAYS??"7";
  return /^[1-7]$/.test(value) ? Number(value)*86400000 : 0;
}
type Json = Record<string, unknown>;
const obj = (v: unknown): Json => v && typeof v === 'object' && !Array.isArray(v) ? v as Json : {};
export type FlexAccessLicense = {
  id:string; accountId:string; status:string; acquisitionMode:string; ownershipStatus:string; ownershipCompletedAt:Date|null;
  deploymentMode:string; syncPolicy:string; licenseEdition:string|null; amountPaid:number; balanceRemaining:number;
  listAmount:number; discountAmount:number; licensedMajorVersion:number|null; revokedAt:Date|null; suspendedAt:Date|null; metadata:unknown;
};
export type FlexAccessAgreement = {
  id:string; accountId:string; licenseId:string; purchaseMode:string; currency:string; status:string; agreementPrice:number;
  depositAmount:number; amountPaid:number; balanceRemaining:number; nextPaymentDueAt:Date|null; startedAt:Date|null;
  completedAt:Date|null; cancelledAt:Date|null; defaultedAt:Date|null; accessModeOnOverdue:string; metadata:unknown;
  LicenseInstallment:FlexRow[];
};
export type FlexAccessPayment = {id:string;accountId:string;perpetualLicenseId:string|null;purchaseAgreementId:string|null;method:string|null;provider:string|null;providerReference:string|null;status:string;currency:string;amount:number;paidAt:Date|null;metadata:unknown};
/** Older agreements omit this field on both snapshots: keep their original grace policy. */
export function flexRepaymentPolicy(licenseMetadata:unknown, agreementMetadata:unknown): 'through_grace'|'until_due'|'after_settlement'|null {
  const l=obj(obj(licenseMetadata).configuredFlex).repaymentPolicy;
  const a=obj(obj(agreementMetadata).configuredFlex).repaymentPolicy;
  if(l===undefined&&a===undefined)return 'through_grace';
  if(l!==a)return null;
  return a==='through_grace'||a==='until_due'||a==='after_settlement'?a:null;
}
export type FlexAccessWindow = { expiresAt: Date; paidThrough: Date; agreementId: string };
export function conditionalFlexWindow(license:FlexAccessLicense, agreement:FlexAccessAgreement|null, payments:FlexAccessPayment[], now = new Date()):FlexAccessWindow|null {
  if (!flexAccessTestEnabled() || !agreement || !Number.isFinite(now.getTime())) return null;
  const a=agreement,l=license, snap=obj(obj(a.metadata).configuredFlex), ls=obj(obj(l.metadata).configuredFlex);
  if(l.status!=='pending'||l.acquisitionMode!=='installment'||l.ownershipStatus!=='pending'||l.ownershipCompletedAt||l.revokedAt||l.suspendedAt||l.deploymentMode!=='offline_local'||l.syncPolicy!=='platform_only'||!['independent_essentials','independent_multi_device'].includes(l.licenseEdition??'')||l.licensedMajorVersion!==1) return null;
  if(a.id!==obj(l.metadata).agreementId||a.licenseId!==l.id||a.accountId!==l.accountId||a.purchaseMode!=='installment'||a.currency!=='GHS'||a.status!=='active'||a.completedAt||a.cancelledAt||a.defaultedAt||a.accessModeOnOverdue!=='restricted'||snap.paystackMode!=='test'||ls.paystackMode!=='test'||snap.planId!==ls.planId||snap.edition!==l.licenseEdition||ls.edition!==l.licenseEdition) return null;
  const repaymentPolicy=flexRepaymentPolicy(l.metadata,a.metadata);
  if(!repaymentPolicy||repaymentPolicy==='after_settlement')return null;
  // No unpaid deposit access. For zero-deposit agreements require a first verified installment in this pilot.
  if(!a.startedAt||!Number.isFinite(a.startedAt.getTime())||a.startedAt>now||!Number.isSafeInteger(a.depositAmount)||a.depositAmount<0||a.amountPaid<=0||a.amountPaid<a.depositAmount||a.amountPaid!==l.amountPaid||a.balanceRemaining!==l.balanceRemaining||a.balanceRemaining<=0||a.agreementPrice!==l.listAmount-l.discountAmount) return null;
  const rows=[...a.LicenseInstallment].sort((x,y)=>x.installmentNumber-y.installmentNumber);
  try { if(flexBalance(rows,a.agreementPrice,a.amountPaid)!==a.balanceRemaining) return null; } catch { return null; }
  if(new Set(rows.map(r=>r.installmentNumber)).size!==rows.length||rows.some(r=>!Number.isFinite(r.dueAt.getTime())||(r.graceEndsAt&&(!Number.isFinite(r.graceEndsAt.getTime())||r.graceEndsAt<r.dueAt))))return null;
  if(a.depositAmount>0&&(rows[0]?.installmentNumber!==0||rows[0].amountDue!==a.depositAmount||rows[0].amountPaid!==a.depositAmount))return null;
  const next=rows.find(r=>r.amountPaid<r.amountDue);
  if(!next||!a.nextPaymentDueAt||a.nextPaymentDueAt.getTime()!==next.dueAt.getTime())return null;
  // Do not trust the balance alone. Require exact distinct verified Paystack test receipts.
  const refs=new Set<string>();let paid=0;
  for(const p of payments){
    if(p.status!=='paid')continue;
    const m=obj(p.metadata);
    if(p.accountId!==l.accountId||p.perpetualLicenseId!==l.id||p.purchaseAgreementId!==a.id||p.method!=='independent_flex'||p.provider!=='paystack'||p.providerReference!==p.id||refs.has(p.id)||p.currency!=='GHS'||!p.paidAt||!Number.isFinite(p.paidAt.getTime())||p.paidAt>now||!Number.isSafeInteger(p.amount)||p.amount<=0||m.configuredFlex!==true||m.mode!=='test'||m.verifiedPaystackAmountKobo!==p.amount*100||m.verifiedPaystackCurrency!=='GHS')return null;
    refs.add(p.id);paid+=p.amount;
  }
  if(paid!==a.amountPaid)return null;
  const paidThrough=repaymentPolicy==='until_due'?next.dueAt:(next.graceEndsAt??next.dueAt);
  const expiry=Math.min(paidThrough.getTime(),now.getTime()+flexAccessLeaseMs());
  return expiry>now.getTime()?{expiresAt:new Date(expiry),paidThrough,agreementId:a.id}:null;
}
export async function readConditionalFlexWindow(db:Pick<Prisma.TransactionClient,'licensePurchaseAgreement'|'appPayment'>,license:FlexAccessLicense,now=new Date()){
  if(!flexAccessTestEnabled()||license.status!=='pending'||license.acquisitionMode!=='installment')return null;
  const agreement=await db.licensePurchaseAgreement.findFirst({where:{licenseId:license.id,accountId:license.accountId},include:{LicenseInstallment:true}});
  if(!agreement)return null;
  const payments=await db.appPayment.findMany({where:{perpetualLicenseId:license.id,accountId:license.accountId}});
  return conditionalFlexWindow(license,agreement,payments,now);
}

/** Trial records are pending, never permanent. Signed authorization is bounded by original trial end and a seven-day renewal window. */
export function independentTrialIdentity(license:FlexAccessLicense & {planId?:string;maxStudents?:number|null;deviceLimit?:number|null;activationLimit?:number|null;requiresPeriodicValidation?:boolean},now=new Date()):{trialEndsAt:Date}|null {
  const l=license,m=obj(obj(l.metadata).configuredIndependentTrialV1);
  if(l.status!=='pending'||l.acquisitionMode!=='trial'||l.ownershipStatus!=='pending'||l.ownershipCompletedAt||l.revokedAt||l.suspendedAt||l.deploymentMode!=='offline_local'||l.syncPolicy!=='platform_only'||l.licensedMajorVersion!==1||l.requiresPeriodicValidation!==true||l.amountPaid!==0||l.balanceRemaining!==0||l.listAmount!==0||l.discountAmount!==0||!['independent_essentials','independent_multi_device'].includes(l.licenseEdition??''))return null;
  if(m.mode!=='test'||typeof m.version!=='string'||!m.version||!l.planId||m.planId!==l.planId||m.edition!==l.licenseEdition||m.students!==l.maxStudents||!(m.students===null||(Number.isSafeInteger(m.students)&&Number(m.students)>0))||m.deviceLimit!==l.deviceLimit||m.activationLimit!==l.activationLimit||!Number.isSafeInteger(l.deviceLimit)||l.deviceLimit!<1||l.deviceLimit!>10||!Number.isSafeInteger(l.activationLimit)||l.activationLimit!<1||l.activationLimit!>l.deviceLimit!||(l.licenseEdition==='independent_essentials'&&l.deviceLimit!==1))return null;
  const start=typeof m.startedAt==='string'?Date.parse(m.startedAt):NaN,end=typeof m.endsAt==='string'?Date.parse(m.endsAt):NaN,t=now.getTime();
  if(!Number.isFinite(t)||!Number.isFinite(start)||!Number.isFinite(end)||start>t||end-start<86400000||end-start>365*86400000)return null;
  return {trialEndsAt:new Date(end)};
}
export function independentTrialWindow(license:Parameters<typeof independentTrialIdentity>[0],now=new Date()):{expiresAt:Date;trialEndsAt:Date}|null {
  if(process.env.COMMERCIAL_INDEPENDENT_TRIAL_MODE!=='test'||process.env.PAYSTACK_MODE!=='test')return null;
  const identity=independentTrialIdentity(license,now);
  if(!identity||identity.trialEndsAt<=now)return null;
  return {...identity,expiresAt:new Date(Math.min(+identity.trialEndsAt,+now+FLEX_ACCESS_MAX_MS))};
}
