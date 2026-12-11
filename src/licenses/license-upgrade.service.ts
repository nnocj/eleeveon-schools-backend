import {
  BadRequestException,
  Injectable,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { readPurchasedFeatures } from "../billing/commercial-rules";
import { deploymentModeOf } from "../commercial/deployment-policy";
import { isNumericAppVersion, compareVersions, majorVersion } from "./utils/version.util";

import type { AuthUser } from "../common/auth-user";
import { requireCommercialOperator } from "./commercial-operator";
import { PrismaService } from "../prisma/prisma.service";
import { EntitlementsService } from "../entitlements/entitlements.service";

import type {
  CreateLicenseUpgradeOfferDto,
} from "./dto/create-upgrade-offer.dto";

const checkoutInclude = {license:{include:{versionEntitlements:true}},toPlan:true} as const;
type UpgradeRow = Prisma.LicenseUpgradeOfferGetPayload<{include:typeof checkoutInclude}>;
type VersionGrantQuote = {majorVersion:number;minimumAppVersion:string;maximumAppVersion:string};

@Injectable()
export class LicenseUpgradeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: EntitlementsService,
  ) {}

  async createOffer(
    dto: CreateLicenseUpgradeOfferDto,
    actor: AuthUser,
  ) {
    requireCommercialOperator(actor);
    const requestedByUserId = actor.id;
    const license =
      await this.prisma.perpetualLicense.findFirst({
        where: {
          id: dto.licenseId,
          accountId: dto.accountId,
        },
        include:{versionEntitlements:true},
      });

    if (!license) {
      throw new NotFoundException(
        "Perpetual licence not found.",
      );
    }

    if (license.acquisitionMode === "subscription") throw new BadRequestException("Use dedicated renewable subscription upgrades; current purchased rights are protected.");
    if (license.status !== "active" || license.balanceRemaining > 0 || license.revokedAt || license.suspendedAt) {
      throw new BadRequestException("An active, settled licence is required for upgrades.");
    }
    if (dto.fromPlanId && dto.fromPlanId !== license.planId || dto.fromVersion && dto.fromVersion !== license.entitledVersion) {
      throw new BadRequestException("Upgrade source does not match the current licence.");
    }
    if (dto.toPlanId !== license.planId && readPurchasedFeatures(license) !== undefined) throw new BadRequestException("Purchased feature rights require an explicit feature migration before changing packages.");
    const target = await this.prisma.subscriptionPlan.findUnique({where:{id:dto.toPlanId}});
    if (!target || target.productCode !== license.productCode) throw new BadRequestException("Upgrade product mismatch.");
    if (deploymentModeOf(target.deploymentMode) !== deploymentModeOf(license.deploymentMode)) throw new BadRequestException("Upgrade cannot change the deployment mode without migration.");
    if (dto.upgradeType === "connected_migration") throw new BadRequestException("Connected migration requires a verified data migration, not a licence upgrade.");
    if (dto.upgradeType === "version" && (!dto.toVersion || !isNumericAppVersion(dto.toVersion))) throw new BadRequestException("Valid target version required.");
    if (!Number.isFinite(Date.parse(dto.quoteExpiresAt)) || Date.parse(dto.quoteExpiresAt) <= Date.now()) throw new BadRequestException("Upgrade offer expiry must be in the future.");
    const amountDue = Math.max(
      0,
      dto.baseAmount -
        (dto.discountAmount ?? 0) -
        (dto.creditAmount ?? 0) +
        (dto.taxAmount ?? 0),
    );

    const metadata = {...this.upgradeMetadata(dto.metadata)};
    // Never accept a caller-supplied managed-settlement marker.
    delete metadata.versionUpgradeV1;
    delete metadata.selfServiceUpgradeV1;
    const isVersionPilot = dto.upgradeType === 'version' && dto.toPlanId === license.planId;
    if (isVersionPilot) {
      if (!this.versionCheckoutEnabled()) throw new ForbiddenException('Major-version checkout pilot is disabled.');
      const grant=this.versionGrant(license,dto.toVersion,dto.newLimits,metadata.versionUpgradeRange);
      if (target.updatePolicy!=='version_locked'||license.updatePolicy!=='version_locked'||!target.active||target.licenseModel!=='perpetual'||target.deploymentMode!==license.licenseEdition||target.requiresPeriodicValidation||license.requiresPeriodicValidation||(target.syncPolicy==='disabled'?'disabled':'platform_only')!==license.syncPolicy) throw new BadRequestException('An unchanged version-locked Independent package is required.');
      if ((dto.currency?.trim().toUpperCase()??license.currency)!=='GHS'||!Number.isSafeInteger(amountDue)||amountDue<=0||amountDue>2147483647) throw new BadRequestException('Positive whole-GHS quotation required.');
      metadata.versionUpgradeV1=grant;
    }
    delete metadata.versionUpgradeRange;
    return this.prisma.licenseUpgradeOffer.create({
      data: {
        accountId: dto.accountId,
        licenseId: dto.licenseId,
        fromPlanId:
          dto.fromPlanId ?? license.planId,
        toPlanId: dto.toPlanId,
        upgradeType: dto.upgradeType,
        fromVersion:
          dto.fromVersion ??
          license.entitledVersion,
        toVersion: dto.toVersion,
        oldLimits:
          dto.oldLimits as Prisma.InputJsonValue,
        newLimits:
          dto.newLimits as Prisma.InputJsonValue,
        currency:
          dto.currency?.trim().toUpperCase() ??
          license.currency,
        baseAmount: dto.baseAmount,
        discountAmount:
          dto.discountAmount ?? 0,
        creditAmount:
          dto.creditAmount ?? 0,
        taxAmount: dto.taxAmount ?? 0,
        amountDue,
        status:
          amountDue === 0
            ? "paid"
            : "quoted",
        calculation: (dto.calculation ??
          {}) as Prisma.InputJsonValue,
        quoteExpiresAt:
          new Date(dto.quoteExpiresAt),
        paidAt:
          amountDue === 0
            ? new Date()
            : undefined,
        requestedByUserId,
        metadata:
          metadata as Prisma.InputJsonValue,
      },
    });
  }

  async markPaymentPending(
    offerId: string,
    invoiceId: string,
    paymentId: string,
  ) {
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`eleeveon-upgrade:${offerId}`}))`;
      const offer = await tx.licenseUpgradeOffer.findUnique({where:{id:offerId}});
      if (!offer) throw new NotFoundException("Licence upgrade offer not found.");
      if (this.upgradeMetadata(offer.metadata).versionUpgradeV1) throw new BadRequestException("Use verified pilot checkout to settle this version quotation.");
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`eleeveon-license:${offer.licenseId}`}))`;
      const sourceLicense=await tx.perpetualLicense.findUnique({where:{id:offer.licenseId},select:{acquisitionMode:true}});
      if(!sourceLicense||sourceLicense.acquisitionMode==='subscription')throw new BadRequestException('Use dedicated renewable subscription upgrades.');
      if (offer.status === "payment_pending" && offer.invoiceId === invoiceId && offer.paymentId === paymentId) return offer;
      if (offer.status !== "quoted" || offer.quoteExpiresAt <= new Date() || offer.paymentId || offer.invoiceId) throw new BadRequestException("Upgrade is not payable.");
      const payment = await tx.appPayment.findFirst({where:{id:paymentId, invoiceId, accountId:offer.accountId, amount:offer.amountDue, currency:offer.currency}});
      if (!payment || (payment.metadata as {licenseUpgradeOfferId?:unknown}|null)?.licenseUpgradeOfferId !== offer.id) throw new BadRequestException("Dedicated upgrade payment required.");
      return tx.licenseUpgradeOffer.update({where:{id:offerId},data:{status:"payment_pending",invoiceId,paymentId}});
    });
  }

  async markPaid(
    offerId: string,
    paymentId: string | undefined,
    actor: AuthUser,
  ) {
    requireCommercialOperator(actor);
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`eleeveon-upgrade:${offerId}`}))`;
      const offer = await tx.licenseUpgradeOffer.findUnique({ where: { id: offerId } });
      if (!offer) throw new NotFoundException("Licence upgrade offer not found.");
      if (this.upgradeMetadata(offer.metadata).versionUpgradeV1) throw new BadRequestException("Use verified pilot checkout to settle this version quotation.");
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`eleeveon-license:${offer.licenseId}`}))`;
      const sourceLicense=await tx.perpetualLicense.findUnique({where:{id:offer.licenseId},select:{acquisitionMode:true}});
      if(!sourceLicense||sourceLicense.acquisitionMode==='subscription')throw new BadRequestException('Use dedicated renewable subscription upgrades.');
      if (offer.status === "paid" && (!paymentId || offer.paymentId === paymentId)) return offer;
      if (!["quoted", "payment_pending"].includes(offer.status)) throw new BadRequestException("Upgrade is not payable.");
      if (offer.quoteExpiresAt <= new Date()) throw new BadRequestException("Upgrade offer has expired.");
      if (offer.amountDue > 0) {
        if (!paymentId || (offer.paymentId && offer.paymentId !== paymentId)) throw new BadRequestException("A dedicated upgrade payment is required.");
        const payment = await tx.appPayment.findFirst({ where: {
          id: paymentId, accountId: offer.accountId, status: "paid", currency: offer.currency, amount: offer.amountDue,
        }});
        // Generic paid subscription, outright or installment payments are not upgrade receipts.
        const metadata = payment?.metadata as {licenseUpgradeOfferId?: unknown}|null|undefined;
        if (!payment || !payment.paidAt || payment.subscriptionId || payment.purchaseAgreementId || payment.licenseInstallmentId ||
            (payment.perpetualLicenseId && payment.perpetualLicenseId !== offer.licenseId) ||
            metadata?.licenseUpgradeOfferId !== offer.id || (offer.invoiceId && payment.invoiceId !== offer.invoiceId)) {
          throw new BadRequestException("Matching dedicated upgrade payment not found; reconcile the payment before applying.");
        }
      }
      return tx.licenseUpgradeOffer.update({where:{id:offerId},data:{status:"paid",paidAt:new Date(),paymentId:offer.amountDue>0?paymentId:undefined}});
    });
  }

  async apply(
    offerId: string,
    actor: AuthUser,
  ) {
    requireCommercialOperator(actor);
    const appliedByUserId = actor.id;
    const updated = await this.prisma.$transaction(async tx => {
          await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`eleeveon-upgrade:${offerId}`}))`;
          const initial = await tx.licenseUpgradeOffer.findUnique({where:{id:offerId}});
          if (!initial) throw new NotFoundException("Licence upgrade offer not found.");
          await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`eleeveon-license:${initial.licenseId}`}))`;
          const offer = await tx.licenseUpgradeOffer.findUnique({where:{id:offerId},include:{license:true,toPlan:true}});
          if (!offer) throw new NotFoundException("Licence upgrade offer not found.");
      if (this.upgradeMetadata(offer.metadata).versionUpgradeV1) throw new BadRequestException("Use verified pilot checkout to settle this version quotation.");
          if (offer.license.acquisitionMode === "subscription") throw new BadRequestException("Use dedicated renewable subscription upgrades; current purchased rights are protected.");
          if (offer.status === "applied") return offer;
          if (offer.status !== "paid") throw new BadRequestException("Licence upgrade must be paid before it can be applied.");
          if (offer.amountDue > 0) {
            if (!offer.paymentId) throw new BadRequestException("Paid upgrade has no payment reference; reconcile before applying.");
            const payment = await tx.appPayment.findFirst({where:{id:offer.paymentId,accountId:offer.accountId,status:"paid",currency:offer.currency,amount:offer.amountDue}});
            if (!payment || !payment.paidAt || payment.subscriptionId || payment.purchaseAgreementId || payment.licenseInstallmentId ||
                (payment.perpetualLicenseId && payment.perpetualLicenseId !== offer.licenseId) ||
                (payment.metadata as {licenseUpgradeOfferId?:unknown}|null)?.licenseUpgradeOfferId !== offer.id ||
                (offer.invoiceId && payment.invoiceId !== offer.invoiceId)) throw new BadRequestException("Dedicated paid upgrade receipt unavailable; reconcile before applying.");
          }
          if (offer.license.accountId !== offer.accountId || offer.license.status !== "active" || offer.license.balanceRemaining > 0 || offer.license.revokedAt || offer.license.suspendedAt ||
              offer.fromPlanId !== offer.license.planId || offer.fromVersion !== offer.license.entitledVersion || offer.toPlan.productCode !== offer.license.productCode ||
              deploymentModeOf(offer.toPlan.deploymentMode) !== deploymentModeOf(offer.license.deploymentMode)) {
            throw new BadRequestException("Upgrade source changed or licence unavailable; reconcile before applying.");
          }
          if (offer.toPlanId !== offer.license.planId && readPurchasedFeatures(offer.license) !== undefined) {
            throw new BadRequestException("Purchased feature rights require an explicit feature migration before changing packages.");
          }
          if (offer.upgradeType === "connected_migration") throw new BadRequestException("Verified data migration required.");
          if (offer.upgradeType === "version" && (!offer.toVersion || !isNumericAppVersion(offer.toVersion))) throw new BadRequestException("Valid target version required.");
          if (offer.upgradeType!=="version" && (offer.toPlan.licensedMajorVersion!==offer.license.licensedMajorVersion || (offer.toVersion && offer.toVersion!==offer.license.entitledVersion))) throw new BadRequestException("Capacity upgrade cannot change purchased version rights; reconcile before applying.");
          const limits = this.numberMap(offer.newLimits);
            await tx.perpetualLicense.update({
              where: { id: offer.licenseId },
              data: {
                planId: offer.toPlanId,
                entitledVersion:
                  offer.toVersion ??
                  offer.license
                    .entitledVersion,
                licensedMajorVersion:
                  offer.toPlan
                    .licensedMajorVersion,
                maxSchools:
                  limits.schools ??
                  offer.license.maxSchools,
                maxBranches:
                  limits.branches ??
                  offer.license.maxBranches,
                maxUsers:
                  limits.users ??
                  offer.license.maxUsers,
                maxStudents:
                  limits.students ??
                  offer.license.maxStudents,
                maxTeachers:
                  limits.teachers ??
                  offer.license.maxTeachers,
                deviceLimit:
                  limits.devices ??
                  offer.license.deviceLimit,
                activationLimit:
                  limits.activations ??
                  offer.license
                    .activationLimit,
                syncPolicy:
                  offer.toPlan.syncPolicy ===
                  "disabled"
                    ? "disabled"
                    : "platform_only",
                updatePolicy:
                  offer.toPlan.updatePolicy,
                upgradedAt: new Date(),
              },
            });

            if (offer.toVersion) {
              await tx.licenseVersionEntitlement.upsert({
                where: {
                  licenseId_version: {
                    licenseId: offer.licenseId,
                    version: offer.toVersion,
                  },
                },
                update: {
                  planId: offer.toPlanId,
                  majorVersion:
                    offer.toPlan
                      .licensedMajorVersion,
                  minimumAppVersion:
                    offer.toPlan
                      .minimumAppVersion,
                  maximumAppVersion:
                    offer.toPlan
                      .maximumAppVersion,
                  status: "active",
                },
                create: {
                  accountId: offer.accountId,
                  licenseId: offer.licenseId,
                  planId: offer.toPlanId,
                  version: offer.toVersion,
                  majorVersion:
                    offer.toPlan
                      .licensedMajorVersion,
                  minimumAppVersion:
                    offer.toPlan
                      .minimumAppVersion,
                  maximumAppVersion:
                    offer.toPlan
                      .maximumAppVersion,
                  status: "active",
                  metadata: {
                    source:
                      "upgrade_offer",
                    offerId: offer.id,
                  },
                },
              });
            }

          return tx.licenseUpgradeOffer.update({
            where: { id: offer.id },
            data: {
              status: "applied",
              appliedAt: new Date(),
              appliedByUserId,
            },
          });
        },
      );

    await this.entitlements.rebuild(
      updated.accountId,
    );

    return updated;
  }

  async cancel(offerId: string, actor: AuthUser) {
    requireCommercialOperator(actor);
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`eleeveon-upgrade:${offerId}`}))`;
      const existing = await tx.licenseUpgradeOffer.findUnique({where:{id:offerId}});
      if (!existing) throw new NotFoundException("Upgrade offer not found.");
      if (existing.status === "cancelled") return existing;
      if (existing.status !== "quoted" || existing.paymentId || existing.invoiceId) throw new BadRequestException("Only unpaid, unlinked quotes can be cancelled.");
      return tx.licenseUpgradeOffer.update({where:{id:offerId},data:{status:"cancelled"}});
    });
  }

  /** Staging-only acceptance of existing Developer-issued, same-plan upgrade offers. */
  private upgradeCheckoutKey() {
    const key = process.env.PAYSTACK_TEST_SECRET_KEY || process.env.PAYSTACK_SECRET_KEY;
    if (process.env.COMMERCIAL_UPGRADE_CHECKOUT_MODE !== 'test' || process.env.PAYSTACK_MODE !== 'test' || !key?.startsWith('sk_test_')) return null;
    return key;
  }
  private async checkoutOwner(db: Prisma.TransactionClient, actor: AuthUser) {
    if (!actor?.accountId || !actor.id || actor.active === false || !['owner','super_admin','school_owner','account_owner'].includes(actor.activeRole ?? actor.role)) throw new ForbiddenException('Select the Owner workspace.');
    const user=await db.appUser.findFirst({where:{id:actor.id,accountId:actor.accountId,active:true},include:{account:true,memberships:{where:{active:true,accountId:actor.accountId,status:'active'}}}});
    if (!user || user.account.status!=='active' || !user.memberships.some(m=>['owner','super_admin','school_owner','account_owner'].includes(m.role))) throw new ForbiddenException('Active account owner required.');
    return user;
  }
  private readonly upgradeFields = {students:'maxStudents',schools:'maxSchools',branches:'maxBranches',users:'maxUsers',teachers:'maxTeachers',devices:'deviceLimit',activations:'activationLimit'} as const;
  private versionCheckoutEnabled() {
    return !!this.upgradeCheckoutKey() && process.env.COMMERCIAL_MAJOR_VERSION_CHECKOUT_MODE==='test';
  }
  private versionGrant(l:UpgradeRow['license'], version:unknown, limits:unknown, range:unknown):VersionGrantQuote {
    const r=this.upgradeMetadata(range);
    const canonical=(v:unknown):v is string=>isNumericAppVersion(v)&&/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v);
    if(!canonical(version)||!canonical(r.minimumAppVersion)||!canonical(r.maximumAppVersion))throw new BadRequestException('Explicit numeric target and version range required.');
    const major=majorVersion(version);
    if(!Number.isSafeInteger(l.licensedMajorVersion)||major<=l.licensedMajorVersion!||major>2147483647||majorVersion(r.minimumAppVersion)!==major||majorVersion(r.maximumAppVersion)!==major||compareVersions(r.minimumAppVersion,version)>0||compareVersions(version,r.maximumAppVersion)>0)throw new BadRequestException('Target must be a new major within its quoted range.');
    if(l.status!=='active'||l.revokedAt||l.suspendedAt||l.balanceRemaining!==0||l.ownershipStatus!=='completed'||!l.ownershipCompletedAt||!['outright','installment'].includes(l.acquisitionMode)||l.productCode!=='eleeveon_schools'||l.deploymentMode!=='offline_local'||!['independent_essentials','independent_multi_device'].includes(l.licenseEdition??'')||l.updatePolicy!=='version_locked'||l.requiresPeriodicValidation)throw new BadRequestException('Settled Independent ownership required.');
    if(limits!=null&&(typeof limits!=='object'||Array.isArray(limits)||Object.keys(limits).length))throw new BadRequestException('Version quotation must not change capacity.');
    const rows=l.versionEntitlements??[];
    const current=rows.filter(row=>row.version===l.entitledVersion&&row.majorVersion===l.licensedMajorVersion&&row.accountId===l.accountId&&row.licenseId===l.id&&row.productCode===l.productCode);
    const row=current[0];
    if(current.length!==1||!row||row.status!=='active'||row.expiresAt!==null||!isNumericAppVersion(row.minimumAppVersion)||!isNumericAppVersion(row.maximumAppVersion)||majorVersion(row.minimumAppVersion)!==l.licensedMajorVersion||majorVersion(row.maximumAppVersion)!==l.licensedMajorVersion||!isNumericAppVersion(l.entitledVersion)||majorVersion(l.entitledVersion)!==l.licensedMajorVersion||[row.minimumAppVersion,row.maximumAppVersion].some(v=>v!==null&&!isNumericAppVersion(v))||(row.minimumAppVersion&&row.maximumAppVersion&&compareVersions(row.minimumAppVersion,row.maximumAppVersion)>0)||(row.minimumAppVersion&&compareVersions(l.entitledVersion,row.minimumAppVersion)<0)||(row.maximumAppVersion&&compareVersions(l.entitledVersion,row.maximumAppVersion)>0))throw new BadRequestException('A valid explicit permanent source version entitlement is required.');
    if(rows.some(row=>row.majorVersion===major||isNumericAppVersion(row.version)&&majorVersion(row.version)===major))throw new BadRequestException('Target major already recorded; reconcile existing rights.');
    return {majorVersion:major,minimumAppVersion:r.minimumAppVersion,maximumAppVersion:r.maximumAppVersion};
  }
  private upgradeSnapshot(offer: UpgradeRow) {
    const l=offer.license,p=offer.toPlan;
    const isVersion=offer.upgradeType==='version';
    if(l.accountId!==offer.accountId || l.status!=='active' || l.revokedAt || l.suspendedAt || l.balanceRemaining!==0 || l.ownershipStatus!=='completed' || !l.ownershipCompletedAt || !['outright','installment'].includes(l.acquisitionMode) || l.productCode!=='eleeveon_schools' || l.deploymentMode!=='offline_local' || !['independent_essentials','independent_multi_device'].includes(l.licenseEdition??'') || offer.fromPlanId!==l.planId || offer.toPlanId!==l.planId || offer.fromVersion!==l.entitledVersion || !p.active || p.productCode!==l.productCode || p.licenseModel!=='perpetual' || p.deploymentMode!==l.licenseEdition || (!isVersion&&p.licensedMajorVersion!==l.licensedMajorVersion) || p.updatePolicy!==l.updatePolicy || p.requiresPeriodicValidation!==l.requiresPeriodicValidation || (p.syncPolicy==='disabled'?'disabled':'platform_only')!==l.syncPolicy) throw new BadRequestException('Upgrade requires an unchanged, settled Independent package.');
    if(offer.currency!=='GHS' || !Number.isSafeInteger(offer.amountDue) || offer.amountDue<=0 || offer.amountDue>Math.floor(Number.MAX_SAFE_INTEGER/100)) throw new BadRequestException('Positive whole-GHS quotation required.');
    if(isVersion){
      if(!this.versionCheckoutEnabled())throw new ForbiddenException('Major-version checkout pilot is disabled.');
      const stored=this.upgradeMetadata(offer.metadata).versionUpgradeV1;
      const grant=this.versionGrant(l,offer.toVersion,offer.newLimits,stored);
      if(this.upgradeMetadata(stored).majorVersion!==grant.majorVersion)throw new BadRequestException('Invalid stored version quotation.');
      const source=l.versionEntitlements.find(r=>r.version===l.entitledVersion&&r.majorVersion===l.licensedMajorVersion&&r.accountId===l.accountId&&r.licenseId===l.id&&r.productCode===l.productCode)!;
      return {offerId:offer.id,accountId:offer.accountId,licenseId:l.id,planId:l.planId,planRevision:p.updatedAt.toISOString(),sourceVersion:l.entitledVersion,sourceMajor:l.licensedMajorVersion,sourceLimits:Object.fromEntries(Object.entries(this.upgradeFields).map(([k,f])=>[k,l[f]])),version:offer.toVersion!,limits:{},amount:offer.amountDue,currency:offer.currency,type:offer.upgradeType,expires:offer.quoteExpiresAt.toISOString(),versionGrant:grant,sourceGrant:{id:source.id,minimumAppVersion:source.minimumAppVersion,maximumAppVersion:source.maximumAppVersion,expiresAt:source.expiresAt}};
    }
    if(!['capacity','device_limit'].includes(offer.upgradeType)) throw new BadRequestException('Unsupported self-service upgrade type.');
    const raw=offer.newLimits;
    if(raw!==null && (typeof raw!=='object'||Array.isArray(raw))) throw new BadRequestException('Invalid allowance quotation.');
    const limits:Record<string,number>={};
    for(const [k,v] of Object.entries(raw??{}).sort(([a],[b])=>a.localeCompare(b))){
      if(!Object.prototype.hasOwnProperty.call(this.upgradeFields,k)) throw new BadRequestException('Unknown allowance.');
      const field=this.upgradeFields[k as keyof typeof this.upgradeFields];
      const previous=l[field];
      if(typeof v!=='number'||!Number.isSafeInteger(v)||v<1||v>2147483647||previous===null||v<previous) throw new BadRequestException('Upgrade cannot reduce or replace an unlimited allowance.');
      if((offer.upgradeType==='device_limit')!==['devices','activations'].includes(k)) throw new BadRequestException('Allowance does not match upgrade type.');
      if(v>previous) limits[k]=v;
    }
    const version=offer.toVersion??l.entitledVersion;
    if(version!==l.entitledVersion||!Object.keys(limits).length) throw new BadRequestException('Quote must increase the selected allowance without changing version.');
    if(l.licenseEdition==='independent_essentials' && Object.keys(limits).some(k=>['devices','activations'].includes(k))) throw new BadRequestException('Essentials device upgrades require a separate edition change.');
    // Lock the exact source rights, plan revision and quoted result; do not reprice from the browser.
    return {offerId:offer.id,accountId:offer.accountId,licenseId:l.id,planId:l.planId,planRevision:p.updatedAt.toISOString(),sourceVersion:l.entitledVersion,sourceMajor:l.licensedMajorVersion,sourceLimits:Object.fromEntries(Object.entries(this.upgradeFields).map(([k,f])=>[k,l[f]])),version,limits,amount:offer.amountDue,currency:offer.currency,type:offer.upgradeType,expires:offer.quoteExpiresAt.toISOString()};
  }
  private async checkoutOffer(tx:Prisma.TransactionClient, id:string, accountId:string) {
    const offer=await tx.licenseUpgradeOffer.findFirst({where:{id,accountId},include:checkoutInclude});
    if(!offer) throw new NotFoundException('Upgrade quotation not found.');
    return offer;
  }
  private upgradeMetadata(value:unknown):Record<string,unknown>{return value && typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};}
  private async lockCheckout(tx:Prisma.TransactionClient,id:string,accountId:string){
    await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`eleeveon-upgrade:${id}`}))`;
    const initial=await this.checkoutOffer(tx,id,accountId);
    await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`eleeveon-license:${initial.licenseId}`}))`;
    return this.checkoutOffer(tx,id,accountId);
  }
  async ownedUpgradeQuotes(actor:AuthUser){
    await this.checkoutOwner(this.prisma,actor);
    const enabled=!!this.upgradeCheckoutKey();
    const rows=await this.prisma.licenseUpgradeOffer.findMany({where:{accountId:actor.accountId,status:{in:['quoted','payment_pending','applied']}},include:checkoutInclude,orderBy:{createdAt:'desc'},take:100});
    return {accountId:actor.accountId,enabled,offers:rows.map(o=>{
      let eligible=false;let versionRange:VersionGrantQuote|undefined;try{const snap=this.upgradeSnapshot(o);eligible=true;versionRange=snap.versionGrant;}catch{}
      const managed=this.upgradeMetadata(o.metadata).selfServiceUpgradeV1===true;
      return {id:o.id,licenseId:o.licenseId,packageName:o.toPlan.name,type:o.upgradeType,versionRange,fromVersion:o.fromVersion,toVersion:o.toVersion,newLimits:o.newLimits,amount:o.amountDue,currency:o.currency,status:o.status,expiresAt:o.quoteExpiresAt,paymentId:managed?o.paymentId:null,canStart:enabled&&eligible&&o.status==='quoted'&&o.quoteExpiresAt>new Date()&&!o.invoiceId&&!o.paymentId,canResume:enabled&&managed&&eligible&&o.status==='payment_pending'&&o.quoteExpiresAt>new Date()&&!!o.paymentId,canRecover:enabled&&managed&&['payment_pending','applied'].includes(o.status)&&!!o.paymentId};
    })};
  }
  async startOwnedUpgrade(actor:AuthUser,id:string){
    const key=this.upgradeCheckoutKey();if(!key)throw new ForbiddenException('Upgrade checkout is disabled.');
    const base=new URL(process.env.ELEEVEON_PUBLIC_FRONTEND_URL||'https://invalid.invalid');
    if(!process.env.ELEEVEON_PUBLIC_FRONTEND_URL||base.protocol!=='https:'||base.username||base.password||base.pathname!=='/'||base.search||base.hash)throw new BadRequestException('Secure frontend callback is not configured.');
    const result=await this.prisma.$transaction(async tx=>{
      const user=await this.checkoutOwner(tx,actor);
      const offer=await this.lockCheckout(tx,id,actor.accountId);
      if(offer.status==='payment_pending'&&offer.paymentId&&this.upgradeMetadata(offer.metadata).selfServiceUpgradeV1===true){
        const p=await tx.appPayment.findFirst({where:{id:offer.paymentId,accountId:actor.accountId,method:'independent_upgrade',provider:'paystack'}});
        if(!p||p.status!=='pending'||offer.quoteExpiresAt<=new Date()||this.upgradeMetadata(p.metadata).snapshot!==JSON.stringify(this.upgradeSnapshot(offer)))throw new BadRequestException('Payment requires reconciliation. Verify the existing reference.');return {payment:p,created:false};
      }
      if(offer.status!=='quoted'||offer.quoteExpiresAt<=new Date()||offer.paymentId||offer.invoiceId)throw new BadRequestException('Quotation is not payable.');
      const snapshot=this.upgradeSnapshot(offer);
      if(await tx.licenseUpgradeOffer.findFirst({where:{licenseId:offer.licenseId,status:{in:['payment_pending','paid']},NOT:{id:offer.id}}}))throw new BadRequestException('Resolve the other upgrade before paying.');
      if(!user.email)throw new BadRequestException('Owner email required.');
      const invoice=await tx.invoice.create({data:{accountId:offer.accountId,perpetualLicenseId:offer.licenseId,invoiceNumber:`UPG-${offer.id}`,currency:'GHS',subtotal:offer.amountDue,total:offer.amountDue,balance:offer.amountDue,status:'issued',metadata:{selfServiceUpgradeV1:true,licenseUpgradeOfferId:offer.id}}});
      const payment=await tx.appPayment.create({data:{accountId:offer.accountId,perpetualLicenseId:offer.licenseId,invoiceId:invoice.id,amount:offer.amountDue,currency:'GHS',method:'independent_upgrade',provider:'paystack',status:'pending',payerEmail:user.email,metadata:{licenseUpgradeOfferId:offer.id,mode:'test',snapshot:JSON.stringify(snapshot)}}});
      await tx.licenseUpgradeOffer.update({where:{id:offer.id},data:{status:'payment_pending',paymentId:payment.id,invoiceId:invoice.id,metadata:{...this.upgradeMetadata(offer.metadata),selfServiceUpgradeV1:true} as Prisma.InputJsonObject}});
      return {payment,created:true};
    });
    const p=result.payment;
    const safeUrl=(url:unknown)=>{try{const u=new URL(String(url));return u.protocol==='https:'&&u.hostname==='checkout.paystack.com'&&!u.username&&!u.password&&!u.port?u.href:null;}catch{return null;}};
    if(!result.created)return {accountId:actor.accountId,paymentId:p.id,authorizationUrl:safeUrl(p.authorizationUrl),recoveryRequired:true};
    try{
      const response=await fetch('https://api.paystack.co/transaction/initialize',{method:'POST',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},body:JSON.stringify({email:p.payerEmail,amount:p.amount*100,currency:'GHS',reference:p.id,callback_url:new URL('/owner',base).href,metadata:{accountId:actor.accountId,licenseUpgradeOfferId:id,paymentId:p.id,purchaseType:'independent_upgrade',mode:'test'}})});
      const data=await response.json();const url=safeUrl(data?.data?.authorization_url);
      if(!response.ok||data?.status!==true||data?.data?.reference!==p.id||!url)throw Error('Unconfirmed checkout');
      await this.prisma.appPayment.update({where:{id:p.id},data:{authorizationUrl:url,providerReference:p.id}});
      return {accountId:actor.accountId,paymentId:p.id,authorizationUrl:url,recoveryRequired:false};
    }catch{throw new BadRequestException(`Checkout was not confirmed. Recover the existing quotation payment ${p.id}; do not pay again.`);}
  }
  private async assertUpgradeReference(db:Prisma.TransactionClient | PrismaService,p:{id:string;providerReference:string|null;amount:number;currency:string}){
    if(p.currency!=='GHS'||!Number.isSafeInteger(p.amount*100)||p.amount<=0||(p.providerReference!=null&&p.providerReference!==p.id))throw new BadRequestException('Payment reference or amount requires reconciliation.');
    if(await db.appPayment.findFirst({where:{providerReference:p.id,NOT:{id:p.id}},select:{id:true}}))throw new BadRequestException('Duplicate payment reference requires reconciliation.');
  }
  async verifyOwnedUpgrade(actor:AuthUser,id:string,expectedPaymentId?:string){
    const key=this.upgradeCheckoutKey();if(!key)throw new ForbiddenException('Upgrade checkout is disabled.');
    await this.checkoutOwner(this.prisma,actor);
    const initial=await this.checkoutOffer(this.prisma,id,actor.accountId);
    if(expectedPaymentId!==undefined&&initial.paymentId!==expectedPaymentId)throw new BadRequestException("Upgrade payment reference requires reconciliation.");
    if(this.upgradeMetadata(initial.metadata).selfServiceUpgradeV1!==true||!initial.paymentId||!initial.invoiceId||!['payment_pending','applied'].includes(initial.status))throw new BadRequestException('No recoverable checkout.');
    const payment=await this.prisma.appPayment.findFirst({where:{id:initial.paymentId,accountId:actor.accountId,invoiceId:initial.invoiceId,perpetualLicenseId:initial.licenseId,method:'independent_upgrade',provider:'paystack'}});
    if(!payment)throw new BadRequestException('Payment requires reconciliation.');
    await this.assertUpgradeReference(this.prisma,payment);
    if(!['pending','paid'].includes(payment.status))throw new BadRequestException('Payment status requires reconciliation.');
    const meta=this.upgradeMetadata(payment.metadata);
    if(meta.licenseUpgradeOfferId!==id||meta.mode!=='test')throw new BadRequestException('Payment environment mismatch.');
    const res=await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(payment.id)}`,{headers:{Authorization:`Bearer ${key}`}});
    const data=await res.json();const v=data?.data;const m=this.upgradeMetadata(v?.metadata);
    const paidAt=new Date(v?.paid_at??'');
    if(!res.ok||data?.status!==true||v?.status!=='success'||v.domain!=='test'||v.reference!==payment.id||v.currency!=='GHS'||v.amount!==payment.amount*100||m.accountId!==actor.accountId||m.licenseUpgradeOfferId!==id||m.paymentId!==payment.id||m.purchaseType!=='independent_upgrade'||m.mode!=='test'||typeof v.paid_at!=='string'||!Number.isFinite(paidAt.getTime())||+paidAt>Date.now())throw new BadRequestException('Verified matching payment not available. Recover the same quotation; do not pay again.');
    const applied=await this.prisma.$transaction(async tx=>{
      await this.checkoutOwner(tx,actor);const o=await this.lockCheckout(tx,id,actor.accountId);
      const p=await tx.appPayment.findFirst({where:{id:payment.id,accountId:actor.accountId,invoiceId:payment.invoiceId,perpetualLicenseId:o.licenseId,method:'independent_upgrade',provider:'paystack'}});
      if(!p||o.paymentId!==p.id||o.invoiceId!==p.invoiceId||p.amount!==payment.amount||p.currency!=='GHS'||JSON.stringify(p.metadata)!==JSON.stringify(payment.metadata)||this.upgradeMetadata(o.metadata).selfServiceUpgradeV1!==true)throw new BadRequestException('Payment changed; reconcile before applying.');
      await this.assertUpgradeReference(tx,p);
      if(o.status==='applied'&&p.status==='paid'){
        if(p.providerReference!==p.id||!p.paidAt||+p.paidAt!==+paidAt)throw new BadRequestException('Recorded upgrade receipt requires reconciliation.');
        return o;
      }
      if(o.status!=='payment_pending'||p.status!=='pending'||paidAt>o.quoteExpiresAt)throw new BadRequestException('Payment or quotation changed or expired. Contact support with the payment reference.');
      const snap=this.upgradeSnapshot(o);
      if(meta.snapshot!==JSON.stringify(snap)||snap.amount!==p.amount)throw new BadRequestException('Quoted rights changed. Contact support to reconcile this payment.');
      const invoice=await tx.invoice.findFirst({where:{id:o.invoiceId!,accountId:actor.accountId,perpetualLicenseId:o.licenseId,total:p.amount,currency:'GHS'}});
      if(!invoice||invoice.status!=='issued'||invoice.amountPaid!==0||invoice.balance!==p.amount||this.upgradeMetadata(invoice.metadata).licenseUpgradeOfferId!==id)throw new BadRequestException('Invoice changed; reconcile before applying.');
      const upgradeFields = this.upgradeFields;
      const limits=Object.fromEntries(Object.entries(snap.limits).map(([k,v])=>[upgradeFields[k as keyof typeof upgradeFields],v]));
      if(snap.versionGrant){
        await tx.licenseVersionEntitlement.create({data:{accountId:o.accountId,licenseId:o.licenseId,planId:o.license.planId,productCode:o.license.productCode,version:snap.version,...snap.versionGrant,status:'active',metadata:{source:'verified_version_upgrade',offerId:o.id,paymentId:p.id}}});
        await tx.perpetualLicense.update({where:{id:o.licenseId},data:{entitledVersion:snap.version,licensedMajorVersion:snap.versionGrant.majorVersion,upgradedAt:new Date()}});
      }else await tx.perpetualLicense.update({where:{id:o.licenseId},data:{...limits,entitledVersion:snap.version,upgradedAt:new Date()}});
      await tx.appPayment.update({where:{id:p.id},data:{status:'paid',paidAt,providerReference:p.id,receiptNumber:p.id}});
      await tx.invoice.update({where:{id:invoice.id},data:{status:'paid',paidAt,amountPaid:p.amount,balance:0}});
      return tx.licenseUpgradeOffer.update({where:{id},data:{status:'applied',paidAt,appliedAt:new Date(),appliedByUserId:actor.id}});
    });
    await this.entitlements.rebuild(applied.accountId);
    return {accountId:applied.accountId,offerId:applied.id,licenseId:applied.licenseId,status:'applied',paymentId:payment.id};
  }

  private numberMap(
    value: unknown,
  ): Record<string, number> {
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value)
    ) {
      return {};
    }

    const output: Record<string, number> = {};

    for (const [key, item] of Object.entries(
      value as Record<string, unknown>,
    )) {
      if (
        typeof item === "number" &&
        Number.isFinite(item)
      ) {
        output[key] = Math.max(
          0,
          Math.floor(item),
        );
      }
    }

    return output;
  }
}
