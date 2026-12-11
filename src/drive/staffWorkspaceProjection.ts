import {createDecipheriv,pbkdf2,createHash} from 'crypto';
import {staffEncodedRevision} from './staffJournalCatchup';
import {promisify} from 'util';
import type {StaffScope,Assignment} from './staffProjection';
const derive=promisify(pbkdf2);
export const STAFF_ARCHIVE_LIMIT=8*1024*1024;
const base='id accountId schoolId branchId createdAt updatedAt version deviceId createdByDeviceId updatedByDeviceId synced isDeleted';
// Explicit academic scalar fields; only bounded, owner-bound raster images are
// projected separately. No credentials, contacts, salaries, raw media or URLs.
const fields:Record<string,string>={
 schools:'name motto',branches:'name code active',teachers:'fullName title role active',
 students:'organizationId currentClassId admissionNumber fullName gender status',
 classes:'organizationId name code level capacity active',subjects:'organizationId name code description credits category active',
 academicStructures:'name level startDate endDate active',academicPeriods:'academicStructureId name type startDate endDate order active',
 organizations:'parentOrganizationId name type active',
 programs:'organizationId name code awardType durationYears active',
 curriculums:'organizationId programId academicStructureId name code curriculumVersion totalCredits durationPeriods effectiveFrom effectiveTo active locked',
 curriculumPathways:'curriculumId name code active',
 curriculumSubjects:'curriculumId subjectId pathwayId organizationId type credits contactHours minimumPassScore orderIndex active',
 schoolBranchSettings:'academicYear currentTerm currentAcademicStructureId currentAcademicPeriodId theme primaryColor fontFamily fontSize',
 classSubjects:'classId subjectId curriculumSubjectId academicStructureId academicPeriodId teacherId name code credits contactHours type compulsory elective orderIndex active locked',
 classTeachers:'classId teacherId',assignments:'classId subjectId teacherId',
 studentEnrollments:'studentId classId academicStructureId academicPeriodId startDate endDate status active',
 assessmentApplicabilities:'classSubjectId assessmentStructureId gradingStructureId gradingSystemId organizationId active locked isElective groupCode',
 assessmentStructures:'organizationId academicStructureId name description totalScore active locked',
 assessmentStructureItems:'assessmentStructureId name weight maxScore order compulsory active parentItemId level path itemType aggregationMode contributionWeight bestNCount reportVisibility entryMode allowChildEntry showChildrenOnReport showParentOnReport calculationPrecision normalizeChildrenToParentWeight minimumRequiredChildren allowManualOverride',
 gradingStructures:'organizationId name type description active default locked',gradeRules:'gradingStructureId gradingSystemId minScore maxScore grade remark gpa color order active',
 assessmentComponents:'organizationId classId subjectId academicPeriodId assessmentStructureId gradingStructureId gradingSystemId active',
 assessmentEntries:'classSubjectId organizationId academicStructureId academicPeriodId gradingStructureId gradingSystemId assessmentStructureId assessmentStructureItemId studentId classId subjectId score entrySource rawScore normalizedScore grade remark published locked active',
 computedResults:'organizationId classSubjectId studentId classId subjectId academicStructureId academicPeriodId gradingStructureId gradingSystemId total average percentage grade remark gpa position assessmentProjectionVersion assessmentTreeHash calculatedAt published locked',
 attendance:'studentId classId academicStructureId academicPeriodId date status note captureMethod',
};
type Row=Record<string,any>;
const record=(x:unknown):x is Row=>!!x&&typeof x==='object'&&!Array.isArray(x);
const id=(x:unknown):x is string=>typeof x==='string'&&x.length>0&&x.length<=160;
const live=(r:Row)=>r.isDeleted!==true&&r.active!==false&&!['inactive','deleted','archived','suspended','revoked'].includes(String(r.status??'').toLowerCase());
const pair=(c:unknown,s:unknown)=>JSON.stringify([c,s]);
function clean(name:string,r:Row){const v:Row={};for(const k of (base+' '+fields[name]).split(' ')){const x=r[k];if(x===null||typeof x==='string'||typeof x==='boolean'||typeof x==='number'&&Number.isFinite(x))v[k]=x;}return {key:r.id,value:v};}
// Small offline display previews only. Original files and remote URLs remain
// Owner-only. Strict reference, owner, scope, checksum and raster checks.
const IMAGE_MAX=128*1024, IMAGE_TOTAL=2*1024*1024;
function raster(mime:unknown,data:unknown):Buffer|undefined{
 if(typeof data!=='string'||data.length>Math.ceil(IMAGE_MAX/3)*4||data.length%4!==0||!/^[A-Za-z0-9+/]+={0,2}$/.test(data))return;
 const bytes=Buffer.from(data,'base64');if(!bytes.length||bytes.length>IMAGE_MAX||bytes.toString('base64')!==data)return;
 if(mime==='image/png'&&bytes.length>=24&&bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))return bytes;
 if(mime==='image/jpeg'&&bytes.length>=4&&bytes[0]===255&&bytes[1]===216&&bytes[2]===255&&bytes.at(-2)===255&&bytes.at(-1)===217)return bytes;
 if(mime==='image/webp'&&bytes.length>=16&&bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP')return bytes;
}
const absent=(v:any)=>v==null||v?.__eleeveonType==='undefined';
function staffImages(tables:Row[],scope:StaffScope){
 const assets=new Map<string,Row[]>(),blobs=new Map<string,Row[]>();let used=0;
 for(const t of tables){if(t.name!=='mediaAssets'&&t.name!=='mediaBlobs')continue;
  for(const entry of t.rows){const v=entry.value;if(v.isDeleted===true||v.active===false)continue;const k=t.name==='mediaAssets'?v.id:v.assetId;if(!id(k)||entry.key!==v.id)continue;const map=t.name==='mediaAssets'?assets:blobs;const list=map.get(k)??[];list.push(v);map.set(k,list);}}
 const allowed=(r:Row,name:string)=>r.accountId===scope.accountId&&(name==='schools'?(absent(r.schoolId)||r.schoolId===scope.schoolId)&&absent(r.branchId):r.schoolId===scope.schoolId&&r.branchId===scope.branchId);
 return {attach(name:string,r:Row,out:Row){
  const field=name==='schools'||name==='branches'||name==='schoolBranchSettings'?'logo':name==='students'||name==='teachers'?'photo':null;if(!field)return;
  const storedRef=r[field+'MediaId'];const ref=storedRef?.__eleeveonType==='undefined'?undefined:storedRef;let mime:unknown,data:unknown,bytes:Buffer|undefined;
  if(ref!=null&&ref!==''){
   const a=assets.get(ref),b=blobs.get(ref);if(a?.length!==1||b?.length!==1)return;const asset=a[0],blob=b[0];
   if(!allowed(asset,name)||!allowed(blob,name)||asset.ownerTable!==name||asset.ownerId!==r.id||asset.fieldKey!==field||(!absent(asset.ownerTempKey)&&asset.ownerTempKey!=='')||asset.localBlobId!==blob.id||asset.mimeType!==blob.mimeType||asset.sizeBytes!==blob.sizeBytes||blob.blob?.__eleeveonType!=='blob'||blob.blob.mime!==blob.mimeType)return;
   mime=blob.mimeType;data=blob.blob.data;bytes=raster(mime,data);if(!bytes||bytes.length!==blob.sizeBytes||typeof asset.checksum!=='string'||createHash('sha256').update(bytes).digest('hex')!==asset.checksum)return;
  }else{const raw=r[field];if(typeof raw!=='string'||raw.length>Math.ceil(IMAGE_MAX/3)*4+32)return;const match=/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(raw);if(!match)return;mime=match[1];data=match[2];bytes=raster(mime,data);}
  if(!bytes||used+bytes.length>IMAGE_TOTAL)return;used+=bytes.length;out[field]=`data:${mime};base64,${data}`;
 }};
}
export async function decryptStaffSource(encrypted:string,secret:string){
 if(Buffer.byteLength(encrypted)>STAFF_ARCHIVE_LIMIT||!/^[a-f0-9]{64}$/.test(secret))throw Error('Invalid managed recovery source');
 const e=JSON.parse(encrypted);if(e?.format!=='eleeveon-independent-encrypted'||e.version!==1||e.cipher!=='AES-256-GCM'||e.kdf!=='PBKDF2-SHA256'||e.iterations!==310000)throw Error('Unsupported archive');
 const decode=(s:unknown)=>{if(typeof s!=='string'||!s.length||!/^[A-Za-z0-9+/]*={0,2}$/.test(s))throw Error('Invalid archive encoding');return Buffer.from(s,'base64');};
 const salt=decode(e.salt),iv=decode(e.iv),payload=decode(e.payload);if(salt.length!==16||iv.length!==12||payload.length<=16)throw Error('Invalid archive envelope');
 const key=await derive(secret,salt,310000,32,'sha256');const decipher=createDecipheriv('aes-256-gcm',key,iv);decipher.setAuthTag(payload.subarray(-16));return JSON.parse(Buffer.concat([decipher.update(payload.subarray(0,-16)),decipher.final()]).toString('utf8')) as unknown;
}
/** Projection from the authoritative Owner snapshot, restricted to the LIVE membership.
 * Teacher subjects require both the live Owner grant and matching assignment in the backup.
 * No raw Owner table, arbitrary field, key, or credential leaves this function. */
