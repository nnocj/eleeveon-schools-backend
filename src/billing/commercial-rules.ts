/** F1 draft rules. Deliberately not consumed by live checkout or entitlement issuance. */
export const COMMERCIAL_RULES_KEY = 'commercialRulesV1';
const MAX_STUDENTS = 1_000_000;
const MAX_MONEY = 2_147_483_647; // existing Prisma Int amounts are whole GHS
const acquisitions = ['subscription','outright','installments','trial','complimentary'] as const;
const periods = ['monthly','termly','yearly','custom','once','none'] as const;
type Acquisition = typeof acquisitions[number];
type Period = typeof periods[number];
export type FlexRepaymentPolicy = "through_grace"|"until_due"|"after_settlement";
type Pricing = {mode:'fixed'; amount:number} | {mode:'per_student'; rate:number; minimum:number} | {mode:'tiered'; tiers:{upTo:number|null; rate:number}[]; minimum:number};
export type CloudServiceTerms = {mode:'not_included'} | {mode:'separate_subscription';period:'monthly'|'termly'|'yearly';amount:number};
export type AcquisitionPath = 'cloud_subscription'|'independent_permanent'|'independent_flex'|'independent_subscription_preview'|'cloud_purchase_preview'|'trial_pilot'|'private_assignment'|'unsupported';
/** Describes a workflow, not authorization to pay or a promise of entitlement. */
export function acquisitionPath(deploymentMode:string, acquisition:unknown):AcquisitionPath {
  const cloud=['eleeveon_cloud','connected'].includes(deploymentMode);
  const independent=['independent_essentials','independent_multi_device'].includes(deploymentMode);
  if(!cloud&&!independent)return 'unsupported';
  if(acquisition==='trial')return 'trial_pilot';
  if(acquisition==='complimentary')return 'private_assignment';
  if(acquisition==='subscription')return cloud?'cloud_subscription':'independent_subscription_preview';
  if(acquisition==='outright'||acquisition==='installments')return cloud?'cloud_purchase_preview':acquisition==='outright'?'independent_permanent':'independent_flex';
  return 'unsupported';
}
export type CommercialRule = {
  acquisition:Acquisition; period:Period; audience:'public'|'private';
  capacity:{kind:'unlimited'}|{kind:'limited'; min:number; max:number};
  pricing:Pricing;
  trialDays?:number;
  durationDays?:number;
  cloudService?:CloudServiceTerms;
  flex?:{depositPercent:number; installmentCount:number; frequency:'monthly'|'termly'|'yearly'; graceDays:number; surchargePercent:number; repaymentPolicy?:FlexRepaymentPolicy};
};
export type CommercialContext = {deploymentMode:string; licenseModel:string; maxStudents:number|null; currency:string};
function object(v:unknown):Record<string,unknown>{if(!v||typeof v!=='object'||Array.isArray(v))throw Error('Expected a rule object.');return v as Record<string,unknown>;}
function choice<T extends string>(v:unknown, allowed:readonly T[], label:string):T {if(typeof v!=='string'||!allowed.includes(v as T))throw Error(`Invalid ${label}.`);return v as T;}
function integer(v:unknown,min:number,max:number,label:string):number {if(typeof v!=='number'||!Number.isSafeInteger(v)||v<min||v>max)throw Error(`${label} must be an integer from ${min} to ${max}.`);return v;}
/** Custom subscriptions are fixed UTC-day quotations, not a checkout billing cycle. */
export function commercialDurationDays(period:unknown, value:unknown):number|undefined {
  if(period==='custom')return integer(value,1,1825,'Custom duration days');
  if(value!==undefined)throw Error('Custom duration days are only allowed for custom subscriptions.');
  return undefined;
}
function rate(v:unknown,label:string):number {if(typeof v!=='number'||!Number.isFinite(v)||v<0||v>MAX_MONEY||Math.abs(v*100-Math.round(v*100))>0.00001)throw Error(`${label} must be nonnegative with at most two decimal places.`);return v;}
function price(v:unknown):Pricing {
  const p=object(v); const mode=choice(p.mode,['fixed','per_student','tiered'] as const,'pricing method');
  if(mode==='fixed')return {mode,amount:integer(p.amount,0,MAX_MONEY,'Fixed price')};
  const minimum=integer(p.minimum,0,MAX_MONEY,'Minimum charge');
  if(mode==='per_student')return {mode,minimum,rate:rate(p.rate,'Student rate')};
  if(!Array.isArray(p.tiers)||p.tiers.length<1||p.tiers.length>20)throw Error('Provide 1–20 progressive tiers.');
  const rawTiers=p.tiers;
  let last=0; const tiers=rawTiers.map((raw,i)=>{const t=object(raw);const upTo=t.upTo===null?null:integer(t.upTo,last+1,MAX_STUDENTS,'Tier threshold');if(upTo===null&&i!==rawTiers.length-1)throw Error('Only the last tier may be open-ended.');if(upTo!==null)last=upTo;return {upTo,rate:rate(t.rate,'Tier rate')};});
  if(tiers[tiers.length-1].upTo!==null)throw Error('The final progressive tier must be open-ended.');
  return {mode,minimum,tiers};
}
export function validateCommercialRules(raw:unknown, context:CommercialContext):CommercialRule[] {
  if(!Array.isArray(raw)||raw.length>50)throw Error('Provide an array of at most 50 commercial rules.');
  if(raw.length===0)return [];
  if(!['eleeveon_cloud','connected','independent_essentials','independent_multi_device'].includes(context.deploymentMode))throw Error('Select a supported deployment for commercial rules.');
  if(context.currency!=='GHS')throw Error('F1 commercial previews support GHS only.');
  const rules:CommercialRule[]=raw.map((value,index)=>{try{
    const r=object(value), acquisition=choice(r.acquisition,acquisitions,'acquisition'), period=choice(r.period,periods,'billing period'), audience=choice(r.audience,['public','private'] as const,'audience');
    if(acquisition==='subscription'&&!['monthly','termly','yearly','custom'].includes(period))throw Error('Subscription requires a recurring period.');
    if(['outright','installments'].includes(acquisition)&&period!=='once')throw Error('Permanent purchases require a one-time purchase price.');
    if(['trial','complimentary'].includes(acquisition)&&period!=='none')throw Error('Free access must not have a billing period.');
    if(acquisition==='subscription'&&context.licenseModel!=='subscription')throw Error('Use a subscription package for subscription rules.');
    if(['outright','installments'].includes(acquisition)&&context.licenseModel!=='perpetual')throw Error('Use a perpetual package for purchase rules.');
    if(acquisition==='complimentary'&&audience!=='private')throw Error('Complimentary access must be assigned privately.');
    const c=object(r.capacity), kind=choice(c.kind,['limited','unlimited'] as const,'capacity');
    let capacity:CommercialRule['capacity'];
    if(kind==='unlimited'){if(context.maxStudents!==null)throw Error('Unlimited rules require a package without a student limit.');capacity={kind};}
    else {const min=integer(c.min,1,MAX_STUDENTS,'Minimum students'), max=integer(c.max,min,MAX_STUDENTS,'Maximum students');if(context.maxStudents!==null&&max>context.maxStudents)throw Error('Rule exceeds package student limit.');capacity={kind,min,max};}
    const pricing=price(r.pricing);
    if(kind==='unlimited'&&pricing.mode!=='fixed')throw Error('Unlimited capacity requires a fixed price.');
    if(['trial','complimentary'].includes(acquisition)&&(pricing.mode!=='fixed'||pricing.amount!==0))throw Error('Free access requires a zero fixed price.');
    if(!['trial','complimentary'].includes(acquisition)&&pricing.mode==='fixed'&&pricing.amount===0)throw Error('Paid rules require a positive price.');
    const durationDays=commercialDurationDays(period,r.durationDays);
    const rule:CommercialRule={acquisition,period,audience,capacity,pricing,...(durationDays===undefined?{}:{durationDays})};
    if(r.cloudService!==undefined){
      if(acquisitionPath(context.deploymentMode,acquisition)!=='cloud_purchase_preview')throw Error('Separate Cloud service terms apply only to Cloud one-time or Flex purchases.');
      const service=object(r.cloudService),mode=choice(service.mode,['not_included','separate_subscription'] as const,'Cloud service arrangement');
      if(Object.keys(service).some(k=>!(mode==='not_included'?['mode']:['mode','period','amount']).includes(k)))throw Error('Unexpected Cloud service terms.');
      rule.cloudService=mode==='not_included'?{mode}:{mode,period:choice(service.period,['monthly','termly','yearly'] as const,'Cloud service period'),amount:integer(service.amount,1,MAX_MONEY,'Separate Cloud service price')};
    }
    if(acquisition==='trial')rule.trialDays=integer(r.trialDays,1,365,'Trial days');
    if(acquisition==='installments'){const f=object(r.flex);rule.flex={depositPercent:integer(f.depositPercent,0,99,'Deposit percent'),installmentCount:integer(f.installmentCount,1,60,'Installment count'),frequency:choice(f.frequency,['monthly','termly','yearly'] as const,'installment frequency'),graceDays:integer(f.graceDays,0,365,'Grace days'),surchargePercent:integer(f.surchargePercent,0,100,'Purchase surcharge percent'),...(f.repaymentPolicy===undefined?{}:{repaymentPolicy:choice(f.repaymentPolicy,['through_grace','until_due','after_settlement'] as const,'repayment access policy')})};}
    return rule;
  }catch(e){throw Error(`Rule ${index+1}: ${(e as Error).message}`);}});
  for(let i=0;i<rules.length;i++)for(let j=i+1;j<rules.length;j++){
    const a=rules[i],b=rules[j];if(a.acquisition!==b.acquisition||a.period!==b.period||a.durationDays!==b.durationDays||a.audience!==b.audience||a.capacity.kind!==b.capacity.kind)continue;
    if(a.capacity.kind==='unlimited'||(b.capacity.kind==='limited'&&a.capacity.min<=b.capacity.max&&b.capacity.min<=a.capacity.max))throw Error(`Rules ${i+1} and ${j+1} overlap. Choose non-overlapping capacity bands.`);
  }
  return rules;
}
export function validateCommercialMetadata(metadata:unknown,context:CommercialContext){
  if(metadata&&typeof metadata==='object'&&!Array.isArray(metadata)&&COMMERCIAL_RULES_KEY in metadata)validateCommercialRules((metadata as Record<string,unknown>)[COMMERCIAL_RULES_KEY],context);
}
/** Preview only, never a payment amount or entitlement. Rates use integer pesewas. */
export function previewCommercialRule(rules:CommercialRule[], selection:unknown){
  const s=object(selection);const acquisition=choice(s.acquisition,acquisitions,'acquisition'),period=choice(s.period,periods,'period'),audience=choice(s.audience,['public','private'] as const,'audience');
  const durationDays=commercialDurationDays(period,s.durationDays);
  const students=s.students===null?null:integer(s.students,1,MAX_STUDENTS,'Student capacity');
  const index=rules.findIndex(r=>r.acquisition===acquisition&&r.period===period&&r.durationDays===durationDays&&r.audience===audience&&(students===null?r.capacity.kind==='unlimited':r.capacity.kind==='limited'&&students>=r.capacity.min&&students<=r.capacity.max));
  if(index<0)throw Error('No rule matches this configuration.');
  const r=rules[index],p=r.pricing;let cents=0;
  if(p.mode==='fixed')cents=p.amount*100;
  else {if(students===null)throw Error('Student count required.');if(p.mode==='per_student')cents=students*Math.round(p.rate*100);else{let assigned=0;for(const t of p.tiers){const next=Math.min(students,t.upTo??students);cents+=(next-assigned)*Math.round(t.rate*100);assigned=next;if(assigned>=students)break;}}cents=Math.max(cents,p.minimum*100);}
  if(!Number.isSafeInteger(cents)||cents>MAX_MONEY*100)throw Error('Quote exceeds supported amount.');
  const amount=cents/100;const wholeGhs=Number.isSafeInteger(amount);const paid=!['trial','complimentary'].includes(acquisition);if(paid&&amount<=0)throw Error('Paid quote must be positive.');
  let flex:null|{cashPrice:number;agreementPrice:number;depositAmount:number;balanceRemaining:number;installments:number[];frequency:string;graceDays:number;repaymentPolicy?:FlexRepaymentPolicy}=null;
  if(r.flex&&wholeGhs){const f=r.flex;const agreementPrice=amount+Math.round(amount*f.surchargePercent/100);if(agreementPrice>MAX_MONEY)throw Error('Agreement exceeds supported amount.');const depositAmount=Math.floor(agreementPrice*f.depositPercent/100);const balanceRemaining=agreementPrice-depositAmount; if(balanceRemaining<f.installmentCount)throw Error('Balance is too small for the selected number of installments.');const base=Math.floor(balanceRemaining/f.installmentCount), remainder=balanceRemaining%f.installmentCount;flex={cashPrice:amount,agreementPrice,depositAmount,balanceRemaining,installments:Array.from({length:f.installmentCount},(_,i)=>base+(i<remainder?1:0)),frequency:f.frequency,graceDays:f.graceDays,...(f.repaymentPolicy===undefined?{}:{repaymentPolicy:f.repaymentPolicy})};}
  return {ruleNumber:index+1,amount,currency:'GHS',period,...(durationDays===undefined?{}:{durationDays}),wholeGhs,trialDays:r.trialDays,flex,...(r.cloudService?{cloudService:r.cloudService}:{}),indicative:true,checkoutEnabled:false};
}

