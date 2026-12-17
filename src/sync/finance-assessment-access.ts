/** Shared frontend/backend preflight. Inputs MUST come from authenticated membership
 * and authoritative storage, never the proposed mutation or request filters.
 * This is not an endpoint or an entitlement grant. Unknown tables fail closed. */
export const FINANCE_ASSESSMENT_SYNC_CANDIDATES = [
 'assessmentContexts','assessmentContextSubjects','assessmentContextCandidates','contextScores',
 'contextSubjectResults','aggregateRuleSets','aggregateRuleGroups','contextAggregateResults','contextReportSnapshots',
 'requirementCatalogItems','requirementTemplates','requirementTemplateItems','requirementAssignments',
 'requirementAssignmentRecipients','studentRequirements','studentRequirementReceipts','termNoticeSnapshots',
] as const;
export type CandidateTable = typeof FINANCE_ASSESSMENT_SYNC_CANDIDATES[number];
export type Row = Record<string,unknown>;
export type Membership = { id:string; userId:string; accountId:string; schoolId:string; branchId:string; role:string; teacherId?:string; active:boolean; status:string };
export type AccessData = Partial<Record<CandidateTable|'classSubjects'|'classTeachers'|'studentEnrollments'|'assessmentStructureItems',readonly Row[]>>;
const text=(v:unknown):v is string=>typeof v==='string'&&v.trim().length>0;
const live=(r:Row)=>r.isDeleted!==true&&r.active!==false;
const known=new Set<string>(FINANCE_ASSESSMENT_SYNC_CANDIDATES);
const finance=new Set<string>(FINANCE_ASSESSMENT_SYNC_CANDIDATES.slice(9));
export function createFinanceAssessmentAccess(m:Membership, authenticatedUserId:string, data:AccessData, now:number) {
 if(![m.id,m.userId,m.accountId,m.schoolId,m.branchId,authenticatedUserId].every(text)||m.userId!==authenticatedUserId||m.active!==true||m.status!=='active'||!['branch_admin','teacher'].includes(m.role)||m.role==='teacher'&&!text(m.teacherId)||!Number.isFinite(now))throw Error('Verified Branch Admin or Teacher membership required');
 // Snapshot the verified identity. Never allow a later mutation to widen scope.
 const scope={...m};
 const tenant=(r:Row)=>r.accountId===scope.accountId&&r.schoolId===scope.schoolId&&r.branchId===scope.branchId;
 const rows=(table:keyof AccessData)=>(data[table]??[]).filter(r=>tenant(r)&&live(r));
 const one=(table:keyof AccessData,id:unknown)=>{if(!text(id))return undefined;const hits=rows(table).filter(r=>r.id===id);return hits.length===1?hits[0]:undefined;};
 const context=(id:unknown,period:unknown)=>{const c=one('assessmentContexts',id);return c&&text(period)&&c.academicPeriodId===period?c:undefined;};
 const classTeacher=(classId:unknown)=>text(classId)&&rows('classTeachers').some(r=>r.classId===classId&&r.teacherId===scope.teacherId);
 const subject=(cs:Row)=>{const s=one('classSubjects',cs.classSubjectId);return s&&text(cs.classId)&&text(cs.subjectId)&&s.classId===cs.classId&&s.subjectId===cs.subjectId&&(!s.academicPeriodId||s.academicPeriodId===cs.academicPeriodId)?s:undefined;};
 const validSubject=(cs:Row)=>!!context(cs.contextId,cs.academicPeriodId)&&!!subject(cs);
 const canReadSubject=(cs:Row)=>validSubject(cs)&&(classTeacher(cs.classId)||subject(cs)?.teacherId===scope.teacherId);
 const enrolled=(r:Row)=>text(r.studentId)&&rows('studentEnrollments').some(e=>e.studentId===r.studentId&&e.classId===r.classId&&e.academicPeriodId===r.academicPeriodId&&['active','completed','promoted'].includes(String(e.status)));
 const candidate=(r:Row,cs:Row)=>enrolled(r)&&(cs.candidateMode==='all'||cs.candidateMode==='selected'&&rows('assessmentContextCandidates').some(c=>c.contextId===r.contextId&&c.classId===r.classId&&c.studentId===r.studentId&&c.academicPeriodId===r.academicPeriodId));
 const linkedSubject=(r:Row)=>{const cs=one('assessmentContextSubjects',r.contextSubjectId);return cs&&validSubject(cs)&&['contextId','classId','classSubjectId','subjectId','academicPeriodId'].every(k=>cs[k]===r[k])?cs:undefined;};
 const readableSubjects=(contextId:unknown,period:unknown,classId?:unknown)=>rows('assessmentContextSubjects').filter(cs=>cs.contextId===contextId&&(period===undefined||cs.academicPeriodId===period)&&(classId===undefined||cs.classId===classId)&&canReadSubject(cs));
 function mayRead(table:string,r:Row):boolean {
  if(!known.has(table)||!tenant(r)||!text(r.id))return false;
  if(scope.role==='branch_admin')return true;
  if(finance.has(table))return false;
  switch(table){
   case 'assessmentContexts':return readableSubjects(r.id,r.academicPeriodId).length>0;
   case 'assessmentContextSubjects':return canReadSubject(r);
   case 'assessmentContextCandidates':return readableSubjects(r.contextId,r.academicPeriodId,r.classId).some(cs=>candidate(r,cs));
   case 'contextScores':case 'contextSubjectResults':{const cs=linkedSubject(r);return !!cs&&canReadSubject(cs)&&candidate(r,cs);}
   case 'aggregateRuleSets':return readableSubjects(r.contextId,r.academicPeriodId,r.classId).length>0;
   case 'aggregateRuleGroups':{const rule=one('aggregateRuleSets',r.ruleSetId);return !!rule&&mayRead('aggregateRuleSets',rule);}
   case 'contextAggregateResults':case 'contextReportSnapshots':return classTeacher(r.classId)&&readableSubjects(r.contextId,r.academicPeriodId,r.classId).some(cs=>candidate(r,cs));
   default:return false;
  }
 }
 function assertScoreWrite(r:Row,previous?:Row) {
  if(!tenant(r)||!text(r.id)||r.isDeleted===true)throw Error('Invalid score scope or deletion');
  if(previous&&(!tenant(previous)||!['id','contextId','contextSubjectId','classId','classSubjectId','subjectId','studentId','academicPeriodId','assessmentStructureItemId'].every(k=>r[k]===previous[k])))throw Error('Score identity cannot change');
  const cs=linkedSubject(r);const c=context(r.contextId,r.academicPeriodId);
  if(!cs||!c||cs.locked===true||c.locked===true||previous?.locked===true||previous?.published===true||!candidate(r,cs)||!rows('studentEnrollments').some(e=>e.studentId===r.studentId&&e.classId===r.classId&&e.academicPeriodId===r.academicPeriodId&&e.status==='active'))throw Error('Invalid assessment candidate or subject');
  if(scope.role==='teacher'&&subject(cs)?.teacherId!==scope.teacherId)throw Error('Teacher is not assigned to this subject');
  if(c.status!=='open'||(c.opensAt!==undefined&&(typeof c.opensAt!=='number'||!Number.isFinite(c.opensAt)||now<c.opensAt))||(c.closesAt!==undefined&&(typeof c.closesAt!=='number'||!Number.isFinite(c.closesAt)||now>=c.closesAt)))throw Error('Score entry is closed');
  const item=one('assessmentStructureItems',r.assessmentStructureItemId);
  if(!item||item.assessmentStructureId!==cs.assessmentStructureId||item.entryMode!=='direct'||typeof item.maxScore!=='number'||!Number.isFinite(item.maxScore)||item.maxScore<=0)throw Error('Assessment item is not directly scoreable');
  if(r.status==='scored'){if(typeof r.score!=='number'||!Number.isFinite(r.score)||r.score<0||r.score>item.maxScore)throw Error('Score outside configured range');}
  else if(!['absent','exempt','pending'].includes(String(r.status))||r.score!==undefined)throw Error('Non-scored record cannot contain a numeric score');
  const collisions=(data.contextScores??[]).filter(e=>tenant(e)&&['contextSubjectId','studentId','assessmentStructureItemId'].every(k=>e[k]===r[k])&&e.id!==r.id);
  if(collisions.length)throw Error('Duplicate score identity requires reconciliation');
 }
 function assertWrite(table:string,r:Row,previous?:Row){
  if(!known.has(table)||!tenant(r)||!text(r.id)||previous&&(!tenant(previous)||previous.id!==r.id))throw Error('Invalid record scope');
  if(table==='contextScores')return assertScoreWrite(r,previous);
  if(scope.role!=='branch_admin')throw Error('Only Branch Admin may manage configuration, reports or finance');
  // Admin scope is necessary but not sufficient: domain validation is required
  // before any non-score writes. This preflight deliberately grants no persistence.
 }
 return {mayRead,assertWrite,assertScoreWrite};
}
