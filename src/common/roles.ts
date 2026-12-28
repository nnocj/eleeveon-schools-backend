export type AppRole =
  | "developer"
  | "platform_team"
  | "marketing_manager"
  | "marketing_staff"
  | "customer_service"
  | "owner"
  | "super_admin"
  | "branch_admin"
  | "admin"
  | "teacher"
  | "student"
  | "accountant"
  | "parent";

export const ALL_APP_ROLES: AppRole[] = [
  "developer",
  "platform_team",
  "marketing_manager",
  "marketing_staff",
  "customer_service",
  "owner",
  "super_admin",
  "branch_admin",
  "admin",
  "teacher",
  "student",
  "accountant",
  "parent",
];

export const DEVELOPER_ROLES: AppRole[] = [
  "developer",
  "platform_team",
];

export const OWNER_ROLES: AppRole[] = [
  "owner",
  "super_admin",
];

export const SCHOOL_ADMIN_ROLES: AppRole[] = [
  "admin",
];

export const BRANCH_ADMIN_ROLES: AppRole[] = [
  "branch_admin",
];

export const ACCOUNTANT_ROLES: AppRole[] = [
  "accountant",
];

export const ADMIN_ROLES: AppRole[] = [
  "owner",
  "super_admin",
  "admin",
  "branch_admin",
];

export const FINANCE_ROLES: AppRole[] = [
  "owner",
  "super_admin",
  "admin",
  "branch_admin",
  "accountant",
];

export const TEACHER_ROLES: AppRole[] = [
  "teacher",
];

export const STUDENT_ROLES: AppRole[] = [
  "student",
];

export const PARENT_ROLES: AppRole[] = [
  "parent",
];

/**
 * Converts historical and database role aliases into the canonical AppRole
 * names used by guards, decorators, and request actor types.
 *
 * Prisma currently stores the school-level administrator role as
 * "school_admin", while the existing AppRole contract uses "admin".
 */
export function normalizeRole(
  role?: string | null,
): AppRole | undefined {
  if (!role) return undefined;

  const value = role
    .trim()
    .toLowerCase();

  if (
    value === "school_owner" ||
    value === "account_owner"
  ) {
    return "owner";
  }

  if (value === "school_admin") {
    return "admin";
  }

  if (
    value === "appdeveloper" ||
    value === "app_developer"
  ) {
    return "developer";
  }

  return ALL_APP_ROLES.includes(
    value as AppRole,
  )
    ? (value as AppRole)
    : undefined;
}

export function roleIs(
  role: string | null | undefined,
  allowedRoles: readonly AppRole[],
): boolean {
  const normalized =
    normalizeRole(role);

  return Boolean(
    normalized &&
      allowedRoles.includes(
        normalized,
      ),
  );
}

export function isDeveloper(
  role?: string | null,
): boolean {
  const normalized =
    normalizeRole(role);

  return Boolean(
    normalized &&
      DEVELOPER_ROLES.includes(
        normalized,
      ),
  );
}

export function isOwner(
  role?: string | null,
): boolean {
  const normalized =
    normalizeRole(role);

  return Boolean(
    normalized &&
      OWNER_ROLES.includes(
        normalized,
      ),
  );
}

export function isAdminLike(
  role?: string | null,
): boolean {
  const normalized =
    normalizeRole(role);

  return Boolean(
    normalized &&
      ADMIN_ROLES.includes(
        normalized,
      ),
  );
}
export const RESTRICTED_PLATFORM_ROLES = ["marketing_manager", "marketing_staff", "customer_service"] as const;
export type RestrictedPlatformRole = typeof RESTRICTED_PLATFORM_ROLES[number];
export function isRestrictedPlatformRole(role: unknown): role is RestrictedPlatformRole {
  return RESTRICTED_PLATFORM_ROLES.includes(role as RestrictedPlatformRole);
}
// Existing account/school management must not create or assign restricted identities.
export const LEGACY_APP_ROLES = ALL_APP_ROLES.filter(role => !isRestrictedPlatformRole(role));
export function actorHasRestrictedPlatformRole(actor: {role?: unknown;activeRole?: unknown;memberships?: readonly {role?:unknown}[]}): boolean {
  return isRestrictedPlatformRole(actor.role) || isRestrictedPlatformRole(actor.activeRole) || Boolean(actor.memberships?.some(m=>isRestrictedPlatformRole(m.role)));
}

/** A restricted staff login must belong exclusively to the configured platform account and exact account-level role. */
export function dedicatedPlatformIdentityValid(accountId:string,fallbackRole:AppRole,memberships:readonly {role:AppRole;accountId?:string;schoolId?:string|null;branchId?:string|null;teacherId?:string|null;studentId?:string|null;parentId?:string|null}[],platformId:string|undefined):boolean {
  const restricted=isRestrictedPlatformRole(fallbackRole)||memberships.some(m=>isRestrictedPlatformRole(m.role));
  if(!restricted)return true;
  if(!platformId||accountId!==platformId.trim()||!isRestrictedPlatformRole(fallbackRole)||memberships.length!==1)return false;
  const m=memberships[0];
  return m.role===fallbackRole&&m.accountId===accountId&&!m.schoolId&&!m.branchId&&!m.teacherId&&!m.studentId&&!m.parentId;
}
