/** Dedicated-store transaction service, not yet registered with live portal/sync.
 * The caller MUST provide authenticated Branch Admin identity and a serializable,
 * rollback-capable repository, reading authoritative records inside the transaction. */
import {planProspectusRecords,planExistingProspectusAssignment,type ProspectusRecordPlan} from './prospectusRecordPlan';
import type {ProspectusTemplate} from './prospectusTemplates';
import {requirementBalance,type RequirementTarget,type RosterStudent} from './requirementPlanning';
import type {FinanceAssessmentTables,StudentRequirementReceipt,TermNoticeSnapshot} from '../db/modules/finance-assessment.tables';
import type {JsonValue} from '../db/core/base';
import {SyncStatus} from '../constants/syncStatus';
import type {Membership} from '../../finance-assessment-access';
type Scope={accountId:string;schoolId:string;branchId:string};
type FinanceTable=keyof Pick<FinanceAssessmentTables,'requirementTemplates'|'requirementTemplateItems'|'requirementAssignments'|'requirementAssignmentRecipients'|'studentRequirements'|'studentRequirementReceipts'|'termNoticeSnapshots'>;
export const PROSPECTUS_TRANSACTION_TABLES:readonly FinanceTable[]=['requirementTemplates','requirementTemplateItems','requirementAssignments','requirementAssignmentRecipients','studentRequirements','studentRequirementReceipts','termNoticeSnapshots'];
type Roster=RosterStudent & Scope & {academicPeriodId:string};
export interface ProspectusTransaction {
 list<K extends FinanceTable>(table:K):Promise<FinanceAssessmentTables[K][]>;
 add<K extends FinanceTable>(table:K,record:FinanceAssessmentTables[K]):Promise<void>;
 /** Roster and period must be read in the same transaction, not from UI state. */
 roster(scope:Scope,periodId:string):Promise<Roster[]>;
}
export interface ProspectusRepository { transaction<T>(work:(tx:ProspectusTransaction)=>Promise<T>):Promise<T> }
type Authority={membership:Membership;authenticatedUserId:string;deviceId:string;now:number;newId:()=>string};
const text=(s:unknown):s is string=>typeof s==='string'&&!!s.trim();
const positive=(n:number)=>Number.isSafeInteger(n)&&n>0;
const tenant=(s:Scope,r:Scope)=>s.accountId===r.accountId&&s.schoolId===r.schoolId&&s.branchId===r.branchId;
export function createProspectusPersistence(repo:ProspectusRepository,authority:Authority){
 const m={...authority.membership}; const scope={accountId:m.accountId,schoolId:m.schoolId,branchId:m.branchId};
 const {authenticatedUserId,deviceId,now,newId}=authority;
 if(m.role!=='branch_admin'||m.active!==true||m.status!=='active'||m.userId!==authenticatedUserId||![m.id,m.userId,scope.accountId,scope.schoolId,scope.branchId,deviceId].every(text)||!positive(now))throw Error('Verified Branch Admin required');
 const scoped=async<K extends FinanceTable>(tx:ProspectusTransaction,t:K)=>(await tx.list(t)).filter(r=>tenant(scope,r)&&r.isDeleted!==true);
 const metadata={createdAt:now,updatedAt:now,version:1,deviceId,createdByDeviceId:deviceId,updatedByDeviceId:deviceId,synced:SyncStatus.PENDING,isDeleted:false};
 const makeId=()=>{const id=newId();if(!text(id))throw Error('Invalid generated ID');return id;};
 const persistPlan=async(tx:ProspectusTransaction,plan:ProspectusRecordPlan)=>{
  // The repository uses add, never put/upsert. Any duplicate ID aborts the batch.
  for(const table of Object.keys(plan) as (keyof ProspectusRecordPlan)[]){for(const row of plan[table]){if(!tenant(scope,row))throw Error('Scope mismatch');await tx.add(table,{...row,...metadata} as FinanceAssessmentTables[typeof table]);}}
  return plan;
 };
 async function assign(input:{academicPeriodId:string;target:RequirementTarget;template:ProspectusTemplate}|{academicPeriodId:string;target:RequirementTarget;templateId:string}){
  if(!text(input.academicPeriodId))throw Error('Academic period required');
  return repo.transaction(async tx=>{
   const roster=await tx.roster(scope,input.academicPeriodId);
   const base={scope,academicPeriodId:input.academicPeriodId,target:input.target,roster,newId:makeId};
   if('template' in input)return persistPlan(tx,planProspectusRecords({...base,template:input.template}));
   const templates=(await scoped(tx,'requirementTemplates')).filter(r=>r.id===input.templateId&&r.active);
   if(templates.length!==1)throw Error('Template unavailable');
   const items=(await scoped(tx,'requirementTemplateItems')).filter(r=>r.templateId===input.templateId);
   // Include inactive assignments: historical recipient identity remains reserved.
   const assignments=(await scoped(tx,'requirementAssignments')).filter(r=>r.templateId===input.templateId&&r.academicPeriodId===input.academicPeriodId);
   const ids=new Set(assignments.map(r=>r.id));
   const prior=(await scoped(tx,'requirementAssignmentRecipients')).filter(r=>ids.has(r.assignmentId));
   return persistPlan(tx,planExistingProspectusAssignment({...base,template:templates[0],items,alreadyAssignedStudentIds:prior.map(r=>r.studentId)}));
  });
 }
 async function receipt(input:{requirementId:string;quantity:number;note?:string}|{requirementId:string;reversalOfId:string;note?:string}){
  return repo.transaction(async tx=>{
   const requirements=(await scoped(tx,'studentRequirements')).filter(r=>r.id===input.requirementId);
   if(requirements.length!==1)throw Error('Requirement unavailable');const req=requirements[0];
   if(req.status!=='active'||!positive(req.quantity))throw Error('Requirement not active');
   const history=(await scoped(tx,'studentRequirementReceipts')).filter(r=>r.studentRequirementId===req.id);
   if(history.some(r=>r.studentId!==req.studentId||!positive(r.quantity)))throw Error('Receipt history requires reconciliation');
   const balance=requirementBalance(req.quantity,history,req.status);
   const original='reversalOfId' in input?history.find(r=>r.id===input.reversalOfId):undefined;
   const quantity='quantity' in input?input.quantity:original?.quantity;
   if(quantity===undefined||!positive(quantity))throw Error('Invalid quantity');
   if('quantity' in input&&quantity>balance.outstanding)throw Error('Quantity exceeds outstanding requirement');
   if(input.note!==undefined&&(typeof input.note!=='string'||input.note.length>1000))throw Error('Invalid receipt note');
   const row:StudentRequirementReceipt={...scope,...metadata,id:makeId(),studentRequirementId:req.id,studentId:req.studentId,quantity,receivedAt:now,receivedByUserId:m.userId,...('reversalOfId' in input?{reversalOfId:input.reversalOfId}:{}),...(input.note?.trim()?{note:input.note.trim()}:{})};
   const next=requirementBalance(req.quantity,[...history,row],req.status);
   await tx.add('studentRequirementReceipts',row);return {row,balance:next};
  });
 }
 /** Immutable copy of supplied rendered document data, not proof of ledger balance.
  * The future issuer must supply its authorized, resolved print payload. */
 async function snapshot(input:{academicPeriodId:string;classId:string;studentId:string;documentName:string;payload:JsonValue}){
  if(![input.academicPeriodId,input.classId,input.studentId,input.documentName].every(text)||input.documentName.length>200)throw Error('Invalid notice identity');
  const payload=copyNoticePayload(input.payload);
  return repo.transaction(async tx=>{
   const roster=await tx.roster(scope,input.academicPeriodId);
   if(roster.filter(r=>tenant(scope,r)&&r.academicPeriodId===input.academicPeriodId&&r.classId===input.classId&&r.studentId===input.studentId&&r.active).length!==1)throw Error('Student not eligible');
   const row:TermNoticeSnapshot={...scope,...metadata,id:makeId(),academicPeriodId:input.academicPeriodId,classId:input.classId,studentId:input.studentId,documentName:input.documentName.trim(),issuedAt:now,payload};
   await tx.add('termNoticeSnapshots',row);return row;
  });
 }
 return {assign,receipt,snapshot};
}
function copyNoticePayload(payload:JsonValue):JsonValue{
 if(!payload||typeof payload!=='object'||Array.isArray(payload))throw Error('Notice payload must be an object');
 const seen=new Set<object>();let count=0;
 function clone(v:JsonValue,depth:number):JsonValue{
  if(++count>20000||depth>20)throw Error('Notice payload too complex');
  if(v===null||typeof v==='string'||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return v;
  if(!v||typeof v!=='object'||seen.has(v))throw Error('Invalid notice payload');seen.add(v);
  let result:JsonValue;if(Array.isArray(v))result=v.map(x=>clone(x,depth+1));else{if(Object.getPrototypeOf(v)!==Object.prototype&&Object.getPrototypeOf(v)!==null)throw Error('Invalid notice object');result=Object.fromEntries(Object.entries(v).map(([k,x])=>[k,clone(x,depth+1)]));}seen.delete(v);return result;
 }
 const copy=clone(payload,0);if(JSON.stringify(copy).length>262144)throw Error('Notice payload too large');return copy;
}
