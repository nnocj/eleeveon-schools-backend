import {validateStaffMutation} from './staffMutation';
import {projectRoster,scopeIdentity,validateAssignments,type StaffScope} from './staffProjection';
import * as bcrypt from 'bcryptjs';
import { HttpException, UnauthorizedException, Injectable, ForbiddenException, BadRequestException, ServiceUnavailableException, ConflictException } from '@nestjs/common';
import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import type { AuthUser } from '../common/auth-user';
const scope='https://www.googleapis.com/auth/drive.file';
@Injectable()
export class DriveService {
 constructor(private readonly prisma:PrismaService) {}
 private readonly recoveryAttempts = new Map<string,{count:number;until:number}>();
 async verifyRecovery(u:AuthUser,password:string,accountId:string){
  await this.authorize(u);
  if(accountId!==u.accountId) throw new ForbiddenException('Account mismatch');
  if(typeof password!=='string'||!password.length||Buffer.byteLength(password)>72) throw new BadRequestException('Invalid password input');
  const now=Date.now();
  for(const [key,v] of this.recoveryAttempts) if(v.until<=now) this.recoveryAttempts.delete(key);
  const key=u.id; const attempt=this.recoveryAttempts.get(key)??{count:0,until:now+600000};
  if(attempt.count>=5||(!this.recoveryAttempts.has(key)&&this.recoveryAttempts.size>=10000)) throw new HttpException('Too many recovery attempts; retry later',429);
  attempt.count++;this.recoveryAttempts.set(key,attempt);
  const user=await this.prisma.appUser.findUnique({where:{id:u.id},include:{account:true,memberships:true}});
  if(!user?.active||user.accountId!==u.accountId||user.account.status!=='active'||!user.memberships.some(m=>m.id===u.activeMembershipId&&m.accountId===accountId&&m.role==='super_admin'&&m.active&&m.status==='active'&&!m.endedAt&&!m.suspendedAt)) throw new ForbiddenException('Active Owner membership required');
  if(!(await bcrypt.compare(password,user.passwordHash))) throw new UnauthorizedException('Owner password verification failed');
  return {accountId, purpose:'empty-store-recovery', expiresAt:Date.now()+60000};
 }

