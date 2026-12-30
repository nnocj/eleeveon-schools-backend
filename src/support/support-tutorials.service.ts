import {BadRequestException,ForbiddenException,Injectable,NotFoundException} from "@nestjs/common";
import {PrismaService} from "../prisma/prisma.service";
import {requestMemberships} from "../auth/request-authorization";
import type {AuthUser} from "../common/auth-user";
import {normalizeRole,type AppRole} from "../common/roles";
import {randomUUID} from "node:crypto";
import {normalizeTutorialMedia,mediaReferences} from "./tutorial-media";
import {TutorialStorageService,tutorialFile} from "./tutorial-storage.service";
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function uuid(v:unknown){if(typeof v!=="string"||!UUID.test(v))throw new BadRequestException("Invalid tutorial or resource ID.");return v;}
const resourceSelect={id:true,tutorialId:true,name:true,mimeType:true,sizeBytes:true,status:true,createdAt:true,expiresAt:true} as const;
// The Owner portal is represented by both owner and super_admin in existing
// memberships. Keep ALL other portals distinct; never combine a user's roles.
function audienceRole(value:unknown):AppRole|undefined{
 if(typeof value!=="string")return undefined;
 const role=normalizeRole(value);
 return role==="super_admin"?"owner":role;
}
function audienceAliases(role:AppRole):string[]{
 if(role==="owner")return ["owner","super_admin","school_owner","account_owner"];
 if(role==="admin")return ["admin","school_admin"];
 if(role==="developer")return ["developer","appdeveloper","app_developer"];
 return [role];
}
function visibleTo(roles:unknown,role:AppRole):boolean{
 return Array.isArray(roles)&&(roles.length===0||roles.some(r=>audienceRole(r)===role));
}
@Injectable()
export class SupportTutorialsService{
 constructor(private readonly prisma:PrismaService,private readonly storage:TutorialStorageService){}
 // The query is only a membership selector, never an authorization claim.
 // Resolve it against the authenticated user's CURRENT server-side memberships.
 // Older callers and Independent online sign-in keep the verified JWT context.
 private async auth(a:AuthUser,requestedMembershipId?:unknown){
  if(!a.id||!a.accountId)throw new ForbiddenException();
  const memberships=requestMemberships(a,a.accountId,a.id)??await this.prisma.userMembership.findMany({where:{accountId:a.accountId,userId:a.id,active:true,status:"active",endedAt:null,suspendedAt:null},select:{id:true,role:true}});
  let selected:typeof memberships[number]|undefined;
  if(requestedMembershipId!==undefined){
   if(typeof requestedMembershipId!=="string"||!requestedMembershipId.trim()||requestedMembershipId.length>200)throw new ForbiddenException("Choose a valid workspace.");
   selected=memberships.find(m=>m.id===requestedMembershipId.trim());
  }else{
   const tokenRole=normalizeRole(a.activeRole??a.role);
   selected=a.activeMembershipId
    ?memberships.find(m=>m.id===a.activeMembershipId&&normalizeRole(m.role)===tokenRole)
    :memberships.find(m=>normalizeRole(m.role)===tokenRole);
  }
  const role=audienceRole(selected?.role);
  if(!selected||!role)throw new ForbiddenException("The selected workspace is no longer available. Choose an active workspace.");
  return {role,membershipId:selected.id,manage:a.accountId===process.env.ELEEVEON_PLATFORM_ACCOUNT_ID?.trim()&&role==="developer"};
 }
 private async manager(a:AuthUser,membershipId?:unknown){if(!(await this.auth(a,membershipId)).manage)throw new ForbiddenException();}
 private async tutorial(a:AuthUser,id:string,manage=false,membershipId?:unknown){
  const access=await this.auth(a,membershipId);if(manage&&!access.manage)throw new ForbiddenException();
  const row=await this.prisma.supportHelpTutorial.findUnique({where:{id:uuid(id)}});
  if(!row||(!manage&&(!row.published||!visibleTo(row.roles,access.role))))throw new NotFoundException("Tutorial not available.");
  return row;
 }
 async list(a:AuthUser,admin=false,membershipId?:unknown){
  const access=await this.auth(a,membershipId);if(admin&&!access.manage)throw new ForbiddenException();
  const found=await this.prisma.supportHelpTutorial.findMany({
   ...(admin?{}:{where:{published:true,OR:[{roles:{equals:[]} },...audienceAliases(access.role).map(role=>({roles:{array_contains:[role]}}))]}}),
   orderBy:[{category:"asc"},{title:"asc"}]
  });
  const rows=admin?found:found.filter(row=>row.published&&visibleTo(row.roles,access.role));
  // A new, empty catalogue still needs its resource registry before the developer
  // can publish uploaded files. Probe only on an explicit admin catalogue load.
  if(admin&&!rows.length)await this.prisma.supportHelpResource.findFirst({select:resourceSelect});
  const resources=rows.length?await this.prisma.supportHelpResource.findMany({where:{tutorialId:{in:rows.map(r=>r.id)},...(admin?{}:{status:"ready"})},select:resourceSelect,orderBy:{createdAt:"asc"}}):[];
  const grouped=new Map<string,typeof resources>();for(const r of resources){const group=grouped.get(r.tutorialId)||[];group.push(r);grouped.set(r.tutorialId,group);}
  return {workspaceMembershipId:access.membershipId,workspaceRole:access.role,tutorials:rows.map(row=>({...row,resources:grouped.get(row.id)||[]})),...(admin?{maxBytes:this.storage.maxBytes}:{})};
 }
 async save(a:AuthUser,b:Record<string,unknown>,membershipId?:unknown){
  await this.manager(a,membershipId);
  const str=(v:unknown,n:number)=>typeof v==="string"?v.trim().slice(0,n):"";
  const id=b.id?uuid(b.id):randomUUID(),title=str(b.title,180),category=str(b.category,100),instructions=str(b.instructions,20000),video=str(b.video,2000);
  if(!title||!category)throw new BadRequestException("Title and category are required.");
  if(video){try{if(new URL(video).protocol!=="https:")throw Error();}catch{throw new BadRequestException("Use an HTTPS video URL.");}}
  if(!Array.isArray(b.roles)||b.roles.some(r=>!audienceRole(r)))throw new BadRequestException("Invalid roles.");
  const roles=[...new Set(b.roles.map(r=>audienceRole(r)!))],published=b.published===true;
  if(published&&!instructions&&!video&&!await this.prisma.supportHelpResource.count({where:{tutorialId:id,status:"ready"}}))throw new BadRequestException("Add instructions, a video or an uploaded resource before publishing.");
  // Older clients omit media; preserve the previously saved configuration.
  const media=b.media===undefined?undefined:normalizeTutorialMedia(b.media,await this.prisma.supportHelpResource.findMany({where:{tutorialId:id,status:"ready"},select:{id:true,mimeType:true,status:true}}));
  const data={title,category,instructions,video,roles,published,...(media?{media}: {})};
  await this.prisma.supportHelpTutorial.upsert({where:{id},create:{id,...data},update:data});
  return {id};
 }
 async reserve(a:AuthUser,id:string,b:Record<string,unknown>,membershipId?:unknown){
  const row=await this.tutorial(a,id,true,membershipId);
  const file=tutorialFile(b,this.storage.maxBytes);
  const count=await this.prisma.supportHelpResource.count({where:{tutorialId:row.id}});
  if(count>=40)throw new BadRequestException("Remove an existing resource before uploading another (40 per tutorial).");
  const resourceId=randomUUID(),storageKey="tutorials/"+row.id+"/"+resourceId+"."+file.extension;
  const signedUrl=await this.storage.reserve(storageKey,file.sizeBytes,file.mimeType);
  const resource=await this.prisma.supportHelpResource.create({data:{id:resourceId,tutorialId:row.id,name:file.name,mimeType:file.mimeType,sizeBytes:file.sizeBytes,storageKey,createdBy:a.id,expiresAt:new Date(Date.now()+2*3600000+60000)},select:resourceSelect});
  return {resource,signedUrl};
 }
 async confirm(a:AuthUser,id:string,rid:string,membershipId?:unknown){
  await this.tutorial(a,id,true,membershipId);
  const resource=await this.prisma.supportHelpResource.findFirst({where:{id:uuid(rid),tutorialId:id}});
  if(!resource||resource.status==="deleting")throw new NotFoundException("Resource not available.");
  if(resource.status!=="ready"){
   await this.storage.verify(resource.storageKey,resource.sizeBytes,resource.mimeType);
   const result=await this.prisma.supportHelpResource.updateMany({where:{id:resource.id,tutorialId:id,status:"pending"},data:{status:"ready"}});
   if(!result.count)throw new BadRequestException("Resource changed. Reload the tutorial.");
  }
  return {ok:true};
 }
 async url(a:AuthUser,id:string,rid:string,download=false,membershipId?:unknown,admin=false){
  await this.tutorial(a,id,admin,membershipId);
  const resource=await this.prisma.supportHelpResource.findFirst({where:{id:uuid(rid),tutorialId:id,status:"ready"}});
  if(!resource)throw new NotFoundException("Resource not available.");
  // Only safe raster/audio/video are rendered inline; Office, PDF, ZIP and text download.
  const inline=/^(image|audio|video)\//.test(resource.mimeType)||resource.mimeType==="text/vtt";
  return {url:await this.storage.url(resource.storageKey,download||!inline?resource.name:undefined)};
 }
 async removeResource(a:AuthUser,id:string,rid:string,membershipId?:unknown){
  await this.tutorial(a,id,true,membershipId);
  const resource=await this.prisma.supportHelpResource.findFirst({where:{id:uuid(rid),tutorialId:id}});
  if(!resource)throw new NotFoundException("Resource not found.");
  // Revoke new links immediately. A signed upload URL cannot be revoked; clean
  // the underlying object only after its reservation expires to prevent orphan reuploads.
  if(resource.status==="ready"){
   const t=await this.prisma.supportHelpTutorial.findUnique({where:{id}});
   if(t&&mediaReferences(t.media,resource.id))throw new BadRequestException("Remove this file from the saved video versions before deleting it.");
   if(t?.published&&!t.instructions&&!t.video&&await this.prisma.supportHelpResource.count({where:{tutorialId:id,status:"ready"}})<=1)
    throw new BadRequestException("Unpublish this file-only tutorial before removing its last resource.");
  }
  await this.prisma.supportHelpResource.updateMany({where:{id:resource.id},data:{status:"deleting"}});
  if(resource.expiresAt.getTime()>Date.now())return {removed:false,pendingCleanup:true};
  await this.storage.remove(resource.storageKey);
  await this.prisma.supportHelpResource.deleteMany({where:{id:resource.id,status:"deleting"}});
  return {removed:true};
 }
 async remove(a:AuthUser,id:string,membershipId?:unknown){
  await this.tutorial(a,id,true,membershipId);
  await this.prisma.supportHelpTutorial.update({where:{id},data:{published:false,media:{}}});
  const resources=await this.prisma.supportHelpResource.findMany({where:{tutorialId:id}});
  for(const r of resources)await this.removeResource(a,id,r.id,membershipId);
  if(await this.prisma.supportHelpResource.count({where:{tutorialId:id}}))return {ok:false,pendingCleanup:true};
  await this.prisma.supportHelpTutorial.delete({where:{id}});
  return {ok:true};
 }
}
