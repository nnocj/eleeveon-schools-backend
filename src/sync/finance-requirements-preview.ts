/** Dedicated requirement preview: authenticated transaction adapter, no legacy ledger writes. */
import type {Membership,Row} from './finance-assessment-access';
import {createProspectusPersistence,PROSPECTUS_TRANSACTION_TABLES,type ProspectusTransaction} from './finance-persistence/finance/prospectusPersistence';
import {parseProspectusTemplate} from './finance-persistence/finance/prospectusTemplates';
import type {RequirementTarget} from './finance-persistence/finance/requirementPlanning';
import type {FinanceAssessmentTables} from './finance-persistence/db/modules/finance-assessment.tables';
export const FINANCE_PREVIEW_TABLES=PROSPECTUS_TRANSACTION_TABLES.filter(t=>t!=='termNoticeSnapshots');
export const FINANCE_RELATIONS=['students','classes','academicPeriods','studentEnrollments'] as const;
export type FinanceData=Record<string,readonly Row[]>;
export type FinanceCommand={requestId:string;action:string;payload:Row};
export type FinanceRow={tableName:string;row:Row};
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const record=(v:unknown):v is Row=>!!v&&typeof v==='object'&&!Array.isArray(v);
const exact=(r:Row,keys:string[])=>Object.keys(r).every(k=>keys.includes(k));
function assertAdmin(m:Membership,user:string){if(m.role!=='branch_admin'||m.active!==true||m.status!=='active'||m.userId!==user||![m.id,m.accountId,m.schoolId,m.branchId,user].every(x=>typeof x==='string'&&x.trim()))throw Error('Active Branch Admin required');}
const tenant=(m:Membership,r:Row)=>r.accountId===m.accountId&&r.schoolId===m.schoolId&&r.branchId===m.branchId;
const live=(m:Membership,r:Row)=>tenant(m,r)&&r.isDeleted!==true&&r.active!==false;
export function financePreviewRows(m:Membership,user:string,data:FinanceData):FinanceRow[]{assertAdmin(m,user);return FINANCE_PREVIEW_TABLES.flatMap(tableName=>(data[tableName]??[]).filter(r=>tenant(m,r)&&r.isDeleted!==true).map(r=>{const row={...r};delete row.financeRequestFingerprint;delete row.financeRequestMembershipId;delete row.financeRequestUserId;return {tableName,row};}));}
function parseTarget(v:unknown):RequirementTarget{
 if(!record(v))throw Error('Invalid requirement target');
 if(v.mode==='branch'&&exact(v,['mode']))return {mode:'branch'};
 const k=v.mode==='class'?'classIds':v.mode==='selected'?'studentIds':undefined;
 if(!k||!exact(v,['mode',k])||!Array.isArray(v[k])||!(v[k] as unknown[]).length||!(v[k] as unknown[]).every(uuid)||new Set(v[k] as string[]).size!==(v[k] as string[]).length)throw Error('Invalid requirement target');
 return k==='classIds'?{mode:'class',classIds:v[k] as string[]}:{mode:'selected',studentIds:v[k] as string[]};
}
/** Plan inside the caller's serializable DB transaction. Stable first record ID
 * is a replay key; all rows and that key must be inserted atomically. */
