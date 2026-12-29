import {
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
  Injectable,
  Logger,
  UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { createHash, randomBytes } from "crypto";
import type { SchoolsGoogleProfile } from "./schools-google.service";
import * as bcrypt from "bcryptjs";

import type {
  AppRole,
} from "../common/roles";
import {
  normalizeRole,dedicatedPlatformIdentityValid,
} from "../common/roles";
import { configuredTrialData, configuredIndependentTrialData } from "../billing/commercial-trial";
import { commercialMetadata, PUBLISHED_COMMERCIAL_KEY } from "../billing/commercial-rules";
import { PrismaService } from "../prisma/prisma.service";
import { EntitlementResolverService } from "../entitlements/entitlement-resolver.service";
import {
  LoginDto,
  RegisterDto,
} from "./dto/auth.dto";

import { readRequestAuthorization } from "./request-authorization";
import { SESSION_USER_SELECT, SESSION_MEMBERSHIP_SELECT, loadPermissionRevision } from "./authorization-revision";

export type LightweightMembership = {
  id: string;
  accountId: string;
  role: AppRole;

  schoolId: string | null;
  branchId: string | null;

  teacherId: string | null;
  studentId: string | null;
  parentId: string | null;

  active: boolean;
  status: string | null;
  isDefault: boolean;
};

export type AuthenticatedSessionActor = {
  id: string;
  accountId: string;
  email: string;
  phone?: string | null;

  /**
   * Backward-compatible account fallback role.
   * Multi-role authorization should also inspect `memberships`.
   */
  role: AppRole;

  fullName: string;
  active?: boolean;
  lastLoginAt?: Date | string | null;

  activeMembershipId?: string | null;
  activeRole?: AppRole | null;
  schoolId?: string | null;
  branchId?: string | null;
  teacherId?: string | null;
  studentId?: string | null;
  parentId?: string | null;

  account: {
    id: string;
    name: string;
    email?: string | null;
    phone?: string | null;
    country?: string | null;
    currency?: string | null;
    status: string;
  };

  memberships: LightweightMembership[];
  membershipRevision: string;
  permissionsRevision: string;
  sessionRevision: string;
  browserSessionExpiresAt?: number;
};

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly entitlementResolver: EntitlementResolverService,
  ) {}

  private jwtSecret(): string {
    const secret =
      this.config.get<string>("JWT_SECRET");

    if (!secret) {
      throw new Error(
        "JWT_SECRET is required.",
      );
    }

    return secret;
  }

  private requireRole(
    role: string | null | undefined,
    message = "Invalid or unsupported user role.",
  ): AppRole {
    const normalized =
      normalizeRole(role);

    if (!normalized) {
      throw new UnauthorizedException(
        message,
      );
    }

    return normalized;
  }

  async register(dto: RegisterDto) {
    return this.registerInternal(dto);
  }

  async registerWithGoogle(profile: SchoolsGoogleProfile, dto: { accountName: string; phone?: string; selectedBillingCycle?: string; selectedPlanId?: string; commercialTrial?: Record<string, unknown> }) {
    if (dto.accountName.trim().length < 2)
      throw new BadRequestException("Enter a school or business account name.");
    if (!profile.emailAuthoritative)
      throw new BadRequestException("Use a Gmail or Google Workspace address, or register with email and password.");
    if (await this.prisma.schoolsGoogleIdentity.findUnique({ where: { subject: profile.subject } }))
      throw new BadRequestException("This Google account is already registered. Use Google sign-in.");
    if (await this.prisma.appUser.findFirst({ where: { email: { equals: profile.email, mode: "insensitive" } }, select: { id: true } }))
      throw new BadRequestException("This email is already registered. Use your original sign-in method.");
    return this.registerInternal({
      accountName: dto.accountName, fullName: profile.fullName, email: profile.email,
      password: randomBytes(32).toString("base64url"),
      selectedPlanId: dto.selectedPlanId, commercialTrial: dto.commercialTrial,
      phone: dto.phone, selectedBillingCycle: dto.selectedBillingCycle,
    }, profile);
  }

  private requireGoogleLinkEnabled() {
    if (process.env.SCHOOLS_GOOGLE_AUTH_ENABLED !== "true" ||
        process.env.SCHOOLS_GOOGLE_LINK_ENABLED !== "true")
      throw new ServiceUnavailableException("Google account linking is not enabled.");
  }

  async googleLinkStatus(actor: AuthenticatedSessionActor) {
    this.requireGoogleLinkEnabled();
    const user = await this.prisma.appUser.findFirst({
      where: { id: actor.id, accountId: actor.accountId, active: true,
        account: { status: "active" }, memberships: { some: { active: true, status: "active", accountId: actor.accountId } } },
      select: { id: true, googleIdentity: { select: { createdAt: true } } },
    });
    if (!user) throw new UnauthorizedException("Your Schools account is no longer active.");
    return { userId: user.id, linked: Boolean(user.googleIdentity), linkedAt: user.googleIdentity?.createdAt ?? null };
  }

  async linkGoogle(actor: AuthenticatedSessionActor, profile: SchoolsGoogleProfile, currentPassword: string) {
    this.requireGoogleLinkEnabled();
    if (!currentPassword || currentPassword.length > 1024)
      throw new UnauthorizedException("Current Schools password is required.");
    try {
      return await this.prisma.$transaction(async (tx) => {
        const user = await tx.appUser.findFirst({
          where: { id: actor.id, accountId: actor.accountId, active: true,
            account: { status: "active" },
            memberships: { some: { accountId: actor.accountId, active: true, status: "active" } } },
          select: { id: true, passwordHash: true, lockedUntil: true },
        });
        if (!user || (user.lockedUntil && user.lockedUntil > new Date()) ||
            !(await bcrypt.compare(currentPassword, user.passwordHash)))
          throw new UnauthorizedException("Current Schools credentials could not be verified.");

        // Both sides are authenticated. Never find or merge users by email.
        const bySubject = await tx.schoolsGoogleIdentity.findUnique({ where: { subject: profile.subject } });
        const byUser = await tx.schoolsGoogleIdentity.findUnique({ where: { userId: user.id } });
        if (bySubject?.userId === user.id && byUser?.subject === profile.subject)
          return { userId: user.id, linked: true, linkedAt: byUser.createdAt };
        if (bySubject || byUser)
          throw new ConflictException("This Google identity or Schools account is already linked. No link was changed.");
        const link = await tx.schoolsGoogleIdentity.create({ data: { subject: profile.subject, userId: user.id } });
        return { userId: user.id, linked: true, linkedAt: link.createdAt };
      }, { isolationLevel: "Serializable" });
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === "P2002" || code === "P2034")
        throw new ConflictException("Linking conflicted with another request. Start again; no account data was changed.");
      throw error;
    }
  }

  async loginWithGoogle(profile: SchoolsGoogleProfile) {
    const identity = await this.prisma.schoolsGoogleIdentity.findUnique({ where: { subject: profile.subject } });
    if (!identity)
      throw new UnauthorizedException("No linked Schools account. Sign in with your original password and link Google in your profile, or register a new account.");
    const user = await this.prisma.appUser.findUnique({ where: { id: identity.userId }, select: { lockedUntil: true } });
    if (!user || (user.lockedUntil && user.lockedUntil > new Date()))
      throw new UnauthorizedException("Google sign-in is unavailable for this account.");
    // Reuse the current account, active-membership and session authorization checks.
    return this.refreshForUser(identity.userId);
  }

  private async registerInternal(dto: RegisterDto, google?: SchoolsGoogleProfile) {
    const email =
      dto.email.toLowerCase().trim();

    const existing =
      await this.prisma.appUser.findUnique({
        where: { email },
        select: { id: true },
      });

    if (existing) {
      throw new BadRequestException(
        "This email is already registered.",
      );
    }

    const passwordHash =
      await bcrypt.hash(
        dto.password,
        12,
      );

    const result =
      await this.prisma.$transaction(
        async (tx) => {
          const account =
            await tx.account.create({
              data: {
                name:
                  dto.accountName.trim(),
                email,
                phone:
                  dto.phone?.trim() ||
                  null,
                country: "GH",
                currency: "GHS",
                status: "active",
              },
            });

          // Explicit paid selection must NEVER be converted to a free trial.
          // A paid plan is only a registration intent until verified purchase.
          // Preserve legacy trial onboarding only when no plan ID is supplied.
          const selectedPlanId = dto.selectedPlanId?.trim();
          const selectedPlan = selectedPlanId ? await tx.subscriptionPlan.findFirst({
            where: { id: selectedPlanId, active: true },
          }) : null;
          if (selectedPlanId && !selectedPlan) {
            throw new BadRequestException("The selected package is unavailable.");
          }
          if (selectedPlan) {
            const metadata = selectedPlan.metadata && typeof selectedPlan.metadata === "object" && !Array.isArray(selectedPlan.metadata)
              ? selectedPlan.metadata as Record<string, unknown> : {};
            const acquisitionModes = Array.isArray(selectedPlan.availableAcquisitionModes)
              ? selectedPlan.availableAcquisitionModes : [];
            if (metadata.publicVisible === false || metadata.visibility === "private" ||
                selectedPlan.licenseModel === "complimentary" || selectedPlan.deploymentMode === "private_hosted" ||
                (acquisitionModes.length > 0 && !acquisitionModes.some((m: string) => ["trial", "self_service", "outright", "installments"].includes(m)))) {
              throw new BadRequestException("This package is not open for public registration.");
            }
          }
          if (dto.commercialTrial !== undefined && (!selectedPlan || dto.commercialTrial?.planId !== selectedPlan.id)) {
            throw new BadRequestException("A current published trial configuration is required.");
          }
          if (dto.commercialTrial !== undefined && selectedPlan) {
            if (['independent_essentials','independent_multi_device'].includes(selectedPlan.deploymentMode)) {
              let trial;
              try { trial = configuredIndependentTrialData(selectedPlan,dto.commercialTrial,new Date()); }
              catch(error) { throw new BadRequestException((error as Error).message); }
              await tx.perpetualLicense.create({data:{accountId:account.id,...trial}});
            } else {
              let trial;
              try { trial = configuredTrialData(selectedPlan, dto.commercialTrial, new Date()); }
              catch(error) { throw new BadRequestException((error as Error).message); }
              await tx.accountSubscription.create({data:{accountId:account.id,...trial}});
            }
          } else {
          const trialPlan = selectedPlan
            ? selectedPlan.licenseModel === "trial" ? selectedPlan : null
            : await tx.subscriptionPlan.findFirst({
                where: { code: { in: ["sp002", "trial"] }, licenseModel: "trial", active: true },
                orderBy: { updatedAt: "desc" },
              });

          if (trialPlan) {
            // Published trials require an explicit version/capacity selection. A stale or withdrawn publication must not silently start a legacy trial.
            if (commercialMetadata(trialPlan.metadata)[PUBLISHED_COMMERCIAL_KEY]) throw new BadRequestException("Select the published trial configuration on the website.");
            const now =
              new Date();

            // The plan catalogue controls new account trial duration.
            // Existing subscriptions and protected pilots are never modified here.
            const trialMetadata = trialPlan.metadata;
            const configuredDays = trialMetadata &&
              typeof trialMetadata === "object" &&
              !Array.isArray(trialMetadata) &&
              "trialDays" in trialMetadata
              ? Number(trialMetadata.trialDays) : 14;
            const trialDays = Number.isInteger(configuredDays) &&
              configuredDays >= 1 && configuredDays <= 365
              ? configuredDays : 14;
            const trialEndsAt = new Date(
              now.getTime() + trialDays * 24 * 60 * 60 * 1000,
            );

            await tx.accountSubscription.create({
              data: {
                accountId:
                  account.id,
                planId:
                  trialPlan.id,
                status: "trial",
                billingCycle:
                  "monthly",
                trialStartedAt:
                  now,
                trialEndsAt,
                currentPeriodStart:
                  now,
                currentPeriodEnd:
                  trialEndsAt,
                nextBillingDate:
                  trialEndsAt,
              },
            });
          }

          }

          const user =
            await tx.appUser.create({
              data: {
                accountId:
                  account.id,
                fullName:
                  dto.fullName.trim(),
                email,
                phone:
                  dto.phone?.trim() ||
                  null,
                passwordHash,
                ...(google ? { emailVerifiedAt: new Date() } : {}),
                role:
                  "super_admin",
                active: true,
              },
            });

          if (google) {
            await tx.schoolsGoogleIdentity.create({
              data: { subject: google.subject, userId: user.id },
            });
          }

          const membership =
            await tx.userMembership.create({
              data: {
                accountId:
                  account.id,
                userId: user.id,
                role:
                  "super_admin",
                scopeKey:
                  `super_admin:account:${account.id}`,
                active: true,
                isDefault: true,
                status: "active",
              },
            });

          const accountInsideTransaction =
            await tx.account.findUnique({
              where: {
                id: account.id,
              },
              select: {
                id: true,
              },
            });

          if (!accountInsideTransaction) {
            throw new Error(
              `Account ${account.id} was created but is not visible inside the registration transaction.`,
            );
          }

          await this.seedDefaultPermissionRules(
            tx,
            account.id,
          );

          return {
            user,
            account,
            memberships: [
              membership,
            ],
          };
        },
      );

    // Registration commits first; a rebuild failure must not cause a false
    // registration failure or encourage a duplicate-account retry.
    try {
      await this.entitlementResolver.rebuild(result.account.id);
    } catch (error) {
      this.logger.error(
        `New account ${result.account.id} requires entitlement reconciliation`,
        error instanceof Error ? error.stack : String(error),
      );
    }

    const permissionsRevision =
      await loadPermissionRevision(this.prisma, 
        result.account.id,
      );

    return this.buildSessionFromLoadedUser(
      {
        ...result.user,
        account:
          result.account,
        memberships:
          result.memberships,
      },
      permissionsRevision,
      true,
    );
  }

  async login(dto: LoginDto) {
    const email =
      dto.email.toLowerCase().trim();

    const user =
      await this.prisma.appUser.findUnique({
        where: { email },
        select: {
          ...SESSION_USER_SELECT,
          passwordHash: true,
          memberships: {
            select: SESSION_MEMBERSHIP_SELECT,
            where: {
              active: true,
              status: "active",
            },
            orderBy: [
              {
                isDefault:
                  "desc",
              },
              {
                createdAt:
                  "asc",
              },
            ],
          },
        },
      });

    if (
      !user ||
      !user.active ||
      !user.account ||
      user.account.status !==
        "active"
    ) {
      throw new UnauthorizedException(
        "Invalid login credentials.",
      );
    }

    const ok =
      await bcrypt.compare(
        dto.password,
        user.passwordHash,
      );

    if (!ok) {
      throw new UnauthorizedException(
        "Invalid login credentials.",
      );
    }

    if (!user.memberships.length) {
      throw new UnauthorizedException(
        "No active membership is available.",
      );
    }

    const lastLoginAt =
      new Date();

    const [
      permissionsRevision,
    ] = await Promise.all([
      loadPermissionRevision(this.prisma, 
        user.accountId,
      ),

      this.prisma.appUser.update({
        where: {
          id: user.id,
        },
        data: {
          lastLoginAt,
        },
        select: {
          id: true,
        },
      }),
    ]);

    return this.buildSessionFromLoadedUser(
      {
        ...user,
        lastLoginAt,
      },
      permissionsRevision,
      true,
    );
  }

  /**
   * Additive, read-only routing discovery. No schema change or license
   * reconciliation occurs here. This endpoint is disabled by default.
   */
  async deploymentContext(actor: AuthenticatedSessionActor) {
    if (this.config.get<string>("UNIFIED_DEPLOYMENT_CONTEXT_ENABLED") !== "true") {
      throw new UnauthorizedException("Deployment discovery is not enabled.");
    }
    if (!actor?.id || !actor.accountId || actor.account?.status !== "active") {
      throw new UnauthorizedException("Your session is no longer active.");
    }
    const entitlement = await this.entitlementResolver.resolveSnapshot(actor.accountId);
    const memberships = (actor.memberships || []).filter(
      (membership) => membership.active && membership.status === "active" &&
        membership.accountId === actor.accountId,
    );
    if (!memberships.length) {
      throw new UnauthorizedException("No active membership is available.");
    }
    return {
      schemaVersion: 1,
      accountId: actor.accountId,
      userId: actor.id,
      activeMembershipId: actor.activeMembershipId ?? null,
      memberships: memberships.map((membership) => ({
        id: membership.id,
        role: membership.role,
        schoolId: membership.schoolId,
        branchId: membership.branchId,
        teacherId: membership.teacherId,
        isDefault: membership.isDefault,
      })),
      entitlement: entitlement ? {
        status: entitlement.status,
        source: entitlement.source,
        licenseModel: entitlement.licenseModel,
        deploymentMode: entitlement.deploymentMode,
        syncPolicy: entitlement.syncPolicy,
        planId: entitlement.planId ?? null,
        perpetualLicenseId: entitlement.perpetualLicenseId ?? null,
        features: entitlement.features,
        version: entitlement.version,
      } : null,
      // Edition/teacher access must be derived from authoritative entitlements
      // in the subsequent provisioning stage; do not infer from role alone.
      routingReady: false,
    };
  }

  /** Bind an internally issued JWT to the fixed browser session deadline. */
  async bindBrowserSession<T extends { accessToken?: string }>(result: T, session: { expiresAt: Date; sessionId: string }) {
    if (!result.accessToken) throw new UnauthorizedException('Missing access token');
    const decoded = this.jwt.decode(result.accessToken) as Record<string, unknown> | null;
    if (!decoded || typeof decoded !== 'object') throw new UnauthorizedException('Invalid access token');
    const { iat, exp, ...payload } = decoded;
    const browserSessionExpiresAt = session.expiresAt.getTime();
    const expiresIn = Math.min(900, Math.floor(browserSessionExpiresAt / 1000) - Math.floor(Date.now() / 1000));
    if (expiresIn <= 0) throw new UnauthorizedException('Browser session expired');
    return { ...result, accessToken: await this.jwt.signAsync({ ...payload, browserSessionExpiresAt, sid: session.sessionId }, { secret: this.jwtSecret(), expiresIn }), browserSessionExpiresAt };
  }

  /** Reissue access only after the caller has validated its refresh session. */
  async refreshForUser(userId: string, session?: { accountId: string; sessionId: string }) {
    if (session) {
      const { user, permissionsRevision } = await readRequestAuthorization(this.prisma, userId, session.accountId, session.sessionId);
      return this.buildSessionFromLoadedUser(user, permissionsRevision, true);
    }
    const user = await this.prisma.appUser.findUnique({
      where: { id: userId },
      select: { ...SESSION_USER_SELECT, memberships: { where: { active: true, status: "active" }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }], select: SESSION_MEMBERSHIP_SELECT } },
    });
    if (!user || !user.active || user.account.status !== "active" || !user.memberships.length)
      throw new UnauthorizedException("Membership or account no longer active");
    const rows = await loadPermissionRevision(this.prisma, user.accountId);
    return this.buildSessionFromLoadedUser(user, rows, true);
  }

  async me(
    actor: AuthenticatedSessionActor,
  ) {
    if (
      !actor ||
      !actor.id ||
      !actor.accountId ||
      !actor.account ||
      !actor.memberships?.length
    ) {
      throw new UnauthorizedException(
        "Your session is no longer active.",
      );
    }

    return this.serializeSession(
      actor,
      false,
    );
  }

  private async buildSessionFromLoadedUser(
    loaded: any,
    permissionsRevision: string,
    includeToken: boolean,
  ) {
    if (
      !loaded ||
      !loaded.active ||
      !loaded.account ||
      loaded.account.status !==
        "active"
    ) {
      throw new UnauthorizedException(
        "Your account is not active.",
      );
    }

    const memberships =
      this.mapMemberships(
        (loaded.memberships || []).filter((membership: any) => membership.accountId === loaded.accountId),
      );

    if (!memberships.length) {
      throw new UnauthorizedException(
        "No active membership is available.",
      );
    }

    const fallbackRole =
      this.requireRole(
        loaded.role,
        "The account user has an invalid role.",
      );

    if (!dedicatedPlatformIdentityValid(loaded.accountId,fallbackRole,memberships,process.env.ELEEVEON_PLATFORM_ACCOUNT_ID)) {
      throw new UnauthorizedException("This dedicated platform account has an invalid role or membership configuration.");
    }

    /*
     * A default membership provides initial workspace context only.
     * The frontend may still let the user choose another membership and
     * persist that choice through the dedicated workspace/session flow.
     */
    const defaultMembership =
      memberships.find(
        (membership) =>
          membership.isDefault,
      ) ||
      memberships.find(
        (membership) =>
          membership.role ===
          fallbackRole,
      ) ||
      memberships[0];

    const membershipRevision =
      this.revisionFor(
        memberships,
      );

    const sessionRevision =
      this.revisionFor({
        userId:
          loaded.id,
        accountId:
          loaded.accountId,
        active:
          loaded.active,
        accountStatus:
          loaded.account.status,
        lastLoginAt:
          loaded.lastLoginAt
            ? new Date(
                loaded.lastLoginAt,
              ).getTime()
            : 0,
        activeMembershipId:
          defaultMembership?.id ||
          null,
        membershipRevision,
        permissionsRevision,
      });

    const actor:
      AuthenticatedSessionActor = {
      id:
        loaded.id,
      accountId:
        loaded.accountId,
      email:
        loaded.email,
      phone:
        loaded.phone,
      role:
        fallbackRole,
      fullName:
        loaded.fullName,
      active:
        loaded.active,
      lastLoginAt:
        loaded.lastLoginAt,

      activeMembershipId:
        defaultMembership?.id ||
        null,
      activeRole:
        defaultMembership?.role ||
        null,
      schoolId:
        defaultMembership?.schoolId ??
        null,
      branchId:
        defaultMembership?.branchId ??
        null,
      teacherId:
        defaultMembership?.teacherId ??
        null,
      studentId:
        defaultMembership?.studentId ??
        null,
      parentId:
        defaultMembership?.parentId ??
        null,

      account: {
        id:
          loaded.account.id,
        name:
          loaded.account.name,
        email:
          loaded.account.email,
        phone:
          loaded.account.phone,
        country:
          loaded.account.country,
        currency:
          loaded.account.currency,
        status:
          loaded.account.status,
      },

      memberships,
      membershipRevision,
      permissionsRevision,
      sessionRevision,
    };

    return this.serializeSession(
      actor,
      includeToken,
    );
  }

  private async serializeSession(
    actor: AuthenticatedSessionActor,
    includeToken: boolean,
  ) {
    // Photo is display-only and fetched only when serializing a login/me/renewal
    // response, never during the per-request authorization snapshot.
    const personal = await this.prisma.appUser.findUnique({
      where: { id: actor.id }, select: { profilePhoto: true },
    });
    const payload = {
      sub:
        actor.id,
      id:
        actor.id,
      accountId:
        actor.accountId,
      email:
        actor.email,

      /*
       * Keep the fallback AppUser role for compatibility, while also carrying
       * explicit membership context for membership-aware authorization.
       */
      role:
        actor.role,
      activeMembershipId:
        actor.activeMembershipId ||
        null,
      activeRole:
        actor.activeRole ||
        null,
      schoolId:
        actor.schoolId ||
        null,
      branchId:
        actor.branchId ||
        null,
      teacherId:
        actor.teacherId ||
        null,
      studentId:
        actor.studentId ||
        null,
      parentId:
        actor.parentId ||
        null,

      membershipRevision:
        actor.membershipRevision,
      permissionsRevision:
        actor.permissionsRevision,
      sessionRevision:
        actor.sessionRevision,
    };

    return {
      user: {
        id:
          actor.id,
        accountId:
          actor.accountId,
        fullName:
          actor.fullName,
        profilePhoto: personal?.profilePhoto ?? null,
        email:
          actor.email,
        phone:
          actor.phone ||
          null,
        role:
          actor.role,
        active:
          actor.active !==
          false,
        lastLoginAt:
          actor.lastLoginAt ||
          null,

        activeMembershipId:
          actor.activeMembershipId ||
          null,
        activeRole:
          actor.activeRole ||
          null,
        schoolId:
          actor.schoolId ||
          null,
        branchId:
          actor.branchId ||
          null,
        teacherId:
          actor.teacherId ||
          null,
        studentId:
          actor.studentId ||
          null,
        parentId:
          actor.parentId ||
          null,

        memberships:
          actor.memberships,
        membershipRevision:
          actor.membershipRevision,
        permissionsRevision:
          actor.permissionsRevision,
        sessionRevision:
          actor.sessionRevision,
      },

      memberships:
        actor.memberships,

      account:
        actor.account,

      activeMembershipId:
        actor.activeMembershipId ||
        null,
      activeRole:
        actor.activeRole ||
        null,

      membershipRevision:
        actor.membershipRevision,

      permissionsRevision:
        actor.permissionsRevision,

      sessionRevision:
        actor.sessionRevision,

      ...(includeToken
        ? {
            accessToken:
              await this.jwt.signAsync(
                payload,
                {
                  secret:
                    this.jwtSecret(),
                  expiresIn:
                    "15m",
                },
              ),
          }
        : {}),
    };
  }

  private mapMemberships(
    memberships: any[],
  ): LightweightMembership[] {
    return memberships
      .filter(
        (membership) =>
          membership.active !==
            false &&
          membership.status !==
            "suspended" &&
          membership.status !==
            "revoked" &&
          membership.status !==
            "expired",
      )
      .map(
        (membership) => {
          const role =
            this.requireRole(
              membership.role,
              `Membership ${membership.id || ""} has an invalid role.`,
            );

          return {
            id:
              String(
                membership.id,
              ),
            accountId:
              String(
                membership.accountId,
              ),
            role,
            schoolId:
              membership.schoolId ??
              null,
            branchId:
              membership.branchId ??
              null,
            teacherId:
              membership.teacherId ??
              null,
            studentId:
              membership.studentId ??
              null,
            parentId:
              membership.parentId ??
              null,
            active:
              membership.active !==
              false,
            status:
              membership.status ??
              null,
            isDefault:
              membership.isDefault ===
              true,
          };
        },
      );
  }

  private revisionFor(
    value: unknown,
  ): string {
    return createHash(
      "sha256",
    )
      .update(
        JSON.stringify(
          value,
        ),
      )
      .digest(
        "hex",
      )
      .slice(
        0,
        24,
      );
  }

  private async seedDefaultPermissionRules(
    tx: any,
    accountId: string,
  ): Promise<void> {
    const modules = [
      {
        moduleKey:
          "schools",
        moduleLabel:
          "Schools",
        owner:
          "yes",
        admin:
          "yes",
        branch:
          "no",
        teacher:
          "no",
        student:
          "no",
        parent:
          "no",
        accountant:
          "no",
      },
      {
        moduleKey:
          "branches",
        moduleLabel:
          "Branches",
        owner:
          "yes",
        admin:
          "yes",
        branch:
          "yes",
        teacher:
          "no",
        student:
          "no",
        parent:
          "no",
        accountant:
          "no",
      },
      {
        moduleKey:
          "users",
        moduleLabel:
          "Users & Memberships",
        owner:
          "yes",
        admin:
          "yes",
        branch:
          "yes",
        teacher:
          "no",
        student:
          "no",
        parent:
          "no",
        accountant:
          "no",
      },
      {
        moduleKey:
          "academics",
        moduleLabel:
          "Academic Setup",
        owner:
          "yes",
        admin:
          "yes",
        branch:
          "yes",
        teacher:
          "no",
        student:
          "no",
        parent:
          "no",
        accountant:
          "no",
      },
      {
        moduleKey:
          "attendance",
        moduleLabel:
          "Attendance",
        owner:
          "yes",
        admin:
          "yes",
        branch:
          "yes",
        teacher:
          "yes",
        student:
          "yes",
        parent:
          "yes",
        accountant:
          "no",
      },
      {
        moduleKey:
          "assessment",
        moduleLabel:
          "Assessment",
        owner:
          "yes",
        admin:
          "yes",
        branch:
          "yes",
        teacher:
          "yes",
        student:
          "yes",
        parent:
          "yes",
        accountant:
          "no",
      },
      {
        moduleKey:
          "reports",
        moduleLabel:
          "Reports",
        owner:
          "yes",
        admin:
          "yes",
        branch:
          "yes",
        teacher:
          "yes",
        student:
          "yes",
        parent:
          "yes",
        accountant:
          "yes",
      },
      {
        moduleKey:
          "finance",
        moduleLabel:
          "Finance",
        owner:
          "yes",
        admin:
          "yes",
        branch:
          "yes",
        teacher:
          "no",
        student:
          "no",
        parent:
          "yes",
        accountant:
          "yes",
      },
      {
        moduleKey:
          "settings",
        moduleLabel:
          "Settings",
        owner:
          "yes",
        admin:
          "yes",
        branch:
          "yes",
        teacher:
          "no",
        student:
          "no",
        parent:
          "no",
        accountant:
          "no",
      },
    ];


    await tx.permissionRule.createMany({
      data:
        modules.map(
          (module) => ({
            accountId,
            ...module,
          }),
        ),
      skipDuplicates:
        true,
    });
  }
}