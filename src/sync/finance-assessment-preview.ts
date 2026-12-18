import { validateAggregateConfiguration } from './finance-assessment-aggregate';
import { createFinanceAssessmentAccess, type AccessData, type Membership, type Row } from './finance-assessment-access';

/** Explicit preview transport. No generic sync allowlisting or UI activation. */
export const PREVIEW_TABLES = ['assessmentContexts','assessmentContextSubjects','assessmentContextCandidates','contextScores','aggregateRuleSets'] as const;
export type PreviewTable = typeof PREVIEW_TABLES[number];
export const PREVIEW_RELATIONS = ['students','academicPeriods','classes','subjects','assessmentStructures','gradingStructures','classSubjects','classTeachers','studentEnrollments','assessmentStructureItems','gradeRules'] as const;
export type PreviewData = AccessData & Partial<Record<typeof PREVIEW_RELATIONS[number],readonly Row[]>>;
export type PreviewCommand = { tableName:string; localId:string; expectedVersion:number; payload:Row };
export type PreviewExisting = { row:Row; version:number };
const id = (v:unknown):v is string => typeof v==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const word = (v:unknown,max=160):v is string => typeof v==='string' && !!v.trim() && v.length<=max;
const fail=(message:string):never=>{throw Error(message);};
const integer=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
const fields:Record<PreviewTable,readonly string[]>={
 assessmentContexts:['academicPeriodId','name','shortName','description','order','active','revision','status','opensAt','closesAt'],
 assessmentContextSubjects:['academicPeriodId','contextId','classId','classSubjectId','subjectId','assessmentStructureId','gradingStructureId','candidateMode','active'],
 assessmentContextCandidates:['academicPeriodId','contextId','classId','studentId','active'],
 aggregateRuleSets:['academicPeriodId','contextId','classId','name','revision','active','metric','direction','operation','groups','gradeMappings'],
 contextScores:['academicPeriodId','contextId','contextSubjectId','classId','classSubjectId','subjectId','studentId','assessmentStructureItemId','status','score'],
};
const optionalFields=new Set(['shortName','description','opensAt','closesAt','gradingStructureId','score']);
const identityKeys=['academicPeriodId','contextId','contextSubjectId','classId','classSubjectId','subjectId','studentId','assessmentStructureItemId'];
export function preparePreviewWrite(m:Membership,userId:string,data:PreviewData,cmd:PreviewCommand,previous:PreviewExisting|undefined,now:number):Row {
 const policy=createFinanceAssessmentAccess(m,userId,data,now);
 if(!PREVIEW_TABLES.includes(cmd.tableName as PreviewTable)||!id(cmd.localId)||!integer(cmd.expectedVersion)||!cmd.payload||typeof cmd.payload!=='object'||Array.isArray(cmd.payload))fail('Invalid preview command');
 if(previous?previous.version!==cmd.expectedVersion:cmd.expectedVersion!==0)fail('Version conflict; refresh and reconcile');
 const table=cmd.tableName as PreviewTable;
 const allowed=fields[table];
 if(Object.keys(cmd.payload).some(k=>!allowed.includes(k)))fail('Unexpected payload field');
 const row:Row={id:cmd.localId,accountId:m.accountId,schoolId:m.schoolId,branchId:m.branchId,isDeleted:false};
 for(const key of allowed){const v=cmd.payload[key];if(v===undefined||v===null){if(!optionalFields.has(key))fail('Missing '+key);continue;}if(key.endsWith('Id')&&!id(v))fail('Invalid '+key);row[key]=v;}
 const sameScope=(r:Row)=>r.accountId===m.accountId&&r.schoolId===m.schoolId&&r.branchId===m.branchId;
 const live=(r:Row)=>sameScope(r)&&r.isDeleted!==true&&r.active!==false;
 const one=(t:keyof PreviewData,key:unknown):Row=>{const hits=(data[t]??[]).filter(r=>r.id===key&&live(r));if(hits.length!==1)fail('Missing or ambiguous '+t);return hits[0];};
 const matching=(t:keyof PreviewData,keys:string[]) => (data[t]??[]).filter(r=>live(r)&&r.id!==row.id&&keys.every(k=>r[k]===row[k]));
 if(previous){if(!sameScope(previous.row)||previous.row.id!==row.id||previous.row.isDeleted===true||previous.row.locked===true||previous.row.published===true)fail('Existing record is outside scope or locked');for(const k of identityKeys)if(previous.row[k]!==row[k]&&!(table==='assessmentContextSubjects'&&['classId','classSubjectId','subjectId'].includes(k)))fail('Immutable identity');}
 if(!(table==='assessmentContexts'&&previous&&['open','closed'].includes(String(previous.row.status))))one('academicPeriods',row.academicPeriodId);
 if(table==='contextScores'){policy.assertScoreWrite(row,previous?.row);return row;}
 if(m.role!=='branch_admin')fail('Branch Admin required');
 policy.assertWrite(table,row,previous?.row);
 if(row.active!==true)fail('Only active records are supported in this preview');
 if(table==='assessmentContexts'){
  if(!word(row.name)||row.shortName!==undefined&&!word(row.shortName,40)||row.description!==undefined&&!word(row.description,1000)||!integer(row.order)||!integer(row.revision)||row.revision<1)fail('Invalid assessment configuration');
  if(row.opensAt!==undefined&&!integer(row.opensAt)||row.closesAt!==undefined&&!integer(row.closesAt)||typeof row.opensAt==='number'&&typeof row.closesAt==='number'&&row.opensAt>=row.closesAt)fail('Invalid examination dates');
  if(!previous){if(row.status!=='draft'||row.revision!==1)fail('Create a draft first');}
  else {const old=previous.row;if((data.contextReportSnapshots??[]).some(r=>live(r)&&r.contextId===row.id))fail('Published assessment cannot be edited');if(old.status==='draft'){if(!['draft','open'].includes(String(row.status))||row.revision!==Number(old.revision)+1)fail('Invalid draft revision');if(row.status==='open'){
     const assigned=(data.assessmentContextSubjects??[]).filter(s=>live(s)&&s.contextId===row.id&&s.academicPeriodId===row.academicPeriodId);
     if(!assigned.length)fail('Assign subjects before opening');
     for(const rule of data.aggregateRuleSets??[])if(live(rule)&&rule.contextId===row.id){if(rule.academicPeriodId!==row.academicPeriodId)fail('Invalid aggregate period');validateAggregateConfiguration(rule,assigned,(data.gradeRules??[]).filter(live));}
     for(const a of assigned){
      const cs=one('classSubjects',a.classSubjectId);const period=one('academicPeriods',row.academicPeriodId);const structure=one('assessmentStructures',a.assessmentStructureId);
      one('classes',a.classId);one('subjects',a.subjectId);if(a.gradingStructureId)one('gradingStructures',a.gradingStructureId);
      if(cs.classId!==a.classId||cs.subjectId!==a.subjectId||cs.academicPeriodId&&cs.academicPeriodId!==row.academicPeriodId||period.academicStructureId&&(cs.academicStructureId!==period.academicStructureId||structure.academicStructureId!==period.academicStructureId))fail('Subject configuration changed; reconcile before opening');
      if(a.candidateMode==='selected'&&!(data.assessmentContextCandidates??[]).some(c=>live(c)&&c.contextId===row.id&&c.classId===a.classId&&c.academicPeriodId===row.academicPeriodId&&(data.studentEnrollments??[]).some(e=>live(e)&&e.status==='active'&&e.studentId===c.studentId&&e.classId===c.classId&&e.academicPeriodId===c.academicPeriodId)))fail('Select eligible candidates for every selected-student class');
     }
    }}
   else if(old.status==='open'||old.status==='closed'){
    const allowedStatuses=old.status==='open'?['closed','draft']:['open','draft'];
    if(!allowedStatuses.includes(String(row.status))||row.revision!==old.revision||allowed.some(k=>k!=='status'&&(row[k]??undefined)!==(old[k]??undefined)))fail('Change assessment setup in draft first.');
   }else fail('Published assessment cannot be edited');}
  return row;
 }
 const ctx=one('assessmentContexts',row.contextId);
 if(ctx.status!=='draft'||ctx.academicPeriodId!==row.academicPeriodId)fail('Only draft examination configuration can change');
 one('classes',row.classId);
 if(table==='aggregateRuleSets'){
  if(!integer(row.revision)||row.revision<1||row.revision!==(previous?Number(previous.row.revision)+1:1))fail('Invalid aggregate revision');
  const validated=validateAggregateConfiguration(row,(data.assessmentContextSubjects??[]).filter(a=>live(a)&&a.contextId===row.contextId&&a.academicPeriodId===row.academicPeriodId),(data.gradeRules??[]).filter(live));
  return {...row,...validated};
 }
 if(table==='assessmentContextSubjects'){
  if(previous){
   const old=previous.row;
   const changed=['classId','classSubjectId','subjectId','assessmentStructureId','gradingStructureId','candidateMode'].some(k=>old[k]!==row[k]);
   if(changed&&(data.contextScores??[]).some(s=>live(s)&&s.contextId===ctx.id&&s.contextSubjectId===old.id))fail('This subject has saved scores. Keep it and add the new class or subject instead.');
   if((old.classId!==row.classId||old.subjectId!==row.subjectId)&&(data.aggregateRuleSets??[]).some(r=>live(r)&&r.contextId===ctx.id&&r.classId===old.classId&&Array.isArray(r.groups)&&r.groups.some(g=>g&&Array.isArray(g.subjectIds)&&g.subjectIds.includes(old.subjectId))))fail('Edit the aggregate rule that uses this subject before moving it.');
  }
  const cs=one('classSubjects',row.classSubjectId);one('subjects',row.subjectId);const structure=one('assessmentStructures',row.assessmentStructureId);const period=one('academicPeriods',row.academicPeriodId);if(row.gradingStructureId)one('gradingStructures',row.gradingStructureId);if(period.academicStructureId&&(cs.academicStructureId!==period.academicStructureId||structure.academicStructureId!==period.academicStructureId))fail('Assessment structure does not match academic system');
  if(cs.classId!==row.classId||cs.subjectId!==row.subjectId||cs.academicPeriodId&&cs.academicPeriodId!==row.academicPeriodId||!['all','selected'].includes(String(row.candidateMode)))fail('Invalid subject applicability');
  if(matching(table,['contextId','classSubjectId']).length)fail('Duplicate subject applicability');
 }else{
  if(!(data.studentEnrollments??[]).some(r=>live(r)&&r.status==='active'&&r.studentId===row.studentId&&r.classId===row.classId&&r.academicPeriodId===row.academicPeriodId))fail('Student is not enrolled in this class and period');
  if(matching(table,['contextId','classId','studentId']).length)fail('Duplicate candidate');
 }
 return row;
}
/** Read-only projection for a teacher's own published subject. Never grants
 * access to full-class snapshots or sends the other subjects/aggregates. */
