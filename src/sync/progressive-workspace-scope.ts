// A focus is a narrowing of ALREADY tenant- and role-authorized records.
// Keep shared definitions and legacy rows without relationship information;
// never use a client-provided class/subject to expand permissions.
export function narrowWorkspaceRecords<T extends {tableName: string; localId?: string | null; payload: any; isDeleted?: boolean}>(rows: T[], classId: string, classSubjectId?: string): T[] {
  const id = (r: T) => String(r.payload?.id || r.localId || "");
  const val = (v: unknown) => typeof v === "string" ? v : "";
  const subjects = new Map(rows.filter(r => r.tableName === "classSubjects").map(r => [id(r), r.payload || {}]));
  const chosen = classSubjectId ? subjects.get(classSubjectId) : undefined;
  if (classSubjectId && (!chosen || val(chosen.classId) !== classId)) return [];
  const studentIds = new Set<string>();
  for (const r of rows) {
    const p = r.payload || {};
    if (r.tableName === "studentEnrollments" && p.classId === classId) studentIds.add(val(p.studentId));
    if (r.tableName === "students" && p.currentClassId === classId) studentIds.add(id(r));
  }
  const parentIds = new Set(rows.filter(r => r.tableName === "studentParents" && studentIds.has(val(r.payload?.studentId))).map(r => val(r.payload?.parentId)));
  const matches = (r: T): boolean => {
    const p = r.payload || {};
    if (r.tableName === "classes") return id(r) === classId;
    if (r.tableName === "students") return studentIds.has(id(r)) || (r.isDeleted === true && !p.currentClassId);
    if (r.tableName === "parents") return parentIds.has(id(r)) || r.isDeleted === true;
    // Subject-level assessment records include older class+subject-only rows.
    if (r.tableName === "classSubjects") return p.classId === classId && (!classSubjectId || id(r) === classSubjectId);
    const cs = val(p.classSubjectId);
    if (cs) {
      if (classSubjectId && cs !== classSubjectId) return false;
      const owner = subjects.get(cs);
      if (owner && owner.classId !== classId) return false;
    }
    if (p.classId && p.classId !== classId) return false;
    if (classSubjectId && chosen?.subjectId && p.subjectId &&
        ["assessmentEntries","computedResults","assessmentApplicabilities","reportCardItems"].includes(r.tableName) &&
        p.subjectId !== chosen.subjectId) return false;
    if (!p.classId && !cs && p.studentId && !studentIds.has(val(p.studentId))) return false;
    return true;
  };
  const compatible = rows.filter(matches);
  const ids = new Map<string, Set<string>>();
  for (const r of compatible) {
    if (!ids.has(r.tableName)) ids.set(r.tableName, new Set());
    ids.get(r.tableName)!.add(id(r));
  }
  const links: Record<string,string> = {reportCardId:"reportCards", invoiceId:"studentFeeInvoices", studentFeeInvoiceId:"studentFeeInvoices", studentRequirementId:"studentRequirements", announcementId:"announcements"};
  const known = new Map<string,Set<string>>();
  for (const r of rows) {
    if (!known.has(r.tableName)) known.set(r.tableName,new Set());
    known.get(r.tableName)!.add(id(r));
  }
  return compatible.filter(r => {
    const p = r.payload || {};
    for (const [field, table] of Object.entries(links)) {
      const ref = val(p[field]);
      if (ref && known.get(table)?.has(ref) && !ids.get(table)?.has(ref)) return false;
    }
    if (r.tableName === "mediaAssets" && p.ownerTable && p.ownerId && known.get(p.ownerTable)?.has(p.ownerId)) {
      return Boolean(ids.get(p.ownerTable)?.has(p.ownerId));
    }
    return true;
  });
}
