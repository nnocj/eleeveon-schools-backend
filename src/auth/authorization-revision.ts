import { createHash } from "node:crypto";
import type { PrismaService } from "../prisma/prisma.service";

export const SESSION_USER_SELECT = {
  id: true, accountId: true, fullName: true, email: true, phone: true,
  role: true, active: true, lastLoginAt: true,
  account: { select: { id: true, name: true, email: true, phone: true,
    country: true, currency: true, status: true } },
} as const;
export const SESSION_MEMBERSHIP_SELECT = {
  id: true, accountId: true, role: true, schoolId: true, branchId: true,
  teacherId: true, studentId: true, parentId: true, active: true,
  status: true, isDefault: true,
} as const;
const PERMISSION_SELECT = {
  id: true, moduleKey: true, moduleLabel: true, owner: true, admin: true,
  branch: true, teacher: true, student: true, parent: true, accountant: true,
  locked: true,
} as const;
type PermissionRow = Record<keyof typeof PERMISSION_SELECT, unknown>;
export function permissionRevision(rows: readonly PermissionRow[]): string {
  // Reconstruct the existing Prisma select order explicitly. JSONB key ordering
  // differs from JS object ordering; do not hash a raw JSONB object in JS.
  return createHash("sha256").update(JSON.stringify(rows.map(row => ({
    id: row.id, moduleKey: row.moduleKey, moduleLabel: row.moduleLabel,
    owner: row.owner, admin: row.admin, branch: row.branch, teacher: row.teacher,
    student: row.student, parent: row.parent, accountant: row.accountant,
    locked: row.locked,
  })))).digest("hex").slice(0, 24);
}

type RevisionEntry = { fingerprint: string; revision: string };
const caches = new WeakMap<PrismaService, Map<string, RevisionEntry>>();
const MAX_ACCOUNTS = 512;

/** No time-based authorization cache. Every invocation checks the current DB
 * contents, including updates/deletes made outside the NestJS services.
 * Return full permission rows only when the fingerprint has changed. Both
 * values come from the same SQL statement / MVCC snapshot, so concurrent writes
 * cannot cause a revision to be stored under an unrelated fingerprint.
 * This cache stores revision strings only, never permission grants or actors.
 */
export async function loadPermissionRevision(prisma: PrismaService, accountId: string): Promise<string> {
  if (process.env.AUTH_PERMISSION_REVISION_QUERY === "legacy") {
    return permissionRevision(await prisma.permissionRule.findMany({
      where: { accountId }, orderBy: { moduleKey: "asc" }, select: PERMISSION_SELECT,
    }));
  }
  let cache = caches.get(prisma);
  if (!cache) { cache = new Map(); caches.set(prisma, cache); }
  const known = cache.get(accountId);
  const result = await prisma.$queryRaw<Array<{ fingerprint: string; snapshot: unknown }>>`
    WITH permission_snapshot AS (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', "id", 'moduleKey', "moduleKey", 'moduleLabel', "moduleLabel",
        'owner', "owner", 'admin', "admin", 'branch', "branch", 'teacher', "teacher",
        'student', "student", 'parent', "parent", 'accountant', "accountant", 'locked', "locked"
      ) ORDER BY "moduleKey" ASC), '[]'::jsonb) AS snapshot
      FROM public."PermissionRule" WHERE "accountId" = ${accountId}
    ), fingerprinted AS (
      SELECT snapshot, encode(sha256(convert_to(snapshot::text, 'UTF8')), 'hex') AS fingerprint
      FROM permission_snapshot
    )
    SELECT fingerprint, CASE WHEN fingerprint = ${known?.fingerprint ?? ""}
      THEN NULL ELSE snapshot END AS snapshot FROM fingerprinted
  `;
  const row = result[0];
  if (!row || typeof row.fingerprint !== "string") throw new Error("Permission revision query returned no fingerprint.");
  if (row.snapshot === null && known?.fingerprint === row.fingerprint) return known.revision;
  if (!Array.isArray(row.snapshot)) throw new Error("Permission revision query returned an invalid snapshot.");
  const revision = permissionRevision(row.snapshot as PermissionRow[]);
  cache.delete(accountId);
  cache.set(accountId, { fingerprint: row.fingerprint, revision });
  if (cache.size > MAX_ACCOUNTS) { const oldest = cache.keys().next().value; if (oldest !== undefined) cache.delete(oldest); }
  return revision;
}

// A server-created actor is marked by JWT validation, never by token claims,
// request bodies, or a frontend flag. Weak references do not retain sessions.
const verifiedActors = new WeakMap<object, string>();
export function markVerifiedActor<T extends object>(actor: T, accountId: string): T {
  verifiedActors.set(actor, accountId); return actor;
}
export function hasVerifiedAccount(actor: object | undefined, accountId: string): boolean {
  return !!actor && verifiedActors.get(actor) === accountId;
}