/** Public F2 catalogue snapshots are independent of drafts and never authorize payment. */
export const PUBLISHED_COMMERCIAL_KEY = 'commercialPublishedV1';
export type CataloguePlan = CommercialContext & {id:string;name:string;code:string;description:string|null;active:boolean;metadata:unknown;availableAcquisitionModes:unknown;productCode?:string;deviceLimit?:number|null;maxSchools?:number|null;maxBranches?:number|null;maxUsers?:number|null;maxTeachers?:number|null;syncPolicy?:string;updatePolicy?:string;licensedMajorVersion?:number|null;features?:unknown;requiresPeriodicValidation?:boolean;activationLimit?:number|null;minimumAppVersion?:string|null;maximumAppVersion?:string|null};
export function commercialMetadata(value:unknown):Record<string,unknown> {
  return value && typeof value==='object' && !Array.isArray(value) ? value as Record<string,unknown> : {};
}
export function stripPublishedCommercial(value:unknown) {
  const {[PUBLISHED_COMMERCIAL_KEY]:_ignored,...metadata}=commercialMetadata(value);
  return metadata;
}
function publicMode(rule:CommercialRule,plan:CataloguePlan) {
  const mode=rule.acquisition==='subscription'?'self_service':rule.acquisition==='outright'?'outright':rule.acquisition;
  const modes=plan.availableAcquisitionModes;
  // Legacy packages may omit acquisition modes; publication requires an explicit choice.
  return rule.audience==='public' && rule.acquisition!=='complimentary' && Array.isArray(modes) && modes.includes(mode);
}
function publicPlanEligible(plan:CataloguePlan) {
  const m=commercialMetadata(plan.metadata);
  return plan.active && !['private','hidden','internal'].includes(String(m.visibility||'')) && m.publicVisible!==false && plan.licenseModel!=='complimentary' && ['eleeveon_cloud','connected','independent_essentials','independent_multi_device'].includes(plan.deploymentMode) && (!plan.productCode||plan.productCode==='eleeveon_schools');
}
function publicationContext(plan:CataloguePlan) {
  return {deploymentMode:plan.deploymentMode,licenseModel:plan.licenseModel,maxStudents:plan.maxStudents,currency:plan.currency,deviceLimit:plan.deviceLimit??null,maxSchools:plan.maxSchools??null,maxBranches:plan.maxBranches??null,maxUsers:plan.maxUsers??null,maxTeachers:plan.maxTeachers??null,syncPolicy:plan.syncPolicy??null,updatePolicy:plan.updatePolicy??null,licensedMajorVersion:plan.licensedMajorVersion??null};
}
export function buildCommercialPublication(plan:CataloguePlan,version:string,publishedAt:string) {
  if(!publicPlanEligible(plan))throw Error('Activate this package and enable public visibility before publishing.');
  const rules=validateCommercialRules(commercialMetadata(plan.metadata)[COMMERCIAL_RULES_KEY]??[],plan).filter(r=>r.audience==='public');
  if(!rules.length)throw Error('Save at least one public commercial rule first.');
  if(rules.some(r=>acquisitionPath(plan.deploymentMode,r.acquisition)==='cloud_purchase_preview'&&!r.cloudService))throw Error('Specify whether ongoing Cloud service is excluded or separately priced before publishing a Cloud purchase.');
  if(rules.some(r=>!publicMode(r,plan)))throw Error('Enable the matching acquisition options on the package before publishing.');
  // Validate edge prices, including Flex schedules and integer amount overflow, before publication.
  for(const r of rules){for(const students of r.capacity.kind==='unlimited'?[null]:[r.capacity.min,r.capacity.max]){const q=previewCommercialRule([r],{acquisition:r.acquisition,period:r.period,durationDays:r.durationDays,audience:'public',students});if(r.acquisition==='installments'&&!q.flex)throw Error('Flex publication requires a valid whole-GHS installment schedule at capacity boundaries.');}}
  return {version,publishedAt,context:publicationContext(plan),rules,purchasedFeaturesV1:capturePurchasedFeatures(plan)};
}
export function readCommercialPublication(plan:CataloguePlan) {
  if(!publicPlanEligible(plan))return null;
  try{
    const snapshot=object(commercialMetadata(plan.metadata)[PUBLISHED_COMMERCIAL_KEY]);
    if(typeof snapshot.version!=='string'||!snapshot.version||typeof snapshot.publishedAt!=='string')return null;
    // JSON object key ordering is not stable in PostgreSQL JSONB.
    const saved=object(snapshot.context), current=publicationContext(plan);
    if(Object.entries(current).some(([k,v])=>saved[k]!==v))return null;
    const rules=validateCommercialRules(snapshot.rules,plan);
    if(!rules.length||rules.some(r=>!publicMode(r,plan)))return null;
    // Older publications remain compatible, but must be republished to disclose frozen features.
    const hasFeatures=Object.prototype.hasOwnProperty.call(snapshot,'purchasedFeaturesV1');
    if(hasFeatures&&!matchesPurchasedFeatures(snapshot.purchasedFeaturesV1,plan))return null;
    const flags=hasFeatures?validatedPurchasedFeatures(snapshot.purchasedFeaturesV1,plan.id):null;
    return {version:snapshot.version,publishedAt:snapshot.publishedAt,rules,featureFlags:flags?publicFeatureFlags(flags):null};
  }catch{return null;}
}
export function publicCommercialEntry(plan:CataloguePlan) {
  const publication=readCommercialPublication(plan);
  if(!publication)return null;
  return {planId:plan.id,name:plan.name,code:plan.code,description:plan.description,deploymentMode:plan.deploymentMode==='connected'?'eleeveon_cloud':plan.deploymentMode,version:publication.version,publishedAt:publication.publishedAt,currency:plan.currency,deviceLimit:plan.deviceLimit??null,maxBranches:plan.maxBranches??null,maxUsers:plan.maxUsers??null,featureFlags:publication.featureFlags,options:publication.rules.map(r=>({acquisition:r.acquisition,period:r.period,...(r.durationDays===undefined?{}:{durationDays:r.durationDays}),capacity:r.capacity,acquisitionPath:acquisitionPath(plan.deploymentMode,r.acquisition),...(r.cloudService?{cloudService:r.cloudService}:{})})),checkoutEnabled:false as const};
}
export function quotePublishedCommercial(plan:CataloguePlan,raw:unknown) {
  const publication=readCommercialPublication(plan);
  if(!publication)throw Error('This public configuration is no longer available. Refresh the catalogue.');
  const s=object(raw);
  if(Object.keys(s).some(k=>!['planId','version','acquisition','period','students','durationDays'].includes(k)))throw Error('Invalid quotation fields.');
  if(s.planId!==plan.id||s.version!==publication.version)throw Error('The catalogue has changed. Refresh before requesting a new quote.');
  const q=previewCommercialRule(publication.rules,{acquisition:s.acquisition,period:s.period,durationDays:s.durationDays,students:s.students,audience:'public'});
  if(s.acquisition==='installments'&&!q.flex)throw Error('This capacity does not produce a supported whole-GHS Flex schedule. Choose another capacity.');
  return {...q,planId:plan.id,version:publication.version,publishedAt:publication.publishedAt,featureFlags:publication.featureFlags,students:s.students as number|null,acquisition:s.acquisition,acquisitionPath:acquisitionPath(plan.deploymentMode,s.acquisition),checkoutEnabled:false as const};
}

