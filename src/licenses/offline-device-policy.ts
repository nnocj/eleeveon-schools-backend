export type OfflineDevice = {accountId:string;licenseId:string;deviceId:string;status:string;revokedAt:Date|null;machineFingerprintHash:string|null};
export type OfflineActivation = {machineFingerprintHash:string|null};
/** Both persisted device and activation must refer to the same browser registration. */
export function registeredOfflineDevice(device:OfflineDevice|null, activation:OfflineActivation|null, accountId:string, licenseId:string, installationId:string) {
  return !!device && !!activation && device.accountId===accountId && device.licenseId===licenseId && device.deviceId===installationId && device.status==='active' && !device.revokedAt && !!device.machineFingerprintHash && device.machineFingerprintHash===activation.machineFingerprintHash;
}
