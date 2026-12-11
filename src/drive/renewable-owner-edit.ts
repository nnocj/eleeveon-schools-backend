import {staffEncodedRevision} from './staffJournalCatchup';
import {buildRenewableCorrection,type RenewableCorrection} from './renewable-publication';
const object=(v:unknown):v is Record<string,any>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const hash=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const id=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=160;
type ExistingOwnerEdit={table:'students'|'assessmentEntries'|'attendance';key:string;baseRevision:string;value:string|number};
export type OwnerCreation={table:'assessmentEntries';key:string;baseRevision:'missing';value:number;target:{studentId:string;classId:string;subjectId:string;classSubjectId:string;academicPeriodId:string;assessmentId:string}}|{table:'attendance';key:string;baseRevision:'missing';value:'present'|'absent'|'late';target:{studentId:string;classId:string;academicPeriodId:string;academicStructureId:string;date:string}};
export type OwnerEdit=ExistingOwnerEdit|OwnerCreation;
export function parseOwnerEdit(v:unknown):OwnerEdit{
 if(object(v)&&v.baseRevision==='missing'){
  if(Object.keys(v).sort().join(',')!=='baseRevision,key,table,target,value'||!id(v.key)||! /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v.key)||!object(v.target))throw Error('Invalid Owner creation');
  const t=v.target;
  if(v.table==='assessmentEntries'&&Object.keys(t).sort().join(',')==='academicPeriodId,assessmentId,classId,classSubjectId,studentId,subjectId'&&Object.values(t).every(id)&&typeof v.value==='number'&&Number.isFinite(v.value)&&v.value>=0)return {table:v.table,key:v.key,baseRevision:'missing',value:v.value,target:{studentId:t.studentId,classId:t.classId,subjectId:t.subjectId,classSubjectId:t.classSubjectId,academicPeriodId:t.academicPeriodId,assessmentId:t.assessmentId}};
  if(v.table==='attendance'&&Object.keys(t).sort().join(',')==='academicPeriodId,academicStructureId,classId,date,studentId'&&Object.values(t).every(id)&&['present','absent','late'].includes(v.value))return {table:v.table,key:v.key,baseRevision:'missing',value:v.value,target:{studentId:t.studentId,classId:t.classId,academicPeriodId:t.academicPeriodId,academicStructureId:t.academicStructureId,date:t.date}};
  throw Error('Invalid Owner creation target');
 }

 if(!object(v)||Object.keys(v).sort().join(',')!=='baseRevision,key,table,value'||!['students','assessmentEntries','attendance'].includes(v.table)||!id(v.key)||!hash(v.baseRevision))throw Error('Invalid Owner edit');
 if(v.table==='students'&&!(typeof v.value==='string'&&v.value.trim()===v.value&&v.value.length>0&&v.value.length<=300)||v.table==='assessmentEntries'&&!(typeof v.value==='number'&&Number.isFinite(v.value)&&v.value>=0)||v.table==='attendance'&&!['present','absent','late'].includes(v.value))throw Error('Invalid Owner edit value');
 return {table:v.table,key:v.key,baseRevision:v.baseRevision,value:v.value};
}
export function ownerEditTag(accountId:string,userId:string,licenseId:string,installationId:string,raw:unknown){return staffEncodedRevision(['renewable-owner-edit-v1',accountId,userId,licenseId,installationId,parseOwnerEdit(raw)]);}
/** Account-wide Owner corrections, never a fabricated staff proposal. The
 * domain-separated receipt uses the existing distributed journal replay slot. */
