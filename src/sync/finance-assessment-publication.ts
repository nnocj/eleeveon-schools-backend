/** Server-only publication. Frozen configuration never enters generic sync or preview reads. */
import type {Membership,Row} from './finance-assessment-access';
import type {PreviewData,PreviewCommand,PreviewExisting} from './finance-assessment-preview';
import {buildContextReport, type ReportData, type ContextReport} from './publication/assessments/contextReportResults';
import {assessmentChoices,eligibleRoster,directItems, text, type RecordRow} from './publication/assessments/contextScoreEntry';
import type {Scope} from './publication/sync/financeAssessmentOutbox';
const FORMAT='eleeveon-frozen-assessment-v1';
const TEMPLATE='school-assessment-results-v1';
const live=(r:Row,m:Membership)=>r.accountId===m.accountId&&r.schoolId===m.schoolId&&r.branchId===m.branchId&&r.isDeleted!==true&&r.active!==false;
const clean=(r:Row,keys:readonly string[])=>Object.fromEntries(keys.filter(k=>r[k]!==undefined).map(k=>[k,r[k]]));
const identity=['id','accountId','schoolId','branchId','active','isDeleted'];
const pick=(r:Row,keys:string[])=>clean(r,[...identity,...keys]);
const canonical=(v:unknown):string=>JSON.stringify(v,(_k,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);
const sorted=(rows:Row[])=>rows.sort((a,b)=>String(a.id).localeCompare(String(b.id))||canonical(a).localeCompare(canonical(b)));
const scoped=(m:Membership,data:PreviewData,t:keyof PreviewData)=>sorted((data[t]??[]).filter(r=>live(r,m)).map(r=>({...r})));
const scope=(m:Membership):Scope=>({accountId:m.accountId,schoolId:m.schoolId,branchId:m.branchId,membershipId:m.id,role:'branch_admin'});
const contextKeys=['academicPeriodId','name','shortName','description','order','active','revision','status','opensAt','closesAt'];
const contextRow=(r:Row)=>pick(r,contextKeys);
function contextRecords(m:Membership,data:PreviewData,ctx:Row){return ['assessmentContextSubjects','assessmentContextCandidates','aggregateRuleSets'].flatMap(t=>scoped(m,data,t as keyof PreviewData).filter(r=>r.contextId===ctx.id&&r.academicPeriodId===ctx.academicPeriodId).map(row=>({tableName:t,row})));}
function definitions(m:Membership,data:PreviewData,assignments:Row[]){
 const structIds=new Set(assignments.map(a=>a.assessmentStructureId)),gradeIds=new Set(assignments.map(a=>a.gradingStructureId).filter(Boolean));
 const structures=scoped(m,data,'assessmentStructures').filter(r=>structIds.has(r.id)).map(r=>pick(r,['academicStructureId','name','totalScore']));
 const items=scoped(m,data,'assessmentStructureItems').filter(r=>structIds.has(r.assessmentStructureId)).map(r=>pick(r,['assessmentStructureId','name','weight','maxScore','order','compulsory','parentItemId','level','path','itemType','aggregationMode','contributionWeight','bestNCount','reportVisibility','entryMode','allowChildEntry','showChildrenOnReport','showParentOnReport','calculationPrecision','normalizeChildrenToParentWeight','minimumRequiredChildren','allowManualOverride','metadata']));
 const gradeRules=scoped(m,data,'gradeRules').filter(r=>gradeIds.has(r.gradingStructureId??r.gradingSystemId)).map(r=>pick(r,['gradingStructureId','gradingSystemId','minScore','maxScore','grade','remark','gpa','color','order']));
 return {structures,items,gradeRules};
}
export type FrozenAssessment={format:typeof FORMAT;openedAt:number;revision:number;records:RecordRow[];data:ReportData;periodName:string};
function reports(f:FrozenAssessment,m:Membership,ctx:Row,scores:RecordRow[]):ContextReport[]{
 const records=[{tableName:'assessmentContexts',row:contextRow(ctx)},...f.records,...scores];
 return f.data.classes.map(c=>buildContextReport(records,scope(m),f.data,text(ctx.id),text(c.id)));
}
export function freezeAssessmentAtOpening(m:Membership,data:PreviewData,ctx:Row,now:number):FrozenAssessment{
 if(m.role!=='branch_admin'||ctx.status!=='open'||!live(ctx,m)||!Number.isSafeInteger(ctx.revision)||!Number.isSafeInteger(now)||now<=0)throw Error('Invalid opening scope.');
 const records=contextRecords(m,data,ctx),assignments=records.filter(r=>r.tableName==='assessmentContextSubjects').map(r=>r.row);
 if(!assignments.length)throw Error('Assign subjects first.');
 const classIds=new Set(assignments.map(a=>a.classId)),subjectIds=new Set(assignments.map(a=>a.subjectId)),csIds=new Set(assignments.map(a=>a.classSubjectId));
 const selections=records.filter(r=>r.tableName==='assessmentContextCandidates').map(r=>r.row);
 const studentRows=(data.students??[]).filter(s=>s.accountId===m.accountId&&s.schoolId===m.schoolId&&s.branchId===m.branchId);
 const byStudent=new Map(studentRows.map(s=>[s.id,s]));
 const enrollments=scoped(m,data,'studentEnrollments').filter(e=>{
  if(e.academicPeriodId!==ctx.academicPeriodId||e.status!=='active'||!assignments.some(a=>a.classId===e.classId&&(a.candidateMode==='all'||selections.some(c=>c.classId===e.classId&&c.studentId===e.studentId))))return false;
  const student=byStudent.get(e.studentId);
  // A removed, withdrawn, transferred or graduated student must not block an
  // otherwise valid class. Missing names are resolved later, without inventing
  // student identities or crossing a tenant boundary.
  return !student||live(student,m)&&(!student.status||student.status==='active');
 }).map(e=>pick(e,['studentId','classId','academicPeriodId','status']));
 const studentIds=new Set(enrollments.map(e=>e.studentId));
 // An authoritative active enrollment identifies the candidate even if the
 // student's name has not reached the cloud yet. Preserve that ID in the frozen
 // roster, allow score entry, and resolve missing names before issuing results.
 const students=sorted([...studentIds].map(studentId=>{
  const student=byStudent.get(studentId);
  return student?pick(student,['fullName','admissionNumber']):{id:studentId,accountId:m.accountId,schoolId:m.schoolId,branchId:m.branchId};
 }));
 const classes=scoped(m,data,'classes').filter(r=>classIds.has(r.id)).map(r=>pick(r,['name']));
 const subjects=scoped(m,data,'subjects').filter(r=>subjectIds.has(r.id)).map(r=>pick(r,['name']));
 const classSubjects=scoped(m,data,'classSubjects').filter(r=>csIds.has(r.id)).map(r=>pick(r,['classId','subjectId','academicPeriodId']));
 if(classes.length!==classIds.size||subjects.length!==subjectIds.size||classSubjects.length!==csIds.size)throw Error('Missing class or subject identity.');
 const defs=definitions(m,data,assignments);
 for(const a of assignments){const st=defs.structures.filter(s=>s.id===a.assessmentStructureId),items=defs.items.filter(i=>i.assessmentStructureId===a.assessmentStructureId);if(st.length!==1||!items.some(i=>i.entryMode==='direct'&&typeof i.maxScore==='number'&&i.maxScore>0))throw Error('Assessment structure has no scoreable items.');if(a.gradingStructureId&&!defs.gradeRules.some(r=>(r.gradingStructureId??r.gradingSystemId)===a.gradingStructureId))throw Error('Grading structure has no active grades.');}
 const period=scoped(m,data,'academicPeriods').find(r=>r.id===ctx.academicPeriodId);if(!period)throw Error('Missing academic period.');
 const f:FrozenAssessment={format:FORMAT,openedAt:now,revision:Number(ctx.revision),records:records.map(x=>({tableName:x.tableName,row:structuredClone(x.row)})),data:{...defs,students,enrollments,classes,subjects,classSubjects,classTeachers:[]} as unknown as ReportData,periodName:text(period.name)||text(period.id)};
 const initial=reports(f,m,ctx,[]);if(initial.some(r=>!r.rows.length||!r.subjectLabels.length))throw Error('Each class must have eligible candidates.');
 for(const a of assignments){const choices=assessmentChoices([{tableName:'assessmentContexts',row:contextRow(ctx)},...f.records],scope(m),{classId:text(a.classId),classSubjectId:text(a.classSubjectId),subjectId:text(a.subjectId),academicPeriodId:text(a.academicPeriodId)});const roster=f.data.students.filter(s=>f.data.enrollments.some(e=>e.classId===a.classId&&e.studentId===s.id));if(choices.length!==1||!eligibleRoster(roster as (Row&{id:unknown})[],f.records,scope(m),choices[0]).length)throw Error('Each assigned subject must have eligible candidates.');}
 if(canonical(f).length>2_000_000)throw Error('Frozen assessment exceeds preview size limit.');return structuredClone(f);
}
function frozen(ctx:Row):FrozenAssessment|undefined{const f=ctx.frozenAssessment as FrozenAssessment|undefined;if(!f)return;if(f.format!==FORMAT||f.revision!==ctx.revision||!Array.isArray(f.records)||!f.data||!Number.isSafeInteger(f.openedAt))throw Error('Invalid frozen assessment; reconcile before proceeding.');return f;}
export function preserveOpeningFreeze(row:Row,previous?:Row){if(previous&&row.revision===previous.revision)return previous.frozenAssessment?{...row,frozenAssessment:previous.frozenAssessment}:row;const f=previous&&frozen(previous);return f?{...row,frozenAssessment:{...f,revision:Number(row.revision)}}:row;}
/** Score entry still checks current authorization/enrollment via preparePreviewWrite. Freeze adds historical candidate and definition consistency. */
export function assertFrozenScore(m:Membership,data:PreviewData,row:Row){
 const ctx=scoped(m,data,'assessmentContexts').find(c=>c.id===row.contextId);if(!ctx)throw Error('Assessment unavailable.');const f=frozen(ctx);if(!f)return; // older gated preview sessions remain usable but cannot be published
 const a=f.records.find(r=>r.tableName==='assessmentContextSubjects'&&r.row.id===row.contextSubjectId)?.row;if(!a)throw Error('Subject is not in frozen assessment.');
 const current=definitions(m,data,[a]);const expected={structures:f.data.structures.filter(s=>s.id===a.assessmentStructureId),items:f.data.items.filter(i=>i.assessmentStructureId===a.assessmentStructureId),gradeRules:f.data.gradeRules.filter(r=>(r.gradingStructureId??r.gradingSystemId)===a.gradingStructureId)};
 if(canonical(current)!==canonical(expected))throw Error('Assessment or grading configuration changed after opening; restore the original rules before entering scores.');
 const roster=f.data.students.filter(s=>f.data.enrollments.some(e=>e.classId===a.classId&&e.studentId===s.id));const choices=assessmentChoices([{tableName:'assessmentContexts',row:contextRow(ctx)},...f.records],scope(m),{classId:text(a.classId),classSubjectId:text(a.classSubjectId),subjectId:text(a.subjectId),academicPeriodId:text(a.academicPeriodId)});
 if(choices.length!==1||!eligibleRoster(roster as (Row&{id:unknown})[],f.records,scope(m),choices[0]).some(s=>s.id===row.studentId)||!directItems(f.data.items,scope(m),choices[0]).some(i=>i.id===row.assessmentStructureItemId))throw Error('Candidate or item is not in the frozen assessment.');
}
function resolveFrozenStudentIdentities(m:Membership,data:PreviewData,f:FrozenAssessment):FrozenAssessment{
 // Known historical names remain immutable; only fill an identity that was
 // missing when entry opened, from the same authenticated branch.
 const students=f.data.students.map(s=>{
  if(text(s.fullName).trim())return s;
  const current=scoped(m,data,'students').find(r=>r.id===s.id);
  if(!current||!text(current.fullName).trim())throw Error('Missing candidate identity');
  return {...s,fullName:current.fullName,admissionNumber:current.admissionNumber??s.admissionNumber};
 });
 return {...f,data:{...f.data,students}};
}
function publicationReports(m:Membership,data:PreviewData,ctx:Row,f:FrozenAssessment){
 f=resolveFrozenStudentIdentities(m,data,f);
 const scores=scoped(m,data,'contextScores').filter(r=>r.contextId===ctx.id&&r.academicPeriodId===ctx.academicPeriodId).map(row=>({tableName:'contextScores',row}));
 const result=reports(f,m,{...contextRow(ctx),status:'published'},scores);
 if(!result.length||result.some(r=>!r.rows.length||r.rows.some(s=>s.results.some(x=>x.status==='incomplete'||x.status==='complete'&&x.gradingStructureId&&!x.grade))))throw Error('Complete or mark every applicable subject before publishing.');
 return result;
}
// Closing entry is only a status change. Publication retains the completeness checks.
export function assertFrozenClosure(_m:Membership,_data:PreviewData,_ctx:Row){}
export function freezeEditedAssessment(m:Membership,data:PreviewData,row:Row,previous:Row|undefined,now:number):FrozenAssessment{
 const next=freezeAssessmentAtOpening(m,data,row,now);
 const old=previous&&frozen(previous);
 const scores=scoped(m,data,'contextScores').filter(s=>s.contextId===row.id&&s.academicPeriodId===row.academicPeriodId);
 const amended={...data,assessmentContexts:(data.assessmentContexts??[]).map(c=>c.id===row.id?{...row,frozenAssessment:next}:c)};
 for(const score of scores){
  const a=next.records.find(r=>r.tableName==='assessmentContextSubjects'&&r.row.id===score.contextSubjectId)?.row;
  if(!a||a.classId!==score.classId||a.classSubjectId!==score.classSubjectId||a.subjectId!==score.subjectId)throw Error('Keep the subject assignments that have saved scores.');
  if(old){
   const past=old.records.find(r=>r.tableName==='assessmentContextSubjects'&&r.row.id===score.contextSubjectId)?.row;
   if(!past||['assessmentStructureId','gradingStructureId','candidateMode'].some(k=>past[k]!==a[k]))throw Error('Keep the assessment and grading rules for subjects with saved scores.');
   const select=(f:FrozenAssessment)=>({structures:f.data.structures.filter(s=>s.id===a.assessmentStructureId),items:f.data.items.filter(i=>i.assessmentStructureId===a.assessmentStructureId),gradeRules:f.data.gradeRules.filter(r=>(r.gradingStructureId??r.gradingSystemId)===a.gradingStructureId)});
   if(canonical(select(old))!==canonical(select(next)))throw Error('The assessment or grading rules for saved scores have changed. Restore those rules before reopening.');
  }
  assertFrozenScore(m,amended,score);
  const item=next.data.items.find(i=>i.id===score.assessmentStructureItemId);
  if(score.status==='scored'&&(!item||typeof score.score!=='number'||typeof item.maxScore!=='number'||score.score<0||score.score>item.maxScore))throw Error('A saved score is outside the current assessment range.');
 }
 return next;
}
export function preparePublication(m:Membership,data:PreviewData,cmd:PreviewCommand,previous:PreviewExisting|undefined,now:number,newId:()=>string){
 if(m.role!=='branch_admin'||!previous||!live(previous.row,m)||previous.row.id!==cmd.localId||previous.version!==cmd.expectedVersion||previous.row.status!=='closed'||cmd.payload.status!=='published'||cmd.tableName!=='assessmentContexts')throw Error('Only a closed assessment may be published by Branch Admin.');
 const ctx=previous.row,opening=frozen(ctx);if(!opening)throw Error('This assessment predates frozen configuration and cannot be published in this preview.');const f=resolveFrozenStudentIdentities(m,data,opening);
 if(Object.keys(cmd.payload).some(k=>!contextKeys.includes(k))||contextKeys.some(k=>k!=='status'&&(cmd.payload[k]??undefined)!==(ctx[k]??undefined)))throw Error('Publication cannot change the assessment configuration.');
 if(scoped(m,data,'contextReportSnapshots').some(r=>r.contextId===ctx.id))throw Error('Publication already exists; refresh.');
 const published={...contextRow(ctx),status:'published'};const result=publicationReports(m,data,ctx,f);
 const ids=new Set<string>();const snapshots=result.flatMap(r=>r.rows.map(student=>{const id=newId();if(!id||ids.has(id))throw Error('Invalid snapshot identity.');ids.add(id);return {id,accountId:m.accountId,schoolId:m.schoolId,branchId:m.branchId,academicPeriodId:r.period,contextId:ctx.id,classId:r.classId,studentId:student.studentId,configurationRevision:ctx.revision,issuedAt:now,templateId:TEMPLATE,isDeleted:false,payload:{format:'eleeveon-published-assessment-v1',className:text(f.data.classes.find(c=>c.id===r.classId)?.name),periodName:f.periodName,cohortSize:r.rows.length,subjectLabels:r.subjectLabels,rules:r.rules,row:student}};}));
 if(snapshots.length>2000||canonical(snapshots).length>8_000_000)throw Error('Publication exceeds preview size limit.');
 return {row:{...published,frozenAssessment:f,publishedAt:now,publishedByUserId:m.userId},snapshots:JSON.parse(JSON.stringify(snapshots)) as Row[]};
}