/** F3 uses existing whole-GHS billing columns; never round a public quote. */
export function commercialSubscriptionPayable(plan:CataloguePlan, q:ReturnType<typeof quotePublishedCommercial>) {
  return ['eleeveon_cloud','connected'].includes(plan.deploymentMode) && plan.licenseModel==='subscription' && q.acquisition==='subscription' && ['monthly','termly','yearly'].includes(q.period) && q.currency==='GHS' && q.wholeGhs && Number.isSafeInteger(q.amount) && q.amount>0;
}
export function commercialOrderSnapshot(calculation:unknown) {
  const m=commercialMetadata(calculation);
  return m.pricingSource==='published_commercial_v1' ? m : null;
}
export function commercialPeriodEnd(start:Date, period:string, durationDays?:number) {
  if(!Number.isFinite(start.getTime()))throw Error('Invalid subscription start.');
  const days=commercialDurationDays(period,durationDays);
  if(days!==undefined){const end=new Date(start.getTime()+days*86400000);if(!Number.isFinite(end.getTime()))throw Error('Invalid subscription end.');return end;}
  const months=period==='monthly'?1:period==='termly'?4:period==='yearly'?12:0;
  if(!months)throw Error('Invalid subscription period.');
  const end=new Date(start);const day=end.getUTCDate();end.setUTCDate(1);end.setUTCMonth(end.getUTCMonth()+months);
  const last=new Date(end);last.setUTCMonth(last.getUTCMonth()+1,0);end.setUTCDate(Math.min(day,last.getUTCDate()));return end;
}