 private env(name:string) { const v=process.env[name]; if(!v) throw new ServiceUnavailableException('Drive configuration unavailable'); return v; }
 private key(){const k=Buffer.from(this.env('DRIVE_TOKEN_ENCRYPTION_KEY'),'base64'); if(k.length!==32) throw new ServiceUnavailableException('Invalid Drive encryption configuration'); return k;}
 private seal(value:string,aad:string){const iv=randomBytes(12);const c=createCipheriv('aes-256-gcm',this.key(),iv);c.setAAD(Buffer.from(aad));const data=Buffer.concat([c.update(value,'utf8'),c.final()]);return [iv,c.getAuthTag(),data].map(b=>b.toString('base64url')).join('.');}
 private open(value:string,aad:string){const [iv,tag,data]=value.split('.').map(s=>Buffer.from(s,'base64url'));const d=createDecipheriv('aes-256-gcm',this.key(),iv);d.setAAD(Buffer.from(aad));d.setAuthTag(tag);return Buffer.concat([d.update(data),d.final()]).toString('utf8');}
 private id(accountId:string){return 'google-drive:'+accountId;}
 private async authorize(u:AuthUser){
  if(u.role!=='super_admin'||!u.activeMembershipId)throw new ForbiddenException('Owner access required');
  const user=await this.prisma.appUser.findUnique({where:{id:u.id},include:{account:true,memberships:true}});
  if(!user?.active||user.accountId!==u.accountId||user.account.status!=='active'||!user.memberships.some(m=>m.id===u.activeMembershipId&&m.accountId===u.accountId&&m.role==='super_admin'&&m.active&&m.status==='active'&&!m.endedAt&&!m.suspendedAt))throw new ForbiddenException('Active Owner membership required');
  const e=await this.prisma.accountEntitlement.findUnique({where:{accountId:u.accountId},include:{perpetualLicense:true}});
  const now=new Date();const l=e?.perpetualLicense;
  if(!e||e.status!=='active'||e.syncPolicy!=='platform_only'||!l||l.accountId!==u.accountId||l.status!=='active'||l.revokedAt||l.suspendedAt||(e.validFrom&&e.validFrom>now)||(e.validUntil&&e.validUntil<=now))throw new ForbiddenException('Active Independent entitlement required');
 }
 private async authorizeJournalKey(u:AuthUser){await this.authorize(u);}
 async provisionJournalKey(u:AuthUser,secret:string){
  await this.authorizeJournalKey(u);
  if(typeof secret!=='string'||!/^[a-f0-9]{64}$/i.test(secret))throw new BadRequestException('Invalid synchronization key');
  const id=this.id(u.accountId)+':journal-key-v1';
  const existing=await this.prisma.backupConnection.upsert({where:{id},create:{id,accountId:u.accountId,provider:'independent_journal_key',status:'active',credentialReference:this.seal(secret.toLowerCase(),id),updatedAt:new Date()},update:{}});
  if(existing.accountId!==u.accountId||existing.provider!=='independent_journal_key'||existing.status!=='active'||!existing.credentialReference||this.open(existing.credentialReference,id)!==secret.toLowerCase())throw new ConflictException('A different synchronization key is already provisioned');
  return {provisioned:true};
 }
 async retrieveJournalKey(u:AuthUser){
  await this.authorizeJournalKey(u);
  const id=this.id(u.accountId)+':journal-key-v1';
  const row=await this.prisma.backupConnection.findUnique({where:{id}});
  if(!row||row.accountId!==u.accountId||row.provider!=='independent_journal_key'||row.status!=='active'||!row.credentialReference)throw new ConflictException('Owner must provision the existing synchronization key first');
  return {accountId:u.accountId,secret:this.open(row.credentialReference,id)};
 }
 /** Staff readiness only: never returns account-wide keys or journal contents. */
 async staffSyncStatus(u:AuthUser){
  if(!u.activeMembershipId || !['branch_admin','teacher'].includes(u.role))throw new ForbiddenException('Staff membership required');
  const user=await this.prisma.appUser.findUnique({where:{id:u.id},include:{account:true,memberships:true}});
  const m=user?.memberships.find(m=>m.id===u.activeMembershipId&&m.accountId===u.accountId&&m.role===u.role&&m.active&&m.status==='active'&&!m.endedAt&&!m.suspendedAt);
  if(!user?.active||user.accountId!==u.accountId||user.account.status!=='active'||!m?.schoolId||!m.branchId||(m.role==='teacher'&&!m.teacherId))throw new ForbiddenException('Active scoped staff membership required');
  const e=await this.prisma.accountEntitlement.findUnique({where:{accountId:u.accountId},include:{perpetualLicense:true}});
  const now=new Date();const l=e?.perpetualLicense;
  if(!e||e.status!=='active'||e.syncPolicy!=='platform_only'||!l||l.accountId!==u.accountId||l.status!=='active'||l.revokedAt||l.suspendedAt||(e.validFrom&&e.validFrom>now)||(e.validUntil&&e.validUntil<=now))throw new ForbiddenException('Active Independent entitlement required');
  const edition=l.licenseEdition;
  if(edition!=='independent_essentials'&&edition!=='independent_multi_device')throw new ForbiddenException('Unsupported Independent edition');
  if(m.role==='teacher'&&edition!=='independent_multi_device')throw new ForbiddenException('Teacher synchronization requires Multi-device');
  const r=await this.row(u);
  return {accountId:u.accountId,membershipId:m.id,role:m.role,schoolId:m.schoolId,branchId:m.branchId,teacherId:m.teacherId,edition,connected:r?.status==='active'&&!!r.credentialReference,ready:false,reason:'scoped_record_gateway_required'};
 }
 private async teacherAssignments(scope:StaffScope){
  const id=this.id(scope.accountId)+':staff-assignment:'+scope.membershipId;
  const row=await this.prisma.backupConnection.findUnique({where:{id}});
  if(!row||row.accountId!==scope.accountId||row.provider!=='independent_staff_assignment'||row.status!=='active'||!row.credentialReference)throw new ForbiddenException('Teacher assignments not configured');
  const data=JSON.parse(this.open(row.credentialReference,id));
  if(data.scope!==scopeIdentity(scope))throw new ForbiddenException('Teacher assignment scope changed');
  return {revision:row.credentialReference,assignments:validateAssignments(data.assignments)};
 }
 async setTeacherAssignments(u:AuthUser,membershipId:string,input:unknown){
  await this.authorizeJournalKey(u);
  if(typeof membershipId!=='string'||!membershipId||membershipId.length>128)throw new BadRequestException('Invalid membership');
  const m=await this.prisma.userMembership.findUnique({where:{id:membershipId},include:{user:true}});
  if(!m||m.accountId!==u.accountId||m.role!=='teacher'||!m.active||m.status!=='active'||m.endedAt||m.suspendedAt||!m.user.active||m.user.accountId!==u.accountId||!m.schoolId||!m.branchId||!m.teacherId)throw new ForbiddenException('Active Teacher required');
  const scope:StaffScope={accountId:m.accountId,membershipId:m.id,role:m.role,schoolId:m.schoolId,branchId:m.branchId,teacherId:m.teacherId};
  let assignments;try{assignments=validateAssignments(input);}catch{throw new BadRequestException('Invalid assignments');}
  const id=this.id(u.accountId)+':staff-assignment:'+m.id;
  const credentialReference=this.seal(JSON.stringify({scope:scopeIdentity(scope),assignments}),id);
  await this.prisma.backupConnection.upsert({where:{id},create:{id,accountId:u.accountId,provider:'independent_staff_assignment',status:'active',credentialReference,updatedAt:new Date()},update:{credentialReference,status:'active',updatedAt:new Date()}});
  return {count:assignments.length};
 }
 /** Owner publishes a minimal roster under current staff permissions. */
 async publishStaffRoster(u:AuthUser,membershipId:string,records:unknown){
  await this.authorizeJournalKey(u);
  if(typeof membershipId!=='string'||membershipId.length>128)throw new BadRequestException('Invalid membership');
  const m=await this.prisma.userMembership.findUnique({where:{id:membershipId},include:{user:true}});
  if(!m||m.accountId!==u.accountId||!['branch_admin','teacher'].includes(m.role)||!m.active||m.status!=='active'||m.endedAt||m.suspendedAt||!m.user.active||m.user.accountId!==u.accountId||!m.schoolId||!m.branchId)throw new ForbiddenException('Active scoped staff membership required');
  const scope:StaffScope={accountId:m.accountId,membershipId:m.id,role:m.role,schoolId:m.schoolId,branchId:m.branchId,teacherId:m.teacherId};
  const grant=scope.role==='teacher'?await this.teacherAssignments(scope):null;
  let roster;try{roster=projectRoster(scope,records,grant?.assignments);}catch{throw new BadRequestException('Invalid scoped roster');}
  const tag=createHash('sha256').update(scopeIdentity(scope)).digest('hex');
  const encrypted=this.seal(JSON.stringify({scope:scopeIdentity(scope),expiresAt:Date.now()+3600000,assignmentRevision:grant?createHash('sha256').update(grant.revision).digest('hex'):null,roster}),tag);
  if(Buffer.byteLength(encrypted)>750000)throw new BadRequestException('Roster too large');
  const token=await this.ownerAccessToken(u);const boundary='staff_'+randomBytes(16).toString('hex');
  const metadata={name:'staff-roster-'+tag+'.json',mimeType:'application/octet-stream',appProperties:{eleeveonStaffRoster:tag}};
  const body=`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n${encrypted}\r\n--${boundary}--`;
  await this.google(token,'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',{method:'POST',headers:{'Content-Type':`multipart/related; boundary=${boundary}`},body});
  return {published:true,count:roster.length};
 }
 async readStaffRoster(u:AuthUser){
  const scope=await this.staffSyncStatus(u);
  const grant=scope.role==='teacher'?await this.teacherAssignments(scope):null;
  const identity=scopeIdentity(scope);const tag=createHash('sha256').update(identity).digest('hex');
  const token=await this.connectedAccessToken(u);
  const q=new URLSearchParams({q:`trashed = false and appProperties has { key='eleeveonStaffRoster' and value='${tag}' }`,fields:'files(id,size,appProperties)',pageSize:'1',orderBy:'createdTime desc'});
  const list=await (await this.google(token,'https://www.googleapis.com/drive/v3/files?'+q)).json() as {files?:{id:string;size:string;appProperties?:{eleeveonStaffRoster?:string}}[]};
  const f=list.files?.[0];if(!f)return {roster:[],published:false};
  if(f.appProperties?.eleeveonStaffRoster!==tag||!Number.isSafeInteger(Number(f.size))||Number(f.size)<1||Number(f.size)>750000||!/^[a-zA-Z0-9_-]{1,200}$/.test(f.id))throw new ForbiddenException('Invalid roster object');
  const res=await this.google(token,'https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(f.id)+'?alt=media');
  const reader=res.body?.getReader();if(!reader)throw new ServiceUnavailableException('Empty roster');const chunks:Uint8Array[]=[];let count=0;
  try{while(true){const r=await reader.read();if(r.done)break;count+=r.value.length;if(count>Number(f.size))throw new ServiceUnavailableException('Roster size mismatch');chunks.push(r.value);}}finally{await reader.cancel();}
  if(count!==Number(f.size))throw new ServiceUnavailableException('Roster size mismatch');
  const data=JSON.parse(this.open(Buffer.concat(chunks).toString('utf8'),tag));
  if(data.scope!==identity||!Number.isFinite(data.expiresAt)||data.expiresAt<=Date.now())return {roster:[],published:false};
  const current=await this.staffSyncStatus(u);if(scopeIdentity(current)!==identity)throw new ForbiddenException('Staff scope changed');
  if(grant){const latest=await this.teacherAssignments(current);if(latest.revision!==grant.revision||data.assignmentRevision!==createHash('sha256').update(latest.revision).digest('hex'))return {roster:[],published:false};
   const classes=new Set(latest.assignments.map(a=>a.classId));if(!Array.isArray(data.roster)||data.roster.some((r:any)=>!classes.has(r.currentClassId)))throw new ForbiddenException('Roster outside current assignments');}
  return {roster:data.roster,published:true,expiresAt:data.expiresAt};
 }
 /** Experimental proposal only: never directly modifies authoritative records. */
 async submitStaffMutation(u:AuthUser,input:unknown){
  const scope=await this.staffSyncStatus(u);
  const grant=scope.role==='teacher'?await this.teacherAssignments(scope):null;
  const roster=await this.readStaffRoster(u);
  if(!roster.published)throw new ForbiddenException('Current roster required');
  let mutation;try{mutation=validateStaffMutation(scope,input,roster.roster,grant?.assignments??[]);}catch{throw new BadRequestException('Invalid or unauthorized proposal');}
  const identity=scopeIdentity(scope);const current=await this.staffSyncStatus(u);
  if(scopeIdentity(current)!==identity)throw new ForbiddenException('Scope changed');
  if(grant&&(await this.teacherAssignments(current)).revision!==grant.revision)throw new ForbiddenException('Assignments changed');
  const tag=createHash('sha256').update(JSON.stringify([identity,mutation.id])).digest('hex');
  const accountTag=createHash('sha256').update(scope.accountId).digest('hex');
  const payload=JSON.stringify({scope:identity,mutation});
  const token=await this.connectedAccessToken(u);
  const q=new URLSearchParams({q:`trashed = false and appProperties has { key='eleeveonStaffProposal' and value='${tag}' }`,fields:'files(id,size)',pageSize:'2'});
  const list=await (await this.google(token,'https://www.googleapis.com/drive/v3/files?'+q)).json() as {files?:{id:string;size:string}[]};
  if(list.files?.length){for(const f of list.files){if(!/^[a-zA-Z0-9_-]{1,200}$/.test(f.id)||Number(f.size)>16000)throw new ConflictException('Invalid proposal receipt');const old=await (await this.google(token,'https://www.googleapis.com/drive/v3/files/'+f.id+'?alt=media')).text();if(this.open(old,tag)!==payload)throw new ConflictException('Proposal ID reused');}return {accepted:true,id:mutation.id};}
  const boundary='proposal_'+randomBytes(16).toString('hex');
  const metadata={name:'staff-proposal-'+tag+'.json',mimeType:'application/octet-stream',appProperties:{eleeveonStaffProposal:tag,eleeveonStaffProposalAccount:accountTag}};
  const body=`--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n${this.seal(payload,tag)}\r\n--${boundary}--`;
  await this.google(token,'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',{method:'POST',headers:{'Content-Type':`multipart/related; boundary=${boundary}`},body});
  return {accepted:true,id:mutation.id};
 }
 /** Recheck the original submitter against live membership, entitlement and roster.
  * This is a point-in-time check, not permission to commit later without rechecking. */
 private async revalidateStoredProposal(owner:AuthUser, identity:unknown[], mutation:unknown){
  if(identity.length!==6||identity[0]!==owner.accountId||typeof identity[1]!=='string')throw new ForbiddenException('Invalid proposal scope');
  const m=await this.prisma.userMembership.findUnique({where:{id:identity[1]},include:{user:true}});
  if(!m||m.accountId!==owner.accountId||(m.role!=='teacher'&&m.role!=='branch_admin'))throw new ForbiddenException('Staff membership unavailable');
  const actor:AuthUser={id:m.userId,email:m.user.email,accountId:m.accountId,role:m.role,activeMembershipId:m.id};
  const current=await this.staffSyncStatus(actor);
  if(scopeIdentity(current)!==JSON.stringify(identity))throw new ForbiddenException('Staff scope changed');
  const grant=current.role==='teacher'?await this.teacherAssignments(current):null;
  const roster=await this.readStaffRoster(actor);
  if(!roster.published)throw new ForbiddenException('Current roster required');
  try{validateStaffMutation(current,mutation,roster.roster,grant?.assignments??[]);}catch{throw new ForbiddenException('Proposal outside current roster or assignments');}
  const latest=await this.staffSyncStatus(actor);
  if(scopeIdentity(latest)!==scopeIdentity(current))throw new ForbiddenException('Staff scope changed');
  if(grant&&(await this.teacherAssignments(latest)).revision!==grant.revision)throw new ForbiddenException('Assignments changed');
 }
 async verifyStaffProposal(u:AuthUser,tag:string){
  await this.authorizeJournalKey(u);
  if(typeof tag!=='string'||!/^[a-f0-9]{64}$/.test(tag))throw new BadRequestException('Invalid proposal tag');
  const token=await this.ownerAccessToken(u);
  const accountTag=this.journalTag(u);
  const q=new URLSearchParams({q:`trashed = false and appProperties has { key='eleeveonStaffProposalAccount' and value='${accountTag}' } and appProperties has { key='eleeveonStaffProposal' and value='${tag}' }`,fields:'nextPageToken,files(id,size)',pageSize:'2'});
  const list=await (await this.google(token,'https://www.googleapis.com/drive/v3/files?'+q)).json() as {nextPageToken?:string;files?:{id:string;size:string}[]};
  if(list.nextPageToken||list.files?.length!==1)throw new ConflictException('Proposal missing or ambiguous');
  const file=list.files[0];
  if(!/^[a-zA-Z0-9_-]{1,200}$/.test(file.id)||!Number.isSafeInteger(Number(file.size))||Number(file.size)<1||Number(file.size)>16000)throw new ConflictException('Invalid proposal metadata');
  const raw=await (await this.google(token,'https://www.googleapis.com/drive/v3/files/'+file.id+'?alt=media')).text();
  if(Buffer.byteLength(raw)!==Number(file.size))throw new ConflictException('Proposal size mismatch');
  const data=JSON.parse(this.open(raw,tag));const identity=JSON.parse(data.scope);
  if(!Array.isArray(identity)||identity[0]!==u.accountId||typeof data.mutation?.id!=='string'||createHash('sha256').update(JSON.stringify([data.scope,data.mutation.id])).digest('hex')!==tag)throw new ForbiddenException('Proposal identity mismatch');
  await this.revalidateStoredProposal(u,identity,data.mutation);
  await this.authorizeJournalKey(u);
  return {tag,scope:identity,mutation:data.mutation,permissionCheckedAt:new Date().toISOString()};
 }
 /** Owner-only review inbox. No proposal is applied by this endpoint. */
 async listStaffProposals(u:AuthUser,page?:string){
  await this.authorizeJournalKey(u);
  if(page&&(typeof page!=='string'||page.length>2048))throw new BadRequestException('Invalid page token');
  const token=await this.ownerAccessToken(u);
  const accountTag=createHash('sha256').update(u.accountId).digest('hex');
  const q=new URLSearchParams({q:`trashed = false and appProperties has { key='eleeveonStaffProposalAccount' and value='${accountTag}' }`,fields:'nextPageToken,files(id,size,appProperties)',pageSize:'25'});
  if(page)q.set('pageToken',page);
  const list=await (await this.google(token,'https://www.googleapis.com/drive/v3/files?'+q)).json() as {nextPageToken?:string;files?:{id:string;size:string;appProperties?:Record<string,string>}[]};
  const proposals: Array<{tag: string; scope: any[]; mutation: any; status: string; permissionStatus: 'verified' | 'blocked'; permissionCheckedAt: string}> = [];
  for(const f of list.files??[]){
   const tag=f.appProperties?.eleeveonStaffProposal;
   if(!tag||!/^[a-f0-9]{64}$/.test(tag)||f.appProperties?.eleeveonStaffProposalAccount!==accountTag||!/^[a-zA-Z0-9_-]{1,200}$/.test(f.id)||!Number.isSafeInteger(Number(f.size))||Number(f.size)<1||Number(f.size)>16000)throw new ConflictException('Invalid proposal metadata');
   const raw=await (await this.google(token,'https://www.googleapis.com/drive/v3/files/'+f.id+'?alt=media')).text();
   if(Buffer.byteLength(raw)!==Number(f.size))throw new ConflictException('Proposal size mismatch');
   const data=JSON.parse(this.open(raw,tag));const identity=JSON.parse(data.scope);
   if(!Array.isArray(identity)||identity[0]!==u.accountId||typeof data.mutation?.id!=='string'||createHash('sha256').update(JSON.stringify([data.scope,data.mutation.id])).digest('hex')!==tag)throw new ForbiddenException('Proposal identity mismatch');
   let permissionStatus:'verified'|'blocked'='verified';
   try{await this.revalidateStoredProposal(u,identity,data.mutation);}catch(error){if(!(error instanceof ForbiddenException))throw error;permissionStatus='blocked';}
   proposals.push({tag,scope:identity,mutation:data.mutation,status:'unvalidated',permissionStatus,permissionCheckedAt:new Date().toISOString()});
  }
  await this.authorizeJournalKey(u);
  return {proposals,nextPageToken:list.nextPageToken??null};
 }
 private async row(u:AuthUser){return this.prisma.backupConnection.findUnique({where:{id:this.id(u.accountId)}});}
 async status(u:AuthUser){await this.authorize(u);const r=await this.row(u);return {connected:r?.status==='active'&&!!r.credentialReference,status:r?.status??'disconnected',lastValidatedAt:r?.lastValidatedAt??null};}
 async begin(u:AuthUser){await this.authorize(u);this.key();const client=this.env('DRIVE_OAUTH_CLIENT_ID'),redirect=this.env('DRIVE_OAUTH_REDIRECT_URI');this.env('DRIVE_OAUTH_CLIENT_SECRET');const nonce=randomBytes(32).toString('base64url'), verifier=randomBytes(48).toString('base64url');const id=this.id(u.accountId)+':pending';const metadata={nonceHash:createHash('sha256').update(nonce).digest('hex'),userId:u.id,expires:Date.now()+600000};const credentialReference=this.seal(verifier,id);await this.prisma.backupConnection.upsert({where:{id},create:{id,accountId:u.accountId,provider:'google_drive_oauth_pending',status:'pending',updatedAt:new Date(),metadata,credentialReference},update:{status:'pending',metadata,credentialReference,updatedAt:new Date()}});const q=new URLSearchParams({client_id:client,redirect_uri:redirect,response_type:'code',scope,access_type:'offline',prompt:'consent',state:nonce,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'});return {authorizationUrl:'https://accounts.google.com/o/oauth2/v2/auth?'+q};}
 private async token(params:Record<string,string>){let res:Response;try{res=await fetch('https://oauth2.googleapis.com/token',{method:'POST',body:new URLSearchParams({...params,client_id:this.env('DRIVE_OAUTH_CLIENT_ID'),client_secret:this.env('DRIVE_OAUTH_CLIENT_SECRET')}),signal:AbortSignal.timeout(15000)});}catch{throw new ServiceUnavailableException('Google token service unavailable');}const t=await res.json() as {access_token?:string;refresh_token?:string;scope?:string;error?:string};if(!res.ok||!t.access_token){if(t.error==='invalid_grant') throw new ConflictException('Google authorization expired or revoked; reconnect required');throw new ServiceUnavailableException('Google token exchange failed');}return t;}
 async complete(u:AuthUser,code:string,state:string){await this.authorize(u);if(typeof code!=='string'||typeof state!=='string'||code.length>4096||state.length>128)throw new BadRequestException('Invalid OAuth response');const id=this.id(u.accountId)+':pending';const p=await this.prisma.backupConnection.findUnique({where:{id}});const m=p?.metadata as {nonceHash?:string;userId?:string;expires?:number}|null;if(!p||p.status!=='pending'||!p.credentialReference||!m||m.userId!==u.id||!m.expires||m.expires<Date.now()||m.nonceHash!==createHash('sha256').update(state).digest('hex'))throw new BadRequestException('Invalid or expired OAuth state');const verifier=this.open(p.credentialReference,id);const consumed=await this.prisma.backupConnection.updateMany({where:{id,status:'pending',credentialReference:p.credentialReference},data:{status:'consumed',credentialReference:null,metadata:{},updatedAt:new Date()}});if(consumed.count!==1)throw new ConflictException('OAuth state already used');const t=await this.token({grant_type:'authorization_code',code,code_verifier:verifier,redirect_uri:this.env('DRIVE_OAUTH_REDIRECT_URI')});if(!t.refresh_token||!t.scope?.split(' ').includes(scope))throw new BadRequestException('Google did not grant persistent Drive access');await this.authorize(u);const key=this.id(u.accountId);const credentialReference=this.seal(t.refresh_token,key);await this.prisma.backupConnection.upsert({where:{id:key},create:{id:key,accountId:u.accountId,provider:'google_drive',status:'active',credentialReference,updatedAt:new Date(),lastValidatedAt:new Date()},update:{status:'active',credentialReference,connectedAt:new Date(),disconnectedAt:null,lastValidatedAt:new Date(),updatedAt:new Date()}});return {connected:true};}
 // Server-only; never expose Google credentials through a controller.
 async ownerAccessToken(u:AuthUser){await this.authorize(u);return this.connectedAccessToken(u);}
 private async connectedAccessToken(u:AuthUser){const r=await this.row(u);if(!r||r.status!=='active'||!r.credentialReference)throw new ConflictException('Connect Google Drive first');const t=await this.token({grant_type:'refresh_token',refresh_token:this.open(r.credentialReference,r.id)});const changed=await this.prisma.backupConnection.updateMany({where:{id:r.id,status:'active',credentialReference:r.credentialReference},data:{lastValidatedAt:new Date(),updatedAt:new Date(),...(t.refresh_token?{credentialReference:this.seal(t.refresh_token,r.id)}:{})}});if(changed.count!==1)throw new ConflictException('Drive connection changed; retry');return t.access_token!;}
 private prefix(u:AuthUser){return 'eleeveon-'+u.accountId.replace(/[^a-zA-Z0-9_-]/g,'_').slice(0,100)+'-';}
 private async google(token:string,url:string,init:RequestInit={}){const res=await fetch(url,{...init,headers:{...init.headers,Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(30000)});if(!res.ok)throw new ServiceUnavailableException(`Google Drive request failed (${res.status})`);return res;}
 async listBackups(u:AuthUser){const token=await this.ownerAccessToken(u);const q=new URLSearchParams({q:`trashed = false and name contains '${this.prefix(u)}'`,fields:'files(id,name,createdTime,size),nextPageToken',pageSize:'100',orderBy:'createdTime desc'});const data=await (await this.google(token,'https://www.googleapis.com/drive/v3/files?'+q)).json() as {files?:{id:string;name:string}[]};return (data.files??[]).filter(f=>f.name.startsWith(this.prefix(u))&&f.name.endsWith('.eleeveonbak'));}
 async downloadBackup(u:AuthUser,id:string){if(!/^[a-zA-Z0-9_-]{1,200}$/.test(id))throw new BadRequestException('Invalid file ID');const token=await this.ownerAccessToken(u);const url='https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(id);const meta=await (await this.google(token,url+'?fields=name,trashed,size')).json() as {name:string;trashed:boolean;size?:string};if(meta.trashed||!meta.name.startsWith(this.prefix(u))||!meta.name.endsWith('.eleeveonbak'))throw new ForbiddenException('Backup outside account scope');if(!meta.size||Number(meta.size)>1500000)throw new BadRequestException('Backup exceeds current gateway limit');return {encrypted:await (await this.google(token,url+'?alt=media')).text()};}
 async uploadBackup(u:AuthUser,encrypted:string){if(typeof encrypted!=='string'||Buffer.byteLength(encrypted)>1500000)throw new BadRequestException('Backup exceeds current 1.5 MB gateway limit');let a:any;try{a=JSON.parse(encrypted);}catch{throw new BadRequestException('Invalid encrypted archive');}if(a?.format!=='eleeveon-independent-encrypted'||a.version!==1||a.cipher!=='AES-256-GCM'||a.kdf!=='PBKDF2-SHA256'||a.iterations!==310000||typeof a.payload!=='string'||typeof a.salt!=='string'||typeof a.iv!=='string')throw new BadRequestException('Invalid encrypted archive');const token=await this.ownerAccessToken(u);const name=this.prefix(u)+new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomBytes(8).toString('hex')+'.eleeveonbak';const boundary='eleeveon_'+randomBytes(16).toString('hex');const body=`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({name,mimeType:'application/octet-stream'})}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n${encrypted}\r\n--${boundary}--`;return (await this.google(token,'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name',{method:'POST',headers:{'Content-Type':`multipart/related; boundary=${boundary}`},body})).json();}
 private readonly transfers = new Map<string,{url:string;account:string;user:string;size:number;name:string;expires:number;busy:boolean;file?:{id:string;name:string;size:string}}>();
 private readonly maxTransfer = 256*1024*1024;
 async startTransfer(u:AuthUser,size:number){
  const token=await this.ownerAccessToken(u);
  if(!Number.isSafeInteger(size)||size<1||size>this.maxTransfer)throw new BadRequestException('Invalid backup size (maximum 256 MiB)');
  for(const [id,t] of this.transfers)if(t.expires<Date.now()&&!t.busy)this.transfers.delete(id);
  if(this.transfers.size>=500||[...this.transfers.values()].filter(t=>t.account===u.accountId&&!t.file).length>=3)throw new ConflictException('Too many active transfers');
  const name=this.prefix(u)+new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomBytes(8).toString('hex')+'.eleeveonbak';
  const res=await this.google(token,'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size',{method:'POST',headers:{'Content-Type':'application/json','X-Upload-Content-Type':'application/octet-stream','X-Upload-Content-Length':String(size)},body:JSON.stringify({name,mimeType:'application/octet-stream'})});
  const url=res.headers.get('location');if(!url||new URL(url).origin!=='https://www.googleapis.com')throw new ServiceUnavailableException('Invalid Google upload session');
  const id=randomBytes(24).toString('hex');this.transfers.set(id,{url,account:u.accountId,user:u.id,size,name,expires:Date.now()+3600000,busy:false});return {id};
 }
 private async transfer(u:AuthUser,id:string){await this.authorize(u);const t=this.transfers.get(id);if(!t||t.account!==u.accountId||t.user!==u.id||t.expires<Date.now())throw new ForbiddenException('Transfer unavailable; restart upload');const r=await this.row(u);if(r?.status!=='active'||!r.credentialReference)throw new ConflictException('Drive disconnected');return t;}
 async sendChunk(u:AuthUser,id:string,offset:number,data?:string){
  const t=await this.transfer(u,id);if(t.file)return {offset:t.size,file:t.file};if(t.busy)throw new ConflictException('Transfer busy');
  const probe=data===undefined;let bytes=Buffer.alloc(0);
  if(!probe){if(typeof data!=='string'||data.length>1400000||!/^[A-Za-z0-9+/]*={0,2}$/.test(data))throw new BadRequestException('Invalid chunk');bytes=Buffer.from(data,'base64');if(!Number.isSafeInteger(offset)||offset<0||offset%262144!==0||bytes.length<1||bytes.length>1048576||offset+bytes.length>t.size||(offset+bytes.length<t.size&&bytes.length%262144!==0))throw new BadRequestException('Invalid chunk range');}
  t.busy=true;try{const res=await fetch(t.url,{method:'PUT',redirect:'error',headers:{'Content-Length':String(bytes.length),'Content-Range':probe?`bytes */${t.size}`:`bytes ${offset}-${offset+bytes.length-1}/${t.size}`,'Content-Type':'application/octet-stream'},body:new Uint8Array(bytes),signal:AbortSignal.timeout(30000)});
   if(res.status===308){const range=res.headers.get('range');const m=range?.match(/^bytes=0-(\d+)$/);return {offset:m?Number(m[1])+1:0};}
   if(res.ok){const file=await res.json() as {id:string;name:string;size:string};if(file.name!==t.name||Number(file.size)!==t.size||!file.id)throw new ServiceUnavailableException('Upload metadata mismatch');t.file=file;return {offset:t.size,file};}
   throw new ServiceUnavailableException('Google upload failed ('+res.status+')');
  }finally{t.busy=false;}
 }
 async cancelTransfer(u:AuthUser,id:string){const t=await this.transfer(u,id);if(t.busy)throw new ConflictException('Transfer busy; retry cancellation');this.transfers.delete(id);try{await fetch(t.url,{method:'DELETE',redirect:'error',signal:AbortSignal.timeout(10000)});}catch{}return {cancelled:true};}
 async downloadChunk(u:AuthUser,id:string,offset:number){
  if(!/^[a-zA-Z0-9_-]{1,200}$/.test(id)||!Number.isSafeInteger(offset)||offset<0)throw new BadRequestException('Invalid download range');
  const token=await this.ownerAccessToken(u);const url='https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(id);
  const meta=await (await this.google(token,url+'?fields=name,trashed,size,md5Checksum,version')).json() as {name:string;trashed:boolean;size:string;md5Checksum?:string;version:string};const size=Number(meta.size);
  if(meta.trashed||!meta.name.startsWith(this.prefix(u))||!meta.name.endsWith('.eleeveonbak'))throw new ForbiddenException('Backup outside account scope');
  if(!Number.isSafeInteger(size)||size<1||size>this.maxTransfer||offset>=size)throw new BadRequestException('Invalid backup size or offset');const end=Math.min(size,offset+1048576)-1;
  const res=await this.google(token,url+'?alt=media',{headers:{Range:`bytes=${offset}-${end}`}});
  if(res.status!==206||res.headers.get('content-range')!==`bytes ${offset}-${end}/${size}`){await res.body?.cancel();throw new ServiceUnavailableException('Invalid Google download range');}
  const reader=res.body?.getReader();if(!reader)throw new ServiceUnavailableException('Empty download');const chunks:Uint8Array[]=[];let count=0;try{while(true){const r=await reader.read();if(r.done)break;count+=r.value.length;if(count>end-offset+1)throw new ServiceUnavailableException('Oversized chunk');chunks.push(r.value);}}finally{await reader.cancel();}if(count!==end-offset+1)throw new ServiceUnavailableException('Incomplete download');return {data:Buffer.concat(chunks).toString('base64'),size,version:meta.version};
 }
 // Immutable, account-tagged encrypted journal objects; separate from manual backups.
 private journalTag(u:AuthUser){return createHash('sha256').update(u.accountId).digest('hex');}
 async journalList(u:AuthUser,page?:string){
  const token=await this.ownerAccessToken(u);const tag=this.journalTag(u);
  const q=new URLSearchParams({q:`trashed = false and appProperties has { key='eleeveonJournal' and value='${tag}' }`,fields:'nextPageToken,files(id,name,size,createdTime,appProperties)',pageSize:'100',orderBy:'createdTime asc'});
  if(page){if(typeof page!=='string'||page.length>2048)throw new BadRequestException('Invalid page');q.set('pageToken',page);}
  return (await this.google(token,'https://www.googleapis.com/drive/v3/files?'+q)).json();
 }
 // Durable exclusive writer registration. No automatic takeover: an abandoned
 // writer may still hold unuploaded authoritative changes in IndexedDB.
 private writerDigest(secret:string){
  if(typeof secret!=='string'||!/^[a-f0-9]{64}$/.test(secret))throw new ForbiddenException('Writer credential required');
  return createHash('sha256').update(secret).digest('hex');
 }
 async claimJournalWriter(u:AuthUser,secret:string){
  await this.authorizeJournalKey(u);
  const digest=this.writerDigest(secret), id=this.id(u.accountId)+':journal-writer-v1';
  const row=await this.prisma.backupConnection.upsert({where:{id},create:{id,accountId:u.accountId,provider:'independent_journal_writer',status:'active',credentialReference:digest,updatedAt:new Date()},update:{}});
  if(row.accountId!==u.accountId||row.provider!=='independent_journal_writer'||row.status!=='active'||row.credentialReference!==digest)throw new ConflictException('Another authoritative writer is registered; recovery required');
  const now=new Date();
  const renewed=await this.prisma.backupConnection.updateMany({where:{id,accountId:u.accountId,provider:'independent_journal_writer',status:'active',credentialReference:digest,schemaVersion:row.schemaVersion},data:{updatedAt:now}});
  if(renewed.count!==1)throw new ConflictException('Writer registration changed');
  return {registered:true,generation:row.schemaVersion,leaseExpiresAt:new Date(now.getTime()+120000).toISOString()};
 }
 /** Read-only recovery status; never registers or renews a writer. */
 async journalWriterStatus(u:AuthUser,secret?:string){
  await this.authorizeJournalKey(u);
  const digest=secret===undefined?undefined:this.writerDigest(secret);
  const id=this.id(u.accountId)+':journal-writer-v1';
  const row=await this.prisma.backupConnection.findUnique({where:{id}});
  if(row&&(row.accountId!==u.accountId||row.provider!=='independent_journal_writer'||row.status!=='active'))throw new ConflictException('Invalid writer registration');
  const pending=await this.prisma.backupConnection.count({where:{accountId:u.accountId,provider:'independent_journal_upload',status:{not:'completed'}}});
  return {registered:!!row,credentialMatches:!!row&&digest!==undefined&&row.credentialReference===digest,generation:row?.schemaVersion??null,leaseExpiresAt:row?new Date(row.updatedAt.getTime()+120000).toISOString():null,pendingReservations:pending,transferEnabled:process.env.INDEPENDENT_WRITER_TRANSFER_TEST_ACCOUNT===u.accountId};
 }
 // Cooperative transfer only: the current writer must attest that its local queues are drained.
 async transferJournalWriter(u:AuthUser,secret:string,generation:number,targetDigest:string,queuesDrained:boolean){
  await this.authorizeJournalKey(u);
  if(process.env.INDEPENDENT_WRITER_TRANSFER_TEST_ACCOUNT!==u.accountId)throw new ForbiddenException('Writer transfer is disabled for this account');
  const digest=this.writerDigest(secret), id=this.id(u.accountId)+':journal-writer-v1';
  if(queuesDrained!==true||!Number.isSafeInteger(generation)||generation<1||generation>=2147483647||typeof targetDigest!=='string'||!/^[a-f0-9]{64}$/.test(targetDigest)||targetDigest===digest)throw new BadRequestException('Invalid cooperative writer transfer');
  return this.prisma.$transaction(async tx=>{
   const locked=await tx.backupConnection.updateMany({where:{id,accountId:u.accountId,provider:'independent_journal_writer',status:'active',credentialReference:digest,schemaVersion:generation,updatedAt:{gt:new Date(Date.now()-120000)}},data:{schemaVersion:generation}});
   if(locked.count!==1)throw new ConflictException('Writer lease or generation changed');
   const pending=await tx.backupConnection.count({where:{accountId:u.accountId,provider:'independent_journal_upload',status:{not:'completed'}}});
   if(pending)throw new ConflictException('Unresolved upload reservations prevent transfer');
   await tx.backupConnection.update({where:{id},data:{credentialReference:targetDigest,schemaVersion:generation+1,updatedAt:new Date(0)}});
   return {generation:generation+1,registered:true};
  });
 }
 /** Explicit loss-acknowledged recovery, restricted to an isolated test account. */
 async recoverAbandonedJournalWriter(u:AuthUser,password:string,generation:number,targetSecret:string,acknowledgement:string){
  await this.authorizeJournalKey(u);
  if(process.env.INDEPENDENT_WRITER_TRANSFER_TEST_ACCOUNT!==u.accountId)throw new ForbiddenException('Writer recovery disabled');
  if(acknowledgement!=='LOCAL_ONLY_RECORDS_MAY_BE_LOST'||!Number.isSafeInteger(generation)||generation<1||generation>=2147483647)throw new BadRequestException('Explicit recovery acknowledgement and generation required');
  const targetDigest=this.writerDigest(targetSecret), id=this.id(u.accountId)+':journal-writer-v1';
  await this.verifyRecovery(u,password,u.accountId);
  return this.prisma.$transaction(async tx=>{
   const locked=await tx.backupConnection.updateMany({where:{id,accountId:u.accountId,provider:'independent_journal_writer',status:'active',schemaVersion:generation,credentialReference:{not:targetDigest},updatedAt:{lte:new Date(Date.now()-120000)}},data:{schemaVersion:generation}});
   if(locked.count!==1)throw new ConflictException('Writer still active or generation changed');
   const pending=await tx.backupConnection.count({where:{accountId:u.accountId,provider:'independent_journal_upload',status:{not:'completed'}}});
   if(pending)throw new ConflictException('Unresolved upload reservations prevent recovery');
   await tx.backupConnection.update({where:{id},data:{credentialReference:targetDigest,schemaVersion:generation+1,updatedAt:new Date(0),metadata:{recoveryType:'abandoned-writer',previousGeneration:generation,acknowledgedBy:u.id,recoveredAt:new Date().toISOString(),localOnlyLossAcknowledged:true}}});
   return {registered:true,generation:generation+1};
  });
 }
 private async requireJournalWriter(u:AuthUser,secret:string,generation:number){
  await this.authorizeJournalKey(u);
  const digest=this.writerDigest(secret);
  const row=await this.prisma.backupConnection.findUnique({where:{id:this.id(u.accountId)+':journal-writer-v1'}});
  if(!row||row.accountId!==u.accountId||row.provider!=='independent_journal_writer'||row.status!=='active'||row.credentialReference!==digest)throw new ForbiddenException('Registered authoritative writer required');
  if(!Number.isSafeInteger(generation)||generation<1||row.schemaVersion!==generation)throw new ForbiddenException('Stale writer generation');
  if(Date.now()-row.updatedAt.getTime()>=120000)throw new ForbiddenException('Writer lease expired; renew registration');
 }
 async journalPut(u:AuthUser,id:string,encrypted:string,writer:string,proposalTag?:string,generation?:number){
  await this.requireJournalWriter(u,writer,generation ?? 0);
  if(typeof id!=='string'||!/^[a-f0-9]{64}$/.test(id)||typeof encrypted!=='string'||Buffer.byteLength(encrypted)>1000000||createHash('sha256').update(encrypted).digest('hex')!==id)throw new BadRequestException('Invalid journal object');
  let envelope:any;try{envelope=JSON.parse(encrypted);}catch{throw new BadRequestException('Invalid journal envelope');}
  if(![1,2].includes(envelope?.version)||envelope?.format!=='eleeveon-journal'||typeof envelope.iv!=='string'||typeof envelope.payload!=='string')throw new BadRequestException('Invalid journal envelope');
  if(envelope.version===2 && (typeof proposalTag!=='string'||!/^[a-f0-9]{64}$/.test(proposalTag)))throw new BadRequestException('Proposal tag required for version 2 journal');
  if(envelope.version===1 && proposalTag!==undefined)throw new BadRequestException('Unexpected proposal tag');
  const token=await this.ownerAccessToken(u);const tag=this.journalTag(u);const boundary='journal_'+randomBytes(16).toString('hex');
  const reservationId=this.id(u.accountId)+':journal-upload-v1:'+(proposalTag?'proposal:'+proposalTag:'digest:'+id);
  const writerId=this.id(u.accountId)+':journal-writer-v1';
  const writerDigest=this.writerDigest(writer);
  // Serialize reservation creation against future writer transfer using the writer row.
  const lockWriter=async (tx: Pick<PrismaService,'backupConnection'>)=>{
   const locked=await tx.backupConnection.updateMany({where:{id:writerId,accountId:u.accountId,provider:'independent_journal_writer',status:'active',credentialReference:writerDigest,schemaVersion:generation ?? 0,updatedAt:{gt:new Date(Date.now()-120000)}},data:{schemaVersion:generation ?? 0}});
   if(locked.count!==1)throw new ForbiddenException('Writer lease or generation changed');
  };
  const finish=async(fileId:string)=>{
   await this.prisma.$transaction(async tx=>{
    await lockWriter(tx);
    const row=await tx.backupConnection.findUnique({where:{id:reservationId}});
    if(row){
     if(row.accountId!==u.accountId||row.provider!=='independent_journal_upload'||row.credentialReference!==id||row.externalAccountId!==fileId||!['active','completed'].includes(row.status))throw new ConflictException('Conflicting upload completion evidence');
     await tx.backupConnection.update({where:{id:reservationId},data:{status:'completed',lastValidatedAt:new Date(),updatedAt:new Date()}});
    }
   });
   return {id:fileId};
  };
  const query=new URLSearchParams({q:`trashed = false and appProperties has { key='eleeveonJournal' and value='${tag}' } and appProperties has { key='journalDigest' and value='${id}' }`,fields:'nextPageToken,files(id)',pageSize:'100'});
  const existing=await (await this.google(token,'https://www.googleapis.com/drive/v3/files?'+query)).json() as {files?:{id:string}[];nextPageToken?:string};
  if(existing.nextPageToken)throw new ConflictException('Too many duplicate journal objects');
  const prior=await this.prisma.backupConnection.findUnique({where:{id:reservationId}});
  if(prior&&(prior.accountId!==u.accountId||prior.provider!=='independent_journal_upload'||prior.credentialReference!==id||!prior.externalAccountId||!['active','completed'].includes(prior.status)))throw new ConflictException('Conflicting journal upload reservation');
  for(const file of existing.files??[]){const verified=await this.journalGet(u,file.id);if(verified.digest!==id||verified.encrypted!==encrypted)throw new ConflictException('Existing journal content mismatch');}
  if(existing.files?.length){
   const match=prior?existing.files.find(f=>f.id===prior.externalAccountId):existing.files[0];
   if(!match)throw new ConflictException('Reserved file differs from published journal');
   return finish(match.id);
  }
  // A completed reservation must never recreate a deleted or missing Drive file.
  if(prior?.status==='completed'){
   const verified=await this.journalGet(u,prior.externalAccountId!);
   if(verified.digest!==id||verified.encrypted!==encrypted)throw new ConflictException('Completed journal content mismatch');
   return finish(prior.externalAccountId!);
  }
  if(proposalTag){
   const proposalQuery=new URLSearchParams({q:`trashed = false and appProperties has { key='eleeveonJournal' and value='${tag}' } and appProperties has { key='journalProposalTag' and value='${proposalTag}' }`,fields:'nextPageToken,files(id,appProperties)',pageSize:'2'});
   const committed=await (await this.google(token,'https://www.googleapis.com/drive/v3/files?'+proposalQuery)).json() as {files?:{id:string;appProperties?:Record<string,string>}[];nextPageToken?:string};
   if(committed.nextPageToken||committed.files?.length)throw new ConflictException('Proposal already published; reconcile authoritative journal before retry');
   await this.verifyStaffProposal(u,proposalTag);
  }
  let allocated=prior?.externalAccountId;
  if(!allocated){
   const generated=await (await this.google(token,'https://www.googleapis.com/drive/v3/files/generateIds?count=1&space=drive&type=files')).json() as {ids?:string[]};
   allocated=generated.ids?.[0];
  }
  if(!allocated||!/^[a-zA-Z0-9_-]{1,200}$/.test(allocated))throw new ServiceUnavailableException('Drive did not allocate a journal ID');
  const reservation=await this.prisma.$transaction(async tx=>{
   await lockWriter(tx);
   return tx.backupConnection.upsert({where:{id:reservationId},create:{id:reservationId,accountId:u.accountId,provider:'independent_journal_upload',status:'active',credentialReference:id,externalAccountId:allocated,schemaVersion:generation ?? 0,updatedAt:new Date()},update:{}});
  });
  if(reservation.accountId!==u.accountId||reservation.provider!=='independent_journal_upload'||!['active','completed'].includes(reservation.status)||reservation.credentialReference!==id||!reservation.externalAccountId||!/^[a-zA-Z0-9_-]{1,200}$/.test(reservation.externalAccountId))throw new ConflictException('Conflicting journal upload reservation; reconciliation required');
  const fileId=reservation.externalAccountId;
  if(reservation.status==='completed'){
   const verified=await this.journalGet(u,fileId);
   if(verified.digest!==id||verified.encrypted!==encrypted)throw new ConflictException('Completed journal content mismatch');
   return finish(fileId);
  }
  await this.requireJournalWriter(u,writer,generation ?? 0);
  if(proposalTag)await this.verifyStaffProposal(u,proposalTag);
  await this.requireJournalWriter(u,writer,generation ?? 0);
  const metadata={id:fileId,name:'journal-'+id+'.json',mimeType:'application/octet-stream',appProperties:{eleeveonJournal:tag,journalDigest:id,...(proposalTag?{journalProposalTag:proposalTag}:{})}};
  const body=`--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n${encrypted}\r\n--${boundary}--`;
  try{
   await this.google(token,'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',{method:'POST',headers:{'Content-Type':`multipart/related; boundary=${boundary}`},body});
  }catch{
   // A timeout or conflict may mean Drive already created the reserved object.
   // Never allocate another ID or acknowledge without reading verified content.
  }
  const verified=await this.journalGet(u,fileId);
  if(verified.digest!==id||verified.encrypted!==encrypted)throw new ConflictException('Reserved journal content mismatch');
  return finish(fileId);
 }
 async journalGet(u:AuthUser,id:string){
  if(!/^[a-zA-Z0-9_-]{1,200}$/.test(id))throw new BadRequestException('Invalid journal file');const token=await this.ownerAccessToken(u);const url='https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(id);
  const m=await (await this.google(token,url+'?fields=trashed,size,appProperties')).json() as {trashed:boolean;size:string;appProperties?:Record<string,string>};
  if(m.trashed||m.appProperties?.eleeveonJournal!==this.journalTag(u)||!m.appProperties?.journalDigest)throw new ForbiddenException('Journal outside account scope');
  const size=Number(m.size);if(!Number.isSafeInteger(size)||size<1||size>1000000)throw new BadRequestException('Invalid journal size');
  const res=await this.google(token,url+'?alt=media');const reader=res.body?.getReader();if(!reader)throw new ServiceUnavailableException('Empty journal');const chunks:Uint8Array[]=[];let count=0;try{while(true){const r=await reader.read();if(r.done)break;count+=r.value.length;if(count>size)throw new ServiceUnavailableException('Journal size mismatch');chunks.push(r.value);}}finally{await reader.cancel();}
  const bytes=Buffer.concat(chunks);if(count!==size||createHash('sha256').update(bytes).digest('hex')!==m.appProperties.journalDigest)throw new ConflictException('Journal integrity mismatch');return {encrypted:bytes.toString('utf8'),digest:m.appProperties.journalDigest};
 }
 async validate(u:AuthUser){await this.ownerAccessToken(u);return {connected:true};}
 async disconnect(u:AuthUser){await this.authorize(u);const r=await this.row(u);if(r)await this.prisma.backupConnection.updateMany({where:{id:r.id},data:{status:'disconnected',credentialReference:null,disconnectedAt:new Date(),updatedAt:new Date()}});await this.prisma.backupConnection.deleteMany({where:{id:this.id(u.accountId)+':pending'}});return {connected:false};}
}
