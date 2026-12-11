import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { Prisma, type AppPayment, type PerpetualLicense } from "@prisma/client";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, createPrivateKey } from "node:crypto";
import { PrismaService } from "../prisma/prisma.service";
import { EntitlementsService } from "../entitlements/entitlements.service";
import { LicenseCryptoService } from "./license-crypto.service";
import { capturePurchasedFeatures, commercialMetadata, commercialOutrightPayable, commercialFlexPayable, configuredFlexMode, configuredOutrightMode, quotePublishedCommercial, readCommercialPublication, hasFeatureBoundPublication } from "../billing/commercial-rules";
import { versionWithinRange } from "./utils/version.util";
import { conditionalFlexWindow, flexAccessTestEnabled, flexRepaymentPolicy, independentTrialIdentity } from "./flex-access-policy";
import { flexSchedule, flexBalance, flexAllocate, flexDueState, verifyFlexProof } from "./flex-ledger";
import type { AuthUser } from "../common/auth-user";

/** Customer checkout. Never trusts client-supplied price, account, or entitlement. */
@Injectable()
export class IndependentCheckoutService {
  private readonly logger = new Logger(IndependentCheckoutService.name);
  constructor(private readonly prisma:PrismaService,private readonly crypt:LicenseCryptoService,private readonly entitlements:EntitlementsService){}
  private paystackKey(){
    const live=(process.env.PAYSTACK_MODE || (process.env.NODE_ENV==="production"?"live":"test"))==="live";
    const key=live?(process.env.PAYSTACK_LIVE_SECRET_KEY||process.env.PAYSTACK_SECRET_KEY):(process.env.PAYSTACK_TEST_SECRET_KEY||process.env.PAYSTACK_SECRET_KEY);
    if(!key || !key.startsWith(live?"sk_live_":"sk_test_"))throw new ServiceUnavailableException("Paystack is not configured for this environment.");
    return key;
  }
  private escrowKey(){
    const value=process.env.ELEEVEON_LICENSE_ESCROW_KEY || "";
    if(!/^[a-f0-9]{64}$/i.test(value))throw new ServiceUnavailableException("32-byte license escrow encryption key is not configured.");
    return Buffer.from(value,"hex");
  }
  private encrypt(value:string){
    const iv=randomBytes(12);const cipher=createCipheriv("aes-256-gcm",this.escrowKey(),iv);
    const ciphertext=Buffer.concat([cipher.update(value,"utf8"),cipher.final()]);
    return `${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${ciphertext.toString("base64url")}`;
  }
  private decrypt(value:unknown){
    if(typeof value!=="string")return null;
    const a=value.split(".");if(a.length!==3)return null;
    const dec=createDecipheriv("aes-256-gcm",this.escrowKey(),Buffer.from(a[0],"base64url"));
    dec.setAuthTag(Buffer.from(a[1],"base64url"));
    return Buffer.concat([dec.update(Buffer.from(a[2],"base64url")),dec.final()]).toString("utf8");
  }
  private async owner(actor:AuthUser){
    if(!actor?.id || !actor?.accountId)throw new ForbiddenException("Sign in as the account owner.");
    const user=await this.prisma.appUser.findFirst({where:{id:actor.id,accountId:actor.accountId,active:true},include:{account:true,memberships:{where:{active:true,accountId:actor.accountId}}}});
    if(!user || user.account.status!=="active" || !user.memberships.some(m=>m.status==="active" && ["owner","super_admin"].includes(m.role)))throw new ForbiddenException("Only an active account owner may purchase an independent licence.");
    return user;
  }
  private async planForSale(planId:string){
    const plan=await this.prisma.subscriptionPlan.findUnique({where:{id:planId}});
    if(!plan || !plan.active || plan.licenseModel!=="perpetual" || !["independent_essentials","independent_multi_device"].includes(plan.deploymentMode))throw new BadRequestException("Not a purchasable independent package.");
    const metadata=plan.metadata as Record<string,unknown>|null;
    if(metadata?.publicVisible===false || ["private","hidden","internal"].includes(String(metadata?.visibility||"")))throw new ForbiddenException("This package is not publicly available.");
    const modes=Array.isArray(plan.availableAcquisitionModes)?plan.availableAcquisitionModes:[];
    if(modes.length && !modes.includes("outright") && !modes.includes("self_service"))throw new ForbiddenException("Outright purchase is not available for this package.");
    if(plan.currency!=="GHS" || !Number.isSafeInteger(plan.priceOneTime) || (plan.priceOneTime??0)<=0)throw new BadRequestException("Package one-time price is not configured.");
    return plan;
  }
  /** Validate deployment prerequisites before creating any payment record. */
  private checkoutConfiguration() {
    const key = this.paystackKey();
    this.escrowKey();
    if (!process.env.ELEEVEON_OFFLINE_CERTIFICATE_PRIVATE_KEY_PEM || !process.env.ELEEVEON_OFFLINE_CERTIFICATE_KEY_ID) {
      throw new ServiceUnavailableException("Certificate signing is not configured on the backend. Contact Eleeveon support before checkout.");
    }
    const callback = (process.env.ELEEVEON_PUBLIC_FRONTEND_URL || "").replace(/\/$/, "");
    if (!/^https:\/\/[^/]+$/.test(callback)) {
      throw new ServiceUnavailableException("The secure public frontend callback URL is not configured.");
    }
    return { key, callback };
  }

