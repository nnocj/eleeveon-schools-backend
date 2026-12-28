import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Header, Optional, Param, Patch, Post, Query, Req, ServiceUnavailableException, UploadedFile, UseGuards, UseInterceptors } from "@nestjs/common";
import { Prisma, type PlatformOperationsRecord } from "@prisma/client";
import { JwtAuthGuard, AllowRestrictedPlatform } from "../auth/jwt-auth.guard";
import { PrismaService } from "../prisma/prisma.service";
import { isRestrictedPlatformRole, actorHasRestrictedPlatformRole, RESTRICTED_PLATFORM_ROLES } from "../common/roles";
import { RealtimeEventsService } from "../realtime/realtime-events.service";
import * as bcrypt from "bcryptjs";
import {randomUUID,createHash} from "node:crypto";
import { FileInterceptor } from "@nestjs/platform-express";
import { memoryStorage } from "multer";
import { SupportStorageService, type SupportAttachment, type SupportFile } from "../support/support-storage.service";
import { hubActivityQuery } from "./hub-activity";
import type { AuthUser } from "../common/auth-user";
import { FINANCIAL_METRICS,KINDS,metricActual,validateData,validDate, type Kind,type OpsData,type OpsRecord,type Scope,roleCanReadKind,roleCanWriteKind,roleCanMetric,roleCanTask,isRestrictedOperations,workspaceForRole } from "./operations-core";

import {readinessCatalog,readinessChecks,capacityCheck,WORKSPACE_LIMIT,type ReadinessCapacity} from "./platform-readiness";
import {REVIEW_KIND,REVIEW_PERIODS,reviewSource,checkReviewGoal,makeReview,toReview,type ReviewData} from "./kpi-review";

