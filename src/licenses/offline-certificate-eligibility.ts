/** Commercial preflight. This decision is evaluated on server-authoritative DB records only. */
export interface CertificateLicense {
  id: string; accountId: string; status: string; deploymentMode: string;
  acquisitionMode: string; balanceRemaining: number; ownershipStatus: string;
  ownershipCompletedAt: Date|null; listAmount: number; discountAmount: number;
  amountPaid: number; licensedMajorVersion: number|null; maxSchools: number|null;
  maxBranches: number|null; maxUsers: number|null; maxStudents: number|null;
  maxTeachers: number|null; deviceLimit: number|null;
  requiresPeriodicValidation: boolean; licenseEdition: string|null; metadata?:unknown;
}
export interface CertificatePayment { accountId:string; status:string; amount:number; provider:string|null; providerReference:string|null; paidAt:Date|null; method?:string; purchaseAgreementId?:string|null; perpetualLicenseId?:string|null; metadata?:unknown }
export interface CertificateActivation { accountId:string; deviceId:string; status:string; revokedAt:Date|null }
export function assertCertificateEligibility(args:{ license:CertificateLicense; payments:CertificatePayment[]; activation:CertificateActivation|null; installationId:string; accountId:string }): void {
  const {license:l,payments,activation:a,installationId,accountId}=args;
  if(l.accountId!==accountId || !accountId) throw Error('Account mismatch');
  if(l.status!=='active' || l.deploymentMode!=='offline_local') throw Error('Offline local license not active');
  if(!['independent_essentials','independent_multi_device'].includes(l.licenseEdition??'')) throw Error('Incorrect license edition');
  if(l.requiresPeriodicValidation) throw Error('Periodic validation cannot be used for permanent offline activation');
  if(!['outright','installment'].includes(l.acquisitionMode) || l.balanceRemaining!==0 || l.ownershipStatus!=='completed' || !l.ownershipCompletedAt) throw Error('Permanent ownership not confirmed');
  if(!a || a.accountId!==accountId || a.deviceId!==installationId || a.status!=='active' || a.revokedAt) throw Error('Device activation not authorized');
  const agreementId=(l.metadata as {agreementId?:unknown}|null)?.agreementId;
  const eligible=payments.filter(p=>p.accountId===accountId && p.status==='paid' && p.paidAt && p.provider==='paystack' && !!p.providerReference && (l.acquisitionMode!=='installment'||(p.method==='independent_flex'&&typeof agreementId==='string'&&p.purchaseAgreementId===agreementId&&p.perpetualLicenseId===l.id&&(p.metadata as {verifiedPaystackAmountKobo?:unknown}|null)?.verifiedPaystackAmountKobo===p.amount*100)));
  const total=[...new Map(eligible.map(p=>[p.providerReference,p])).values()].reduce((s,p)=>s+p.amount,0);
  const required=Math.max(0,l.listAmount-l.discountAmount);
  if(required<=0 || total<required || l.amountPaid<required) throw Error('Insufficient verified paid transaction evidence');
  if(!Number.isSafeInteger(l.licensedMajorVersion) || (l.licensedMajorVersion??0)<1) throw Error('No entitled major version');
}

/** Signed commercial version bounds. Do not derive purchased rights from mutable plan pricing. */
export type OfflineVersionPolicy = {minimumAppVersion:string|null; maximumAppVersion:string|null; validUntil:number|null};
type VersionRow = {accountId:string;licenseId:string;productCode:string;version:string;majorVersion:number|null;minimumAppVersion:string|null;maximumAppVersion:string|null;status:string;expiresAt:Date|null};
const versionParts=(value:unknown):number[]=>{
  if(typeof value!=='string'||!/^v?\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/i.test(value.trim()))throw Error('Invalid licensed version range');
  const parts=value.trim().replace(/^v/i,'').split(/[-+]/)[0].split('.').map(Number);
  if(parts.some(x=>!Number.isSafeInteger(x)))throw Error('Invalid licensed version range');
  return [parts[0],parts[1]??0,parts[2]??0];
};
const compareVersion=(a:string,b:string):number=>{const x=versionParts(a),y=versionParts(b);for(let i=0;i<3;i++)if(x[i]!==y[i])return x[i]>y[i]?1:-1;return 0;};
const record=(v:unknown):Record<string,unknown>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};
export function offlineVersionPolicy(l:{id:string;accountId:string;productCode?:string;status:string;acquisitionMode:string;licensedMajorVersion:number|null;entitledVersion?:string;metadata?:unknown;versionEntitlements?:VersionRow[]},now=new Date()):OfflineVersionPolicy {
  if(!Number.isFinite(+now)||!Number.isSafeInteger(l.licensedMajorVersion)||l.licensedMajorVersion!<1)throw Error('Invalid licensed major version');
  const metadata=record(l.metadata);
  // Pending purchases have no permanent version row yet; use their immutable quote. Trial packages are currently major-only.
  const snapshot=record(l.acquisitionMode==='installment'?metadata.configuredFlex:l.acquisitionMode==='outright'?metadata.configuredOutright:undefined);
  let min:unknown=snapshot.minimumAppVersion??null,max:unknown=snapshot.maximumAppVersion??null,validUntil:number|null=null;
  if(l.status==='active' && l.versionEntitlements?.length){
    const rows=l.versionEntitlements.filter(r=>r.version===l.entitledVersion&&r.majorVersion===l.licensedMajorVersion&&r.accountId===l.accountId&&r.licenseId===l.id&&r.productCode===(l.productCode??'eleeveon_schools'));
    if(rows.length!==1||rows[0].status!=='active')throw Error('Current version entitlement unavailable');
    const row=rows[0]; min=row.minimumAppVersion;max=row.maximumAppVersion;
    if(row.expiresAt!==null){const expires=+row.expiresAt;if(!Number.isFinite(expires)||expires<=+now)throw Error('Version entitlement expired');validUntil=Math.floor(expires/1000);if(validUntil<=Math.floor(+now/1000))throw Error('Version entitlement expired');}
  }
  // Legacy licenses without a version row retain their previous major-only rights (or saved quote bounds).
  if(min!==null)versionParts(min);if(max!==null)versionParts(max);
  if(min!==null&&max!==null&&compareVersion(min as string,max as string)>0)throw Error('Invalid licensed version range');
  if(min!==null&&versionParts(min)[0]>l.licensedMajorVersion!)throw Error('Licensed range excludes purchased major');
  return {minimumAppVersion:min as string|null,maximumAppVersion:max as string|null,validUntil};
}