  async startConfigured(actor:AuthUser,configuration:unknown,payerEmail:string){
    if(!configuredOutrightMode())throw new BadRequestException("Configured outright checkout is disabled.");
    const id=commercialMetadata(configuration).planId;
    if(typeof id!=="string"||!id||id.length>128)throw new BadRequestException("Invalid package identity.");
    return this.start(actor,id,payerEmail,configuration);
  }
  async start(actor:AuthUser,planId:string,payerEmail:string,configuration?:unknown){
    const user=await this.owner(actor);
    if(process.env.PAYSTACK_MODE==="test"&&process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_CHECKOUT_MODE==="test"&&process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_TEST_ACCOUNT===user.accountId)throw new ConflictException("Use the dedicated renewable pilot checkout.");
    const configured=configuration!==undefined;
    const plan=configured?await this.prisma.subscriptionPlan.findUnique({where:{id:planId}}):await this.planForSale(planId);
    if(!plan)throw new NotFoundException("Package not found.");
    if(!configured && (hasFeatureBoundPublication(plan)||readCommercialPublication(plan)?.rules.some(r=>r.acquisition==="outright"||r.acquisition==="installments")))throw new BadRequestException("Use the published purchase configurator for this package.");
    if(typeof payerEmail!=="string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payerEmail.trim()) || payerEmail.length>254)throw new BadRequestException("Valid payer email required.");

    // Fail closed BEFORE creating any payment. Never strand a payment because a
    // known missing deployment secret or callback URL was discovered too late.
    const { key, callback } = this.checkoutConfiguration();
    const mode=key.startsWith("sk_live_")?"live":"test";
    if(configured){
      if((process.env.LICENSE_SIGNING_SECRET||"").trim().length<32)throw new ServiceUnavailableException("License signing secret is not configured.");
      if(configuredOutrightMode()!==mode)throw new BadRequestException("Configured outright checkout is disabled.");
      const signer=createPrivateKey(process.env.ELEEVEON_OFFLINE_CERTIFICATE_PRIVATE_KEY_PEM!.replace(/\\n/g,"\n"));
      if(signer.asymmetricKeyType!=="ec"||signer.asymmetricKeyDetails?.namedCurve!=="prime256v1")throw new ServiceUnavailableException("Offline certificate must use a P-256 signing key.");
    }

    let payment: AppPayment;
    try {
      payment = await this.prisma.$transaction(async tx=>{
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${user.accountId}))::text AS "lockResult"`;
        await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`independent-purchase:${user.accountId}`}))`;
        const pending=await tx.appPayment.findFirst({where:{accountId:user.accountId,provider:"paystack",method:"independent_purchase",status:{in:["pending","requires_customer_action","paid"]},perpetualLicenseId:null},orderBy:{createdAt:"desc"}});
        if(pending && !pending.perpetualLicenseId)throw new ConflictException(`An earlier purchase needs recovery. Payment ID: ${pending.id}`);
        const existingCount=await tx.perpetualLicense.count({where:{accountId:user.accountId,status:{in:["active","pending","suspended"]}}});
        let trial:PerpetualLicense|null=null;
        if(existingCount){
          if(!configured||mode!=="test"||process.env.COMMERCIAL_INDEPENDENT_TRIAL_MODE!=="test"||existingCount!==1)throw new ConflictException("This account already has a perpetual licence. Contact support for an upgrade.");
          trial=await this.conversionTrial(tx,user.accountId);
        }
        let amount=plan.priceOneTime!;
        let snapshot:Prisma.InputJsonObject|undefined;
        if(configured){
          const fresh=await tx.subscriptionPlan.findUnique({where:{id:planId}});
          if(!fresh)throw new BadRequestException("Package unavailable.");
          let q;try{q=quotePublishedCommercial(fresh,configuration);}catch(e){throw new BadRequestException((e as Error).message);}
          if(!commercialOutrightPayable(fresh,q)||fresh.requiresPeriodicValidation)throw new BadRequestException("This configuration is not eligible for permanent offline purchase.");
          if(await tx.subscriptionChangeOrder.findFirst({where:{accountId:user.accountId,status:{in:["quoted","checkout_initializing","payment_pending","paid","scheduled"]}}}))throw new ConflictException("Resolve existing subscription checkout first.");
          const sub=await tx.accountSubscription.findUnique({where:{accountId:user.accountId}});
          if(sub && !["trial","expired","cancelled"].includes(sub.status))throw new ConflictException("Existing subscription requires migration review.");
          if(await tx.accountPricingOverride.findFirst({where:{accountId:user.accountId,active:true}})||await tx.privateOfferAssignment.findFirst({where:{accountId:user.accountId,status:{in:["assigned","active","redeemed"]}}}))throw new ConflictException("Existing commercial arrangement requires support.");
          // A Cloud-to-Independent record transfer is not a purchase operation.
          if(await tx.syncRecord.findFirst({where:{accountId:user.accountId,isDeleted:false,tableName:{in:["students","teachers","assessments","assessmentEntries","attendance","scores"]}}}))throw new ConflictException("Existing school records require a reviewed deployment migration.");
          const version="1.0.0";const major=fresh.licensedMajorVersion??1;
          if(major!==1 || !versionWithinRange(version,fresh.minimumAppVersion,fresh.maximumAppVersion))throw new BadRequestException("This package is not licensed for the current browser version.");
          amount=q.amount;
          if(trial)this.checkTrialPurchase(trial,{planId:fresh.id,edition:fresh.deploymentMode,students:q.students,major,maxSchools:fresh.maxSchools,maxBranches:fresh.maxBranches,maxUsers:fresh.maxUsers,maxTeachers:fresh.maxTeachers,deviceLimit:fresh.deviceLimit,activationLimit:fresh.activationLimit});
          snapshot={purchasedFeaturesV1:capturePurchasedFeatures(fresh),version:q.version,students:q.students,planId:fresh.id,edition:fresh.deploymentMode,paystackMode:mode,appVersion:version,major,maxSchools:fresh.maxSchools,maxBranches:fresh.maxBranches,maxUsers:fresh.maxUsers,maxTeachers:fresh.maxTeachers,deviceLimit:fresh.deviceLimit,activationLimit:fresh.activationLimit,updatePolicy:fresh.updatePolicy,minimumAppVersion:fresh.minimumAppVersion,maximumAppVersion:fresh.maximumAppVersion,...(trial?{trialLicenseId:trial.id}:{})};
        }
        return tx.appPayment.create({data:{accountId:user.accountId,amount,currency:"GHS",method:"independent_purchase",provider:"paystack",status:"pending",payerEmail:payerEmail.trim().toLowerCase(),metadata:{planId:plan.id,planCode:plan.code,edition:plan.deploymentMode,unit:"GHS",purchaseType:"outright",...(snapshot?{configuredOutright:snapshot}:{})}}});
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.error(`Unable to create independent purchase for account ${user.accountId}: ${error instanceof Error ? error.message : String(error)}`);
      throw new ServiceUnavailableException("The purchase could not be prepared by the billing database. Check Render backend logs and try again later.");
    }

    // Do not assume a network exception means Paystack did not initialize.
    // Preserve the pending record for recovery, rather than allowing a second charge.
    let response: Response;
    try {
      response=await fetch("https://api.paystack.co/transaction/initialize",{
        method:"POST",headers:{Authorization:`Bearer ${key}`,"Content-Type":"application/json"},
        body:JSON.stringify({email:payment.payerEmail,amount:payment.amount*100,currency:"GHS",reference:payment.id,callback_url:`${callback}/${configured?"commercial/purchase":"independent/start"}?paymentId=${encodeURIComponent(payment.id)}`,metadata:{accountId:user.accountId,planId:plan.id,paymentId:payment.id,purchaseType:"independent_outright",...(configured?{publication:commercialMetadata(commercialMetadata(payment.metadata).configuredOutright).version,mode}:{})}}),
        signal: AbortSignal.timeout(20000),
      });
    } catch (error) {
      this.logger.error(`Paystack initialization transport failed for payment ${payment.id}: ${error instanceof Error ? error.message : String(error)}`);
      throw new ServiceUnavailableException(`The payment provider did not respond. Purchase reference: ${payment.id}. Use Recover Purchase before attempting again.`);
    }

    let result: any;
    try { result=await response.json(); }
    catch {
      this.logger.error(`Invalid Paystack initialization response for payment ${payment.id}; HTTP ${response.status}`);
      throw new ServiceUnavailableException(`The payment provider returned an unreadable response. Reference: ${payment.id}. Recover this purchase before retrying.`);
    }
    const checkoutUrl=String(result?.data?.authorization_url||"");
    const checkoutValid=(()=>{try {const url=new URL(checkoutUrl);return url.protocol==="https:" && url.hostname==="checkout.paystack.com" && !url.username && !url.password && !url.port;}catch{return false;}})();
    if(!response.ok || result?.status!==true || result?.data?.reference!==payment.id || !checkoutValid){
      this.logger.error(`Paystack rejected or mismatched checkout initialization for payment ${payment.id}: HTTP ${response.status}, provider status ${String(result?.status)}, provider code ${String(result?.code||"unknown")}`);
      throw new ServiceUnavailableException(`Paystack did not confirm checkout initialization. Reference: ${payment.id}. Recover this purchase before retrying.`);
    }
    try {
      await this.prisma.appPayment.update({where:{id:payment.id,status:"pending"},data:{status:"requires_customer_action",providerReference:payment.id,authorizationUrl:checkoutUrl,accessCode:result.data.access_code}});
    } catch (error) {
      this.logger.error(`Paystack initialized payment ${payment.id}, but database update failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new ServiceUnavailableException(`Paystack checkout was initialized but could not be saved. Reference: ${payment.id}. Recover this purchase; do not initiate another payment.`);
    }
    return {paymentId:payment.id,amount:payment.amount,currency:payment.currency,authorizationUrl:checkoutUrl};
  }
  /** Null reference is recoverable after interrupted initialization; a conflicting
   * reference or another payment claiming this reference is not. */
  private async assertRecoveryReference(db:Prisma.TransactionClient | PrismaService,p:AppPayment){
    if(p.provider!=="paystack"||p.currency!=="GHS"||!Number.isSafeInteger(p.amount*100)||p.amount<=0||
      (p.providerReference!=null&&p.providerReference!==p.id))throw new ConflictException("Payment reference or amount requires reconciliation.");
    if(await db.appPayment.findFirst({where:{providerReference:p.id,NOT:{id:p.id}},select:{id:true}}))throw new ConflictException("Duplicate payment reference requires reconciliation.");
  }
  private assertRecordedReceipt(p:AppPayment){
    const m=commercialMetadata(p.metadata);
    if(p.status!=="paid"||p.providerReference!==p.id||!p.paidAt||!Number.isFinite(+p.paidAt)||+p.paidAt>Date.now()||m.verifiedPaystackAmountKobo!==p.amount*100||m.verifiedPaystackCurrency!==p.currency)throw new ConflictException("Stored payment receipt requires reconciliation.");
  }
  private assertRecoverableStatus(p:AppPayment){
    if(!["pending","requires_customer_action"].includes(p.status))throw new ConflictException("Payment status requires reconciliation. Do not pay again.");
  }
  async latest(actor:AuthUser){
    const user=await this.owner(actor);
    const payment=await this.prisma.appPayment.findFirst({where:{accountId:user.accountId,method:"independent_purchase",provider:"paystack"},orderBy:{createdAt:"desc"},select:{id:true,status:true}});
    return payment?this.status(actor,payment.id):null;
  }
  async status(actor:AuthUser,id:string){
    const user=await this.owner(actor);
    const payment=await this.prisma.appPayment.findFirst({where:{id,accountId:user.accountId,method:"independent_purchase",provider:"paystack"}});
    if(!payment)throw new NotFoundException("Purchase not found.");
    if(payment.perpetualLicenseId){await this.assertRecoveryReference(this.prisma,payment);this.assertRecordedReceipt(payment);}
    return {paymentId:payment.id,accountId:payment.accountId,configured:!!commercialMetadata(payment.metadata).configuredOutright,status:payment.status,amount:payment.amount,currency:payment.currency,authorizationUrl:payment.status==="requires_customer_action"?payment.authorizationUrl:null,licenseId:payment.perpetualLicenseId,licenseKey:payment.perpetualLicenseId?this.decrypt((payment.metadata as any)?.encryptedLicenseKey):null};
  }
  /** Staging-only, Owner-scoped recovery by the original payment ID. No checkout,
   * license activation, key disclosure or certificate issuance is performed here. */
  async recoverSettlement(actor:AuthUser,id:string,upgrades:{verifyOwnedUpgrade(actor:AuthUser,offerId:string,expectedPaymentId?:string):Promise<unknown>}){
    if(process.env.COMMERCIAL_INDEPENDENT_SETTLEMENT_RECOVERY_MODE!=="test"||process.env.PAYSTACK_MODE!=="test")throw new ForbiddenException("Independent settlement recovery is disabled.");
    if(typeof id!=="string"||!id||id.length>128||id.trim()!==id)throw new BadRequestException("Invalid payment reference.");
    const user=await this.owner(actor);
    const where={id,accountId:user.accountId,provider:"paystack",method:{in:["independent_purchase","independent_flex","independent_upgrade"]}};
    const payment=await this.prisma.appPayment.findFirst({where});
    if(!payment)throw new NotFoundException("Recoverable Independent payment not found.");
    const meta=commercialMetadata(payment.metadata);
    await this.assertRecoveryReference(this.prisma,payment);
    if(payment.method==="independent_purchase"){
      // Legacy purchases have no durable test-mode proof. Never infer it.
      if(commercialMetadata(meta.configuredOutright).paystackMode!=="test")throw new ConflictException("Payment environment requires reconciliation.");
      await this.verify(actor,id,true);
    }else if(payment.method==="independent_flex"){
      if(meta.configuredFlex!==true||meta.mode!=="test")throw new ConflictException("Payment environment requires reconciliation.");
      await this.verifyFlex(actor,id,true);
    }else if(payment.method==="independent_upgrade"){
      if(meta.mode!=="test"||typeof meta.licenseUpgradeOfferId!=="string"||!meta.licenseUpgradeOfferId)throw new ConflictException("Upgrade payment requires reconciliation.");
      await upgrades.verifyOwnedUpgrade(actor,meta.licenseUpgradeOfferId,id);
    }else throw new NotFoundException("Recoverable Independent payment not found.");
    // Re-read exactly this payment; Flex status may refer to a different agreement.
    const current=await this.prisma.appPayment.findFirst({where});
    if(!current||current.method!==payment.method||current.amount!==payment.amount||current.currency!==payment.currency)throw new ConflictException("Payment changed during recovery. Reconcile the original reference.");
    if(current.status==="paid"){
      await this.assertRecoveryReference(this.prisma,current);
      if(current.method!=="independent_upgrade")this.assertRecordedReceipt(current);
      if(!current.perpetualLicenseId||current.providerReference!==id||!current.paidAt||!Number.isFinite(+current.paidAt)||+current.paidAt>Date.now())throw new ConflictException("Stored settlement requires reconciliation.");
    }
    return {paymentId:id,accountId:user.accountId,method:current.method,status:current.status,amount:current.amount,currency:current.currency,settled:current.status==="paid"};
  }
  /** Verify directly with Paystack; never accept a redirect flag or webhook body as evidence. */
  async verify(actor:AuthUser,id:string,settlementOnly=false){
    const user=await this.owner(actor);const key=this.paystackKey();this.escrowKey();
    const payment=await this.prisma.appPayment.findFirst({where:{id,accountId:user.accountId,method:"independent_purchase",provider:"paystack"}});
    if(!payment)throw new NotFoundException("Purchase not found.");
    await this.assertRecoveryReference(this.prisma,payment);
    if(payment.perpetualLicenseId){
      this.assertRecordedReceipt(payment);
      await this.entitlements.rebuild(user.accountId);
      return settlementOnly?{paymentId:id,licenseId:payment.perpetualLicenseId,verified:true}:{...await this.status(actor,id),verified:true};
    }
    this.assertRecoverableStatus(payment);
    const snap=commercialMetadata(commercialMetadata(payment.metadata).configuredOutright);
    const configured=Object.keys(snap).length>0;
    if(configured && snap.paystackMode!==(key.startsWith("sk_live_")?"live":"test"))throw new ConflictException("Payment environment mismatch. Contact support.");
    const response=await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(payment.id)}`,{headers:{Authorization:`Bearer ${key}`}});
    const verified:any=await response.json();const value=verified?.data;
    if(!response.ok || verified?.status!==true)throw new ServiceUnavailableException("Could not verify directly with Paystack. Please recover this purchase later.");
    if(value?.status!=="success")return {paymentId:id,status:String(value?.status||"pending"),verified:false};
    const metadata=value?.metadata||{};
    if(value.reference!==payment.id || value.domain!==(key.startsWith("sk_live_")?"live":"test") || value.currency!=="GHS" || value.amount!==payment.amount*100 || metadata.accountId!==payment.accountId || metadata.paymentId!==payment.id || metadata.planId!==(payment.metadata as any)?.planId || metadata.purchaseType!=="independent_outright")throw new ConflictException("Paystack transaction does not match this purchase. Contact Eleeveon support.");
    if(configured && (value.domain!==snap.paystackMode || metadata.publication!==snap.version || metadata.mode!==snap.paystackMode || snap.planId!==metadata.planId))throw new ConflictException("Published purchase proof mismatch.");
    // A paid configured quotation survives withdrawal or subsequent price edits.
    const currentPlan=configured?await this.prisma.subscriptionPlan.findUnique({where:{id:String(snap.planId)}}):await this.planForSale(String(metadata.planId));
    if(!currentPlan)throw new ConflictException("Paid package no longer exists. Keep reference for reconciliation.");
    const plan=configured?{...currentPlan,deploymentMode:String(snap.edition),maxStudents:snap.students as number|null,maxSchools:snap.maxSchools as number|null,maxBranches:snap.maxBranches as number|null,maxUsers:snap.maxUsers as number|null,maxTeachers:snap.maxTeachers as number|null,deviceLimit:snap.deviceLimit as number|null,activationLimit:snap.activationLimit as number|null,updatePolicy:String(snap.updatePolicy),licensedMajorVersion:Number(snap.major),minimumAppVersion:snap.minimumAppVersion as string|null,maximumAppVersion:snap.maximumAppVersion as string|null}:currentPlan;
    // A plan price change after checkout must not alter the previously agreed purchase amount.
    const paidAt=new Date(value.paid_at??"");
    if(typeof value.paid_at!=="string"||!Number.isFinite(paidAt.getTime())||+paidAt>Date.now())throw new ConflictException("Invalid provider settlement date.");
    const rawLicenseKey=this.crypt.generateLicenseKey();const encryptedLicenseKey=this.encrypt(rawLicenseKey);
    let licenseId:string|undefined;
    const outcome=await this.prisma.$transaction(async tx=>{
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${payment.accountId}))::text AS "lockResult"`;
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`independent-purchase:${payment.accountId}`}))`;
      const current=await tx.appPayment.findUnique({where:{id:payment.id}});
      if(!current || current.accountId!==user.accountId)throw new ForbiddenException("Purchase account mismatch.");
      await this.assertRecoveryReference(tx,current);
      if(current.perpetualLicenseId){this.assertRecordedReceipt(current);return {licenseId:current.perpetualLicenseId,created:false};}
      this.assertRecoverableStatus(current);
      if(current.amount!==payment.amount || current.currency!==payment.currency || current.method!==payment.method || current.provider!==payment.provider || JSON.stringify(current.metadata)!==JSON.stringify(payment.metadata))throw new ConflictException("Purchase changed during verification. Retry recovery.");
      const existing=await tx.perpetualLicense.count({where:{accountId:user.accountId,status:{in:["active","pending","suspended"]}}});
      let trial:PerpetualLicense|null=null;
      if(snap.trialLicenseId!==undefined){
        if(!configured||snap.paystackMode!=="test"||typeof snap.trialLicenseId!=="string"||existing!==1)throw new ConflictException("Trial conversion requires reconciliation. Do not pay again.");
        trial=await this.conversionTrial(tx,user.accountId,snap.trialLicenseId);
        this.checkTrialPurchase(trial,snap);
      }else if(existing)throw new ConflictException("Account already has a perpetual licence. Keep the paid purchase reference and contact support for reconciliation.");
      if(configured){
        const sub=await tx.accountSubscription.findUnique({where:{accountId:user.accountId}});
        if(sub && !["trial","expired","cancelled"].includes(sub.status))throw new ConflictException("Paid purchase requires subscription reconciliation. Do not pay again.");
        if(await tx.accountPricingOverride.findFirst({where:{accountId:user.accountId,active:true}})||await tx.privateOfferAssignment.findFirst({where:{accountId:user.accountId,status:{in:["assigned","active","redeemed"]}}}))throw new ConflictException("Paid purchase requires commercial arrangement reconciliation. Do not pay again.");
        if(await tx.subscriptionChangeOrder.findFirst({where:{accountId:user.accountId,status:{in:["checkout_initializing","payment_pending","paid","scheduled"]}}}))throw new ConflictException("Paid purchase requires subscription checkout reconciliation. Do not pay again.");
        if(await tx.syncRecord.findFirst({where:{accountId:user.accountId,isDeleted:false,tableName:{in:["students","teachers","assessments","assessmentEntries","attendance","scores"]}}}))throw new ConflictException("Paid purchase requires school record migration review. Do not pay again.");
      }
      const version=configured?String(snap.appVersion):String(process.env.ELEEVEON_DESKTOP_VERSION||"1.0.0");
      const major=plan.licensedMajorVersion??Number(version.split(".")[0]);
      if(!Number.isSafeInteger(major)||major<1)throw new ServiceUnavailableException("Desktop major version is not configured.");
      const licenseData={accountId:user.accountId,planId:plan.id,licenseKeyHash:this.crypt.hash(rawLicenseKey),licenseKeyPrefix:rawLicenseKey.slice(0,12),status:"active",purchasedVersion:version,entitledVersion:version,licensedMajorVersion:major,maxSchools:plan.maxSchools,maxBranches:plan.maxBranches,maxUsers:plan.maxUsers,maxStudents:plan.maxStudents,maxTeachers:plan.maxTeachers,deviceLimit:plan.deviceLimit,activationLimit:plan.activationLimit,syncPolicy:"platform_only",updatePolicy:plan.updatePolicy,requiresPeriodicValidation:false,validationIntervalDays:null,offlineGraceDays:null,currency:"GHS",listAmount:payment.amount,amountPaid:payment.amount,discountAmount:0,purchasedAt:paidAt,activatedAt:paidAt,acquisitionMode:"outright",agreementAmount:payment.amount,balanceRemaining:0,deploymentMode:"offline_local",licenseEdition:plan.deploymentMode,originalPurchaseAmount:payment.amount,ownershipCompletedAt:paidAt,ownershipStatus:"completed",createdByUserId:actor.id,metadata:{purchasePaymentId:payment.id,source:"verified_paystack_checkout",...(configured?{configuredOutright:snap as Prisma.InputJsonObject}:{}),...(trial?{convertedTrial:commercialMetadata(trial.metadata).configuredIndependentTrialV1 as Prisma.InputJsonObject}: {})}};
      // Upgrade in place: the trial's device/activation foreign keys and browser selector remain unchanged.
      const license=trial?await tx.perpetualLicense.update({where:{id:trial.id},data:licenseData}):await tx.perpetualLicense.create({data:licenseData});
      await tx.licenseVersionEntitlement.create({data:{accountId:user.accountId,licenseId:license.id,planId:plan.id,version,majorVersion:major,minimumAppVersion:plan.minimumAppVersion,maximumAppVersion:plan.maximumAppVersion,status:"active",metadata:{source:"verified_paystack_purchase",paymentId:payment.id}}});
      await tx.appPayment.update({where:{id:payment.id},data:{status:"paid",paidAt,perpetualLicenseId:license.id,providerReference:payment.id,metadata:{...(payment.metadata as any),encryptedLicenseKey,verifiedPaystackAmountKobo:value.amount,verifiedPaystackCurrency:value.currency}}});
      return {licenseId:license.id,created:true};
    },{timeout:15000});
    licenseId=outcome.licenseId;
    await this.entitlements.rebuild(user.accountId);
    return settlementOnly?{paymentId:id,licenseId,verified:true}:{...await this.status(actor,id),licenseId,verified:true};
  }

