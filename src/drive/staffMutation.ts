import type {StaffScope,Assignment} from './staffProjection';
export type StaffMutation={id:string;studentId:string;classId:string;kind:'score'|'student_name'|'attendance';academicStructureId?:string;date?:string;status?:'present'|'absent'|'late';subjectId?:string;assessmentId?:string;academicPeriodId?:string;classSubjectId?:string;score?:number;fullName?:string;baseRevision?:string};
export function validateStaffMutation(scope:StaffScope,input:unknown,roster:unknown,assignments:Assignment[]):StaffMutation{
 const r=input as Record<string,unknown>|null;
 const id=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=128;
 if(!r||typeof r.id!=='string'||!/^[a-f0-9-]{36}$/i.test(r.id)||!id(r.studentId)||!id(r.classId)||!Array.isArray(roster)||!roster.some(s=>s.id===r.studentId&&s.currentClassId===r.classId))throw Error('Invalid student scope');
 if(r.baseRevision!==undefined&&(typeof r.baseRevision!=='string'||!/^([a-f0-9]{64}|missing)$/.test(r.baseRevision)))throw Error('Invalid base revision');
 const base={id:r.id,studentId:r.studentId,classId:r.classId,...(typeof r.baseRevision==='string'?{baseRevision:r.baseRevision}:{})};
 if(scope.role==='teacher'&&r.kind==='score'&&id(r.subjectId)&&id(r.assessmentId)&&id(r.academicPeriodId)&&id(r.classSubjectId)&&typeof r.score==='number'&&Number.isFinite(r.score)&&r.score>=0&&r.score<=10000&&assignments.some(a=>a.classId===r.classId&&a.subjectId===r.subjectId))return {...base,kind:'score',subjectId:r.subjectId,assessmentId:r.assessmentId,academicPeriodId:r.academicPeriodId,classSubjectId:r.classSubjectId,score:r.score};
 if(scope.role==='teacher'&&r.kind==='attendance'&&id(r.academicStructureId)&&id(r.academicPeriodId)&&typeof r.date==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(r.date)&&(r.status==='present'||r.status==='absent'||r.status==='late')&&typeof r.baseRevision==='string'&&assignments.some(a=>a.classId===r.classId))return {...base,kind:'attendance',academicStructureId:r.academicStructureId,academicPeriodId:r.academicPeriodId,date:r.date,status:r.status};
 if(scope.role==='branch_admin'&&r.kind==='student_name'&&typeof r.fullName==='string'&&r.fullName.trim().length>0&&r.fullName.length<=300)return {...base,kind:'student_name',fullName:r.fullName.trim()};
 throw Error('Unauthorized mutation');
}
