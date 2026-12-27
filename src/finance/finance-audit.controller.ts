import {recordHistoryProjection} from "../audit/record-history";
import { STUDENT_AUDIT_MODULE, TEACHER_AUDIT_MODULE, STUDENT_AUDIT_TABLES, TEACHER_AUDIT_TABLES, peopleAuditModule } from "../audit/record-audit-write";
import { BadRequestException, Controller, ForbiddenException, Get, Query, Req, UseGuards } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import type { AuthUser } from "../common/auth-user";
import { PrismaService } from "../prisma/prisma.service";
import { FINANCE_AUDIT_MODULE, isFinanceAuditTable } from "./finance-audit-write";
import { financeReconciliation, FINANCE_AUDIT_TABLES, RECONCILIATION_TABLES, type AuditRow } from "./finance-audit-core";

@UseGuards(JwtAuthGuard)
@Controller("finance/audit")
export class FinanceAuditController {
  constructor(private readonly prisma:PrismaService){}
  private async scope(actor:AuthUser,membershipId?:string,people=false){
    if(!actor.id||!actor.accountId||!membershipId||membershipId.length>100)throw new ForbiddenException("Select an authorized finance workspace.");
    const member=await this.prisma.userMembership.findFirst({where:{id:membershipId,accountId:actor.accountId,userId:actor.id,
      role:{in:people?["branch_admin"]:["branch_admin","accountant"]},active:true,status:"active",endedAt:null,suspendedAt:null,user:{active:true,accountId:actor.accountId},account:{status:"active"}}});
    if(!member?.schoolId||!member.branchId)throw new ForbiddenException(people?"People audit is restricted to authorized branch administrators.":"Finance audit is restricted to authorized branch administrators and accountants.");
    return {accountId:member.accountId,schoolId:member.schoolId,branchId:member.branchId,membershipId:member.id};
  }
  @Get("events")
  async events(@Req() req:{user:AuthUser},@Query("membershipId") membershipId?:string,@Query("from") from?:string,@Query("to") to?:string,
    @Query("table") table?:string,@Query("action") action?:string,@Query("record") record?:string,@Query("cursor") cursor?:string,@Query("area") area="finance"){
    const moduleKey=area==="finance"?FINANCE_AUDIT_MODULE:area==="students"?STUDENT_AUDIT_MODULE:area==="teachers"?TEACHER_AUDIT_MODULE:null;
    if(!moduleKey)throw new BadRequestException("Unknown audit area.");
    const scope=await this.scope(req.user,membershipId,area!=="finance");
    const {accountId,schoolId,branchId}=scope;
    const date=(s:string)=>{if(!/^\d{4}-\d{2}-\d{2}$/.test(s)||!Number.isFinite(Date.parse(s))||new Date(s).toISOString().slice(0,10)!==s)throw new BadRequestException("Invalid date filter.");return new Date(s+"T00:00:00.000Z");};
    const start=from?date(from):undefined,end=to?new Date(date(to).getTime()+86400000):undefined;
    if(start&&end&&start>=end)throw new BadRequestException("Start date must precede end date.");
    if(table&&!(area==="finance"?isFinanceAuditTable(table):peopleAuditModule(table)===moduleKey))throw new BadRequestException("Unknown audit record type.");
    if(action&&!["create","update","delete","restore","conflict"].includes(action))throw new BadRequestException("Unknown audit action.");
    if(record&&record.length>200)throw new BadRequestException("Record filter is too long.");
    const where:Prisma.AuditLogWhereInput={accountId,schoolId,branchId,moduleKey,
      ...(table?{entityType:table}:{}),...(action?{action}:{}),...(record?{entityId:record}:{}),
      ...(start||end?{createdAt:{gte:start,lt:end}}:{})};
    if(cursor){
      const prior=await this.prisma.auditLog.findFirst({where:{AND:[where,{id:cursor.slice(0,100)}]},select:{id:true,createdAt:true}});
      if(!prior)throw new BadRequestException("Audit page expired; start again.");
      where.AND=[{OR:[{createdAt:{lt:prior.createdAt}},{createdAt:prior.createdAt,id:{lt:prior.id}}]}];
    }
    const result=await this.prisma.auditLog.findMany({where,orderBy:[{createdAt:"desc"},{id:"desc"}],take:51,
      select:{id:true,createdAt:true,actorUserId:true,actorEmail:true,actorRole:true,action:true,entityType:true,entityId:true,before:true,after:true,metadata:true,deviceId:true}});
    const events=result.slice(0,50);
    return {...scope,events,nextCursor:result.length>50?events[events.length-1].id:null};
  }
  // Existing saved records are evidence of retained metadata, not historic event logs.
  @Get("records")
  async records(@Req() req:{user:AuthUser},@Query("membershipId") membershipId?:string,@Query("area") area="finance",
    @Query("table") table?:string,@Query("record") record?:string,@Query("from") from?:string,@Query("to") to?:string,@Query("cursor") cursor?:string){
    const tables:readonly string[]=area==="finance"?FINANCE_AUDIT_TABLES:area==="students"?STUDENT_AUDIT_TABLES:area==="teachers"?TEACHER_AUDIT_TABLES:[];
    if(!tables.length||table&&!tables.includes(table))throw new BadRequestException("Unknown audit record type.");
    if(record&&record.length>200||cursor&&cursor.length>100)throw new BadRequestException("Invalid history filter.");
    const scope=await this.scope(req.user,membershipId,area!=="finance");
    const day=(s:string)=>{if(!/^\d{4}-\d{2}-\d{2}$/.test(s)||!Number.isFinite(Date.parse(s))||new Date(s).toISOString().slice(0,10)!==s)throw new BadRequestException("Invalid date filter.");return new Date(s+"T00:00:00.000Z");};
    const start=from?day(from):undefined,end=to?new Date(day(to).getTime()+86400000):undefined;
    if(start&&end&&start>=end)throw new BadRequestException("Start date must precede end date.");
    const filters:Prisma.SyncRecordWhereInput[]=[{payload:{path:["schoolId"],equals:scope.schoolId}},{payload:{path:["branchId"],equals:scope.branchId}}];
    if(area==="teachers")filters.push({OR:[{tableName:{not:"classSubjects"}},{tableName:"classSubjects",payload:{path:["teacherId"],string_contains:"",not:""}}]});
    if(record)filters.push({OR:[{localId:record},{id:record},{cloudId:record}]});
    const where:Prisma.SyncRecordWhereInput={accountId:scope.accountId,tableName:table||{in:[...tables]},AND:filters,...(start||end?{createdAt:{gte:start,lt:end}}:{})};
    if(cursor){
      const prior=await this.prisma.syncRecord.findFirst({where:{AND:[where,{id:cursor}]},select:{id:true,createdAt:true}});
      if(!prior)throw new BadRequestException("Record history page expired; start again.");
      filters.push({OR:[{createdAt:{lt:prior.createdAt}},{createdAt:prior.createdAt,id:{lt:prior.id}}]});
    }
    const result=await this.prisma.syncRecord.findMany({where,orderBy:[{createdAt:"desc"},{id:"desc"}],take:51,
      select:{id:true,localId:true,tableName:true,version:true,isDeleted:true,deviceId:true,createdAt:true,updatedAt:true,payload:true}});
    const page=result.slice(0,50);
    return {...scope,records:page.map(r=>recordHistoryProjection(r.tableName,r.localId||r.id,r.payload as Record<string,unknown>,r)),nextCursor:result.length>50?page[page.length-1].id:null};
  }
  @Get("reconcile")
  async reconcile(@Req() req:{user:AuthUser},@Query("membershipId") membershipId?:string){
    const scope=await this.scope(req.user,membershipId);
    // One consistent server snapshot, no full browser synchronization. Refuse
    // partial totals for large ledgers instead of presenting false precision.
    const MAX=12000;
    const where:Prisma.SyncRecordWhereInput={accountId:scope.accountId,tableName:{in:[...RECONCILIATION_TABLES]},isDeleted:false,
      AND:[{payload:{path:["schoolId"],equals:scope.schoolId}},{payload:{path:["branchId"],equals:scope.branchId}}]};
    const records=await this.prisma.syncRecord.findMany({where,take:MAX+1,select:{id:true,localId:true,tableName:true,payload:true,isDeleted:true}});
    if(records.length>MAX)return {...scope,asOf:new Date().toISOString(),report:null,limit:MAX};
    const data:Record<string,AuditRow[]>={};
    for(const r of records){const p=r.payload as AuditRow;(data[r.tableName]??=[]).push({...p,id:r.localId||p.id||r.id,isDeleted:r.isDeleted,synced:"synced"});}
    return {...scope,asOf:new Date().toISOString(),report:financeReconciliation(data),limit:MAX};
  }
}
