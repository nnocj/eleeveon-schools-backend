import { createHash, randomBytes } from 'node:crypto';
import { capturePurchasedFeatures, commercialMetadata, quotePublishedCommercial, type CataloguePlan } from './commercial-rules';
export function configuredTrialEnabled() {
  return process.env.COMMERCIAL_TRIAL_REGISTRATION_MODE === 'test' && process.env.PAYSTACK_MODE === 'test';
}
export function trialRegistrationEligible(plan: CataloguePlan, q: ReturnType<typeof quotePublishedCommercial>) {
  return cloudTrialEligible(plan,q) || independentTrialEligible(plan,q);
}
function cloudTrialEligible(plan: CataloguePlan, q: ReturnType<typeof quotePublishedCommercial>) {
  return configuredTrialEnabled() && ['eleeveon_cloud','connected'].includes(plan.deploymentMode) &&
    ['trial','subscription'].includes(plan.licenseModel) && plan.syncPolicy === 'full' && q.acquisition === 'trial' && q.period === 'none' && q.amount === 0 && q.currency === 'GHS' &&
    typeof q.trialDays === 'number' && Number.isInteger(q.trialDays) && q.trialDays >= 1 && q.trialDays <= 365;
}
/** Registration only: the caller must create a new account and its subscription atomically. */
export function configuredTrialData(plan: CataloguePlan, selection: unknown, now: Date) {
  const q = quotePublishedCommercial(plan, selection);
  if (!cloudTrialEligible(plan,q)) throw Error('This published trial is not available for registration.');
  const end = new Date(now.getTime() + q.trialDays! * 86400000);
  return {planId:plan.id,status:'trial',billingCycle:'monthly',deploymentMode:plan.deploymentMode,syncPolicy:'full',updatePolicy:plan.updatePolicy??'continuous',trialStartedAt:now,trialEndsAt:end,currentPeriodStart:now,currentPeriodEnd:end,nextBillingDate:end,autoRenew:false,metadata:{configuredTrialV1:{purchasedFeaturesV1:capturePurchasedFeatures(plan),version:q.version,planId:plan.id,students:q.students,endsAt:end.toISOString()}}};
}
/** Only the still-current trial uses this snapshot. After paid conversion it has no effect. */
export function configuredTrialSnapshot(sub: {status:string;planId:string;metadata:unknown;trialEndsAt?:Date|null}) {
  if(sub.status!=='trial')return null;
  const m=commercialMetadata(commercialMetadata(sub.metadata).configuredTrialV1);
  if(typeof m.version!=='string'||!m.version||m.planId!==sub.planId||typeof m.endsAt!=='string'||!Number.isFinite(Date.parse(m.endsAt))||!(m.students===null||(Number.isSafeInteger(m.students)&&Number(m.students)>0)))return null;
  const deadline=Math.min(Date.parse(m.endsAt),sub.trialEndsAt?.getTime()??Infinity);
  return {students:m.students as number|null,endsAt:new Date(deadline)};
}

/** Separate opt-in, staging-only. A trial is never a paid or active perpetual licence. */
export function independentTrialEnabled() {
  return process.env.COMMERCIAL_INDEPENDENT_TRIAL_MODE === 'test' && process.env.PAYSTACK_MODE === 'test';
}
export function independentTrialEligible(plan: CataloguePlan, q: ReturnType<typeof quotePublishedCommercial>) {
  const edition=plan.deploymentMode;
  return independentTrialEnabled() && ['independent_essentials','independent_multi_device'].includes(edition) && plan.licenseModel==='perpetual' && plan.syncPolicy==='platform_only' && !plan.requiresPeriodicValidation && (plan.licensedMajorVersion??1)===1 && q.acquisition==='trial' && q.period==='none' && q.amount===0 && q.currency==='GHS' && Number.isInteger(q.trialDays) && q.trialDays!>=1 && q.trialDays!<=365 && Number.isSafeInteger(plan.deviceLimit) && plan.deviceLimit!>=1 && plan.deviceLimit!<=10 && (edition!=='independent_essentials'||plan.deviceLimit===1) && !plan.minimumAppVersion && !plan.maximumAppVersion && (plan.activationLimit==null || (Number.isSafeInteger(plan.activationLimit)&&plan.activationLimit>=1&&plan.activationLimit<=plan.deviceLimit!));
}
export function configuredIndependentTrialData(plan: CataloguePlan & {activationLimit?:number|null; minimumAppVersion?:string|null; maximumAppVersion?:string|null}, selection:unknown, now:Date) {
  const q=quotePublishedCommercial(plan,selection);
  if(!independentTrialEligible(plan,q) || !Number.isFinite(now.getTime()))throw Error('Independent trial unavailable.');
  // Only browser major 1 is supported in this pilot. Do not accept version-restricted packages until their exact range is audited.
  if(plan.minimumAppVersion||plan.maximumAppVersion)throw Error('Version-restricted Independent trials are not yet supported.');
  const devices=plan.deviceLimit!; const activations=plan.activationLimit??devices;
  if(!Number.isSafeInteger(activations)||activations<1||activations>devices)throw Error('Invalid trial activation allowance.');
  const endsAt=new Date(now.getTime()+q.trialDays!*86400000);
  const secret=randomBytes(32); // no recoverable raw licence key for a trial
  return {planId:plan.id,licenseKeyHash:createHash('sha256').update(secret).digest('hex'),licenseKeyPrefix:'TRIAL',status:'pending',purchasedVersion:'1.0.0',entitledVersion:'1.0.0',licensedMajorVersion:1,licenseEdition:plan.deploymentMode,deploymentMode:'offline_local',syncPolicy:'platform_only',updatePolicy:'version_locked',requiresPeriodicValidation:true,acquisitionMode:'trial',ownershipStatus:'pending',listAmount:0,discountAmount:0,amountPaid:0,balanceRemaining:0,currency:'GHS',maxSchools:plan.maxSchools??null,maxBranches:plan.maxBranches??null,maxUsers:plan.maxUsers??null,maxTeachers:plan.maxTeachers??null,maxStudents:q.students,deviceLimit:devices,activationLimit:activations,metadata:{configuredIndependentTrialV1:{purchasedFeaturesV1:capturePurchasedFeatures(plan),mode:'test',version:q.version,planId:plan.id,edition:plan.deploymentMode,students:q.students,deviceLimit:devices,activationLimit:activations,startedAt:now.toISOString(),endsAt:endsAt.toISOString()}}};
}
