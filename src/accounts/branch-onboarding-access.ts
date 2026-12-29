import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import * as bcrypt from "bcryptjs";
import type { AuthUser } from "../common/auth-user";
import { normalizeRole, isRestrictedPlatformRole } from "../common/roles";
import type { PrismaService } from "../prisma/prisma.service";
import type { RealtimeEventsService } from "../realtime/realtime-events.service";

type BranchRole="branch_admin"|"accountant";
type ExistingStaff={kind:"existing";userId:string;roles:BranchRole[]};
type NewStaff={kind:"new";fullName:string;email:string;password:string;roles:BranchRole[]};
type Staff=ExistingStaff|NewStaff;
type RawRecord=Record<string,unknown>;
const object=(value:unknown):RawRecord=>{
 if(!value||typeof value!=="object"||Array.isArray(value))throw new BadRequestException("Invalid branch access request.");
 return value as RawRecord;
};
const text=(v:unknown)=>typeof v==="string"?v.trim():"";
const ownerRole=(role:unknown)=>["owner","super_admin"].includes(normalizeRole(String(role||""))||"");
const roles=(v:unknown,allowEmpty=false):BranchRole[]=>{
 if(!Array.isArray(v)||v.length>2||(!allowEmpty&&!v.length)||v.some(r=>r!=="branch_admin"&&r!=="accountant")||new Set(v).size!==v.length)throw new BadRequestException("Choose Branch Admin or Accountant access.");
 return v as BranchRole[];
};
export function parseBranchAccessRequest(raw:unknown){
 const body=object(raw),schoolId=text(body.schoolId),selfRoles=roles(body.selfRoles??[],true);
 if(!schoolId||schoolId.length>150||!Array.isArray(body.staff)||body.staff.length>12)throw new BadRequestException("Select a school and up to 12 staff members.");
 const keys=new Set<string>();
 const staff:Staff[]=body.staff.map(entry=>{
  const row=object(entry),requested=roles(row.roles);
  if(row.kind==="existing"){
   const userId=text(row.userId);if(!userId||userId.length>150||keys.has("id:"+userId))throw new BadRequestException("Select each existing user only once.");
   keys.add("id:"+userId);return {kind:"existing",userId,roles:requested};
  }
  if(row.kind!=="new")throw new BadRequestException("Choose an existing or new user.");
  const fullName=text(row.fullName),email=text(row.email).toLowerCase(),password=typeof row.password==="string"?row.password:"";
  if(fullName.length<2||fullName.length>160||email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||password.trim().length<12||Buffer.byteLength(password,"utf8")>72||keys.has("email:"+email))throw new BadRequestException("Enter a distinct valid email, full name and initial password of at least 12 characters (maximum 72 bytes).");
  keys.add("email:"+email);return {kind:"new",fullName,email,password,roles:requested};
 });
 if(!staff.length&&!selfRoles.length)throw new BadRequestException("Select at least one branch access role.");
 return {schoolId,selfRoles,staff};
}
type MembershipResult={id:string;userId:string;role:string;schoolId:string|null;branchId:string|null;active:boolean;status:string;changed:boolean;reactivated:boolean};
const activeInstitution=(row:{isDeleted:boolean;payload:Prisma.JsonValue}|null|undefined)=>{
 if(!row||row.isDeleted||!row.payload||typeof row.payload!=="object"||Array.isArray(row.payload))return null;
 const p=row.payload as RawRecord;
 return p.isDeleted===true||p.active===false||["inactive","archived","deleted","suspended"].includes(String(p.status??"").toLowerCase())?null:p;
};
function assignableIdentity(role:string){
 const normalized=normalizeRole(role);
 return Boolean(normalized&&["owner","super_admin","admin","branch_admin","accountant","teacher","student","parent"].includes(normalized)&&!isRestrictedPlatformRole(role));
}

/**
 * This operation is deliberately separate from local-first branch and seed writes.
 * It only creates auth identities/memberships after the normal sync server has
 * accepted the exact school and branch. All assignments succeed or roll back.
 */
