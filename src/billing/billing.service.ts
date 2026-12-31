import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";

import * as crypto from "crypto";

import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { trialRegistrationEligible } from "./commercial-trial";
import { parseStudentPricing, calculateStudentQuote } from "./student-pricing";
import { COMMERCIAL_RULES_KEY, validateCommercialMetadata, validateCommercialRules, previewCommercialRule, PUBLISHED_COMMERCIAL_KEY, stripPublishedCommercial, commercialMetadata, buildCommercialPublication, publicCommercialEntry, quotePublishedCommercial, commercialSubscriptionPayable, commercialOutrightPayable, configuredOutrightMode, commercialFlexPayable, configuredFlexMode, commercialOrderSnapshot, commercialPeriodEnd, readCommercialPublication, capturePurchasedFeatures, matchesPurchasedFeatures, hasFeatureBoundPublication } from "./commercial-rules";

import { AuthUser } from "../common/auth-user";

import { assertSameAccountOrDeveloper } from "../common/scope";

import { isDeveloper } from "../common/roles";

import {
  CreateInvoiceDto,
  CreatePaymentDto,
  CreatePlanDto,
  CreateSubscriptionDto,
  UpdateInvoiceDto,
  UpdatePaymentDto,
  UpdatePlanDto,
  UpdateSubscriptionDto,
} from "./dto/billing.dto";

import { PaymentProviderService } from "./payment-providers/payment-provider.service";
import { SubscriptionChangeService } from "./subscription-change.service";
import type { CreateSubscriptionQuoteDto } from "./dto/subscription-quote.dto";
import type { PaySubscriptionChangeDto } from "./dto/subscription-change.dto";

type PaymentMethod =
  | "momo"
  | "card"
  | "bank"
  | "cash"
  | "manual";

type PaystackMode = "test" | "live";

type BillingCycle = "monthly" | "termly" | "yearly";

