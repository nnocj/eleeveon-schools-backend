import {FINANCE_ASSESSMENT_SYNC_CANDIDATES} from "./finance-assessment-access";
/** Major 7: read-only, account-bound source inventory. No entitlement or data writes. */
import type { Prisma } from '@prisma/client';
import type { AuthUser } from '../common/auth-user';
import { LOCAL_FIRST_TABLES } from './sync-table-registry';
export const MIGRATION_TABLES = ['schools','branches','organizations','academicStructures','academicPeriods','classes','subjects','programs','curriculums','curriculumPathways','curriculumSubjects','classSubjects','subjectPrerequisites','studentCurriculums','subjectOfferings','assignments','classTeachers','studentEnrollments','students','teachers','parents','studentParents','gradingStructures','gradeRules','assessmentStructures','assessmentStructureItems','assessmentApplicabilities','assessmentComponents','assessmentEntries','computedResults','attendance','studentAttendanceSummaries','teacherAttendance','reportCards','reportCardItems','reportCardTemplates','reportCardTemplateSettings','reportCardTemplateAssignments','studentReportSnapshots','studentPromotions','schoolCurrencySettings','feeStructures','payments','incomes','expenses','studentFeeInvoices','studentFeeInvoiceItems','studentFeePayments','staffPayrollProfiles','payrollRuns','payrollItems','staffPaymentRecords'] as const;
const MAX_ROWS=5000,MAX_BYTES=4*1024*1024;
const identity=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=160;
const plain=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
export function safePayload(value:unknown,depth=0):boolean {
 if(depth>40)return false;
 if(Array.isArray(value))return value.every(v=>safePayload(v,depth+1));
 if(!plain(value))return value===null||typeof value==='string'||typeof value==='boolean'||typeof value==='number'&&Number.isFinite(value);
 return Object.entries(value).every(([k,v])=>!(/^(?:__proto__|prototype|constructor|__eleeveonType|password|passwordHash|refreshToken|refreshTokenHash|accessToken|secret|secretHash|keyHash|apiKey|privateKey|licenseKey|credentials)$/i.test(k))&&safePayload(v,depth+1));
}
export async function migrationSourceIdentity(tx:Prisma.TransactionClient,actor:AuthUser,env=process.env){
 const accountId=actor.accountId;
 if(env.PACKAGE_MIGRATION_TEST_ACCOUNT!==accountId||env.PAYSTACK_MODE!=='test'||!identity(accountId)||!identity(actor.id)||!['owner','super_admin'].includes(actor.activeRole??actor.role))throw Error('Migration pilot unavailable');
 const member=await tx.userMembership.findFirst({where:{accountId,userId:actor.id,active:true,status:'active',endedAt:null,suspendedAt:null,role:{in:['owner','super_admin']},schoolId:null,branchId:null,...(actor.activeMembershipId?{id:actor.activeMembershipId}:{}),user:{active:true},account:{status:'active'}},select:{id:true}});
 if(!member)throw Error('Account-wide Owner membership required');
 const e=await tx.accountEntitlement.findUnique({where:{accountId},select:{id:true,version:true,status:true,validFrom:true,validUntil:true,accessMode:true,productCode:true,deploymentMode:true,syncPolicy:true,perpetualLicenseId:true,maxStudents:true}});
 const now=Date.now();if(!e||e.productCode!=='eleeveon_schools'||e.status!=='active'||e.accessMode!=='full'||(e.validFrom&&+e.validFrom>now)||(e.validUntil&&+e.validUntil<=now))throw Error('Active source entitlement required');
 let source:'cloud'|'essential'|'multi';let licenseId:string|null=null;
 if(['connected','eleeveon_cloud'].includes(e.deploymentMode)&&e.syncPolicy==='full'&&!e.perpetualLicenseId)source='cloud';
 else if(e.deploymentMode==='offline_local'&&e.syncPolicy==='platform_only'&&e.perpetualLicenseId){
  const l=await tx.perpetualLicense.findFirst({where:{id:e.perpetualLicenseId,accountId,productCode:'eleeveon_schools',status:'active',revokedAt:null,suspendedAt:null},select:{id:true,licenseEdition:true,deploymentMode:true,syncPolicy:true}});
  if(!l||l.deploymentMode!=='offline_local'||l.syncPolicy!=='platform_only'||!['independent_essentials','independent_multi_device'].includes(l.licenseEdition??''))throw Error('Independent source requires reconciliation');
  source=l.licenseEdition==='independent_essentials'?'essential':'multi';licenseId=l.id;
 }else throw Error('Source deployment requires reconciliation');
 return {kind:'package_migration_source_v1' as const,accountId,userId:actor.id,membershipId:member.id,entitlementId:e.id,entitlementVersion:e.version,source,licenseId,studentLimit:e.maxStudents,activationAllowed:false as const};
}
export async function captureCloudMigrationSource(tx:Prisma.TransactionClient,actor:AuthUser,env=process.env){
 const identity=await migrationSourceIdentity(tx,actor,env);if(identity.source!=='cloud')throw Error('Cloud source required');
 if(MIGRATION_TABLES.some(t=>!LOCAL_FIRST_TABLES.has(t)))throw Error('Migration table registry mismatch');
 const accountId=identity.accountId;
 const groups=await tx.syncRecord.groupBy({by:['tableName','isDeleted'],where:{accountId},_count:{_all:true}});
 const inventory=groups.map(g=>({table:g.tableName,deleted:g.isDeleted,count:g._count._all})).sort((a,b)=>a.table.localeCompare(b.table)||Number(a.deleted)-Number(b.deleted));
 const dedicated=new Set<string>(FINANCE_ASSESSMENT_SYNC_CANDIDATES);
 if(inventory.some(g=>g.count>0&&dedicated.has(g.table)))throw Error("Dedicated finance/assessment records require a compatible migration mapping; source capture blocked");
 const count=inventory.filter(g=>(MIGRATION_TABLES as readonly string[]).includes(g.table)).reduce((n,g)=>n+g.count,0);
 if(count>MAX_ROWS)throw Error('Cloud migration staging row limit exceeded');
 const rows=await tx.syncRecord.findMany({where:{accountId,tableName:{in:[...MIGRATION_TABLES]}},orderBy:[{tableName:'asc'},{id:'asc'}],take:MAX_ROWS+1,select:{id:true,accountId:true,tableName:true,localId:true,cloudId:true,version:true,updatedAt:true,isDeleted:true,payload:true}});
 if(rows.length!==count)throw Error('Cloud inventory changed or exceeds staging limit');
 const records=rows.map(r=>{
  if(r.accountId!==accountId||!r.localId||!plain(r.payload)||r.payload.accountId!==accountId||r.payload.id!==r.localId||!safePayload(r.payload)||!Number.isSafeInteger(Number(r.updatedAt))||!Number.isSafeInteger(r.version)||r.version<1)throw Error('Cloud row identity or payload requires reconciliation');
  return {...r,updatedAt:Number(r.updatedAt)};
 });
 const result={...identity,inventory,records,capturedAt:new Date().toISOString(),consistentServerSnapshot:true as const,activationAllowed:false as const};
 if(Buffer.byteLength(JSON.stringify(result))>MAX_BYTES)throw Error('Cloud migration staging byte limit exceeded');return result;
}
