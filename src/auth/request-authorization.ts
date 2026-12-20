import { UnauthorizedException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";
import { loadPermissionRevision, permissionRevision, SESSION_MEMBERSHIP_SELECT, SESSION_USER_SELECT } from "./authorization-revision";

const membershipSelect = { ...SESSION_MEMBERSHIP_SELECT, updatedAt: true } as const;
type Membership = Prisma.UserMembershipGetPayload<{ select: typeof membershipSelect }>;
type User = Prisma.AppUserGetPayload<{ select: typeof SESSION_USER_SELECT }> & { memberships: Membership[] };
type Snapshot = { user: User; permissionsRevision: string };
type Cached = Snapshot & { fingerprint: string; loaded: number };
const caches = new WeakMap<PrismaService, Map<string, Cached>>();
const requests = new WeakMap<object, { accountId: string; userId: string; memberships: readonly Membership[] }>();

// Only the original, server-created actor can reuse these exact database rows.
// Keep raw role strings here; aliases normalized for presentation cannot confer authority.
export function bindRequestMemberships<T extends object>(actor: T, user: User): T {
  requests.set(actor, { accountId: user.accountId, userId: user.id,
    memberships: Object.freeze(user.memberships.map(m => Object.freeze({ ...m, updatedAt: new Date(m.updatedAt) }))) });
  return actor;
}
export function requestMemberships(actor: object, accountId: string, userId: string) {
  const entry = requests.get(actor);
  if (!entry || entry.accountId !== accountId || entry.userId !== userId) return undefined;
  return entry.memberships.filter(m => m.accountId === accountId && m.active && m.status === "active");
}

function denied(): never { throw new UnauthorizedException("Session, membership or account is no longer active."); }
function unpack(snapshot: any, userId: string, accountId: string): Snapshot {
  const u = snapshot?.user;
  if (u?.id !== userId || u.accountId !== accountId || u.account?.id !== accountId ||
      u.active !== true || u.account.status !== "active" || !Array.isArray(u.memberships) ||
      !u.memberships.length || !Array.isArray(snapshot.rules)) return denied();
  const memberships = u.memberships.map((m: Membership) => {
    const updatedAt = new Date(m.updatedAt);
    if (!m.id || m.accountId !== accountId || !m.active || m.status !== "active" || !Number.isFinite(+updatedAt)) return denied();
    return Object.freeze({ ...m, updatedAt });
  });
  const user: User = Object.freeze({ ...u, account: Object.freeze({ ...u.account }),
    lastLoginAt: u.lastLoginAt == null ? null : new Date(u.lastLoginAt), memberships: Object.freeze(memberships) });
  return { user, permissionsRevision: permissionRevision(snapshot.rules) };
}

/**
 * One current PostgreSQL snapshot per protected request. A hit returns one digest
 * and no private profile data. The digest covers the actual selected values,
 * including deletions, role changes and direct SQL updates. The live session is
 * checked even on hits. TTL only limits memory retention, never grants access.
 */
export async function readRequestAuthorization(prisma: PrismaService, userId: string, accountId: string, sid?: string): Promise<Snapshot> {
  if (sid !== undefined && (typeof sid !== "string" || !sid.trim())) return denied();
  if (process.env.AUTH_SESSION_QUERY === "legacy" || process.env.AUTH_PERMISSION_REVISION_QUERY === "legacy") {
    const [user, permissionsRevision, session] = await Promise.all([
      prisma.appUser.findFirst({ where: { id: userId, accountId, active: true },
        select: { ...SESSION_USER_SELECT, memberships: {
          where: { accountId, active: true, status: "active", endedAt: null, suspendedAt: null },
          orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }, { id: "asc" }], select: membershipSelect } } }),
      loadPermissionRevision(prisma, accountId),
      sid ? prisma.userSession.findFirst({ where: { id: sid, userId, accountId, revokedAt: null, expiresAt: { gt: new Date() } }, select: { id: true } }) : true,
    ]);
    if (!user || user.account.status !== "active" || !user.memberships.length || !session) return denied();
    return { user, permissionsRevision };
  }
  let cache = caches.get(prisma);
  if (!cache) { cache = new Map(); caches.set(prisma, cache); }
  const key = JSON.stringify([accountId, userId, sid ?? null]);
  const previous = cache.get(key);
  const known = previous && Date.now() - previous.loaded < 300_000 ? previous : null;
  const rows = await prisma.$queryRaw<Array<{ fingerprint: string; snapshot: unknown }>>`
    WITH eleeveon_request_auth AS MATERIALIZED (
      SELECT jsonb_build_object('user', jsonb_build_object(
        'id', u.id, 'accountId', u."accountId", 'fullName', u."fullName", 'email', u.email,
        'phone', u.phone, 'role', u.role, 'active', u.active,
        'lastLoginAt', (extract(epoch FROM u."lastLoginAt") * 1000)::bigint,
        'account', jsonb_build_object('id', a.id, 'name', a.name, 'email', a.email,
          'phone', a.phone, 'country', a.country, 'currency', a.currency, 'status', a.status),
        'memberships', (SELECT jsonb_agg(jsonb_build_object(
          'id', m.id, 'accountId', m."accountId", 'role', m.role, 'schoolId', m."schoolId",
          'branchId', m."branchId", 'teacherId', m."teacherId", 'studentId', m."studentId",
          'parentId', m."parentId", 'active', m.active, 'status', m.status, 'isDefault', m."isDefault",
          'updatedAt', (extract(epoch FROM m."updatedAt") * 1000)::bigint
        ) ORDER BY m."isDefault" DESC, m."createdAt", m.id)
        FROM public."UserMembership" m WHERE m."userId" = u.id AND m."accountId" = a.id
          AND m.active AND m.status = 'active' AND m."endedAt" IS NULL AND m."suspendedAt" IS NULL)
      ), 'rules', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', p.id, 'moduleKey', p."moduleKey", 'moduleLabel', p."moduleLabel",
        'owner', p.owner, 'admin', p.admin, 'branch', p.branch, 'teacher', p.teacher,
        'student', p.student, 'parent', p.parent, 'accountant', p.accountant, 'locked', p.locked
      ) ORDER BY p."moduleKey") FROM public."PermissionRule" p WHERE p."accountId" = a.id), '[]'::jsonb)) AS snapshot
      FROM public."AppUser" u JOIN public."Account" a ON a.id = u."accountId"
      WHERE u.id = ${userId} AND a.id = ${accountId} AND u.active AND a.status = 'active'
        AND (${sid ?? null}::text IS NULL OR EXISTS (SELECT 1 FROM public."UserSession" s
          WHERE s.id = ${sid ?? null}::text AND s."accountId" = a.id AND s."userId" = u.id
            AND s."revokedAt" IS NULL AND s."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')))
    ), checked AS MATERIALIZED (
      SELECT snapshot, encode(sha256(convert_to(snapshot::text, 'UTF8')), 'hex') AS fingerprint
      FROM eleeveon_request_auth
    ) SELECT fingerprint, CASE WHEN fingerprint = ${known?.fingerprint ?? ""} THEN NULL ELSE snapshot END AS snapshot FROM checked
  `;
  const row = rows[0];
  if (!row || !row.fingerprint) { cache.delete(key); return denied(); }
  if (known && row.snapshot === null && known.fingerprint === row.fingerprint) return known;
  const value = unpack(row.snapshot, userId, accountId);
  cache.delete(key);
  cache.set(key, { ...value, fingerprint: row.fingerprint, loaded: Date.now() });
  if (cache.size > 512) { const first = cache.keys().next().value; if (first !== undefined) cache.delete(first); }
  return value;
}
