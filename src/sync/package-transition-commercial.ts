/** Major 8: read-only commercial assessment. Never creates a payment, order, or entitlement. */
import type { Prisma } from '@prisma/client';
import type { AuthUser } from '../common/auth-user';
import { migrationSourceIdentity } from './package-migration-preflight';
import { publicCommercialEntry, quotePublishedCommercial, hasFeatureBoundPublication } from '../billing/commercial-rules';
const plain=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const deployment=(v:string)=>['connected','eleeveon_cloud'].includes(v)?'cloud':v==='independent_essentials'?'essential':v==='independent_multi_device'?'multi':null;
export async function transitionCatalogue(tx:Prisma.TransactionClient,actor:AuthUser,env=process.env){
 const source=await migrationSourceIdentity(tx,actor,env);
 const plans=await tx.subscriptionPlan.findMany({where:{active:true,productCode:'eleeveon_schools'},orderBy:{id:'asc'},take:501});
 if(plans.length>500)throw Error('Catalogue exceeds transition review limit');
 const entries=plans.flatMap(p=>{const e=publicCommercialEntry(p);return e&&hasFeatureBoundPublication(p)?[{...e,options:e.options.filter(o=>['subscription','outright','installments'].includes(o.acquisition))}]:[];}).filter(e=>e.options.length);
 return {source,plans:entries,checkoutEnabled:false as const};
}
export async function transitionCommercialReview(tx:Prisma.TransactionClient,actor:AuthUser,raw:unknown,env=process.env){
 const source=await migrationSourceIdentity(tx,actor,env);
 if(!plain(raw)||Object.keys(raw).some(k=>!['entitlementId','entitlementVersion','selection'].includes(k))||raw.entitlementId!==source.entitlementId||raw.entitlementVersion!==source.entitlementVersion||!plain(raw.selection))throw Error('Refresh the source entitlement before reviewing a transition');
 const s=raw.selection;
 if(typeof s.planId!=='string'||s.planId.length>160||!['subscription','outright','installments'].includes(String(s.acquisition)))throw Error('Select a published paid configuration');
 const p=await tx.subscriptionPlan.findUnique({where:{id:s.planId}});
 if(!p||p.productCode!=='eleeveon_schools'||!hasFeatureBoundPublication(p))throw Error('Destination publication requires reconciliation');
 const target=deployment(p.deploymentMode);if(!target)throw Error('Unsupported destination');
 const q=quotePublishedCommercial(p,s);
 if(!q.wholeGhs||q.currency!=='GHS'||!q.featureFlags||!Number.isSafeInteger(q.amount)||q.amount<=0)throw Error('Destination requires a supported whole-GHS feature-bound publication');
 if(target==='cloud'&&q.acquisition!=='subscription'&&!q.cloudService)throw Error('Cloud hosting terms must be published');
 if(q.acquisition==='installments'&&(!q.flex||q.flex.depositAmount+q.flex.installments.reduce((a,b)=>a+b,0)!==q.flex.agreementPrice))throw Error('Invalid installment schedule');
 const accountId=source.accountId;
 const entitlement=await tx.accountEntitlement.findUnique({where:{accountId},select:{id:true,version:true,planId:true,licenseModel:true,featureFlags:true}});
 if(!entitlement||entitlement.id!==source.entitlementId||entitlement.version!==source.entitlementVersion)throw Error('Source changed');
 const licenses=await tx.perpetualLicense.findMany({where:{accountId,productCode:'eleeveon_schools'},select:{id:true,planId:true,status:true,ownershipStatus:true,acquisitionMode:true},take:101});
 if(licenses.length>100)throw Error('License history requires reconciliation');
 const sourceLicense=source.licenseId?licenses.find(l=>l.id===source.licenseId):undefined;
 if(source.licenseId&&!sourceLicense)throw Error('Source license changed');
 const obligations={
  pendingPayments:await tx.appPayment.count({where:{accountId,status:{in:['pending','requires_customer_action','processing']}}}),
  pendingSubscriptionOrders:await tx.subscriptionChangeOrder.count({where:{accountId,status:{in:['quoted','checkout_initializing','payment_pending','paid','scheduled']}}}),
  pendingUpgradeOffers:await tx.licenseUpgradeOffer.count({where:{accountId,status:{in:['quoted','payment_pending','paid']}}}),
  outstandingAgreements:await tx.licensePurchaseAgreement.count({where:{accountId,balanceRemaining:{gt:0},status:{notIn:['cancelled','completed']}}}),
  outstandingInvoices:await tx.invoice.count({where:{accountId,balance:{gt:0},status:{notIn:['cancelled','void','paid']}}}),
  pricingOverrides:await tx.accountPricingOverride.count({where:{accountId,active:true}}),
  privateAssignments:await tx.privateOfferAssignment.count({where:{accountId,status:{in:['assigned','active','redeemed']}}}),
 };
 const activeDevices=source.licenseId?await tx.licenseDevice.count({where:{accountId,licenseId:source.licenseId,status:'active',revokedAt:null}}):null;
 const cloudStudentRows=source.source==='cloud'?await tx.syncRecord.count({where:{accountId,tableName:'students',isDeleted:false}}):null;
 const sourceFlags=plain(entitlement.featureFlags)?entitlement.featureFlags:{};
 const restrictedFeatures=Object.entries(q.featureFlags).filter(([k,v])=>v===false&&sourceFlags[k]===true).map(([k])=>k).sort();
 const permanentRights=licenses.some(l=>l.ownershipStatus==='completed'||l.acquisitionMode==='outright'&&l.status==='active');
 const issues=['Destination settlement and data cutover are not enabled.','Existing payments, credits, tax and ownership rights require commercial reconciliation.','Source records, offline queues and membership/device eligibility must be verified before activation.'];
 if(Object.values(obligations).some(n=>n>0))issues.push('Resolve existing commercial obligations before a transition.');
 if(permanentRights)issues.push('Existing permanent rights must be preserved; this review does not surrender or credit them.');
 if(cloudStudentRows!==null&&q.students!==null&&cloudStudentRows>q.students)issues.push('Destination capacity is below the current non-deleted Cloud student row count.');
 if(source.source!=='cloud')issues.push('Independent student count is not verified by this commercial review.');
 if(activeDevices!==null&&p.deviceLimit!==null&&activeDevices>p.deviceLimit)issues.push('Existing active device registrations exceed the destination device allowance.');
 if(restrictedFeatures.length)issues.push('Previously enabled features are unavailable in the destination; preserve their historical records.');
 const softwareTotal=q.flex?.agreementPrice??q.amount;
 return {kind:'package_transition_commercial_review_v1' as const,source,destination:target,sourcePlanId:entitlement.planId,sourceAcquisition:sourceLicense?.acquisitionMode??entitlement.licenseModel,destinationName:p.name,quote:q,softwareTotal,initialSoftwarePayment:q.flex?.depositAmount??q.amount,remainingSoftwareBalance:q.flex?.balanceRemaining??0,hosting:q.cloudService??null,obligations,activeDevices,cloudStudentRows,restrictedFeatures,permanentRights,credit:null,tax:null,issues,reviewedAt:new Date().toISOString(),checkoutEnabled:false as const,activationAllowed:false as const};
}