export function publishedSubjectPreviewRows(m:Membership,userId:string,data:PreviewData,now:number) {
 if(m.role!=='teacher')return [];
 const policy=createFinanceAssessmentAccess(m,userId,data,now);
 const live=(r:Row)=>r.accountId===m.accountId&&r.schoolId===m.schoolId&&r.branchId===m.branchId&&r.isDeleted!==true&&r.active!==false;
 const rows=(t:keyof PreviewData)=>(data[t]??[]).filter(live);
 const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
 const out:{tableName:'publishedSubjectBroadsheets';row:Row}[]=[];
 for(const a of rows('assessmentContextSubjects')){
  if(!policy.mayRead('assessmentContextSubjects',a))continue;
  const subjects=rows('classSubjects').filter(c=>c.id===a.classSubjectId&&c.classId===a.classId&&c.subjectId===a.subjectId&&(!c.academicPeriodId||c.academicPeriodId===a.academicPeriodId));
  if(subjects.length!==1||subjects[0].teacherId!==m.teacherId)continue;
  const contexts=rows('assessmentContexts').filter(c=>c.id===a.contextId&&c.academicPeriodId===a.academicPeriodId&&c.status==='published');
  if(contexts.length!==1)continue;
  if(rows('assessmentContextSubjects').filter(r=>r.contextId===a.contextId&&r.classId===a.classId&&r.academicPeriodId===a.academicPeriodId&&r.subjectId===a.subjectId).length!==1)continue;
  const context=contexts[0];
  const cohort=rows('contextReportSnapshots').filter(s=>s.contextId===a.contextId&&s.classId===a.classId&&s.academicPeriodId===a.academicPeriodId);
  const first=cohort[0], p=first?.payload as Row|undefined;
  if(!p||p.format!=='eleeveon-published-assessment-v1'||p.cohortSize!==cohort.length||!cohort.length||!Number.isSafeInteger(first.issuedAt)||Number(first.issuedAt)<=0||!Array.isArray(p.subjectLabels)||typeof p.className!=='string'||typeof p.periodName!=='string')continue;
  const labels=(p.subjectLabels as Row[]).filter(l=>l?.id===a.subjectId);
  if(labels.length!==1||typeof labels[0].name!=='string')continue;
  const candidates:Row[]=[];const seen=new Set<unknown>();let valid=true;
  for(const snapshot of cohort){
   const x=snapshot.payload as Row|undefined, student=x?.row as Row|undefined;
   if(!x||!student||x.format!==p.format||x.cohortSize!==p.cohortSize||x.className!==p.className||x.periodName!==p.periodName||!same(x.subjectLabels,p.subjectLabels)||snapshot.configurationRevision!==context.revision||snapshot.issuedAt!==first.issuedAt||typeof snapshot.studentId!=='string'||!snapshot.studentId||seen.has(snapshot.studentId)||student.studentId!==snapshot.studentId||!Array.isArray(student.results)){valid=false;break;}
   seen.add(snapshot.studentId);
   const results=(student.results as Row[]).filter(r=>r?.subjectId===a.subjectId);
   if(results.length!==1){valid=false;break;}
   const r=results[0];if(r.status==='not-applicable')continue;
   // Recheck the existing subject/candidate policy; do not emit a partial
   // cohort (which would produce misleading class statistics/ranks).
   if(!policy.mayRead('contextSubjectResults',{...a,contextSubjectId:a.id,studentId:snapshot.studentId})||!['complete','incomplete','absent','exempt'].includes(String(r.status))||r.status==='complete'&&(typeof r.percentage!=='number'||!Number.isFinite(r.percentage)||r.percentage<0||r.percentage>100)){valid=false;break;}
   candidates.push({studentId:snapshot.studentId,name:typeof student.name==='string'?student.name:'',admissionNumber:typeof student.admissionNumber==='string'?student.admissionNumber:'',
    result:{subjectId:a.subjectId,status:r.status,...(r.status==='complete'?{percentage:r.percentage,grade:typeof r.grade==='string'?r.grade:undefined,remark:typeof r.remark==='string'?r.remark:undefined}:{})}});
  }
  if(!valid||!candidates.length)continue;
  out.push({tableName:'publishedSubjectBroadsheets',row:{id:a.id,accountId:m.accountId,schoolId:m.schoolId,branchId:m.branchId,contextId:a.contextId,classId:a.classId,classSubjectId:a.classSubjectId,subjectId:a.subjectId,academicPeriodId:a.academicPeriodId,configurationRevision:context.revision,
   issuedAt:first.issuedAt,className:p.className,periodName:p.periodName,subjectName:labels[0].name,candidates,cohortSize:candidates.length}});
 }
 return out;
}

