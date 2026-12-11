import { statusAt } from "../commercial/deployment-policy";

/** Deliberate opt-in for staging; legacy accounts are not gated by default. */
export function featureWriteEnforced(): boolean {
  return process.env.COMMERCIAL_FEATURE_WRITE_ENFORCEMENT === "enforce";
}

// Only map unambiguous module tables. Financial settlement, safety events,
// core academic records and shared media must not be blocked by this pilot.
const TABLE_FEATURES: Readonly<Record<string,string>> = Object.freeze(Object.fromEntries([
  ...["reportCards", "reportCardItems", "reportCardTemplates", "reportCardTemplateSettings", "reportCardTemplateAssignments", "studentReportSnapshots"].map(t=>[t,"reports"]),
  ...["attendance", "studentAttendanceSummaries", "teacherAttendance"].map(t=>[t,"attendance"]),
  ...["announcements", "announcementRecipients", "messageThreads", "messages", "notificationTemplates"].map(t=>[t,"communications"]),
]));

export function featureForSyncWrite(tableName: string, isDeleted: boolean): string | null {
  if (isDeleted || !Object.prototype.hasOwnProperty.call(TABLE_FEATURES, tableName)) return null;
  return TABLE_FEATURES[tableName];
}

type FeatureSnapshot = { accountId: string; status: unknown; validUntil?: Date | string | null; graceEndsAt?: Date | string | null; featureFlags: unknown };
/** Treat missing, malformed, wrong-account and expired permissions as denied. */
export function permitsFeatureWrite(snapshot: FeatureSnapshot | null, accountId: string, feature: string, at = new Date()): boolean {
  if (!accountId || !snapshot || snapshot.accountId !== accountId) return false;
  const state = statusAt(snapshot, at);
  if (state !== "active" && state !== "trial") return false;
  const flags = snapshot.featureFlags;
  return !!flags && typeof flags === "object" && !Array.isArray(flags) &&
    Object.prototype.hasOwnProperty.call(flags, feature) && (flags as Record<string,unknown>)[feature] === true;
}
