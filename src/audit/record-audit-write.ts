import { validDeviceTime, reportedLocalAudit } from "./audit-client-evidence";
import { Prisma } from "@prisma/client";
import type { SyncRecord } from "@prisma/client";
import type { AuthUser } from "../common/auth-user";
import { financeSameContent, financeScope, sameFinanceScope, scopedFinance } from "../finance/finance-audit-write";

export const STUDENT_AUDIT_MODULE = "school_student_audit_v1";
export const TEACHER_AUDIT_MODULE = "school_teacher_audit_v1";
export const STUDENT_AUDIT_TABLES = ["students", "studentEnrollments"] as const;
export const TEACHER_AUDIT_TABLES = ["teachers", "classTeachers", "classSubjects"] as const;
export function peopleAuditModule(table: string) {
  if ((STUDENT_AUDIT_TABLES as readonly string[]).includes(table)) return STUDENT_AUDIT_MODULE;
  if ((TEACHER_AUDIT_TABLES as readonly string[]).includes(table)) return TEACHER_AUDIT_MODULE;
  return null;
}
type Row = Record<string, any>;
type Incoming = { updatedAt?: number; auditDeviceTime?: number; deviceId?: string | null; auditClient?: unknown };
const safeFields = new Set(["id","fullName","admissionNumber","organizationId","departmentId","currentClassId","classId","studentId","teacherId","subjectId","curriculumSubjectId","academicStructureId","academicPeriodId","startDate","endDate","role","title","status","active","isDeleted"]);
function snapshot(p: Row): Prisma.InputJsonObject {
  return Object.fromEntries(Object.entries(p).filter(([k,v])=>safeFields.has(k)&&(v===null||typeof v==="string"||typeof v==="boolean"||(typeof v==="number"&&Number.isFinite(v)))).map(([k,v])=>[k,typeof v==="string"?v.slice(0,200):v])) as Prisma.InputJsonObject;
}
function payload(r: SyncRecord): Row { return {...(r.payload as Row),accountId:r.accountId,id:r.localId||r.id,isDeleted:r.isDeleted}; }
export function peopleAuditData(actor: AuthUser, before: SyncRecord | null | undefined, saved: SyncRecord, incoming: Incoming): Prisma.AuditLogCreateInput | null {
  const moduleKey=peopleAuditModule(saved.tableName);
  if(!moduleKey)return null;
  const after=payload(saved), old=before?payload(before):undefined;
  if(!scopedFinance(after))return null;
  const sameScope=!old||sameFinanceScope(old,after);
  // Class subjects are audited here only for changes to the teacher assignment.
  if(saved.tableName==="classSubjects"&&(!old?.teacherId&&!after.teacherId||sameScope&&old&&old.teacherId===after.teacherId&&old.isDeleted===after.isDeleted))return null;
  // Repeated delivery of an unchanged revision must not manufacture more events.
  if(before&&old&&sameScope&&before.version===saved.version&&financeSameContent(old,after))return null;
  const action=!before?(saved.isDeleted?"delete":"create"):saved.isDeleted&&!before.isDeleted?"delete":before.isDeleted&&!saved.isDeleted?"restore":"update";
  const safeBefore=old&&sameScope?snapshot(old):undefined,safeAfter=snapshot(after);
  return {...financeScope(after),moduleKey,action,entityType:saved.tableName,entityId:saved.localId||saved.id,actorUserId:actor.id,actorEmail:actor.email,actorRole:actor.activeRole||actor.role,deviceId:incoming.deviceId||saved.deviceId||"unknown",before:safeBefore,after:safeAfter,
    metadata:{source:"sync",beforeVersion:before?.version??null,afterVersion:saved.version,clientUpdatedAt:validDeviceTime(incoming.auditDeviceTime??incoming.updatedAt),...reportedLocalAudit(incoming.auditClient,actor.id),retainedFieldsOnly:true,previousScopeOmitted:!sameScope}};
}
export async function appendPeopleAudit(tx: Prisma.TransactionClient, actor: AuthUser, before: SyncRecord | null | undefined, saved: SyncRecord, incoming: Incoming) {
  const data=peopleAuditData(actor,before,saved,incoming);
  if(data)await tx.auditLog.create({data});
  return saved;
}
