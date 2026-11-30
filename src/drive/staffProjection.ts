export type StaffScope={accountId:string;membershipId:string;role:string;schoolId:string;branchId:string;teacherId:string|null};
export function projectRoster(scope:StaffScope, input:unknown, assignments?:Assignment[]){
 if(scope.role!=='branch_admin'&&scope.role!=='teacher')throw new Error('Invalid role');
 if(!Array.isArray(input)||input.length>1000)throw new Error('Invalid roster size');
 const seen=new Set<string>();
 return input.map((r:any)=>{
  if(!r||r.accountId!==scope.accountId||r.schoolId!==scope.schoolId||r.branchId!==scope.branchId||typeof r.id!=='string'||!r.id||r.id.length>128||seen.has(r.id)||typeof r.fullName!=='string'||r.fullName.length>300||typeof r.currentClassId!=='string'||!r.currentClassId||r.currentClassId.length>128)throw new Error('Invalid roster record');
  if(scope.role==='teacher'&&!assignments?.some(a=>a.classId===r.currentClassId))throw new Error('Class not assigned');
  seen.add(r.id);
  return {id:r.id,fullName:r.fullName,currentClassId:r.currentClassId};
 });
}
export function scopeIdentity(s:StaffScope){return JSON.stringify([s.accountId,s.membershipId,s.role,s.schoolId,s.branchId,s.teacherId]);}

export type Assignment={classId:string;subjectId:string};
export function validateAssignments(input:unknown):Assignment[]{
 if(!Array.isArray(input)||input.length>500)throw new Error('Invalid assignments');
 const seen=new Set<string>();return input.map(a=>{if(!a||typeof a.classId!=='string'||!a.classId||a.classId.length>128||typeof a.subjectId!=='string'||!a.subjectId||a.subjectId.length>128)throw new Error('Invalid assignment');const k=JSON.stringify([a.classId,a.subjectId]);if(seen.has(k))throw new Error('Duplicate assignment');seen.add(k);return {classId:a.classId,subjectId:a.subjectId};});
}
