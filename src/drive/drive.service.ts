import {managedProposalSyncEnabled,rosterFromStaffProjection,assertManagedProposalTarget,requestedProposalIds,scopedProposalAcknowledgements} from './managedStaffProposal';
import {decryptStaffSource,projectStaffWorkspace,STAFF_ARCHIVE_LIMIT} from './staffWorkspaceProjection';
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
  if(!e||e.status!=='active'||e.syncPolicy!=='platform_only'||!l||l.accountId!==u.accountId||l.status!=='active'||l.acquisitionMode==='subscription'||l.revokedAt||l.suspendedAt||(e.validFrom&&e.validFrom>now)||(e.validUntil&&e.validUntil<=now))throw new ForbiddenException('Active Independent entitlement required');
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
  if(!e||e.status!=='active'||e.syncPolicy!=='platform_only'||!l||l.accountId!==u.accountId||l.status!=='active'||l.acquisitionMode==='subscription'||l.revokedAt||l.suspendedAt||(e.validFrom&&e.validFrom>now)||(e.validUntil&&e.validUntil<=now))throw new ForbiddenException('Active Independent entitlement required');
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
  const pilot=process.env.INDEPENDENT_STAFF_PROPOSAL_TEST_ACCOUNT===u.accountId;
  const binding=input as {licenseId:string;installationId:string}|null;
  const verifyInstallation=async()=>{if(pilot){await this.staffRecoveryConsent(u);await this.authorizeStaffRecoveryDevice(u,binding?.licenseId??'',binding?.installationId??'');}};
  await verifyInstallation();
  const scope=await this.staffSyncStatus(u);
  const grant=scope.role==='teacher'?await this.teacherAssignments(scope):null;
  const managed=managedProposalSyncEnabled(u.accountId)?await this.managedProposalRoster(u,{licenseId:binding?.licenseId??'',installationId:binding?.installationId??''}):null;
  const roster=managed??await this.readStaffRoster(u);
  if(!roster.published)throw new ForbiddenException('Current roster required');
  let mutation;try{mutation=validateStaffMutation(scope,input,roster.roster,grant?.assignments??[]);if(mutation.kind==='score'&&mutation.baseRevision==='missing'&&(!managed||process.env.INDEPENDENT_STAFF_NEW_SCORE_TEST_ACCOUNT!==scope.accountId))throw Error('New score pilot unavailable');if(mutation.kind==='attendance'&&(!managed||process.env.INDEPENDENT_STAFF_ATTENDANCE_TEST_ACCOUNT!==scope.accountId))throw Error('Attendance pilot unavailable');if(managed)assertManagedProposalTarget(managed.snapshot,mutation);}catch{throw new BadRequestException('Invalid or unauthorized proposal');}
  const identity=scopeIdentity(scope);const current=await this.staffSyncStatus(u);
  if(scopeIdentity(current)!==identity)throw new ForbiddenException('Scope changed');
  if(grant&&(await this.teacherAssignments(current)).revision!==grant.revision)throw new ForbiddenException('Assignments changed');
  const tag=createHash('sha256').update(JSON.stringify([identity,mutation.id])).digest('hex');
  const accountTag=createHash('sha256').update(scope.accountId).digest('hex');
  const payload=JSON.stringify({scope:identity,mutation});
  await verifyInstallation();
  const token=await this.connectedAccessToken(u);
  const q=new URLSearchParams({q:`trashed = false and appProperties has { key='eleeveonStaffProposal' and value='${tag}' }`,fields:'nextPageToken,incompleteSearch,files(id,size)',pageSize:'2'});
  const list=await this.completeDriveListing<{files:{id:string;size:string}[];nextPageToken?:string}>(await this.google(token,'https://www.googleapis.com/drive/v3/files?'+q),2);
  if(list.nextPageToken||list.files.length>1)throw new ConflictException('Proposal receipt ambiguous');
  if(list.files?.length){for(const f of list.files){if(!/^[a-zA-Z0-9_-]{1,200}$/.test(f.id)||!Number.isSafeInteger(Number(f.size))||Number(f.size)<1||Number(f.size)>16000)throw new ConflictException('Invalid proposal receipt');const old=await this.readExactDriveText(await this.google(token,'https://www.googleapis.com/drive/v3/files/'+f.id+'?alt=media'),Number(f.size),16000);if(this.open(old,tag)!==payload)throw new ConflictException('Proposal ID reused');}return {accepted:true,id:mutation.id};}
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
  if(process.env.INDEPENDENT_STAFF_PROPOSAL_TEST_ACCOUNT===actor.accountId)await this.staffRecoveryConsent(actor);
  const current=await this.staffSyncStatus(actor);
  if(scopeIdentity(current)!==JSON.stringify(identity))throw new ForbiddenException('Staff scope changed');
  const grant=current.role==='teacher'?await this.teacherAssignments(current):null;
  const managed=managedProposalSyncEnabled(actor.accountId)?await this.managedProposalRoster(actor):null;
  const roster=managed??await this.readStaffRoster(actor);
  if(!roster.published)throw new ForbiddenException('Current roster required');
  try{const validated=validateStaffMutation(current,mutation,roster.roster,grant?.assignments??[]);if(validated.kind==='score'&&validated.baseRevision==='missing'&&(!managed||process.env.INDEPENDENT_STAFF_NEW_SCORE_TEST_ACCOUNT!==current.accountId))throw Error('New score pilot unavailable');if(validated.kind==='attendance'&&(!managed||process.env.INDEPENDENT_STAFF_ATTENDANCE_TEST_ACCOUNT!==current.accountId))throw Error('Attendance pilot unavailable');if(managed)assertManagedProposalTarget(managed.snapshot,validated);}catch{throw new ForbiddenException('Proposal outside current roster or assignments');}
  const latest=await this.staffSyncStatus(actor);
  if(scopeIdentity(latest)!==scopeIdentity(current))throw new ForbiddenException('Staff scope changed');
  if(grant&&(await this.teacherAssignments(latest)).revision!==grant.revision)throw new ForbiddenException('Assignments changed');
 }
 async verifyStaffProposal(u:AuthUser,tag:string){
  await this.authorizeJournalKey(u);
  if(typeof tag!=='string'||!/^[a-f0-9]{64}$/.test(tag))throw new BadRequestException('Invalid proposal tag');
  const token=await this.ownerAccessToken(u);
  const accountTag=this.journalTag(u);
  const q=new URLSearchParams({q:`trashed = false and appProperties has { key='eleeveonStaffProposalAccount' and value='${accountTag}' } and appProperties has { key='eleeveonStaffProposal' and value='${tag}' }`,fields:'nextPageToken,incompleteSearch,files(id,size)',pageSize:'2'});
  const list=await this.completeDriveListing<{nextPageToken?:string;files:{id:string;size:string}[]}>(await this.google(token,'https://www.googleapis.com/drive/v3/files?'+q),2);
  if(list.nextPageToken||list.files?.length!==1)throw new ConflictException('Proposal missing or ambiguous');
  const file=list.files[0];
  if(!/^[a-zA-Z0-9_-]{1,200}$/.test(file.id)||!Number.isSafeInteger(Number(file.size))||Number(file.size)<1||Number(file.size)>16000)throw new ConflictException('Invalid proposal metadata');
  const raw=await this.readExactDriveText(await this.google(token,'https://www.googleapis.com/drive/v3/files/'+file.id+'?alt=media'),Number(file.size),16000);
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
  const q=new URLSearchParams({q:`trashed = false and appProperties has { key='eleeveonStaffProposalAccount' and value='${accountTag}' }`,fields:'nextPageToken,incompleteSearch,files(id,size,appProperties)',pageSize:'25'});
  if(page)q.set('pageToken',page);
  const list=await this.completeDriveListing<{nextPageToken?:string;files:{id:string;size:string;appProperties?:Record<string,string>}[]}>(await this.google(token,'https://www.googleapis.com/drive/v3/files?'+q),25);
  const proposals: Array<{tag: string; scope: any[]; mutation: any; status: string; permissionStatus: 'verified' | 'blocked'; permissionCheckedAt: string}> = [];
  for(const f of list.files??[]){
   const tag=f.appProperties?.eleeveonStaffProposal;
   if(!tag||!/^[a-f0-9]{64}$/.test(tag)||f.appProperties?.eleeveonStaffProposalAccount!==accountTag||!/^[a-zA-Z0-9_-]{1,200}$/.test(f.id)||!Number.isSafeInteger(Number(f.size))||Number(f.size)<1||Number(f.size)>16000)throw new ConflictException('Invalid proposal metadata');
   const raw=await this.readExactDriveText(await this.google(token,'https://www.googleapis.com/drive/v3/files/'+f.id+'?alt=media'),Number(f.size),16000);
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
 private managedRecoveryEnabled(u:AuthUser){return !!u.accountId&&process.env.INDEPENDENT_MANAGED_RECOVERY_TEST_ACCOUNT===u.accountId;}
 private async authorizeManagedRecovery(u:AuthUser){if(!this.managedRecoveryEnabled(u))throw new ForbiddenException('Managed recovery is disabled');await this.authorize(u);}
 private managedPrefix(u:AuthUser){return this.prefix(u)+'managed-v1-'+createHash('sha256').update(u.accountId).digest('hex')+'-';}
 private pendingManagedPrefix(u:AuthUser){return this.prefix(u)+'pending-v1-'+createHash('sha256').update(u.accountId).digest('hex')+'-';}
 async managedRecoveryKey(u:AuthUser,create=false){
  await this.authorizeManagedRecovery(u);
  const id=this.id(u.accountId)+':managed-recovery-key-v1';
  const row=create?await this.prisma.backupConnection.upsert({where:{id},create:{id,accountId:u.accountId,provider:'independent_managed_recovery_key',status:'active',credentialReference:this.seal(randomBytes(32).toString('hex'),id),updatedAt:new Date()},update:{}}):await this.prisma.backupConnection.findUnique({where:{id}});
  if(!row||row.accountId!==u.accountId||row.provider!=='independent_managed_recovery_key'||row.status!=='active'||!row.credentialReference)throw new ConflictException('Managed recovery key not available');
  const secret=this.open(row.credentialReference,id);if(!/^[a-f0-9]{64}$/.test(secret))throw new ConflictException('Invalid recovery key');
  return {accountId:u.accountId,secret};
 }
 async latestManagedBackup(u:AuthUser){
  await this.authorizeManagedRecovery(u);
  const row=await this.row(u);if(row?.status!=='active'||!row.credentialReference)return {accountId:u.accountId,connected:false,file:null};
  const token=await this.connectedAccessToken(u),prefix=this.managedPrefix(u);
  const q=new URLSearchParams({q:`trashed = false and name contains '${prefix}'`,fields:'files(id,name,createdTime,size),nextPageToken,incompleteSearch',pageSize:'100',orderBy:'createdTime desc'});
  const data=await (await this.google(token,'https://www.googleapis.com/drive/v3/files?'+q)).json() as {files?:{id:string;name:string;createdTime:string;size:string}[];nextPageToken?:string;incompleteSearch?:boolean};
  if(!Array.isArray(data.files))throw new ServiceUnavailableException('Invalid Drive listing');
  if(data.incompleteSearch)throw new ServiceUnavailableException('Managed backup search incomplete; retry');
  const file=data.files.find(f=>typeof f.name==='string'&&f.name.startsWith(prefix)&&f.name.endsWith('.eleeveonbak'))??null;
  if(!file&&data.nextPageToken)throw new ConflictException('Managed backup listing incomplete');
  if(file&&(!/^[a-zA-Z0-9_-]{1,200}$/.test(file.id)||!Number.isSafeInteger(Number(file.size))||Number(file.size)<1||Number(file.size)>this.maxTransfer||!Number.isFinite(Date.parse(file.createdTime))))throw new ConflictException('Invalid latest managed backup metadata');
  return {accountId:u.accountId,connected:true,file};
 }
 /** Dedicated renewable Owner recovery; never bypasses the legacy Owner gate. */
 private async renewableOwnerRecoveryProof(u:AuthUser,input:{licenseId:string;installationId:string;membershipId:string;subscriptionId:string;periodId:string},includeFeatures=false){
  if(!input||!this.managedRecoveryEnabled(u)||u.role!=='super_admin'||!u.activeMembershipId||input.membershipId!==u.activeMembershipId||process.env.PAYSTACK_MODE!=='test'||process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_TEST_ACCOUNT!==u.accountId||![input.licenseId,input.installationId,input.membershipId,input.subscriptionId,input.periodId].every(v=>typeof v==='string'&&v.length>0&&v.length<=128))throw new ForbiddenException('Renewable Owner recovery unavailable');
  const keyId=process.env.ELEEVEON_OFFLINE_CERTIFICATE_KEY_ID,privateKeyPem=process.env.ELEEVEON_OFFLINE_CERTIFICATE_PRIVATE_KEY_PEM?.replace(/\\n/g,'\n');
  if(!keyId||!privateKeyPem)throw new ServiceUnavailableException('Renewable authorization signing unavailable');
  try{
   const {renewRegisteredSubscription}=await import('../licenses/renewable-subscription-renewal.js');
   return await this.prisma.$transaction(async tx=>{
    const envelope=await renewRegisteredSubscription(tx,{accountId:u.accountId,userId:u.id,licenseId:input.licenseId,installationId:input.installationId},{keyId,privateKeyPem},undefined,false,input.membershipId);
    const c=JSON.parse(envelope.payload);
    const m=await tx.userMembership.findFirst({where:{id:input.membershipId,accountId:u.accountId,userId:u.id,role:'super_admin',active:true,status:'active',endedAt:null,suspendedAt:null,user:{active:true},account:{status:'active'}}});
    if(!m||includeFeatures&&(m.schoolId!==null||m.branchId!==null)||m.id!==input.membershipId||m.accountId!==u.accountId||m.userId!==u.id||m.role!=='super_admin'||c.accountId!==u.accountId||c.licenseId!==input.licenseId||c.installationId!==input.installationId||c.subscriptionId!==input.subscriptionId||c.periodId!==input.periodId||c.acquisition!=='independent_subscription'||!Number.isFinite(c.expiresAt)||c.expiresAt<=Math.floor(Date.now()/1000))throw Error('Renewable Owner scope changed');
    return {accountId:u.accountId,userId:u.id,membershipId:m.id,licenseId:input.licenseId,installationId:input.installationId,subscriptionId:input.subscriptionId,periodId:input.periodId,revision:m.updatedAt.toISOString(),...(includeFeatures?{attendanceAllowed:c.featurePolicy?.flags?.attendance===true}:{})};
   },{isolationLevel:'Serializable',timeout:15000});
  }catch{throw new ForbiddenException('Renewable Owner recovery authorization unavailable');}
 }
 async verifyRenewableOwnerRecovery(u:AuthUser,input:{licenseId:string;installationId:string;membershipId:string;subscriptionId:string;periodId:string}){
  const {revision,...binding}=await this.renewableOwnerRecoveryProof(u,input);return {...binding,verified:true};
 }
 /** Test-only setup, distinct OAuth nonce and no replacement of an existing connection. */
 async renewableDriveSetup(u:AuthUser,input:{licenseId:string;installationId:string;membershipId:string;subscriptionId:string;periodId:string;action:'status'|'begin'|'complete'|'keys'|'consent'|'assignments'|'initial-status'|'recurring-status';code?:string;state?:string;enabled?:boolean;teacherMembershipId?:string;assignments?:unknown}){
  if(!input||process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_DRIVE_SETUP_TEST_ACCOUNT!==u.accountId||!['status','begin','complete','keys','consent','assignments','initial-status','recurring-status'].includes(input.action))throw new ForbiddenException('Renewable Drive setup disabled');
  const proof=await this.renewableOwnerRecoveryProof(u,input),{revision,...binding}=proof;
  const guard=async()=>{if(JSON.stringify(await this.renewableOwnerRecoveryProof(u,input))!==JSON.stringify(proof))throw new ForbiddenException('Owner authorization changed');};
  const respond=(result:unknown)=>({...binding,action:input.action,result});
  const base=this.id(u.accountId),pendingId=base+':renewable-oauth-pending-v1',managedId=base+':managed-recovery-key-v1',journalId=base+':journal-key-v1';
  const validKey=(row:any,id:string,provider:string)=>{if(!row||row.id!==id||row.accountId!==u.accountId||row.provider!==provider||row.status!=='active'||!row.credentialReference)throw new ConflictException('Existing key requires reconciliation');const secret=this.open(row.credentialReference,id);if(!/^[a-f0-9]{64}$/.test(secret))throw new ConflictException('Invalid existing key');return secret;};
  const existing=await this.row(u);
  if(input.action==='status'){
   const [managed,journal,consent]=await Promise.all([this.prisma.backupConnection.findUnique({where:{id:managedId}}),this.prisma.backupConnection.findUnique({where:{id:journalId}}),this.prisma.backupConnection.findUnique({where:{id:this.staffRecoveryId(u.accountId)}})]);await guard();
   return respond({connected:existing?.provider==='google_drive'&&existing.status==='active'&&!!existing.credentialReference,connectionExists:!!existing,managedKey:!!managed,journalKey:!!journal,staffConsent:consent?.accountId===u.accountId&&consent.provider==='independent_staff_recovery_consent'&&consent.status==='active'});
  }
  if(input.action==='begin'){
   if(existing)throw new ConflictException('Existing Drive connection requires reconciliation; no replacement');this.key();const client=this.env('DRIVE_OAUTH_CLIENT_ID'),redirect=this.env('DRIVE_OAUTH_REDIRECT_URI');this.env('DRIVE_OAUTH_CLIENT_SECRET');
   const nonce='renewable-'+randomBytes(32).toString('base64url'),verifier=randomBytes(48).toString('base64url'),metadata={nonceHash:createHash('sha256').update(nonce).digest('hex'),binding,expires:Date.now()+600000};const credentialReference=this.seal(verifier,pendingId);
   await guard();await this.prisma.backupConnection.upsert({where:{id:pendingId},create:{id:pendingId,accountId:u.accountId,provider:'google_drive_renewable_oauth_pending',status:'pending',metadata,credentialReference,updatedAt:new Date()},update:{status:'pending',metadata,credentialReference,updatedAt:new Date()}});
   return respond({authorizationUrl:'https://accounts.google.com/o/oauth2/v2/auth?'+new URLSearchParams({client_id:client,redirect_uri:redirect,response_type:'code',scope,access_type:'offline',prompt:'consent',state:nonce,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'})});
  }
  if(input.action==='complete'){
   if(existing||typeof input.code!=='string'||!input.code||input.code.length>4096||typeof input.state!=='string'||!/^renewable-[A-Za-z0-9_-]{43}$/.test(input.state))throw new ConflictException('Invalid or competing Drive connection');
   const p=await this.prisma.backupConnection.findUnique({where:{id:pendingId}}),m=p?.metadata as {nonceHash?:string;binding?:Record<string,unknown>;expires?:number}|null;
   if(!p||p.accountId!==u.accountId||p.provider!=='google_drive_renewable_oauth_pending'||p.status!=='pending'||!p.credentialReference||!m?.binding||Object.entries(binding).some(([k,v])=>m.binding?.[k]!==v)||!m.expires||m.expires<Date.now()||m.nonceHash!==createHash('sha256').update(input.state).digest('hex'))throw new ForbiddenException('Invalid renewable OAuth state');
   const verifier=this.open(p.credentialReference,pendingId);await guard();const consumed=await this.prisma.backupConnection.updateMany({where:{id:pendingId,accountId:u.accountId,provider:p.provider,status:'pending',credentialReference:p.credentialReference},data:{status:'consumed',credentialReference:null,metadata:{},updatedAt:new Date()}});if(consumed.count!==1)throw new ConflictException('OAuth state consumed');
   const t=await this.token({grant_type:'authorization_code',code:input.code,code_verifier:verifier,redirect_uri:this.env('DRIVE_OAUTH_REDIRECT_URI')});if(!t.refresh_token||!t.scope?.split(' ').includes(scope))throw new BadRequestException('Persistent school Drive permission required');await guard();
   // Create-only: never overwrite another connection after an OAuth race.
   await this.prisma.backupConnection.create({data:{id:base,accountId:u.accountId,provider:'google_drive',status:'active',credentialReference:this.seal(t.refresh_token,base),updatedAt:new Date(),lastValidatedAt:new Date()}});return respond({connected:true});
  }
  if(existing?.provider!=='google_drive'||existing.status!=='active'||!existing.credentialReference)throw new ConflictException('School Drive connection required');
  if(input.action==='recurring-status'){
   const token=await this.connectedAccessToken(u),connected=await this.row(u),files=await this.renewableManagedHistory(u,token);await guard();const latest=await this.row(u);
   if(!connected||!latest||latest.status!=='active'||latest.credentialReference!==connected.credentialReference)throw new ConflictException('Drive changed');
   const pending=await this.prisma.backupConnection.count({where:{accountId:u.accountId,provider:{in:['independent_journal_upload','independent_renewable_initial_backup']},status:{not:'completed'}}});
   await guard();return respond({available:!!files.published.length&&!files.pending.length&&!pending,previousId:files.published[0]?.id??null});
  }
  if(input.action==='initial-status'){
   const token=await this.connectedAccessToken(u),connected=await this.row(u),q=new URLSearchParams({q:`trashed = false and (name contains '${this.managedPrefix(u)}' or name contains '${this.pendingManagedPrefix(u)}' or appProperties has { key='eleeveonJournal' and value='${this.journalTag(u)}' })`,fields:'files(id),nextPageToken,incompleteSearch',pageSize:'1'});
   const listing=await this.completeDriveListing<{files:{id:string}[];nextPageToken?:string}>(await this.google(token,'https://www.googleapis.com/drive/v3/files?'+q),1);
   const history=await this.prisma.backupConnection.count({where:{accountId:u.accountId,provider:{in:['independent_journal_upload','independent_renewable_staff_proposal','independent_renewable_initial_backup']}}});await guard();const latest=await this.row(u);if(!connected||!latest||latest.status!=='active'||latest.credentialReference!==connected.credentialReference)throw new ConflictException('Drive connection changed');
   return respond({available:!history&&!listing.files.length&&!listing.nextPageToken});
  }
  if(input.action==='keys'){
   let managed=await this.prisma.backupConnection.findUnique({where:{id:managedId}}),journal=await this.prisma.backupConnection.findUnique({where:{id:journalId}});
   if(managed)validKey(managed,managedId,'independent_managed_recovery_key');if(journal)validKey(journal,journalId,'independent_journal_key');
   if(!managed||!journal){
    const token=await this.connectedAccessToken(u);const connected=await this.row(u);const q=new URLSearchParams({q:`trashed = false and (name contains '${this.managedPrefix(u)}' or name contains '${this.pendingManagedPrefix(u)}' or appProperties has { key='eleeveonJournal' and value='${this.journalTag(u)}' })`,fields:'files(id),nextPageToken,incompleteSearch',pageSize:'1'});
    const files=await this.completeDriveListing<{files:{id:string}[];nextPageToken?:string}>(await this.google(token,'https://www.googleapis.com/drive/v3/files?'+q),1);
    if(files.files.length||files.nextPageToken||await this.prisma.backupConnection.count({where:{accountId:u.accountId,provider:{in:['independent_journal_writer','independent_journal_upload','independent_renewable_staff_proposal','independent_renewable_initial_backup']}}}))throw new ConflictException('Missing historical key; do not create a replacement');
    await guard();const nowConnection=await this.row(u);if(!connected||!nowConnection||nowConnection.credentialReference!==connected.credentialReference||nowConnection.status!=='active')throw new ConflictException('Drive changed');
    const provision=async(id:string,provider:string)=>this.prisma.backupConnection.upsert({where:{id},create:{id,accountId:u.accountId,provider,status:'active',credentialReference:this.seal(randomBytes(32).toString('hex'),id),updatedAt:new Date()},update:{}});
    managed=managed??await provision(managedId,'independent_managed_recovery_key');journal=journal??await provision(journalId,'independent_journal_key');
   }
   const secret=validKey(managed,managedId,'independent_managed_recovery_key');validKey(journal,journalId,'independent_journal_key');await guard();return respond({managedKey:true,journalKey:true,secret});
  }
  if(process.env.INDEPENDENT_STAFF_RECOVERY_TEST_ACCOUNT!==u.accountId)throw new ForbiddenException('Staff recovery disabled');
  if(input.action==='consent'){
   if(typeof input.enabled!=='boolean')throw new BadRequestException('Explicit consent required');if(input.enabled)validKey(await this.prisma.backupConnection.findUnique({where:{id:managedId}}),managedId,'independent_managed_recovery_key');await guard();const id=this.staffRecoveryId(u.accountId),status=input.enabled?'active':'disabled';await this.prisma.backupConnection.upsert({where:{id},create:{id,accountId:u.accountId,provider:'independent_staff_recovery_consent',status,updatedAt:new Date()},update:{status,updatedAt:new Date()}});return respond({enabled:input.enabled});
  }
  if(typeof input.teacherMembershipId!=='string'||!input.teacherMembershipId||input.teacherMembershipId.length>128)throw new BadRequestException('Teacher membership required');
  const m=await this.prisma.userMembership.findUnique({where:{id:input.teacherMembershipId},include:{user:true}});if(!m||m.accountId!==u.accountId||m.role!=='teacher'||!m.active||m.status!=='active'||m.endedAt||m.suspendedAt||!m.user.active||m.user.accountId!==u.accountId||!m.schoolId||!m.branchId||!m.teacherId)throw new ForbiddenException('Active scoped teacher required');
  let assignments;try{assignments=validateAssignments(input.assignments);}catch{throw new BadRequestException('Invalid assignments');}
  const id=base+':staff-assignment:'+m.id,credentialReference=this.seal(JSON.stringify({scope:scopeIdentity({accountId:m.accountId,membershipId:m.id,role:m.role,schoolId:m.schoolId,branchId:m.branchId,teacherId:m.teacherId}),assignments}),id);await guard();const latest=await this.prisma.userMembership.findUnique({where:{id:m.id},include:{user:true}});if(!latest||latest.updatedAt.getTime()!==m.updatedAt.getTime()||!latest.user.active)throw new ForbiddenException('Teacher changed');await this.prisma.backupConnection.upsert({where:{id},create:{id,accountId:u.accountId,provider:'independent_staff_assignment',status:'active',credentialReference,updatedAt:new Date()},update:{credentialReference,status:'active',updatedAt:new Date()}});return respond({count:assignments.length});
 }
 /** Bounded, complete managed inventory; recurring publication never prunes history. */
 private async renewableManagedHistory(u:AuthUser,token:string){
  const managed=this.managedPrefix(u),pending=this.pendingManagedPrefix(u),q=new URLSearchParams({q:`trashed = false and (name contains '${managed}' or name contains '${pending}')`,fields:'files(id,name,size,createdTime,appProperties),nextPageToken,incompleteSearch',pageSize:'100',orderBy:'createdTime desc'});
  type File={id:string;name:string;size:string;createdTime:string;appProperties?:Record<string,string>};
  const r=await this.completeDriveListing<{files:File[];nextPageToken?:string}>(await this.google(token,'https://www.googleapis.com/drive/v3/files?'+q),100);
  if(r.nextPageToken)throw new ConflictException('Managed history exceeds pilot inventory limit');const seen=new Set<string>();
  for(const f of r.files){if(!/^[a-zA-Z0-9_-]{1,200}$/.test(f.id)||seen.has(f.id)||typeof f.name!=='string'||!f.name.endsWith('.eleeveonbak')||!(f.name.startsWith(managed)||f.name.startsWith(pending))||!Number.isSafeInteger(Number(f.size))||Number(f.size)<1||Number(f.size)>8*1024*1024||!Number.isFinite(Date.parse(f.createdTime)))throw new ConflictException('Invalid managed backup inventory');seen.add(f.id);}
  const published=r.files.filter(f=>f.name.startsWith(managed)).sort((a,b)=>Date.parse(b.createdTime)-Date.parse(a.createdTime));
  if(published.length>1&&Date.parse(published[0].createdTime)===Date.parse(published[1].createdTime))throw new ConflictException('Ambiguous latest managed backup');
  return {published,pending:r.files.filter(f=>f.name.startsWith(pending))};
 }
 /** First or recurring verified managed snapshot; never replace or delete history. */
 async renewableInitialBackup(u:AuthUser,input:{licenseId:string;installationId:string;membershipId:string;subscriptionId:string;periodId:string;writerSecret:string;generation:number;encrypted:string;digest:string;previousId?:string}){
  if(!input||process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_DRIVE_SETUP_TEST_ACCOUNT!==u.accountId||process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_PUBLICATION_TEST_ACCOUNT!==u.accountId||!managedProposalSyncEnabled(u.accountId))throw new ForbiddenException('Initial renewable backup disabled');
  const recurring=input.previousId!==undefined;if(recurring&&(typeof input.previousId!=='string'||!/^[a-zA-Z0-9_-]{1,200}$/.test(input.previousId)))throw new BadRequestException('Invalid previous backup identity');
  const {INITIAL_BACKUP_LIMIT,verifyInitialSchoolSnapshot}=await import('./renewable-initial-backup.js');const encrypted=input.encrypted;
  if(typeof encrypted!=='string'||Buffer.byteLength(encrypted)>INITIAL_BACKUP_LIMIT||!encrypted||typeof input.digest!=='string'||createHash('sha256').update(encrypted).digest('hex')!==input.digest||!Number.isSafeInteger(input.generation)||input.generation<1)throw new BadRequestException('Invalid initial backup');
  const proof=await this.renewableOwnerRecoveryProof(u,input),{revision,...binding}=proof;const base=this.id(u.accountId),writerId=base+':journal-writer-v1',keyId=base+':managed-recovery-key-v1',reservationId=base+':renewable-initial-backup-v1'+(recurring?':next:'+createHash('sha256').update(input.previousId!).digest('hex'):''),provider='independent_renewable_initial_backup',digest=this.writerDigest(input.writerSecret);
  if(this.automaticBackupBusy.has(u.accountId))throw new ConflictException('Authoritative synchronization busy');this.automaticBackupBusy.add(u.accountId);
  try{
   const token=await this.connectedAccessToken(u),connection=await this.row(u),key=await this.prisma.backupConnection.findUnique({where:{id:keyId}});if(connection?.provider!=='google_drive'||connection.status!=='active'||!connection.credentialReference||!key||key.accountId!==u.accountId||key.provider!=='independent_managed_recovery_key'||key.status!=='active'||!key.credentialReference)throw new ConflictException('Existing Drive and managed key required');
   const guard=async()=>{if(JSON.stringify(await this.renewableOwnerRecoveryProof(u,input))!==JSON.stringify(proof))throw new ForbiddenException('Owner authorization changed');const [w,k,c]=await Promise.all([this.prisma.backupConnection.findUnique({where:{id:writerId}}),this.prisma.backupConnection.findUnique({where:{id:keyId}}),this.row(u)]);const origin=(w?.metadata as {renewableWriterV1?:Record<string,unknown>}|null)?.renewableWriterV1;if(!w||w.accountId!==u.accountId||w.provider!=='independent_journal_writer'||w.status!=='active'||w.credentialReference!==digest||w.schemaVersion!==input.generation||Date.now()-w.updatedAt.getTime()>=120000||!origin||origin.version!==1||origin.licenseId!==input.licenseId||origin.installationId!==input.installationId||origin.subscriptionId!==input.subscriptionId||origin.userId!==u.id||!k||k.credentialReference!==key.credentialReference||k.status!=='active'||!c||c.credentialReference!==connection.credentialReference||c.status!=='active')throw new ConflictException('Writer, key or Drive changed');if(recurring){if(await this.prisma.backupConnection.count({where:{accountId:u.accountId,provider:'independent_journal_upload',status:{not:'completed'}}})||await this.prisma.backupConnection.count({where:{accountId:u.accountId,provider,status:{not:'completed'},id:{not:reservationId}}}))throw new ConflictException('Unresolved journal or backup reservation');}else if(await this.prisma.backupConnection.count({where:{accountId:u.accountId,provider:{in:['independent_journal_upload','independent_renewable_staff_proposal']}}}))throw new ConflictException('Initial backup cannot replace journal or proposal history');};
   await guard();const secret=this.open(key.credentialReference,keyId);if(!/^[a-f0-9]{64}$/.test(secret))throw new ConflictException('Invalid managed key');let info,candidate:unknown;try{candidate=await decryptStaffSource(encrypted,secret);info=verifyInitialSchoolSnapshot(candidate,u.accountId,input.licenseId,recurring);}catch{throw new BadRequestException('Initial archive cannot be verified');}
   const managed=this.managedPrefix(u),pending=this.pendingManagedPrefix(u),q=new URLSearchParams({q:`trashed = false and (name contains '${managed}' or name contains '${pending}' or appProperties has { key='eleeveonJournal' and value='${this.journalTag(u)}' })`,fields:'files(id,name,size,appProperties),nextPageToken,incompleteSearch',pageSize:'2'});
   type File={id:string;name:string;size:string;appProperties?:Record<string,string>};
   let reservation=await this.prisma.backupConnection.findUnique({where:{id:reservationId}});
   const list=async()=>{if(recurring){const h=await this.renewableManagedHistory(u,token),own=reservation?.externalAccountId,latest=h.published[0];if(!latest||!h.published.some(f=>f.id===input.previousId)||!(latest.id===input.previousId||own&&latest.id===own)||h.pending.some(f=>f.id!==own))throw new ConflictException('Managed backup history changed');return [...h.published,...h.pending].find(f=>f.id===own);}
    const r=await this.completeDriveListing<{files:File[];nextPageToken?:string}>(await this.google(token,'https://www.googleapis.com/drive/v3/files?'+q),2);if(r.nextPageToken||r.files.length>1)throw new ConflictException('Existing backup or journal history; no replacement');return r.files[0];};
   const verifyRecurring=async()=>{if(!recurring)return;await list();const h=await this.renewableManagedHistory(u,token),previous=h.published.find(f=>f.id===input.previousId);if(!previous)throw new ConflictException('Prior backup missing');
    const prior=await decryptStaffSource(await this.readExactDriveText(await this.google(token,'https://www.googleapis.com/drive/v3/files/'+previous.id+'?alt=media'),Number(previous.size),8*1024*1024),secret);
    const journalId=base+':journal-key-v1',j=await this.prisma.backupConnection.findUnique({where:{id:journalId}});if(!j||j.accountId!==u.accountId||j.provider!=='independent_journal_key'||j.status!=='active'||!j.credentialReference)throw new ConflictException('Journal key unavailable');const journalSecret=this.open(j.credentialReference,journalId);
    const {verifyRecurringSchoolSnapshot}=await import('./renewable-recurring-backup.js');await verifyRecurringSchoolSnapshot(candidate,prior,u.accountId,input.licenseId,{list:page=>this.listJournalObjects(u,token,page),get:async id=>(await this.getJournalObject(u,token,id)).encrypted,key:async()=>journalSecret});
    const currentKey=await this.prisma.backupConnection.findUnique({where:{id:journalId}});if(!currentKey||currentKey.status!=='active'||currentKey.credentialReference!==j.credentialReference)throw new ConflictException('Journal key changed');await guard();await list();};
   let file=await list();const valid=(r:any)=>r&&r.accountId===u.accountId&&r.provider===provider&&['active','completed'].includes(r.status)&&r.credentialReference===input.digest&&/^[a-zA-Z0-9_-]{1,200}$/.test(r.externalAccountId??'')&&r.metadata?.licenseId===input.licenseId&&r.metadata?.subscriptionId===input.subscriptionId&&r.metadata?.installationId===input.installationId&&r.metadata?.generation===input.generation&&r.metadata?.previousId===(input.previousId??undefined);
   if(reservation&&!valid(reservation)||file&&!reservation)throw new ConflictException('Existing backup or conflicting initial reservation');
   await verifyRecurring();
   if(!reservation){const ids=await (await this.google(token,'https://www.googleapis.com/drive/v3/files/generateIds?count=1&space=drive&type=files')).json() as {ids?:string[]};const id=ids.ids?.[0];if(!id||!/^[a-zA-Z0-9_-]{1,200}$/.test(id))throw new ServiceUnavailableException('Drive file allocation failed');await guard();reservation=await this.prisma.backupConnection.upsert({where:{id:reservationId},create:{id:reservationId,accountId:u.accountId,provider,status:'active',credentialReference:input.digest,externalAccountId:id,metadata:{licenseId:input.licenseId,subscriptionId:input.subscriptionId,installationId:input.installationId,generation:input.generation,...(recurring?{previousId:input.previousId!}:{})},updatedAt:new Date()},update:{}});if(!valid(reservation))throw new ConflictException('Initial reservation changed');}
   if(!reservation||!reservation.externalAccountId)throw new ConflictException('Missing backup reservation');const fileId=reservation.externalAccountId,suffix=reservation.createdAt.toISOString().replace(/[:.]/g,'-')+'-'+input.digest.slice(0,16)+'.eleeveonbak',pendingName=pending+suffix,managedName=managed+suffix;
   file=await list();if(!file){if(reservation.status==='completed')throw new ConflictException('Previously published backup missing');await guard();const boundary='initial_'+randomBytes(16).toString('hex'),metadata={id:fileId,name:pendingName,mimeType:'application/octet-stream',appProperties:{eleeveonInitialBackup:input.digest}};const body=`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n${encrypted}\r\n--${boundary}--`;const uploaded=await (await this.google(token,'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',{method:'POST',headers:{'Content-Type':`multipart/related; boundary=${boundary}`},body})).json() as {id?:string};if(uploaded.id!==fileId)throw new ConflictException('Backup response mismatch');file=await list();}
   if(!file||file.id!==fileId||![pendingName,managedName].includes(file.name)||Number(file.size)!==Buffer.byteLength(encrypted)||file.appProperties?.eleeveonInitialBackup!==input.digest)throw new ConflictException('Backup candidate identity mismatch');
   const actual=await this.readExactDriveText(await this.google(token,'https://www.googleapis.com/drive/v3/files/'+fileId+'?alt=media'),Number(file.size),INITIAL_BACKUP_LIMIT);if(actual!==encrypted)throw new ConflictException('Backup content differs');await guard();await verifyRecurring();
   if(file.name===pendingName){const renamed=await (await this.google(token,'https://www.googleapis.com/drive/v3/files/'+fileId+'?fields=id,name',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:managedName})})).json() as {id:string;name:string};if(renamed.id!==fileId||renamed.name!==managedName)throw new ConflictException('Backup publication response mismatch');}
   await guard();const done=await this.prisma.backupConnection.updateMany({where:{id:reservationId,accountId:u.accountId,provider,credentialReference:input.digest,externalAccountId:fileId,status:{in:['active','completed']}},data:{status:'completed',lastValidatedAt:new Date(),updatedAt:new Date()}});if(done.count!==1)throw new ConflictException('Backup reservation changed');return {...binding,published:true,fileId,digest:input.digest,...info};
  }finally{this.automaticBackupBusy.delete(u.accountId);}
 }
 /** Read-only journal gateway for the same verified renewable Owner recovery scope. */
 async renewableOwnerJournal(u:AuthUser,input:{licenseId:string;installationId:string;membershipId:string;subscriptionId:string;periodId:string;action:'list'|'get'|'key';page?:string;fileId?:string}){
  const proof=await this.renewableOwnerRecoveryProof(u,input);const {revision,...binding}=proof;
  if(!['list','get','key'].includes(input.action)||input.action!=='list'&&input.page!==undefined||input.action!=='get'&&input.fileId!==undefined)throw new BadRequestException('Invalid recovery journal action');
  const recheck=async()=>{if(JSON.stringify(await this.renewableOwnerRecoveryProof(u,input))!==JSON.stringify(proof))throw new ForbiddenException('Renewable Owner scope changed');};
  const token=await this.connectedAccessToken(u),connection=await this.row(u);
  if(connection?.status!=='active'||!connection.credentialReference)throw new ConflictException('Drive connection changed');
  const id=this.id(u.accountId)+':journal-key-v1';
  const key= input.action==='key'?await this.prisma.backupConnection.findUnique({where:{id}}):null;
  let result:unknown;
  if(input.action==='list')result=await this.listJournalObjects(u,token,input.page);
  else if(input.action==='get')result=await this.getJournalObject(u,token,input.fileId??'');
  else{
   if(!key||key.accountId!==u.accountId||key.provider!=='independent_journal_key'||key.status!=='active'||!key.credentialReference)throw new ConflictException('Existing synchronization key unavailable');
   const secret=this.open(key.credentialReference,id);if(!/^[a-f0-9]{64}$/.test(secret))throw new ConflictException('Invalid synchronization key');result={secret};
  }
  await recheck();const latest=await this.row(u);
  if(latest?.status!=='active'||latest.credentialReference!==connection.credentialReference)throw new ConflictException('Drive connection changed');
  if(key){const k=await this.prisma.backupConnection.findUnique({where:{id}});if(!k||k.accountId!==u.accountId||k.provider!==key.provider||k.status!=='active'||k.credentialReference!==key.credentialReference)throw new ConflictException('Synchronization key changed');}
  return {...binding,action:input.action,result};
 }
 private readonly renewableOwnerRecoveryBusy=new Set<string>();
 async renewableOwnerRestore(u:AuthUser,input:{licenseId:string;installationId:string;membershipId:string;subscriptionId:string;periodId:string}){
  const proof=await this.renewableOwnerRecoveryProof(u,input);const {revision,...binding}=proof;
  const recheck=async()=>{if(JSON.stringify(await this.renewableOwnerRecoveryProof(u,input))!==JSON.stringify(proof))throw new ForbiddenException('Renewable Owner scope changed');};
  const empty=(state:'drive-disconnected'|'no-managed-backup')=>({...binding,state,encrypted:null,secret:null});
  if(this.renewableOwnerRecoveryBusy.has(u.accountId)||this.renewableOwnerRecoveryBusy.size>=2)throw new ConflictException('Owner recovery busy; retry');
  this.renewableOwnerRecoveryBusy.add(u.accountId);
  try{
   const connection=await this.row(u);if(connection?.status!=='active'||!connection.credentialReference){await recheck();return empty('drive-disconnected');}
   const token=await this.connectedAccessToken(u),connected=await this.row(u),prefix=this.managedPrefix(u);
   if(connected?.status!=='active'||!connected.credentialReference)throw new ConflictException('Drive connection changed');
   const q=new URLSearchParams({q:`trashed = false and name contains '${prefix}'`,fields:'files(id,name,createdTime,size),nextPageToken,incompleteSearch',pageSize:'100',orderBy:'createdTime desc'});
   const listing=await this.completeDriveListing<{files:{id:string;name:string;createdTime:string;size:string}[];nextPageToken?:string;incompleteSearch?:boolean}>(await this.google(token,'https://www.googleapis.com/drive/v3/files?'+q),100);
   const f=listing.files.find(f=>f&&typeof f.name==='string'&&f.name.startsWith(prefix)&&f.name.endsWith('.eleeveonbak'));
   if(!f){if(listing.nextPageToken)throw new ConflictException('Managed backup listing incomplete');await recheck();return empty('no-managed-backup');}
   const size=Number(f.size),limit=8*1024*1024;
   if(!/^[a-zA-Z0-9_-]{1,200}$/.test(f.id)||!Number.isSafeInteger(size)||size<1||size>limit||!Number.isFinite(Date.parse(f.createdTime)))throw new ConflictException('Owner recovery archive exceeds pilot limits or is invalid');
   const id=this.id(u.accountId)+':managed-recovery-key-v1';const keyRow=await this.prisma.backupConnection.findUnique({where:{id}});
   if(!keyRow||keyRow.accountId!==u.accountId||keyRow.provider!=='independent_managed_recovery_key'||keyRow.status!=='active'||!keyRow.credentialReference)throw new ConflictException('Managed recovery key unavailable');
   const encrypted=await this.readExactDriveText(await this.google(token,'https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(f.id)+'?alt=media'),size,limit);
   await recheck();const [latestKey,latestConnection]=await Promise.all([this.prisma.backupConnection.findUnique({where:{id}}),this.row(u)]);
   if(!latestKey||latestKey.accountId!==u.accountId||latestKey.provider!==keyRow.provider||latestKey.status!=='active'||latestKey.credentialReference!==keyRow.credentialReference||!latestConnection||latestConnection.status!=='active'||latestConnection.credentialReference!==connected.credentialReference)throw new ConflictException('Recovery connection or key changed');
   const secret=this.open(keyRow.credentialReference,id);if(!/^[a-f0-9]{64}$/.test(secret))throw new ConflictException('Invalid recovery key');
   return {...binding,state:'ready' as const,encrypted,secret};
  }finally{this.renewableOwnerRecoveryBusy.delete(u.accountId);}
 }
 // Staff recovery is explicitly enabled by the Owner, separately from managed Owner recovery.
 private staffRecoveryId(accountId:string){return this.id(accountId)+':staff-recovery-consent-v1';}
 async setStaffRecoveryConsent(u:AuthUser,enabled:boolean){
  await this.authorizeManagedRecovery(u);
  if(process.env.INDEPENDENT_STAFF_RECOVERY_TEST_ACCOUNT!==u.accountId)throw new ForbiddenException('Staff recovery disabled');
  if(typeof enabled!=='boolean')throw new BadRequestException('Explicit staff recovery consent required');
  if(enabled)await this.managedRecoveryKey(u);
  const id=this.staffRecoveryId(u.accountId),status=enabled?'active':'disabled';
  await this.prisma.backupConnection.upsert({where:{id},create:{id,accountId:u.accountId,provider:'independent_staff_recovery_consent',status,updatedAt:new Date()},update:{status,updatedAt:new Date()}});
  return {enabled};
 }
 private async staffRecoveryConsent(u:AuthUser){
  if(!this.managedRecoveryEnabled(u)||process.env.INDEPENDENT_STAFF_RECOVERY_TEST_ACCOUNT!==u.accountId)throw new ForbiddenException('Staff recovery disabled');
  const row=await this.prisma.backupConnection.findUnique({where:{id:this.staffRecoveryId(u.accountId)}});
  if(!row||row.accountId!==u.accountId||row.provider!=='independent_staff_recovery_consent'||row.status!=='active')throw new ForbiddenException('Owner has not enabled staff recovery');
 }
 private async authorizeStaffRecoveryDevice(u:AuthUser,licenseId:string,installationId:string){
  if(typeof licenseId!=='string'||!licenseId||licenseId.length>160||typeof installationId!=='string'||!installationId||installationId.length>256)throw new ForbiddenException('Installation identity required');
  const e=await this.prisma.accountEntitlement.findUnique({where:{accountId:u.accountId},include:{perpetualLicense:true}});
  if(!e||e.perpetualLicense?.id!==licenseId||e.perpetualLicense.accountId!==u.accountId)throw new ForbiddenException('License mismatch');
  const [a,d]=await Promise.all([this.prisma.licenseActivation.findFirst({where:{accountId:u.accountId,licenseId,deviceId:installationId,status:'active',revokedAt:null,deactivatedAt:null}}),this.prisma.licenseDevice.findUnique({where:{licenseId_deviceId:{licenseId,deviceId:installationId}}})]);
  const now=new Date();
  if(!a||a.accountId!==u.accountId||a.licenseId!==licenseId||a.deviceId!==installationId||a.installationId!==installationId||a.status!=='active'||a.revokedAt||a.deactivatedAt||(a.validFrom&&a.validFrom>now)||(a.validUntil&&a.validUntil<=now)||!d||d.accountId!==u.accountId||d.licenseId!==licenseId||d.deviceId!==installationId||d.status!=='active'||d.revokedAt||!d.machineFingerprintHash||d.machineFingerprintHash!==a.machineFingerprintHash)throw new ForbiddenException('Registered installation required');
 }
 /** Read-only renewable staff recovery preview. Fresh paid-period and device
  * evidence is verified under the existing certificate locks before and after
  * projection. Never returns raw records, keys, file IDs, or mutation rights. */
 async renewableStaffSummary(u:AuthUser,input:{licenseId:string;installationId:string;membershipId:string;subscriptionId:string;periodId:string}){
  return this.readRenewableStaff(u,input,false);
 }
 async renewableStaffRestore(u:AuthUser,input:{licenseId:string;installationId:string;membershipId:string;subscriptionId:string;periodId:string}){
  return this.readRenewableStaff(u,input,true);
 }
 private renewableStaffAuthorization(u:AuthUser,input:{licenseId:string;installationId:string;membershipId:string;subscriptionId:string;periodId:string}){
  if(!input||!u.activeMembershipId||input.membershipId!==u.activeMembershipId||!['branch_admin','teacher'].includes(u.role)||process.env.PAYSTACK_MODE!=='test'||process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_TEST_ACCOUNT!==u.accountId||![input.licenseId,input.installationId,input.subscriptionId,input.periodId,input.membershipId].every(v=>typeof v==='string'&&v.length>0&&v.length<=128))throw new ForbiddenException('Renewable staff preview unavailable');
  const certificate={keyId:process.env.ELEEVEON_OFFLINE_CERTIFICATE_KEY_ID,privateKeyPem:process.env.ELEEVEON_OFFLINE_CERTIFICATE_PRIVATE_KEY_PEM?.replace(/\\n/g,'\n')};
  if(!certificate.keyId||!certificate.privateKeyPem)throw new ServiceUnavailableException('Renewable authorization signing unavailable');
  let proof:string|undefined;
  const authorize=async()=>{
   await this.staffRecoveryConsent(u);
   try{
    const {renewRegisteredSubscription}=await import('../licenses/renewable-subscription-renewal.js');
    const scoped=await this.prisma.$transaction(async tx=>{
     const envelope=await renewRegisteredSubscription(tx,{accountId:u.accountId,userId:u.id,licenseId:input.licenseId,installationId:input.installationId},{keyId:certificate.keyId!,privateKeyPem:certificate.privateKeyPem!},undefined,false,input.membershipId);
     const c=JSON.parse(envelope.payload);
     const m=await tx.userMembership.findFirst({where:{id:input.membershipId,accountId:u.accountId,userId:u.id,role:u.role,active:true,status:'active',endedAt:null,suspendedAt:null,user:{active:true},account:{status:'active'}}});
     if(!m||!m.schoolId||!m.branchId||m.role!==u.role||m.id!==input.membershipId||m.accountId!==u.accountId||m.userId!==u.id||c.accountId!==u.accountId||c.licenseId!==input.licenseId||c.installationId!==input.installationId||c.subscriptionId!==input.subscriptionId||c.periodId!==input.periodId||c.acquisition!=='independent_subscription'||c.expiresAt<=Math.floor(Date.now()/1000)||!c.featurePolicy||typeof c.featurePolicy.flags?.reports!=='boolean'||typeof c.featurePolicy.flags?.attendance!=='boolean'||(m.role==='teacher'&&(!m.teacherId||c.edition!=='independent_multi_device')))throw Error('Renewable scope changed');
     return {accountId:u.accountId,membershipId:m.id,role:m.role,schoolId:m.schoolId,branchId:m.branchId,teacherId:m.role==='teacher'?m.teacherId:null,edition:c.edition as 'independent_essentials'|'independent_multi_device',revision:m.updatedAt.toISOString(),features:{reports:c.featurePolicy.flags.reports as boolean,attendance:c.featurePolicy.flags.attendance as boolean}};
    },{isolationLevel:'Serializable',timeout:15000});
    const key=JSON.stringify(scoped);if(proof!==undefined&&proof!==key)throw Error('Renewable scope changed');proof=key;
    const r=await this.row(u);return {...scoped,connected:r?.status==='active'&&!!r.credentialReference};
   }catch{throw new ForbiddenException('Renewable staff authorization unavailable');}
  };
  return authorize;
 }
 private async readRenewableStaff(u:AuthUser,input:{licenseId:string;installationId:string;membershipId:string;subscriptionId:string;periodId:string},restore:boolean){
  const verify=this.renewableStaffAuthorization(u,input);
  let features:{reports:boolean;attendance:boolean}|undefined;
  const authorize=async()=>{const scoped=await verify();features=scoped.features;return scoped;};
  const proposalEvidence=restore&&process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_STAFF_PROPOSAL_TEST_ACCOUNT===u.accountId&&managedProposalSyncEnabled(u.accountId);
  const result=await this.readStaffWorkspaceInternal(u,undefined,[],authorize,proposalEvidence);
  // The projector already checks current teacher assignments and branch scope
  // after reading Drive. The summary returns counts; restore returns only
  // the explicitly scoped, feature-filtered academic projection.
  if(!features)throw new ForbiddenException('Renewable feature policy unavailable');
  if(restore){
   const binding={accountId:u.accountId,scope:result.scope,licenseId:input.licenseId,installationId:input.installationId,subscriptionId:input.subscriptionId,periodId:input.periodId,membershipId:input.membershipId,userId:u.id};
   const {prepareRenewableStaffRestore}=await import('./renewable-staff-summary.js');
   return {...binding,connected:result.connected,snapshot:result.snapshot?prepareRenewableStaffRestore(result.snapshot,features,proposalEvidence&&!!result.refreshEvidence):null,...(result.snapshot&&result.refreshEvidence?{refreshEvidence:result.refreshEvidence}:{})};
  }
  if(!result.snapshot)return {state:result.connected?'no-managed-backup':'drive-disconnected',summary:null};
  const {summarizeRenewableStaffProjection}=await import('./renewable-staff-summary.js');
  return {state:'ready',summary:summarizeRenewableStaffProjection(result.snapshot,features),createdAt:result.snapshot.createdAt};
 }
 /** Test-only submission. A durable reservation binds a single Drive object to
  * the scoped proposal ID and exact encrypted payload content. Acceptance is
  * NOT application or publication. Never grants authoritative writer access. */
 private validateRenewableProposal(initial:StaffScope & {features:{attendance:boolean}},proposal:unknown,snapshot:ReturnType<typeof projectStaffWorkspace>,assignments:ReturnType<typeof validateAssignments>){
  let mutation:ReturnType<typeof validateStaffMutation>;
  try{
   mutation=validateStaffMutation(initial,proposal,rosterFromStaffProjection(snapshot),assignments);
   if(!mutation.baseRevision)throw Error('Authoritative base revision required');
   if(mutation.kind==='attendance'&&(!initial.features.attendance||process.env.INDEPENDENT_STAFF_ATTENDANCE_TEST_ACCOUNT!==initial.accountId))throw Error('Attendance unavailable');
   if(mutation.kind==='score'&&mutation.baseRevision==='missing'&&process.env.INDEPENDENT_STAFF_NEW_SCORE_TEST_ACCOUNT!==initial.accountId)throw Error('New score unavailable');
   assertManagedProposalTarget(snapshot,mutation);
   // Match the authoritative, unredacted revision rather than hashing a staff projection.
   const rows=(name:string)=>snapshot.tables.find(t=>t.name===name)?.rows.map(r=>r.value)??[];
   const table=mutation.kind==='score'?'assessmentEntries':mutation.kind==='attendance'?'attendance':'students';
   const target=rows(table).filter(r=>mutation.kind==='score'?r.studentId===mutation.studentId&&r.classId===mutation.classId&&r.classSubjectId===mutation.classSubjectId&&r.subjectId===mutation.subjectId&&r.academicPeriodId===mutation.academicPeriodId&&r.assessmentStructureItemId===mutation.assessmentId:mutation.kind==='attendance'?r.studentId===mutation.studentId&&r.academicPeriodId===mutation.academicPeriodId&&r.date===mutation.date:r.id===mutation.studentId);
   if(mutation.kind==='score'){
    const items=rows('assessmentStructureItems').filter(r=>r.id===mutation.assessmentId);
    if(items.length!==1||items[0].active===false||items[0].entryMode!=='direct'||typeof items[0].maxScore!=='number'||!Number.isFinite(items[0].maxScore)||items[0].maxScore<=0||mutation.score!>items[0].maxScore)throw Error('Score outside direct assessment range');
   }
   if(mutation.baseRevision==='missing'){
    if(mutation.kind==='student_name'||target.length)throw Error('Target already exists');
   }else{
    const revisions=snapshot.mutationRevisions?.filter(r=>r.table===table&&r.id===target[0]?.id)??[];
    if(target.length!==1||revisions.length!==1||revisions[0].revision!==mutation.baseRevision)throw Error('Authoritative revision changed');
   }
  }catch{throw new BadRequestException('Invalid, stale or unauthorized renewable staff proposal');}
  return mutation;
 }
 async submitRenewableStaffProposal(u:AuthUser,input:{licenseId:string;installationId:string;membershipId:string;subscriptionId:string;periodId:string;proposal:unknown}){
  if(!input||process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_STAFF_PROPOSAL_TEST_ACCOUNT!==u.accountId||!managedProposalSyncEnabled(u.accountId))throw new ForbiddenException('Renewable staff proposals disabled');
  const authorize=this.renewableStaffAuthorization(u,input);
  const initial=await authorize();if(!initial.connected)throw new ConflictException('School Drive disconnected');
  const grant=initial.role==='teacher'?await this.teacherAssignments(initial):null;
  const identity=scopeIdentity(initial);
  const recheck=async()=>{const current=await authorize();if(!current.connected||scopeIdentity(current)!==identity||grant&&(await this.teacherAssignments(current)).revision!==grant.revision)throw new ForbiddenException('Staff authorization changed');};
  const result=await this.readStaffWorkspaceInternal(u,undefined,[],authorize,true);
  if(!result.snapshot||!result.refreshEvidence||result.scope!==identity)throw new ConflictException('Verified managed journal baseline required');
  const mutation=this.validateRenewableProposal(initial,input.proposal,result.snapshot,grant?.assignments??[]);
  const tag=createHash('sha256').update(JSON.stringify([identity,mutation.id])).digest('hex');
  const payload=JSON.stringify({scope:identity,mutation});
  const fingerprint=createHash('sha256').update(payload).digest('hex');
  const reservationId=this.id(u.accountId)+':renewable-staff-proposal-v1:'+tag;
  const provider='independent_renewable_staff_proposal';
  const origin={version:1,userId:u.id,membershipId:input.membershipId,installationId:input.installationId,licenseId:input.licenseId,subscriptionId:input.subscriptionId,periodId:input.periodId};
  const sameOrigin=(row:any)=>{const stored=row.metadata?.renewableProposalOriginV1;return !stored||stored.version===1&&(['userId','membershipId','installationId','licenseId','subscriptionId'] as const).every(k=>stored[k]===origin[k]);};
  const valid=(row:any)=>row&&sameOrigin(row)&&row.accountId===u.accountId&&row.provider===provider&&row.credentialReference===fingerprint&&['active','completed'].includes(row.status)&&typeof row.externalAccountId==='string'&&/^[a-zA-Z0-9_-]{1,200}$/.test(row.externalAccountId);
  const receipt={accepted:true,published:false,id:mutation.id,accountId:u.accountId,userId:u.id,membershipId:input.membershipId,licenseId:input.licenseId,installationId:input.installationId,subscriptionId:input.subscriptionId,periodId:input.periodId,tag};
  await recheck();const token=await this.connectedAccessToken(u),connection=await this.row(u);
  if(connection?.status!=='active'||!connection.credentialReference)throw new ConflictException('Drive connection changed');
  const guard=async()=>{await recheck();const current=await this.row(u);if(current?.status!=='active'||current.credentialReference!==connection.credentialReference)throw new ConflictException('Drive connection changed');};
  let reservation=await this.prisma.backupConnection.findUnique({where:{id:reservationId}});
  if(reservation&&!valid(reservation))throw new ConflictException('Proposal ID already reserved for different content');
  const q=new URLSearchParams({q:`trashed = false and appProperties has { key='eleeveonStaffProposal' and value='${tag}' }`,fields:'nextPageToken,incompleteSearch,files(id,size,appProperties)',pageSize:'2'});
  const lookup=async()=>this.completeDriveListing<{files:{id:string;size:string;appProperties?:Record<string,string>}[];nextPageToken?:string}>(await this.google(token,'https://www.googleapis.com/drive/v3/files?'+q),2);
  const accountTag=createHash('sha256').update(u.accountId).digest('hex');
  const verifyFile=async(file:{id:string;size:string;appProperties?:Record<string,string>})=>{
   if(!reservation||file.id!==reservation.externalAccountId||file.appProperties?.eleeveonStaffProposal!==tag||file.appProperties?.eleeveonStaffProposalAccount!==accountTag||!Number.isSafeInteger(Number(file.size))||Number(file.size)<1||Number(file.size)>16000)throw new ConflictException('Proposal file evidence mismatch');
   const old=await this.readExactDriveText(await this.google(token,'https://www.googleapis.com/drive/v3/files/'+file.id+'?alt=media'),Number(file.size),16000);
   if(this.open(old,tag)!==payload)throw new ConflictException('Proposal content mismatch');
  };
  const finish=async()=>{await guard();const done=await this.prisma.backupConnection.updateMany({where:{id:reservationId,accountId:u.accountId,provider,credentialReference:fingerprint,externalAccountId:reservation!.externalAccountId,status:{in:['active','completed']}},data:{status:'completed',updatedAt:new Date(),lastValidatedAt:new Date()}});if(done.count!==1)throw new ConflictException('Proposal reservation changed');return receipt;};
  let list=await lookup();if(list.nextPageToken||list.files.length>1)throw new ConflictException('Proposal file ambiguous');
  if(list.files.length){await verifyFile(list.files[0]);return finish();}
  if(reservation?.status==='completed')throw new ConflictException('Previously accepted proposal missing; reconcile');
  if(!reservation){
   const generated=await (await this.google(token,'https://www.googleapis.com/drive/v3/files/generateIds?count=1&space=drive&type=files')).json() as {ids?:string[]};
   const allocated=generated.ids?.[0];if(!allocated||!/^[a-zA-Z0-9_-]{1,200}$/.test(allocated))throw new ServiceUnavailableException('Drive proposal allocation failed');
   await guard();reservation=await this.prisma.backupConnection.upsert({where:{id:reservationId},create:{id:reservationId,accountId:u.accountId,provider,status:'active',credentialReference:fingerprint,externalAccountId:allocated,metadata:{renewableProposalOriginV1:origin},updatedAt:new Date()},update:{}});
   if(!valid(reservation))throw new ConflictException('Conflicting proposal reservation');
  }
  // Another request may have completed the same reservation. Reuse the exact ID.
  list=await lookup();if(list.nextPageToken||list.files.length>1)throw new ConflictException('Proposal file ambiguous');
  if(list.files.length){await verifyFile(list.files[0]);return finish();}
  const latestReservation=await this.prisma.backupConnection.findUnique({where:{id:reservationId}});
  if(!latestReservation||!valid(latestReservation)||latestReservation.externalAccountId!==reservation.externalAccountId||latestReservation.status!=='active')throw new ConflictException('Proposal reservation changed; reconcile');
  reservation=latestReservation;
  await guard();const boundary='renewable_proposal_'+randomBytes(16).toString('hex');
  const metadata={id:reservation.externalAccountId,name:'staff-proposal-'+tag+'.json',mimeType:'application/octet-stream',appProperties:{eleeveonStaffProposal:tag,eleeveonStaffProposalAccount:accountTag}};
  const body=`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n${this.seal(payload,tag)}\r\n--${boundary}--`;
  // Never allocate a replacement on a lost response or provider conflict.
  const uploaded=await (await this.google(token,'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',{method:'POST',headers:{'Content-Type':`multipart/related; boundary=${boundary}`},body})).json() as {id?:string};
  if(uploaded.id!==reservation.externalAccountId)throw new ConflictException('Drive proposal response mismatch');
  // Read back the actual encrypted object before returning acceptance.
  list=await lookup();if(list.nextPageToken||list.files.length!==1)throw new ConflictException('Proposal upload awaiting reconciliation');
  await verifyFile(list.files[0]);return finish();
 }
 /** Read-only Owner inbox. This is not writer authorization or publication. */
 async renewableOwnerProposals(u:AuthUser,input:{licenseId:string;installationId:string;membershipId:string;subscriptionId:string;periodId:string;action:'list'|'verify'|'writer-status';tag?:string;page?:string;writerSecret?:string},authoritativeSource?:(source:unknown)=>void){
  if(!input||process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_STAFF_PROPOSAL_TEST_ACCOUNT!==u.accountId||!managedProposalSyncEnabled(u.accountId))throw new ForbiddenException('Renewable proposal review disabled');
  if(!['list','verify','writer-status'].includes(input.action)||input.action!=='list'&&input.page!==undefined||input.action!=='verify'&&input.tag!==undefined||input.action!=='writer-status'&&input.writerSecret!==undefined||input.page!==undefined&&(typeof input.page!=='string'||!input.page||input.page.length>2048)||input.action==='verify'&&(typeof input.tag!=='string'||!/^[a-f0-9]{64}$/.test(input.tag)))throw new BadRequestException('Invalid proposal review request');
  const proof=await this.renewableOwnerRecoveryProof(u,input),{revision,...binding}=proof;
  const guard=async()=>{if(JSON.stringify(await this.renewableOwnerRecoveryProof(u,input))!==JSON.stringify(proof))throw new ForbiddenException('Owner authorization changed');};
  const response=(result:unknown)=>({...binding,action:input.action,result});
  if(input.action==='writer-status'){
   const digest=input.writerSecret===undefined?undefined:this.writerDigest(input.writerSecret);
   const id=this.id(u.accountId)+':journal-writer-v1';
   const read=async()=>{const row=await this.prisma.backupConnection.findUnique({where:{id}});if(row&&(row.accountId!==u.accountId||row.provider!=='independent_journal_writer'||row.status!=='active'||!Number.isSafeInteger(row.schemaVersion)||row.schemaVersion<1||!row.credentialReference||!/^[a-f0-9]{64}$/.test(row.credentialReference)))throw new ConflictException('Invalid writer registration');const pending=await this.prisma.backupConnection.count({where:{accountId:u.accountId,provider:'independent_journal_upload',status:{not:'completed'}}});return {registered:!!row,credentialMatches:!!row&&digest!==undefined&&row.credentialReference===digest,generation:row?.schemaVersion??null,leaseExpiresAt:row?new Date(row.updatedAt.getTime()+120000).toISOString():null,pendingReservations:pending};};
   const status=await read();await guard();if(JSON.stringify(await read())!==JSON.stringify(status))throw new ConflictException('Writer status changed');return response({...status,publicationEnabled:false});
  }
  const token=await this.connectedAccessToken(u),connection=await this.row(u);
  if(connection?.status!=='active'||!connection.credentialReference)throw new ConflictException('Drive connection changed');
  const check=async()=>{await guard();const latest=await this.row(u);if(latest?.status!=='active'||latest.credentialReference!==connection.credentialReference)throw new ConflictException('Drive connection changed');};
  const accountTag=this.journalTag(u),provider='independent_renewable_staff_proposal';
  const filter=`trashed = false and appProperties has { key='eleeveonStaffProposalAccount' and value='${accountTag}' }`+(input.action==='verify'?` and appProperties has { key='eleeveonStaffProposal' and value='${input.tag}' }`:'');
  const q=new URLSearchParams({q:filter,fields:'nextPageToken,incompleteSearch,files(id,size,appProperties)',pageSize:input.action==='verify'?'2':'25'});if(input.page)q.set('pageToken',input.page);
  const list=await this.completeDriveListing<{nextPageToken?:string;files:{id:string;size:string;appProperties?:Record<string,string>}[]}>(await this.google(token,'https://www.googleapis.com/drive/v3/files?'+q),input.action==='verify'?2:25);
  if(input.action==='verify'&&(list.nextPageToken||list.files.length!==1))throw new ConflictException('Proposal missing or ambiguous');
  const seen=new Set<string>(),entries:{tag:string;status:'accepted-unverified'|'origin-unavailable'}[]=[];
  for(const f of list.files){
   const tag=f.appProperties?.eleeveonStaffProposal;
   if(!tag||!/^[a-f0-9]{64}$/.test(tag)||f.appProperties?.eleeveonStaffProposalAccount!==accountTag||seen.has(tag)||input.action==='verify'&&tag!==input.tag||!/^[a-zA-Z0-9_-]{1,200}$/.test(f.id)||!Number.isSafeInteger(Number(f.size))||Number(f.size)<1||Number(f.size)>16000)throw new ConflictException('Invalid or ambiguous proposal metadata');seen.add(tag);
   const id=this.id(u.accountId)+':renewable-staff-proposal-v1:'+tag;
   const reservation=await this.prisma.backupConnection.findUnique({where:{id}});
   if(!reservation){if(input.action==='verify')throw new ConflictException('Renewable reservation unavailable');continue;}
   if(reservation.accountId!==u.accountId||reservation.provider!==provider||reservation.externalAccountId!==f.id||!reservation.credentialReference||!/^[a-f0-9]{64}$/.test(reservation.credentialReference))throw new ConflictException('Proposal reservation mismatch');
   if(reservation.status!=='completed'){if(input.action==='verify')throw new ConflictException('Proposal not yet accepted');continue;}
   const origin=(reservation.metadata as {renewableProposalOriginV1?:{version:number;userId:string;membershipId:string;installationId:string;licenseId:string;subscriptionId:string;periodId:string}}|null)?.renewableProposalOriginV1;
   const validOrigin=origin?.version===1&&[origin.userId,origin.membershipId,origin.installationId,origin.licenseId,origin.subscriptionId,origin.periodId].every(v=>typeof v==='string'&&v.length>0&&v.length<=128)&&origin.licenseId===input.licenseId&&origin.subscriptionId===input.subscriptionId;
   if(input.action==='list'){entries.push({tag,status:validOrigin?'accepted-unverified':'origin-unavailable'});continue;}
   if(!origin||!validOrigin)throw new ConflictException('Original submission device binding unavailable; reconcile');
   const raw=await this.readExactDriveText(await this.google(token,'https://www.googleapis.com/drive/v3/files/'+f.id+'?alt=media'),Number(f.size),16000);
   let data:any,identity:unknown[];
   try{const payload=this.open(raw,tag);if(createHash('sha256').update(payload).digest('hex')!==reservation.credentialReference)throw Error('Fingerprint mismatch');data=JSON.parse(payload);identity=JSON.parse(data.scope);if(!Array.isArray(identity)||identity.length!==6||identity[0]!==u.accountId||identity[1]!==origin.membershipId||typeof data.mutation?.id!=='string'||createHash('sha256').update(JSON.stringify([data.scope,data.mutation.id])).digest('hex')!==tag)throw Error('Scope mismatch');}catch{throw new ConflictException('Encrypted proposal evidence invalid');}
   const m=await this.prisma.userMembership.findUnique({where:{id:origin.membershipId},include:{user:true}});
   if(!m||m.accountId!==u.accountId||m.userId!==origin.userId||(m.role!=='teacher'&&m.role!=='branch_admin')||m.role!==identity[2])throw new ForbiddenException('Original staff membership unavailable');
   const actor:AuthUser={id:m.userId,email:m.user.email,accountId:m.accountId,role:m.role,activeMembershipId:m.id};
   // Current paid period, original device. Never implicitly migrate a proposal to another device.
   const authorize=this.renewableStaffAuthorization(actor,{licenseId:origin.licenseId,installationId:origin.installationId,membershipId:m.id,subscriptionId:origin.subscriptionId,periodId:input.periodId});
   const initial=await authorize();if(!initial.connected||scopeIdentity(initial)!==data.scope)throw new ForbiddenException('Original staff scope changed');
   const grant=initial.role==='teacher'?await this.teacherAssignments(initial):null;
   const projected=await this.readStaffWorkspaceInternal(actor,undefined,[],authorize,true,authoritativeSource);
   if(!projected.snapshot||!projected.refreshEvidence||projected.scope!==data.scope)throw new ConflictException('Verified managed baseline required');
   const mutation=this.validateRenewableProposal(initial,data.mutation,projected.snapshot,grant?.assignments??[]);
   if(JSON.stringify(mutation)!==JSON.stringify(data.mutation))throw new ConflictException('Proposal canonical content changed');
   const latest=await authorize();if(!latest.connected||scopeIdentity(latest)!==data.scope||grant&&(await this.teacherAssignments(latest)).revision!==grant.revision)throw new ForbiddenException('Original staff authorization changed');
   const current=await this.prisma.backupConnection.findUnique({where:{id}});
   if(!current||current.accountId!==u.accountId||current.provider!==provider||current.status!=='completed'||current.externalAccountId!==f.id||current.credentialReference!==reservation.credentialReference||JSON.stringify(current.metadata)!==JSON.stringify(reservation.metadata))throw new ConflictException('Proposal reservation changed');
   await check();return response({tag,scope:identity,mutation,permissionCheckedAt:new Date().toISOString(),status:'verified-for-review',published:false,applicationEnabled:false});
  }
  await check();return response({entries,nextPageToken:list.nextPageToken??null,publicationEnabled:false});
 }
 /** Explicit renewable registration and cooperative transfer. No forced takeover.
  * The same durable writer row and generation used by legacy coordination is retained. */
 async renewableWriterLifecycle(u:AuthUser,input:{licenseId:string;installationId:string;membershipId:string;subscriptionId:string;periodId:string;action:'register'|'transfer';writerSecret:string;targetInstallationId?:string;targetDigest?:string;generation?:number;queuesDrained?:boolean}){
  if(!input||process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_PUBLICATION_TEST_ACCOUNT!==u.accountId||process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_STAFF_PROPOSAL_TEST_ACCOUNT!==u.accountId||!managedProposalSyncEnabled(u.accountId))throw new ForbiddenException('Renewable writer lifecycle disabled');
  const digest=this.writerDigest(input.writerSecret),id=this.id(u.accountId)+':journal-writer-v1',keyId=this.id(u.accountId)+':journal-key-v1';
  const transfer=input.action==='transfer';
  if(!['register','transfer'].includes(input.action)||input.queuesDrained!==true||(!transfer&&(input.targetInstallationId!==undefined||input.targetDigest!==undefined||input.generation!==undefined))||transfer&&(process.env.INDEPENDENT_WRITER_TRANSFER_TEST_ACCOUNT!==u.accountId||typeof input.targetInstallationId!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(input.targetInstallationId)||input.targetInstallationId===input.installationId||typeof input.targetDigest!=='string'||!/^[a-f0-9]{64}$/.test(input.targetDigest)||input.targetDigest===digest||!Number.isSafeInteger(input.generation)||input.generation!<1||input.generation!>=2147483647))throw new BadRequestException('Invalid renewable writer lifecycle request');
  const proof=await this.renewableOwnerRecoveryProof(u,input),{revision,...binding}=proof;
  const target=transfer?{...input,installationId:input.targetInstallationId!}:null;
  const targetProof=target?await this.renewableOwnerRecoveryProof(u,target):null;
  const guard=async()=>{if(JSON.stringify(await this.renewableOwnerRecoveryProof(u,input))!==JSON.stringify(proof)||target&&JSON.stringify(await this.renewableOwnerRecoveryProof(u,target))!==JSON.stringify(targetProof))throw new ForbiddenException('Writer authorization changed');};
  const connection=await this.row(u);if(connection?.status!=='active'||!connection.credentialReference)throw new ConflictException('Connected school Drive required');
  if(this.automaticBackupBusy.has(u.accountId)||[...this.transfers.values()].some(t=>t.account===u.accountId&&t.automatic&&!t.file))throw new ConflictException('Authoritative synchronization busy');
  this.automaticBackupBusy.add(u.accountId);
  try{
   await guard();
   const result=await this.prisma.$transaction(async tx=>{
    const c=await tx.backupConnection.findUnique({where:{id:this.id(u.accountId)}}),k=await tx.backupConnection.findUnique({where:{id:keyId}});
    if(!c||c.accountId!==u.accountId||c.status!=='active'||c.credentialReference!==connection.credentialReference||!k||k.accountId!==u.accountId||k.provider!=='independent_journal_key'||k.status!=='active'||!k.credentialReference||!/^[a-f0-9]{64}$/.test(this.open(k.credentialReference,keyId)))throw new ConflictException('Existing Drive connection and journal key required');
    if(await tx.backupConnection.count({where:{accountId:u.accountId,provider:'independent_journal_upload',status:{not:'completed'}}})||await tx.backupConnection.count({where:{accountId:u.accountId,provider:'independent_renewable_initial_backup',status:{not:'completed'}}}))throw new ConflictException('Unresolved journal or backup uploads prevent writer changes');
    const now=new Date(),metadata={renewableWriterV1:{version:1,licenseId:input.licenseId,subscriptionId:input.subscriptionId,installationId:transfer?input.targetInstallationId!:input.installationId,userId:u.id}};
    const row=await tx.backupConnection.findUnique({where:{id}});
    if(!row){if(transfer)throw new ConflictException('Existing writer required');await tx.backupConnection.create({data:{id,accountId:u.accountId,provider:'independent_journal_writer',status:'active',credentialReference:digest,schemaVersion:1,updatedAt:now,metadata}});return {generation:1,registered:true};}
    const origin=(row.metadata as {renewableWriterV1?:{version:number;licenseId:string;subscriptionId:string;installationId:string;userId:string}}|null)?.renewableWriterV1;
    if(row.accountId!==u.accountId||row.provider!=='independent_journal_writer'||row.status!=='active'||row.credentialReference!==digest||!Number.isSafeInteger(row.schemaVersion)||row.schemaVersion<1||origin&&(origin.version!==1||origin.licenseId!==input.licenseId||origin.subscriptionId!==input.subscriptionId||origin.installationId!==input.installationId||origin.userId!==u.id))throw new ConflictException('Another authoritative writer is registered; no takeover');
    if(transfer&&(row.schemaVersion!==input.generation||row.updatedAt.getTime()<=now.getTime()-120000))throw new ConflictException('Writer generation or lease changed');
    const generation=row.schemaVersion+(transfer?1:0);
    const changed=await tx.backupConnection.updateMany({where:{id,accountId:u.accountId,provider:'independent_journal_writer',status:'active',credentialReference:digest,schemaVersion:row.schemaVersion,updatedAt:row.updatedAt},data:{credentialReference:transfer?input.targetDigest!:digest,schemaVersion:generation,updatedAt:transfer?new Date(0):now,metadata:{...(row.metadata&&typeof row.metadata==='object'&&!Array.isArray(row.metadata)?row.metadata:{}),...metadata}}});
    if(changed.count!==1)throw new ConflictException('Writer changed');return {generation,registered:true};
   },{isolationLevel:'Serializable',timeout:15000});
   await guard();return {...binding,action:input.action,result};
  }finally{this.automaticBackupBusy.delete(u.accountId);}
 }
 /** Owner-authorized publication of verified staff mutations. The browser
  * retains the exact encrypted prepared envelope before publication. No takeover,
  * direct school database mutation, or legacy license bypass is permitted. */
 async renewableOwnerPublication(u:AuthUser,input:{licenseId:string;installationId:string;membershipId:string;subscriptionId:string;periodId:string;action:'claim'|'prepare'|'publish';writerSecret:string;generation?:number;tag?:string;encrypted?:string;digest?:string;ownerEdit?:unknown}){
  if(!input||process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_PUBLICATION_TEST_ACCOUNT!==u.accountId||process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_STAFF_PROPOSAL_TEST_ACCOUNT!==u.accountId||!managedProposalSyncEnabled(u.accountId))throw new ForbiddenException('Renewable publication disabled');
  const hash=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
  if(!['claim','prepare','publish'].includes(input.action)||input.ownerEdit!==undefined&&input.action!=='prepare'||!hash(input.writerSecret)||input.action!=='claim'&&(!hash(input.tag)||!Number.isSafeInteger(input.generation)||input.generation!<1)||input.action==='publish'&&(!hash(input.digest)||typeof input.encrypted!=='string'||Buffer.byteLength(input.encrypted)>1000000)||input.action!=='publish'&&(input.encrypted!==undefined||input.digest!==undefined)||input.action==='claim'&&(input.tag!==undefined||input.generation!==undefined))throw new BadRequestException('Invalid renewable publication request');
  const proof=await this.renewableOwnerRecoveryProof(u,input),{revision,...binding}=proof;
  const guard=async()=>{if(JSON.stringify(await this.renewableOwnerRecoveryProof(u,input))!==JSON.stringify(proof))throw new ForbiddenException('Owner authorization changed');};
  const writerId=this.id(u.accountId)+':journal-writer-v1',digest=this.writerDigest(input.writerSecret);
  const readWriter=async()=>{const row=await this.prisma.backupConnection.findUnique({where:{id:writerId}});if(!row||row.accountId!==u.accountId||row.provider!=='independent_journal_writer'||row.status!=='active'||row.credentialReference!==digest||!Number.isSafeInteger(row.schemaVersion)||row.schemaVersion<1)throw new ForbiddenException('Existing matching writer registration required; no takeover');const origin=(row.metadata as {renewableWriterV1?:{version:number;licenseId:string;subscriptionId:string;installationId:string;userId:string}}|null)?.renewableWriterV1;if(origin&&(origin.version!==1||origin.licenseId!==input.licenseId||origin.subscriptionId!==input.subscriptionId||origin.installationId!==input.installationId||origin.userId!==u.id))throw new ForbiddenException('Writer installation binding changed');return row;};
  const response=(result:unknown)=>({...binding,action:input.action,result});
  if(input.action==='claim'){
   const row=await readWriter();await guard();const now=new Date();
   const result=await this.prisma.backupConnection.updateMany({where:{id:writerId,accountId:u.accountId,provider:'independent_journal_writer',status:'active',credentialReference:digest,schemaVersion:row.schemaVersion},data:{updatedAt:now}});
   if(result.count!==1)throw new ConflictException('Writer changed');await guard();return response({generation:row.schemaVersion,leaseExpiresAt:new Date(now.getTime()+120000).toISOString()});
  }
  const token=await this.connectedAccessToken(u),connection=await this.row(u);
  if(connection?.status!=='active'||!connection.credentialReference)throw new ConflictException('Drive connection unavailable');
  const keyId=this.id(u.accountId)+':journal-key-v1',key=await this.prisma.backupConnection.findUnique({where:{id:keyId}});
  if(!key||key.accountId!==u.accountId||key.provider!=='independent_journal_key'||key.status!=='active'||!key.credentialReference)throw new ConflictException('Existing journal key required');
  const secret=this.open(key.credentialReference,keyId);if(!hash(secret))throw new ConflictException('Invalid journal key');
  const authorizeWriter=async()=>{await guard();const row=await readWriter();if(row.schemaVersion!==input.generation||Date.now()-row.updatedAt.getTime()>=120000)throw new ForbiddenException('Writer lease expired or changed');const c=await this.row(u),k=await this.prisma.backupConnection.findUnique({where:{id:keyId}});if(c?.status!=='active'||c.credentialReference!==connection.credentialReference||!k||k.accountId!==u.accountId||k.provider!==key.provider||k.status!=='active'||k.credentialReference!==key.credentialReference)throw new ConflictException('Drive or journal key changed');};
  const {buildRenewableCorrection,sealRenewableCorrection,openRenewableCorrection,assertRenewableCorrection}=await import('./renewable-publication.js');
  const expected=async(createdAt:string,batchId:string,ownerEdit?:unknown)=>{
   if(ownerEdit!==undefined){
    const {parseOwnerEdit,ownerEditTag,buildOwnerEdit}=await import('./renewable-owner-edit.js');
    const edit=parseOwnerEdit(ownerEdit),identity={accountId:u.accountId,userId:u.id,licenseId:input.licenseId,installationId:input.installationId};
    if(ownerEditTag(identity.accountId,identity.userId,identity.licenseId,identity.installationId,edit)!==input.tag)throw new BadRequestException('Owner edit tag mismatch');
    const rights=await this.renewableOwnerRecoveryProof(u,input,true);const directWriter=await readWriter();if(!(directWriter.metadata as any)?.renewableWriterV1)throw new ForbiddenException('Direct Owner edit requires a bound renewable writer');
    const history=await this.renewableManagedHistory(u,token),latest=history.published[0];
    if(!latest||history.pending.length)throw new ConflictException('Verified managed backup required');
    const recoveryId=this.id(u.accountId)+':managed-recovery-key-v1',recovery=await this.prisma.backupConnection.findUnique({where:{id:recoveryId}});
    if(!recovery||recovery.accountId!==u.accountId||recovery.provider!=='independent_managed_recovery_key'||recovery.status!=='active'||!recovery.credentialReference)throw new ConflictException('Managed recovery key unavailable');
    const recoverySecret=this.open(recovery.credentialReference,recoveryId);if(!hash(recoverySecret))throw new ConflictException('Invalid recovery key');
    const source=await decryptStaffSource(await this.readExactDriveText(await this.google(token,'https://www.googleapis.com/drive/v3/files/'+latest.id+'?alt=media'),Number(latest.size),8*1024*1024),recoverySecret);
    const {verifyInitialSchoolSnapshot}=await import('./renewable-initial-backup.js');verifyInitialSchoolSnapshot(source,u.accountId,input.licenseId,true);
    const {catchUpStaffSnapshot}=await import('./staffJournalCatchup.js');const result=await catchUpStaffSnapshot(source,u.accountId,{list:page=>this.listJournalObjects(u,token,page),get:async id=>(await this.getJournalObject(u,token,id)).encrypted,key:async()=>secret},true,true);
    if(!result.baseline||!result.receiptEvidence)throw new ConflictException('Verified journal history required');
    const freshHistory=await this.renewableManagedHistory(u,token),freshRecovery=await this.prisma.backupConnection.findUnique({where:{id:recoveryId}});
    if(freshHistory.pending.length||freshHistory.published[0]?.id!==latest.id||freshRecovery?.status!=='active'||freshRecovery.credentialReference!==recovery.credentialReference||JSON.stringify(await this.renewableOwnerRecoveryProof(u,input,true))!==JSON.stringify(rights))throw new ConflictException('Owner source changed');
    await authorizeWriter();return buildOwnerEdit(result.source,identity,edit,rights.attendanceAllowed===true,createdAt,batchId);
   }
   let source:unknown;const reviewed=await this.renewableOwnerProposals(u,{...input,action:'verify',tag:input.tag,writerSecret:undefined},s=>{source=s;});
   await authorizeWriter();return buildRenewableCorrection(source,u.accountId,input.installationId,reviewed.result,createdAt,batchId);
  };
  await authorizeWriter();
  if(this.automaticBackupBusy.has(u.accountId))throw new ConflictException('Authoritative synchronization busy');this.automaticBackupBusy.add(u.accountId);
  try{
   const reservationId=this.id(u.accountId)+':journal-upload-v1:proposal:'+input.tag;
   if(await this.prisma.backupConnection.count({where:{accountId:u.accountId,provider:'independent_renewable_initial_backup',status:{not:'completed'}}}))throw new ConflictException('Initial backup publication requires reconciliation');
   if(input.action==='prepare'){
    if(await this.prisma.backupConnection.findUnique({where:{id:reservationId}}))throw new ConflictException('Existing publication reservation; retry original encrypted draft');
    if(await this.prisma.backupConnection.count({where:{accountId:u.accountId,provider:'independent_journal_upload',status:{not:'completed'}}}))throw new ConflictException('Unresolved journal upload');
    const batch=await expected(new Date().toISOString(),randomBytes(16).toString('hex'),input.ownerEdit);const sealed=sealRenewableCorrection(batch,secret);await authorizeWriter();return response({tag:input.tag,...sealed});
   }
   const batch=openRenewableCorrection(input.encrypted!,input.digest!,u.accountId,secret);
   if(batch.proposalReceipt.tag!==input.tag||batch.deviceId!==input.installationId)throw new BadRequestException('Publication envelope binding mismatch');
   const verify=async()=>{const other=await this.prisma.backupConnection.count({where:{accountId:u.accountId,provider:'independent_journal_upload',status:{not:'completed'},id:{not:reservationId}}});if(other)throw new ConflictException('Unresolved journal upload');const fresh=await expected(batch.createdAt,batch.batchId,(batch as typeof batch & {ownerEdit?:unknown}).ownerEdit);assertRenewableCorrection(batch,fresh);};
   // The reusable upload core reads exact prior Drive content before attempting
   // fresh proposal verification. Lost-response retries cannot apply twice.
   const result=await this.journalPutCoordinated(u,input.digest!,input.encrypted!,input.writerSecret,input.tag,input.generation,{require:authorizeWriter,token,verify,binding:{version:1,licenseId:input.licenseId,installationId:input.installationId,userId:u.id,subscriptionId:input.subscriptionId,tag:input.tag!,...((batch as typeof batch & {ownerEdit?:unknown}).ownerEdit!==undefined?{origin:'owner-edit-v1' as const}:{})}});await authorizeWriter();return response({tag:input.tag,digest:input.digest,fileId:result.id,published:true});
  }finally{this.automaticBackupBusy.delete(u.accountId);}
 }
 /** Only receipts tied to a completed renewable reservation and verified
  * published journal history can release a staff queue entry. */
 async renewableStaffAcknowledgements(u:AuthUser,input:{licenseId:string;installationId:string;membershipId:string;subscriptionId:string;periodId:string;proposalIds:unknown}){
  if(!input||process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_PUBLICATION_TEST_ACCOUNT!==u.accountId||process.env.COMMERCIAL_RENEWABLE_SUBSCRIPTION_STAFF_PROPOSAL_TEST_ACCOUNT!==u.accountId||!managedProposalSyncEnabled(u.accountId))throw new ForbiddenException('Renewable acknowledgements disabled');
  let ids:string[];try{ids=requestedProposalIds(input.proposalIds);}catch{throw new BadRequestException('Invalid acknowledgement IDs');}
  const verify=this.renewableStaffAuthorization(u,input),initial=await verify();const result=await this.readStaffWorkspaceInternal(u,undefined,ids,verify,true);
  const receipts=[] as {id:string;tag:string;fingerprint:string}[];
  const token=await this.connectedAccessToken(u),connection=await this.row(u),keyId=this.id(u.accountId)+':journal-key-v1',key=await this.prisma.backupConnection.findUnique({where:{id:keyId}});
  if(connection?.status!=='active'||!connection.credentialReference||!key||key.accountId!==u.accountId||key.provider!=='independent_journal_key'||key.status!=='active'||!key.credentialReference)throw new ConflictException('Acknowledgement evidence unavailable');
  const secret=this.open(key.credentialReference,keyId);const {openRenewableCorrection}=await import('./renewable-publication.js');
  for(const item of result.proposalAcknowledgements??[]){
   const row=await this.prisma.backupConnection.findUnique({where:{id:this.id(u.accountId)+':renewable-staff-proposal-v1:'+item.tag}});
   const origin=(row?.metadata as any)?.renewableProposalOriginV1;
   const published=await this.prisma.backupConnection.findUnique({where:{id:this.id(u.accountId)+':journal-upload-v1:proposal:'+item.tag}});
   if(row?.accountId===u.accountId&&row.provider==='independent_renewable_staff_proposal'&&row.status==='completed'&&origin?.version===1&&origin.userId===u.id&&origin.membershipId===input.membershipId&&origin.licenseId===input.licenseId&&origin.subscriptionId===input.subscriptionId&&published?.accountId===u.accountId&&published.provider==='independent_journal_upload'&&published.status==='completed'&&result.refreshEvidence?.journalDigests.includes(published.credentialReference??'')&&published.externalAccountId){
    const publication=(published.metadata as any)?.renewablePublicationV1;
    if(publication?.version!==1||publication.tag!==item.tag||publication.licenseId!==input.licenseId||publication.subscriptionId!==input.subscriptionId)continue;
    const object=await this.getJournalObject(u,token,published.externalAccountId);if(object.digest!==published.credentialReference)throw new ConflictException('Published receipt digest changed');
    const batch=openRenewableCorrection(object.encrypted,object.digest,u.accountId,secret);if(batch.proposalReceipt.tag!==item.tag||batch.proposalReceipt.fingerprint!==item.fingerprint)throw new ConflictException('Published receipt mismatch');receipts.push(item);
   }
  }
  const last=await this.row(u),lastKey=await this.prisma.backupConnection.findUnique({where:{id:keyId}});if(last?.status!=='active'||last.credentialReference!==connection.credentialReference||lastKey?.status!=='active'||lastKey.credentialReference!==key.credentialReference||scopeIdentity(await verify())!==scopeIdentity(initial))throw new ForbiddenException('Staff scope changed');return {accountId:u.accountId,userId:u.id,licenseId:input.licenseId,installationId:input.installationId,membershipId:input.membershipId,subscriptionId:input.subscriptionId,periodId:input.periodId,scope:result.scope,receipts};
 }
 private readonly staffRecoveryBusy=new Set<string>();
 async readStaffWorkspace(u:AuthUser,licenseId:string,installationId:string,rawProposalIds?:unknown){
  let ids:string[]=[];if(managedProposalSyncEnabled(u.accountId)){try{ids=requestedProposalIds(rawProposalIds);}catch{throw new BadRequestException('Invalid proposal acknowledgement request');}}
  // Public endpoint always supplies a device binding (even when missing/invalid).
  return this.readStaffWorkspaceInternal(u,{licenseId,installationId},ids);
 }
 private async managedProposalRoster(u:AuthUser,binding?:{licenseId:string;installationId:string}){
  if(!managedProposalSyncEnabled(u.accountId))throw new ForbiddenException('Managed proposal synchronization disabled');
  const result=await this.readStaffWorkspaceInternal(u,binding,[]);
  if(!result.connected||!result.snapshot||!result.refreshEvidence)throw new ForbiddenException('Current managed backup and verified journal history required');
  return {published:true,roster:rosterFromStaffProjection(result.snapshot),snapshot:result.snapshot};
 }
 // Unbound internal invocation is only for Owner revalidation of an already
 // stored proposal after verifying its live submitter membership.
 private async readStaffWorkspaceInternal(u:AuthUser,binding:{licenseId:string;installationId:string}|undefined,ids:string[],renewableScope?:()=>Promise<StaffScope & {edition:string;connected:boolean}>,renewableProposal=false,authoritativeSource?:(source:unknown)=>void){
  await this.staffRecoveryConsent(u);const scope=renewableScope?await renewableScope():await this.staffSyncStatus(u);if(binding)await this.authorizeStaffRecoveryDevice(u,binding.licenseId,binding.installationId);
  const staffScopeKey=(s:StaffScope)=>scopeIdentity({...s,teacherId:s.role==='teacher'?s.teacherId:null});
  const identity=staffScopeKey(scope);const grant=scope.role==='teacher'?await this.teacherAssignments(scope):null;
  if(!scope.connected){if(renewableScope&&(await renewableScope()).connected)throw new ForbiddenException('Recovery connection changed');return {accountId:u.accountId,scope:identity,connected:false,snapshot:null};}
  if(this.staffRecoveryBusy.has(u.accountId)||this.staffRecoveryBusy.size>=2)throw new ConflictException('Staff recovery busy; retry');
  this.staffRecoveryBusy.add(u.accountId);
  try{
   const token=await this.connectedAccessToken(u),prefix=this.managedPrefix(u);
   const q=new URLSearchParams({q:`trashed = false and name contains '${prefix}'`,fields:'files(id,name,createdTime,size),nextPageToken,incompleteSearch',pageSize:'100',orderBy:'createdTime desc'});
   const listing=await (await this.google(token,'https://www.googleapis.com/drive/v3/files?'+q)).json() as {files?:{id:string;name:string;createdTime:string;size:string}[];nextPageToken?:string;incompleteSearch?:boolean};
   if(!Array.isArray(listing.files))throw new ServiceUnavailableException('Invalid Drive listing');
   if(listing.incompleteSearch)throw new ServiceUnavailableException('Managed backup search incomplete; retry');
   const f=listing.files.find(f=>typeof f.name==='string'&&f.name.startsWith(prefix)&&f.name.endsWith('.eleeveonbak'));
   if(!f){if(listing.nextPageToken)throw new ConflictException('Managed backup listing incomplete');if(renewableScope&&!(await renewableScope()).connected)throw new ForbiddenException('Recovery connection changed');return {accountId:u.accountId,scope:identity,connected:true,snapshot:null};}
   const size=Number(f.size);if(!/^[a-zA-Z0-9_-]{1,200}$/.test(f.id)||!Number.isSafeInteger(size)||size<1||size>STAFF_ARCHIVE_LIMIT||!Number.isFinite(Date.parse(f.createdTime)))throw new ConflictException('Managed backup exceeds staff recovery pilot limits or is invalid');
   const id=this.id(u.accountId)+':managed-recovery-key-v1';const keyRow=await this.prisma.backupConnection.findUnique({where:{id}});
   if(!keyRow||keyRow.accountId!==u.accountId||keyRow.provider!=='independent_managed_recovery_key'||keyRow.status!=='active'||!keyRow.credentialReference)throw new ConflictException('Managed recovery key unavailable');
   const response=await this.google(token,'https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(f.id)+'?alt=media');const reader=response.body?.getReader();if(!reader)throw new ServiceUnavailableException('Empty managed backup');const chunks:Uint8Array[]=[];let count=0;
   try{while(true){const r=await reader.read();if(r.done)break;count+=r.value.length;if(count>size)throw new ServiceUnavailableException('Backup size mismatch');chunks.push(r.value);}}finally{await reader.cancel();}
   if(count!==size)throw new ServiceUnavailableException('Incomplete managed backup');
   let snapshot;let proposalAcknowledgements:{id:string;tag:string;fingerprint:string}[]|undefined;let refreshEvidence:{version:1;journalDigests:string[]}|undefined;try{
    let source=await decryptStaffSource(Buffer.concat(chunks).toString('utf8'),this.open(keyRow.credentialReference,id));
    if(process.env.INDEPENDENT_STAFF_JOURNAL_CATCHUP_TEST_ACCOUNT===u.accountId){
     const {catchUpStaffSnapshot}=await import('./staffJournalCatchup.js');
     const tag=this.journalTag(u);
     const result=await catchUpStaffSnapshot(source,u.accountId,{
      list:async page=>{const q=new URLSearchParams({q:`trashed = false and appProperties has { key='eleeveonJournal' and value='${tag}' }`,fields:'nextPageToken,incompleteSearch,files(id,appProperties)',pageSize:'100'});if(page)q.set('pageToken',page);return this.completeDriveListing<{files:{id:string;appProperties?:Record<string,string>}[];nextPageToken?:string}>(await this.google(token,'https://www.googleapis.com/drive/v3/files?'+q),100);},
      get:async fileId=>{const r=await this.google(token,'https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(fileId)+'?alt=media');const reader=r.body?.getReader();if(!reader)throw Error('Empty journal');const parts:Uint8Array[]=[];let bytes=0;try{while(true){const part=await reader.read();if(part.done)break;bytes+=part.value.length;if(bytes>1000000)throw Error('Journal size limit');parts.push(part.value);}}finally{await reader.cancel();}return Buffer.concat(parts).toString('utf8');},
      key:async()=>{const keyId=this.id(u.accountId)+':journal-key-v1';const row=await this.prisma.backupConnection.findUnique({where:{id:keyId}});if(!row||row.accountId!==u.accountId||row.provider!=='independent_journal_key'||row.status!=='active'||!row.credentialReference)throw Error('Owner must provision journal key');return this.open(row.credentialReference,keyId);}
     },!!renewableScope);source=result.source;
     if(ids.length&&result.baseline&&result.publishedProposalReceipts)proposalAcknowledgements=scopedProposalAcknowledgements(scope,ids,result.publishedProposalReceipts);
     if(result.baseline&&result.journalDigests&&process.env.INDEPENDENT_STAFF_REFRESH_TEST_ACCOUNT===u.accountId)refreshEvidence={version:1,journalDigests:result.journalDigests};
    }
    snapshot=projectStaffWorkspace(scope,source,grant?.assignments??[],(!renewableScope||renewableProposal)&&!!refreshEvidence&&process.env.INDEPENDENT_STAFF_PROPOSAL_TEST_ACCOUNT===u.accountId);
    if(authoritativeSource&&refreshEvidence)authoritativeSource(source);
   }catch{throw new ConflictException('Managed backup or journal catch-up cannot be projected safely; ask the Owner to reconcile or publish a newer managed backup');}
   // Revalidate live permissions and device after the network and cryptographic work.
   await this.staffRecoveryConsent(u);const latest=renewableScope?await renewableScope():await this.staffSyncStatus(u);if(binding)await this.authorizeStaffRecoveryDevice(u,binding.licenseId,binding.installationId);
   if(staffScopeKey(latest)!==identity||latest.edition!==scope.edition||!latest.connected)throw new ForbiddenException('Staff scope changed');
   if(grant&&(await this.teacherAssignments(latest)).revision!==grant.revision)throw new ForbiddenException('Teacher assignments changed');
   return {accountId:u.accountId,scope:identity,connected:true,snapshot,...(refreshEvidence?{refreshEvidence}:{}),...(proposalAcknowledgements?{proposalAcknowledgements}:{})};
  }finally{this.staffRecoveryBusy.delete(u.accountId);}
 }
 async status(u:AuthUser){await this.authorize(u);const r=await this.row(u);return {connected:r?.status==='active'&&!!r.credentialReference,status:r?.status??'disconnected',lastValidatedAt:r?.lastValidatedAt??null};}
 async begin(u:AuthUser){await this.authorize(u);this.key();const client=this.env('DRIVE_OAUTH_CLIENT_ID'),redirect=this.env('DRIVE_OAUTH_REDIRECT_URI');this.env('DRIVE_OAUTH_CLIENT_SECRET');const nonce=randomBytes(32).toString('base64url'), verifier=randomBytes(48).toString('base64url');const id=this.id(u.accountId)+':pending';const metadata={nonceHash:createHash('sha256').update(nonce).digest('hex'),userId:u.id,expires:Date.now()+600000};const credentialReference=this.seal(verifier,id);await this.prisma.backupConnection.upsert({where:{id},create:{id,accountId:u.accountId,provider:'google_drive_oauth_pending',status:'pending',updatedAt:new Date(),metadata,credentialReference},update:{status:'pending',metadata,credentialReference,updatedAt:new Date()}});const q=new URLSearchParams({client_id:client,redirect_uri:redirect,response_type:'code',scope,access_type:'offline',prompt:'consent',state:nonce,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'});return {authorizationUrl:'https://accounts.google.com/o/oauth2/v2/auth?'+q};}
 private async token(params:Record<string,string>){let res:Response;try{res=await fetch('https://oauth2.googleapis.com/token',{method:'POST',body:new URLSearchParams({...params,client_id:this.env('DRIVE_OAUTH_CLIENT_ID'),client_secret:this.env('DRIVE_OAUTH_CLIENT_SECRET')}),signal:AbortSignal.timeout(15000)});}catch{throw new ServiceUnavailableException('Google token service unavailable');}const t=await res.json() as {access_token?:string;refresh_token?:string;scope?:string;error?:string};if(!res.ok||!t.access_token){if(t.error==='invalid_grant') throw new ConflictException('Google authorization expired or revoked; reconnect required');throw new ServiceUnavailableException('Google token exchange failed');}return t;}
 async complete(u:AuthUser,code:string,state:string){await this.authorize(u);if(typeof code!=='string'||typeof state!=='string'||code.length>4096||state.length>128)throw new BadRequestException('Invalid OAuth response');const id=this.id(u.accountId)+':pending';const p=await this.prisma.backupConnection.findUnique({where:{id}});const m=p?.metadata as {nonceHash?:string;userId?:string;expires?:number}|null;if(!p||p.status!=='pending'||!p.credentialReference||!m||m.userId!==u.id||!m.expires||m.expires<Date.now()||m.nonceHash!==createHash('sha256').update(state).digest('hex'))throw new BadRequestException('Invalid or expired OAuth state');const verifier=this.open(p.credentialReference,id);const consumed=await this.prisma.backupConnection.updateMany({where:{id,status:'pending',credentialReference:p.credentialReference},data:{status:'consumed',credentialReference:null,metadata:{},updatedAt:new Date()}});if(consumed.count!==1)throw new ConflictException('OAuth state already used');const t=await this.token({grant_type:'authorization_code',code,code_verifier:verifier,redirect_uri:this.env('DRIVE_OAUTH_REDIRECT_URI')});if(!t.refresh_token||!t.scope?.split(' ').includes(scope))throw new BadRequestException('Google did not grant persistent Drive access');await this.authorize(u);const key=this.id(u.accountId);const credentialReference=this.seal(t.refresh_token,key);await this.prisma.backupConnection.upsert({where:{id:key},create:{id:key,accountId:u.accountId,provider:'google_drive',status:'active',credentialReference,updatedAt:new Date(),lastValidatedAt:new Date()},update:{status:'active',credentialReference,connectedAt:new Date(),disconnectedAt:null,lastValidatedAt:new Date(),updatedAt:new Date()}});return {connected:true};}
 // Server-only; never expose Google credentials through a controller.
 async ownerAccessToken(u:AuthUser){await this.authorize(u);return this.connectedAccessToken(u);}
 private async connectedAccessToken(u:AuthUser){const r=await this.row(u);if(!r||r.status!=='active'||!r.credentialReference)throw new ConflictException('Connect Google Drive first');const t=await this.token({grant_type:'refresh_token',refresh_token:this.open(r.credentialReference,r.id)});const changed=await this.prisma.backupConnection.updateMany({where:{id:r.id,status:'active',credentialReference:r.credentialReference},data:{lastValidatedAt:new Date(),updatedAt:new Date(),...(t.refresh_token?{credentialReference:this.seal(t.refresh_token,r.id)}:{})}});if(changed.count!==1)throw new ConflictException('Drive connection changed; retry');return t.access_token!;}
 private prefix(u:AuthUser){return 'eleeveon-'+u.accountId.replace(/[^a-zA-Z0-9_-]/g,'_').slice(0,100)+'-';}
 /** Metadata is not a memory bound: enforce the declared size while consuming the stream. */
 private async readExactDriveText(response:Response,size:number,limit:number){
  if(!Number.isSafeInteger(size)||size<1||size>limit){await response.body?.cancel().catch(()=>{});throw new ServiceUnavailableException('Invalid Drive object size');}
  const reader=response.body?.getReader();if(!reader)throw new ServiceUnavailableException('Empty Drive object');
  const bytes=Buffer.alloc(size);let offset=0;
  try{while(true){const part=await reader.read();if(part.done)break;if(part.value.length>size-offset)throw new ServiceUnavailableException('Drive object exceeds declared size');bytes.set(part.value,offset);offset+=part.value.length;}}
  finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
  if(offset!==size)throw new ServiceUnavailableException('Incomplete Drive object');
  return bytes.toString('utf8');
 }
 private async completeDriveListing<T extends {files?:unknown[];nextPageToken?:string;incompleteSearch?:boolean}>(response:Response,limit:number):Promise<T>{
  const listing=await response.json() as T;
  if(!listing||!Array.isArray(listing.files)||listing.files.length>limit||listing.incompleteSearch===true||(listing.nextPageToken!==undefined&&(typeof listing.nextPageToken!=='string'||!listing.nextPageToken||listing.nextPageToken.length>2048)))throw new ServiceUnavailableException('Drive search incomplete or invalid; retry');
  return listing;
 }
 private async google(token:string,url:string,init:RequestInit={}){let res:Response;try{res=await fetch(url,{...init,redirect:'error',headers:{...init.headers,Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(30000)});}catch{throw new ServiceUnavailableException('Google Drive request unavailable');}if(!res.ok)throw new ServiceUnavailableException(`Google Drive request failed (${res.status})`);return res;}
 async listBackups(u:AuthUser){const token=await this.ownerAccessToken(u);const q=new URLSearchParams({q:`trashed = false and name contains '${this.prefix(u)}'`,fields:'files(id,name,createdTime,size),nextPageToken',pageSize:'100',orderBy:'createdTime desc'});const data=await (await this.google(token,'https://www.googleapis.com/drive/v3/files?'+q)).json() as {files?:{id:string;name:string}[]};return (data.files??[]).filter(f=>f.name.startsWith(this.prefix(u))&&!f.name.startsWith(this.pendingManagedPrefix(u))&&f.name.endsWith('.eleeveonbak'));}
 /** Read-only retention diagnostics: age is a review hint, never proof of abandonment. */
 async managedBackupInventory(u:AuthUser){
  await this.authorizeManagedRecovery(u);
  const token=await this.ownerAccessToken(u),managed=this.managedPrefix(u),pending=this.pendingManagedPrefix(u);
  const now=Date.now(),cutoff=now-7*24*60*60*1000;
  const seen=new Set<string>(),pages=new Set<string>();
  const candidates:{name:string;createdTime:string;modifiedTime:string;bytes:number}[]=[];
  let published=0,unpublished=0,review=0,publishedBytes=0,pendingBytes=0,page:string|undefined,complete=true;
  for(let i=0;i<5;i++){
   const q=new URLSearchParams({q:`trashed = false and (name contains '${managed}' or name contains '${pending}')`,fields:'nextPageToken,incompleteSearch,files(id,name,createdTime,modifiedTime,size,trashed)',pageSize:'100',orderBy:'createdTime desc'});
   if(page)q.set('pageToken',page);
   const data=await (await this.google(token,'https://www.googleapis.com/drive/v3/files?'+q)).json() as {files?:{id:string;name:string;createdTime:string;modifiedTime:string;size:string;trashed:boolean}[];nextPageToken?:string;incompleteSearch?:boolean};
   if(!Array.isArray(data.files)||data.files.length>100)throw new ServiceUnavailableException('Invalid Drive inventory');
   if(data.incompleteSearch)complete=false;
   for(const file of data.files){
    if(!file||typeof file.name!=='string'||file.trashed!==false)continue;
    const isPending=file.name.startsWith(pending),isManaged=file.name.startsWith(managed);
    if(!isPending&&!isManaged)continue;
    const suffix=file.name.slice((isPending?pending:managed).length);
    // Match only the application's generated managed filenames, not arbitrary user files.
    if(!/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{16}\.eleeveonbak$/.test(suffix))continue;
    const bytes=Number(file.size),created=Date.parse(file.createdTime),modified=Date.parse(file.modifiedTime);
    if(!/^[a-zA-Z0-9_-]{1,200}$/.test(file.id)||!Number.isSafeInteger(bytes)||bytes<1||bytes>this.maxTransfer||!Number.isFinite(created)||!Number.isFinite(modified)||modified<created){complete=false;continue;}
    if(seen.has(file.id)){complete=false;continue;}seen.add(file.id);
    if(isPending){unpublished++;pendingBytes+=bytes;
     if(created<=cutoff&&modified<=cutoff){review++;if(candidates.length<20)candidates.push({name:file.name,createdTime:file.createdTime,modifiedTime:file.modifiedTime,bytes});}
    }else{published++;publishedBytes+=bytes;}
   }
   const next=data.nextPageToken;if(!next){page=undefined;break;}
   if(typeof next!=='string'||next.length>2048||pages.has(next)){complete=false;break;}
   pages.add(next);page=next;
  }
  if(page)complete=false;
  await this.authorizeManagedRecovery(u);
  return {accountId:u.accountId,complete,published,unpublished,review,publishedBytes,pendingBytes,candidates,reviewAfterDays:7};
 }
 async downloadBackup(u:AuthUser,id:string){if(!/^[a-zA-Z0-9_-]{1,200}$/.test(id))throw new BadRequestException('Invalid file ID');const token=await this.ownerAccessToken(u);const url='https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(id);const meta=await (await this.google(token,url+'?fields=name,trashed,size')).json() as {name:string;trashed:boolean;size?:string};if(meta.trashed||!meta.name.startsWith(this.prefix(u))||!meta.name.endsWith('.eleeveonbak'))throw new ForbiddenException('Backup outside account scope');const size=Number(meta.size);if(!Number.isSafeInteger(size)||size<1||size>1500000)throw new BadRequestException('Backup exceeds current gateway limit');return {encrypted:await this.readExactDriveText(await this.google(token,url+'?alt=media'),size,1500000)};}
 async uploadBackup(u:AuthUser,encrypted:string){if(typeof encrypted!=='string'||Buffer.byteLength(encrypted)>1500000)throw new BadRequestException('Backup exceeds current 1.5 MB gateway limit');let a:any;try{a=JSON.parse(encrypted);}catch{throw new BadRequestException('Invalid encrypted archive');}if(a?.format!=='eleeveon-independent-encrypted'||a.version!==1||a.cipher!=='AES-256-GCM'||a.kdf!=='PBKDF2-SHA256'||a.iterations!==310000||typeof a.payload!=='string'||typeof a.salt!=='string'||typeof a.iv!=='string')throw new BadRequestException('Invalid encrypted archive');const token=await this.ownerAccessToken(u);const name=this.prefix(u)+new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomBytes(8).toString('hex')+'.eleeveonbak';const boundary='eleeveon_'+randomBytes(16).toString('hex');const body=`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({name,mimeType:'application/octet-stream'})}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n${encrypted}\r\n--${boundary}--`;return (await this.google(token,'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name',{method:'POST',headers:{'Content-Type':`multipart/related; boundary=${boundary}`},body})).json();}
 private readonly transfers = new Map<string,{url:string;account:string;user:string;size:number;name:string;expires:number;busy:boolean;file?:{id:string;name:string;size:string};automatic?:{writer:string;generation:number;previousId:string|null;sha256:string;attemptId?:string}}>();
 private readonly maxTransfer = 256*1024*1024;
 private readonly automaticBackupBusy=new Set<string>();
 async startAutomaticTransfer(u:AuthUser,size:number,automatic:{writer:string;generation:number;previousId:string|null;sha256:string;attemptId?:string}){
  if(!automatic)throw new BadRequestException('Automatic backup binding required');
  if(this.automaticBackupBusy.has(u.accountId))throw new ConflictException('Automatic backup coordination busy');
  this.automaticBackupBusy.add(u.accountId);
  try{return await this.startTransfer(u,size,true,automatic);}finally{this.automaticBackupBusy.delete(u.accountId);}
 }
 async startTransfer(u:AuthUser,size:number,managed=false,automatic?:{writer:string;generation:number;previousId:string|null;sha256:string;attemptId?:string}){
  if(automatic!==undefined){
   if(!managed||!automatic||(automatic.attemptId!==undefined&&(typeof automatic.attemptId!=='string'||!/^[a-f0-9]{32}$/.test(automatic.attemptId)))||typeof automatic.sha256!=='string'||!/^[a-f0-9]{64}$/.test(automatic.sha256)||!(automatic.previousId===null||typeof automatic.previousId==='string'&&/^[a-zA-Z0-9_-]{1,200}$/.test(automatic.previousId)))throw new BadRequestException('Invalid automatic backup request');
   await this.requireAutomaticBackupWriter(u,automatic.writer,automatic.generation);
   const latest=await this.latestManagedBackup(u);if(!latest.connected||(latest.file?.id??null)!==automatic.previousId)throw new ConflictException('Managed backup history changed; review before retry');
  }
  if(managed){await this.authorizeManagedRecovery(u);await this.managedRecoveryKey(u);}
  const token=await this.ownerAccessToken(u);
  if(!Number.isSafeInteger(size)||size<1||size>this.maxTransfer)throw new BadRequestException('Invalid backup size (maximum 256 MiB)');
  if(automatic&&process.env.INDEPENDENT_STAFF_RECOVERY_TEST_ACCOUNT===u.accountId&&size>STAFF_ARCHIVE_LIMIT)throw new ConflictException('Automatic snapshot exceeds current staff recovery size limit; previous backup preserved');
  for(const [id,t] of this.transfers)if(t.expires<Date.now()&&!t.busy)this.transfers.delete(id);
  if(automatic&&[...this.transfers.values()].some(t=>t.account===u.accountId&&t.automatic&&!t.file))throw new ConflictException('Another automatic backup is uploading');
  if(this.transfers.size>=500||[...this.transfers.values()].filter(t=>t.account===u.accountId&&!t.file).length>=3)throw new ConflictException('Too many active transfers');
  const name=(automatic?this.pendingManagedPrefix(u):managed?this.managedPrefix(u):this.prefix(u))+new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomBytes(8).toString('hex')+'.eleeveonbak';
  const res=await this.google(token,'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size',{method:'POST',headers:{'Content-Type':'application/json','X-Upload-Content-Type':'application/octet-stream','X-Upload-Content-Length':String(size)},body:JSON.stringify({name,mimeType:'application/octet-stream',...(automatic?.attemptId?{appProperties:this.automaticAttemptProperties(automatic.attemptId,automatic.generation,automatic.previousId)}:{})})});
  const url=res.headers.get('location');if(!url||new URL(url).origin!=='https://www.googleapis.com')throw new ServiceUnavailableException('Invalid Google upload session');
  const id=randomBytes(24).toString('hex');this.transfers.set(id,{url,account:u.accountId,user:u.id,size,name,expires:Date.now()+3600000,busy:false,...(automatic?{automatic}: {})});return {id};
 }
 private automaticAttemptProperties(attemptId:string,generation:number,previousId:string|null){return {eleeveonAutoAttempt:attemptId,eleeveonAutoGeneration:String(generation),eleeveonAutoPrevious:createHash('sha256').update(JSON.stringify(previousId)).digest('hex')};}
 /** Abandon only an unfinished attempt belonging to this Owner and writer; never delete a Drive file. */
 async abandonAutomaticAttempt(u:AuthUser,b:{attemptId:string;writer:string;generation:number}){
  if(typeof b?.attemptId!=='string'||!/^[a-f0-9]{32}$/.test(b.attemptId))throw new BadRequestException('Invalid automatic attempt');
  await this.requireAutomaticBackupWriter(u,b.writer,b.generation);
  if(this.automaticBackupBusy.has(u.accountId))throw new ConflictException('Automatic backup coordination busy');
  this.automaticBackupBusy.add(u.accountId);
  try{
   const matches=[...this.transfers.entries()].filter(([,t])=>t.account===u.accountId&&t.user===u.id&&t.automatic?.attemptId===b.attemptId);
   if(matches.some(([,t])=>t.automatic?.writer!==b.writer||t.automatic?.generation!==b.generation))throw new ConflictException('Interrupted backup writer changed');
   if(matches.some(([,t])=>t.busy))throw new ConflictException('Transfer busy');
   for(const [id,t] of matches){t.busy=true;try{if(!t.file)try{await fetch(t.url,{method:'DELETE',redirect:'error',signal:AbortSignal.timeout(10000)});}catch{/* incomplete upload remains unpublished */}this.transfers.delete(id);}finally{t.busy=false;}}
   return {abandoned:true};
  }finally{this.automaticBackupBusy.delete(u.accountId);}
 }
 /** Recover a verified candidate using Drive metadata, even after the server's transfer map was lost. */
 async recoverAutomaticPublication(u:AuthUser,b:{attemptId:string;writer:string;generation:number;previousId:string|null;sha256:string;bytes:number;fileId:string}){
  if(!b||typeof b.attemptId!=='string'||!/^[a-f0-9]{32}$/.test(b.attemptId)||typeof b.fileId!=='string'||!/^[a-zA-Z0-9_-]{1,200}$/.test(b.fileId)||typeof b.sha256!=='string'||!/^[a-f0-9]{64}$/.test(b.sha256)||!Number.isSafeInteger(b.bytes)||b.bytes<1||b.bytes>this.maxTransfer||!(b.previousId===null||typeof b.previousId==='string'&&/^[a-zA-Z0-9_-]{1,200}$/.test(b.previousId)))throw new BadRequestException('Invalid interrupted backup binding');
  await this.requireAutomaticBackupWriter(u,b.writer,b.generation);
  if(process.env.INDEPENDENT_STAFF_RECOVERY_TEST_ACCOUNT===u.accountId&&b.bytes>STAFF_ARCHIVE_LIMIT)throw new ConflictException('Automatic snapshot exceeds current staff recovery size limit; previous backup preserved');
  if(this.automaticBackupBusy.has(u.accountId))throw new ConflictException('Automatic backup coordination busy');
  this.automaticBackupBusy.add(u.accountId);
  try{
   const token=await this.ownerAccessToken(u),url='https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(b.fileId);
   const meta=await (await this.google(token,url+'?fields=id,name,size,trashed,sha256Checksum,appProperties')).json() as {id:string;name:string;size:string;trashed:boolean;sha256Checksum?:string;appProperties?:Record<string,string>};
   const properties=this.automaticAttemptProperties(b.attemptId,b.generation,b.previousId);
   const pending=this.pendingManagedPrefix(u),managed=this.managedPrefix(u);
   if(meta.id!==b.fileId||meta.trashed||typeof meta.name!=='string'||!meta.name.endsWith('.eleeveonbak')||!(meta.name.startsWith(pending)||meta.name.startsWith(managed))||Number(meta.size)!==b.bytes||meta.sha256Checksum?.toLowerCase()!==b.sha256||Object.entries(properties).some(([k,v])=>meta.appProperties?.[k]!==v))throw new ConflictException('Interrupted backup candidate binding differs; review backup history');
   const latest=await this.latestManagedBackup(u);
   if(!latest.connected)throw new ConflictException('Drive disconnected');
   if(meta.name.startsWith(managed)){
    if(latest.file?.id===meta.id)return {id:meta.id,name:meta.name};
    if((latest.file?.id??null)===b.previousId)throw new ServiceUnavailableException('Waiting for published backup to appear in Drive history');
    throw new ConflictException('Published backup is no longer latest');
   }
   if((latest.file?.id??null)!==b.previousId)throw new ConflictException('Managed backup history changed; candidate not published');
   await this.requireAutomaticBackupWriter(u,b.writer,b.generation);
   const name=managed+meta.name.slice(pending.length);
   const file=await (await this.google(token,url+'?fields=id,name,size,sha256Checksum',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({name})})).json() as {id:string;name:string;size:string;sha256Checksum?:string};
   if(file.id!==meta.id||file.name!==name||Number(file.size)!==b.bytes||file.sha256Checksum?.toLowerCase()!==b.sha256)throw new ServiceUnavailableException('Automatic backup publication response could not be verified');
   return {id:file.id,name:file.name};
  }finally{this.automaticBackupBusy.delete(u.accountId);}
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
 /** Automatic publication is restricted to the existing registered writer; never claims a writer. */
 private async requireAutomaticBackupWriter(u:AuthUser,writer:string,generation:number){
  await this.authorizeManagedRecovery(u);
  const state=await this.journalWriterStatus(u,writer);
  if(!state.registered||!state.credentialMatches||!Number.isSafeInteger(generation)||generation<1||state.generation!==generation||state.pendingReservations!==0)throw new ConflictException('Registered writer with reconciled reservations required');
 }
 /** A pending file is never discovered as a recovery source. Only rename after exact remote checksum verification. */
 async publishAutomaticBackup(u:AuthUser,id:string){
  const t=await this.transfer(u,id);
  if(!t.automatic||!t.file||t.busy)throw new ConflictException('Completed automatic backup candidate required');
  if(this.automaticBackupBusy.has(u.accountId))throw new ConflictException('Automatic backup coordination busy');
  this.automaticBackupBusy.add(u.accountId);
  const a=t.automatic;t.busy=true;
  try{
   await this.requireAutomaticBackupWriter(u,a.writer,a.generation);
   const token=await this.ownerAccessToken(u);const url='https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(t.file.id);
   const meta=await (await this.google(token,url+'?fields=id,name,size,trashed,sha256Checksum')).json() as {id:string;name:string;size:string;trashed:boolean;sha256Checksum?:string};
   const name=this.managedPrefix(u)+t.name.slice(this.pendingManagedPrefix(u).length);
   if(meta.id!==t.file.id||meta.trashed||Number(meta.size)!==t.size||meta.sha256Checksum?.toLowerCase()!==a.sha256||![t.name,name].includes(meta.name))throw new ConflictException('Automatic backup verification failed; previous recovery backup preserved');
   const latest=await this.latestManagedBackup(u);
   if(meta.name===name){if(latest.file?.id!==meta.id)throw new ConflictException('Published backup is no longer latest');return {id:meta.id,name};}
   if(!latest.connected||(latest.file?.id??null)!==a.previousId)throw new ConflictException('Managed backup history changed; candidate not published');
   await this.requireAutomaticBackupWriter(u,a.writer,a.generation);
   const file=await (await this.google(token,url+'?fields=id,name,size,sha256Checksum',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({name})})).json() as {id:string;name:string;size:string;sha256Checksum?:string};
   if(file.id!==meta.id||file.name!==name||Number(file.size)!==t.size||file.sha256Checksum?.toLowerCase()!==a.sha256)throw new ServiceUnavailableException('Automatic backup publication response could not be verified');
   return {id:file.id,name:file.name};
  }finally{t.busy=false;this.automaticBackupBusy.delete(u.accountId);}
 }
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
  return this.listJournalObjects(u,await this.ownerAccessToken(u),page);
 }
 private async listJournalObjects(u:AuthUser,token:string,page?:string){
  const tag=this.journalTag(u);
  const q=new URLSearchParams({q:`trashed = false and appProperties has { key='eleeveonJournal' and value='${tag}' }`,fields:'nextPageToken,incompleteSearch,files(id,name,size,createdTime,appProperties)',pageSize:'100',orderBy:'createdTime asc'});
  if(page){if(typeof page!=='string'||page.length>2048)throw new BadRequestException('Invalid page');q.set('pageToken',page);}
  return this.completeDriveListing<{files:{id:string;name?:string;size?:string;createdTime?:string;appProperties?:Record<string,string>}[];nextPageToken?:string}>(await this.google(token,'https://www.googleapis.com/drive/v3/files?'+q),100);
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
  if(this.automaticBackupBusy.has(u.accountId))throw new ConflictException('Automatic backup coordination busy');
  this.automaticBackupBusy.add(u.accountId);
  try{return await this.transferJournalWriterCoordinated(u,secret,generation,targetDigest,queuesDrained);}finally{this.automaticBackupBusy.delete(u.accountId);}
 }
 private async transferJournalWriterCoordinated(u:AuthUser,secret:string,generation:number,targetDigest:string,queuesDrained:boolean){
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
  if(this.automaticBackupBusy.has(u.accountId))throw new ConflictException('Automatic backup coordination busy');
  this.automaticBackupBusy.add(u.accountId);
  try{return await this.recoverAbandonedJournalWriterCoordinated(u,password,generation,targetSecret,acknowledgement);}finally{this.automaticBackupBusy.delete(u.accountId);}
 }
 private async recoverAbandonedJournalWriterCoordinated(u:AuthUser,password:string,generation:number,targetSecret:string,acknowledgement:string){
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
  await this.authorizeJournalKey(u);
  if(this.automaticBackupBusy.has(u.accountId))throw new ConflictException('Automatic backup coordination busy');
  this.automaticBackupBusy.add(u.accountId);
  try{return await this.journalPutCoordinated(u,id,encrypted,writer,proposalTag,generation);}finally{this.automaticBackupBusy.delete(u.accountId);}
 }
 private async journalPutCoordinated(u:AuthUser,id:string,encrypted:string,writer:string,proposalTag?:string,generation?:number,policy?:{require:()=>Promise<void>;token:string;verify:()=>Promise<void>;binding:{version:1;licenseId:string;installationId:string;userId:string;subscriptionId:string;tag:string;origin?:'owner-edit-v1'}}){
  const requireWriter=()=>policy?policy.require():this.requireJournalWriter(u,writer,generation ?? 0);
  const verifyProposal=()=>policy?policy.verify():this.verifyStaffProposal(u,proposalTag!);
  await requireWriter();
  if(typeof id!=='string'||!/^[a-f0-9]{64}$/.test(id)||typeof encrypted!=='string'||Buffer.byteLength(encrypted)>1000000||createHash('sha256').update(encrypted).digest('hex')!==id)throw new BadRequestException('Invalid journal object');
  let envelope:any;try{envelope=JSON.parse(encrypted);}catch{throw new BadRequestException('Invalid journal envelope');}
  if(![1,2].includes(envelope?.version)||envelope?.format!=='eleeveon-journal'||typeof envelope.iv!=='string'||typeof envelope.payload!=='string')throw new BadRequestException('Invalid journal envelope');
  if(envelope.version===2 && (typeof proposalTag!=='string'||!/^[a-f0-9]{64}$/.test(proposalTag)))throw new BadRequestException('Proposal tag required for version 2 journal');
  if(envelope.version===1 && proposalTag!==undefined)throw new BadRequestException('Unexpected proposal tag');
  const token=policy?.token??await this.ownerAccessToken(u);const tag=this.journalTag(u);const boundary='journal_'+randomBytes(16).toString('hex');
  const get=(fileId:string)=>policy?this.getJournalObject(u,token,fileId):this.journalGet(u,fileId);
  const reservationId=this.id(u.accountId)+':journal-upload-v1:'+(proposalTag?'proposal:'+proposalTag:'digest:'+id);
  const writerId=this.id(u.accountId)+':journal-writer-v1';
  const writerDigest=this.writerDigest(writer);
  const matchesPolicy=(row:{metadata:unknown})=>!policy||Object.entries(policy.binding).every(([k,v])=>(row.metadata as any)?.renewablePublicationV1?.[k]===v);
  // Serialize reservation creation against future writer transfer using the writer row.
  const lockWriter=async (tx: Pick<PrismaService,'backupConnection'>)=>{
   const locked=await tx.backupConnection.updateMany({where:{id:writerId,accountId:u.accountId,provider:'independent_journal_writer',status:'active',credentialReference:writerDigest,schemaVersion:generation ?? 0,updatedAt:{gt:new Date(Date.now()-120000)}},data:{schemaVersion:generation ?? 0}});
   if(locked.count!==1)throw new ForbiddenException('Writer lease or generation changed');
  };
  const finish=async(fileId:string)=>{
   if(policy)await requireWriter();
   await this.prisma.$transaction(async tx=>{
    await lockWriter(tx);
    const row=await tx.backupConnection.findUnique({where:{id:reservationId}});
    if(policy&&!row)throw new ConflictException('Missing renewable reservation');
    if(row){
     if(row.accountId!==u.accountId||row.provider!=='independent_journal_upload'||row.credentialReference!==id||row.externalAccountId!==fileId||!['active','completed'].includes(row.status)||!matchesPolicy(row))throw new ConflictException('Conflicting upload completion evidence');
     await tx.backupConnection.update({where:{id:reservationId},data:{status:'completed',lastValidatedAt:new Date(),updatedAt:new Date()}});
    }
   });
   return {id:fileId};
  };
  const query=new URLSearchParams({q:`trashed = false and appProperties has { key='eleeveonJournal' and value='${tag}' } and appProperties has { key='journalDigest' and value='${id}' }`,fields:'nextPageToken,incompleteSearch,files(id)',pageSize:'100'});
  const existing=await this.completeDriveListing<{files:{id:string}[];nextPageToken?:string}>(await this.google(token,'https://www.googleapis.com/drive/v3/files?'+query),100);
  if(existing.nextPageToken)throw new ConflictException('Too many duplicate journal objects');
  const prior=await this.prisma.backupConnection.findUnique({where:{id:reservationId}});
  if(prior&&(prior.accountId!==u.accountId||prior.provider!=='independent_journal_upload'||prior.credentialReference!==id||!prior.externalAccountId||!['active','completed'].includes(prior.status)||!matchesPolicy(prior)))throw new ConflictException('Conflicting journal upload reservation');
  for(const file of existing.files??[]){const verified=await get(file.id);if(verified.digest!==id||verified.encrypted!==encrypted)throw new ConflictException('Existing journal content mismatch');}
  if(existing.files?.length){
   if(policy&&(!prior||existing.files.length!==1))throw new ConflictException('Unreserved or ambiguous renewable journal');
   const match=prior?existing.files.find(f=>f.id===prior.externalAccountId):existing.files[0];
   if(!match)throw new ConflictException('Reserved file differs from published journal');
   return finish(match.id);
  }
  // A completed reservation must never recreate a deleted or missing Drive file.
  if(prior?.status==='completed'){
   const verified=await get(prior.externalAccountId!);
   if(verified.digest!==id||verified.encrypted!==encrypted)throw new ConflictException('Completed journal content mismatch');
   return finish(prior.externalAccountId!);
  }
  if(proposalTag){
   const proposalQuery=new URLSearchParams({q:`trashed = false and appProperties has { key='eleeveonJournal' and value='${tag}' } and appProperties has { key='journalProposalTag' and value='${proposalTag}' }`,fields:'nextPageToken,incompleteSearch,files(id,appProperties)',pageSize:'2'});
   const committed=await this.completeDriveListing<{files:{id:string;appProperties?:Record<string,string>}[];nextPageToken?:string}>(await this.google(token,'https://www.googleapis.com/drive/v3/files?'+proposalQuery),2);
   if(committed.nextPageToken||committed.files?.length)throw new ConflictException('Proposal already published; reconcile authoritative journal before retry');
   await verifyProposal();
  }
  let allocated=prior?.externalAccountId;
  if(!allocated){
   const generated=await (await this.google(token,'https://www.googleapis.com/drive/v3/files/generateIds?count=1&space=drive&type=files')).json() as {ids?:string[]};
   allocated=generated.ids?.[0];
  }
  if(!allocated||!/^[a-zA-Z0-9_-]{1,200}$/.test(allocated))throw new ServiceUnavailableException('Drive did not allocate a journal ID');
  const reservation=await this.prisma.$transaction(async tx=>{
   await lockWriter(tx);
   if(policy&&await tx.backupConnection.count({where:{accountId:u.accountId,provider:'independent_journal_upload',status:{not:'completed'},id:{not:reservationId}}}))throw new ConflictException('Another publication is unresolved');
   return tx.backupConnection.upsert({where:{id:reservationId},create:{id:reservationId,accountId:u.accountId,provider:'independent_journal_upload',status:'active',credentialReference:id,externalAccountId:allocated,schemaVersion:generation ?? 0,updatedAt:new Date(),...(policy?{metadata:{renewablePublicationV1:policy.binding}}:{})},update:{}});
  });
  if(reservation.accountId!==u.accountId||reservation.provider!=='independent_journal_upload'||!['active','completed'].includes(reservation.status)||reservation.credentialReference!==id||!reservation.externalAccountId||!/^[a-zA-Z0-9_-]{1,200}$/.test(reservation.externalAccountId)||!matchesPolicy(reservation))throw new ConflictException('Conflicting journal upload reservation; reconciliation required');
  const fileId=reservation.externalAccountId;
  if(reservation.status==='completed'){
   const verified=await get(fileId);
   if(verified.digest!==id||verified.encrypted!==encrypted)throw new ConflictException('Completed journal content mismatch');
   return finish(fileId);
  }
  await requireWriter();
  if(proposalTag)await verifyProposal();
  await requireWriter();
  const metadata={id:fileId,name:'journal-'+id+'.json',mimeType:'application/octet-stream',appProperties:{eleeveonJournal:tag,journalDigest:id,...(proposalTag?{journalProposalTag:proposalTag}:{})}};
  const body=`--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n${encrypted}\r\n--${boundary}--`;
  try{
   await this.google(token,'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',{method:'POST',headers:{'Content-Type':`multipart/related; boundary=${boundary}`},body});
  }catch{
   // A timeout or conflict may mean Drive already created the reserved object.
   // Never allocate another ID or acknowledge without reading verified content.
  }
  const verified=await get(fileId);
  if(verified.digest!==id||verified.encrypted!==encrypted)throw new ConflictException('Reserved journal content mismatch');
  return finish(fileId);
 }
 async journalGet(u:AuthUser,id:string){
  return this.getJournalObject(u,await this.ownerAccessToken(u),id);
 }
 private async getJournalObject(u:AuthUser,token:string,id:string){
  if(typeof id!=='string'||!/^[a-zA-Z0-9_-]{1,200}$/.test(id))throw new BadRequestException('Invalid journal file');const url='https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(id);
  const m=await (await this.google(token,url+'?fields=trashed,size,appProperties')).json() as {trashed:boolean;size:string;appProperties?:Record<string,string>};
  if(m.trashed||m.appProperties?.eleeveonJournal!==this.journalTag(u)||!m.appProperties?.journalDigest)throw new ForbiddenException('Journal outside account scope');
  const size=Number(m.size);if(!Number.isSafeInteger(size)||size<1||size>1000000)throw new BadRequestException('Invalid journal size');
  const res=await this.google(token,url+'?alt=media');const reader=res.body?.getReader();if(!reader)throw new ServiceUnavailableException('Empty journal');const chunks:Uint8Array[]=[];let count=0;try{while(true){const r=await reader.read();if(r.done)break;count+=r.value.length;if(count>size)throw new ServiceUnavailableException('Journal size mismatch');chunks.push(r.value);}}finally{await reader.cancel();}
  const bytes=Buffer.concat(chunks);if(count!==size||createHash('sha256').update(bytes).digest('hex')!==m.appProperties.journalDigest)throw new ConflictException('Journal integrity mismatch');return {encrypted:bytes.toString('utf8'),digest:m.appProperties.journalDigest};
 }
 async validate(u:AuthUser){await this.ownerAccessToken(u);return {connected:true};}
 async disconnect(u:AuthUser){await this.authorize(u);const r=await this.row(u);if(r)await this.prisma.backupConnection.updateMany({where:{id:r.id},data:{status:'disconnected',credentialReference:null,disconnectedAt:new Date(),updatedAt:new Date()}});await this.prisma.backupConnection.deleteMany({where:{id:this.id(u.accountId)+':pending'}});return {connected:false};}
}
