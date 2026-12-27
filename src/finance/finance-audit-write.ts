import { validDeviceTime, reportedLocalAudit } from "../audit/audit-client-evidence";
import { ConflictException, ForbiddenException, BadRequestException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type { AuthUser } from "../common/auth-user";
import type { PrismaService } from "../prisma/prisma.service";
import { FINANCE_AUDIT_TABLES } from "./finance-audit-core";
export const FINANCE_AUDIT_MODULE = "school_finance_audit_v1";
const audited = new Set<string>(FINANCE_AUDIT_TABLES);
export const isFinanceAuditTable = (table:string)=>audited.has(table);
type Payload = Record<string,any>;
const clean=(v:unknown)=>String(v??"").trim();
export const financeScope=(p:Payload)=>({accountId:clean(p.accountId),schoolId:clean(p.schoolId),branchId:clean(p.branchId)});
export const scopedFinance=(p:Payload)=>{const s=financeScope(p);return Boolean(s.accountId&&s.schoolId&&s.branchId);};
export const sameFinanceScope=(a:Payload,b:Payload)=>{const x=financeScope(a),y=financeScope(b);return x.accountId===y.accountId&&x.schoolId===y.schoolId&&x.branchId===y.branchId;};
const fields=new Set(["id","studentId","classId","organizationId","academicStructureId","academicPeriodId","invoiceId","invoiceNumber","receiptNumber","referenceNumber","feeStructureId","templateId","assignmentId","requirementId","reversalOfId","templateItemId","date","issueDate","dueDate","paidAt","issuedAt","receivedAt","status","active","isDeleted","amount","subtotal","discount","tax","total","amountPaid","balance","currencyCode","method","paymentMethod","quantity","unitAmount","required","title","name","source","expenseSourceType","revision","locked","receivedQuantity","requiredQuantity","auditReason"]);
function snapshot(p:Payload|undefined):Prisma.InputJsonObject|undefined{
  if(!p)return undefined;
  const out:Record<string,string|number|boolean|null|Prisma.InputJsonValue>={};
  for(const [k,v] of Object.entries(p))if(fields.has(k)&&(v===null||["string","number","boolean"].includes(typeof v)))out[k]=typeof v==="string"?v.slice(0,k==="auditReason"?300:200):typeof v==="number"&&!Number.isFinite(v)?null:v;
  // No payer details, banking/processor secrets, photos, or arbitrary metadata.
  if(Array.isArray(p.items))out.items=p.items.slice(0,100).map((v:unknown)=>v&&typeof v==="object"?snapshot(v as Payload)??{}:{});
  return out as Prisma.InputJsonObject;
}
export function financeAuditData(actor:AuthUser,table:string,id:string,before:Payload|undefined,after:Payload,source:string,deviceId?:string|null,beforeVersion?:number,afterVersion?:number,action?:string,deviceTime?:number,clientEvidence?:unknown):Prisma.AuditLogCreateManyInput|null{
  if(!isFinanceAuditTable(table)||!scopedFinance(after))return null;
  const scope=financeScope(after);
  const role=actor.activeRole||actor.role;
  return {...scope,moduleKey:FINANCE_AUDIT_MODULE,action:action||(!before?(after.isDeleted?"delete":"create"):after.isDeleted&&!before.isDeleted?"delete":before.isDeleted&&!after.isDeleted?"restore":"update"),entityType:table,entityId:id,
    actorUserId:actor.id,actorEmail:actor.email,actorRole:role,deviceId:deviceId||"server",before:snapshot(before),after:snapshot(after),
    metadata:{source,beforeVersion:beforeVersion??null,afterVersion:afterVersion??null,clientUpdatedAt:source==="sync"?validDeviceTime(deviceTime):null,...(source==="sync"?reportedLocalAudit(clientEvidence,actor.id):{})}};
}
export async function appendFinanceAudit(tx:Prisma.TransactionClient, data:ReturnType<typeof financeAuditData>){
  if(data)await tx.auditLog.create({data});
}
export async function serialFinance<T>(prisma:PrismaService,callback:(tx:Prisma.TransactionClient)=>Promise<T>):Promise<T>{
  for(let i=0;;i++){try{return await prisma.$transaction(callback,{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});}
    catch(e){if(i>=2||!["P2034","P2002"].includes((e as {code?:string})?.code??""))throw e;}}
}
const transport=new Set(["version","updatedAt","synced","syncError","cloudId","cloudRecordId","deviceId","updatedByDeviceId","createdByDeviceId","financeBaseVersion","tableName","auditClient"]);
function stable(value:any,root=false):any{
 if(Array.isArray(value))return value.map(v=>stable(v));
 if(value&&typeof value==="object")return Object.fromEntries(Object.keys(value).sort().filter(k=>!(root&&transport.has(k))&&value[k]!==undefined).map(k=>[k,stable(value[k])]));
 return value;
}
export const financeSameContent=(a:Payload,b:Payload)=>JSON.stringify(stable(a,true))===JSON.stringify(stable(b,true));
type Incoming={accountId:string;tableName:string;localId:string;cloudId?:string|null;deviceId?:string|null;version?:number;updatedAt?:number;isDeleted?:boolean;payload?:Payload;auditClient?:unknown;auditDeviceTime?:number};
export async function persistFinancePush(prisma:PrismaService,actor:AuthUser,r:Incoming){
  const version=Number(r.version),localId=clean(r.localId),deviceId=clean(r.deviceId)||"unknown";
  if(!localId||!Number.isSafeInteger(version)||version<1||version>2147483647||!Number.isSafeInteger(Number(r.updatedAt)))throw new BadRequestException("Invalid finance record revision.");
  const payload:Payload={...r.payload,accountId:r.accountId,id:localId,isDeleted:Boolean(r.isDeleted)};
  if(!scopedFinance(payload))throw new BadRequestException("Finance records require a school and branch.");
  if(r.payload?.id&&clean(r.payload.id)!==localId)throw new ForbiddenException("Finance record identity cannot change.");
  const base=payload.financeBaseVersion;delete payload.financeBaseVersion;
  if(base!==undefined&&(!Number.isSafeInteger(base)||base<0||base>=version))throw new BadRequestException("Invalid finance base revision.");
  return serialFinance(prisma,async tx=>{
    // Permanent identity is branch data's stable ID, not originating device.
    const matches=await tx.syncRecord.findMany({where:{accountId:r.accountId,tableName:r.tableName,localId},take:2});
    if(matches.length>1)throw new ConflictException("Duplicate server finance identities. Review reconciliation before editing.");
    const existing=matches[0];
    if(r.cloudId&&(!existing||![existing.id,existing.cloudId].includes(r.cloudId)))throw new ForbiddenException("Finance cloud identity does not match the local record.");
    if(existing){
      const old={...(existing.payload as Payload),accountId:existing.accountId,id:localId,isDeleted:existing.isDeleted};
      if(!sameFinanceScope(old,payload))throw new ForbiddenException("Finance record cannot move between school branches.");
      if(version===existing.version&&financeSameContent(old,payload))return {record:existing,conflicted:false,replayed:true};
      if(version<=existing.version||(base!==undefined&&base!==existing.version)){
        // Conflicting attempts are not written to the ledger. Retain a sanitized
        // history entry for investigation, without exposing rejected raw payloads.
        const event=financeAuditData(actor,r.tableName,localId,old,payload,"sync",deviceId,existing.version,version,"conflict",(r.auditDeviceTime??r.updatedAt),r.auditClient);
        // same pending retry should not generate unbounded audit rows
        const recent=await tx.auditLog.findFirst({where:{accountId:r.accountId,moduleKey:FINANCE_AUDIT_MODULE,entityType:r.tableName,entityId:localId,action:"conflict",deviceId,actorUserId:actor.id,createdAt:{gte:new Date(Date.now()-60000)}}});
        if(!recent)await appendFinanceAudit(tx,event);
        return {record:existing,conflicted:true,replayed:false};
      }
      const data={version,updatedAt:BigInt(Math.max(Date.now(),Number(existing.updatedAt)+1)),isDeleted:Boolean(r.isDeleted),deviceId,
        cloudId:existing.cloudId||existing.id,payload:{...payload,cloudId:existing.cloudId||existing.id}};
      const saved=await tx.syncRecord.update({where:{id:existing.id},data});
      await appendFinanceAudit(tx,financeAuditData(actor,r.tableName,localId,old,payload,"sync",deviceId,existing.version,version,undefined,(r.auditDeviceTime??r.updatedAt),r.auditClient));
      return {record:saved,conflicted:false,replayed:false};
    }
    if(base!==undefined&&base!==0)throw new ConflictException("Finance record is missing on the server. Review before creating a replacement.");
    const saved=await tx.syncRecord.create({data:{accountId:r.accountId,tableName:r.tableName,localId,deviceId,version,updatedAt:BigInt(Date.now()),isDeleted:Boolean(r.isDeleted),payload}});
    await appendFinanceAudit(tx,financeAuditData(actor,r.tableName,localId,undefined,payload,"sync",deviceId,undefined,version,undefined,(r.auditDeviceTime??r.updatedAt),r.auditClient));
    return {record:saved,conflicted:false,replayed:false};
  });
}
