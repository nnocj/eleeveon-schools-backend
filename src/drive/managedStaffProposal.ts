import {createHash} from 'crypto';
import {scopeIdentity, type StaffScope} from './staffProjection';
export const managedProposalSyncEnabled=(accountId:string)=>!!accountId&&['INDEPENDENT_MANAGED_RECOVERY_TEST_ACCOUNT','INDEPENDENT_STAFF_RECOVERY_TEST_ACCOUNT','INDEPENDENT_STAFF_JOURNAL_CATCHUP_TEST_ACCOUNT','INDEPENDENT_STAFF_REFRESH_TEST_ACCOUNT','INDEPENDENT_STAFF_PROPOSAL_TEST_ACCOUNT','INDEPENDENT_STAFF_MANAGED_PROPOSAL_SYNC_TEST_ACCOUNT'].every(k=>process.env[k]===accountId);
/** This projection was already restricted using live membership and assignment grants. */
export function rosterFromStaffProjection(snapshot:{tables:{name:string;rows:{value:Record<string,unknown>}[]}[]}){
 const students=snapshot.tables.find(t=>t.name==='students');const classes=snapshot.tables.find(t=>t.name==='classes');const enrollments=snapshot.tables.find(t=>t.name==='studentEnrollments');
 if(!students||!classes||!enrollments)throw Error('Incomplete authorized roster projection');
 const classIds=new Set(classes.rows.map(r=>r.value.id));
 const activePairs=new Set(enrollments.rows.filter(({value:r})=>r.status==='active'||!r.status&&r.active!==false).map(({value:r})=>JSON.stringify([r.studentId,r.classId])));
 return students.rows.filter(({value:r})=>classIds.has(r.currentClassId)&&activePairs.has(JSON.stringify([r.id,r.currentClassId]))).map(({value:r})=>({id:r.id,fullName:r.fullName,currentClassId:r.currentClassId}));
}
export function requestedProposalIds(raw:unknown):string[]{
 if(raw===undefined)return [];
 if(!Array.isArray(raw)||raw.length>100||raw.some(x=>typeof x!=='string'||!/^[a-f0-9-]{36}$/i.test(x))||new Set(raw).size!==raw.length)throw Error('Invalid proposal acknowledgement request');
 return raw;
}
/** Never disclose another membership's receipt or the unrestricted receipt list. */
export function scopedProposalAcknowledgements(scope:StaffScope,ids:string[],receipts:{tag:string;fingerprint:string}[]){
 const byTag=new Map(receipts.map(r=>[r.tag,r.fingerprint]));
 return ids.flatMap(id=>{const tag=createHash('sha256').update(JSON.stringify([scopeIdentity(scope),id])).digest('hex');const fingerprint=byTag.get(tag);return fingerprint?[{id,tag,fingerprint}]:[];});
}

/** Require the exact current projected target as well as the central grant.
 * Do not compare the base revision here: the Owner's atomic writer does that,
 * and a published retry must retain its original revision. */
export function assertManagedProposalTarget(snapshot:{tables:{name:string;rows:{value:Record<string,unknown>}[]}[]},mutation:unknown){
 const p=mutation as Record<string,unknown>;
 if(!p||p.kind==='student_name')return; // student name is covered by the active roster.
 const rows=(name:string)=>snapshot.tables.find(t=>t.name===name)?.rows.map(r=>r.value)??[];
 if(p.kind==='attendance'){assertManagedAttendance(rows,p);return;}
 if(p.kind!=='score'||!rows('classSubjects').some(r=>r.id===p.classSubjectId&&r.classId===p.classId&&r.subjectId===p.subjectId&&r.academicPeriodId===p.academicPeriodId))throw Error('Assigned subject not present in current workspace');
 const matches=rows('assessmentEntries').filter(r=>r.studentId===p.studentId&&r.classId===p.classId&&r.subjectId===p.subjectId&&r.classSubjectId===p.classSubjectId&&r.academicPeriodId===p.academicPeriodId&&r.assessmentStructureItemId===p.assessmentId);
 if(p.baseRevision==='missing'){
  const links=rows('classSubjects').filter(r=>r.id===p.classSubjectId);
  const apps=rows('assessmentApplicabilities').filter(r=>r.classSubjectId===p.classSubjectId&&r.active!==false&&r.isDeleted!==true);
  const items=rows('assessmentStructureItems').filter(r=>r.id===p.assessmentId);
  const link=links[0],app=apps[0],item=items[0];
  if(links.length!==1||apps.length!==1||items.length!==1||link.locked===true||app.locked===true||item.active===false||!app.assessmentStructureId||item.assessmentStructureId!==app.assessmentStructureId||item.entryMode!=='direct'||typeof item.maxScore!=='number'||!Number.isFinite(item.maxScore)||item.maxScore<=0||typeof link.academicStructureId!=='string'||!link.academicStructureId||typeof p.score!=='number'||!Number.isFinite(p.score)||p.score<0||p.score>item.maxScore)throw Error('New score assessment context unavailable');
  if(!rows('studentEnrollments').some(r=>r.studentId===p.studentId&&r.classId===p.classId&&r.academicPeriodId===p.academicPeriodId&&r.academicStructureId===link.academicStructureId&&r.status==='active'&&r.active!==false&&r.isDeleted!==true))throw Error('Current period enrollment required');
  // Exact proposal ID is also the new record ID, allowing an already-published retry.
  if(matches.length>1||matches.length===1&&matches[0].id!==p.id)throw Error('Score already exists; reconcile');
  return;
 }
 if(matches.length!==1||matches[0].locked===true||matches[0].published===true)throw Error('Current editable score not present');
}

/** Projection already filters classTeachers to the actual teacher and live grant. */
function assertManagedAttendance(rows:(name:string)=>Record<string,unknown>[],p:Record<string,unknown>){
 const date=p.date;
 if(typeof date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(Date.parse(date))||new Date(date).toISOString().slice(0,10)!==date||!['present','absent','late'].includes(String(p.status)))throw Error('Invalid daily attendance');
 if(!rows('classTeachers').some(r=>r.classId===p.classId))throw Error('Class teacher assignment required');
 const period=rows('academicPeriods').find(r=>r.id===p.academicPeriodId&&r.academicStructureId===p.academicStructureId);
 if(!period||typeof period.startDate!=='string'||typeof period.endDate!=='string'||date<period.startDate.slice(0,10)||date>period.endDate.slice(0,10))throw Error('Attendance date outside period');
 if(rows('studentEnrollments').filter(r=>r.studentId===p.studentId&&r.classId===p.classId&&r.academicPeriodId===p.academicPeriodId&&r.academicStructureId===p.academicStructureId&&r.status==='active'&&r.active!==false&&r.isDeleted!==true).length!==1)throw Error('Current period enrollment required');
 const matches=rows('attendance').filter(r=>r.studentId===p.studentId&&r.academicPeriodId===p.academicPeriodId&&r.date===date);
 if(matches.length>1||matches.some(r=>r.classId!==p.classId||r.academicStructureId!==p.academicStructureId||r.captureMethod&&r.captureMethod!=='manual'))throw Error('Attendance target ambiguous or not manual');
 if(p.baseRevision==='missing'){if(matches.length&&matches[0].id!==p.id)throw Error('Attendance already exists; reconcile');}
 else if(matches.length!==1)throw Error('Existing attendance not present');
}