  private async conversionTrial(tx:Prisma.TransactionClient,accountId:string,expectedId?:string){
    const candidate=await tx.perpetualLicense.findFirst({where:{accountId,status:"pending",acquisitionMode:"trial",...(expectedId?{id:expectedId}:{})}});
    if(!candidate)throw new ConflictException("No convertible Independent trial. Contact support.");
    await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`eleeveon-license:${candidate.id}`}))`;
    const trial=await tx.perpetualLicense.findUnique({where:{id:candidate.id}});
    if(!trial||trial.accountId!==accountId||!independentTrialIdentity(trial)||trial.productCode!=="eleeveon_schools"||trial.currency!=="GHS"||trial.privateOfferId||trial.pricingOverrideId)throw new ConflictException("Trial is not eligible for conversion.");
    if(await tx.appPayment.findFirst({where:{perpetualLicenseId:trial.id}})||await tx.licensePurchaseAgreement.findFirst({where:{licenseId:trial.id}})||await tx.licenseVersionEntitlement.findFirst({where:{licenseId:trial.id}}))throw new ConflictException("Trial has existing commercial records; reconciliation required.");
    return trial;
  }
  private checkTrialPurchase(trial:PerpetualLicense,snapshot:Record<string,unknown>){
    if(snapshot.planId!==trial.planId||snapshot.edition!==trial.licenseEdition||snapshot.major!==trial.licensedMajorVersion)throw new ConflictException("Choose a purchase on the same trial package and edition.");
    // Offline records cannot be counted reliably on the server. Never shrink ANY trial allowance.
    const limits:[number|null,unknown][]=[[trial.maxStudents,snapshot.students],[trial.maxSchools,snapshot.maxSchools],[trial.maxBranches,snapshot.maxBranches],[trial.maxUsers,snapshot.maxUsers],[trial.maxTeachers,snapshot.maxTeachers],[trial.deviceLimit,snapshot.deviceLimit],[trial.activationLimit,snapshot.activationLimit]];
    for(const [before,after] of limits){
      if(after!==null&&(!Number.isSafeInteger(after)||Number(after)<1||before===null||Number(after)<before))throw new ConflictException("Purchase cannot reduce a trial allowance. Choose equal or greater capacity.");
    }
    if(trial.licenseEdition==="independent_essentials"&&(snapshot.deviceLimit!==1||(snapshot.activationLimit!==null&&snapshot.activationLimit!==1)))throw new ConflictException("Essentials device policy mismatch.");
  }

  private async flexLock(tx:Prisma.TransactionClient,accountId:string){
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${accountId}))::text AS "lockResult"`;
    await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`independent-purchase:${accountId}`}))`;
  }
  private async flexMigrationGuard(tx:Prisma.TransactionClient,accountId:string){
    const sub=await tx.accountSubscription.findUnique({where:{accountId}});
    if(sub&&!['trial','expired','cancelled'].includes(sub.status))throw new ConflictException('Existing subscription requires migration review.');
    if(await tx.subscriptionChangeOrder.findFirst({where:{accountId,status:{in:['quoted','checkout_initializing','payment_pending','paid','scheduled']}}})||await tx.accountPricingOverride.findFirst({where:{accountId,active:true}})||await tx.privateOfferAssignment.findFirst({where:{accountId,status:{in:['assigned','active','redeemed']}}}))throw new ConflictException('Resolve existing commercial arrangements first.');
    if(await tx.syncRecord.findFirst({where:{accountId,isDeleted:false,tableName:{in:['students','teachers','assessments','assessmentEntries','attendance','scores']}}}))throw new ConflictException('Existing school records require reviewed deployment migration.');
  }
  private flexPreflight(){
    const {key,callback}=this.checkoutConfiguration();
    const mode=key.startsWith('sk_live_')?'live':'test';
    if(configuredFlexMode()!==mode)throw new BadRequestException('Configured Flex checkout is disabled.');
    if((process.env.LICENSE_SIGNING_SECRET||'').trim().length<32)throw new ServiceUnavailableException('License signing secret is not configured.');
    const signer=createPrivateKey(process.env.ELEEVEON_OFFLINE_CERTIFICATE_PRIVATE_KEY_PEM!.replace(/\\n/g,'\n'));
    if(signer.asymmetricKeyType!=='ec'||signer.asymmetricKeyDetails?.namedCurve!=='prime256v1')throw new ServiceUnavailableException('Offline certificate must use a P-256 signing key.');
    return {key,callback,mode};
  }
  async startFlex(actor:AuthUser,configuration:unknown,acceptTrialTransition:unknown=false){
    const user=await this.owner(actor);if(process.env.PAYSTACK_MODE==="test"&&process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_CHECKOUT_MODE==="test"&&process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_TEST_ACCOUNT===user.accountId)throw new ConflictException("Use the dedicated renewable pilot checkout.");const {mode}=this.flexPreflight();
    const id=commercialMetadata(configuration).planId;
    if(typeof id!=='string'||!id||id.length>128)throw new BadRequestException('Invalid package identity.');
    const converted=await this.prisma.$transaction(async tx=>{
      await this.flexLock(tx,user.accountId);
      const existingCount=await tx.perpetualLicense.count({where:{accountId:user.accountId,status:{in:['active','pending','suspended']}}});
      let trial:PerpetualLicense|null=null;
      if(existingCount){
        if(existingCount!==1||mode!=='test'||process.env.PAYSTACK_MODE!=='test'||process.env.COMMERCIAL_INDEPENDENT_TRIAL_MODE!=='test'||acceptTrialTransition!==true)throw new ConflictException('Existing licence or agreement. Recover it before starting another purchase. Eligible trial owners must acknowledge the trial transition.');
        trial=await this.conversionTrial(tx,user.accountId);
      }
      if(await tx.appPayment.findFirst({where:{accountId:user.accountId,method:'independent_purchase',status:{in:['pending','requires_customer_action','paid']},perpetualLicenseId:null}}))throw new ConflictException('Recover existing Independent purchase first.');
      await this.flexMigrationGuard(tx,user.accountId);
      const plan=await tx.subscriptionPlan.findUnique({where:{id}});if(!plan)throw new NotFoundException('Package unavailable.');
      let q;try{q=quotePublishedCommercial(plan,configuration);}catch(e){throw new BadRequestException((e as Error).message);}
      if(!commercialFlexPayable(plan,q)||!q.flex)throw new BadRequestException('This configuration is not eligible for Flex.');
      const terms=q.flex, version='1.0.0',major=plan.licensedMajorVersion??1;
      if(major!==1||!versionWithinRange(version,plan.minimumAppVersion,plan.maximumAppVersion))throw new BadRequestException('Package is not licensed for current browser version.');
      const now=new Date(), schedule=flexSchedule(terms,now), agreementId=randomUUID(), raw=this.crypt.generateLicenseKey();
      const snapshot={purchasedFeaturesV1:capturePurchasedFeatures(plan),planId:plan.id,version:q.version,students:q.students,paystackMode:mode,edition:plan.deploymentMode,appVersion:version,major,minimumAppVersion:plan.minimumAppVersion,maximumAppVersion:plan.maximumAppVersion,repaymentPolicy:terms.repaymentPolicy??'through_grace'};
      if(trial)this.checkTrialPurchase(trial,{planId:plan.id,edition:plan.deploymentMode,major,students:q.students,maxSchools:plan.maxSchools,maxBranches:plan.maxBranches,maxUsers:plan.maxUsers,maxTeachers:plan.maxTeachers,deviceLimit:plan.deviceLimit,activationLimit:plan.activationLimit});
      // Preserve the trial ID, registered installations and associated school data. Never grant permanent rights at agreement creation.
      const licenseData={accountId:user.accountId,planId:plan.id,licenseKeyHash:this.crypt.hash(raw),licenseKeyPrefix:raw.slice(0,12),status:'pending',purchasedVersion:version,entitledVersion:version,licensedMajorVersion:major,maxSchools:plan.maxSchools,maxBranches:plan.maxBranches,maxUsers:plan.maxUsers,maxStudents:q.students,maxTeachers:plan.maxTeachers,deviceLimit:plan.deviceLimit,activationLimit:plan.activationLimit,syncPolicy:'platform_only',updatePolicy:plan.updatePolicy,requiresPeriodicValidation:false,currency:'GHS',listAmount:terms.agreementPrice,amountPaid:0,acquisitionMode:'installment',agreementAmount:terms.agreementPrice,balanceRemaining:terms.agreementPrice,deploymentMode:'offline_local',licenseEdition:plan.deploymentMode,originalPurchaseAmount:terms.cashPrice,ownershipStatus:'pending',createdByUserId:actor.id,metadata:{configuredFlex:snapshot,agreementId,...(trial?{convertedTrial:commercialMetadata(trial.metadata).configuredIndependentTrialV1 as Prisma.InputJsonObject}: {})}};
      const license=trial?await tx.perpetualLicense.update({where:{id:trial.id},data:licenseData}):await tx.perpetualLicense.create({data:licenseData});
      await tx.licensePurchaseAgreement.create({data:{id:agreementId,accountId:user.accountId,licenseId:license.id,purchaseMode:'installment',currency:'GHS',cashPrice:terms.cashPrice,agreementPrice:terms.agreementPrice,depositAmount:terms.depositAmount,amountPaid:0,balanceRemaining:terms.agreementPrice,installmentCount:terms.installments.length,installmentFrequency:terms.frequency,installmentAmount:terms.installments[0],nextPaymentDueAt:schedule[0].dueAt,graceDays:terms.graceDays,accessModeOnOverdue:'restricted',status:'pending',startedAt:now,createdByUserId:actor.id,updatedAt:now,metadata:{configuredFlex:snapshot,accessDuringRepayment:'not_enabled'}}});
      await tx.licenseInstallment.createMany({data:schedule.map(row=>({...row,id:randomUUID(),accountId:user.accountId,agreementId,updatedAt:now}))});
      return !!trial;
    });
    // The old trial snapshot must not be renewed as a trial after the agreement is committed.
    if(converted)await this.entitlements.rebuild(user.accountId);
    return this.flexStatus(actor);
  }
  async flexStatus(actor:AuthUser){
    const user=await this.owner(actor);
    const agreements=await this.prisma.licensePurchaseAgreement.findMany({where:{accountId:user.accountId},orderBy:{createdAt:'desc'},include:{PerpetualLicense:true,LicenseInstallment:{orderBy:{installmentNumber:'asc'}}}});
    const a=agreements.find(x=>!!commercialMetadata(x.metadata).configuredFlex);if(!a)return null;
    const l=a.PerpetualLicense;
    const pending=await this.prisma.appPayment.findFirst({where:{accountId:user.accountId,purchaseAgreementId:a.id,method:'independent_flex',provider:'paystack',status:{in:['pending','requires_customer_action']}},orderBy:{createdAt:'desc'}});
    const settled=await this.prisma.appPayment.findMany({where:{accountId:user.accountId,purchaseAgreementId:a.id,method:"independent_flex",provider:"paystack",status:"paid"},orderBy:{paidAt:"desc"},select:{id:true,amount:true,paidAt:true,receiptNumber:true}});
    const conditional=flexAccessTestEnabled() ? conditionalFlexWindow(l,a,await this.prisma.appPayment.findMany({where:{accountId:user.accountId,perpetualLicenseId:l.id}})) : null;
    return {repaymentPolicy:flexRepaymentPolicy(l.metadata,a.metadata),conditionalAccessEnabled:flexAccessTestEnabled(),conditionalAccessUntil:conditional?.expiresAt??null,conditionalPaymentDeadline:conditional?.paidThrough??null,conditionalLicenseId:conditional?l.id:null,lastPaidPaymentId:settled[0]?.id??null,payments:settled,agreementId:a.id,accountId:a.accountId,status:a.status,licenseStatus:l.status,licenseId:l.status==='active'&&a.status==='completed'&&a.balanceRemaining===0?l.id:null,currency:a.currency,cashPrice:a.cashPrice,agreementPrice:a.agreementPrice,depositAmount:a.depositAmount,amountPaid:a.amountPaid,balanceRemaining:a.balanceRemaining,studentCapacity:l.maxStudents,frequency:a.installmentFrequency,graceDays:a.graceDays,nextPaymentDueAt:a.nextPaymentDueAt,installments:a.LicenseInstallment.map(r=>({number:r.installmentNumber,amountDue:r.amountDue,amountPaid:r.amountPaid,dueAt:r.dueAt,graceEndsAt:r.graceEndsAt,status:flexDueState(r,new Date())})),pendingPayment:pending?{id:pending.id,amount:pending.amount,status:pending.status,authorizationUrl:pending.authorizationUrl}:null,accessDuringRepayment:!!conditional};
  }
  async payFlex(actor:AuthUser,agreementId:string,kind:unknown,payerEmail:string){
    const user=await this.owner(actor);const {key,callback,mode}=this.flexPreflight();
    if(kind!=='next'&&kind!=='settle')throw new BadRequestException('Choose next installment or full settlement.');
    if(typeof payerEmail!=='string'||payerEmail.length>254||!/^\S+@\S+\.\S+$/.test(payerEmail.trim()))throw new BadRequestException('Valid payer email required.');
    const payment=await this.prisma.$transaction(async tx=>{
      await this.flexLock(tx,user.accountId);
      const a=await tx.licensePurchaseAgreement.findFirst({where:{id:agreementId,accountId:user.accountId},include:{PerpetualLicense:true,LicenseInstallment:{orderBy:{installmentNumber:'asc'}}}});
      if(!a)throw new NotFoundException('Agreement not found.');
      const snap=commercialMetadata(commercialMetadata(a.metadata).configuredFlex);
      if(snap.paystackMode!==mode||!['pending','active'].includes(a.status)||a.PerpetualLicense.status!=='pending'||a.PerpetualLicense.revokedAt||a.PerpetualLicense.suspendedAt)throw new ConflictException('Agreement is not payable in this environment.');
      await this.flexMigrationGuard(tx,user.accountId);
      if(await tx.appPayment.findFirst({where:{accountId:user.accountId,purchaseAgreementId:a.id,method:'independent_flex',status:{in:['pending','requires_customer_action']}}}))throw new ConflictException('Recover the existing payment before paying again.');
      const balance=flexBalance(a.LicenseInstallment,a.agreementPrice,a.amountPaid);
      if(balance!==a.balanceRemaining||balance!==a.PerpetualLicense.balanceRemaining||a.amountPaid!==a.PerpetualLicense.amountPaid||balance<=0)throw new ConflictException('Agreement requires reconciliation.');
      const next=a.LicenseInstallment.find(r=>r.amountPaid<r.amountDue)!;
      const amount=kind==='settle'?balance:next.amountDue-next.amountPaid;
      return tx.appPayment.create({data:{accountId:user.accountId,perpetualLicenseId:a.licenseId,purchaseAgreementId:a.id,licenseInstallmentId:kind==='next'?next.id:null,amount,currency:'GHS',method:'independent_flex',provider:'paystack',status:'pending',payerEmail:payerEmail.trim().toLowerCase(),metadata:{configuredFlex:true,mode,kind,expectedPaid:a.amountPaid}}});
    });
    // Ambiguous provider errors keep the same durable reference. Never start a replacement charge.
    let response:Response;try{response=await fetch('https://api.paystack.co/transaction/initialize',{method:'POST',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},body:JSON.stringify({email:payment.payerEmail,amount:payment.amount*100,currency:'GHS',reference:payment.id,callback_url:`${callback}/commercial/flex?paymentId=${encodeURIComponent(payment.id)}`,metadata:{accountId:user.accountId,agreementId,paymentId:payment.id,purchaseType:'independent_flex',mode}})});}catch{throw new ServiceUnavailableException(`Checkout interrupted. Recover payment ${payment.id} before retrying.`);}
    const result:any=await response.json();const url=String(result?.data?.authorization_url||'');let safe=false;try{const u=new URL(url);safe=u.protocol==='https:'&&u.hostname==='checkout.paystack.com'&&!u.username&&!u.password&&!u.port;}catch{}
    if(!response.ok||result?.status!==true||result?.data?.reference!==payment.id||!safe)throw new ServiceUnavailableException(`Checkout not confirmed. Recover payment ${payment.id} before retrying.`);
    await this.prisma.appPayment.updateMany({where:{id:payment.id,accountId:user.accountId,status:'pending'},data:{status:'requires_customer_action',providerReference:payment.id,authorizationUrl:url,accessCode:result.data.access_code}});
    return {paymentId:payment.id,authorizationUrl:url,amount:payment.amount};
  }
  async verifyFlex(actor:AuthUser,id:string,settlementOnly=false){
    const user=await this.owner(actor), key=this.paystackKey(),mode=key.startsWith('sk_live_')?'live':'test';
    const payment=await this.prisma.appPayment.findFirst({where:{id,accountId:user.accountId,method:'independent_flex',provider:'paystack'}});
    if(!payment||!payment.purchaseAgreementId||!payment.perpetualLicenseId)throw new NotFoundException('Flex payment not found.');
    const meta=commercialMetadata(payment.metadata);if(meta.mode!==mode||meta.configuredFlex!==true)throw new ConflictException('Payment environment mismatch.');
    await this.assertRecoveryReference(this.prisma,payment);
    if(payment.status==='paid'){this.assertRecordedReceipt(payment);await this.entitlements.rebuild(user.accountId);return settlementOnly?{paymentId:id,verified:true}:this.flexStatus(actor);}
    this.assertRecoverableStatus(payment);
    const res=await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(id)}`,{headers:{Authorization:`Bearer ${key}`}});const result:any=await res.json();
    if(!res.ok||result?.status!==true)throw new ServiceUnavailableException('Payment verification unavailable. Recover later; do not pay again.');
    if(result.data?.status!=='success')throw new ConflictException('Payment not confirmed. Recover the same reference or contact support.');
    let paidAt:Date;try{paidAt=verifyFlexProof(result.data,payment,mode);}catch(e){throw new ConflictException((e as Error).message);}
    const agreementId=payment.purchaseAgreementId,licenseId=payment.perpetualLicenseId;
    await this.prisma.$transaction(async tx=>{
      await this.flexLock(tx,user.accountId);
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`eleeveon-license:${licenseId}`}))`;
      const p=await tx.appPayment.findUnique({where:{id}});
      if(!p||p.accountId!==user.accountId||p.purchaseAgreementId!==agreementId||p.perpetualLicenseId!==licenseId||p.amount!==payment.amount||p.currency!==payment.currency||p.method!=='independent_flex'||p.provider!=='paystack')throw new ConflictException('Payment changed during settlement.');
      await this.assertRecoveryReference(tx,p);
      if(p.status==='paid'){this.assertRecordedReceipt(p);return;}
      if(!['pending','requires_customer_action'].includes(p.status)||p.licenseInstallmentId!==payment.licenseInstallmentId||JSON.stringify(p.metadata)!==JSON.stringify(payment.metadata)||commercialMetadata(p.metadata).mode!==mode||commercialMetadata(p.metadata).expectedPaid!==meta.expectedPaid||commercialMetadata(p.metadata).configuredFlex!==true)throw new ConflictException('Payment requires reconciliation.');
      const a=await tx.licensePurchaseAgreement.findFirst({where:{id:agreementId,accountId:user.accountId},include:{PerpetualLicense:true,LicenseInstallment:{orderBy:{installmentNumber:'asc'}}}});
      if(!a||a.licenseId!==licenseId||!['pending','active'].includes(a.status)||a.PerpetualLicense.status!=='pending'||a.PerpetualLicense.revokedAt||a.PerpetualLicense.suspendedAt||a.amountPaid!==meta.expectedPaid||a.amountPaid!==a.PerpetualLicense.amountPaid||a.balanceRemaining!==a.PerpetualLicense.balanceRemaining||a.balanceRemaining!==a.agreementPrice-a.amountPaid)throw new ConflictException('Agreement changed during settlement. Keep the paid reference.');
      const snapshot=commercialMetadata(commercialMetadata(a.metadata).configuredFlex);if(snapshot.paystackMode!==mode)throw new ConflictException('Agreement environment mismatch.');
      await this.flexMigrationGuard(tx,user.accountId);
      const ledger=flexAllocate(a.LicenseInstallment,a.agreementPrice,a.amountPaid,p.amount),complete=ledger.balanceRemaining===0;
      for(const row of ledger.rows){const old=a.LicenseInstallment.find(r=>r.id===row.id)!;if(row.amountPaid!==old.amountPaid)await tx.licenseInstallment.update({where:{id:row.id},data:{amountPaid:row.amountPaid,status:row.status,paidAt:row.status==='paid'?paidAt:null,updatedAt:new Date()}});}
      await tx.licensePurchaseAgreement.update({where:{id:a.id},data:{amountPaid:ledger.amountPaid,balanceRemaining:ledger.balanceRemaining,installmentsPaid:ledger.installmentsPaid,nextPaymentDueAt:ledger.nextPaymentDueAt,status:complete?'completed':'active',completedAt:complete?paidAt:null,updatedAt:new Date()}});
      await tx.perpetualLicense.update({where:{id:licenseId},data:{amountPaid:ledger.amountPaid,balanceRemaining:ledger.balanceRemaining,ownershipStatus:complete?'completed':'pending',status:complete?'active':'pending',...(complete?{purchasedAt:paidAt,activatedAt:paidAt,ownershipCompletedAt:paidAt}:{})}});
      if(complete)await tx.licenseVersionEntitlement.create({data:{accountId:user.accountId,licenseId,planId:a.PerpetualLicense.planId,version:a.PerpetualLicense.entitledVersion,majorVersion:a.PerpetualLicense.licensedMajorVersion,minimumAppVersion:typeof snapshot.minimumAppVersion==='string'?snapshot.minimumAppVersion:null,maximumAppVersion:typeof snapshot.maximumAppVersion==='string'?snapshot.maximumAppVersion:null,status:'active',metadata:{source:'verified_flex_settlement',agreementId}}});
      await tx.appPayment.update({where:{id},data:{status:'paid',paidAt,providerReference:id,receiptNumber:`FLEX-${id}`,metadata:{...commercialMetadata(p.metadata),verifiedPaystackAmountKobo:result.data.amount,verifiedPaystackCurrency:result.data.currency} as Prisma.InputJsonObject}});
    });
    await this.entitlements.rebuild(user.accountId);return settlementOnly?{paymentId:id,verified:true}:this.flexStatus(actor);
  }
}