export function visiblePreviewRows(m:Membership,userId:string,data:PreviewData,now:number){
 const policy=createFinanceAssessmentAccess(m,userId,data,now);
 const teacherVisibleContext=(contextId:unknown)=>(data.assessmentContexts??[]).some(c=>c.id===contextId&&c.accountId===m.accountId&&c.schoolId===m.schoolId&&c.branchId===m.branchId&&c.isDeleted!==true&&c.active!==false&&['open','closed','published'].includes(String(c.status)));
 const ordinary=PREVIEW_TABLES.flatMap(tableName=>(data[tableName]??[]).filter(r=>r.isDeleted!==true&&policy.mayRead(tableName,r)&&(m.role!=='teacher'||teacherVisibleContext(tableName==='assessmentContexts'?r.id:r.contextId))).map(r=>({tableName,row:Object.fromEntries(['id','accountId','schoolId','branchId','version','createdAt','updatedAt','isDeleted',...fields[tableName]].filter(k=>r[k]!==undefined).map(k=>[k,r[k]]))})));
 const historical=(data.contextReportSnapshots??[]).filter(r=>r.isDeleted!==true&&policy.mayRead('contextReportSnapshots',r)&&teacherVisibleContext(r.contextId)&&(data.assessmentContexts??[]).some(c=>c.id===r.contextId&&c.accountId===m.accountId&&c.schoolId===m.schoolId&&c.branchId===m.branchId&&c.status==='published')).map(row=>({tableName:'contextReportSnapshots' as const,row:Object.fromEntries(['id','accountId','schoolId','branchId','version','isDeleted','contextId','academicPeriodId','classId','studentId','configurationRevision','issuedAt','templateId','payload'].filter(k=>row[k]!==undefined).map(k=>[k,row[k]]))}));
 return [...ordinary,...historical,...publishedSubjectPreviewRows(m,userId,data,now)];
}