/** F4: only permanent Independent browser licences, with whole-GHS settlement. */
export function commercialOutrightPayable(plan:CataloguePlan, q:ReturnType<typeof quotePublishedCommercial>) {
  return ['independent_essentials','independent_multi_device'].includes(plan.deploymentMode) && plan.licenseModel==='perpetual' && plan.syncPolicy==='platform_only' && !plan.requiresPeriodicValidation && q.acquisition==='outright' && q.period==='once' && q.currency==='GHS' && q.wholeGhs && Number.isSafeInteger(q.amount) && q.amount>0;
}
export function configuredOutrightMode() {
  const mode=(process.env.COMMERCIAL_OUTRIGHT_CHECKOUT_MODE||'off').trim().toLowerCase();
  const provider=(process.env.PAYSTACK_MODE||(process.env.NODE_ENV==='production'?'live':'test'));
  return ['test','live'].includes(mode)&&mode===provider ? mode : null;
}

/** F5: only whole-GHS Independent Flex agreements. Permanent access follows settlement. */
export function configuredFlexMode() {
  const mode=(process.env.COMMERCIAL_FLEX_CHECKOUT_MODE||'off').trim().toLowerCase();
  const provider=process.env.PAYSTACK_MODE||(process.env.NODE_ENV==='production'?'live':'test');
  return ['test','live'].includes(mode)&&mode===provider ? mode : null;
}
export function commercialFlexPayable(plan:CataloguePlan,q:ReturnType<typeof quotePublishedCommercial>) {
  return q.acquisition==='installments' && !!q.flex && commercialOutrightPayable(plan,{...q,acquisition:'outright'}) && q.flex.agreementPrice>0;
}


