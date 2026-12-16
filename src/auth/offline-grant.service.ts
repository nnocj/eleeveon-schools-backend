import { ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import type { AuthenticatedSessionActor } from './auth.service';
import { EntitlementResolverService } from '../entitlements/entitlement-resolver.service';
import { deploymentModeOf, syncPolicyOf, statusAt } from '../commercial/deployment-policy';
import { readConditionalFlexWindow, independentTrialWindow } from '../licenses/flex-access-policy';
import { registeredOfflineDevice } from "../licenses/offline-device-policy";
import { issueOfflineGrant } from './offline-grant-issuer';

/** Issues an offline authorization snapshot only after live database checks. */
@Injectable()
export class OfflineGrantService {
  constructor(private readonly prisma: PrismaService, private readonly entitlements: EntitlementResolverService) {}

  /** Cloud grants are local authorization only, not API tokens or perpetual licenses. */
  async issueCloud(actor: AuthenticatedSessionActor, input: { installationId: string }) {
    if (!actor?.id || !actor.accountId || actor.account?.status !== 'active' ||
        typeof input?.installationId !== 'string' || !/^[a-zA-Z0-9:_-]{1,256}$/.test(input.installationId)) {
      throw new ForbiddenException('Missing Cloud authorization scope');
    }
    const entitlement = await this.entitlements.resolveSnapshot(actor.accountId);
    let validUntil: Date | null | undefined;
    let graceEndsAt: Date | null | undefined;
    let status: string;
    if (entitlement) {
      if (entitlement.deploymentMode !== 'connected' || entitlement.syncPolicy !== 'full' || entitlement.perpetualLicenseId ||
          (entitlement.validFrom && entitlement.validFrom.getTime() > Date.now())) {
        throw new ForbiddenException('Cloud offline access requires a current Cloud entitlement');
      }
      ({ validUntil, graceEndsAt, status } = entitlement);
    } else {
      // Explicit legacy Cloud subscriptions are supported; no speculative grants for unknown accounts.
      const subscription = await this.prisma.accountSubscription.findUnique({where: { accountId: actor.accountId }});
      if (!subscription || deploymentModeOf(subscription.deploymentMode) !== 'connected' || syncPolicyOf(subscription.syncPolicy) !== 'full') {
        throw new ForbiddenException('No eligible Cloud subscription');
      }
      validUntil = subscription.status === 'trial' ? subscription.trialEndsAt ?? subscription.currentPeriodEnd : subscription.currentPeriodEnd;
      graceEndsAt = subscription.graceEndsAt;
      status = statusAt({status: subscription.status, validUntil, graceEndsAt});
    }
    if (!['active', 'trial', 'grace'].includes(status)) throw new ForbiddenException('Cloud entitlement is not active');
    const deadline = status === 'grace' ? graceEndsAt ?? validUntil : validUntil;
    const expiresAt = new Date(Math.min(Date.now() + 30 * 86400000, deadline?.getTime() ?? Infinity, actor.browserSessionExpiresAt ?? Infinity));
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) throw new ForbiddenException('Cloud entitlement has expired');
    // Query actual live membership rows, not role IDs submitted by the browser.
    const memberships = await this.prisma.userMembership.findMany({ where: {
      accountId: actor.accountId, userId: actor.id, active: true, status: 'active', endedAt: null, suspendedAt: null,
    }});
    const pem = process.env.ELEEVEON_OFFLINE_GRANT_PRIVATE_KEY_PEM?.replace(/\\n/g, '\n');
    const kid = process.env.ELEEVEON_OFFLINE_GRANT_KEY_ID;
    if (!pem || !kid) throw new ServiceUnavailableException('Offline authorization signing is not configured');
    const grants: string[] = [];
    for (const membership of memberships) {
      const role = membership.role === 'super_admin' ? 'owner' : membership.role;
      if (role !== 'owner' && role !== 'branch_admin' && role !== 'teacher') continue;
      if (role !== 'owner' && (!membership.schoolId || !membership.branchId)) continue;
      if (role === 'teacher' && !membership.teacherId) continue;
      grants.push(issueOfflineGrant({accountId: actor.accountId, userId: actor.id, membershipId: membership.id,
        role, schoolId: membership.schoolId, branchId: membership.branchId, teacherId: membership.teacherId,
        licenseId: `cloud:${actor.accountId}`, edition: 'cloud', installationId: input.installationId,
        permissionsRevision: actor.permissionsRevision || actor.membershipRevision || membership.updatedAt.toISOString(), expiresAt: expiresAt.toISOString(),
      }, pem, kid));
    }
    if (!grants.length) throw new ForbiddenException('No eligible active school membership');
    return {grants, keyId: kid};
  }

  /** Discover only the authenticated account's current renewable entitlement.
   * The existing issuer rechecks membership, payment and device under its locks. */
  /** Routing hint only. Signed device and membership proof is still required. */
  async renewableEntry(actor: AuthenticatedSessionActor) {
    if(!actor?.id||!actor.accountId||actor.account?.status!=='active'||process.env.PAYSTACK_MODE!=='test'||process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_TEST_ACCOUNT!==actor.accountId)return {available:false};
    const entitlement=await this.prisma.accountEntitlement.findUnique({where:{accountId:actor.accountId}});
    if(entitlement?.source!=='independent_subscription'||!entitlement.perpetualLicenseId||!entitlement.subscriptionId)return {available:false};
    const license=await this.prisma.perpetualLicense.findFirst({where:{id:entitlement.perpetualLicenseId,accountId:actor.accountId,acquisitionMode:'subscription'}});
    if(!license||(license.licenseEdition!=='independent_essentials'&&license.licenseEdition!=='independent_multi_device'))throw new ForbiddenException('Renewable entitlement requires review');
    return {available:true,accountId:actor.accountId,userId:actor.id};
  }

  async discoverRenewable(actor: AuthenticatedSessionActor, input: {membershipId:string;installationId:string}) {
    if(!actor?.id||!actor.accountId||process.env.PAYSTACK_MODE!=='test'||process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_TEST_ACCOUNT!==actor.accountId||!input||![input.membershipId,input.installationId].every(v=>typeof v==='string'&&v.length>0&&v.length<=128))throw new ForbiddenException('Renewable workspace pilot unavailable');
    const entitlement=await this.prisma.accountEntitlement.findUnique({where:{accountId:actor.accountId}});
    if(!entitlement?.perpetualLicenseId||!entitlement.subscriptionId||entitlement.source!=='independent_subscription')throw new ForbiddenException('Renewable workspace pilot unavailable');
    const license=await this.prisma.perpetualLicense.findFirst({where:{id:entitlement.perpetualLicenseId,accountId:actor.accountId,acquisitionMode:'subscription'}});
    if(!license||(license.licenseEdition!=='independent_essentials'&&license.licenseEdition!=='independent_multi_device'))throw new ForbiddenException('Renewable workspace pilot unavailable');
    const result=await this.issueRenewable(actor,{membershipId:input.membershipId,installationId:input.installationId,licenseId:license.id});
    const claims=JSON.parse(result.envelope.payload);
    if(claims.subscriptionId!==entitlement.subscriptionId||claims.edition!==license.licenseEdition)throw new ForbiddenException('Renewable entitlement changed; retry discovery');
    return {...result,identity:{licenseId:license.id,subscriptionId:entitlement.subscriptionId,edition:license.licenseEdition}};
  }

  async issueRenewable(actor: AuthenticatedSessionActor, input: {membershipId:string;licenseId:string;installationId:string}): Promise<Awaited<ReturnType<typeof import('./renewable-membership-grant.js').issueRenewableMembership>>> {
    if(!actor?.id||!actor.accountId||process.env.PAYSTACK_MODE!=='test'||process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_TEST_ACCOUNT!==actor.accountId||!input||![input.membershipId,input.licenseId,input.installationId].every(v=>typeof v==='string'&&v.length>0&&v.length<=128))throw new ForbiddenException('Renewable membership pilot unavailable');
    const certificate={keyId:process.env.ELEEVEON_OFFLINE_CERTIFICATE_KEY_ID,privateKeyPem:process.env.ELEEVEON_OFFLINE_CERTIFICATE_PRIVATE_KEY_PEM?.replace(/\\n/g,'\n')};
    const grant={keyId:process.env.ELEEVEON_OFFLINE_GRANT_KEY_ID,privateKeyPem:process.env.ELEEVEON_OFFLINE_GRANT_PRIVATE_KEY_PEM?.replace(/\\n/g,'\n')};
    if(!certificate.keyId||!certificate.privateKeyPem||!grant.keyId||!grant.privateKeyPem)throw new ServiceUnavailableException('Offline authorization signing is not configured');
    try {
      const {issueRenewableMembership}=await import('./renewable-membership-grant.js');
      return await this.prisma.$transaction(tx=>issueRenewableMembership(tx,{...input,accountId:actor.accountId,userId:actor.id},{certificate:{keyId:certificate.keyId!,privateKeyPem:certificate.privateKeyPem!},grant:{keyId:grant.keyId!,privateKeyPem:grant.privateKeyPem!}}),{isolationLevel:'Serializable',timeout:15000});
    } catch {throw new ForbiddenException('Renewable membership unavailable; review membership, paid period and registered device.');}
  }

  async issue(actor: AuthenticatedSessionActor, input: { membershipId: string; licenseId: string; installationId: string }) {
    if (!actor?.id || !actor.accountId || !input?.membershipId || !input.licenseId || !input.installationId || input.installationId.length > 256) {
      throw new ForbiddenException('Missing authorization scope');
    }
    const [user, membership, license, activation] = await Promise.all([
      this.prisma.appUser.findFirst({ where: { id: actor.id, accountId: actor.accountId, active: true }, select: { id: true } }),
      this.prisma.userMembership.findFirst({ where: { id: input.membershipId, accountId: actor.accountId, userId: actor.id, active: true, status: 'active', endedAt: null, suspendedAt: null } }),
      this.prisma.perpetualLicense.findFirst({ where: { id: input.licenseId, accountId: actor.accountId } }),
      this.prisma.licenseActivation.findFirst({ where: { accountId: actor.accountId, licenseId: input.licenseId, deviceId: input.installationId, status: 'active', revokedAt: null, deactivatedAt: null } }),
    ]);
    if (!user || !membership || !license || !activation || license.revokedAt || license.suspendedAt) {
      throw new ForbiddenException('User, membership, license or installation is not active');
    }
    // A renewable license must never receive a legacy, potentially non-expiring grant.
    if(license.acquisitionMode==='subscription')throw new ForbiddenException('Dedicated renewable membership required');
    const trial=license.acquisitionMode==='trial' ? independentTrialWindow(license) : null;
    const conditional=await readConditionalFlexWindow(this.prisma,license);
    const metadata=license.metadata as Record<string,unknown>|null;
    if(trial || conditional || metadata?.configuredIndependentTrialV1 || metadata?.configuredOutright || metadata?.configuredFlex) {
      const device=await this.prisma.licenseDevice.findUnique({where:{licenseId_deviceId:{licenseId:license.id,deviceId:input.installationId}}});
      if(activation.installationId!==input.installationId || !registeredOfflineDevice(device,activation,actor.accountId,license.id,input.installationId)) throw new ForbiddenException("Device registration not authorized");
    }
    if((license.acquisitionMode==='trial'&&!trial)||(license.status!=='active' && !conditional && !trial)) throw new ForbiddenException('License is not active');
    const edition = license.licenseEdition === 'independent_multi_device' ? 'independent_multi_device' : license.licenseEdition === 'independent_essentials' ? 'independent_essentials' : null;
    if (!edition) throw new ForbiddenException('Unsupported Independent license edition');
    const role = membership.role === 'super_admin' ? 'owner' : membership.role;
    if (role !== 'owner' && role !== 'branch_admin' && role !== 'teacher') throw new ForbiddenException('Unsupported offline role');
    if (role === 'teacher' && (edition === 'independent_essentials' || !membership.teacherId)) throw new ForbiddenException('Teacher not permitted under this license');
    if (role !== 'owner' && (!membership.schoolId || !membership.branchId)) throw new ForbiddenException('Missing branch scope');
    const pem = process.env.ELEEVEON_OFFLINE_GRANT_PRIVATE_KEY_PEM?.replace(/\\n/g, '\n');
    const kid = process.env.ELEEVEON_OFFLINE_GRANT_KEY_ID;
    if (!pem || !kid) throw new ServiceUnavailableException('Offline authorization signing is not configured');
    const grant = issueOfflineGrant({ accountId: actor.accountId, userId: actor.id, membershipId: membership.id,
      role, schoolId: membership.schoolId, branchId: membership.branchId, teacherId: membership.teacherId,
      licenseId: license.id, edition, installationId: input.installationId,
      permissionsRevision: actor.permissionsRevision || actor.membershipRevision || membership.updatedAt.toISOString(),
      ...(trial?{expiresAt:trial.expiresAt.toISOString()}:conditional?{expiresAt:conditional.expiresAt.toISOString()}:{}),
    }, pem, kid);
    return { grant, keyId: kid };
  }
}