export function projectStaffWorkspace(scope:StaffScope,source:unknown,assignments:Assignment[]=[],includeMutationRevisions=false){
 if(!id(scope.accountId)||!id(scope.schoolId)||!id(scope.branchId)||!id(scope.membershipId)||!['branch_admin','teacher'].includes(scope.role)||scope.role==='teacher'&&!id(scope.teacherId))throw Error('Invalid scope');
 if(!record(source)||source.format!=='eleeveon-independent-snapshot'||source.version!==1||source.accountId!==scope.accountId||!Number.isSafeInteger(source.indexedDBVersion)||source.indexedDBVersion<1||!Number.isFinite(Date.parse(source.createdAt))||!Array.isArray(source.tables)||source.tables.length>1000)throw Error('Invalid source snapshot');
 const all=new Map<string,Row[]>();let count=0;
 for(const t of source.tables){if(!record(t)||!id(t.name)||all.has(t.name)||!Array.isArray(t.rows))throw Error('Invalid source table');const rows:Row[]=[];const ids=new Set<string>();
  for(const entry of t.rows){if(++count>100000||!record(entry)||!record(entry.value)||entry.value.accountId!==scope.accountId)throw Error('Source tenant or size mismatch');if(!Object.hasOwn(fields,t.name))continue;
   const r=entry.value;if(!id(r.id)||entry.key!==r.id||ids.has(r.id))throw Error('Invalid source record identity');ids.add(r.id);
   if(t.name==='schools'?r.id===scope.schoolId:t.name==='branches'?r.id===scope.branchId&&r.schoolId===scope.schoolId:r.schoolId===scope.schoolId&&r.branchId===scope.branchId)rows.push(r);
  }all.set(t.name,rows);
 }
 const rows=(n:string)=>(all.get(n)??[]).filter(live);
 if(!rows('schools').length||!rows('branches').length)throw Error('School or branch not present in backup');
 const admin=scope.role==='branch_admin';const grant=new Set(assignments.map(a=>pair(a.classId,a.subjectId)));
 const classesAll=new Set(rows('classes').map(r=>r.id)),subjectsAll=new Set(rows('subjects').map(r=>r.id));
 const links=rows('classSubjects').filter(r=>classesAll.has(r.classId)&&subjectsAll.has(r.subjectId)&&(admin||r.teacherId===scope.teacherId&&grant.has(pair(r.classId,r.subjectId))));
 const pairs=new Set(links.map(r=>pair(r.classId,r.subjectId))),linkIds=new Set(links.map(r=>r.id));
 const teachers=rows('classTeachers').filter(r=>classesAll.has(r.classId)&&(admin||r.teacherId===scope.teacherId&&assignments.some(a=>a.classId===r.classId)));
 const classIds=admin?classesAll:new Set([...links,...teachers].map(r=>r.classId));const subjectIds=admin?subjectsAll:new Set(links.map(r=>r.subjectId));
 const enrollments=rows('studentEnrollments').filter(r=>classIds.has(r.classId)&&(admin||r.status==='active'||(!r.status&&r.active!==false)));
 const enrolled=new Set(enrollments.map(r=>r.studentId));
 const students=rows('students').filter(r=>admin||enrolled.has(r.id));const studentIds=new Set(students.map(r=>r.id));
 // A score must match its student, class, subject AND optional class-subject ID.
 const linkById=new Map(links.map(r=>[r.id,r]));const validPair=(r:Row)=>{if(!pairs.has(pair(r.classId,r.subjectId)))return false;if(!r.classSubjectId)return true;const l=linkById.get(r.classSubjectId);return !!l&&l.classId===r.classId&&l.subjectId===r.subjectId;};
 const studentClasses=new Set(enrollments.map(e=>pair(e.studentId,e.classId)));
 const studentClass=(r:Row)=>studentIds.has(r.studentId)&&classIds.has(r.classId)&&(admin||studentClasses.has(pair(r.studentId,r.classId)));
 const applicability=rows('assessmentApplicabilities').filter(r=>linkIds.has(r.classSubjectId));const components=rows('assessmentComponents').filter(validPair);
 const entries=rows('assessmentEntries').filter(r=>validPair(r)&&studentClass(r));const computed=rows('computedResults').filter(r=>validPair(r)&&studentClass(r));
 const structures=new Set([...applicability,...components,...entries].map(r=>r.assessmentStructureId));const grades=new Set([...applicability,...components,...entries,...computed].flatMap(r=>[r.gradingStructureId,r.gradingSystemId]));
 const selected:Record<string,Row[]>={schools:rows('schools'),branches:rows('branches'),teachers:rows('teachers').filter(r=>admin||r.id===scope.teacherId),students,classes:rows('classes').filter(r=>classIds.has(r.id)),subjects:rows('subjects').filter(r=>subjectIds.has(r.id)),academicStructures:rows('academicStructures'),academicPeriods:rows('academicPeriods'),organizations:admin?rows('organizations'):[],classSubjects:links,classTeachers:teachers,assignments:rows('assignments').filter(r=>validPair(r)&&(admin||r.teacherId===scope.teacherId)),studentEnrollments:enrollments.filter(r=>studentIds.has(r.studentId)),assessmentApplicabilities:applicability,assessmentComponents:components,assessmentEntries:entries,computedResults:computed,assessmentStructures:rows('assessmentStructures').filter(r=>admin||structures.has(r.id)),assessmentStructureItems:rows('assessmentStructureItems').filter(r=>admin||structures.has(r.assessmentStructureId)),gradingStructures:rows('gradingStructures').filter(r=>admin||grades.has(r.id)),gradeRules:rows('gradeRules').filter(r=>admin||grades.has(r.gradingStructureId)||grades.has(r.gradingSystemId)),attendance:rows('attendance').filter(studentClass)};
 // Restore the dependencies of authorized class-subject links; do not expose
 // the rest of a teacher's curriculum or the branch's private settings.
 const curriculumSubjectIds=new Set(links.map(r=>r.curriculumSubjectId));
 const curriculumSubjects=rows('curriculumSubjects').filter(r=>subjectIds.has(r.subjectId)&&(admin||curriculumSubjectIds.has(r.id)&&links.some(l=>l.curriculumSubjectId===r.id&&l.subjectId===r.subjectId)));
 const curriculumIds=new Set(curriculumSubjects.map(r=>r.curriculumId));
 const curriculums=rows('curriculums').filter(r=>admin||curriculumIds.has(r.id));
 const programIds=new Set(curriculums.map(r=>r.programId)),pathwayIds=new Set(curriculumSubjects.map(r=>r.pathwayId));
 Object.assign(selected,{curriculumSubjects,curriculums,programs:rows('programs').filter(r=>admin||programIds.has(r.id)),curriculumPathways:rows('curriculumPathways').filter(r=>admin||curriculumIds.has(r.curriculumId)&&pathwayIds.has(r.id)),schoolBranchSettings:rows('schoolBranchSettings')});
 if(!admin){const orgIds=new Set([...selected.classes,...selected.subjects,...selected.students,...selected.teachers,...curriculums,...curriculumSubjects,...selected.programs].map(r=>r.organizationId));selected.organizations=rows('organizations').filter(r=>orgIds.has(r.id));}
 const images=staffImages(source.tables,scope);
 const tables=Object.entries(selected).map(([name,rs])=>({name,keyPath:'id',autoIncrement:false,rows:rs.map(r=>{const row=clean(name,r);images.attach(name,r,row.value);return row;})}));
 const mutationTable=admin?'students':'assessmentEntries';
 const mutationTables=[mutationTable,...(!admin&&process.env.INDEPENDENT_STAFF_ATTENDANCE_TEST_ACCOUNT===scope.accountId?['attendance']:[])];
 const mutationRevisions=includeMutationRevisions?mutationTables.flatMap(table=>selected[table].map(r=>({table,id:r.id,revision:staffEncodedRevision(r)}))):undefined;
 return {createdAt:source.createdAt,indexedDBVersion:source.indexedDBVersion,tables,...(mutationRevisions?{mutationRevisions}:{})};
}