/** Tombstone only the selected unpublished assessment or a draft configuration row. */
export function planAssessmentDeletion(m:Membership,userId:string,data:PreviewData,cmd:PreviewCommand,previous:PreviewExisting|undefined,now:number):{tableName:PreviewTable;row:Row}[]{
 const policy=createFinanceAssessmentAccess(m,userId,data,now);
 const table=cmd.tableName as PreviewTable;
 if(m.role!=='branch_admin'||!PREVIEW_TABLES.includes(table)||table==='contextScores'||!id(cmd.localId)||!previous||previous.version!==cmd.expectedVersion||Object.keys(cmd.payload).length!==1||cmd.payload.delete!==true)throw Error('Invalid deletion or stale record. Refresh and try again.');
 const live=(r:Row)=>r.accountId===m.accountId&&r.schoolId===m.schoolId&&r.branchId===m.branchId&&r.isDeleted!==true&&r.active!==false;
 const row=previous.row;
 if(!live(row)||row.id!==cmd.localId||!policy.mayRead(table,row))throw Error('Record unavailable.');
 const contextId=table==='assessmentContexts'?row.id:row.contextId;
 const contexts=(data.assessmentContexts??[]).filter(r=>live(r)&&r.id===contextId);
 if(contexts.length!==1)throw Error('Assessment unavailable.');
 const context=contexts[0];
 if(!['draft','open','closed'].includes(String(context.status))||context.published===true||(data.contextReportSnapshots??[]).some(r=>live(r)&&r.contextId===contextId))throw Error('Published results cannot be deleted.');
 if(table!=='assessmentContexts'&&context.status!=='draft')throw Error('Only draft assignments and rules can be removed.');
 if(table==='assessmentContextSubjects'&&(data.contextScores??[]).some(s=>live(s)&&s.contextId===contextId&&s.contextSubjectId===row.id))throw Error('This subject has saved scores and cannot be removed.');
 if(table==='assessmentContextCandidates'&&(data.contextScores??[]).some(s=>live(s)&&s.contextId===contextId&&s.classId===row.classId&&s.studentId===row.studentId))throw Error('This student has saved scores and cannot be removed.');
 if(table==='assessmentContextSubjects'&&(data.aggregateRuleSets??[]).some(r=>live(r)&&r.contextId===contextId&&r.classId===row.classId&&Array.isArray(r.groups)&&r.groups.some(g=>g&&Array.isArray(g.subjectIds)&&g.subjectIds.includes(row.subjectId))))throw Error('Remove or edit aggregate rules that use this subject first.');
 const related=table==='assessmentContexts'?PREVIEW_TABLES.filter(t=>t!=='assessmentContexts').flatMap(tableName=>(data[tableName]??[]).filter(r=>live(r)&&r.contextId===contextId).map(row=>({tableName,row}))):[];
 return [{tableName:table,row},...related];
}
