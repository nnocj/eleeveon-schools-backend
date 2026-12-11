import { BadRequestException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import type { AuthUser } from '../common/auth-user';
import { signOfflineCertificate } from './offline-certificate-signing';
import type { LicenseActivationService } from './license-activation.service';
import { deploymentModeOf, syncPolicyOf } from '../commercial/deployment-policy';
import { readConditionalFlexWindow, independentTrialWindow } from './flex-access-policy';
import { registeredOfflineDevice } from "./offline-device-policy";
import { assertCertificateEligibility, offlineVersionPolicy, offlineVersionGrants, offlineFeaturePolicy } from './offline-certificate-eligibility';

/** Server-only issuance; NEVER exposed without JWT and an authorized account owner. */
@Injectable()
export class OfflineCertificateService {
  constructor(private readonly prisma:PrismaService) {}
  async provisionBrowser(installationId: string, actor: AuthUser, activations: LicenseActivationService) {
    if (!actor?.accountId || !actor.id || actor.active === false) throw new ForbiddenException('Authenticated account required');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(installationId || '')) throw new BadRequestException('Invalid installation ID');
    const entitlement = await this.prisma.accountEntitlement.findUnique({where:{accountId:actor.accountId}});
    if (!entitlement || deploymentModeOf(entitlement.deploymentMode) !== 'offline' || syncPolicyOf(entitlement.syncPolicy) !== 'platform_only') return {kind:'not-independent' as const};
    if (entitlement.status !== 'active' || !entitlement.perpetualLicenseId) throw new ForbiddenException('Independent entitlement unavailable');
    const license = await this.prisma.perpetualLicense.findFirst({where:{id:entitlement.perpetualLicenseId,accountId:actor.accountId},include:{versionEntitlements:true}});
    if (!license) throw new ForbiddenException('Independent license unavailable');
    const payments = await this.prisma.appPayment.findMany({where:{perpetualLicenseId:license.id,accountId:actor.accountId}});
    // Check commercial eligibility before consuming a device slot. The real activation is checked again at issuance.
    try { offlineVersionPolicy(license); if (!(license.acquisitionMode==='trial' ? independentTrialWindow(license) : await readConditionalFlexWindow(this.prisma,license))) assertCertificateEligibility({license,payments,activation:{accountId:actor.accountId,deviceId:installationId,status:'active',revokedAt:null},installationId,accountId:actor.accountId}); }
    catch(e) { throw new ForbiddenException(e instanceof Error ? e.message : 'License ineligible'); }
    if (!actor.memberships?.some(m=>m.accountId===actor.accountId && m.active===true && m.status==='active' && ['super_admin','owner'].includes(m.role))) throw new ForbiddenException('Owner must provision this browser first');
    const existing = await this.prisma.licenseActivation.findUnique({where:{licenseId_deviceId:{licenseId:license.id,deviceId:installationId}}});
    if (!existing || existing.status !== 'active' || existing.installationId !== installationId) await activations.activateForOwner(license.id,installationId,actor);
    const envelope = await this.issue({licenseId:license.id,installationId},actor);
    return {kind:'independent' as const,accountId:actor.accountId,envelope};
  }
  /** Isolated test account only. Registration is explicit; never settles payments. */
  async renewSubscription(args:{licenseId:string;installationId:string},actor:AuthUser, registerNew=false,reactivateReleased=false) {
    const { renewablePilotEnabled, renewRegisteredSubscription } = await import('./renewable-subscription-renewal.js');
    if(!actor?.id||actor.active===false||!renewablePilotEnabled(actor.accountId))throw new ForbiddenException('Renewable pilot unavailable');
    if(typeof args.licenseId!=='string'||!args.licenseId||args.licenseId.length>128||typeof args.installationId!=='string'||!(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(args.installationId)))throw new BadRequestException('Invalid renewal request');
    const keyId=process.env.ELEEVEON_OFFLINE_CERTIFICATE_KEY_ID;
    const privateKeyPem=process.env.ELEEVEON_OFFLINE_CERTIFICATE_PRIVATE_KEY_PEM?.replace(/\\n/g,'\n');
    if(!keyId||!privateKeyPem)throw new ServiceUnavailableException('Offline certificate signing is not configured');
    try {
      if(reactivateReleased)return await this.prisma.$transaction(tx=>renewRegisteredSubscription(tx,{...args,accountId:actor.accountId,userId:actor.id},{keyId,privateKeyPem},undefined,false,undefined,true),{isolationLevel:'Serializable',timeout:15000});
      return await this.prisma.$transaction(tx=>renewRegisteredSubscription(tx,{...args,accountId:actor.accountId,userId:actor.id},{keyId,privateKeyPem},undefined,registerNew),{isolationLevel:'Serializable',timeout:15000});
    } catch {
      // Do not disclose database internals, receipt evidence or signing material.
      throw new ForbiddenException('Renewable certificate unavailable; review the paid period and device registration.');
    }
  }
  async issue(args:{licenseId:string;installationId:string}, actor:AuthUser) {
    if(!actor || actor.active===false || !actor.accountId) throw new ForbiddenException('Authenticated account required');
    if(!actor.memberships?.some(m=>m.accountId===actor.accountId && m.active===true && m.status==='active' && (m.role==='owner' || m.role==='super_admin' || m.role==='developer'))) {
      throw new ForbiddenException('Account owner or authorized operator required');
    }
    if(!/^[0-9a-f-]{36}$/i.test(args.installationId)) throw new BadRequestException('Invalid native installation ID');
    const kid=process.env.ELEEVEON_OFFLINE_CERTIFICATE_KEY_ID;
    const privateKey=process.env.ELEEVEON_OFFLINE_CERTIFICATE_PRIVATE_KEY_PEM?.replace(/\\n/g,'\n');
    if(!kid || !privateKey) throw new ServiceUnavailableException('Offline certificate signing is not configured');
    try {
      return await this.prisma.$transaction(async tx=>{
        await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`eleeveon-license:${args.licenseId}`}))`;
        const license=await tx.perpetualLicense.findUnique({where:{id:args.licenseId},include:{versionEntitlements:true}});
        if(!license) throw new NotFoundException('License not found');
        if(license.revokedAt || license.suspendedAt) throw new ForbiddenException('License unavailable');
        if(license.accountId!==actor.accountId) throw new ForbiddenException('License does not belong to your account');
        const [payments,activation,device]=await Promise.all([
          tx.appPayment.findMany({where:{perpetualLicenseId:license.id,accountId:license.accountId}}),
          tx.licenseActivation.findUnique({where:{licenseId_deviceId:{licenseId:license.id,deviceId:args.installationId}}}),
          tx.licenseDevice.findUnique({where:{licenseId_deviceId:{licenseId:license.id,deviceId:args.installationId}}}),
        ]);
        const trial=license.acquisitionMode==='trial' ? independentTrialWindow(license) : null;
        const conditional=await readConditionalFlexWindow(tx,license);
        if(!activation || activation.accountId!==actor.accountId || activation.deviceId!==args.installationId || activation.installationId!==args.installationId || activation.status!=='active' || activation.revokedAt || activation.deactivatedAt) throw new ForbiddenException('Device activation not authorized');
        if(!registeredOfflineDevice(device,activation,actor.accountId,license.id,args.installationId)) throw new ForbiddenException("Device registration not authorized");
        try{if(!conditional&&!trial) assertCertificateEligibility({license,payments,activation,installationId:args.installationId,accountId:actor.accountId});}
        catch(e){throw new BadRequestException(e instanceof Error?e.message:'Not eligible for permanent offline certificate');}
        let versionPolicy:ReturnType<typeof offlineVersionPolicy>;
        let versionGrants:ReturnType<typeof offlineVersionGrants>;
        try{versionPolicy=offlineVersionPolicy(license);versionGrants=offlineVersionGrants(license); }
        catch(e){throw new BadRequestException(e instanceof Error?e.message:"Version entitlement unavailable");}
        // Opt-in only, with separate staging deployment and signing keys. No
        // entitlement query is added to normal certificate issuance when off.
        let featurePolicy: ReturnType<typeof offlineFeaturePolicy>|undefined;
        if(process.env.COMMERCIAL_INDEPENDENT_FEATURE_POLICY==='test') {
          if(process.env.PAYSTACK_MODE!=='test')throw new ForbiddenException('Independent feature pilot requires test environment');
          const snapshot=await tx.accountEntitlement.findUnique({where:{accountId:license.accountId}});
          try {featurePolicy=offlineFeaturePolicy(snapshot,license);}
          catch(e){throw new ForbiddenException(e instanceof Error?e.message:'Feature entitlement unavailable');}
        }
        const now=Math.floor(Date.now()/1000);
        const edition=license.licenseEdition as 'independent_essentials'|'independent_multi_device';
        const claims={v:1 as const,licenseId:license.id,accountId:license.accountId,installationId:args.installationId,edition,issuedAt:now,notBefore:now-10,expiresAt:trial?Math.floor(trial.expiresAt.getTime()/1000):conditional?Math.floor(conditional.expiresAt.getTime()/1000):null,
          ...(trial?{acquisition:'independent_trial'}:conditional?{acquisition:'flex_conditional',agreementId:conditional.agreementId}:{}),entitledMajorVersion:license.licensedMajorVersion!,versionPolicy,...(versionGrants?{versionGrants}:{}),...(featurePolicy?{featurePolicy}:{}),limits:{schools:license.maxSchools,branches:license.maxBranches,users:license.maxUsers,students:license.maxStudents,teachers:license.maxTeachers,devices:license.deviceLimit}};
        return signOfflineCertificate({claims,keyId:kid,privateKeyPem:privateKey});
      },{timeout:15000});
    } catch(e) { throw e; }
  }
}