@Injectable()
export class BillingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly paymentProviderService: PaymentProviderService,
    private readonly subscriptionChanges: SubscriptionChangeService
  ) {}

  // =====================================================
  // ENV / PAYSTACK HELPERS
  // =====================================================

  private getPaystackMode(): PaystackMode {
    const raw =
      process.env.PAYSTACK_MODE ||
      (process.env.NODE_ENV === "production"
        ? "live"
        : "test");

    return raw === "live" ? "live" : "test";
  }

  private getPaystackSecretKey() {
    const mode = this.getPaystackMode();

    const secret =
      mode === "live"
        ? process.env.PAYSTACK_LIVE_SECRET_KEY ||
          process.env.PAYSTACK_SECRET_KEY ||
          ""
        : process.env.PAYSTACK_TEST_SECRET_KEY ||
          process.env.PAYSTACK_SECRET_KEY ||
          "";

    const cleaned = secret.trim();

    if (!cleaned) {
      throw new BadRequestException(
        `Paystack ${mode} secret key is missing.`
      );
    }

    if (mode === "live" && !cleaned.startsWith("sk_live_")) {
      throw new BadRequestException(
        "Invalid Paystack live secret key. Expected sk_live_ key."
      );
    }

    if (mode === "test" && !cleaned.startsWith("sk_test_")) {
      throw new BadRequestException(
        "Invalid Paystack test secret key. Expected sk_test_ key."
      );
    }

    return cleaned;
  }

  private getPaystackCallbackUrl() {
    const mode = this.getPaystackMode();

    return (
      mode === "live"
        ? process.env.PAYSTACK_LIVE_CALLBACK_URL ||
          process.env.PAYSTACK_CALLBACK_URL ||
          ""
        : process.env.PAYSTACK_TEST_CALLBACK_URL ||
          process.env.PAYSTACK_CALLBACK_URL ||
          ""
    ).trim();
  }

  private verifyPaystackSignature(signature: string, rawBody: Buffer | undefined) {
    if (typeof signature !== "string" || !/^[a-fA-F0-9]{128}$/.test(signature) || !Buffer.isBuffer(rawBody)) {
      throw new BadRequestException("Missing or invalid Paystack webhook signature or raw body.");
    }
    const expected = crypto.createHmac("sha512", this.getPaystackSecretKey()).update(rawBody).digest();
    if (!crypto.timingSafeEqual(expected, Buffer.from(signature, "hex"))) {
      throw new BadRequestException("Invalid Paystack webhook signature.");
    }
  }

  /** Do not treat a pending provider response, or a signed event alone, as settlement. */
  private assertMatchingPaystackResult(
    payment: { id: string; accountId: string; invoiceId: string | null; provider: string | null; providerReference: string | null; amount: number; currency: string },
    reference: string,
    result: { status: string; providerReference?: string; raw?: any },
  ) {
    const details = result.raw?.data;
    const metadata = details?.metadata;
    if (payment.provider !== "paystack" || payment.providerReference !== reference ||
        result.providerReference !== reference || details?.reference !== reference ||
        !Number.isSafeInteger(payment.amount) || payment.amount <= 0 ||
        Number(details?.amount) !== payment.amount * 100 || details?.currency !== payment.currency ||
        !metadata || typeof metadata !== "object" || Array.isArray(metadata) ||
        metadata.accountId !== payment.accountId || metadata.paymentId !== payment.id ||
        (metadata.invoiceId ?? null) !== payment.invoiceId || metadata.mode !== this.getPaystackMode()) {
      throw new BadRequestException("Paystack payment does not match the original account, invoice, amount or environment. Reconcile the existing payment; do not pay again.");
    }
    if (result.status === "paid" && details.status !== "success") {
      throw new BadRequestException("Paystack has not confirmed successful settlement.");
    }
    return details;
  }

  // =====================================================
  // GENERAL HELPERS
  // =====================================================

  private developerOnly(actor: AuthUser) {
    if (!isDeveloper(actor.role)) {
      throw new ForbiddenException(
        "Only developer can manage platform billing setup."
      );
    }
  }

  private isUniqueConstraintError(error: unknown): boolean {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "P2002"
    );
  }

  private normalizePaymentMethod(method?: string): PaymentMethod {
    const allowed: PaymentMethod[] = [
      "momo",
      "card",
      "bank",
      "cash",
      "manual",
    ];

    if (!method) return "manual";

    if (!allowed.includes(method as PaymentMethod)) {
      throw new BadRequestException(
        "Invalid payment method."
      );
    }

    return method as PaymentMethod;
  }

  private normalizeProvider(provider?: string, method?: PaymentMethod) {
    if (provider === "paystack") return "paystack";

    if (
      method === "momo" ||
      method === "card" ||
      method === "bank"
    ) {
      return "paystack";
    }

    return "manual";
  }

  private normalizeBillingCycle(value?: string): BillingCycle {
    if (value === "termly") return "termly";
    if (value === "yearly") return "yearly";
    return "monthly";
  }

  /**
   * Adds calendar months without allowing dates such as 31 January to roll
   * into March. The result is clamped to the final valid day of the target
   * month.
   */
  private addCalendarMonths(source: Date, months: number) {
    const result = new Date(source);
    const originalDay = result.getDate();

    result.setDate(1);
    result.setMonth(result.getMonth() + months);

    const lastDayOfTargetMonth = new Date(
      result.getFullYear(),
      result.getMonth() + 1,
      0
    ).getDate();

    result.setDate(Math.min(originalDay, lastDayOfTargetMonth));
    return result;
  }

  private calculateSubscriptionPeriod(
    billingCycle: BillingCycle,
    startAt: Date = new Date()
  ) {
    const currentPeriodStart = new Date(startAt);

    const currentPeriodEnd =
      billingCycle === "yearly"
        ? this.addCalendarMonths(currentPeriodStart, 12)
        : billingCycle === "termly"
          ? this.addCalendarMonths(currentPeriodStart, 4)
          : this.addCalendarMonths(currentPeriodStart, 1);

    return {
      currentPeriodStart,
      currentPeriodEnd,
      nextBillingDate: new Date(currentPeriodEnd),
    };
  }

  private subscriptionAmount(
    plan: {
      priceMonthly: number;
      priceTermly?: number | null;
      priceYearly: number;
    },
    billingCycle: BillingCycle
  ) {
    if (billingCycle === "yearly") {
      return Number(plan.priceYearly || 0);
    }

    if (billingCycle === "termly") {
      const configured = Number(plan.priceTermly || 0);
      return configured > 0
        ? configured
        : Number(plan.priceMonthly || 0) * 4;
    }

    return Number(plan.priceMonthly || 0);
  }

  /**
   * Normalizes plan prices before they are passed to Prisma.
   */
  private normalizePlanPrices(input: {
    priceMonthly?: number | null;
    priceTermly?: number | null;
    priceYearly?: number | null;
  }) {
    const normalize = (value: number | null | undefined) => {
      const parsed = Number(value ?? 0);

      if (!Number.isFinite(parsed)) {
        throw new BadRequestException(
          "Subscription plan prices must be valid numbers."
        );
      }

      return Math.max(0, Math.round(parsed));
    };

    return {
      ...(input.priceMonthly !== undefined
        ? { priceMonthly: normalize(input.priceMonthly) }
        : {}),
      ...(input.priceTermly !== undefined
        ? { priceTermly: normalize(input.priceTermly) }
        : {}),
      ...(input.priceYearly !== undefined
        ? { priceYearly: normalize(input.priceYearly) }
        : {}),
    };
  }

  private async createBillingEvent(data: {
    accountId: string;
    type: string;
    message: string;
    metadata?: any;
  }) {
    return this.prisma.billingEvent.create({
      data: {
        accountId: data.accountId,
        type: data.type,
        message: data.message,
        metadata: data.metadata || {},
      },
    });
  }

  private async activateSubscriptionFromPayment(paymentId: string) {
    const payment = await this.prisma.appPayment.findUnique({
      where: { id: paymentId },
      include: {
        invoice: true,
        subscription: true,
        changeOrder: true,
      },
    });

    if (!payment) {
      throw new NotFoundException("Payment not found.");
    }

    if (payment.method === "independent_subscription" || commercialMetadata(payment.subscription?.metadata).configuredIndependentSubscriptionV1) throw new BadRequestException("Use dedicated renewable subscription settlement.");

    if (payment.changeOrder) {
      await this.prisma.appPayment.update({
        where: { id: payment.id },
        data: { status: "paid", paidAt: payment.paidAt || new Date() },
      });
      if (payment.invoiceId) {
        await this.prisma.invoice.update({
          where: { id: payment.invoiceId },
          data: {
            status: "paid",
            paidAt: payment.paidAt || new Date(),
            amountPaid: payment.amount,
            balance: 0,
          },
        });
      }
      return this.subscriptionChanges.applyPaidChangeOrder(
        payment.changeOrder.id,
      );
    }

    if (!payment.invoiceId || !payment.subscriptionId) {
      return payment;
    }

    await this.prisma.invoice.update({
      where: { id: payment.invoiceId },
      data: {
        status: "paid",
        paidAt: payment.paidAt || new Date(),
      },
    });
    if(commercialMetadata(payment.subscription?.metadata).commercialSubscriptionVersion) {
      throw new BadRequestException("Legacy payment requires review; configured subscription must not be replaced. Do not pay again.");
    }

    const activationDate = payment.paidAt || new Date();
    const billingCycle = this.normalizeBillingCycle(
      payment.subscription?.billingCycle
    );
    const period = this.calculateSubscriptionPeriod(
      billingCycle,
      activationDate
    );

    await this.prisma.accountSubscription.update({
      where: { id: payment.subscriptionId },
      data: {
        status: "active",
        billingCycle,
        currentPeriodStart: period.currentPeriodStart,
        currentPeriodEnd: period.currentPeriodEnd,
        nextBillingDate: period.nextBillingDate,
        cancelledAt: null,
        cancelReason: null,
      },
    });

    await this.createBillingEvent({
      accountId: payment.accountId,
      type: "payment_received",
      message: `Payment received: ${payment.currency} ${payment.amount}`,
      metadata: {
        paymentId: payment.id,
        invoiceId: payment.invoiceId,
        subscriptionId: payment.subscriptionId,
        method: payment.method,
        provider: payment.provider,
        providerReference: payment.providerReference,
        receiptNumber: payment.receiptNumber,
        billingCycle,
        currentPeriodStart: period.currentPeriodStart,
        currentPeriodEnd: period.currentPeriodEnd,
        nextBillingDate: period.nextBillingDate,
        paystackMode: this.getPaystackMode(),
      },
    });

    return this.prisma.appPayment.findUnique({
      where: { id: paymentId },
      include: {
        invoice: true,
        subscription: {
          include: {
            plan: true,
          },
        },
      },
    });
  }

  private async markPaymentPaid(
    paymentId: string,
    data?: {
      providerReference?: string;
      receiptNumber?: string;
      paidAt?: string | Date | null;
      note?: string;
      raw?: any;
    },
  ) {
    const existing = await this.prisma.appPayment.findUnique({ where: { id: paymentId } });
    if (!existing) throw new NotFoundException("Payment not found.");

    // Validate settlement even on duplicate webhook and callback deliveries.
    if((["independent_purchase","independent_flex","independent_upgrade","independent_subscription"].includes(existing.method??"")))throw new BadRequestException("Use Independent purchase verification.");
    const studentVerified = await this.verifyStudentPaymentSettlement(existing.id);
    if(studentVerified && data?.providerReference && data.providerReference!==existing.providerReference)throw new BadRequestException("Settlement reference mismatch.");
    const verifiedAt = new Date();
    const paidAt = data?.paidAt ? new Date(data.paidAt) : verifiedAt;
    if (!Number.isFinite(paidAt.getTime())) throw new BadRequestException("Invalid settlement time.");
    const metadata = existing.metadata && typeof existing.metadata === "object" && !Array.isArray(existing.metadata)
      ? existing.metadata as Record<string, any> : {};
    const nextMetadata = studentVerified
      ? {
          ...metadata,
          verifiedSettlement: {
            provider: "paystack",
            reference: existing.providerReference,
            amount: existing.amount,
            currency: existing.currency,
            verifiedAt: verifiedAt.toISOString(),
          },
        }
      : metadata;

    // The status transition is CAS, not read-then-write. Two callbacks cannot
    // both perform first-time settlement side effects.
    const claimed = await this.prisma.appPayment.updateMany({
      where: { id: paymentId, status: { not: "paid" } },
      data: {
        status: "paid",
        providerReference: data?.providerReference || existing.providerReference,
        receiptNumber: data?.receiptNumber || existing.receiptNumber || `RCT-${paymentId}`,
        paidAt,
        note: data?.note || existing.note,
        ...(studentVerified ? { metadata: nextMetadata as Prisma.InputJsonValue } : {}),
      },
    });

    // A previous callback may have marked paid but crashed before applying the
    // subscription. Retry the idempotent activation in that case.
    const current = await this.prisma.appPayment.findUnique({ where: { id: paymentId } });
    if (!current || current.status !== "paid") {
      throw new BadRequestException("Payment could not be marked paid.");
    }
    if (!claimed.count && studentVerified) {
      const proof = current.metadata && typeof current.metadata === "object" && !Array.isArray(current.metadata)
        ? (current.metadata as Record<string, any>).verifiedSettlement : null;
      if (proof?.reference !== current.providerReference || proof?.amount !== current.amount ||
          proof?.currency !== current.currency) {
        // A previous state may have been confirmed but lacked the proof because
        // it was written by an older version. Restore only after verification.
        await this.prisma.appPayment.updateMany({
          where: { id: paymentId, status: "paid" },
          data: { metadata: nextMetadata as Prisma.InputJsonValue },
        });
      }
    }
    return this.activateSubscriptionFromPayment(paymentId);
  }

  private async markPaymentFailed(
    paymentId: string,
    data?: { providerReference?: string; note?: string },
  ) {
    const existing = await this.prisma.appPayment.findUnique({ where: { id: paymentId } });
    if (!existing) throw new NotFoundException("Payment not found.");
    if((["independent_purchase","independent_flex","independent_upgrade","independent_subscription"].includes(existing.method??"")))throw new BadRequestException("Use Independent purchase verification.");
    // Race-safe: a delayed failed webhook cannot overwrite a settled payment.
    await this.prisma.appPayment.updateMany({
      where: { id: paymentId, status: { not: "paid" } },
      data: {
        status: "failed",
        providerReference: data?.providerReference || existing.providerReference,
        note: data?.note || existing.note || "Payment failed.",
      },
    });
    return this.prisma.appPayment.findUnique({ where: { id: paymentId } });
  }

  // =====================================================
  // DASHBOARD
  // =====================================================

  async dashboard(actor: AuthUser) {
    if (isDeveloper(actor.role)) {
      const [
        accounts,
        subscriptions,
        invoices,
        payments,
        plans,
      ] = await Promise.all([
        this.prisma.account.count(),
        this.prisma.accountSubscription.count(),
        this.prisma.invoice.findMany({
          orderBy: { createdAt: "desc" },
          take: 20,
          include: { account: true },
        }),
        this.prisma.appPayment.findMany({
          orderBy: { createdAt: "desc" },
          take: 20,
          include: { account: true },
        }),
        this.prisma.subscriptionPlan.findMany({
          orderBy: { priceMonthly: "asc" },
        }),
      ]);

      return {
        scope: "platform",
        accounts,
        subscriptions,
        invoices,
        payments,
        plans,
        paystackMode: this.getPaystackMode(),
      };
    }

    const account = await this.prisma.account.findUnique({
      where: { id: actor.accountId },
      include: {
        subscription: { include: { plan: true } },
        invoices: { orderBy: { createdAt: "desc" } },
        payments: { orderBy: { createdAt: "desc" } },
      },
    });

    return {
      scope: "account",
      account,
    };
  }

  // =====================================================
  // PLANS
  // =====================================================

  private isPublicPlan(plan: { active: boolean; licenseModel: string; deploymentMode: string; metadata: unknown; availableAcquisitionModes: unknown }) {
    const metadata = plan.metadata && typeof plan.metadata === "object" && !Array.isArray(plan.metadata) ? plan.metadata as Record<string, any> : {};
    const modes = Array.isArray(plan.availableAcquisitionModes) ? plan.availableAcquisitionModes : [];
    return plan.active && metadata.visibility !== "private" && metadata.publicVisible !== false
      && plan.licenseModel !== "complimentary" && plan.deploymentMode !== "private_hosted"
      && (modes.length === 0 || modes.some((mode: string) => ["self_service", "trial", "outright", "installments"].includes(mode)));
  }

  async listPlans(includeInactive = false) {
    const plans = await this.prisma.subscriptionPlan.findMany({
      where: includeInactive ? {} : { active: true },
      orderBy: [{ priceMonthly: "asc" }, { name: "asc" }],
    });
    return includeInactive ? plans : plans.filter(plan => this.isPublicPlan(plan)).map(plan => {
      if (!plan.metadata || typeof plan.metadata !== "object" || Array.isArray(plan.metadata)) return plan;
      const { [COMMERCIAL_RULES_KEY]: _draftRules, [PUBLISHED_COMMERCIAL_KEY]: _publishedRules, publicCommercialConfigured: _untrustedMarker, ...metadata } = commercialMetadata(plan.metadata);
      return { ...plan, metadata: { ...metadata, ...((publicCommercialEntry(plan)||hasFeatureBoundPublication(plan)) ? {publicCommercialConfigured: true} : {}) } };
    });
  }

  async managePlans(actor: AuthUser, includeInactive: boolean) {
    this.developerOnly(actor);
    const plans = await this.listPlans(true);
    return includeInactive ? plans : plans.filter(plan => plan.active);
  }

  previewDraftCommercialRules(actor: AuthUser, body: unknown) {
    this.developerOnly(actor);
    try {
      if (!body || typeof body !== "object" || Array.isArray(body)) throw Error("Invalid preview request.");
      const { context, rules, selection } = body as Record<string, any>;
      if (!context || typeof context !== "object" || Array.isArray(context)) throw Error("Package context required.");
      if (context.maxStudents !== null && (!Number.isSafeInteger(context.maxStudents) || context.maxStudents < 1 || context.maxStudents > 1000000)) throw Error("Invalid package student limit.");
      return previewCommercialRule(validateCommercialRules(rules, context), selection);
    } catch (error) { throw new BadRequestException((error as Error).message); }
  }

  async publicCommercialCatalogue() {
    const plans = await this.prisma.subscriptionPlan.findMany({where:{active:true},orderBy:[{name:"asc"},{id:"asc"}]});
    return {plans:plans.map(plan => publicCommercialEntry(plan)).filter(entry => entry !== null), checkoutEnabled:false};
  }

  async publicCommercialQuote(body: unknown) {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new BadRequestException("Invalid quotation request.");
    const id=(body as Record<string,unknown>).planId;
    if(typeof id!=="string" || !id.trim() || id.length>128) throw new BadRequestException("Invalid package identity.");
    const plan=await this.prisma.subscriptionPlan.findUnique({where:{id}});
    if(!plan || !publicCommercialEntry(plan)) throw new NotFoundException("Public configuration not found.");
    try { const q=quotePublishedCommercial(plan,body); return {...q,trialRegistrationEnabled:trialRegistrationEligible(plan,q),checkoutEnabled:(this.commercialCheckoutEnabled() && commercialSubscriptionPayable(plan,q)) || (!!configuredOutrightMode() && commercialOutrightPayable(plan,q)) || (!!configuredFlexMode() && commercialFlexPayable(plan,q))}; } catch(error) { throw new BadRequestException((error as Error).message); }
  }

  private commercialCheckoutEnabled() {
    const mode=(process.env.COMMERCIAL_SUBSCRIPTION_CHECKOUT_MODE || "off").trim().toLowerCase();
    if(!["test","live"].includes(mode)||mode!==this.getPaystackMode())return false;
    try{this.getPaystackSecretKey();const url=new URL(this.getPaystackCallbackUrl());return url.protocol==="https:"&&!url.username&&!url.password;}catch{return false;}
  }

  private async assertCommercialOwner(actor: AuthUser) {
    if (!actor?.accountId || !actor.id) throw new ForbiddenException("Sign in to your Owner account.");
    const membership=await this.prisma.userMembership.findFirst({where:{accountId:actor.accountId,userId:actor.id,active:true,status:"active",role:{in:["owner","super_admin","school_owner","account_owner"]},user:{active:true}}});
    if(!membership)throw new ForbiddenException("Only an active account Owner can purchase a subscription.");
  }

  private async hasConfiguredBilling(accountId:string) {
    const sub=await this.prisma.accountSubscription.findUnique({where:{accountId},select:{metadata:true}});
    if(commercialMetadata(sub?.metadata).commercialSubscriptionVersion || commercialMetadata(sub?.metadata).configuredIndependentSubscriptionV1)return true;
    const orders=await this.prisma.subscriptionChangeOrder.findMany({where:{accountId,status:{in:["quoted","checkout_initializing","payment_pending","paid","scheduled"]}},select:{calculation:true,quoteExpiresAt:true,status:true}});
    return orders.some(o=>commercialOrderSnapshot(o.calculation)&&(o.status!=="quoted"||o.quoteExpiresAt>new Date()));
  }

  private async assertLegacyBillingWrite(actor:AuthUser,accountId:string,links?:{subscriptionId?:string|null;invoiceId?:string|null;perpetualLicenseId?:string|null;method?:string;purchaseAgreementId?:string|null;licenseInstallmentId?:string|null}) {
    assertSameAccountOrDeveloper(actor,accountId);
    if(links?.purchaseAgreementId||links?.licenseInstallmentId)throw new BadRequestException("Use Flex payment recovery.");
    if((["independent_purchase","independent_flex","independent_upgrade","independent_subscription"].includes(links?.method??"")))throw new BadRequestException("Use Independent purchase recovery for this payment.");
    if(await this.hasConfiguredBilling(accountId))throw new BadRequestException("Use configured checkout recovery or Developer subscription management for this account.");
    if(links?.subscriptionId){const sub=await this.prisma.accountSubscription.findUnique({where:{id:links.subscriptionId}});if(!sub||sub.accountId!==accountId)throw new ForbiddenException("Subscription account mismatch.");}
    if(links?.invoiceId){const invoice=await this.prisma.invoice.findUnique({where:{id:links.invoiceId}});if(!invoice||invoice.accountId!==accountId)throw new ForbiddenException("Invoice account mismatch.");if(commercialMetadata(invoice.metadata).selfServiceUpgradeV1===true||invoice.purchaseAgreementId||invoice.licenseInstallmentId||await this.prisma.subscriptionChangeOrder.findFirst({where:{invoiceId:invoice.id}}))throw new BadRequestException("Quotation invoices are managed by checkout.");}
    if(links?.perpetualLicenseId){const licence=await this.prisma.perpetualLicense.findUnique({where:{id:links.perpetualLicenseId}});if(!licence||licence.accountId!==accountId)throw new ForbiddenException("License account mismatch.");if((commercialMetadata(licence.metadata).configuredOutright||commercialMetadata(licence.metadata).configuredFlex))throw new BadRequestException("Configured license payments are managed by verified checkout.");}
  }

  async createCommercialSubscription(actor:AuthUser,body:unknown) {
    await this.assertCommercialOwner(actor);
    if(process.env.PAYSTACK_MODE==="test"&&process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_CHECKOUT_MODE==="test"&&process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_TEST_ACCOUNT===actor.accountId)throw new BadRequestException("Use the dedicated renewable pilot checkout.");
    if(!this.commercialCheckoutEnabled())throw new BadRequestException("Configured subscription checkout is not enabled.");
    const q=await this.publicCommercialQuote(body);
    if(!q.checkoutEnabled)throw new BadRequestException("This configuration is not payable through subscription checkout.");
    return this.prisma.$transaction(async tx=>{
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${actor.accountId}))::text AS "lockResult"`;
      const plan=await tx.subscriptionPlan.findUnique({where:{id:q.planId}});
      if(!plan)throw new BadRequestException("Package unavailable.");
      let fresh;try{fresh=quotePublishedCommercial(plan,body);}catch(e){throw new BadRequestException((e as Error).message);}
      if(!commercialSubscriptionPayable(plan,fresh)||fresh.amount!==q.amount)throw new BadRequestException("Quotation changed. Refresh before paying.");
      const now=new Date();
      if(await tx.appPayment.findFirst({where:{accountId:actor.accountId,method:"independent_purchase",status:{in:["pending","requires_customer_action","paid"]},perpetualLicenseId:null}}))throw new BadRequestException("Recover existing Independent purchase first.");
      const sub=await tx.accountSubscription.findUnique({where:{accountId:actor.accountId}});
      const previous=await tx.subscriptionChangeOrder.findFirst({where:{accountId:actor.accountId,status:{in:["checkout_initializing","payment_pending","paid","scheduled"]}},orderBy:{createdAt:"desc"}});
      if(previous)throw new BadRequestException(`An existing checkout must be reconciled first: ${previous.id}`);
      const existing=await tx.subscriptionChangeOrder.findFirst({where:{accountId:actor.accountId,status:"quoted",quoteExpiresAt:{gt:now}},orderBy:{createdAt:"desc"}});
      if(existing){const snap=commercialOrderSnapshot(existing.calculation);if(snap && snap.version===q.version && snap.students===q.students && existing.toPlanId===q.planId && existing.billingCycle===q.period && existing.amountDue===q.amount)return existing;throw new BadRequestException(`Cancel or complete the existing quotation first: ${existing.id}`);}
      if(commercialMetadata(sub?.metadata).configuredIndependentSubscriptionV1)throw new BadRequestException("Use dedicated renewable subscription renewal.");
      if(sub && !["trial","expired","cancelled","active","grace"].includes(sub.status))throw new BadRequestException("Contact Eleeveon to resolve the existing subscription first.");
      if(sub && sub.status!=="trial" && sub.currentPeriodEnd && sub.currentPeriodEnd>now)throw new BadRequestException("Your current paid period has not ended. Renew after expiry; mid-period changes are not enabled here.");
      if(sub && sub.status!=="trial" && !sub.currentPeriodEnd && ["active","grace"].includes(sub.status))throw new BadRequestException("Contact Eleeveon before changing your existing access.");
      if(await tx.perpetualLicense.findFirst({where:{accountId:actor.accountId,status:{in:["active","pending","suspended"]}}}))throw new BadRequestException("Existing Independent licensing requires a separate migration.");
      if(await tx.accountPricingOverride.findFirst({where:{accountId:actor.accountId,active:true}}) || await tx.privateOfferAssignment.findFirst({where:{accountId:actor.accountId,status:{in:["assigned","active","redeemed"]}}}))throw new BadRequestException("Your account has a custom commercial arrangement. Use your existing billing contact.");
      const seats=fresh.students;
      if(seats!==null && (!Number.isSafeInteger(seats)||Number(seats)<1))throw new BadRequestException("Invalid student allowance.");
      if(seats!==null){const rows=await tx.syncRecord.findMany({where:{accountId:actor.accountId,tableName:"students",isDeleted:false},select:{localId:true,payload:true}});const ids=new Set(rows.map(r=>String(commercialMetadata(r.payload).id||r.localId||"")));ids.delete("");if(ids.size>Number(seats))throw new BadRequestException(`Existing enrollment is ${ids.size}; select sufficient student places.`);}
      const end=commercialPeriodEnd(now,q.period);
      return tx.subscriptionChangeOrder.create({data:{accountId:actor.accountId,subscriptionId:sub?.id??null,fromPlanId:sub?.planId??null,toPlanId:plan.id,changeType:sub&&sub.status!=="trial"?"renewal":"new",billingCycle:q.period,effectiveMode:"immediate",effectiveAt:now,oldPeriodStart:sub?.currentPeriodStart??null,oldPeriodEnd:sub?.currentPeriodEnd??null,newPeriodStart:now,newPeriodEnd:end,currency:"GHS",baseAmount:q.amount,amountDue:q.amount,quoteExpiresAt:new Date(now.getTime()+30*60*1000),requestedByUserId:actor.id,calculation:{pricingSource:"published_commercial_v1",purchasedFeaturesV1:capturePurchasedFeatures(plan),version:q.version,students:seats,prepaidStudentLimit:seats,expectedSubscriptionId:sub?.id??null,expectedSubscriptionVersion:sub?.entitlementVersion??null,expectedSubscriptionStatus:sub?.status??null,expectedPlanId:sub?.planId??null,expectedPeriodEnd:sub?.currentPeriodEnd?.toISOString()??null,paystackMode:this.getPaystackMode(),planContext:commercialMetadata(plan.metadata)[PUBLISHED_COMMERCIAL_KEY] ? commercialMetadata(commercialMetadata(plan.metadata)[PUBLISHED_COMMERCIAL_KEY]).context as Prisma.InputJsonValue : {}}}});
    },{timeout:15000});
  }

  async commercialSubscriptionStatus(actor:AuthUser) {
    await this.assertCommercialOwner(actor);
    const orders=await this.prisma.subscriptionChangeOrder.findMany({where:{accountId:actor.accountId,status:{in:["quoted","checkout_initializing","payment_pending","paid","scheduled"]}},orderBy:{createdAt:"desc"},take:30});
    const order=orders.find(o=>commercialOrderSnapshot(o.calculation) && (o.status!=="quoted"||o.quoteExpiresAt>new Date()));
    return {order:order??null};
  }

  async setCommercialPublication(actor: AuthUser, id: string, body: unknown) {
    this.developerOnly(actor);
    if(!body || typeof body!=="object" || Array.isArray(body)) throw new BadRequestException("Invalid publication request.");
    const {publish, expectedUpdatedAt}=body as Record<string,unknown>;
    if(typeof publish!=="boolean" || typeof expectedUpdatedAt!=="string") throw new BadRequestException("Publication action and saved package revision required.");
    const plan=await this.prisma.subscriptionPlan.findUnique({where:{id}});
    if(!plan) throw new NotFoundException("Package not found.");
    if(plan.updatedAt.toISOString()!==expectedUpdatedAt) throw new BadRequestException("Package changed. Reload before publishing.");
    const metadata=stripPublishedCommercial(plan.metadata);
    try {
      if(publish) metadata[PUBLISHED_COMMERCIAL_KEY]=buildCommercialPublication(plan,crypto.randomUUID(),new Date().toISOString());
    } catch(error) { throw new BadRequestException((error as Error).message); }
    const result=await this.prisma.subscriptionPlan.updateMany({where:{id,updatedAt:plan.updatedAt},data:{metadata:metadata as Prisma.InputJsonValue}});
    if(result.count!==1) throw new BadRequestException("Package changed. Reload before publishing.");
    return {published:publish};
  }

  async publicStudentQuote(planId: string, studentCount: number) {
    const plan = await this.prisma.subscriptionPlan.findUnique({ where: { id: planId } });
    if (!plan || !this.isPublicPlan(plan)) throw new NotFoundException("Public package not found.");
    let pricing;
    try { pricing = parseStudentPricing(plan.metadata); }
    catch { throw new BadRequestException("Package pricing is not configured correctly."); }
    if (pricing.mode === "fixed") throw new BadRequestException("This package uses fixed pricing.");
    if (!Number.isSafeInteger(studentCount) || studentCount < 1 || studentCount > 1000000) throw new BadRequestException("Invalid student count.");
    if (plan.maxStudents != null && studentCount > plan.maxStudents) throw new BadRequestException("Student count exceeds package limit.");
    return { planId: plan.id, studentCount, amount: calculateStudentQuote(pricing, studentCount), currency: plan.currency, billingPeriod: pricing.billingPeriod, pricingMode: pricing.mode, indicative: true };
  }

  async createPlan(actor: AuthUser, dto: CreatePlanDto) {
    this.developerOnly(actor);

    const {
      metadata,
      features,
      ...planFields
    } = dto;

    try {
      parseStudentPricing(metadata);
      validateCommercialMetadata(metadata, {deploymentMode: dto.deploymentMode ?? "eleeveon_cloud", licenseModel: dto.licenseModel ?? "subscription", maxStudents: dto.maxStudents ?? null, currency: dto.currency?.trim().toUpperCase() || "GHS"});
    } catch (error) { throw new BadRequestException((error as Error).message); }

    const normalizedCode = dto.code.toLowerCase().trim();
    const existingCode = await this.prisma.subscriptionPlan.findUnique({
      where: { code: normalizedCode },
      select: { id: true },
    });

    if (existingCode) {
      throw new ConflictException(
        `A subscription plan with code "${normalizedCode}" already exists. Choose a different code or edit the existing plan.`
      );
    }

    const data: Prisma.SubscriptionPlanCreateInput = {
      ...planFields,
      ...this.normalizePlanPrices({
        priceMonthly: dto.priceMonthly,
        priceTermly: dto.priceTermly,
        priceYearly: dto.priceYearly,
      }),
      code: normalizedCode,
      currency: dto.currency?.trim().toUpperCase() || "GHS",
      ...(features !== undefined
        ? {
            features: features as Prisma.InputJsonValue,
          }
        : {}),
      ...(metadata !== undefined
        ? {
            metadata: stripPublishedCommercial(metadata) as Prisma.InputJsonValue,
          }
        : {}),
    };

    try {
      return await this.prisma.subscriptionPlan.create({ data });
    } catch (error) {
      // The pre-check gives a friendly message; this also handles two
      // concurrent requests attempting to create the same code.
      if (this.isUniqueConstraintError(error)) {
        throw new ConflictException(
          `A subscription plan with code "${normalizedCode}" already exists. Choose a different code or edit the existing plan.`
        );
      }
      throw error;
    }
  }

  async updatePlan(
    actor: AuthUser,
    id: string,
    dto: Partial<UpdatePlanDto>
  ) {
    this.developerOnly(actor);

    const existing = await this.prisma.subscriptionPlan.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new NotFoundException("Plan not found.");
    }

    const normalizedCode = dto.code?.toLowerCase().trim();
    if (normalizedCode && normalizedCode !== existing.code.toLowerCase().trim()) {
      const duplicate = await this.prisma.subscriptionPlan.findUnique({
        where: { code: normalizedCode },
        select: { id: true },
      });
      if (duplicate && duplicate.id !== existing.id) {
        throw new ConflictException(
          `A subscription plan with code "${normalizedCode}" already exists. Choose a different code.`
        );
      }
    }

    const {
      metadata,
      features,
      ...planFields
    } = dto;

    try {
      const effectiveMetadata = metadata === undefined ? existing.metadata : metadata;
      parseStudentPricing(effectiveMetadata);
      validateCommercialMetadata(effectiveMetadata, {deploymentMode: dto.deploymentMode ?? existing.deploymentMode, licenseModel: dto.licenseModel ?? existing.licenseModel, maxStudents: dto.maxStudents === undefined ? existing.maxStudents : dto.maxStudents, currency: dto.currency?.trim().toUpperCase() || existing.currency});
    } catch (error) { throw new BadRequestException((error as Error).message); }

    const data: Prisma.SubscriptionPlanUpdateInput = {
      ...planFields,
      ...this.normalizePlanPrices({
        priceMonthly: dto.priceMonthly,
        priceTermly: dto.priceTermly,
        priceYearly: dto.priceYearly,
      }),
      ...(normalizedCode
        ? {
            code: normalizedCode,
          }
        : {}),
      ...(dto.currency
        ? {
            currency: dto.currency.trim().toUpperCase(),
          }
        : {}),
      ...(features !== undefined
        ? {
            features: features as Prisma.InputJsonValue,
          }
        : {}),
      ...(metadata !== undefined
        ? {
            metadata: { ...stripPublishedCommercial(metadata), ...(commercialMetadata(existing.metadata)[PUBLISHED_COMMERCIAL_KEY] === undefined ? {} : { [PUBLISHED_COMMERCIAL_KEY]: commercialMetadata(existing.metadata)[PUBLISHED_COMMERCIAL_KEY] }) } as Prisma.InputJsonValue,
          }
        : {}),
    };

    try {
      return await this.prisma.subscriptionPlan.update({
        where: { id, updatedAt: existing.updatedAt },
        data,
      });
    } catch (error) {
      if (this.isUniqueConstraintError(error)) {
        throw new ConflictException(
          `A subscription plan with code "${normalizedCode || existing.code}" already exists. Choose a different code.`
        );
      }
      throw error;
    }
  }

  async deletePlan(actor: AuthUser, id: string) {
    this.developerOnly(actor);

    return this.prisma.subscriptionPlan.update({
      where: { id },
      data: { active: false },
    });
  }

  // =====================================================
  // MY SUBSCRIPTION
  // =====================================================

  async mySubscription(actor: AuthUser) {
    if (!actor.accountId) {
      throw new BadRequestException(
        "Account ID is missing from logged-in user."
      );
    }

    // Preserve the subscription record for billing history, but do not let a
    // stale trial mask an already-owned perpetual Independent licence.
    const [subscription, licence] = await Promise.all([
      this.prisma.accountSubscription.findUnique({
        where: { accountId: actor.accountId },
        include: {
          plan: true,
          invoices: { orderBy: { createdAt: "desc" }, take: 5 },
          payments: { orderBy: { createdAt: "desc" }, take: 5 },
        },
      }),
      this.prisma.perpetualLicense.findFirst({
        where: {
          accountId: actor.accountId,
          status: "active",
          ownershipStatus: "completed",
        },
        include: { plan: true },
        orderBy: { createdAt: "desc" },
      }),
    ]);

    if (!licence || !["sp003", "sp004"].includes(licence.plan.code)) {
      return subscription;
    }

    // This is a display projection, not a mutation of AccountSubscription.
    // Do not expose licence secrets or signing material in this response.
    return {
      ...(subscription ?? {}),
      id: undefined,
      planId: licence.planId,
      plan: licence.plan,
      status: "active",
      billingCycle: "one_time",
      trialEndsAt: null,
      currentPeriodEnd: null,
      effectiveLicense: {
        id: licence.id,
        status: licence.status,
        licenseEdition: licence.licenseEdition,
        deploymentMode: licence.deploymentMode,
        acquisitionMode: licence.acquisitionMode,
        ownershipStatus: licence.ownershipStatus,
      },
      legacySubscription: subscription
        ? { id: subscription.id, status: subscription.status, planId: subscription.planId }
        : null,
    };
  }

  // =====================================================
  // SUBSCRIBE
  // =====================================================

  async subscribeToPlan(
    actor: AuthUser,
    dto: {
      planId: string;
      billingCycle?: string;
      paymentMethod?: PaymentMethod;
      provider?: string;
      payerName?: string;
      payerPhone?: string;
      payerEmail?: string;
      momoNetwork?: string;
    }
  ) {
    if (!actor.accountId) {
      throw new BadRequestException(
        "Account ID is missing from logged-in user."
      );
    }

    if (!dto.planId) {
      throw new BadRequestException("Plan ID is required.");
    }

    const billingCycle = this.normalizeBillingCycle(
      dto.billingCycle
    );

    const method = this.normalizePaymentMethod(dto.paymentMethod);
    const provider = this.normalizeProvider(dto.provider, method);

    if (provider === "paystack" && !dto.payerEmail) {
      throw new BadRequestException(
        "Payer email is required for Paystack payments."
      );
    }

    const plan = await this.prisma.subscriptionPlan.findFirst({
      where: {
        id: dto.planId,
        active: true,
      },
    });

    if (!plan) {
      throw new NotFoundException("Active plan not found.");
    }

    if(await this.hasConfiguredBilling(actor.accountId))throw new BadRequestException("Use configured subscription checkout for this account.");
    if(hasFeatureBoundPublication(plan)||readCommercialPublication(plan)?.rules.some(r=>r.acquisition==="subscription"||r.acquisition==="trial"))throw new BadRequestException("Use the published subscription configurator for this package.");
    // Do not charge fixed legacy amounts for a student-priced plan.
    // A verified, immutable server quote must be attached to checkout first.
    let pricing;
    try { pricing = parseStudentPricing(plan.metadata); } catch { throw new BadRequestException("Invalid package pricing."); }
    if (pricing.mode !== "fixed") {
      throw new BadRequestException("Student-based checkout is not enabled yet. Request a quote; payment will be available after server-verified enrollment billing is implemented.");
    }
    if (plan.licenseModel !== "subscription" || !["eleeveon_cloud", "connected"].includes(plan.deploymentMode)) {
      throw new BadRequestException("This package requires its dedicated activation or purchase workflow.");
    }

    const now = new Date();
    const period = this.calculateSubscriptionPeriod(
      billingCycle,
      now
    );
    const amount = this.subscriptionAmount(
      plan,
      billingCycle
    );

    const subscription =
      await this.prisma.accountSubscription.upsert({
        where: { accountId: actor.accountId },
        update: {
          planId: plan.id,
          billingCycle,
          status: amount > 0 ? "pending" : "active",
          currentPeriodStart: period.currentPeriodStart,
          currentPeriodEnd: period.currentPeriodEnd,
          nextBillingDate: period.nextBillingDate,
          cancelledAt: null,
          cancelReason: null,
        },
        create: {
          accountId: actor.accountId,
          planId: plan.id,
          billingCycle,
          status: amount > 0 ? "pending" : "active",
          currentPeriodStart: period.currentPeriodStart,
          currentPeriodEnd: period.currentPeriodEnd,
          nextBillingDate: period.nextBillingDate,
        },
        include: { plan: true },
      });

    if (amount <= 0) {
      await this.createBillingEvent({
        accountId: actor.accountId,
        type: "subscription_activated",
        message: `Free subscription activated: ${plan.name}`,
        metadata: {
          subscriptionId: subscription.id,
          planId: plan.id,
          billingCycle,
          currentPeriodStart: period.currentPeriodStart,
          currentPeriodEnd: period.currentPeriodEnd,
          nextBillingDate: period.nextBillingDate,
        },
      });

      return {
        subscription,
        requiresPayment: false,
        message: "Subscription activated successfully.",
      };
    }

    const invoice = await this.prisma.invoice.create({
      data: {
        accountId: actor.accountId,
        subscriptionId: subscription.id,
        invoiceNumber: `INV-${Date.now()}`,
        currency: plan.currency || "GHS",
        subtotal: amount,
        discount: 0,
        tax: 0,
        total: amount,
        status: "issued",
        dueDate: period.currentPeriodEnd,
        note: `${plan.name} ${billingCycle} subscription`,
      },
    });

    const payment = await this.prisma.appPayment.create({
      data: {
        accountId: actor.accountId,
        subscriptionId: subscription.id,
        invoiceId: invoice.id,
        amount,
        currency: plan.currency || "GHS",
        method,
        provider,
        status: "pending",
        payerName: dto.payerName || null,
        payerPhone: dto.payerPhone || null,
        payerEmail: dto.payerEmail || null,
        note: `${plan.name} ${billingCycle} subscription payment`,
      },
    });

    let providerResponse: any = null;

    if (provider === "paystack") {
      providerResponse =
        await this.paymentProviderService.initializePayment({
          accountId: actor.accountId,
          amount,
          currency: plan.currency || "GHS",
          channel: method,
          provider: "paystack",
          paymentId: payment.id,
          invoiceId: invoice.id,
          subscriptionId: subscription.id,
          payerName: dto.payerName,
          payerPhone: dto.payerPhone,
          payerEmail: dto.payerEmail,
          callbackUrl: this.getPaystackCallbackUrl() || undefined,
          metadata: {
            paymentId: payment.id,
            planId: plan.id,
            billingCycle,
            momoNetwork: dto.momoNetwork,
            paystackMode: this.getPaystackMode(),
          },
        });

      await this.prisma.appPayment.update({
        where: { id: payment.id },
        data: {
          providerReference:
            providerResponse.providerReference,
        },
      });
    }

    return {
      subscription,
      invoice,
      payment,
      providerResponse,
      requiresPayment: true,
      authorizationUrl: providerResponse?.authorizationUrl,
      message:
        provider === "paystack"
          ? "Redirect user to Paystack."
          : "Manual payment pending.",
    };
  }

  /** Student-priced charging must be opted into explicitly, per Paystack environment. */
  private assertStudentCheckoutEnabled() {
    const mode = (process.env.STUDENT_PRICED_CHECKOUT_MODE || "off").trim().toLowerCase();
    if (mode !== this.getPaystackMode() || !["test", "live"].includes(mode)) {
      throw new BadRequestException(
        "Student-priced checkout is disabled for this Paystack environment.",
      );
    }
  }

  /** Verify actual Paystack settlement rather than trusting browser/webhook payloads. */
  private async verifyStudentPaymentSettlement(paymentId: string) {
    const payment = await this.prisma.appPayment.findUnique({
      where: { id: paymentId },
      include: { changeOrder: { include: { toPlan: true } } },
    });
    if (!payment?.changeOrder) return false;
    const order = payment.changeOrder;
    const commercial = commercialOrderSnapshot(order.calculation);
    let config;
    try { config = commercial ? {mode:"published"} : parseStudentPricing(order.toPlan.metadata); }
    catch { throw new BadRequestException("Destination pricing is invalid."); }
    if (config.mode === "fixed") return false;
    if(commercial){if(commercial.paystackMode!==this.getPaystackMode()||payment.providerReference!==payment.id)throw new BadRequestException("Configured settlement environment or reference mismatch.");}else this.assertStudentCheckoutEnabled();
    if (
      payment.provider !== "paystack" || !payment.providerReference ||
      payment.accountId !== order.accountId ||
      payment.id !== order.paymentId ||
      payment.invoiceId !== order.invoiceId ||
      payment.amount !== order.amountDue ||
      payment.currency !== order.currency ||
      order.amountDue <= 0 ||
      !["payment_pending", "paid", "applied"].includes(order.status)
    ) throw new BadRequestException("Student subscription payment does not match its quote.");

    const verified = await this.paymentProviderService.verifyPayment("paystack", payment.providerReference);
    const details = verified.raw?.data;
    const metadata = details?.metadata;
    if (
      verified.status !== "paid" || details?.status !== "success" ||
      details?.reference !== payment.providerReference ||
      details?.currency !== payment.currency ||
      Number(details?.amount) !== payment.amount * 100 ||
      !metadata || typeof metadata !== "object" ||
      metadata.accountId !== payment.accountId ||
      metadata.paymentId !== payment.id ||
      metadata.changeOrderId !== order.id ||
      metadata.invoiceId !== payment.invoiceId || (commercial && metadata.mode !== commercial.paystackMode)
    ) throw new BadRequestException("Paystack settlement could not be matched to the original invoice and quote.");
    return true;
  }

  // =====================================================
  // VERSION-ONE SUBSCRIPTION QUOTES / CHANGE ORDERS
  // =====================================================

  async createSubscriptionQuote(
  actor: AuthUser,
  dto: CreateSubscriptionQuoteDto,
) {
  if (!actor.accountId) {
    throw new BadRequestException(
      "Account ID is missing from logged-in user.",
    );
  }

  const toPlanId = dto.toPlanId ?? dto.planId;

  if (!toPlanId) {
    throw new BadRequestException(
      "A destination plan ID is required.",
    );
  }

  return this.subscriptionChanges.createQuote({
    accountId: actor.accountId,
    toPlanId,
    billingCycle: dto.billingCycle,
    changeType: dto.changeType,
    effectiveMode: dto.effectiveMode,
    privateOfferId: dto.privateOfferId,
    privateOfferCode: dto.privateOfferCode,
    pricingOverrideId: dto.pricingOverrideId,
    taxRatePercent: dto.taxRatePercent,
    requestedByUserId: actor.id,
    requestedStudentCount: dto.requestedStudentCount,
  });
}

  async getSubscriptionQuote(actor: AuthUser, id: string) {
    const order=await this.subscriptionChanges.getForAccount(actor.accountId,id);
    if(commercialOrderSnapshot(order.calculation))await this.assertCommercialOwner(actor);
    return order;
  }

  async cancelSubscriptionQuote(actor: AuthUser, id: string) {
    const order = await this.subscriptionChanges.getForAccount(actor.accountId, id);
    if(commercialOrderSnapshot(order.calculation))await this.assertCommercialOwner(actor);
    if (order.status === "quoted") return this.subscriptionChanges.cancel(actor.accountId, id);
    if (order.status !== "payment_pending" || !order.payment ||
        order.payment.status !== "failed" || order.payment.provider !== "paystack" ||
        !order.payment.providerReference || order.payment.accountId !== actor.accountId ||
        order.payment.id !== order.paymentId || order.payment.invoiceId !== order.invoiceId ||
        order.payment.amount !== order.amountDue || order.payment.currency !== order.currency) {
      throw new BadRequestException("This checkout is not confirmed terminally failed. Reconcile it before cancellation.");
    }
    // PaymentProviderService maps all non-successful Paystack statuses to "failed".
    // Only the explicit terminal Paystack states below authorize cancellation.
    // A pending/ongoing, unverified, inconsistent, or successful payment never does.
    const verified = await this.paymentProviderService.verifyPayment("paystack", order.payment.providerReference);
    const gateway = verified.raw?.data;
    if (verified.status !== "failed" || !["failed", "abandoned"].includes(String(gateway?.status || "").toLowerCase()) ||
        gateway?.reference !== order.payment.providerReference || gateway?.currency !== order.currency ||
        Number(gateway?.amount) !== order.amountDue * 100) {
      throw new BadRequestException("Paystack does not confirm a terminal failed transaction. Cancellation refused; request reconciliation.");
    }
    return this.subscriptionChanges.cancel(actor.accountId, id, true);
  }

  /** Read-only checkout recovery. Never initializes or repeats a payment. */
  async recoverSubscriptionQuote(actor: AuthUser, id: string) {
    let order = await this.subscriptionChanges.getForAccount(actor.accountId, id);
    const payment = order.payment;
    const commercial = commercialOrderSnapshot(order.calculation);
    if(commercial)await this.assertCommercialOwner(actor);
    const studentPriced = Boolean(commercial) || parseStudentPricing(order.toPlan.metadata).mode !== "fixed";
    if (!studentPriced) {
      throw new BadRequestException("Recovery is only available for student-priced quotations.");
    }
    let verification: "not_needed" | "checked" | "unavailable" = "not_needed";
    // An initialized transaction may have succeeded even if the browser never
    // received a checkout URL. Check it without starting a new transaction.
    if (payment && payment.status === "pending" && payment.provider === "paystack" &&
        payment.providerReference && order.status === "payment_pending") {
      try {
        await this.verifyPayment(actor, payment.providerReference, "paystack");
        verification = "checked";
      } catch {
        // Network errors, unknown provider transactions and transient provider
        // failures are ambiguous: never turn them into a fresh charge attempt.
        verification = "unavailable";
      }
      order = await this.subscriptionChanges.getForAccount(actor.accountId, id);
    }
    const currentPayment = order.payment;
    const applied = order.status === "applied";
    if(applied&&commercial)await this.subscriptionChanges.applyPaidChangeOrder(order.id,actor.id);
    const authorizationUrl = !applied && currentPayment?.status === "pending" &&
      typeof currentPayment.authorizationUrl === "string" &&
      /^https:\/\/[^\s]+$/i.test(currentPayment.authorizationUrl) &&
      (() => { try { const host = new URL(currentPayment.authorizationUrl).hostname.toLowerCase();
        return host === "paystack.com" || host.endsWith(".paystack.com");
      } catch { return false; } })()
      ? currentPayment.authorizationUrl : null;
    return {
      changeOrderId: order.id,
      status: order.status,
      paymentStatus: currentPayment?.status ?? null,
      verification,
      applied,
      // Existing provider session only: no new request, reference or charge.
      authorizationUrl,
      requiresManualReview: !applied && ["checkout_initializing", "payment_pending", "paid"].includes(order.status) &&
        !authorizationUrl,
      canStartNewPayment: false,
    };
  }

  /**
   * Owner-initiated recovery of an EXISTING Paystack transaction.
   * Never creates a new quotation, payment reference or charge.
   * Provider verification and the pre-existing idempotent activation path
   * are authoritative; a browser claim of success is not.
   */
  async reconcilePaidSubscriptionQuote(actor: AuthUser, id: string) {
    const order = await this.subscriptionChanges.getForAccount(actor.accountId, id);
    if(commercialOrderSnapshot(order.calculation))await this.assertCommercialOwner(actor);
    if (order.status === "applied") {
      if(commercialOrderSnapshot(order.calculation))await this.subscriptionChanges.applyPaidChangeOrder(order.id,actor.id);
      return { changeOrderId: id, status: "applied", applied: true, alreadyApplied: true };
    }
    if (!["paid", "payment_pending"].includes(order.status)) {
      throw new BadRequestException("This quotation is not awaiting paid-payment reconciliation.");
    }
    const payment = order.payment;
    if (!payment || !order.paymentId || payment.id !== order.paymentId ||
        payment.accountId !== actor.accountId || payment.invoiceId !== order.invoiceId ||
        payment.amount !== order.amountDue || payment.currency !== order.currency ||
        payment.provider !== "paystack" || !payment.providerReference) {
      throw new BadRequestException("The quotation does not have a matching Paystack payment to reconcile.");
    }
    // verifyPayment calls Paystack directly, verifies the original signed data
    // against the student-priced order, and invokes idempotent activation.
    await this.verifyPayment(actor, payment.providerReference, "paystack");
    const updated = await this.subscriptionChanges.getForAccount(actor.accountId, id);
    return {
      changeOrderId: id,
      status: updated.status,
      paymentStatus: updated.payment?.status ?? null,
      applied: updated.status === "applied",
      // Don't claim success just because Paystack reports paid.
      requiresManualReview: updated.status !== "applied",
    };
  }

  async paySubscriptionQuote(
    actor: AuthUser,
    id: string,
    dto: PaySubscriptionChangeDto,
  ) {
    const order = await this.subscriptionChanges.getForAccount(actor.accountId, id);

    const pricedPlan = order.toPlan;
    if (!pricedPlan) throw new BadRequestException("Quotation plan is missing.");
    const commercial = commercialOrderSnapshot(order.calculation);
    if(!commercial && await this.hasConfiguredBilling(actor.accountId))throw new BadRequestException("Use configured subscription checkout for this account.");
    if(commercial){
      await this.assertCommercialOwner(actor);
      if(!this.commercialCheckoutEnabled() || commercial.paystackMode!==this.getPaystackMode())throw new BadRequestException("Configured checkout is disabled for this environment.");
      if(!["momo","card","bank"].includes(dto.paymentMethod)||dto.provider!=="paystack")throw new BadRequestException("Choose verified Paystack checkout.");
      if(Object.prototype.hasOwnProperty.call(commercial,'purchasedFeaturesV1')&&!matchesPurchasedFeatures(commercial.purchasedFeaturesV1,pricedPlan))throw new BadRequestException("Package features changed. Cancel the unpaid quotation and request a fresh quotation.");
      let current;try{current=quotePublishedCommercial(pricedPlan,{planId:order.toPlanId,version:commercial.version,students:commercial.students,acquisition:"subscription",period:order.billingCycle});}catch(e){throw new BadRequestException((e as Error).message);}
      if(!commercialSubscriptionPayable(pricedPlan,current)||current.amount!==order.amountDue)throw new BadRequestException("Published pricing changed. Request a fresh quotation.");
      const live=await this.prisma.accountSubscription.findUnique({where:{accountId:order.accountId}});
      if((live?.id??null)!==commercial.expectedSubscriptionId || (live?.entitlementVersion??null)!==commercial.expectedSubscriptionVersion || (live?.status??null)!==commercial.expectedSubscriptionStatus || (live?.planId??null)!==commercial.expectedPlanId || (live?.currentPeriodEnd?.toISOString()??null)!==commercial.expectedPeriodEnd)throw new BadRequestException("Subscription changed. Request a new quotation.");
      if(commercial.students!==null){const rows=await this.prisma.syncRecord.findMany({where:{accountId:order.accountId,tableName:"students",isDeleted:false},select:{localId:true,payload:true}});const ids=new Set(rows.map(r=>String(commercialMetadata(r.payload).id||r.localId||"")));ids.delete("");if(ids.size>Number(commercial.students))throw new BadRequestException("Enrollment increased. Request a quotation with sufficient student places.");}
    }
    let orderPricing;
    try { orderPricing = commercial ? {mode:"published"} : parseStudentPricing(pricedPlan.metadata); }
    catch { throw new BadRequestException("Quotation plan pricing is invalid."); }
    const studentPriced = orderPricing.mode !== "fixed";
    if (studentPriced && !commercial) {
      this.assertStudentCheckoutEnabled();
      if (this.normalizeProvider(dto.provider, this.normalizePaymentMethod(dto.paymentMethod)) !== "paystack") {
        throw new BadRequestException("Student-priced checkout requires verified Paystack payment.");
      }
      if (order.amountDue <= 0 || order.currency !== "GHS") {
        throw new BadRequestException("Student-priced checkout requires a positive GHS quotation.");
      }
      const saved = (order.calculation && typeof order.calculation === "object" && !Array.isArray(order.calculation))
        ? order.calculation as Record<string, any> : {};
      if (!Number.isSafeInteger(saved.studentCount) || !saved.studentCount || saved.studentPricingMode !== orderPricing.mode) {
        throw new BadRequestException("Quotation has no verifiable student-count snapshot. Request a new quote.");
      }
      // Revalidate prepaid capacity against live enrollment and current pricing;
      // the server-verified purchased quantity remains immutable throughout checkout.
      if (order.changeType === "upgrade") {
        const live = await this.prisma.accountSubscription.findUnique({ where: { accountId: order.accountId } });
        const meta = live?.metadata && typeof live.metadata === "object" && !Array.isArray(live.metadata)
          ? live.metadata as Record<string, unknown> : {};
        if (!live || live.status !== "active" || live.planId !== order.toPlanId ||
            live.id !== saved.upgradeSubscriptionId ||
            Number(meta.prepaidStudentLimit) !== Number(saved.upgradeFromSeats) ||
            (meta.prepaidSourceOrderId ?? null) !== (saved.upgradePreviousSourceOrderId ?? null) ||
            live.currentPeriodStart?.toISOString() !== saved.upgradePeriodStart ||
            live.currentPeriodEnd?.toISOString() !== saved.upgradePeriodEnd ||
            Date.now() >= Date.parse(String(saved.upgradePeriodEnd)) ||
            order.newPeriodEnd.toISOString() !== saved.upgradePeriodEnd ||
            Number(saved.upgradeToSeats) !== Number(saved.studentCount) ||
            order.amountDue !== Math.ceil(Number(saved.upgradeUnroundedGhs) - 1e-9) ||
            order.creditAmount !== 0 || order.discountAmount !== 0) {
          throw new BadRequestException("Upgrade quotation is stale. Check your existing orders and request a fresh quote; do not pay this one.");
        }
        // Upgrade amount is frozen at the quote time; time passing must not
        // invalidate a properly priced 30-minute quotation.
      } else {
      const fresh = await this.subscriptionChanges.quote(order.accountId, {
        requestedStudentCount: Number(saved.prepaidStudentLimit ?? saved.studentCount),
        toPlanId: order.toPlanId,
        billingCycle: order.billingCycle as any,
        changeType: order.changeType as any,
        effectiveMode: "immediate",
        taxRatePercent: Number(saved.taxRatePercent ?? 0),
      });
      if (
        fresh.calculation?.studentCount !== saved.studentCount ||
        fresh.money.listAmount !== order.baseAmount ||
        fresh.money.amountDue !== order.amountDue ||
        order.creditAmount !== 0 || order.discountAmount !== 0
      ) throw new BadRequestException("Student enrollment or pricing changed. Request a new quotation before checkout.");
      }
    }

    if (order.status !== "quoted") {
      throw new BadRequestException(`Quotation is ${order.status}.`);
    }
    if (order.quoteExpiresAt <= new Date()) {
      await this.prisma.subscriptionChangeOrder.update({
        where: { id: order.id },
        data: { status: "expired" },
      });
      throw new BadRequestException("Subscription quotation has expired.");
    }

    if (order.amountDue <= 0) {
      await this.prisma.subscriptionChangeOrder.update({
        where: { id: order.id },
        data: { status: "paid", paidAt: new Date() },
      });
      const applied = await this.subscriptionChanges.applyPaidChangeOrder(order.id, actor.id);
      return { changeOrder: applied, requiresPayment: false };
    }

    const method = this.normalizePaymentMethod(dto.paymentMethod);
    const provider = this.normalizeProvider(dto.provider, method);
    if (provider === "paystack" && !dto.payerEmail) {
      throw new BadRequestException("Payer email is required for Paystack payments.");
    }

    const invoiceInput = {
      accountId: actor.accountId,
      subscriptionId: order.subscriptionId,
      invoiceNumber: `INV-${crypto.randomUUID()}`,
      currency: order.currency,
      subtotal: order.baseAmount,
      discount: order.creditAmount + order.discountAmount,
      tax: order.taxAmount,
      total: order.amountDue,
      amountPaid: 0,
      balance: order.amountDue,
      status: "issued",
      dueDate: order.quoteExpiresAt,
      note: `${order.changeType} subscription change`,
      metadata: { changeOrderId: order.id },
    };
    const paymentInput = {
      accountId: actor.accountId,
      subscriptionId: order.subscriptionId,
      amount: order.amountDue,
      currency: order.currency,
      method, provider,
      status: "pending",
      payerName: dto.payerName || null,
      payerPhone: dto.payerPhone || null,
      payerEmail: dto.payerEmail || null,
      note: `${order.changeType} subscription payment`,
      metadata: { changeOrderId: order.id },
    };

    // A single transaction claims the quote, creates the invoice and payment,
    // stores a deterministic Paystack reference, and links the order.
    // No external HTTP request is made while holding this database transaction.
    const { invoice, payment } = studentPriced
      ? await this.prisma.$transaction(async (tx) => {
          const claimed = await tx.subscriptionChangeOrder.updateMany({
            where: {
              id: order.id,
              accountId: actor.accountId,
              status: "quoted",
              invoiceId: null, paymentId: null,
              quoteExpiresAt: { gt: new Date() },
            },
            data: { status: "checkout_initializing" },
          });
          if (claimed.count !== 1) {
            throw new BadRequestException("Checkout is already in progress or the quote expired. Recover the existing checkout.");
          }
          const createdInvoice = await tx.invoice.create({ data: invoiceInput });
          const createdPayment = await tx.appPayment.create({
            data: { ...paymentInput, invoiceId: createdInvoice.id },
          });
          const referencedPayment = await tx.appPayment.update({
            where: { id: createdPayment.id },
            data: { providerReference: createdPayment.id },
          });
          await tx.subscriptionChangeOrder.update({
            where: { id: order.id },
            data: {
              invoiceId: createdInvoice.id,
              paymentId: referencedPayment.id,
              status: "payment_pending",
            },
          });
          return { invoice: createdInvoice, payment: referencedPayment };
        }, { timeout: 15000 })
      : await (async () => {
          const createdInvoice = await this.prisma.invoice.create({ data: invoiceInput });
          const createdPayment = await this.prisma.appPayment.create({
            data: { ...paymentInput, invoiceId: createdInvoice.id },
          });
          await this.subscriptionChanges.markPaymentPending(order.id, createdInvoice.id, createdPayment.id);
          return { invoice: createdInvoice, payment: createdPayment };
        })();

    if (provider !== "paystack") {
      return { changeOrderId: order.id, invoice, payment, requiresPayment: true };
    }

    const providerResponse = await this.paymentProviderService.initializePayment({
      accountId: actor.accountId,
      amount: order.amountDue,
      currency: order.currency,
      channel: method,
      provider: "paystack",
      paymentId: payment.id,
      invoiceId: invoice.id,
      subscriptionId: order.subscriptionId || undefined,
      payerName: dto.payerName,
      payerPhone: dto.payerPhone,
      payerEmail: dto.payerEmail,
      momoNetwork: dto.momoNetwork,
      callbackUrl: this.getPaystackCallbackUrl() || undefined,
      metadata: {
        changeOrderId: order.id,
        paymentId: payment.id,
        billingCycle: order.billingCycle,
        changeType: order.changeType,
        paystackMode: this.getPaystackMode(),
      },
    });

    if(commercial && providerResponse.providerReference!==payment.id)throw new BadRequestException("Unexpected payment reference. Reconcile the existing checkout.");
    const refreshed = await this.prisma.appPayment.update({
      where: { id: payment.id },
      data: {
        providerReference: providerResponse.providerReference,
        authorizationUrl: providerResponse.authorizationUrl,
        accessCode: providerResponse.accessCode,
      },
    });

    return {
      changeOrderId: order.id,
      invoice,
      payment: refreshed,
      providerResponse,
      requiresPayment: true,
      authorizationUrl: providerResponse.authorizationUrl,
    };
  }

  // =====================================================
  // VERIFY PAYMENT
  // =====================================================

  async verifyPayment(
    actor: AuthUser,
    reference: string,
    provider: "paystack" | "manual" = "paystack"
  ) {
    if (!reference) {
      throw new BadRequestException(
        "Payment reference is required."
      );
    }

    if (typeof reference !== "string" || !/^[A-Za-z0-9.=_-]{1,200}$/.test(reference)) throw new BadRequestException("Invalid payment reference.");
    const matches=await this.prisma.appPayment.findMany({where:{providerReference:reference},include:{changeOrder:true},take:2});
    if(matches.length>1)throw new BadRequestException("Ambiguous payment reference. Reconciliation required.");
    const payment=matches[0];

    if (!payment) {
      throw new NotFoundException("Payment record not found.");
    }

    assertSameAccountOrDeveloper(actor, payment.accountId);
    if((["independent_purchase","independent_flex","independent_upgrade","independent_subscription"].includes(payment.method??"")))throw new BadRequestException("Use Independent purchase recovery.");
    const commercial=commercialOrderSnapshot(payment.changeOrder?.calculation);
    if(commercial){await this.assertCommercialOwner(actor);if(provider!=="paystack"||payment.provider!=="paystack"||commercial.paystackMode!==this.getPaystackMode())throw new BadRequestException("Payment provider/environment mismatch.");}
    if(payment.provider!==provider)throw new BadRequestException("Payment provider mismatch.");
    const result=await this.paymentProviderService.verifyPayment(provider,reference);
    if(provider==="paystack")this.assertMatchingPaystackResult(payment,reference,result);
    if (result.status === "paid") {
      if(!["pending","requires_customer_action","failed","paid"].includes(payment.status))throw new BadRequestException("Payment status requires manual reconciliation. Do not pay again.");
      return this.markPaymentPaid(payment.id, {
        providerReference:
          result.providerReference || reference,
        receiptNumber:
          result.receiptNumber || payment.receiptNumber || undefined,
        paidAt: result.paidAt || new Date(),
        raw: result.raw,
      });
    }

    if (provider === "paystack" && result.status === "failed" && ["failed","abandoned"].includes(String(result.raw?.data?.status)) && ["pending","requires_customer_action","failed"].includes(payment.status)) {
      await this.markPaymentFailed(payment.id, {
        providerReference:
          result.providerReference || reference,
        note: "Payment verification failed.",
      });
    }

    return {
      payment,
      verification: result,
    };
  }

  // =====================================================
  // PAYSTACK WEBHOOK
  // =====================================================

  async handlePaystackWebhook(signature: string, rawBody: Buffer | undefined) {
    this.verifyPaystackSignature(signature, rawBody);
    let body: any;
    try { body=JSON.parse(rawBody!.toString("utf8")); }
    catch { throw new BadRequestException("Invalid Paystack webhook JSON."); }
    const event=body?.event;
    const reference=body?.data?.reference;
    if (!["charge.success","charge.failed","charge.dispute.create"].includes(event)) return {ok:true,ignored:true};
    if(typeof reference!=="string"||!/^[A-Za-z0-9.=_-]{1,200}$/.test(reference))throw new BadRequestException("Invalid Paystack reference.");
    // Dedicated test-only webhook routing. Authenticate raw bytes first; use
    // the original local reference even if initialization lost its response.
    if(event==="charge.success"&&this.getPaystackMode()==="test"&&process.env.PAYSTACK_MODE==="test"&&process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_CHECKOUT_MODE==="test"&&process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_WEBHOOK_MODE==="test"&&process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_TEST_ACCOUNT){
      try {
        const { settleRenewableWebhook } = await import("../licenses/renewable-subscription-webhook.js");
        const renewable=await settleRenewableWebhook(this.prisma,reference);
        if(renewable)return renewable;
      } catch {
        // Non-2xx: provider may retry. Never expose raw provider or database errors.
        throw new ServiceUnavailableException("Renewable payment reconciliation required; retain the original reference.");
      }
    }
    const matches=await this.prisma.appPayment.findMany({where:{providerReference:reference},take:2});
    if(matches.length>1)throw new BadRequestException("Ambiguous payment reference. Reconciliation required.");
    const payment=matches[0];
    if(!payment)return {ok:true,ignored:true,reason:"Payment record not found locally."};
    if(payment.provider!=="paystack")throw new BadRequestException("Payment provider mismatch.");
    if(event==="charge.dispute.create"){
      await this.createBillingEvent({accountId:payment.accountId,type:"payment_dispute_review_required",message:"Paystack dispute requires manual review.",metadata:{paymentId:payment.id,providerReference:reference}});
      return {ok:true,status:"review_required"};
    }
    if(["independent_purchase","independent_flex","independent_upgrade","independent_subscription"].includes(payment.method??""))return {ok:true,status:"independent_verification_required"};
    if(event==="charge.failed" && payment.status==="paid")return {ok:true,status:"already_paid",ignored:true};
    const result=await this.paymentProviderService.verifyPayment("paystack",reference);
    const details=this.assertMatchingPaystackResult(payment,reference,result);
    if(event==="charge.success"){
      if(result.status!=="paid"||details.status!=="success")throw new BadRequestException("Paystack has not confirmed successful settlement.");
      if(!["pending","requires_customer_action","failed","paid"].includes(payment.status))throw new BadRequestException("Payment status requires manual reconciliation. Do not pay again.");
      await this.markPaymentPaid(payment.id,{providerReference:reference,receiptNumber:result.receiptNumber||payment.receiptNumber||undefined,paidAt:result.paidAt||new Date(),note:payment.note||undefined,raw:result.raw});
      return {ok:true,status:"paid"};
    }
    // The provider adapter labels all non-success states failed. Only terminal
    // provider statuses may close a still-pending local transaction.
    if(result.status!=="failed"||!["failed","abandoned"].includes(details.status)||!["pending","requires_customer_action","failed"].includes(payment.status))return {ok:true,ignored:true,status:"reconciliation_required"};
    await this.markPaymentFailed(payment.id,{providerReference:reference,note:"Paystack confirmed terminal payment failure."});
    return {ok:true,status:"failed"};
  }

  // =====================================================
  // PAYMENT INIT
  // =====================================================

  async initiatePayment(
    actor: AuthUser,
    dto: {
      invoiceId?: string;
      paymentId?: string;
      method: PaymentMethod;
      provider?: string;
      payerName?: string;
      payerPhone?: string;
      payerEmail?: string;
      note?: string;
    }
  ) {
    const method = this.normalizePaymentMethod(dto.method);
    const provider = this.normalizeProvider(dto.provider, method);

    if (!dto.invoiceId && !dto.paymentId) {
      throw new BadRequestException(
        "Provide either invoiceId or paymentId."
      );
    }

    let payment = dto.paymentId
      ? await this.prisma.appPayment.findUnique({
          where: { id: dto.paymentId },
          include: {
            invoice: true,
            subscription: { include: { plan: true } },
          },
        })
      : null;

    if (payment) {
      await this.assertLegacyBillingWrite(actor,payment.accountId,payment);
      if(await this.prisma.subscriptionChangeOrder.findFirst({where:{paymentId:payment.id}}))throw new BadRequestException("Use the existing quotation recovery flow.");

      const updated = await this.prisma.appPayment.update({
        where: { id: payment.id },
        data: {
          method,
          provider,
          payerName: dto.payerName || payment.payerName,
          payerPhone: dto.payerPhone || payment.payerPhone,
          payerEmail: dto.payerEmail || payment.payerEmail,
          note: dto.note || payment.note,
          status: "pending",
        },
        include: {
          invoice: true,
          subscription: { include: { plan: true } },
        },
      });

      if (provider !== "paystack") {
        return {
          payment: updated,
          requiresPayment: true,
          message: "Manual payment pending.",
        };
      }

      if (!updated.payerEmail) {
        throw new BadRequestException(
          "Payer email is required for Paystack payments."
        );
      }

      const providerResponse =
        await this.paymentProviderService.initializePayment({
          accountId: updated.accountId,
          amount: updated.amount,
          currency: updated.currency,
          channel: method,
          provider: "paystack",
          paymentId: updated.id,
          invoiceId: updated.invoiceId || undefined,
          subscriptionId: updated.subscriptionId || undefined,
          payerName: updated.payerName || undefined,
          payerPhone: updated.payerPhone || undefined,
          payerEmail: updated.payerEmail,
          callbackUrl: this.getPaystackCallbackUrl() || undefined,
          metadata: {
            paymentId: updated.id,
            paystackMode: this.getPaystackMode(),
          },
        });

      const refreshed = await this.prisma.appPayment.update({
        where: { id: updated.id },
        data: {
          providerReference:
            providerResponse.providerReference,
        },
        include: {
          invoice: true,
          subscription: { include: { plan: true } },
        },
      });

      return {
        payment: refreshed,
        providerResponse,
        requiresPayment: true,
        authorizationUrl: providerResponse.authorizationUrl,
        message: "Redirect user to Paystack.",
      };
    }

    const invoice = await this.prisma.invoice.findUnique({
      where: { id: dto.invoiceId },
      include: { subscription: true },
    });

    if (!invoice) {
      throw new NotFoundException("Invoice not found.");
    }

    await this.assertLegacyBillingWrite(actor,invoice.accountId,{...invoice,invoiceId:invoice.id});
    if(await this.prisma.subscriptionChangeOrder.findFirst({where:{invoiceId:invoice.id}}))throw new BadRequestException("Use the existing quotation recovery flow.");

    payment = await this.prisma.appPayment.create({
      data: {
        accountId: invoice.accountId,
        subscriptionId: invoice.subscriptionId,
        invoiceId: invoice.id,
        amount: invoice.total,
        currency: invoice.currency,
        method,
        provider,
        status: "pending",
        payerName: dto.payerName || null,
        payerPhone: dto.payerPhone || null,
        payerEmail: dto.payerEmail || null,
        note:
          dto.note ||
          `Payment initiated for invoice ${invoice.invoiceNumber}`,
      },
      include: {
        invoice: true,
        subscription: { include: { plan: true } },
      },
    });

    if (provider !== "paystack") {
      return {
        payment,
        requiresPayment: true,
        message: "Manual payment pending.",
      };
    }

    if (!payment.payerEmail) {
      throw new BadRequestException(
        "Payer email is required for Paystack payments."
      );
    }

    const providerResponse =
      await this.paymentProviderService.initializePayment({
        accountId: payment.accountId,
        amount: payment.amount,
        currency: payment.currency,
        channel: method,
        provider: "paystack",
        paymentId: payment.id,
        invoiceId: payment.invoiceId || undefined,
        subscriptionId: payment.subscriptionId || undefined,
        payerName: payment.payerName || undefined,
        payerPhone: payment.payerPhone || undefined,
        payerEmail: payment.payerEmail,
        callbackUrl: this.getPaystackCallbackUrl() || undefined,
        metadata: {
          paymentId: payment.id,
          paystackMode: this.getPaystackMode(),
        },
      });

    const refreshed = await this.prisma.appPayment.update({
      where: { id: payment.id },
      data: {
        providerReference: providerResponse.providerReference,
      },
      include: {
        invoice: true,
        subscription: { include: { plan: true } },
      },
    });

    return {
      payment: refreshed,
      providerResponse,
      requiresPayment: true,
      authorizationUrl: providerResponse.authorizationUrl,
      message: "Redirect user to Paystack.",
    };
  }

  // =====================================================
  // MANUAL PAYMENT STATUS ACTIONS
  // =====================================================

  async confirmPayment(
    actor: AuthUser,
    id: string,
    dto: {
      providerReference?: string;
      receiptNumber?: string;
      note?: string;
      paidAt?: string;
    }
  ) {
    const existing = await this.prisma.appPayment.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new NotFoundException("Payment not found.");
    }

    await this.assertLegacyBillingWrite(actor,existing.accountId,existing);
    if(await this.prisma.subscriptionChangeOrder.findFirst({where:{paymentId:existing.id}}))throw new BadRequestException("Use verified checkout recovery for quotation payments.");

    return this.markPaymentPaid(existing.id, {
      providerReference:
        dto.providerReference || existing.providerReference || undefined,
      receiptNumber: dto.receiptNumber || existing.receiptNumber || undefined,
      paidAt: dto.paidAt || new Date(),
      note: dto.note || existing.note || undefined,
    });
  }

  async failPayment(
    actor: AuthUser,
    id: string,
    dto: {
      note?: string;
      providerReference?: string;
    }
  ) {
    const existing = await this.prisma.appPayment.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new NotFoundException("Payment not found.");
    }

    await this.assertLegacyBillingWrite(actor,existing.accountId,existing);
    if(await this.prisma.subscriptionChangeOrder.findFirst({where:{paymentId:existing.id}}))throw new BadRequestException("Use verified checkout recovery for quotation payments.");

    return this.markPaymentFailed(existing.id, {
      providerReference:
        dto.providerReference || existing.providerReference || undefined,
      note: dto.note || existing.note || "Payment failed.",
    });
  }

  async cancelPayment(
    actor: AuthUser,
    id: string,
    dto: { note?: string }
  ) {
    const existing = await this.prisma.appPayment.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new NotFoundException("Payment not found.");
    }

    await this.assertLegacyBillingWrite(actor,existing.accountId,existing);
    if(await this.prisma.subscriptionChangeOrder.findFirst({where:{paymentId:existing.id}}))throw new BadRequestException("Use verified checkout recovery for quotation payments.");

    return this.prisma.appPayment.update({
      where: { id },
      data: {
        status: "cancelled",
        note:
          dto.note || existing.note || "Payment cancelled.",
      },
    });
  }

  // =====================================================
  // SUBSCRIPTIONS
  // =====================================================

  async listSubscriptions(actor: AuthUser, accountId?: string) {
    if (isDeveloper(actor.role)) {
      return this.prisma.accountSubscription.findMany({
        where: accountId ? { accountId } : {},
        include: {
          account: true,
          plan: true,
        },
        orderBy: { updatedAt: "desc" },
      });
    }

    return this.prisma.accountSubscription.findMany({
      where: { accountId: actor.accountId },
      include: { plan: true },
      orderBy: { updatedAt: "desc" },
    });
  }

  async createSubscription(
    actor: AuthUser,
    dto: CreateSubscriptionDto
  ) {
    this.developerOnly(actor);

    return this.prisma.accountSubscription.upsert({
      where: { accountId: dto.accountId },
      update: {
        planId: dto.planId,
        status: dto.status || "active",
        billingCycle: dto.billingCycle || "monthly",
      },
      create: {
        accountId: dto.accountId,
        planId: dto.planId,
        status: dto.status || "active",
        billingCycle: dto.billingCycle || "monthly",
      },
      include: {
        account: true,
        plan: true,
      },
    });
  }

  async updateSubscription(
    actor: AuthUser,
    id: string,
    dto: UpdateSubscriptionDto
  ) {
    this.developerOnly(actor);

    return this.prisma.accountSubscription.update({
      where: { id },
      data: { ...dto },
    });
  }

  // =====================================================
  // INVOICES
  // =====================================================

  async listInvoices(actor: AuthUser, accountId?: string) {
    const target = accountId || actor.accountId;

    assertSameAccountOrDeveloper(actor, target);

    return this.prisma.invoice.findMany({
      where: { accountId: target },
      include: { payments: true },
      orderBy: { createdAt: "desc" },
    });
  }

  async createInvoice(actor: AuthUser, dto: CreateInvoiceDto) {
    await this.assertLegacyBillingWrite(actor,dto.accountId,dto);

    const total =
      Number(dto.subtotal || 0) -
      Number(dto.discount || 0) +
      Number(dto.tax || 0);

    return this.prisma.invoice.create({
      data: {
        accountId: dto.accountId,
        subscriptionId: dto.subscriptionId,
        invoiceNumber: dto.invoiceNumber || `INV-${Date.now()}`,
        currency: dto.currency || "GHS",
        subtotal: dto.subtotal,
        discount: dto.discount || 0,
        tax: dto.tax || 0,
        total,
        status: dto.status || "draft",
        dueDate: dto.dueDate ? new Date(dto.dueDate) : undefined,
        note: dto.note,
      },
    });
  }

  async updateInvoice(
    actor: AuthUser,
    id: string,
    dto: UpdateInvoiceDto
  ) {
    const existing = await this.prisma.invoice.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new NotFoundException("Invoice not found.");
    }

    await this.assertLegacyBillingWrite(actor,existing.accountId,{subscriptionId:existing.subscriptionId,invoiceId:existing.id});
    if(dto.accountId!==undefined&&dto.accountId!==existing.accountId)throw new ForbiddenException("Cannot transfer invoice ownership.");
    await this.assertLegacyBillingWrite(actor,existing.accountId,dto);

    return this.prisma.invoice.update({
      where: { id },
      data: { ...dto },
    });
  }

  // =====================================================
  // PAYMENTS
  // =====================================================

  async listPayments(actor: AuthUser, accountId?: string) {
    const target = accountId || actor.accountId;

    assertSameAccountOrDeveloper(actor, target);

    return this.prisma.appPayment.findMany({
      where: { accountId: target },
      include: { invoice: true },
      orderBy: { createdAt: "desc" },
    });
  }

  async createPayment(actor: AuthUser, dto: CreatePaymentDto) {
    await this.assertLegacyBillingWrite(actor,dto.accountId,dto);

    return this.prisma.appPayment.create({
      data: { ...dto },
    });
  }

  async updatePayment(
    actor: AuthUser,
    id: string,
    dto: UpdatePaymentDto
  ) {
    const existing = await this.prisma.appPayment.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new NotFoundException("Payment not found.");
    }

    await this.assertLegacyBillingWrite(actor,existing.accountId,existing);
    if(await this.prisma.subscriptionChangeOrder.findFirst({where:{paymentId:existing.id}}))throw new BadRequestException("Quotation payments are managed by checkout.");
    if(dto.accountId!==undefined&&dto.accountId!==existing.accountId)throw new ForbiddenException("Cannot transfer payment ownership.");
    await this.assertLegacyBillingWrite(actor,existing.accountId,dto);

    return this.prisma.appPayment.update({
      where: { id },
      data: { ...dto },
    });
  }
}
