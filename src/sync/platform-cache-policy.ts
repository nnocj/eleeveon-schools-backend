/** Phase A: scope platform cache reads without changing authorization. */
import { PLATFORM_CACHE_TABLE_NAMES } from "./sync-table-registry";

export type PlatformCacheProfile = "core" | "full";

// Security, licensing, announcements and preferences remain available in routine refreshes.
// Detailed billing history, diagnostic payloads, integration logs and jobs use full refreshes.
export const CORE_PLATFORM_CACHE_TABLES = [
  "accounts", "appUsers", "userMemberships", "permissionRules",
  "commercialPlans", "subscriptionPlans", "accountSubscriptions",
  "privateOffers", "privateOfferAssignments", "pricingOverrides", "accountEntitlements",
  "perpetualLicenses", "licenseActivations", "supportedLocales", "accountLocaleSettings",
  "userLocalePreferences", "membershipLocalePreferences", "platformReleases",
  "platformReleaseNotes", "platformAnnouncements", "accountFeatureFlags", "accountSystemSettings",
] as const satisfies readonly (typeof PLATFORM_CACHE_TABLE_NAMES)[number][];

const coreTables = new Set<string>(CORE_PLATFORM_CACHE_TABLES);
export function includesPlatformCacheTable(profile: PlatformCacheProfile, table: string): boolean {
  return profile === "full" || coreTables.has(table);
}

// Only unbounded, account-scoped upsert collections use a timestamp delta.
// Authorization, entitlements, active filters, capped history and time-sensitive
// announcements retain snapshot semantics. A periodic full snapshot repairs gaps.
const deltaTables = new Set(["accountFeatureFlags", "accountSystemSettings"]);
export function platformCacheQueryArgs(
  profile: PlatformCacheProfile,
  table: string,
  args: Record<string, unknown>,
  since?: Date,
): Record<string, unknown> {
  if (profile !== "core" || !since || !deltaTables.has(table)) return args;
  return { ...args, where: { ...(args.where as Record<string, unknown>), updatedAt: { gte: since } } };
}

// Legacy registry entries with no matching model in the supplied Prisma schema.
// They remain compatible with deployments that provide those delegates. Their
// absence is not a failed database query and must not trigger a retry loop.
export const OPTIONAL_PLATFORM_CACHE_TABLES = new Set<string>([
  "commercialPlans", "accountLocaleSettings", "userLocalePreferences",
  "membershipLocalePreferences", "platformReleaseNotes",
]);
