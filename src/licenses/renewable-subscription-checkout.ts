/** F8.2C2B2C: explicitly opted-in, test-only checkout. No automatic charges. */
import type { AppPayment, Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { commercialMetadata } from '../billing/commercial-rules';
import { renewablePilotEnabled } from './renewable-subscription-renewal';
import { prepareRenewablePurchase, prepareRenewableTrialConversion, prepareRenewableRollover, prepareEarlyRenewableRollover, prepareRenewableUpgradeRollover, prepareRenewableCheckoutRequest, settleRenewablePurchase, previewRenewableCheckout } from './renewable-subscription-settlement';

type Actor={accountId:string;userId:string};
const method='independent_subscription';
const attempt='renewableCheckoutAttemptV1';
export class RenewableCheckoutError extends Error { constructor(public readonly code:'disabled'|'unavailable'|'recovery'|'invalid', message:string){super(message);} }
function gate(actor:Actor){if(!actor.userId||!renewablePilotEnabled(actor.accountId)||process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_CHECKOUT_MODE!=='test')throw new RenewableCheckoutError('disabled','Renewable test checkout unavailable');}
function config(actor:Actor){
 gate(actor);
 const key=process.env.PAYSTACK_TEST_SECRET_KEY||process.env.PAYSTACK_SECRET_KEY;
 let callback:URL;try{callback=new URL(process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_TEST_CALLBACK_URL||'');}catch{throw new RenewableCheckoutError('unavailable','Secure test callback required');}
 if(!key?.startsWith('sk_test_')||callback.protocol!=='https:'||callback.username||callback.password||callback.hash)throw new RenewableCheckoutError('unavailable','Test checkout configuration unavailable');
 return {key,callback};
}
async function owner(tx:Prisma.TransactionClient,actor:Actor){
 gate(actor);
 const m=await tx.userMembership.findFirst({where:{accountId:actor.accountId,userId:actor.userId,active:true,status:'active',endedAt:null,suspendedAt:null,role:{in:['owner','super_admin']},user:{active:true},account:{status:'active'}},select:{id:true}});
 if(!m)throw new RenewableCheckoutError('disabled','Active Owner membership required');
}
async function lock(tx:Prisma.TransactionClient,actor:Actor){
 await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${actor.accountId}))`;
 await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`independent-purchase:${actor.accountId}`}))`;
 await owner(tx,actor);
}
function urlValid(value:unknown):value is string{
 if(typeof value!=='string'||value.length>2048)return false;
 try{const u=new URL(value);return u.protocol==='https:'&&u.hostname==='checkout.paystack.com'&&!u.port&&!u.username&&!u.password&&!u.hash&&u.pathname.length>1;}catch{return false;}
}
function view(p:AppPayment){
 const meta=commercialMetadata(p.metadata);
 const attempted=meta[attempt]!==undefined;
 const quote=commercialMetadata(meta.renewablePendingQuoteV1);
 const renewableIdentity=p.status==='paid'&&meta.configuredIndependentSubscriptionV1===true&&meta.mode==='test'&&p.perpetualLicenseId&&p.subscriptionId&&(quote.edition==='independent_essentials'||quote.edition==='independent_multi_device')?{accountId:p.accountId,licenseId:p.perpetualLicenseId,subscriptionId:p.subscriptionId,edition:quote.edition}:null;
 const ready=p.status==='requires_customer_action'&&p.providerReference===p.id&&urlValid(p.authorizationUrl);
 return {paymentId:p.id,status:p.status,amount:p.amount,currency:p.currency,configuration:{planId:quote.planId,version:quote.publicationVersion,edition:quote.edition,period:quote.period,durationDays:quote.durationDays,students:quote.students,deviceLimit:quote.deviceLimit,activationLimit:quote.activationLimit},action:meta.renewableTrialConversionV1?'trial_conversion':commercialMetadata(meta.renewableRolloverV1).early?'early_renewal':commercialMetadata(meta.renewableRolloverV1).upgrade?'renewal_upgrade':meta.renewableRolloverV1?'renewal':'purchase',authorizationUrl:ready?p.authorizationUrl:null,initialization: p.status==='paid'?'settled':ready?'ready':attempted?'recovery_required':p.status==='pending'?'not_started':'review_required',licenseId:p.status==='paid'?p.perpetualLicenseId:null,renewableIdentity};
}
async function scoped(tx:Prisma.TransactionClient,actor:Actor,id?:string){
 await owner(tx,actor);
 if(id!==undefined&&(!id||id.length>128))throw new RenewableCheckoutError('invalid','Invalid payment reference');
 const p=await tx.appPayment.findFirst({where:{accountId:actor.accountId,method,provider:'paystack',...(id===undefined?{}:{id})},orderBy:{createdAt:'desc'}});
 if(!p&&id!==undefined)throw new RenewableCheckoutError('invalid','Payment unavailable');
 return p;
}
export async function renewableCheckoutStatus(prisma:PrismaService,actor:Actor,id?:string){gate(actor);return prisma.$transaction(async tx=>{const p=await scoped(tx,actor,id);return p?view(p):null;});}
export async function previewPilotCheckout(prisma:PrismaService,actor:Actor,action:unknown,selection:unknown){
 config(actor);
 return previewRenewableCheckout(prisma,actor,action,selection);
}
/** Bounded Owner history: no payer email, raw provider payload or secrets. */
export async function renewableCheckoutHistory(prisma:PrismaService,actor:Actor){
 gate(actor);
 return prisma.$transaction(async tx=>{
  await owner(tx,actor);
  const rows=await tx.appPayment.findMany({where:{accountId:actor.accountId,method,provider:'paystack'},orderBy:[{createdAt:'desc'},{id:'desc'}],take:51});
  return {payments:rows.slice(0,50).map(p=>{const v=view(p);return {paymentId:v.paymentId,status:v.status,amount:v.amount,currency:v.currency,initialization:v.initialization,action:v.action,configuration:v.configuration,createdAt:p.createdAt,paidAt:p.paidAt};}),truncated:rows.length>50};
 });
}
export async function preparePilotCheckout(prisma:PrismaService,actor:Actor,action:unknown,selection:unknown,email:string){
 config(actor); // Validate provider configuration before creating a pending record.
 const fn=action==='purchase'?prepareRenewablePurchase:action==='trial_conversion'?prepareRenewableTrialConversion:action==='renewal'?prepareRenewableRollover:action==='early_renewal'?prepareEarlyRenewableRollover:action==='renewal_upgrade'?prepareRenewableUpgradeRollover:null;
 if(!fn)throw new RenewableCheckoutError('invalid','Invalid subscription action');
 return view(await fn(prisma,actor,selection,email));
}
/** Only a quote which has never contacted the provider can be cancelled.
 * Shares initialization's account lock, so a cancelled quote cannot be sent. */