/** F6.15: freeze the base feature set accepted at configured Independent acquisition.
 * Match the resolver's existing precedence (columns, features JSON, metadata flags).
 * No client-provided feature map or retroactive reconstruction of historical rights. */
const PURCHASE_FEATURE_COLUMNS = [
  'offlineSync','cloudBackup','reports','finance','attendance','identityCards','identitySafety',
  'transport','communications','calendarScheduling','schoolWebsites','parentPortal','studentPortal',
  'teacherPortal','advancedAnalytics','apiAccess','webhooks','prioritySupport',
] as const;
const PURCHASE_FEATURE_KEYS = [...PURCHASE_FEATURE_COLUMNS,'advancedScheduling'] as const;
/** Explicit public allowlist. Do not disclose custom/internal feature keys or raw metadata. */
const PUBLIC_FEATURE_KEYS = ['reports','attendance','finance','identityCards','communications','offlineSync','cloudBackup','calendarScheduling','advancedAnalytics','identitySafety','transport','schoolWebsites','parentPortal','studentPortal','teacherPortal','apiAccess','webhooks','prioritySupport'] as const;
function publicFeatureFlags(flags:Record<string,boolean>):Record<string,boolean> {
  return Object.fromEntries(PUBLIC_FEATURE_KEYS.map(k=>[k,flags[k]===true]));
}
/** Keep a stale feature-bound publication out of the legacy catalogue fallback until withdrawn or republished. */
export function hasFeatureBoundPublication(plan:CataloguePlan):boolean {
  return Object.prototype.hasOwnProperty.call(commercialMetadata(commercialMetadata(plan.metadata)[PUBLISHED_COMMERCIAL_KEY]),'purchasedFeaturesV1');
}
const featureBooleans = (value:unknown):Record<string,boolean> => Object.fromEntries(
  Object.entries(commercialMetadata(value)).filter((entry):entry is [string,boolean]=>typeof entry[1]==='boolean' && !['__proto__','constructor','prototype'].includes(entry[0]))
);
export function capturePurchasedFeatures(plan:{id:string;metadata:unknown;features?:unknown}) {
  const columns=plan as unknown as Record<string,unknown>;
  const defaults=Object.fromEntries(PURCHASE_FEATURE_KEYS.map(k=>[k,k==='offlineSync']));
  const explicit=Object.fromEntries(PURCHASE_FEATURE_COLUMNS.map(k=>[k,columns[k]]));
  return {v:1,planId:plan.id,flags:{...defaults,...featureBooleans(explicit),...featureBooleans({advancedScheduling:columns.calendarScheduling}),...featureBooleans(plan.features),...featureBooleans(commercialMetadata(plan.metadata).featureFlags)}};
}
/** undefined = legacy record without a snapshot; never infer its original purchase.
 * A present invalid snapshot must not silently fall back to mutable plan rights. */
