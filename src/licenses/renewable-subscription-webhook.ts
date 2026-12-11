/** Called only after BillingService verifies the exact raw Paystack HMAC.
 * The signed event is a trigger, not payment evidence. No provider payload or
 * actor identity from the event is passed to the settlement service. */
import type { PrismaService } from '../prisma/prisma.service';
import { renewableWebhookActor, settleRenewablePurchase } from './renewable-subscription-settlement';

export async function settleRenewableWebhook(prisma:PrismaService,reference:string){
 if(process.env.PAYSTACK_MODE!=='test'||process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_CHECKOUT_MODE!=='test'||process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_WEBHOOK_MODE!=='test'||!process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_TEST_ACCOUNT)return null;
 if(typeof reference!=='string'||!(/^[A-Za-z0-9.=-]{1,128}$/.test(reference)))return null;
 const matches=await prisma.appPayment.findMany({where:{OR:[{id:reference},{providerReference:reference}]},take:2});
 if(matches.length>1)throw Error('Ambiguous payment reference');
 if(matches.length!==1||matches[0].method!=='independent_subscription')return null;
 const payment=matches[0];
 if(payment.accountId!==process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_TEST_ACCOUNT)return {ok:true,status:'independent_verification_required'};
 if(payment.id!==reference||payment.provider!=='paystack')throw Error('Renewable payment identity mismatch');
 const actor=renewableWebhookActor(payment);
 if(!actor)return {ok:true,status:'independent_verification_required'};
 // Independently retrieve the receipt and check the current Owner and attempt
 // under the same account lock as the normal settlement transaction.
 await settleRenewablePurchase(prisma,actor,payment.id,true);
 return {ok:true,status:'paid'};
}