export async function assignBranchOnboardingAccess(prisma:PrismaService,realtime:RealtimeEventsService,actor:AuthUser,branchIdInput:string,raw:unknown){
 if(!ownerRole(actor.role))throw new ForbiddenException("Only the account owner can grant branch setup access.");
 const branchId=text(branchIdInput),accountId=actor.accountId;
 if(!branchId||branchId.length>150||!accountId||!actor.id)throw new BadRequestException("A saved branch is required.");
 const request=parseBranchAccessRequest(raw);
 // Verify authority before any expensive credential hashing. Recheck in the transaction.
 const ownerWhere={accountId,userId:actor.id,role:{in:["owner","super_admin"]},schoolId:null,branchId:null,active:true,status:"active",user:{active:true,accountId,role:{in:["owner","super_admin"]}}};
 if(!await prisma.userMembership.findFirst({where:ownerWhere,select:{id:true}}))throw new ForbiddenException("An active account-owner membership is required.");
 const hashes=new Map<string,string>();
 for(const entry of request.staff)if(entry.kind==="new")hashes.set(entry.email,await bcrypt.hash(entry.password,12));
 let result:MembershipResult[];
 try{
  result=await prisma.$transaction(async tx=>{
   if(!await tx.userMembership.findFirst({where:ownerWhere,select:{id:true}}))throw new ForbiddenException("Account owner access changed.");
   const lookup=async(tableName:string,localId:string)=>tx.syncRecord.findFirst({where:{accountId,tableName,localId},orderBy:[{updatedAt:"desc"},{version:"desc"},{id:"desc"}],select:{isDeleted:true,payload:true}});
   const branch=activeInstitution(await lookup("branches",branchId));
   const school=activeInstitution(await lookup("schools",request.schoolId));
   if(!school||!branch||String(branch.schoolId??"")!==request.schoolId||(branch.accountId&&branch.accountId!==accountId)||(school.accountId&&school.accountId!==accountId))throw new ConflictException("The active branch and school have not been confirmed on the server. Synchronize this branch and retry access.");
   const assignments:{userId:string;roles:BranchRole[]}[]=[];
   const seen=new Set<string>();
   if(request.selfRoles.length){assignments.push({userId:actor.id,roles:request.selfRoles});seen.add(actor.id);}
   for(const entry of request.staff){
    let target;
    if(entry.kind==="existing"){
     target=await tx.appUser.findFirst({where:{id:entry.userId,accountId,active:true},select:{id:true,accountId:true,role:true,active:true}});
     if(!target||!assignableIdentity(target.role))throw new NotFoundException("Select an active user from your own school account.");
    }else{
     target=await tx.appUser.findUnique({where:{email:entry.email},select:{id:true,accountId:true,role:true,active:true}});
     if(target){
      // A lost response can be safely retried. Never reset the existing login,
      // silently repurpose another person's email, or disclose another tenant.
      if(target.accountId!==accountId||!target.active||!assignableIdentity(target.role))throw new ConflictException("This email cannot be used for a new login. Select an existing user or use another email.");
      const prior=await tx.userMembership.findMany({where:{accountId,userId:target.id,schoolId:request.schoolId,branchId,role:{in:entry.roles},active:true,status:"active"},select:{role:true}});
      if(!entry.roles.every(r=>prior.some(m=>m.role===r)))throw new ConflictException("This email already has a login. Choose Existing account user instead.");
     }else{
      target=await tx.appUser.create({data:{accountId,fullName:entry.fullName,email:entry.email,passwordHash:hashes.get(entry.email)!,role:entry.roles.includes("branch_admin")?"branch_admin":"accountant",active:true},select:{id:true,accountId:true,role:true,active:true}});
     }
    }
    if(seen.has(target.id))throw new BadRequestException("Select each person once, including yourself.");
    seen.add(target.id);assignments.push({userId:target.id,roles:entry.roles});
   }
   const output:MembershipResult[]=[];
   for(const assignment of assignments)for(const role of assignment.roles){
    // Match the logical scope too: historical membership creation uses two
    // distinct scopeKey formats. Never add another membership just for a key.
    const exact={accountId,userId:assignment.userId,role,schoolId:request.schoolId,branchId};
    const matches=await tx.userMembership.findMany({where:exact,orderBy:[{active:"desc"},{updatedAt:"desc"}]});
    const previous=matches.find(m=>m.active&&m.status==="active")||matches[0];
    let membership=previous,changed=false;
    if(!previous){
     membership=await tx.userMembership.create({data:{...exact,scopeKey:[role,"account:"+accountId,"school:"+request.schoolId,"branch:"+branchId].join("|"),active:true,status:"active",isDefault:false,acceptedAt:new Date(),createdByUserId:actor.id}});
     changed=true;
    }else if(!previous.active||previous.status!=="active"){
     membership=await tx.userMembership.update({where:{id:previous.id},data:{active:true,status:"active",acceptedAt:new Date(),suspendedAt:null,endedAt:null}});
     changed=true;
    }
    output.push({id:membership.id,userId:membership.userId,role:membership.role,schoolId:membership.schoolId,branchId:membership.branchId,active:membership.active,status:membership.status,changed,reactivated:Boolean(previous&&changed)});
   }
   return output;
  },{isolationLevel:"Serializable",timeout:20000});
 }catch(e){
  if(["P2002","P2034"].includes(String((e as {code?:string})?.code)))throw new ConflictException("Access changed while saving. Retry the branch access setup; existing assignments will be reused.");
  throw e;
 }
 for(const membership of result)if(membership.changed){
  realtime.emitMembershipsChanged({accountId,userId:membership.userId,membershipId:membership.id,action:membership.reactivated?"activated":"created",active:true,schoolId:request.schoolId,branchId,metadata:{operation:"branch-onboarding"}});
 }
 return {branchId,schoolId:request.schoolId,memberships:result};
}