/** Explicit historical rights for settled, version-locked licenses. Do not infer
 * ownership of skipped majors or broaden a previously purchased version range.
 * The current entitlement remains mandatory; invalid historical rows grant nothing. */
export type OfflineVersionGrant = OfflineVersionPolicy & {majorVersion:number};
export function offlineVersionGrants(l:Parameters<typeof offlineVersionPolicy>[0] & {updatePolicy?:string;ownershipStatus?:string;balanceRemaining?:number},now=new Date()):OfflineVersionGrant[]|undefined {
  if(l.status!=='active'||l.ownershipStatus!=='completed'||l.balanceRemaining!==0||!['outright','installment'].includes(l.acquisitionMode)||l.updatePolicy!=='version_locked'||!l.versionEntitlements?.length)return undefined;
  const current=offlineVersionPolicy(l,now);
  // Existing single-row licenses keep the F6.11 format; a multi-row license
  // uses explicit grants even if all historical rows have expired/revoked.
  if(l.versionEntitlements.length===1)return undefined;
  const major=l.licensedMajorVersion!;
  const grants:OfflineVersionGrant[]=[{majorVersion:major,...current}];
  for(const r of l.versionEntitlements){
    if(r.accountId!==l.accountId||r.licenseId!==l.id||r.productCode!==(l.productCode??'eleeveon_schools')||r.status!=='active'||!Number.isSafeInteger(r.majorVersion)||r.majorVersion!<1||r.majorVersion!>=major)continue;
    try {
      if(versionParts(r.version)[0]!==r.majorVersion)continue;
      const policy=offlineVersionPolicy({...l,entitledVersion:r.version,licensedMajorVersion:r.majorVersion,versionEntitlements:[r]},now);
      if(policy.maximumAppVersion!==null&&versionParts(policy.maximumAppVersion)[0]<r.majorVersion!)continue;
      grants.push({majorVersion:r.majorVersion!,...policy});
    }catch{/* Invalid/expired historical entitlement is not a grant. */}
  }
  return grants;
}

/** Staging-only signed snapshot of explicit commercial write rights. Missing or
 * malformed flags must not silently become grants or alter existing ownership. */
export type OfflineFeaturePolicy = {v:1;flags:{reports:boolean;attendance:boolean;communications:boolean};validUntil:number|null};
export function offlineFeaturePolicy(snapshot:{accountId:string;perpetualLicenseId:string|null;status:string;validUntil:Date|null;featureFlags:unknown}|null,license:{id:string;accountId:string},now=new Date()):OfflineFeaturePolicy {
  if(!snapshot||snapshot.accountId!==license.accountId||snapshot.perpetualLicenseId!==license.id||!['active','trial'].includes(snapshot.status)||!Number.isFinite(+now))throw Error('Matching active feature entitlement required');
  const raw=record(snapshot.featureFlags);
  const keys=['reports','attendance','communications'] as const;
  if(keys.some(k=>!Object.prototype.hasOwnProperty.call(raw,k)||typeof raw[k]!=='boolean'))throw Error('Explicit feature flags required');
  const validUntil=snapshot.validUntil===null?null:Math.floor(+snapshot.validUntil/1000);
  if(validUntil!==null&&(!Number.isSafeInteger(validUntil)||validUntil<=Math.floor(+now/1000)))throw Error('Feature entitlement expired');
  return {v:1,flags:{reports:raw.reports as boolean,attendance:raw.attendance as boolean,communications:raw.communications as boolean},validUntil};
}
