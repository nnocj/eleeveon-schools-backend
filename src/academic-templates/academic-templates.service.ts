import {QUESTION_LAYOUT_KIND,validateQuestionLayoutDesign} from "../sync/documents/question-layout";
import {BadRequestException,ForbiddenException,Injectable,NotFoundException} from "@nestjs/common";
import {Prisma} from "@prisma/client";
import {PrismaService} from "../prisma/prisma.service";
import type {AuthUser} from "../common/auth-user";
import {EXAM_DESIGN_KIND,validateExamDesign} from "../sync/documents/exam-publication-design";
import {isAcademicKind,validateAcademicDesign} from "./academic-design";
function id(value:unknown){if(typeof value!=="string"||!value.trim()||value.length>128||!/^[-\w]+$/.test(value))throw new BadRequestException("Invalid template scope.");return value;}
function object(v:unknown){return v&&typeof v==="object"&&!Array.isArray(v)?v as Record<string,unknown>:{};}
export function academicTemplateScope(actor:AuthUser,schoolId:unknown,branchId:unknown,write=false){
 const scope={accountId:actor?.accountId,schoolId:id(schoolId),branchId:id(branchId)};
 if(!actor?.id||!scope.accountId||!actor.memberships?.some(m=>m.active!==false&&(!m.status||m.status==="active")&&m.accountId===scope.accountId&&m.schoolId===scope.schoolId&&m.branchId===scope.branchId&&(m.role==="branch_admin"||!write&&m.role==="teacher")))throw new ForbiddenException("An authorized branch membership is required.");
 return scope;
}
const meta={id:true,name:true,kind:true,updatedAt:true} as const;
@Injectable()
export class AcademicTemplatesService{
 constructor(private readonly db:PrismaService){}
 async list(actor:AuthUser,schoolId:unknown,branchId:unknown,kind:unknown){
  const scope=academicTemplateScope(actor,schoolId,branchId);
  if(!isAcademicKind(kind)&&kind!==EXAM_DESIGN_KIND&&kind!==QUESTION_LAYOUT_KIND)throw new BadRequestException("Choose an academic document type.");
  return this.db.schoolAcademicTemplate.findMany({where:{...scope,kind,archived:false},select:meta,take:100,orderBy:{updatedAt:"desc"}});
 }
 async get(actor:AuthUser,schoolId:unknown,branchId:unknown,templateId:unknown){
  const scope=academicTemplateScope(actor,schoolId,branchId);
  const row=await this.db.schoolAcademicTemplate.findFirst({where:{...scope,id:id(templateId),archived:false},select:{...meta,design:true}});
  if(!row)throw new NotFoundException("Published template not found.");
  return row;
 }
 async publish(actor:AuthUser,input:unknown){
  const p=object(input),scope=academicTemplateScope(actor,p.schoolId,p.branchId,true);
  let design;try{design=object(p.design).kind===EXAM_DESIGN_KIND?validateExamDesign(p.design,true):object(p.design).kind===QUESTION_LAYOUT_KIND?validateQuestionLayoutDesign(p.design):validateAcademicDesign(p.design,true);}catch(e){throw new BadRequestException(e instanceof Error?e.message:"Invalid template.");}
  const where={accountId_schoolId_branchId_designId:{...scope,designId:design.id}};
  const prior=await this.db.schoolAcademicTemplate.findUnique({where,select:{id:true,kind:true}});
  if(prior&&prior.kind!==design.kind)throw new BadRequestException("Duplicate the design before changing its document type.");
  if(!prior&&await this.db.schoolAcademicTemplate.count({where:{...scope,kind:design.kind,archived:false}})>=100)throw new BadRequestException("Archive a template before publishing another.");
  const data={name:design.name,design:design as unknown as Prisma.InputJsonValue,archived:false};
  return this.db.schoolAcademicTemplate.upsert({where,create:{...scope,...data,designId:design.id,kind:design.kind,createdBy:actor.id},update:data,select:meta});
 }
 async assignments(actor:AuthUser,schoolId:unknown,branchId:unknown,kind:unknown){
  const scope=academicTemplateScope(actor,schoolId,branchId);
  if(!isAcademicKind(kind))throw new BadRequestException("Choose an academic document type.");
  const rows=await this.db.schoolAcademicTemplateAssignment.findMany({where:{...scope,kind},select:{classId:true,templateId:true},orderBy:{classId:"asc"},take:501});
  if(rows.length>500)throw new BadRequestException("Too many template assignments.");
  const templates=rows.length?await this.db.schoolAcademicTemplate.findMany({where:{...scope,kind,archived:false,id:{in:[...new Set(rows.map(r=>r.templateId))]}},select:meta}):[];
  const byId=new Map(templates.map(t=>[t.id,t]));
  return rows.flatMap(r=>{const template=byId.get(r.templateId);return template?[{...r,template}]:[];});
 }
 async assign(actor:AuthUser,input:unknown){
  const p=object(input),scope=academicTemplateScope(actor,p.schoolId,p.branchId,true);
  const kind=p.kind;if(!isAcademicKind(kind)||!Array.isArray(p.classIds)||!p.classIds.length||p.classIds.length>100)throw new BadRequestException("Choose a document type and up to 100 classes.");
  const classIds=[...new Set(p.classIds.map(id))],templateId=p.templateId===null?null:id(p.templateId);
  if(templateId&&!await this.db.schoolAcademicTemplate.findFirst({where:{...scope,kind,id:templateId,archived:false},select:{id:true}}))throw new NotFoundException("Published design not found in this branch.");
  const candidates=await this.db.syncRecord.findMany({where:{accountId:scope.accountId,tableName:"classes",localId:{in:classIds}},select:{localId:true,isDeleted:true,payload:true},orderBy:[{updatedAt:"desc"},{version:"desc"}]});
  const seen=new Set<string>(),authorized=new Set<string>();
  for(const c of candidates){if(!c.localId||seen.has(c.localId))continue;seen.add(c.localId);const row=object(c.payload);if(!c.isDeleted&&row.isDeleted!==true&&String(row.schoolId)===scope.schoolId&&String(row.branchId)===scope.branchId)authorized.add(c.localId);}
  if(classIds.some(c=>!authorized.has(c)))throw new BadRequestException("Sync selected classes first; every class must belong to this branch.");
  if(templateId===null){await this.db.schoolAcademicTemplateAssignment.deleteMany({where:{...scope,kind,classId:{in:classIds}}});}
  else{await this.db.$transaction(classIds.map(classId=>this.db.schoolAcademicTemplateAssignment.upsert({where:{accountId_schoolId_branchId_classId_kind:{...scope,classId,kind}},create:{...scope,classId,kind,templateId},update:{templateId}})));}
  return this.assignments(actor,scope.schoolId,scope.branchId,kind);
 }
 async archive(actor:AuthUser,input:unknown){
  const p=object(input),scope=academicTemplateScope(actor,p.schoolId,p.branchId,true);
  const result=await this.db.schoolAcademicTemplate.updateMany({where:{...scope,id:id(p.id),archived:false},data:{archived:true}});
  if(result.count!==1)throw new NotFoundException("Published template not found.");
  return {archived:true};
 }
}