export async function prepareFinanceMutation(m:Membership,user:string,data:FinanceData,command:FinanceCommand,now:number,newId:()=>string,fingerprint:string):Promise<{rows:FinanceRow[];replayed:boolean}>{
 assertAdmin(m,user);
 if(!uuid(command.requestId)||!record(command.payload)||!['assign','receipt','reverse'].includes(command.action)||!fingerprint||JSON.stringify(command.payload).length>300000)throw Error('Invalid finance command');
 const p=command.payload;
 const prior=FINANCE_PREVIEW_TABLES.flatMap(t=>(data[t]??[]).filter(r=>r.id===command.requestId));
 if(prior.length){const r=prior[0];if(prior.length!==1||!tenant(m,r)||r.isDeleted===true||r.financeRequestFingerprint!==fingerprint||r.financeRequestMembershipId!==m.id||r.financeRequestUserId!==user)throw Error('Request identity conflict');return {rows:[],replayed:true};}
 const staged:FinanceRow[]=[];let first=true;
 const allocate=()=>{if(first){first=false;return command.requestId;}return newId();};
 const target=command.action==='assign'?parseTarget(p.target):undefined;
 const roster=async(_scope:unknown,period:string)=>{
  const one=(table:string,id:unknown)=>(data[table]??[]).filter(r=>r.id===id&&live(m,r));
  if(one('academicPeriods',period).length!==1)throw Error('Academic period unavailable');
  const out: Awaited<ReturnType<ProspectusTransaction["roster"]>> = [];
  for(const r of data.studentEnrollments??[]){if(!live(m,r)||r.academicPeriodId!==period||r.status!=='active')continue;
   if(target?.mode==='class'&&!target.classIds.includes(String(r.classId))||target?.mode==='selected'&&!target.studentIds.includes(String(r.studentId)))continue;
   const student=(data.students??[]).find(s=>tenant(m,s)&&s.id===r.studentId);
   if(student&&(!live(m,student)||student.status&&student.status!=='active'))continue;
   const students=one('students',r.studentId),classes=one('classes',r.classId);
   if(students.length!==1||classes.length!==1||!uuid(r.studentId)||!uuid(r.classId))throw Error('Roster requires reconciliation');
   out.push({accountId:m.accountId,schoolId:m.schoolId,branchId:m.branchId,academicPeriodId:period,studentId:r.studentId,classId:r.classId,active:true});
  }return out;
 };
 const tx:ProspectusTransaction={list:async t=>[...(data[t]??[]),...staged.filter(r=>r.tableName===t).map(r=>r.row)] as unknown as FinanceAssessmentTables[typeof t][],roster,add:async(t,r)=>{
  if(!FINANCE_PREVIEW_TABLES.some(name=>name===t)||staged.length>=2000||!uuid(r.id)||!tenant(m,r as unknown as Row)||(data[t]??[]).some(x=>x.id===r.id)||staged.some(x=>x.row.id===r.id))throw Error('Dedicated requirement write limit or duplicate identity');
  staged.push({tableName:t,row:{...r,synced:1} as unknown as Row});
 }};
 const service=createProspectusPersistence({transaction:async work=>work(tx)},{membership:m,authenticatedUserId:user,deviceId:'finance-requirements-preview',now,newId:allocate});
 if(command.action==='assign'){
  if(!uuid(p.academicPeriodId)||!exact(p,['academicPeriodId','target','template','templateId'])||('template' in p)===('templateId' in p))throw Error('Invalid assignment');
  const target=parseTarget(p.target);
  if('template' in p){const template=parseProspectusTemplate(JSON.stringify(p.template));await service.assign({academicPeriodId:p.academicPeriodId,target,template});}
  else {if(!uuid(p.templateId))throw Error('Invalid template identity');await service.assign({academicPeriodId:p.academicPeriodId,target,templateId:p.templateId});}
 }else{
  if(!uuid(p.requirementId)||p.note!==undefined&&(typeof p.note!=='string'||p.note.length>1000))throw Error('Invalid receipt');
  const base={requirementId:p.requirementId,...(typeof p.note==='string'?{note:p.note}:{})};
  if(command.action==='receipt'){if(!exact(p,['requirementId','quantity','note'])||typeof p.quantity!=='number')throw Error('Invalid receipt quantity');await service.receipt({...base,quantity:p.quantity});}
  else {if(!exact(p,['requirementId','reversalOfId','note'])||!uuid(p.reversalOfId))throw Error('Invalid reversal');await service.receipt({...base,reversalOfId:p.reversalOfId});}
 }
 const marker=staged.find(x=>x.row.id===command.requestId);if(!marker)throw Error('Missing transaction identity');
 Object.assign(marker.row,{financeRequestFingerprint:fingerprint,financeRequestMembershipId:m.id,financeRequestUserId:user});
 return {rows:staged,replayed:false};
}

/** Delete unissued dedicated records only; receipt and assignment history stays intact. */
export function planFinanceDeletion(m:Membership,user:string,data:FinanceData,command:FinanceCommand,fingerprint:string):{rows:FinanceRow[];replayed:boolean}{
 assertAdmin(m,user);
 const p=command.payload;
 if(command.action!=='delete'||!uuid(command.requestId)||!record(p)||!exact(p,['tableName','id','expectedVersion'])||!uuid(p.id)||typeof p.expectedVersion!=='number'||!Number.isSafeInteger(p.expectedVersion)||p.expectedVersion<1||!fingerprint||!['requirementTemplates','studentRequirements'].includes(String(p.tableName)))throw Error('Invalid deletion.');
 const table=String(p.tableName);
 const row=(data[table]??[]).find(r=>r.id===p.id&&tenant(m,r));
 if(!row)throw Error('Record unavailable.');
 if(row.financeDeleteRequestId===command.requestId){if(row.financeDeleteFingerprint!==fingerprint||row.financeDeleteUserId!==user||row.financeDeleteMembershipId!==m.id)throw Error('Deletion request identity conflict.');return {rows:[],replayed:true};}
 if(!live(m,row)||row.version!==p.expectedVersion)throw Error('Record changed. Refresh and try again.');
 const children:FinanceRow[]=[];
 if(table==='requirementTemplates'){
   if((data.requirementAssignments??[]).some(r=>tenant(m,r)&&r.templateId===row.id))throw Error('Assigned templates cannot be deleted.');
   for(const item of data.requirementTemplateItems??[])if(live(m,item)&&item.templateId===row.id)children.push({tableName:'requirementTemplateItems',row:item});
 }else if((data.studentRequirementReceipts??[]).some(r=>tenant(m,r)&&r.studentRequirementId===row.id))throw Error('This requirement has receipt history. Preserve it and reverse incorrect receipts instead.');
 return {rows:[{tableName:table,row:{...row,financeDeleteRequestId:command.requestId,financeDeleteFingerprint:fingerprint,financeDeleteUserId:user,financeDeleteMembershipId:m.id}},...children],replayed:false};
}
