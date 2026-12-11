import { Injectable } from "@nestjs/common";
import {
  compareVersions,
  isNumericAppVersion,
  majorVersion,
  versionWithinRange,
} from "./utils/version.util";

import { offlineVersionPolicy, offlineVersionGrants } from "./offline-certificate-eligibility";

@Injectable()
export class LicensePolicyService {
  graceEndsAt(license: {
    nextValidationAt: Date | null;
    offlineGraceDays: number | null;
  }): Date | null {
    if (!license.nextValidationAt) return null;

    return new Date(
      license.nextValidationAt.getTime() +
        Math.max(
          0,
          license.offlineGraceDays ?? 0,
        ) *
          86_400_000,
    );
  }

  nextValidationAt(
    from: Date,
    intervalDays?: number | null,
  ): Date | null {
    if (!intervalDays || intervalDays <= 0) {
      return null;
    }

    return new Date(
      from.getTime() +
        intervalDays * 86_400_000,
    );
  }

  /** Use the same explicit purchased rows as the browser certificate. Legacy
   * licenses without rows retain the existing plan-bound online policy. */
  versionAllowedForLicense(license: Parameters<typeof offlineVersionGrants>[0] & {
    deploymentMode: string; entitledVersion:string; updatePolicy:string;
    plan:{minimumAppVersion:string|null;maximumAppVersion:string|null};
  }, appVersion?:string, now=new Date()):boolean {
    if(license.deploymentMode==='offline_local'&&license.updatePolicy==='version_locked'&&license.versionEntitlements?.length){
      try {
        const current=offlineVersionPolicy(license,now);
        const grants=offlineVersionGrants(license,now);
        if(appVersion==null)return true; // Legacy raw clients may omit the version.
        if(!isNumericAppVersion(appVersion))return false;
        const rights=grants??[{majorVersion:license.licensedMajorVersion!,...current}];
        return rights.some(r=>r.majorVersion===majorVersion(appVersion)&&versionWithinRange(appVersion,r.minimumAppVersion,r.maximumAppVersion));
      } catch { return false; }
    }
    const row=license.versionEntitlements?.find(r=>r.status==='active');
    return this.versionAllowed({appVersion,entitledVersion:license.entitledVersion,licensedMajorVersion:license.licensedMajorVersion,minimumAppVersion:row?.minimumAppVersion??license.plan.minimumAppVersion,maximumAppVersion:row?.maximumAppVersion??license.plan.maximumAppVersion,updatePolicy:license.updatePolicy});
  }

  versionAllowed(input: {
    appVersion?: string;
    entitledVersion: string;
    licensedMajorVersion?: number | null;
    minimumAppVersion?: string | null;
    maximumAppVersion?: string | null;
    updatePolicy: string;
  }): boolean {
    // Older clients may omit the version; a provided value must never be coerced to zero.
    if (input.appVersion == null) return true;
    if (!isNumericAppVersion(input.appVersion)) return false;
    if (input.minimumAppVersion && !isNumericAppVersion(input.minimumAppVersion)) return false;
    if (input.maximumAppVersion && !isNumericAppVersion(input.maximumAppVersion)) return false;

    if (
      !versionWithinRange(
        input.appVersion,
        input.minimumAppVersion,
        input.maximumAppVersion,
      )
    ) {
      return false;
    }

    if (
      input.updatePolicy !== "version_locked"
    ) {
      return true;
    }

    if (
      input.licensedMajorVersion !== null &&
      input.licensedMajorVersion !== undefined
    ) {
      return (
        majorVersion(input.appVersion) ===
        input.licensedMajorVersion
      );
    }

    if (!isNumericAppVersion(input.entitledVersion)) return false;
    return (
      compareVersions(
        input.appVersion,
        input.entitledVersion,
      ) <= 0
    );
  }
}
