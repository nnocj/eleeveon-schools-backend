import type {Scope} from '../sync/financeAssessmentOutbox';
export type Row=Record<string,unknown>;
export type RecordRow={tableName:string;row:Row};
export type SubjectScope={classId:string;classSubjectId:string;subjectId:string;academicPeriodId:string};
export const text=(v:unknown)=>typeof v==='string'?v:'';
export const cellKey=(studentId:string,itemId:string)=>JSON.stringify([studentId,itemId]);
const live=(r:Row)=>r.active!==false&&r.isDeleted!==true;
export function inScope(r:Row,s:Scope){return live(r)&&r.accountId===s.accountId&&r.schoolId===s.schoolId&&r.branchId===s.branchId;}
const subjectFields=['classId','classSubjectId','subjectId','academicPeriodId'] as const;
export function assessmentChoices(records:RecordRow[],scope:Scope,subject:SubjectScope){
 if(!subjectFields.every(k=>!!subject[k]))return [];
 const get=(table:string)=>records.filter(r=>r.tableName===table&&inScope(r.row,scope)).map(r=>r.row);
 const contexts=get('assessmentContexts'), assignments=get('assessmentContextSubjects');
 return assignments.filter(a=>subjectFields.every(k=>a[k]===subject[k])&&text(a.id)&&text(a.contextId)&&text(a.assessmentStructureId)&&['all','selected'].includes(text(a.candidateMode))).flatMap(assignment=>{
  const matches=contexts.filter(c=>c.id===assignment.contextId&&c.academicPeriodId===subject.academicPeriodId&&text(c.name)&&['open','closed','published'].includes(text(c.status)));
  if(matches.length!==1||assignments.filter(a=>a.contextId===assignment.contextId&&a.classSubjectId===subject.classSubjectId&&a.academicPeriodId===subject.academicPeriodId).length!==1)return [];
  return [{context:matches[0],assignment}];
 }).sort((a,b)=>Number(a.context.order||0)-Number(b.context.order||0)||text(a.context.name).localeCompare(text(b.context.name))||text(a.context.id).localeCompare(text(b.context.id)));
}
export type Choice=ReturnType<typeof assessmentChoices>[number];
export function canEnter(choice:Choice,allowed:boolean,now:number){const c=choice.context;return allowed&&c.status==='open'&&(!('opensAt'in c)||typeof c.opensAt==='number'&&Number.isFinite(c.opensAt)&&now>=c.opensAt)&&(!('closesAt'in c)||typeof c.closesAt==='number'&&Number.isFinite(c.closesAt)&&now<c.closesAt);}
export function eligibleRoster<T extends {id:unknown}>(students:T[],records:RecordRow[],scope:Scope,choice:Choice){const a=choice.assignment;const selected=new Set(records.filter(r=>r.tableName==='assessmentContextCandidates'&&inScope(r.row,scope)&&r.row.contextId===a.contextId&&r.row.classId===a.classId&&r.row.academicPeriodId===a.academicPeriodId).map(r=>r.row.studentId));return students.filter(s=>inScope(s as unknown as Row,scope)&&(a.candidateMode==='all'||selected.has(s.id)));}
export function directItems<T extends {id:unknown}>(items:T[],scope:Scope,choice:Choice){return items.filter(i=>{const r=i as unknown as Row;return inScope(r,scope)&&r.assessmentStructureId===choice.assignment.assessmentStructureId&&r.entryMode==='direct'&&typeof r.maxScore==='number'&&Number.isFinite(r.maxScore)&&r.maxScore>0;}).sort((a,b)=>Number((a as unknown as Row).order||0)-Number((b as unknown as Row).order||0)||String(a.id).localeCompare(String(b.id)));}
export function scoreRows(records:RecordRow[],scope:Scope,choice:Choice){const a=choice.assignment;const rows=records.filter(r=>r.tableName==='contextScores'&&inScope(r.row,scope)&&r.row.contextSubjectId===a.id&&r.row.contextId===a.contextId&&subjectFields.every(k=>r.row[k]===a[k])).map(r=>r.row);const result=new Map<string,Row>();for(const r of rows){const key=cellKey(text(r.studentId),text(r.assessmentStructureItemId));if(result.has(key))throw Error('Duplicate score records require review.');result.set(key,r);}return result;}
