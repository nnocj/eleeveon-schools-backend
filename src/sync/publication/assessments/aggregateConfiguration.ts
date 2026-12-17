/** Atomic, class-scoped aggregate configuration for the gated assessment preview.
 * Grade labels are exact school-defined labels; no numeric parsing or WAEC assumptions. */
export type Row = Record<string,unknown>;
export type Group = {id:string;name:string;mode:'all'|'best';subjectIds:string[];count?:number};
export type GradeMap = {gradingStructureId:string;grade:string;points:number};
export type Rule = {name:string;classId:string;metric:'gradePoints'|'percentage';direction:'lowest'|'highest';operation:'sum'|'mean';groups:Group[];gradeMappings:GradeMap[]};
const text=(v:unknown,max=160):v is string=>typeof v==='string'&&!!v.trim()&&v.length<=max;
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const live=(r:Row)=>r.isDeleted!==true&&r.active!==false;
const key=(structure:unknown,grade:unknown)=>JSON.stringify([structure,grade]);
export function requiredGradeMappings(rule:Pick<Rule,'classId'|'groups'>,assignments:readonly Row[],gradeRules:readonly Row[]):Omit<GradeMap,'points'>[]{
 const ids=new Set(rule.groups.flatMap(g=>g.subjectIds)); const structures=new Set<string>();
 for(const subjectId of ids){const matches=assignments.filter(a=>live(a)&&a.classId===rule.classId&&a.subjectId===subjectId);if(matches.length!==1||!uuid(matches[0].gradingStructureId))throw Error('Every counted subject needs exactly one grading structure.');structures.add(matches[0].gradingStructureId as string);}
 const result=new Map<string,Omit<GradeMap,'points'>>();
 for(const gradingStructureId of structures){const grades=gradeRules.filter(r=>live(r)&&(r.gradingStructureId??r.gradingSystemId)===gradingStructureId);if(!grades.length)throw Error('A selected grading structure has no active grades.');for(const r of grades){if(!text(r.grade))throw Error('Invalid grade label.');result.set(key(gradingStructureId,r.grade),{gradingStructureId,grade:r.grade});}}
 return [...result.values()];
}
export function validateAggregateConfiguration(value:unknown,assignments:readonly Row[],gradeRules:readonly Row[]):Rule{
 const r=value as Rule;if(!r||typeof r!=='object'||!text(r.name)||!uuid(r.classId)||!['gradePoints','percentage'].includes(r.metric)||!['lowest','highest'].includes(r.direction)||!['sum','mean'].includes(r.operation)||!Array.isArray(r.groups)||!r.groups.length||r.groups.length>50||!Array.isArray(r.gradeMappings)||r.gradeMappings.length>1000)throw Error('Invalid aggregate configuration.');
 const groups:Group[]=[],seen=new Set<string>(),groupIds=new Set<string>();
 for(const g of r.groups){if(!g||!uuid(g.id)||groupIds.has(g.id)||!text(g.name)||!['all','best'].includes(g.mode)||!Array.isArray(g.subjectIds)||!g.subjectIds.length||g.subjectIds.length>100)throw Error('Invalid subject group.');groupIds.add(g.id);for(const id of g.subjectIds){if(!uuid(id)||seen.has(id)||assignments.filter(a=>live(a)&&a.classId===r.classId&&a.subjectId===id).length!==1)throw Error('Subject must be assigned to this class and cannot be counted twice.');seen.add(id);}if(g.mode==='best'&&(!Number.isSafeInteger(g.count)||g.count!<1||g.count!>g.subjectIds.length))throw Error('Invalid best-subject count.');groups.push({id:g.id,name:g.name.trim(),mode:g.mode,subjectIds:[...g.subjectIds],...(g.mode==='best'?{count:g.count}:{})});}
 const expected=r.metric==='gradePoints'?requiredGradeMappings({...r,groups},assignments,gradeRules):[];
 const expectedKeys=new Set(expected.map(g=>key(g.gradingStructureId,g.grade))),found=new Set<string>();const gradeMappings:GradeMap[]=[];
 for(const g of r.gradeMappings){if(!g||!uuid(g.gradingStructureId)||!text(g.grade)||typeof g.points!=='number'||!Number.isFinite(g.points)||Math.abs(g.points)>1000000)throw Error('Invalid grade points.');const k=key(g.gradingStructureId,g.grade);if(!expectedKeys.has(k)||found.has(k))throw Error('Unexpected or duplicate grade mapping.');found.add(k);gradeMappings.push({gradingStructureId:g.gradingStructureId,grade:g.grade,points:g.points});}
 if(found.size!==expectedKeys.size)throw Error('Set points for every configured grade.');
 return {name:r.name.trim(),classId:r.classId,metric:r.metric,direction:r.direction,operation:r.operation,groups,gradeMappings};
}
export function mappedGradePoints(rule:Rule,gradingStructureId:string,grade:string):number|undefined{return rule.gradeMappings.find(g=>g.gradingStructureId===gradingStructureId&&g.grade===grade)?.points;}
export function aggregateCommand(id:string,ctx:Row,rule:Rule,assignments:readonly Row[],gradeRules:readonly Row[],previous?:Row){
 if(!uuid(id)||!uuid(ctx.id)||!uuid(ctx.academicPeriodId)||ctx.status!=='draft')throw Error('Only draft assessments can change aggregate rules.');
 if(previous&&(previous.id!==id||previous.contextId!==ctx.id||previous.classId!==rule.classId||typeof previous.version!=='number'||!Number.isSafeInteger(previous.version)||previous.version<1||typeof previous.revision!=='number'||!Number.isSafeInteger(previous.revision)||previous.revision<1))throw Error('Refresh before editing this rule.');
 const validated=validateAggregateConfiguration(rule,assignments.filter(a=>a.contextId===ctx.id&&a.academicPeriodId===ctx.academicPeriodId),gradeRules);
 return {tableName:'aggregateRuleSets' as const,localId:id,expectedVersion:previous?Number(previous.version):0,payload:{...validated,contextId:ctx.id,academicPeriodId:ctx.academicPeriodId,active:true,revision:previous?Number(previous.revision)+1:1}};
}