export function buildOwnerEdit(source:unknown,identity:{accountId:string;userId:string;licenseId:string;installationId:string},raw:unknown,attendanceAllowed:boolean,createdAt:string,batchId:string):RenewableCorrection & {ownerEdit:OwnerEdit}{
 const edit=parseOwnerEdit(raw),{accountId,userId,licenseId,installationId}=identity;
 if(!object(source)||source.accountId!==accountId||source.database!==`EleeveonIndependentDB_${licenseId}_baseline_v1`||source.format!=='eleeveon-independent-snapshot'||source.version!==1||!Array.isArray(source.tables)||!Number.isFinite(Date.parse(createdAt))||new Date(createdAt).toISOString()!==createdAt||Date.parse(createdAt)>Date.now()+5000||! /^[a-f0-9]{32}$/.test(batchId))throw Error('Invalid authoritative Owner source');
 const rows=(name:string)=>{const t=source.tables.filter((x:any)=>x?.name===name);if(t.length!==1||t[0].keyPath!=='id'||t[0].autoIncrement!==false||!Array.isArray(t[0].rows))throw Error('Authoritative table unavailable');return t[0].rows as {key:unknown;value:Record<string,any>}[];};
 const live=(r:Record<string,any>)=>object(r)&&r.accountId===accountId&&r.isDeleted!==true&&r.active!==false&&!['inactive','deleted','archived','suspended','revoked'].includes(String(r.status??'').toLowerCase());
 if('target' in edit){
  const students=rows('students').filter(x=>x.key===edit.target.studentId&&x.value?.id===edit.target.studentId&&live(x.value)&&x.value.currentClassId===edit.target.classId);
  if(students.length!==1||!id(students[0].value.schoolId)||!id(students[0].value.branchId))throw Error('Authoritative student scope required');
  if(edit.table==='attendance'&&!attendanceAllowed)throw Error('Manual attendance permission required');
  const {schoolId,branchId}=students[0].value,tag=ownerEditTag(accountId,userId,licenseId,installationId,edit);
  const mutation={...edit.target,id:edit.key,baseRevision:'missing',...(edit.table==='assessmentEntries'?{kind:'score',score:edit.value}:{kind:'attendance',status:edit.value})};
  const batch=buildRenewableCorrection(source,accountId,installationId,{status:'verified-for-review',tag,scope:[accountId,userId,'super_admin',schoolId,branchId,null],mutation},createdAt,batchId,true);
  return {...batch,proposalReceipt:{tag,fingerprint:staffEncodedRevision(['renewable-owner-edit-v1',tag,edit])},ownerEdit:edit};
 }
 const selected=rows(edit.table).filter(r=>r.key===edit.key||r.value?.id===edit.key);if(selected.length!==1||selected[0].key!==edit.key||selected[0].value?.id!==edit.key||!live(selected[0].value)||staffEncodedRevision(selected[0].value)!==edit.baseRevision)throw Error('Authoritative Owner revision conflict');
 const r=selected[0].value;
 if(!id(r.schoolId)||!id(r.branchId))throw Error('School and branch scope missing');
 const within=(v:Record<string,any>)=>live(v)&&v.schoolId===r.schoolId&&v.branchId===r.branchId;
 const one=(name:string,predicate:(v:Record<string,any>)=>boolean)=>{const a=rows(name).filter(x=>object(x.value)&&x.key===x.value.id&&within(x.value)&&predicate(x.value));if(a.length!==1)throw Error('Missing or ambiguous authoritative dependency');return a[0].value;};
 const absent=(v:any)=>v===undefined||v===null||v===''||v?.__eleeveonType==='undefined';
 let field:string;
 if(edit.table==='students'){if(typeof r.fullName!=='string')throw Error('Student name unavailable');field='fullName';}
 else{
  one('students',v=>v.id===r.studentId&&v.currentClassId===r.classId);
  if(edit.table==='assessmentEntries'){
   const subject=one('classSubjects',v=>v.id===r.classSubjectId&&v.classId===r.classId&&v.subjectId===r.subjectId&&v.academicPeriodId===r.academicPeriodId);
   const app=one('assessmentApplicabilities',v=>v.classSubjectId===r.classSubjectId),item=one('assessmentStructureItems',v=>v.id===r.assessmentStructureItemId);
   if(r.locked===true||r.published===true||subject.locked===true||app.locked===true||item.entryMode!=='direct'||item.assessmentStructureId!==app.assessmentStructureId||r.assessmentStructureId!==item.assessmentStructureId||typeof item.maxScore!=='number'||!Number.isFinite(item.maxScore)||item.maxScore<=0||Number(edit.value)>item.maxScore||typeof r.score!=='number')throw Error('Assessment locked or score exceeds maximum');
   one('studentEnrollments',v=>v.studentId===r.studentId&&v.classId===r.classId&&v.academicPeriodId===r.academicPeriodId&&v.academicStructureId===subject.academicStructureId&&v.status==='active');field='score';
  }else{
   if(!attendanceAllowed||!['present','absent','late'].includes(r.status)||!absent(r.captureMethod)&&r.captureMethod!=='manual'||['sessionId','captureEventId','identityActivityEventId','credentialId','attendanceDeviceId'].some(k=>!absent(r[k])))throw Error('Manual attendance permission required');
   const period=one('academicPeriods',v=>v.id===r.academicPeriodId&&v.academicStructureId===r.academicStructureId);
   if(typeof r.date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(r.date)||!Number.isFinite(Date.parse(r.date))||new Date(r.date).toISOString().slice(0,10)!==r.date||typeof period.startDate!=='string'||typeof period.endDate!=='string'||r.date<period.startDate.slice(0,10)||r.date>period.endDate.slice(0,10))throw Error('Attendance outside period');
   one('studentEnrollments',v=>v.studentId===r.studentId&&v.classId===r.classId&&v.academicPeriodId===r.academicPeriodId&&v.academicStructureId===r.academicStructureId&&v.status==='active');field='status';
  }
 }
 if(r[field]===edit.value)throw Error('No Owner change requested');
 const tag=ownerEditTag(accountId,userId,licenseId,installationId,edit);
 const value={...r,[field]:edit.value,updatedAt:typeof r.updatedAt==='string'?createdAt:Date.parse(createdAt),updatedByDeviceId:installationId,deviceId:installationId,synced:0,version:Math.max(1,Number(r.version)||1)+1};
 return {accountId,deviceId:installationId,batchId,createdAt,changes:[{table:edit.table,key:edit.key,operation:'put',baseRevision:edit.baseRevision,value}],proposalReceipt:{tag,fingerprint:staffEncodedRevision(['renewable-owner-edit-v1',tag,edit])},ownerEdit:edit};
}
