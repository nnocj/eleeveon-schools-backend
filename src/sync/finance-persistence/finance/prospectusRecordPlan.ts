/** Pure plan for dedicated stores. No live writes or legacy invoice mutation.
 * A later authorized transaction must re-read the roster and enforce uniqueness. */
import {parseProspectusTemplate,serializeProspectusTemplate,type ProspectusTemplate} from './prospectusTemplates';
import {resolveRequirementRecipients,type RosterStudent,type RequirementTarget} from './requirementPlanning';
import type {RequirementTemplate,RequirementTemplateItem,RequirementAssignment,RequirementAssignmentRecipient,StudentRequirement} from '../db/modules/finance-assessment.tables';
type Scope={accountId:string;schoolId:string;branchId:string};
type ScopedRoster=RosterStudent & Scope & {academicPeriodId:string};
type Planned<T>=Omit<T,'version'|'createdAt'|'updatedAt'|'isDeleted'|'deviceId'|'createdByDeviceId'|'updatedByDeviceId'|'synced'>;
export interface ProspectusRecordPlan {
 requirementTemplates:Planned<RequirementTemplate>[];
 requirementTemplateItems:Planned<RequirementTemplateItem>[];
 requirementAssignments:Planned<RequirementAssignment>[];
 requirementAssignmentRecipients:Planned<RequirementAssignmentRecipient>[];
 studentRequirements:Planned<StudentRequirement>[];
}
type AssignmentInput={scope:Scope;academicPeriodId:string;roster:readonly ScopedRoster[];target:RequirementTarget;newId:()=>string};
type StoredTemplate=Planned<RequirementTemplate> & {isDeleted?:boolean};
type StoredItem=Planned<RequirementTemplateItem> & {isDeleted?:boolean};
const sameScope=(r:Scope,s:Scope)=>r.accountId===s.accountId&&r.schoolId===s.schoolId&&r.branchId===s.branchId;
export function planProspectusRecords(input:AssignmentInput & {template:ProspectusTemplate}):ProspectusRecordPlan {
 return plan(input,input.template);
}
/** Reuse an existing template; caller supplies current stored rows and already assigned
 * recipients for the same template and period. The transaction must check again. */
export function planExistingProspectusAssignment(input:AssignmentInput & {template:StoredTemplate;items:readonly StoredItem[];alreadyAssignedStudentIds:readonly string[]}):ProspectusRecordPlan {
 const {scope,template,items}=input;
 if(!sameScope(template,scope)||template.active!==true||template.isDeleted||!template.id||!Number.isSafeInteger(template.revision)||template.revision<1)throw Error('Template unavailable');
 if(!items.length||items.some(item=>!sameScope(item,scope)||item.templateId!==template.id||item.isDeleted||!item.id||!Number.isSafeInteger(item.order)||item.order<0)||new Set(items.map(i=>i.id)).size!==items.length||new Set(items.map(i=>i.order)).size!==items.length)throw Error('Invalid template items');
 const ordered=[...items].sort((a,b)=>a.order-b.order);
 const portable:ProspectusTemplate={format:'eleeveon.requirements-template',version:1,name:template.name,items:ordered.map(({name,unit,quantity,required,instructions})=>({name,unit,quantity,required,...(instructions!==undefined?{instructions}:{})}))};
 return plan(input,portable,{template,items:ordered,alreadyAssignedStudentIds:input.alreadyAssignedStudentIds});
}
function plan(input:AssignmentInput,rawTemplate:ProspectusTemplate,existing?:{template:StoredTemplate;items:readonly StoredItem[];alreadyAssignedStudentIds:readonly string[]}):ProspectusRecordPlan {
 const {scope,academicPeriodId,target,newId}=input;
 if(![scope.accountId,scope.schoolId,scope.branchId,academicPeriodId].every(v=>typeof v==='string'&&!!v.trim()))throw Error('Verified branch and period required');
 const template=parseProspectusTemplate(serializeProspectusTemplate(rawTemplate));
 const roster=input.roster.filter(r=>r.accountId===scope.accountId&&r.schoolId===scope.schoolId&&r.branchId===scope.branchId&&r.academicPeriodId===academicPeriodId);
 const recipients=resolveRequirementRecipients(roster,target);
 if(!recipients.length)throw Error('No eligible recipients');
 if(existing){const assigned=new Set(existing.alreadyAssignedStudentIds);if(recipients.some(row=>assigned.has(row.studentId)))throw Error('One or more students already have this template assigned in the period');}
 if(recipients.length*template.items.length>50_000)throw Error('Split the assignment into smaller batches');
 const used=new Set<string>(existing?[existing.template.id,...existing.items.map(i=>i.id)]:[]); const allocate=()=>{const id=newId();if(typeof id!=='string'||!id.trim()||used.has(id))throw Error('Invalid or duplicate record ID');used.add(id);return id;};
 const tenant={accountId:scope.accountId,schoolId:scope.schoolId,branchId:scope.branchId};
 const templateId=existing?.template.id??allocate();
 const templateRevision=existing?.template.revision??1;
 const templateItems=template.items.map((item,order)=>({...tenant,id:existing?existing.items[order].id:allocate(),templateId,...item,order}));
 const result:ProspectusRecordPlan={requirementTemplates:existing?[]:[{...tenant,id:templateId,name:template.name,revision:templateRevision,active:true}],requirementTemplateItems:existing?[]:templateItems,requirementAssignments:[],requirementAssignmentRecipients:[],studentRequirements:[]};
 // Materialize one assignment per class for class/selected targeting; a branch assignment can span classes.
 const grouped=new Map<string,RosterStudent[]>();
 for(const recipient of recipients){const group=target.mode==='branch'?'':recipient.classId;const current=grouped.get(group)??[];current.push(recipient);grouped.set(group,current);}
 for(const [classId,group] of grouped){
  const assignmentId=allocate();
  result.requirementAssignments.push({...tenant,id:assignmentId,academicPeriodId,templateId,templateRevision,target:target.mode,active:true,...(classId?{classId}:{})});
  for(const recipient of group){
   result.requirementAssignmentRecipients.push({...tenant,id:allocate(),assignmentId,studentId:recipient.studentId,classId:recipient.classId});
   for(const item of templateItems){
    const {name,unit,quantity,required,instructions}=item;
    result.studentRequirements.push({...tenant,id:allocate(),academicPeriodId,assignmentId,templateItemId:item.id,studentId:recipient.studentId,classId:recipient.classId,name,unit,quantity,required,...(instructions?{instructions}:{}),status:'active'});
   }
  }
 }
 return result;
}