export function readPurchasedFeatures(license:{planId:string;acquisitionMode:string;metadata?:unknown}):Record<string,boolean>|undefined {
  const metadata=commercialMetadata(license.metadata);
  const acquisition=commercialMetadata(license.acquisitionMode==='outright'?metadata.configuredOutright:license.acquisitionMode==='installment'?metadata.configuredFlex:license.acquisitionMode==='trial'?metadata.configuredIndependentTrialV1:undefined);
  if(!Object.prototype.hasOwnProperty.call(acquisition,'purchasedFeaturesV1'))return undefined;
  return validatedPurchasedFeatures(acquisition.purchasedFeaturesV1,license.planId) ?? deniedPurchasedFeatures();
}
function deniedPurchasedFeatures():Record<string,boolean> {
  return Object.fromEntries(PURCHASE_FEATURE_KEYS.map(k=>[k,false]));
}
export function validatedPurchasedFeatures(value:unknown,planId:string):Record<string,boolean>|null {
  const saved=commercialMetadata(value),raw=commercialMetadata(saved.flags),flags=featureBooleans(raw);
  if(saved.v!==1||saved.planId!==planId||PURCHASE_FEATURE_KEYS.some(k=>!Object.prototype.hasOwnProperty.call(flags,k))||Object.keys(raw).length!==Object.keys(flags).length)return null;
  return flags;
}
/** JSONB key order is not stable. Compare every allowed and denied feature. */
export function matchesPurchasedFeatures(value:unknown,plan:Parameters<typeof capturePurchasedFeatures>[0]):boolean {
  const old=validatedPurchasedFeatures(value,plan.id), current=capturePurchasedFeatures(plan).flags;
  return !!old && Object.keys(old).length===Object.keys(current).length && Object.entries(current).every(([k,v])=>old[k]===v);
}
/** Only server-created, verified paid orders may become period snapshots. */
export function paidPeriodFeatureSnapshot(order:{id:string;accountId:string;toPlanId:string;newPeriodStart:Date;newPeriodEnd:Date}, calculation:Record<string,unknown>) {
  if(!Object.prototype.hasOwnProperty.call(calculation,'purchasedFeaturesV1'))return undefined;
  const flags=validatedPurchasedFeatures(calculation.purchasedFeaturesV1,order.toPlanId);
  if(!flags||typeof calculation.version!=='string'||!calculation.version||!order.id||!order.accountId||!Number.isFinite(order.newPeriodStart.getTime())||!Number.isFinite(order.newPeriodEnd.getTime())||order.newPeriodEnd<=order.newPeriodStart)throw Error('Invalid paid-period feature snapshot. Reconcile the payment; do not pay again.');
  return {v:1,orderId:order.id,accountId:order.accountId,planId:order.toPlanId,publicationVersion:calculation.version,startsAt:order.newPeriodStart.toISOString(),endsAt:order.newPeriodEnd.toISOString(),purchasedFeaturesV1:{v:1,planId:order.toPlanId,flags}};
}
/** The snapshot applies only to its own account, plan and billing period. Missing = legacy. */
export function readSubscriptionFeatures(sub:{accountId:string;planId:string;status:string;metadata?:unknown;currentPeriodStart?:Date|null;currentPeriodEnd?:Date|null}):Record<string,boolean>|undefined {
  const m=commercialMetadata(sub.metadata);
  if(sub.status==='trial'){
    const trial=commercialMetadata(m.configuredTrialV1);
    if(!Object.prototype.hasOwnProperty.call(trial,'purchasedFeaturesV1'))return undefined;
    return validatedPurchasedFeatures(trial.purchasedFeaturesV1,sub.planId)??deniedPurchasedFeatures();
  }
  if(!Object.prototype.hasOwnProperty.call(m,'commercialSubscriptionFeaturesV1'))return undefined;
  const saved=commercialMetadata(m.commercialSubscriptionFeaturesV1);
  if(saved.v!==1||saved.accountId!==sub.accountId||saved.planId!==sub.planId||typeof saved.orderId!=='string'||!saved.orderId||typeof saved.publicationVersion!=='string'||!saved.publicationVersion||saved.publicationVersion!==m.commercialSubscriptionVersion||!sub.currentPeriodStart||!sub.currentPeriodEnd||saved.startsAt!==sub.currentPeriodStart.toISOString()||saved.endsAt!==sub.currentPeriodEnd.toISOString())return deniedPurchasedFeatures();
  return validatedPurchasedFeatures(saved.purchasedFeaturesV1,sub.planId)??deniedPurchasedFeatures();
}