const configuredHubBytes=Number(process.env.SUPPORT_MAX_FILE_SIZE_BYTES||15*1024*1024);
const hubMaxBytes=Number.isFinite(configuredHubBytes)&&configuredHubBytes>0?Math.min(configuredHubBytes,50*1024*1024):15*1024*1024;
const management=new Set<Kind>(["department","team","member","goal"]);
const platformRoles=["developer","platform_team",...RESTRICTED_PLATFORM_ROLES];
const safeUser={id:true,fullName:true,email:true,role:true,active:true} as const;
function validPassword(v:unknown):v is string{return typeof v==="string"&&v.length>=12&&Buffer.byteLength(v,"utf8")<=72;}
const schoolLinked=new Set<Kind>(["encounter","proposal","onboarding","training","support"]);
const isId=(v:unknown):v is string=>typeof v==="string"&&/^[A-Za-z0-9_-]{1,100}$/.test(v);
function id(v:unknown){if(v===null||v===undefined||v==="")return null;if(!isId(v))throw new BadRequestException("Invalid record reference.");return v;}
function kindOf(v:unknown):Kind{if(!KINDS.includes(v as Kind))throw new BadRequestException("Unknown record type.");return v as Kind;}
function plain(r:PlatformOperationsRecord):OpsRecord{return {...r,kind:r.kind as Kind,data:r.data as OpsData,createdAt:r.createdAt.toISOString(),updatedAt:r.updatedAt.toISOString()};}
function projectForScope(scope:Scope,r:PlatformOperationsRecord,visible:PlatformOperationsRecord[]=[]):OpsRecord{
 const item=plain(r);
 if(item.kind==="support"){const {hubConversationId,...data}=item.data;item.data=data;}
 if(isRestrictedOperations(scope.role)&&item.kind==="school"){
  const {linkedAccountId,supportTeamId,...data}=item.data;
  if(scope.role==="customer_service"){
   delete data.notes;
   if(typeof supportTeamId==="string"&&scope.teamIds.includes(supportTeamId)){
    item.teamId=supportTeamId;item.departmentId=visible.find(t=>t.kind==="team"&&t.id===supportTeamId)?.departmentId||null;item.assigneeId=null;item.ownerUserId="";
   }
  }
  item.data=data;
 }
 return item;
}
function scopeWhere(s:Scope):Prisma.PlatformOperationsRecordWhereInput{
 const base={accountId:s.accountId,isDeleted:false,kind:{notIn:[REVIEW_KIND]}};
 if(s.role==="developer")return base;
 if(isRestrictedOperations(s.role))return {...base,OR:[
   {kind:"team",id:{in:s.teamIds}},
   {kind:"department",id:{in:s.departmentIds}},
   ...(s.role==="customer_service"?[{kind:"school",OR:s.teamIds.map(teamId=>({data:{path:["supportTeamId"],equals:teamId}}))}]:[]),
   {teamId:{in:s.teamIds},kind:{in:KINDS.filter(k=>roleCanReadKind(s.role,k)&&!["department","team","goal","task"].includes(k))}},
   {kind:"task",teamId:{in:s.teamIds},OR:["follow-up","appointment","internal task","onboarding","support"].filter(t=>roleCanTask(s.role,t)).map(type=>({data:{path:["type"],equals:type}}))},
   {kind:"goal",teamId:{in:s.teamIds},
    AND:[{OR:["prospects","visits","schools contacted","demonstrations","follow-ups completed","tasks completed","support resolved","onboarding completed","training completed","marketing expense GHS","manual sum","manual ratio"].filter(m=>roleCanMetric(s.role,m)).map(metric=>({data:{path:["metric"],equals:metric}}))},...(s.role==="marketing_manager"?[]:[{OR:[{assigneeId:null},{assigneeId:s.userId}]}])]},
 ]};
 return {...base,OR:[
   {ownerUserId:s.userId,teamId:null,kind:{notIn:["goal","member","department","team"]}},
   {assigneeId:s.userId,teamId:null,kind:{notIn:["member","department","team"]}},
   {teamId:{in:s.teamIds},kind:{notIn:["goal"]}},
   {kind:"goal",teamId:{in:s.teamIds},OR:[{assigneeId:null},{assigneeId:s.userId}]},
   {kind:"team",id:{in:s.teamIds}},
   {kind:"department",id:{in:s.departmentIds}},
 ]};
}
function writable(s:Scope,r:PlatformOperationsRecord){return s.role==="developer"||(roleCanWriteKind(s.role,r.kind as Kind)&&(s.role==="marketing_manager"&&!!r.teamId&&s.teamIds.includes(r.teamId)||r.ownerUserId===s.userId||r.assigneeId===s.userId));}
function canFinancial(s:Scope,kind:Kind,data:OpsData){return kind!=="goal"||roleCanMetric(s.role,data.metric);}
@UseGuards(JwtAuthGuard)
@AllowRestrictedPlatform()
@Controller("platform-operations")
export class PlatformOperationsController{
 constructor(private readonly prisma:PrismaService,@Optional() private readonly realtime?:RealtimeEventsService,@Optional() private readonly storage?:SupportStorageService){}
 private async scope(actor:AuthUser,tx:Prisma.TransactionClient=this.prisma):Promise<Scope>{
  const accountId=process.env.ELEEVEON_PLATFORM_ACCOUNT_ID?.trim(),role=actor.activeRole||actor.role;
  if(!accountId||actor.accountId!==accountId||!actor.id||!platformRoles.includes(role))throw new ForbiddenException("An authorized Eleeveon platform account is required.");
  if(actorHasRestrictedPlatformRole(actor) && (!isRestrictedPlatformRole(role)||actor.role!==role||actor.memberships?.some(m=>m.role!==role)))throw new ForbiddenException("Restricted identities may only use their own dedicated role.");
  const member=await tx.userMembership.findFirst({where:{accountId,userId:actor.id,role,active:true,status:"active",schoolId:null,branchId:null,endedAt:null,suspendedAt:null,user:{active:true,accountId,...(isRestrictedPlatformRole(role)?{role}: {})},account:{status:"active"},...(actor.activeMembershipId?{id:actor.activeMembershipId}:{})},select:{id:true}});
  if(!member)throw new ForbiddenException("Platform membership is not active.");
  const links=role==="developer"?[]:await tx.platformOperationsRecord.findMany({where:{accountId,kind:"member",isDeleted:false,data:{path:["userId"],equals:actor.id}},select:{teamId:true,departmentId:true}});
  const teamIds=[...new Set(links.flatMap(x=>x.teamId?[x.teamId]:[]))];
  if(isRestrictedPlatformRole(role)){
   const allowed=await tx.platformOperationsRecord.findMany({where:{accountId,kind:"team",id:{in:teamIds},isDeleted:false,data:{path:["workspace"],equals:workspaceForRole(role)!}},select:{id:true,departmentId:true}});
   return {accountId,userId:actor.id,role,teamIds:allowed.map(x=>x.id),departmentIds:[...new Set(allowed.flatMap(x=>x.departmentId?[x.departmentId]:[]))]};
  }
  return {accountId,userId:actor.id,role:role as Scope["role"],teamIds,departmentIds:[...new Set(links.flatMap(x=>x.departmentId?[x.departmentId]:[]))]};
 }
 // Developer-only, on-demand diagnostics; scope() does not read the new tables for developer.
 @Get("readiness")
 async readiness(@Req() req:{user:AuthUser}){
  const s=await this.scope(req.user);
  if(s.role!=="developer")throw new ForbiddenException("Release readiness is developer-only.");
  try{
   const checks=readinessChecks(await readinessCatalog(this.prisma));
   let capacity:ReadinessCapacity|null=null;
   if(checks.every(c=>c.status!=="blocked")){
    const [groups,auditRows]=await Promise.all([
     this.prisma.platformOperationsRecord.groupBy({by:["kind","isDeleted"],where:{accountId:s.accountId},_count:{_all:true}}),
     this.prisma.platformOperationsAudit.count({where:{accountId:s.accountId}})
    ]);
    capacity={active:0,archived:0,reviews:0,auditRows,limit:WORKSPACE_LIMIT};
    for(const g of groups){if(g.isDeleted)capacity.archived+=g._count._all;else if(g.kind===REVIEW_KIND)capacity.reviews+=g._count._all;else capacity.active+=g._count._all;}
    checks.push(capacityCheck(capacity));
   }
   return {checks,capacity,ready:checks.every(c=>c.status!=="blocked"),asOf:new Date().toISOString()};
  }catch{throw new ServiceUnavailableException("Unable to inspect the Phase 16 database. Check the backend database connection and database role.");}
 }
 // Data is scoped before projection; no customer school ledger or sync access.
 @Get("snapshot")
 async snapshot(@Req() req:{user:AuthUser}){
  const scope=await this.scope(req.user);const where=scopeWhere(scope);
  const records=await this.prisma.platformOperationsRecord.findMany({where,orderBy:[{updatedAt:"desc"},{id:"desc"}],take:WORKSPACE_LIMIT+1});
  if(records.length>WORKSPACE_LIMIT)throw new BadRequestException("This operations workspace exceeds 5,000 retained records. Narrower server-side views are required before loading it.");
  const visible=records.filter(r=>canFinancial(scope,r.kind as Kind,r.data as OpsData));
  const staffIds=scope.role==="developer"?undefined:isRestrictedOperations(scope.role)?[...new Set([scope.userId,...visible.filter(r=>r.kind==="member").map(r=>String((r.data as OpsData).userId||""))])]:[...new Set([scope.userId,...visible.flatMap(r=>[r.assigneeId,r.ownerUserId,r.kind==="member"?String((r.data as OpsData).userId||""):null]).filter(Boolean) as string[]])];
  const staff=await this.prisma.appUser.findMany({where:{accountId:scope.accountId,active:true,...(staffIds?{id:{in:staffIds}}:{}),memberships:{some:{accountId:scope.accountId,active:true,status:"active",role:{in:platformRoles},schoolId:null,branchId:null}}},select:{id:true,fullName:true,email:true,role:true},orderBy:{fullName:"asc"}});
  return {scope,records:visible.map(r=>projectForScope(scope,r,visible)),staff:staff.map(u=>scope.role==="developer"?u:{...u,email:""}),asOf:new Date().toISOString()};
 }
 private async checkRef(tx:Prisma.TransactionClient,s:Scope,recordId:string|null,kind:Kind){
  if(!recordId)return null;
  const row=await tx.platformOperationsRecord.findFirst({where:{AND:[scopeWhere(s),{id:recordId,kind}]}});
  if(!row)throw new BadRequestException("Referenced "+kind+" is not available in this workspace.");
  return row;
 }
 private async prepare(tx:Prisma.TransactionClient,s:Scope,k:Kind,body:Record<string,unknown>,existing?:PlatformOperationsRecord){
  let data:OpsData;try{data=validateData(k,body.data);}catch(e){throw new BadRequestException(e instanceof Error?e.message:"Invalid data.");}
  if(!roleCanWriteKind(s.role,k))throw new ForbiddenException("This role cannot change this record type.");
  if(k==="goal"&&!roleCanMetric(s.role,data.metric)||k==="task"&&!roleCanTask(s.role,data.type))throw new ForbiddenException("This activity is outside the permitted work area.");
  let departmentId=id(body.departmentId),teamId=id(body.teamId),assigneeId=id(body.assigneeId),schoolRecordId=id(body.schoolRecordId);
  const hubLink=k==="support"?(existing?.data as OpsData|undefined)?.hubConversationId:undefined;
  if(hubLink){
   if(s.role==="developer"&&(existing!.teamId!==teamId||existing!.assigneeId!==assigneeId||existing!.schoolRecordId!==schoolRecordId))throw new BadRequestException("Reassign linked conversations from Hub cases.");
   data.hubConversationId=hubLink;
  }
  // Team and user assignments, and customer-account links, are administrator-managed.
  if(s.role!=="developer"){
   if(existing){departmentId=existing.departmentId;teamId=existing.teamId;schoolRecordId=existing.schoolRecordId;if(s.role!=="marketing_manager")assigneeId=existing.assigneeId;}
   else {if(teamId&&!s.teamIds.includes(teamId))throw new ForbiddenException("You are not a member of this team.");departmentId=null;if(s.role!=="marketing_manager")assigneeId=s.userId;}
   if(k==="school"){const prior=existing?.data as OpsData|undefined;delete data.linkedAccountId;delete data.supportTeamId;if(prior?.linkedAccountId)data.linkedAccountId=prior.linkedAccountId;if(prior?.supportTeamId)data.supportTeamId=prior.supportTeamId;}
  }
  if(isRestrictedOperations(s.role)&&(!teamId||!s.teamIds.includes(teamId)))throw new ForbiddenException("Choose one of your assigned teams.");
  const team=await this.checkRef(tx,s,teamId,"team");
  if(team){departmentId=team.departmentId;}
  if(k==="team"){if(existing){
    const old=(existing.data as OpsData).workspace||"general",next=data.workspace||"general";
    if(old!==next&&old!=="general"&&await tx.platformOperationsRecord.findFirst({where:{accountId:s.accountId,isDeleted:false,OR:[{teamId:existing.id},{kind:"school",data:{path:["supportTeamId"],equals:existing.id}}]},select:{id:true}}))throw new ConflictException("Create a new team for another work area; this team has retained work.");
   }if(!departmentId)throw new BadRequestException("Select a department.");teamId=null;assigneeId=null;schoolRecordId=null;}
  if(k==="department"){departmentId=null;teamId=null;assigneeId=null;schoolRecordId=null;}
  if(departmentId)await this.checkRef(tx,s,departmentId,"department");
  if(assigneeId){
   const u=await tx.appUser.findFirst({where:{id:assigneeId,accountId:s.accountId,active:true,memberships:{some:{accountId:s.accountId,role:{in:platformRoles},active:true,status:"active",schoolId:null,branchId:null}}},select:{id:true}});
   if(!u)throw new BadRequestException("Select an active platform team member.");
   if(teamId&&k!=="member"){
    const member=await tx.platformOperationsRecord.findFirst({where:{accountId:s.accountId,kind:"member",teamId,isDeleted:false,data:{path:["userId"],equals:assigneeId}},select:{id:true}});
    // Developer is permitted to record their own work in any team.
    if(!member&&assigneeId!==s.userId)throw new BadRequestException("The assigned person is not in this team.");
   }
  }
  if(k==="member"){
   const userId=id(data.userId);if(!teamId||!userId)throw new BadRequestException("Select a team and member.");
   const u=await tx.appUser.findFirst({where:{id:userId,accountId:s.accountId,active:true,memberships:{some:{accountId:s.accountId,role:{in:platformRoles},active:true,status:"active",schoolId:null,branchId:null}}},select:{id:true,role:true}});
   if(!u)throw new BadRequestException("The user is not an active platform member.");
   if(isRestrictedPlatformRole(u.role)&&(!team||workspaceForRole(u.role)!==(team.data as OpsData).workspace))throw new BadRequestException("The staff role must match the team work area.");
   const same=await tx.platformOperationsRecord.findFirst({where:{accountId:s.accountId,kind:"member",teamId,isDeleted:false,NOT:existing?{id:existing.id}:undefined,data:{path:["userId"],equals:userId}}});
   if(same)throw new ConflictException("This member is already assigned to the team.");
   assigneeId=userId;schoolRecordId=null;
  }
  if(k==="school"){
   schoolRecordId=null;
   if(data.supportTeamId){const supportId=id(data.supportTeamId);const support=await tx.platformOperationsRecord.findFirst({where:{id:supportId!,accountId:s.accountId,kind:"team",isDeleted:false,data:{path:["workspace"],equals:"customer"}},select:{id:true}});if(!support)throw new BadRequestException("Choose an active customer service team.");}
  }
  if(schoolRecordId){
   const school=await this.checkRef(tx,s,schoolRecordId,"school");
   if(isRestrictedOperations(s.role)&&school?.teamId!==teamId&&!(s.role==="customer_service"&&(school?.data as OpsData|undefined)?.supportTeamId===teamId))throw new BadRequestException("Choose the school and team from the same work area.");
  }
  if(schoolLinked.has(k)&&!schoolRecordId)throw new BadRequestException("Select the school for this record.");
  if(k==="school"&&data.linkedAccountId){
   const linked=id(data.linkedAccountId);
   if(!linked||linked===s.accountId||!await tx.account.findFirst({where:{id:linked},select:{id:true}}))throw new BadRequestException("Select a valid customer account ID.");
   const dup=await tx.platformOperationsRecord.findFirst({where:{accountId:s.accountId,kind:"school",isDeleted:false,NOT:existing?{id:existing.id}:undefined,data:{path:["linkedAccountId"],equals:linked}}});
   if(dup)throw new ConflictException("This customer account is already linked to another school record.");
  }
  if(k==="goal"){
   if(!canFinancial(s,k,data))throw new ForbiddenException("Billing KPIs are developer-only.");
   if(FINANCIAL_METRICS.includes(data.metric as typeof FINANCIAL_METRICS[number])&&(teamId||departmentId||assigneeId))throw new BadRequestException("Verified billing targets are organisation-wide in this release.");
   if(data.parentGoalId){
    const parent=await this.checkRef(tx,s,id(data.parentGoalId),"goal");const p=parent?.data as OpsData|undefined;
    if(!parent||parent.id===existing?.id||!p||p.metric!==data.metric||p.metricKey!==data.metricKey||String(data.start)<String(p.start)||String(data.end)>String(p.end)||parent.departmentId&&departmentId!==parent.departmentId||parent.teamId&&teamId!==parent.teamId||parent.assigneeId&&assigneeId!==parent.assigneeId)throw new BadRequestException("Parent goal must enclose this goal’s scope, metric and period.");
    let ancestor=parent;const seen=new Set([existing?.id]);while(ancestor){if(seen.has(ancestor.id))throw new BadRequestException("Goal hierarchy cannot contain cycles.");seen.add(ancestor.id);const next=id((ancestor.data as OpsData).parentGoalId);if(!next)break;const row=await this.checkRef(tx,s,next,"goal");if(!row)break;ancestor=row;}
   }
  }
  // Never silently move previous activity between departments/teams/assignees.
  if(existing&&["encounter","actual","expense","report"].includes(k)&&(existing.teamId!==teamId||existing.departmentId!==departmentId||existing.assigneeId!==assigneeId))throw new BadRequestException("Recorded activity attribution is fixed. Create a correction in the appropriate workspace.");
  return {departmentId,teamId,assigneeId,schoolRecordId,data};
 }
 @Post("records")
 async create(@Req() req:{user:AuthUser},@Body() body:Record<string,unknown>){
  const s=await this.scope(req.user),k=kindOf(body.kind),recordId=id(body.id);
  if(!recordId)throw new BadRequestException("A stable record ID is required.");
  return this.prisma.$transaction(async tx=>{
   const existing=await tx.platformOperationsRecord.findFirst({where:{id:recordId,accountId:s.accountId}});
   if(existing)throw new ConflictException("This record ID already exists. Reload the workspace before retrying.");
   const v=await this.prepare(tx,s,k,body);
   const r=await tx.platformOperationsRecord.create({data:{id:recordId,accountId:s.accountId,kind:k,ownerUserId:s.userId,...v,data:v.data as Prisma.InputJsonObject}});
   await tx.platformOperationsAudit.create({data:{accountId:s.accountId,recordId:r.id,kind:k,actorUserId:s.userId,action:"create",version:r.version,teamId:r.teamId}});
   return projectForScope(s,r);
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
 }
 @Patch("records/:recordId")
 async update(@Req() req:{user:AuthUser},@Param("recordId") recordId:string,@Body() body:Record<string,unknown>){
  const s=await this.scope(req.user);if(!isId(recordId)||typeof body.version!=="number"||!Number.isSafeInteger(body.version)||body.version<1)throw new BadRequestException("A valid record revision is required.");
  return this.prisma.$transaction(async tx=>{
   const before=await tx.platformOperationsRecord.findFirst({where:{AND:[scopeWhere(s),{id:recordId}]}});
   if(!before||!writable(s,before))throw new ForbiddenException("This record is not editable in your workspace.");
   if(before.version!==body.version)throw new ConflictException("This record changed. Reload before editing.");
   if(before.kind===REVIEW_KIND)throw new ForbiddenException("Confirmed reviews are immutable.");
   const k=kindOf(before.kind);
   let changes:Prisma.PlatformOperationsRecordUpdateManyMutationInput;
   if(body.archive===true){
    if(k==="support"&&(before.data as OpsData).hubConversationId&&s.role!=="developer")throw new ForbiddenException("Only the developer can archive a linked Hub case.");
    // Keep linked records consistent: archive the relationship rather than severing a referenced record.
    if(["department","team","school","goal"].includes(k)){
     const linked=await tx.platformOperationsRecord.findFirst({where:{accountId:s.accountId,isDeleted:false,OR:[{departmentId:before.id},{teamId:before.id},{schoolRecordId:before.id},{kind:"school",data:{path:["supportTeamId"],equals:before.id}},{kind:"goal",data:{path:["parentGoalId"],equals:before.id}}]},select:{id:true}});
     if(linked)throw new ConflictException("This record has linked records. Retain it or archive the linked records first.");
    }
    changes={isDeleted:true};
   }else{
    const v=await this.prepare(tx,s,k,body,before);changes={...v,data:v.data as Prisma.InputJsonObject};
   }
   const result=await tx.platformOperationsRecord.updateMany({where:{accountId:s.accountId,id:recordId,version:before.version,isDeleted:false},data:{...changes,version:{increment:1}}});
   if(result.count!==1)throw new ConflictException("This record changed. Reload before editing.");
   const r=await tx.platformOperationsRecord.findUniqueOrThrow({where:{id:recordId}});
   await tx.platformOperationsAudit.create({data:{accountId:s.accountId,recordId:r.id,kind:k,actorUserId:s.userId,action:r.isDeleted?"archive":"update",version:r.version,teamId:r.teamId}});
   return projectForScope(s,r);
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
 }
 // Hub access is deliberately separate from the legacy SupportService platform-wide role.
 // The link is server-owned JSON on the existing operations record, not a second message store.
 private async hubScope(actor:AuthUser,tx:Prisma.TransactionClient,developerOnly=false){
  const s=await this.scope(actor,tx);
  if(s.role!=="developer"&&(developerOnly||s.role!=="customer_service"))throw new ForbiddenException("Hub case access is not available in this role.");
  return s;
 }
 private hubMetadata(value:unknown):Record<string,unknown>{return value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:{};}
 private hubPlain(value:unknown){return typeof value==="string"&&!value.startsWith("ELEEVEON_E2EE_V1:");}
 private async hubSchool(tx:Prisma.TransactionClient,s:Scope,schoolId:string){
  const school=await tx.platformOperationsRecord.findFirst({where:{id:schoolId,accountId:s.accountId,kind:"school",isDeleted:false}});
  const data=this.hubMetadata(school?.data);
  if(!school||!isId(data.linkedAccountId)||data.linkedAccountId===s.accountId||!isId(data.supportTeamId))throw new ForbiddenException("Link a customer account and customer service team to the school first.");
  const team=await tx.platformOperationsRecord.findFirst({where:{id:data.supportTeamId,accountId:s.accountId,kind:"team",isDeleted:false,data:{path:["workspace"],equals:"customer"}}});
  if(!team||(s.role!=="developer"&&!s.teamIds.includes(team.id)))throw new ForbiddenException("Customer service team access is not available.");
  return {school,team,customerAccountId:data.linkedAccountId};
 }
 private async hubConversation(tx:Prisma.TransactionClient,customerAccountId:string,conversationId:string,userId:string){
  const conversation=await tx.platformFeedback.findFirst({where:{id:conversationId,accountId:customerAccountId}});
  const meta=this.hubMetadata(conversation?.metadata);
  const pref=this.hubMetadata(this.hubMetadata(meta.supportChatPreferences)[userId]);
  if(!conversation||!["eleeveon_center","platform_outreach"].includes(String(meta.origin))||meta.e2ee!==false||!this.hubPlain(conversation.description)||pref.hiddenAt)throw new ForbiddenException("This Hub conversation is not available.");
  return {conversation,meta,pref};
 }
 private async hubCase(tx:Prisma.TransactionClient,s:Scope,caseId:string){
  const row=await tx.platformOperationsRecord.findFirst({where:{id:caseId,accountId:s.accountId,kind:"support",isDeleted:false,...(s.role==="developer"?{}:{assigneeId:s.userId,teamId:{in:s.teamIds}})}});
  const link=this.hubMetadata(row?.data).hubConversationId;
  if(!row||!isId(link)||!row.schoolRecordId)throw new ForbiddenException("This Hub case is not assigned to you.");
  const school=await this.hubSchool(tx,s,row.schoolRecordId);
  if(s.role!=="developer"&&row.teamId!==school.team.id)throw new ForbiddenException("The school's support assignment has changed.");
  const hub=await this.hubConversation(tx,school.customerAccountId,link,s.userId);
  return {row,...school,...hub};
 }
 private async hubAssignee(tx:Prisma.TransactionClient,s:Scope,teamId:string,assigneeId:string){
  // The founder can handle cases personally, even before adding staff.
  if(assigneeId===s.userId&&s.role==="developer")return;
  const member=await tx.userMembership.findFirst({where:{accountId:s.accountId,userId:assigneeId,role:"customer_service",active:true,status:"active",schoolId:null,branchId:null,endedAt:null,suspendedAt:null,user:{active:true,accountId:s.accountId,role:"customer_service"},account:{status:"active"}},select:{id:true}});
  const link=await tx.platformOperationsRecord.findFirst({where:{accountId:s.accountId,kind:"member",teamId,isDeleted:false,data:{path:["userId"],equals:assigneeId}},select:{id:true}});
  if(!member||!link)throw new BadRequestException("Choose an active customer service member of this school's team.");
 }
 private hubAttachments(value:unknown,accountId:string,feedbackId:string){
  const prefix=[accountId,feedbackId].map(x=>x.replace(/[^a-zA-Z0-9_-]/g,"_")).join("/")+"/";
  return (Array.isArray(value)?value:[]).flatMap((item,index)=>{
   const a=this.hubMetadata(item),key=a.storageKey;
   if(typeof key!=="string"||!key.startsWith(prefix)||!/^[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/.test(key.slice(prefix.length))||key.toLowerCase().endsWith(".e2ee")||a.encrypted===true||
      typeof a.name!=="string"||typeof a.mimeType!=="string"||a.mimeType==="application/octet-stream"||typeof a.sizeBytes!=="number"||!Number.isFinite(a.sizeBytes)||a.sizeBytes<=0||
      !["image","video","audio","document"].includes(String(a.kind)))return [];
   return [{index,attachment:{name:a.name.replace(/[\\/\r\n\x00-\x1f]/g,"_").slice(0,160),mimeType:a.mimeType,sizeBytes:a.sizeBytes,storageKey:key,kind:a.kind as SupportAttachment["kind"]}}];
  });
 }
 private hubAttachmentInfo(value:unknown,accountId:string,feedbackId:string){return this.hubAttachments(value,accountId,feedbackId).map(({index,attachment:a})=>({index,name:a.name,mimeType:a.mimeType,sizeBytes:a.sizeBytes,kind:a.kind}));}
 private hubMessageVisible(h:{meta:Record<string,unknown>;pref:Record<string,unknown>},m:{id:string;body:string;internal:boolean}){
  return !m.internal&&this.hubPlain(m.body)&&!(Array.isArray(h.meta.supportDeletedMessageIds)&&h.meta.supportDeletedMessageIds.includes(m.id))&&!(Array.isArray(h.pref.hiddenMessageIds)&&h.pref.hiddenMessageIds.includes(m.id));
 }
 @Get("hub/activity")
 @Header("Cache-Control","private, no-store")
 async hubActivity(@Req() req:{user:AuthUser}){
  return this.prisma.$transaction(async tx=>{
   const s=await this.hubScope(req.user,tx),items=await tx.$queryRaw<Array<{id:string;version:number;revision:string;unreadCount:number}>>(hubActivityQuery(s));
   if(items.length>5000)throw new BadRequestException("Too many retained Hub cases. Archive closed cases before loading.");
   return {items,totalUnread:items.reduce((n,r)=>n+r.unreadCount,0),unreadCases:items.filter(r=>r.unreadCount>0).length};
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
 }
 @Post("hub/cases/:caseId/read")
 async hubMarkRead(@Req() req:{user:AuthUser},@Param("caseId") caseId:string,@Body() input:Record<string,unknown>){
  if(!isId(caseId)||(input.throughId!=="opening"&&!isId(input.throughId)))throw new BadRequestException("Invalid message reference.");
  return this.prisma.$transaction(async tx=>{
   const s=await this.hubScope(req.user,tx),h=await this.hubCase(tx,s,caseId);
   let time=h.conversation.createdAt.getTime(),messageId="";
   if(input.throughId!=="opening"){
    const m=await tx.platformFeedbackMessage.findFirst({where:{id:String(input.throughId),feedbackId:h.conversation.id,internal:false}});
    if(!m||!this.hubMessageVisible(h,m))throw new ForbiddenException("This message is not available.");
    time=m.createdAt.getTime();messageId=m.id;
   }
   const prior=typeof h.pref.operationsReadAtMs==="number"?h.pref.operationsReadAtMs:-1,priorId=typeof h.pref.operationsReadId==="string"?h.pref.operationsReadId:"";
   if(time<prior||time===prior&&messageId<=priorId)return {ok:true};
   await tx.$executeRaw`
     UPDATE "PlatformFeedback" SET metadata=jsonb_set(
       COALESCE(metadata,'{}'::jsonb)||jsonb_build_object('supportChatPreferences',COALESCE(metadata->'supportChatPreferences','{}'::jsonb)),
       ARRAY['supportChatPreferences', ${s.userId}]::text[],
       COALESCE(metadata #> ARRAY['supportChatPreferences', ${s.userId}]::text[], '{}'::jsonb)
         || jsonb_build_object('operationsReadAtMs', ${time}::bigint,'operationsReadId',${messageId}::text), true)
     WHERE id=${h.conversation.id}
   `;
   return {ok:true};
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
 }
 @Get("hub/cases/:caseId/attachments/:messageId/:index")
 @Header("Cache-Control","private, no-store")
 async hubDownload(@Req() req:{user:AuthUser},@Param("caseId") caseId:string,@Param("messageId") messageId:string,@Param("index") index:string){
  if(!isId(caseId)||!isId(messageId)||!/^\d{1,4}$/.test(index))throw new BadRequestException("Invalid attachment reference.");
  if(!this.storage)throw new ServiceUnavailableException("Private Hub storage is unavailable.");
  return this.prisma.$transaction(async tx=>{
   const s=await this.hubScope(req.user,tx),h=await this.hubCase(tx,s,caseId);
   let value:unknown=h.conversation.attachments;
   if(messageId!=="opening"){
    const m=await tx.platformFeedbackMessage.findFirst({where:{id:messageId,feedbackId:h.conversation.id,internal:false}});
    if(!m||!this.hubMessageVisible(h,m))throw new ForbiddenException("This attachment is not available.");
    value=m.attachments;
   }
   const found=this.hubAttachments(value,h.customerAccountId,h.conversation.id).find(a=>a.index===Number(index));
   if(!found)throw new ForbiddenException("This attachment is not available.");
   const url=await this.storage!.scopedDownloadUrl(found.attachment);
   if(!url)throw new ServiceUnavailableException("Could not prepare the attachment. Try again.");
   return {url,name:found.attachment.name,expiresIn:60};
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
 }
 private hubSummary(row:PlatformOperationsRecord,school:PlatformOperationsRecord,conversation:{id:string;subject:string;status:string;updatedAt:Date}){
  return {id:row.id,version:row.version,schoolRecordId:school.id,schoolName:String(this.hubMetadata(school.data).name||"School"),assigneeId:row.assigneeId,teamId:row.teamId,data:projectForScope({role:"developer"} as Scope,row).data,subject:conversation.subject,hubStatus:conversation.status,updatedAt:conversation.updatedAt.toISOString()};
 }
 @Get("hub/schools/:schoolId/conversations")
 @Header("Cache-Control","private, no-store")
 async hubCandidates(@Req() req:{user:AuthUser},@Param("schoolId") schoolId:string,@Query("after") after?:string){
  if(!isId(schoolId)||after&&!isId(after))throw new BadRequestException("Invalid reference.");
  return this.prisma.$transaction(async tx=>{
   const s=await this.hubScope(req.user,tx,true),school=await this.hubSchool(tx,s,schoolId);
   const rows=await tx.platformFeedback.findMany({where:{accountId:school.customerAccountId,AND:[{OR:["eleeveon_center","platform_outreach"].map(origin=>({metadata:{path:["origin"],equals:origin}}))},{metadata:{path:["e2ee"],equals:false}}],...(after?{id:{gt:after}}:{})},orderBy:{id:"asc"},take:51,select:{id:true,subject:true,description:true,status:true,updatedAt:true,metadata:true}});
   return {items:rows.slice(0,50).filter(r=>this.hubPlain(r.description)&&!this.hubMetadata(this.hubMetadata(this.hubMetadata(r.metadata).supportChatPreferences)[s.userId]).hiddenAt).map(r=>({id:r.id,subject:r.subject,status:r.status,updatedAt:r.updatedAt.toISOString()})),next:rows.length>50?rows[49].id:null};
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
 }
 @Post("hub/assign")
 async assignHubCase(@Req() req:{user:AuthUser},@Body() input:Record<string,unknown>){
  const schoolId=id(input.schoolRecordId),conversationId=id(input.conversationId),assigneeId=id(input.assigneeId);
  if(!schoolId||!conversationId||!assigneeId)throw new BadRequestException("Select a school, conversation and assigned person.");
  return this.prisma.$transaction(async tx=>{
   const s=await this.hubScope(req.user,tx,true),school=await this.hubSchool(tx,s,schoolId);
   const {conversation}=await this.hubConversation(tx,school.customerAccountId,conversationId,s.userId);
   await this.hubAssignee(tx,s,school.team.id,assigneeId);
   const existing=await tx.platformOperationsRecord.findFirst({where:{accountId:s.accountId,kind:"support",isDeleted:false,data:{path:["hubConversationId"],equals:conversationId}}});
   if(existing&&(input.caseId!==existing.id||input.version!==existing.version))throw new ConflictException("This conversation already has a case. Open it to reassign.");
   if(!existing&&input.caseId)throw new ConflictException("This case is no longer available.");
   if(existing&&existing.schoolRecordId!==schoolId)throw new ConflictException("This conversation belongs to another school case.");
   let data:OpsData;
   if(existing){data={...this.hubMetadata(existing.data)} as OpsData;}
   else {try{data=validateData("support",{title:conversation.subject.trim().slice(0,200)||"Hub conversation",status:"open",priority:input.priority||"normal",date:new Date().toISOString().slice(0,10),dueDate:input.dueDate});}catch(e){throw new BadRequestException(e instanceof Error?e.message:"Invalid case details.");}}
   data.hubConversationId=conversationId;
   const values={teamId:school.team.id,departmentId:school.team.departmentId,assigneeId,schoolRecordId:schoolId,data:data as Prisma.InputJsonObject};
   const row=existing?await tx.platformOperationsRecord.update({where:{id:existing.id},data:{...values,version:{increment:1}}}):await tx.platformOperationsRecord.create({data:{id:randomUUID(),accountId:s.accountId,kind:"support",ownerUserId:s.userId,...values}});
   await tx.platformOperationsAudit.create({data:{accountId:s.accountId,recordId:row.id,kind:"support",actorUserId:s.userId,action:existing?"hub reassigned":"hub assigned",version:row.version,teamId:row.teamId}});
   return this.hubSummary(row,school.school,conversation);
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
 }
 @Get("hub/cases")
 @Header("Cache-Control","private, no-store")
 async hubCases(@Req() req:{user:AuthUser},@Query("after") after?:string){
  if(after&&!isId(after))throw new BadRequestException("Invalid page reference.");
  return this.prisma.$transaction(async tx=>{
   const s=await this.hubScope(req.user,tx);
   const rows=await tx.platformOperationsRecord.findMany({where:{accountId:s.accountId,kind:"support",isDeleted:false,NOT:{data:{path:["hubConversationId"],equals:Prisma.AnyNull}},...(after?{id:{gt:after}}:{}),...(s.role==="developer"?{}:{assigneeId:s.userId,teamId:{in:s.teamIds}})},orderBy:{id:"asc"},take:26});
   const items: Array<ReturnType<PlatformOperationsController["hubSummary"]>> = [];
   for(const row of rows.slice(0,25)){
    try{const h=await this.hubCase(tx,s,row.id);items.push(this.hubSummary(h.row,h.school,h.conversation));}catch(e){if(!(e instanceof ForbiddenException))throw e;}
   }
   return {items,next:rows.length>25?rows[24].id:null};
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
 }
 @Get("hub/cases/:caseId/messages")
 @Header("Cache-Control","private, no-store")
 async hubMessages(@Req() req:{user:AuthUser},@Param("caseId") caseId:string,@Query("before") before?:string){
  if(!isId(caseId)||before&&!isId(before))throw new BadRequestException("Invalid reference.");
  return this.prisma.$transaction(async tx=>{
   const s=await this.hubScope(req.user,tx),h=await this.hubCase(tx,s,caseId),feedbackId=h.conversation.id;
   const cursor=before?await tx.platformFeedbackMessage.findFirst({where:{id:before,feedbackId,internal:false},select:{id:true,createdAt:true}}):null;
   if(before&&!cursor)throw new BadRequestException("Invalid message page.");
   const rows=await tx.platformFeedbackMessage.findMany({where:{feedbackId,internal:false,...(cursor?{OR:[{createdAt:{lt:cursor.createdAt}},{createdAt:cursor.createdAt,id:{lt:cursor.id}}]}:{})},orderBy:[{createdAt:"desc"},{id:"desc"}],take:51});
   const deleted=new Set(Array.isArray(h.meta.supportDeletedMessageIds)?h.meta.supportDeletedMessageIds:[]),hidden=new Set(Array.isArray(h.pref.hiddenMessageIds)?h.pref.hiddenMessageIds:[]);
   const messages=rows.slice(0,50).filter(m=>!hidden.has(m.id)).reverse().map(m=>{
    const visible=this.hubMessageVisible(h,m);
    const attachments=visible?this.hubAttachmentInfo(m.attachments,h.customerAccountId,feedbackId):[];
    return {id:m.id,authorType:m.authorType,mine:m.authorUserId===s.userId,createdAt:m.createdAt.toISOString(),body:visible?m.body:"",unavailable:deleted.has(m.id)?"Message deleted":!this.hubPlain(m.body)?"Historical encrypted message unavailable":"",hasAttachment:attachments.length>0,attachments};
   });
   const openingAttachments=this.hubAttachmentInfo(h.conversation.attachments,h.customerAccountId,feedbackId);
   return {case:this.hubSummary(h.row,h.school,h.conversation),conversationId:s.role==="developer"?feedbackId:undefined,opening:{body:h.conversation.description,authorType:h.meta.origin==="platform_outreach"?"platform":"school",createdAt:h.conversation.createdAt.toISOString(),hasAttachment:openingAttachments.length>0,attachments:openingAttachments},messages,next:rows.length>50?rows[49].id:null,readThrough:messages.filter(m=>!m.unavailable).at(-1)?.id||"opening",maxAttachmentBytes:this.storage?.maxBytes||hubMaxBytes};
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
 }
 @Post("hub/cases/:caseId/reply")
 @UseInterceptors(FileInterceptor("file",{storage:memoryStorage(),limits:{fileSize:hubMaxBytes,files:1}}))
 async hubReply(@Req() req:{user:AuthUser},@Param("caseId") caseId:string,@Body() input:Record<string,unknown>,@UploadedFile() file?:SupportFile){
  const body=typeof input.body==="string"?input.body.trim():"",clientId=input.clientId,hasFile=!!file?.buffer?.length;
  if(!isId(caseId)||typeof clientId!=="string"||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientId)||(!body&&!hasFile)||body.length>10000||!this.hubPlain(body))throw new BadRequestException("Enter a plain text message or select an attachment.");
  if(file&&!hasFile)throw new BadRequestException("Select a non-empty attachment.");
  if(hasFile&&(!this.storage||file!.buffer!.length>this.storage.maxBytes))throw new BadRequestException("Private storage is unavailable or the attachment exceeds the limit.");
  const sha256=hasFile?createHash("sha256").update(file!.buffer!).digest("hex"):null;
  const matchExisting=(existing:{feedbackId:string;authorUserId:string|null;body:string;internal:boolean;attachments:unknown},feedbackId:string,userId:string)=>{
   const attachments=Array.isArray(existing.attachments)?existing.attachments:[];
   return existing.feedbackId===feedbackId&&existing.authorUserId===userId&&existing.body===body&&!existing.internal&&
      (sha256?attachments.length===1&&this.hubMetadata(attachments[0]).sha256===sha256:attachments.length===0);
  };
  const authorize=async(tx:Prisma.TransactionClient)=>{
   const s=await this.hubScope(req.user,tx),h=await this.hubCase(tx,s,caseId);
   const existing=await tx.platformFeedbackMessage.findUnique({where:{id:clientId}});
   if(existing&&!matchExisting(existing,h.conversation.id,s.userId))throw new ConflictException("Message identifier already used.");
   if(!existing&&["closed","resolved"].includes(String((h.row.data as OpsData).status)))throw new ConflictException("Reopen the support case before replying.");
   return {s,h,existing};
  };
  const initial=hasFile?await this.prisma.$transaction(authorize,{isolationLevel:Prisma.TransactionIsolationLevel.Serializable}):null;
  if(initial?.existing)return {id:initial.existing.id};
  const stored=initial?await this.storage!.store(initial.h.customerAccountId,initial.h.conversation.id,file!,false):null;
  let result:{id:string;accountId:string;platformAccountId:string;usedUpload:boolean};
  try{
   result=await this.prisma.$transaction(async tx=>{
    const {s,h,existing}=await authorize(tx);
    if(initial&&(h.customerAccountId!==initial.h.customerAccountId||h.conversation.id!==initial.h.conversation.id))throw new ConflictException("Case changed during upload. Reopen the case.");
    if(existing)return {id:existing.id,accountId:h.customerAccountId,platformAccountId:s.accountId,usedUpload:false};
    const created=await tx.platformFeedbackMessage.create({data:{id:clientId,feedbackId:h.conversation.id,authorType:"platform",authorUserId:s.userId,body,internal:false,...(stored?{attachments:[{...stored,sha256}] as Prisma.InputJsonValue}:{})}});
    await tx.platformFeedback.update({where:{id:h.conversation.id},data:h.conversation.status==="submitted"?{status:"acknowledged",acknowledgedAt:new Date()}:{updatedAt:new Date()}});
    return {id:created.id,accountId:h.customerAccountId,platformAccountId:s.accountId,usedUpload:!!stored};
   },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
  }catch(e){
   // On ambiguous database outcomes, do not delete a potentially committed attachment.
   if(stored)try{
    const accepted=await this.prisma.platformFeedbackMessage.findUnique({where:{id:clientId},select:{attachments:true}});
    if(!Array.isArray(accepted?.attachments)||!accepted.attachments.some(a=>this.hubMetadata(a).storageKey===stored.storageKey))await this.storage!.remove(stored.storageKey);
   }catch{/* Preserve uncertain objects rather than corrupting accepted messages. */}
   throw e;
  }
  if(stored&&!result.usedUpload)await this.storage!.remove(stored.storageKey).catch(()=>undefined);
  for(const accountId of new Set([result.accountId,result.platformAccountId]))try{this.realtime?.emit({type:"SUPPORT_CHANGED",accountId,changedTables:["platformFeedback"]});}catch{/* Persisted replies remain successful. */}
  return {id:result.id};
 }

 @Get("staff-access")
 async staffAccess(@Req() req:{user:AuthUser}){
  const s=await this.scope(req.user);if(s.role!=="developer")throw new ForbiddenException("Developer access required.");
  return this.prisma.appUser.findMany({where:{accountId:s.accountId,role:{in:[...RESTRICTED_PLATFORM_ROLES]}},select:safeUser,orderBy:{fullName:"asc"}});
 }
 @Post("staff-access")
 async createStaff(@Req() req:{user:AuthUser},@Body() body:Record<string,unknown>){
  const s=await this.scope(req.user);if(s.role!=="developer")throw new ForbiddenException("Developer access required.");
  const role=body.role,teamId=id(body.teamId),name=typeof body.fullName==="string"?body.fullName.trim():"",email=typeof body.email==="string"?body.email.trim().toLowerCase():"";
  if(!isRestrictedPlatformRole(role)||!teamId||name.length<2||name.length>200||email.length>254||!/^\S+@[^\s@]+\.[^\s@]+$/.test(email)||!validPassword(body.password))throw new BadRequestException("Enter a valid name, email, role, team and password (12 characters, at most 72 UTF-8 bytes).");
  const passwordHash=await bcrypt.hash(body.password,12);
  try{return await this.prisma.$transaction(async tx=>{
   const team=await this.checkRef(tx,s,teamId,"team");
   if(!team||(team.data as OpsData).workspace!==workspaceForRole(role))throw new BadRequestException("Select a team in the matching work area.");
   if(await tx.appUser.findUnique({where:{email},select:{id:true}}))throw new ConflictException("This email already has a login. Use a separate dedicated identity.");
   const user=await tx.appUser.create({data:{accountId:s.accountId,fullName:name,email,passwordHash,role,active:true},select:safeUser});
   await tx.userMembership.create({data:{accountId:s.accountId,userId:user.id,role,scopeKey:role+"|account:"+s.accountId,active:true,status:"active",isDefault:true,acceptedAt:new Date(),createdByUserId:s.userId}});
   const member=await tx.platformOperationsRecord.create({data:{id:randomUUID(),accountId:s.accountId,kind:"member",ownerUserId:s.userId,departmentId:team.departmentId,teamId,assigneeId:user.id,data:{userId:user.id,responsibility:role==="marketing_manager"?"manager":"member"}}});
   await tx.platformOperationsAudit.create({data:{accountId:s.accountId,recordId:member.id,kind:"member",action:"portal account created",actorUserId:s.userId,version:member.version,teamId}});
   return user;
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});}catch(e){if((e as {code?:string}).code==="P2002")throw new ConflictException("A user with this email already exists.");throw e;}
 }
 @Patch("staff-access/:userId")
 async updateStaff(@Req() req:{user:AuthUser},@Param("userId") userId:string,@Body() body:Record<string,unknown>){
  const s=await this.scope(req.user);if(s.role!=="developer")throw new ForbiddenException("Developer access required.");
  if(!isId(userId)||typeof body.active!=="boolean"&&body.password===undefined&&body.fullName===undefined||Object.keys(body).some(k=>!["active","password","fullName"].includes(k)))throw new BadRequestException("Invalid staff update.");
  if(body.active!==undefined&&typeof body.active!=="boolean")throw new BadRequestException("Invalid account status.");
  const fullName=body.fullName===undefined?undefined:typeof body.fullName==="string"?body.fullName.trim():"";
  if(fullName!==undefined&&(fullName.length<2||fullName.length>200))throw new BadRequestException("Enter a valid name.");
  if(body.password!==undefined&&!validPassword(body.password))throw new BadRequestException("Password must contain at least 12 characters and at most 72 UTF-8 bytes.");
  const hash=typeof body.password==="string"?await bcrypt.hash(body.password,12):undefined;
  return this.prisma.$transaction(async tx=>{
   const user=await tx.appUser.findFirst({where:{id:userId,accountId:s.accountId,role:{in:[...RESTRICTED_PLATFORM_ROLES]}},select:safeUser});
   if(!user)throw new ForbiddenException("Restricted platform identity not found.");
   const result=await tx.appUser.update({where:{id:userId},data:{...(fullName===undefined?{}:{fullName}),...(typeof body.active==="boolean"?{active:body.active}:{}),...(hash?{passwordHash:hash,passwordChangedAt:new Date(),failedLoginCount:0,lockedUntil:null}:{})},select:safeUser});
   if(typeof body.active==="boolean"){
    await tx.userMembership.updateMany({where:{accountId:s.accountId,userId,role:user.role},data:{active:body.active,status:body.active?"active":"suspended",suspendedAt:body.active?null:new Date(),...(body.active?{endedAt:null}:{})}});
   }
   if(hash||body.active===false)await tx.userSession.updateMany({where:{accountId:s.accountId,userId,revokedAt:null},data:{revokedAt:new Date()}});
   await tx.platformOperationsAudit.create({data:{accountId:s.accountId,recordId:userId,kind:"member",action:hash?"portal password reset":typeof body.active==="boolean"?(body.active?"portal account enabled":"portal account suspended"):"portal account updated",actorUserId:s.userId,version:1}});
   return result;
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
 }
 @Post("my-password")
 async changePassword(@Req() req:{user:AuthUser},@Body() body:Record<string,unknown>){
  const s=await this.scope(req.user);if(!isRestrictedOperations(s.role))throw new ForbiddenException("Use your existing account security settings.");
  if(typeof body.currentPassword!=="string"||!validPassword(body.newPassword))throw new BadRequestException("Current password and new password (12 characters, at most 72 UTF-8 bytes) required.");
  const user=await this.prisma.appUser.findFirst({where:{id:s.userId,accountId:s.accountId,role:s.role,active:true},select:{passwordHash:true}});
  if(!user||!await bcrypt.compare(body.currentPassword,user.passwordHash))throw new ForbiddenException("Current password is incorrect.");
  const passwordHash=await bcrypt.hash(body.newPassword,12);
  await this.prisma.$transaction(async tx=>{
   const changed=await tx.appUser.updateMany({where:{id:s.userId,accountId:s.accountId,role:s.role,passwordHash:user.passwordHash,active:true},data:{passwordHash,passwordChangedAt:new Date(),failedLoginCount:0,lockedUntil:null}});
   if(changed.count!==1)throw new ConflictException("Account changed. Sign in and try again.");
   await tx.userSession.updateMany({where:{accountId:s.accountId,userId:s.userId,revokedAt:null},data:{revokedAt:new Date()}});
   await tx.platformOperationsAudit.create({data:{accountId:s.accountId,recordId:s.userId,kind:"member",action:"portal password changed",actorUserId:s.userId,version:1}});
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
  return {ok:true};
 }
 @Get("audit")
 async audit(@Req() req:{user:AuthUser},@Query("recordId") recordId?:string){
  const s=await this.scope(req.user);if(recordId&&!isId(recordId))throw new BadRequestException("Invalid record reference.");
  return this.prisma.platformOperationsAudit.findMany({where:{accountId:s.accountId,...(s.role==="developer"?{}:isRestrictedOperations(s.role)?{teamId:{in:s.teamIds},kind:{in:KINDS.filter(k=>roleCanReadKind(s.role,k)&&k!=="member")},...(s.role==="marketing_manager"?{}:{actorUserId:s.userId})}:{actorUserId:s.userId}),...(recordId?{recordId}: {})},orderBy:[{createdAt:"desc"},{id:"desc"}],take:100});
 }
 // Reviews retain their original attribution. Read access follows the same goal scope and metric limits.
 private reviewWhere(s:Scope):Prisma.PlatformOperationsRecordWhereInput{
  const base={accountId:s.accountId,kind:REVIEW_KIND,isDeleted:false};
  if(s.role==="developer")return base;
  const metrics=["prospects","visits","schools contacted","demonstrations","follow-ups completed","tasks completed","support resolved","onboarding completed","training completed","technical resolved","marketing expense GHS","manual sum","manual ratio"].filter(m=>roleCanMetric(s.role,m));
  return {...base,AND:[{OR:metrics.map(metric=>({data:{path:["metric"],equals:metric}}))},isRestrictedOperations(s.role)?{teamId:{in:s.teamIds},...(s.role==="marketing_manager"?{}:{OR:[{assigneeId:null},{assigneeId:s.userId}]})}:{OR:[{teamId:{in:s.teamIds},OR:[{assigneeId:null},{assigneeId:s.userId}]},{teamId:null,assigneeId:s.userId}]}]};
 }
 @Get("performance-reviews")
 async reviews(@Req() req:{user:AuthUser},@Query("goalId") goalId?:string,@Query("period") period?:string,@Query("q") q?:string,@Query("after") after?:string){
  const s=await this.scope(req.user);
  if(goalId&&!isId(goalId)||period&&!REVIEW_PERIODS.includes(period as typeof REVIEW_PERIODS[number])||q&&(typeof q!=="string"||q.length>200)||after&&typeof after!=="string")throw new BadRequestException("Invalid review filters.");
  const clauses:Prisma.PlatformOperationsRecordWhereInput[]=[this.reviewWhere(s)];
  if(goalId)clauses.push({data:{path:["goalId"],equals:goalId}});
  if(period)clauses.push({data:{path:["period"],equals:period}});
  if(q?.trim())clauses.push({data:{path:["searchKey"],string_contains:q.trim().toLowerCase()}});
  if(after){
   const [time,recordId,...extra]=after.split("|");const dt=new Date(time);
   if(extra.length||!isId(recordId)||!Number.isFinite(dt.getTime())||dt.toISOString()!==time)throw new BadRequestException("Invalid review page.");
   clauses.push({OR:[{createdAt:{lt:dt}},{createdAt:dt,id:{lt:recordId}}]});
  }
  const rows=await this.prisma.platformOperationsRecord.findMany({where:{AND:clauses},orderBy:[{createdAt:"desc"},{id:"desc"}],take:51});
  const page=rows.slice(0,50),last=page.at(-1);
  return {items:page.map(toReview),next:rows.length>50&&last?last.createdAt.toISOString()+"|"+last.id:null};
 }
 @Post("performance-reviews")
 async confirmReview(@Req() req:{user:AuthUser},@Body() body:Record<string,unknown>){
  if(!body||typeof body!=="object"||Array.isArray(body)||!isId(body.goalId)||typeof body.goalVersion!=="number"||!Number.isSafeInteger(body.goalVersion)||body.goalVersion<1||body.previousReviewId!==null&&!isId(body.previousReviewId)||typeof body.notes!=="string"||body.notes.length>6000||Object.keys(body).some(k=>!["goalId","goalVersion","previousReviewId","notes"].includes(k)))throw new BadRequestException("Invalid review request.");
  const goalId=body.goalId,notes=body.notes.trim();
  try{return await this.prisma.$transaction(async tx=>{
   const s=await this.scope(req.user,tx);
   if(s.role!=="developer")throw new ForbiddenException("Only the developer can confirm period reviews.");
   const row=await this.checkRef(tx,s,goalId,"goal");
   if(!row)throw new BadRequestException("Select an active goal.");
   if(row.version!==body.goalVersion)throw new ConflictException("This goal changed. Refresh before reviewing.");
   const goal=plain(row);
   try{checkReviewGoal(goal,new Date().toISOString().slice(0,10));}catch(e){throw new BadRequestException(e instanceof Error?e.message:"Invalid goal.");}
   const latest=await tx.platformOperationsRecord.findFirst({where:{accountId:s.accountId,kind:REVIEW_KIND,isDeleted:false,data:{path:["goalId"],equals:goalId}},orderBy:[{version:"desc"},{id:"desc"}]});
   if((latest?.id??null)!==body.previousReviewId)throw new ConflictException("The review history changed. Reload before confirming.");
   if(latest&&!notes)throw new BadRequestException("Describe the correction before recording a new revision.");
   const metric=String(goal.data.metric);let actual;
   if(FINANCIAL_METRICS.includes(metric as typeof FINANCIAL_METRICS[number])){
    if(goal.teamId||goal.departmentId||goal.assigneeId)throw new BadRequestException("Billing targets must be organisation-wide.");
    const result=await this.readBillingActuals(tx,s,String(goal.data.start),String(goal.data.end));
    actual=metric==="new paying accounts"?{value:result.newPayingAccounts,count:result.newPayingAccounts,unit:"count"}:{value:result.revenueMinor/100,count:result.payments,unit:"GHS"};
   }else{
    const kind=reviewSource(metric);if(!kind)throw new BadRequestException("Unknown KPI.");
    const source=await tx.platformOperationsRecord.findMany({where:{accountId:s.accountId,kind,isDeleted:false,...(goal.departmentId?{departmentId:goal.departmentId}:{}),...(goal.teamId?{teamId:goal.teamId}:{}),...(goal.assigneeId?{assigneeId:goal.assigneeId}:{})},take:10001});
    if(source.length>10000)throw new BadRequestException("The review exceeds 10,000 source records. A narrower goal scope is required.");
    actual=metricActual(goal,source.map(plain));
   }
   const refs=[goal.departmentId,goal.teamId].filter((v):v is string=>!!v);
   const names=refs.length?await tx.platformOperationsRecord.findMany({where:{accountId:s.accountId,id:{in:refs}},select:{id:true,data:true}}):[];
   const people=await tx.appUser.findMany({where:{accountId:s.accountId,id:{in:[...new Set([s.userId,...(goal.assigneeId?[goal.assigneeId]:[])])]}},select:{id:true,fullName:true}});
   const name=(key:string|null)=>key?String((names.find(n=>n.id===key)?.data as OpsData|undefined)?.name||"Retained reference"):"";
   const person=(key:string|null)=>key?people.find(p=>p.id===key)?.fullName||"Retained member":"";
   const data=makeReview(goal,actual,latest?{id:latest.id,revision:(latest.data as unknown as ReviewData).revision}:null,notes,{departmentName:name(goal.departmentId),teamName:name(goal.teamId),assigneeName:person(goal.assigneeId),reviewerName:person(s.userId)});
   // A deterministic key plus serializable transaction prevents two confirmations of the same revision.
   const recordId=createHash("sha256").update(JSON.stringify([s.accountId,goalId,data.revision])).digest("hex");
   const saved=await tx.platformOperationsRecord.create({data:{id:recordId,accountId:s.accountId,kind:REVIEW_KIND,ownerUserId:s.userId,departmentId:goal.departmentId,teamId:goal.teamId,assigneeId:goal.assigneeId,version:data.revision,createdAt:new Date(Math.max(Date.now(),(latest?.createdAt.getTime()??0)+1)),data:data as Prisma.InputJsonObject}});
   await tx.platformOperationsAudit.create({data:{accountId:s.accountId,recordId:goal.id,kind:"goal",actorUserId:s.userId,action:"review",version:goal.version,teamId:goal.teamId}});
   return toReview(saved);
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});}
  catch(e){const code=(e as {code?:string})?.code;if(code==="P2002"||code==="P2034")throw new ConflictException("Review changed concurrently. Reload before confirming.");throw e;}
 }
 @Get("billing-actuals")
 async billing(@Req() req:{user:AuthUser},@Query("from") from:string,@Query("to") to:string){
  const s=await this.scope(req.user);
  if(s.role!=="developer")throw new ForbiddenException("Billing actuals are developer-only.");
  if(!validDate(from)||!validDate(to)||from>to)throw new BadRequestException("Select a valid period.");
  return this.readBillingActuals(this.prisma,s,from,to);
 }
 private async readBillingActuals(tx:Prisma.TransactionClient,s:Scope,from:string,to:string){
  const start=new Date(from+"T00:00:00Z"),end=new Date(new Date(to+"T00:00:00Z").getTime()+86400000);
  const where:Prisma.AppPaymentWhereInput={accountId:{not:s.accountId},subscriptionId:{not:null},status:"paid",paidAt:{not:null}};
  // Existing paid subscription payments only, using their recorded payment date and currency.
  const [amount,first]=await Promise.all([
   tx.appPayment.aggregate({where:{...where,currency:"GHS",paidAt:{gte:start,lt:end}},_sum:{amount:true},_count:true}),
   tx.appPayment.groupBy({by:["accountId"],where,_min:{paidAt:true}}),
  ]);
  return {from,to,currency:"GHS",revenueMinor:amount._sum.amount||0,payments:amount._count,newPayingAccounts:first.filter(r=>r._min.paidAt&&r._min.paidAt>=start&&r._min.paidAt<end).length};
 }
}
