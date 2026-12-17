/** Read-only examination report projection. Never writes legacy or context scores. */
import type {AssessmentEntry,AssessmentStructure,AssessmentStructureItem,GradeRule} from '../db/db';
import {computeStudentSubjectAssessment} from './assessmentComputation';
import {computeContextAggregate,type AggregateInput} from './contextAggregate';
import {validateAggregateConfiguration,mappedGradePoints} from './aggregateConfiguration';
import {assessmentChoices,eligibleRoster,scoreRows,cellKey,directItems,inScope,text,type RecordRow,type Row,type Choice} from './contextScoreEntry';
import type {Scope} from '../sync/financeAssessmentOutbox';
export type ReportData={structures:AssessmentStructure[];items:AssessmentStructureItem[];gradeRules:GradeRule[];students:Row[];enrollments:Row[];classes:Row[];subjects:Row[];classSubjects:Row[];classTeachers:Row[]};
export type SubjectResult={subjectId:string;status:'complete'|'incomplete'|'absent'|'exempt'|'not-applicable';percentage?:number;grade?:string;remark?:string;gradingStructureId?:string};
const scoped=(rows:readonly unknown[],s:Scope)=>rows.filter(r=>inScope(r as Row,s)) as Row[];
export function reportChoices(records:RecordRow[],scope:Scope,data:ReportData,teacherId?:string){
 const contexts=records.filter(r=>r.tableName==='assessmentContexts'&&inScope(r.row,scope)&&['open','closed','published'].includes(text(r.row.status))).map(r=>r.row);
 const assignments=records.filter(r=>r.tableName==='assessmentContextSubjects'&&inScope(r.row,scope)).map(r=>r.row);
 const classIds=new Set(scoped(data.classes,scope).map(r=>r.id));
 const taught=new Set(scoped(data.classTeachers,scope).filter(r=>!!teacherId&&r.teacherId===teacherId).map(r=>r.classId));
 // Multi-subject previews are restricted to class teachers; server filters score rows too.
 return contexts.flatMap(context=>[...new Set(assignments.filter(a=>a.contextId===context.id&&a.academicPeriodId===context.academicPeriodId).map(a=>text(a.classId)))].filter(id=>classIds.has(id)&&(scope.role==='branch_admin'||scope.role==='teacher'&&taught.has(id))).map(classId=>({context,classId})));
}
export function computeSubject(choice:Choice,studentId:string,records:RecordRow[],scope:Scope,data:ReportData):SubjectResult{
 const a=choice.assignment;const base={subjectId:text(a.subjectId),gradingStructureId:text(a.gradingStructureId)};const incomplete:SubjectResult={...base,status:'incomplete'};
 const structures=data.structures.filter(r=>inScope(r as unknown as Row,scope)&&r.id===a.assessmentStructureId);if(structures.length!==1)return incomplete;
 const items=data.items.filter(r=>inScope(r as unknown as Row,scope)&&r.assessmentStructureId===a.assessmentStructureId);
 const direct=directItems(items,scope,choice);if(!direct.length)return incomplete;
 // Preview supports only explicit direct entry and computed parents; do not silently score unsupported leaves.
 if(items.some(i=>!['direct','from_children'].includes(String(i.entryMode))||i.entryMode==='from_children'&&!items.some(c=>c.parentItemId===i.id)))return incomplete;
 let scores:ReturnType<typeof scoreRows>;try{scores=scoreRows(records,scope,choice);}catch{return incomplete;}
 const cells=direct.map(i=>scores.get(cellKey(studentId,i.id)));
 if(cells.every(r=>r?.status==='absent'))return {...base,status:'absent'};
 if(cells.every(r=>r?.status==='exempt'))return {...base,status:'exempt'};
 if(cells.some((r,i)=>r?.status!=='scored'||typeof r.score!=='number'||!Number.isFinite(r.score)||r.score<0||r.score>direct[i].maxScore))return incomplete;
 const entries=cells.map(r=>({...r,score:r!.score,rawScore:r!.score,assessmentStructureId:a.assessmentStructureId})) as unknown as AssessmentEntry[];
 const rules=data.gradeRules.filter(r=>inScope(r as unknown as Row,scope)&&(r.gradingStructureId??r.gradingSystemId)===a.gradingStructureId);
 try{const result=computeStudentSubjectAssessment({structure:structures[0],items,entries,gradeRules:rules});
 if(!result.complete||result.warnings.some(w=>w.severity==='error'||w.code==='CUSTOM_AGGREGATION_NOT_CONFIGURED')||!Number.isFinite(result.percentage)||result.percentage<0||result.percentage>100)return incomplete;
 return {...base,status:'complete',percentage:result.percentage,grade:result.grade,remark:result.remark};}catch{return incomplete;}
}
export function buildContextReport(records:RecordRow[],scope:Scope,data:ReportData,contextId:string,classId:string,teacherId?:string){
 const selected=reportChoices(records,scope,data,teacherId).filter(c=>c.context.id===contextId&&c.classId===classId);if(selected.length!==1)throw Error('Assessment is not available for this class.');const context=selected[0].context;const period=text(context.academicPeriodId);
 const assignments=records.filter(r=>r.tableName==='assessmentContextSubjects'&&inScope(r.row,scope)&&r.row.contextId===contextId&&r.row.classId===classId&&r.row.academicPeriodId===period).map(r=>r.row);
 const choices=assignments.map(a=>{const cs=scoped(data.classSubjects,scope).filter(c=>c.id===a.classSubjectId&&c.classId===classId&&c.subjectId===a.subjectId&&(!c.academicPeriodId||c.academicPeriodId===period));const c=assessmentChoices(records,scope,{classId,classSubjectId:text(a.classSubjectId),subjectId:text(a.subjectId),academicPeriodId:period}).filter(c=>c.assignment.id===a.id);if(cs.length!==1||c.length!==1)throw Error('Subject configuration changed; refresh.');return c[0];});
 if(new Set(choices.map(c=>c.assignment.subjectId)).size!==choices.length)throw Error('Duplicate subject assignments.');
 const enrolled=new Set(scoped(data.enrollments,scope).filter(e=>e.classId===classId&&e.academicPeriodId===period&&['active','completed','promoted'].includes(text(e.status))).map(e=>e.studentId));
 const students=scoped(data.students,scope).filter(s=>enrolled.has(s.id)&&text(s.id));
 const subjectLabels=choices.map(c=>({id:text(c.assignment.subjectId),name:text(scoped(data.subjects,scope).find(s=>s.id===c.assignment.subjectId)?.name)||text(c.assignment.subjectId)}));
 const rawRules=records.filter(r=>r.tableName==='aggregateRuleSets'&&inScope(r.row,scope)&&r.row.contextId===contextId&&r.row.classId===classId&&r.row.academicPeriodId===period).map(r=>r.row);
 const rules=rawRules.map(r=>({id:text(r.id),rule:validateAggregateConfiguration(r,assignments,scoped(data.gradeRules,scope))}));
 const candidates=choices.map(c=>new Set(eligibleRoster(students as (Row&{id:unknown})[],records,scope,c).map(s=>s.id)));
 const rows=students.filter(s=>candidates.some(set=>set.has(s.id))).map(s=>{const results=choices.map((c,i):SubjectResult=>candidates[i].has(s.id)?computeSubject(c,text(s.id),records,scope,data):{subjectId:text(c.assignment.subjectId),status:'not-applicable'});
 const aggregates=rules.map(({id,rule})=>{const inputs:AggregateInput[]=results.map(r=>({subjectId:r.subjectId,status:r.status==='not-applicable'?'incomplete':r.status,percentage:r.percentage,gradePoints:r.grade&&r.gradingStructureId?mappedGradePoints(rule,r.gradingStructureId,r.grade):undefined}));const out=computeContextAggregate(rule,inputs);return {id,...out};});return {studentId:text(s.id),name:text(s.fullName)||text(s.id),admissionNumber:text(s.admissionNumber),results,aggregates};});
 return {context,period,classId,subjectLabels,rules,rows};
}
export type ContextReport=ReturnType<typeof buildContextReport>;
/** Competition ranking, no rank for incomplete results or an incomplete cohort. */
export function aggregateRanks(report:ContextReport,ruleId:string){const rule=report.rules.find(r=>r.id===ruleId);const ranks=new Map<string,number>();if(!rule||!report.rows.length)return ranks;const values=report.rows.map(r=>({id:r.studentId,value:r.aggregates.find(a=>a.id===ruleId)?.value}));if(values.some(r=>r.value===undefined))return ranks;values.sort((a,b)=>rule.rule.direction==='lowest'?a.value!-b.value!:b.value!-a.value!);let rank=0;values.forEach((r,i)=>{if(i===0||r.value!==values[i-1].value)rank=i+1;ranks.set(r.id,rank);});return ranks;}
