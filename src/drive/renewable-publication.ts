import {createCipheriv,randomBytes,createHash} from 'crypto';
import {staffEncodedRevision,openStaffJournal} from './staffJournalCatchup';
const hash=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const obj=(v:unknown):v is Record<string,any>=>!!v&&typeof v==='object'&&!Array.isArray(v);
export type RenewableCorrection={accountId:string;deviceId:string;batchId:string;createdAt:string;changes:{table:string;key:string;operation:'put';baseRevision:string;value:Record<string,unknown>}[];proposalReceipt:{tag:string;fingerprint:string}};
/** Derive only the exact existing-record mutation from unredacted, verified
 * archive values. Never reconstruct Owner records from redacted staff data. */
export function buildRenewableCorrection(source:unknown,accountId:string,deviceId:string,review:unknown,createdAt:string,batchId:string,accountWideOwnerCreation=false):RenewableCorrection{
 if(!obj(source)||source.accountId!==accountId||source.format!=='eleeveon-independent-snapshot'||source.version!==1||!Array.isArray(source.tables)||!obj(review)||review.status!=='verified-for-review'||!hash(review.tag)||!obj(review.mutation)||!Array.isArray(review.scope)||review.scope.length!==6||review.scope[0]!==accountId||!deviceId||!/^[a-f0-9]{32}$/.test(batchId)||!Number.isFinite(Date.parse(createdAt))||new Date(createdAt).toISOString()!==createdAt||Date.parse(createdAt)>Date.now()+5000)throw Error('Invalid correction evidence');
 const p=review.mutation,scope=review.scope;
 const ownerCreation=accountWideOwnerCreation&&scope[2]==='super_admin'&&scope[5]===null&&p.baseRevision==='missing'&&['score','attendance'].includes(p.kind);
 if(accountWideOwnerCreation&&!ownerCreation)throw Error('Owner creation scope required');
 if(!(hash(p.baseRevision)||p.baseRevision==='missing'&&p.kind!=='student_name')||!(p.kind==='score'&&(scope[2]==='teacher'||ownerCreation)&&Number.isFinite(p.score)&&p.score>=0||p.kind==='attendance'&&(scope[2]==='teacher'||ownerCreation)&&['present','absent','late'].includes(p.status)||p.kind==='student_name'&&scope[2]==='branch_admin'&&typeof p.fullName==='string'&&p.fullName.trim()===p.fullName&&p.fullName.length>0&&p.fullName.length<=300))throw Error('Authorized correction required');
 const name=p.kind==='score'?'assessmentEntries':p.kind==='attendance'?'attendance':'students';
 const tables=source.tables.filter((t:any)=>t?.name===name);if(tables.length!==1||tables[0].keyPath!=='id'||tables[0].autoIncrement!==false||!Array.isArray(tables[0].rows))throw Error('Authoritative table unavailable');
 const rows=tables[0].rows.filter((r:any)=>{const v=r?.value;if(!obj(v))return false;return p.kind==='score'?v.studentId===p.studentId&&v.classId===p.classId&&v.classSubjectId===p.classSubjectId&&v.subjectId===p.subjectId&&v.academicPeriodId===p.academicPeriodId&&v.assessmentStructureItemId===p.assessmentId:p.kind==='attendance'?v.studentId===p.studentId&&v.academicPeriodId===p.academicPeriodId&&v.date===p.date:v.id===p.studentId;});
 const row=rows[0]?.value,creating=p.baseRevision==='missing';
 const inScope=(v:any)=>obj(v)&&v.accountId===accountId&&v.schoolId===scope[3]&&v.branchId===scope[4]&&v.isDeleted!==true&&v.active!==false;
 const rowsFor=(name:string)=>{const t=source.tables.filter((t:any)=>t?.name===name);if(t.length!==1||!Array.isArray(t[0].rows))throw Error('Missing authoritative dependency');return t[0].rows.map((r:any)=>r.value).filter(inScope);};
 const exactly=(name:string,predicate:(r:any)=>boolean)=>{const match=rowsFor(name).filter(predicate);if(match.length!==1)throw Error('Ambiguous authoritative dependency');return match[0];};
 const absent=(v:any)=>v===undefined||v===null||v?.__eleeveonType==='undefined'||v==='';
 const now=Date.parse(createdAt),metadata={updatedAt:now,deviceId,updatedByDeviceId:deviceId,synced:0};
 let value:Record<string,unknown>,key:string;
 if(creating){
  if(rows.length||typeof p.id!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(p.id)||tables[0].rows.some((r:any)=>r.key===p.id||r.value?.id===p.id))throw Error('New record already exists or has invalid identity');
  key=p.id;
 }else{
  if(rows.length!==1||!inScope(row)||typeof row.id!=='string'||!row.id||rows[0].key!==row.id||(p.kind==='student_name'?row.currentClassId!==p.classId:row.classId!==p.classId)||staffEncodedRevision(row)!==p.baseRevision)throw Error('Authoritative correction conflict');key=row.id;
 }
 if(p.kind==='student_name')value={...row,fullName:p.fullName};
 else if(p.kind==='score'){
  exactly('students',r=>r.id===p.studentId&&r.currentClassId===p.classId);
  const subject=exactly('classSubjects',r=>r.id===p.classSubjectId&&r.classId===p.classId&&r.subjectId===p.subjectId&&r.academicPeriodId===p.academicPeriodId);
  const app=exactly('assessmentApplicabilities',r=>r.classSubjectId===p.classSubjectId),item=exactly('assessmentStructureItems',r=>r.id===p.assessmentId);
  if(subject.locked===true||app.locked===true||typeof app.assessmentStructureId!=='string'||item.assessmentStructureId!==app.assessmentStructureId||item.entryMode!=='direct'||typeof item.maxScore!=='number'||!Number.isFinite(item.maxScore)||item.maxScore<=0||p.score>item.maxScore||!creating&&(row.locked===true||row.published===true||row.assessmentStructureId!==item.assessmentStructureId))throw Error('Assessment context unavailable or locked');
  // Detect a conflicting score on another class/subject link, not just exact target.
  const logical=tables[0].rows.filter((r:any)=>r.value?.studentId===p.studentId&&r.value?.subjectId===p.subjectId&&r.value?.academicPeriodId===p.academicPeriodId&&r.value?.assessmentStructureItemId===p.assessmentId);
  if(logical.length!==(creating?0:1))throw Error('Ambiguous assessment target');
  if(creating){if(typeof subject.academicStructureId!=='string'||!subject.academicStructureId)throw Error('Missing academic structure');exactly('studentEnrollments',r=>r.studentId===p.studentId&&r.classId===p.classId&&r.academicPeriodId===p.academicPeriodId&&r.academicStructureId===subject.academicStructureId&&r.status==='active');
   value={id:key,accountId,schoolId:scope[3],branchId:scope[4],studentId:p.studentId,classId:p.classId,subjectId:p.subjectId,classSubjectId:p.classSubjectId,academicPeriodId:p.academicPeriodId,academicStructureId:subject.academicStructureId,assessmentStructureId:item.assessmentStructureId,assessmentStructureItemId:p.assessmentId,...(typeof app.organizationId==='string'?{organizationId:app.organizationId}:{}),...(typeof app.gradingStructureId==='string'?{gradingStructureId:app.gradingStructureId}:{}),score:p.score,entrySource:'direct',active:true,locked:false,published:false,isDeleted:false,createdAt:now,createdByDeviceId:deviceId,version:1,...metadata};
  }else value={...row,score:p.score,updatedAt:createdAt};
 }else{
  exactly('students',r=>r.id===p.studentId&&r.currentClassId===p.classId);
  if(!ownerCreation&&!rowsFor('classTeachers').some(r=>r.classId===p.classId&&r.teacherId===scope[5]))throw Error('Class teacher assignment unavailable');
  const period=exactly('academicPeriods',r=>r.id===p.academicPeriodId&&r.academicStructureId===p.academicStructureId);
  if(typeof p.date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(p.date)||!Number.isFinite(Date.parse(p.date))||new Date(p.date).toISOString().slice(0,10)!==p.date||typeof period.startDate!=='string'||typeof period.endDate!=='string'||p.date<period.startDate.slice(0,10)||p.date>period.endDate.slice(0,10))throw Error('Attendance outside academic period');
  exactly('studentEnrollments',r=>r.studentId===p.studentId&&r.classId===p.classId&&r.academicPeriodId===p.academicPeriodId&&r.academicStructureId===p.academicStructureId&&r.status==='active');
  if(!creating&&(row.academicStructureId!==p.academicStructureId||!absent(row.captureMethod)&&row.captureMethod!=='manual'||['sessionId','captureEventId','identityActivityEventId','credentialId','attendanceDeviceId'].some(k=>!absent(row[k]))))throw Error('Invalid attendance correction');
  value=creating?{id:key,accountId,schoolId:scope[3],branchId:scope[4],studentId:p.studentId,classId:p.classId,academicStructureId:p.academicStructureId,academicPeriodId:p.academicPeriodId,date:p.date,status:p.status,captureMethod:'manual',isDeleted:false,createdAt:now,createdByDeviceId:deviceId,version:1,...metadata}:{...row,...metadata,status:p.status,version:Math.max(1,Number(row.version)||1)+1};
 }
 return {accountId,deviceId,batchId,createdAt,changes:[{table:name,key,operation:'put',baseRevision:p.baseRevision,value}],proposalReceipt:{tag:review.tag,fingerprint:staffEncodedRevision({tag:review.tag,p})}};
}
export function sealRenewableCorrection(batch:RenewableCorrection,secret:string){
 if(!hash(secret))throw Error('Invalid synchronization key');const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',Buffer.from(secret,'hex'),iv);c.setAAD(Buffer.from('eleeveon-journal-v2:'+batch.accountId));const payload=Buffer.concat([c.update(JSON.stringify(batch),'utf8'),c.final(),c.getAuthTag()]);
 const encrypted=JSON.stringify({format:'eleeveon-journal',version:2,iv:iv.toString('base64'),payload:payload.toString('base64')});if(Buffer.byteLength(encrypted)>1000000)throw Error('Correction exceeds journal limit');return {encrypted,digest:createHash('sha256').update(encrypted).digest('hex')};
}
export function openRenewableCorrection(encrypted:string,digest:string,accountId:string,secret:string):RenewableCorrection{
 const b=openStaffJournal(encrypted,digest,accountId,secret);if(!obj(b.proposalReceipt)||!hash(b.proposalReceipt.tag)||!hash(b.proposalReceipt.fingerprint)||b.changes.length!==1||! /^[a-f0-9]{32}$/.test(b.batchId))throw Error('Invalid correction journal');return b;
}
export function assertRenewableCorrection(actual:RenewableCorrection,expected:RenewableCorrection){if(staffEncodedRevision(actual)!==staffEncodedRevision(expected))throw Error('Prepared correction no longer matches authoritative proposal');}
