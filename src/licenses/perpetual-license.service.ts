import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { commercialMetadata } from "../billing/commercial-rules";

import type { AuthUser } from "../common/auth-user";
import { requireCommercialOperator } from "./commercial-operator";
import { ForbiddenException } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { EntitlementsService } from "../entitlements/entitlements.service";

import { LicenseCryptoService } from "./license-crypto.service";
import { LicensePolicyService } from "./license-policy.service";
import type { CreatePerpetualLicenseDto } from "./dto/create-perpetual-license.dto";

@Injectable()
export class PerpetualLicenseService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: LicenseCryptoService,
    private readonly policy: LicensePolicyService,
    private readonly entitlements: EntitlementsService,
  ) {}

  async issue(
    dto: CreatePerpetualLicenseDto,
    actor: AuthUser,
  ) {
    requireCommercialOperator(actor);
    const createdByUserId = actor.id;
    const plan =
      await this.prisma.subscriptionPlan.findUnique({
        where: { id: dto.planId },
      });

    if (!plan || !plan.active) {
      throw new NotFoundException(
        "Commercial plan not found or inactive.",
      );
    }

    const existingActive =
      await this.prisma.perpetualLicense.findFirst({
        where: {
          accountId: dto.accountId,
          status: {
            in: ["pending", "active"],
          },
        },
      });

    if (existingActive) {
      throw new ConflictException(
        "The account already has a pending or active perpetual licence.",
      );
    }

    const licenseKey =
      this.crypto.generateLicenseKey();

    const purchasedAt = new Date();
    const validationIntervalDays =
      dto.validationIntervalDays ??
      plan.validationIntervalDays ??
      null;

    const nextValidationAt =
      dto.requiresPeriodicValidation ??
      plan.requiresPeriodicValidation
        ? this.policy.nextValidationAt(
            purchasedAt,
            validationIntervalDays,
          )
        : null;

    const entitledVersion =
      dto.entitledVersion ??
      dto.purchasedVersion;

    const license =
      await this.prisma.$transaction(
        async (tx) => {
          const created =
            await tx.perpetualLicense.create({
              data: {
                accountId: dto.accountId,
                planId: dto.planId,

                licenseKeyHash:
                  this.crypto.hash(licenseKey),
                licenseKeyPrefix:
                  licenseKey.slice(0, 12),

                status: "active",

                purchasedVersion:
                  dto.purchasedVersion,
                entitledVersion,
                licensedMajorVersion:
                  dto.licensedMajorVersion ??
                  plan.licensedMajorVersion,

                maxSchools:
                  dto.maxSchools ??
                  plan.maxSchools,
                maxBranches:
                  dto.maxBranches ??
                  plan.maxBranches,
                maxUsers:
                  dto.maxUsers ??
                  plan.maxUsers,
                maxStudents:
                  dto.maxStudents ??
                  plan.maxStudents,
                maxTeachers:
                  dto.maxTeachers ??
                  plan.maxTeachers,

                deviceLimit:
                  dto.deviceLimit ??
                  plan.deviceLimit,
                activationLimit:
                  dto.activationLimit ??
                  plan.activationLimit,

                syncPolicy:
                  dto.syncPolicy ??
                  "platform_only",
                updatePolicy:
                  dto.updatePolicy ??
                  "version_locked",

                requiresPeriodicValidation:
                  dto.requiresPeriodicValidation ??
                  plan.requiresPeriodicValidation,

                validationIntervalDays,
                offlineGraceDays:
                  dto.offlineGraceDays ??
                  plan.offlineGraceDays,

                lastValidatedAt: purchasedAt,
                nextValidationAt,

                currency:
                  dto.currency?.trim().toUpperCase() ??
                  plan.currency,
                listAmount: dto.listAmount,
                discountAmount:
                  dto.discountAmount ?? 0,
                amountPaid: dto.amountPaid,

                purchasedAt,
                activatedAt: purchasedAt,

                privateOfferId:
                  dto.privateOfferId,
                pricingOverrideId:
                  dto.pricingOverrideId,
                createdByUserId,

                metadata:
                  dto.metadata as Prisma.InputJsonValue,
              },
            });

          await tx.licenseVersionEntitlement.create({
            data: {
              accountId: dto.accountId,
              licenseId: created.id,
              planId: dto.planId,
              version: entitledVersion,
              majorVersion:
                dto.licensedMajorVersion ??
                plan.licensedMajorVersion,
              minimumAppVersion:
                plan.minimumAppVersion,
              maximumAppVersion:
                plan.maximumAppVersion,
              status: "active",
              metadata: {
                source: "initial_purchase",
              },
            },
          });

          return created;
        },
      );

    await this.entitlements.rebuild(
      dto.accountId,
    );

    return {
      license,
      /**
       * This is the only response that includes the raw licence key.
       * Store or display it securely; only its hash is stored in PostgreSQL.
       */
      licenseKey,
    };
  }

  async getForAccount(accountId: string, actor: AuthUser) {
    if (actor.accountId !== accountId) requireCommercialOperator(actor);
    return this.prisma.perpetualLicense.findMany({
      where: { accountId },
      include: {
        plan: true,
        activations: true,
        devices: true,
        versionEntitlements: true,
        upgradeOffers: {
          orderBy: { createdAt: "desc" },
        },
      },
      orderBy: { createdAt: "desc" },
    });
  }

  private async reasonMetadata(tx: Prisma.TransactionClient, licenseId: string, key: "suspensionReason" | "revocationReason", reason?: string): Promise<Prisma.InputJsonObject | undefined> {
    if (!reason) return undefined;
    await tx.$queryRaw`SELECT "id" FROM "PerpetualLicense" WHERE "id" = ${licenseId} FOR UPDATE`;
    const current = await tx.perpetualLicense.findUnique({ where: { id: licenseId }, select: { metadata: true } });
    if (!current) throw new NotFoundException("License not found.");
    return { ...commercialMetadata(current.metadata), [key]: reason } as Prisma.InputJsonObject;
  }

  async suspend(
    licenseId: string,
    reason: string | undefined,
    actor: AuthUser,
  ) {
    requireCommercialOperator(actor);
    const license = await this.prisma.$transaction(async (tx) => {
      const metadata = await this.reasonMetadata(tx, licenseId, "suspensionReason", reason);
      return tx.perpetualLicense.update({
        where: { id: licenseId },
        data: { status: "suspended", suspendedAt: new Date(), metadata },
      });
    });

    await this.entitlements.rebuild(
      license.accountId,
    );

    return license;
  }

  async revoke(
    licenseId: string,
    reason: string | undefined,
    actor: AuthUser,
  ) {
    requireCommercialOperator(actor);
    const license =
      await this.prisma.$transaction(
        async (tx) => {
          const metadata = await this.reasonMetadata(tx, licenseId, "revocationReason", reason);
          const updated =
            await tx.perpetualLicense.update({
              where: { id: licenseId },
              data: {
                status: "revoked",
                revokedAt: new Date(),
                metadata,
              },
            });

          await tx.licenseActivation.updateMany({
            where: {
              licenseId,
              status: "active",
            },
            data: {
              status: "revoked",
              revokedAt: new Date(),
            },
          });

          await tx.licenseDevice.updateMany({
            where: {
              licenseId,
              status: "active",
            },
            data: {
              status: "revoked",
              revokedAt: new Date(),
            },
          });

          return updated;
        },
      );

    await this.entitlements.rebuild(
      license.accountId,
    );

    return license;
  }
}