export async function cancelUninitializedPilotCheckout(prisma:PrismaService,actor:Actor,id:string){
 gate(actor);
 return prisma.$transaction(async tx=>{
  await lock(tx,actor);const p=await scoped(tx,actor,id);
  if(!p)throw new RenewableCheckoutError('invalid','Payment unavailable');
  if(p.status==='cancelled'&&p.cancelledAt&&!commercialMetadata(p.metadata)[attempt])return view(p);
  const meta=commercialMetadata(p.metadata);
  if(p.status!=='pending'||meta[attempt]!==undefined||commercialMetadata(meta.renewablePendingQuoteV1).mode!=='test'||p.providerReference||p.authorizationUrl||p.accessCode||p.paidAt||p.failedAt||p.cancelledAt||p.subscriptionId||p.perpetualLicenseId||p.invoiceId||p.licenseInstallmentId||p.purchaseAgreementId)throw new RenewableCheckoutError('recovery','Only an uninitialized test quotation can be cancelled; verify the existing payment');
  return view(await tx.appPayment.update({where:{id:p.id},data:{status:'cancelled',cancelledAt:new Date()}}));
 },{isolationLevel:'Serializable',timeout:15000});
}
export async function initializePilotCheckout(prisma:PrismaService,actor:Actor,id:string){
 const {key,callback}=config(actor);
 const existing=await renewableCheckoutStatus(prisma,actor,id);
 if(existing?.initialization==='ready'||existing?.initialization==='settled')return existing;
 if(existing?.initialization!=='not_started')throw new RenewableCheckoutError('recovery','Recover the same payment reference; do not create another checkout');
 // The existing helper locks the account, revalidates the quote and records the
 // attempt atomically. A crashed process or lost HTTP response cannot resend it.
 const request=await prepareRenewableCheckoutRequest(prisma,actor,id,()=>new Date(),true);
 callback.searchParams.set('paymentId',id);
 let result:Record<string,unknown>;
 try{
  const res=await fetch('https://api.paystack.co/transaction/initialize',{method:'POST',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},body:JSON.stringify({...request,amount:String(request.amount),metadata:JSON.stringify(request.metadata),callback_url:callback.toString()}),redirect:'error',signal:AbortSignal.timeout(15000)});
  if(!res.ok)throw Error('Provider failure');result=commercialMetadata(await res.json());
 }catch{throw new RenewableCheckoutError('recovery','Initialization outcome uncertain; verify the same payment reference');}
 const d=commercialMetadata(result.data);
 if(result.status!==true||d.reference!==id||!urlValid(d.authorization_url)||typeof d.access_code!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(d.access_code))throw new RenewableCheckoutError('recovery','Initialization response invalid; verify the same payment reference');
 try{return await prisma.$transaction(async tx=>{
  await lock(tx,actor);
  const p=await scoped(tx,actor,id);
  if(!p)throw Error('Payment missing');
  if(p.status==='paid')return view(p);
  if(p.status!=='pending'||p.providerReference||p.authorizationUrl||p.accessCode||!commercialMetadata(p.metadata)[attempt]||p.amount*100!==request.amount||p.currency!==request.currency||p.payerEmail!==request.email)throw Error('Payment changed');
  const updated=await tx.appPayment.update({where:{id},data:{status:'requires_customer_action',providerReference:id,authorizationUrl:d.authorization_url as string,accessCode:d.access_code as string}});
  return view(updated);
 },{isolationLevel:'Serializable',timeout:15000});}catch{throw new RenewableCheckoutError('recovery','Checkout may exist; verify the same payment reference');}
}
export async function verifyPilotCheckout(prisma:PrismaService,actor:Actor,id:string){
 gate(actor);
 const p=await prisma.$transaction(tx=>scoped(tx,actor,id));
 if(!p||(!commercialMetadata(p.metadata)[attempt]&&p.status!=='paid'))throw new RenewableCheckoutError('invalid','Checkout was not initialized');
 // Never take a receipt from the request. The settlement helper retrieves and
 // validates the provider result and rechecks authorization inside its write.
 const settled=await settleRenewablePurchase(prisma,actor,id);
 return {...settled,status:'paid' as const};
}
