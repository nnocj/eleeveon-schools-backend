import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import type { AuthUser } from "../common/auth-user";
import { cleanText, validateCertificateDesign } from "./certificate-design";

type Scope={accountId:string;schoolId:string;branchId:string};
type Recipient={type:"student"|"teacher"|"guest";id?:string;name?:string};
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const tokenPattern=/^[0-9a-f]{64}$/;
const recordObject=(value:unknown)=>value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:{};
const str=(value:unknown)=>typeof value==="string"?value.trim():"";
function validId(value:unknown){const id=str(value);if(!/^[A-Za-z0-9_-]{1,128}$/.test(id))throw new BadRequestException("Invalid scope or record ID.");return id;}
function validateDate(value:unknown){const date=str(value);if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(Date.parse(date))||new Date(date).toISOString().slice(0,10)!==date)throw new BadRequestException("Choose a valid certificate date.");return date;}
function safe<T>(fn:()=>T):T{try{return fn();}catch(e){throw new BadRequestException(e instanceof Error?e.message:"Invalid certificate details.");}}
export function certificateScope(actor:AuthUser,schoolId:unknown,branchId:unknown):Scope{
 const s={accountId:actor?.accountId,schoolId:validId(schoolId),branchId:validId(branchId)};
 if(!s.accountId||!actor.id)throw new ForbiddenException("Branch authorization required.");
 const check=(actor.memberships??[]).some(m=>m.role==="branch_admin"&&m.active!==false&&(!m.status||m.status==="active")&&m.accountId===s.accountId&&m.schoolId===s.schoolId&&m.branchId===s.branchId);
 if(!check)throw new ForbiddenException("Certificates are available to the authorized branch administrator.");
 return s;
}
const verificationUrl=(token:string)=>`${(process.env.IDENTITY_PUBLIC_BASE_URL||"https://schools.eleeveon.com").replace(/\/+$/,"")}/certificate/verify/${token}`;
const summarySelect={id:true,batchId:true,recipientName:true,recipientType:true,recipientId:true,admissionNumber:true,className:true,certificateNumber:true,status:true,issuedAt:true,revokedAt:true,publicToken:true,batch:{select:{award:true,awardDate:true,templateName:true,schoolName:true,branchName:true}}} as const;
function summary<T extends {publicToken:string}>(row:T){const {publicToken,...rest}=row;return {...rest,verificationUrl:verificationUrl(publicToken)};}
@Injectable()
export class CertificatesService{
 constructor(private readonly db:PrismaService){}
 private async registration(scope:Scope,tableName:string,id:string){
  const row=await this.db.syncRecord.findFirst({where:{accountId:scope.accountId,tableName,OR:[{localId:id},{cloudId:id}]},orderBy:[{updatedAt:"desc"},{version:"desc"}]});
  const data=recordObject(row?.payload);
  if(!row||row.isDeleted||data.isDeleted===true)throw new NotFoundException("School records must be synchronized before issuing a certificate.");
  if(tableName==="schools"&&str(data.id)!==scope.schoolId&&row.localId!==scope.schoolId||tableName==="branches"&&(str(data.schoolId)!==scope.schoolId||str(data.id)!==scope.branchId&&row.localId!==scope.branchId))throw new ForbiddenException("Invalid school or branch.");
  return data;
 }
 private async recipients(scope:Scope,input:Recipient[]){
  const results: {recipientType:string;recipientId:string|null;recipientName:string;admissionNumber:string|null;className:string|null}[]=[];
  const groups=[["student","students"],["teacher","teachers"]] as const;
  const records=new Map<string,Record<string,unknown>>();
  for(const [type,tableName] of groups){
   const ids=input.filter(r=>r.type===type).map(r=>r.id!);if(!ids.length)continue;
   const rows=await this.db.syncRecord.findMany({where:{accountId:scope.accountId,tableName,OR:[{localId:{in:ids}},{cloudId:{in:ids}}]},orderBy:[{updatedAt:"desc"},{version:"desc"}],select:{localId:true,cloudId:true,isDeleted:true,payload:true}});
   const seen=new Set<string>();const wanted=new Set(ids);
   for(const row of rows){for(const id of [row.localId,row.cloudId])if(id&&wanted.has(id)&&!seen.has(id)){seen.add(id);const p=recordObject(row.payload);if(!row.isDeleted&&p.isDeleted!==true&&str(p.schoolId)===scope.schoolId&&str(p.branchId)===scope.branchId)records.set(type+":"+id,p);}}
  }
  const classIds=[...new Set([...records.values()].map(p=>str(p.currentClassId||p.classId)).filter(Boolean))];
  const classNames=new Map<string,string>();
  if(classIds.length){const classes=await this.db.syncRecord.findMany({where:{accountId:scope.accountId,tableName:"classes",localId:{in:classIds}},orderBy:[{updatedAt:"desc"},{version:"desc"}],select:{localId:true,isDeleted:true,payload:true}});const seen=new Set<string>();for(const c of classes){if(!c.localId||seen.has(c.localId))continue;seen.add(c.localId);const p=recordObject(c.payload);if(!c.isDeleted&&p.isDeleted!==true&&str(p.schoolId)===scope.schoolId&&str(p.branchId)===scope.branchId)classNames.set(c.localId,str(p.name));}}
  for(const r of input){
   if(r.type==="guest"){results.push({recipientType:r.type,recipientId:null,recipientName:r.name!,admissionNumber:null,className:null});continue;}
   const p=records.get(r.type+":"+r.id);
   if(!p||!str(p.fullName||p.name))throw new BadRequestException("A selected recipient does not belong to this branch or has not synchronized yet. No certificates were issued.");
   results.push({recipientType:r.type,recipientId:r.id!,recipientName:safe(()=>cleanText(p.fullName||p.name,200,"recipient name")),admissionNumber:str(p.admissionNumber||p.staffNumber).slice(0,100)||null,className:classNames.get(str(p.currentClassId||p.classId))||null});
  }
  return results;
 }
 async templates(actor:AuthUser,schoolId:unknown,branchId:unknown){
  const where=certificateScope(actor,schoolId,branchId);
  return this.db.schoolCertificateTemplate.findMany({where,orderBy:{updatedAt:"desc"},take:100,select:{id:true,name:true,updatedAt:true}});
 }
 async template(actor:AuthUser,schoolId:unknown,branchId:unknown,id:unknown){
  const where=certificateScope(actor,schoolId,branchId);
  const row=await this.db.schoolCertificateTemplate.findFirst({where:{...where,id:validId(id)},select:{id:true,name:true,design:true,updatedAt:true}});
  if(!row)throw new NotFoundException("Certificate template not found.");return row;
 }
 async saveTemplate(actor:AuthUser,input:unknown){
  const p=recordObject(input),where=certificateScope(actor,p.schoolId,p.branchId),design=safe(()=>validateCertificateDesign(p.design,true));
  // Upsert only the scoped template; a collision outside this branch cannot overwrite anything.
  if(p.templateId){const id=validId(p.templateId);const updated=await this.db.schoolCertificateTemplate.updateMany({where:{...where,id},data:{name:design.name,design:design as unknown as Prisma.InputJsonValue}});if(updated.count!==1)throw new NotFoundException("Certificate template not found.");return {id,name:design.name};}
  if(await this.db.schoolCertificateTemplate.count({where})>=100)throw new BadRequestException("This branch has reached 100 published certificate templates.");
  const id=randomUUID();return this.db.schoolCertificateTemplate.create({data:{...where,id,name:design.name,design:design as unknown as Prisma.InputJsonValue,createdBy:actor.id},select:{id:true,name:true}});
 }
 async issue(actor:AuthUser,input:unknown){
  const p=recordObject(input),scope=certificateScope(actor,p.schoolId,p.branchId);
  const requestId=str(p.requestId);if(!UUID.test(requestId))throw new BadRequestException("Invalid issue request.");
  const design=safe(()=>validateCertificateDesign(p.design,true)),award=safe(()=>cleanText(p.award,600,"award or statement")),awardDate=validateDate(p.awardDate);
  if(!Array.isArray(p.recipients)||p.recipients.length<1||p.recipients.length>100)throw new BadRequestException("Select 1–100 recipients.");
  const seen=new Set<string>();
  const recipients=p.recipients.map(raw=>{const r=recordObject(raw);if(r.type!=="student"&&r.type!=="teacher"&&r.type!=="guest")throw new BadRequestException("Invalid recipient type.");const entry:Recipient=r.type==="guest"?{type:r.type,name:safe(()=>cleanText(r.name,200,"guest name"))}:{type:r.type,id:validId(r.id)};const key=entry.type+":"+(entry.id||entry.name?.toLowerCase());if(seen.has(key))throw new BadRequestException("Remove duplicate recipients.");seen.add(key);return entry;});
  const showNamePublicly=p.showNamePublicly===true;
  const requestHash=createHash("sha256").update(JSON.stringify({design,award,awardDate,recipients,showNamePublicly})).digest("hex");
  const requestWhere={accountId_schoolId_branchId_requestId:{...scope,requestId}};
  const existing=await this.db.schoolCertificateBatch.findUnique({where:requestWhere,select:{id:true,requestHash:true}});
  if(existing){if(existing.requestHash!==requestHash)throw new ConflictException("This issue request has already been used.");return this.batchResult(scope,existing.id);}
  const [school,branch,people]=await Promise.all([this.registration(scope,"schools",scope.schoolId),this.registration(scope,"branches",scope.branchId),this.recipients(scope,recipients)]);
  const schoolName=safe(()=>cleanText(school.name,200,"school name")),branchName=safe(()=>cleanText(branch.name,200,"branch name"));
  const now=new Date();
  try{
   const id=await this.db.$transaction(async tx=>{
    const batch=await tx.schoolCertificateBatch.create({data:{...scope,requestId,requestHash,design:design as unknown as Prisma.InputJsonValue,templateName:design.name,schoolName,branchName,award,awardDate,issuedBy:actor.id,issuedAt:now},select:{id:true}});
    await tx.schoolCertificate.createMany({data:people.map(person=>({...scope,...person,batchId:batch.id,issuedAt:now,certificateNumber:"EC-"+now.getUTCFullYear()+"-"+randomBytes(9).toString("hex").toUpperCase(),publicToken:randomBytes(32).toString("hex"),showNamePublicly}))});
    return batch.id;
   });return this.batchResult(scope,id);
  }catch(error){
   const duplicate=await this.db.schoolCertificateBatch.findUnique({where:requestWhere,select:{id:true,requestHash:true}});
   if(duplicate&&duplicate.requestHash===requestHash)return this.batchResult(scope,duplicate.id);
   throw error;
  }
 }
 private async batchResult(scope:Scope,id:string){
  const rows=await this.db.schoolCertificate.findMany({where:{...scope,batchId:id},select:summarySelect,orderBy:{recipientName:"asc"}});return {records:rows.map(summary)};
 }
 async lookup(actor:AuthUser,schoolId:unknown,branchId:unknown,id:unknown,token:unknown){
  const scope=certificateScope(actor,schoolId,branchId);
  const key=typeof token==="string"&&tokenPattern.test(token)?{publicToken:token}:typeof id==="string"&&UUID.test(id)?{id}:null;
  if(!key)throw new BadRequestException("Invalid certificate reference.");
  const row=await this.db.schoolCertificate.findFirst({where:{...scope,...key},select:{id:true,certificateNumber:true,recipientName:true,status:true,batch:{select:{award:true}}}});
  if(!row)throw new NotFoundException("Certificate not found in this branch.");
  return {kind:"certificate",id:row.id,name:row.recipientName,reference:row.certificateNumber,status:row.status,detail:row.batch.award};
 }
 async list(actor:AuthUser,schoolId:unknown,branchId:unknown,search:unknown,status:unknown,page:unknown){
  const scope=certificateScope(actor,schoolId,branchId),q=str(search).slice(0,180),n=Math.max(0,Math.min(10000,Math.trunc(Number(page)||0)));
  const where:Prisma.SchoolCertificateWhereInput={...scope,...(status==="active"||status==="revoked"?{status}:{}),...(q?{OR:[{recipientName:{contains:q,mode:"insensitive"}},{certificateNumber:{contains:q,mode:"insensitive"}},{batch:{award:{contains:q,mode:"insensitive"}}}]}:{})};
  const rows=await this.db.schoolCertificate.findMany({where,select:summarySelect,take:51,skip:n*50,orderBy:[{issuedAt:"desc"},{id:"desc"}]});
  return {records:rows.slice(0,50).map(summary),hasMore:rows.length>50};
 }
 async print(actor:AuthUser,input:unknown){
  const p=recordObject(input),scope=certificateScope(actor,p.schoolId,p.branchId);
  if(!Array.isArray(p.ids)||p.ids.length<1||p.ids.length>25||new Set(p.ids).size!==p.ids.length||p.ids.some(id=>typeof id!=="string"||!UUID.test(id)))throw new BadRequestException("Select 1–25 certificates to print.");
  const records=await this.db.schoolCertificate.findMany({where:{...scope,id:{in:p.ids},status:"active"},select:summarySelect});
  if(records.length!==p.ids.length)throw new BadRequestException("One or more certificates are unavailable or revoked.");
  const ids=[...new Set(records.map(r=>r.batchId))];if(ids.length>10)throw new BadRequestException("Select certificates from no more than ten issuance batches.");
  const batches=await this.db.schoolCertificateBatch.findMany({where:{...scope,id:{in:ids}},select:{id:true,design:true}});
  if(batches.length!==ids.length)throw new NotFoundException("Certificate design unavailable.");
  return {records:records.map(summary),designs:batches};
 }
 async revoke(actor:AuthUser,input:unknown){
  const p=recordObject(input),scope=certificateScope(actor,p.schoolId,p.branchId),id=validId(p.id),reason=safe(()=>cleanText(p.reason,300,"revocation reason"));
  const result=await this.db.schoolCertificate.updateMany({where:{...scope,id,status:"active"},data:{status:"revoked",revokedAt:new Date(),revokedBy:actor.id,revocationReason:reason}});if(result.count!==1)throw new NotFoundException("Active certificate not found.");
  return {status:"revoked"};
 }
 async verify(token:string){
  if(!tokenPattern.test(token||""))return {valid:false,status:"invalid"};
  const r=await this.db.schoolCertificate.findUnique({where:{publicToken:token},select:{status:true,certificateNumber:true,recipientName:true,showNamePublicly:true,issuedAt:true,batch:{select:{schoolName:true,branchName:true,award:true,awardDate:true}}}});
  if(!r)return {valid:false,status:"invalid"};
  if(r.status!=="active")return {valid:false,status:"revoked"};
  const name=r.showNamePublicly?r.recipientName:r.recipientName.split(/\s+/).map(w=>Array.from(w)[0]+".").join(" ");
  return {valid:true,status:"active",certificateNumber:r.certificateNumber,recipientName:name,nameHidden:!r.showNamePublicly,schoolName:r.batch.schoolName,branchName:r.batch.branchName,award:r.batch.award,awardDate:r.batch.awardDate,issuedAt:r.issuedAt};
 }
}
