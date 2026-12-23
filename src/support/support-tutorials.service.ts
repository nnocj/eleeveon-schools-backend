import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { requestMemberships } from '../auth/request-authorization';
import type { AuthUser } from '../common/auth-user';
import { ALL_APP_ROLES, normalizeRole } from '../common/roles';
import { randomUUID } from 'node:crypto';
@Injectable()
export class SupportTutorialsService {
 constructor(private readonly prisma: PrismaService) {}
 private async auth(a: AuthUser) {
  if (!a.id || !a.accountId) throw new ForbiddenException();
  const memberships = requestMemberships(a,a.accountId,a.id) ?? await this.prisma.userMembership.findMany({where:{accountId:a.accountId,userId:a.id,active:true,status:'active',endedAt:null,suspendedAt:null},select:{id:true,role:true}});
  if (!memberships.length) throw new ForbiddenException();
  const selected = a.activeMembershipId ? memberships.find(m=>m.id===a.activeMembershipId) : undefined;
  const role = normalizeRole(String(a.activeRole ?? a.role));
  if (!role || (a.activeMembershipId ? !selected || normalizeRole(String(selected.role))!==role : !memberships.some(m=>normalizeRole(String(m.role))===role))) throw new ForbiddenException();
  const roles = [role];
  return {roles,manage:a.accountId===process.env.ELEEVEON_PLATFORM_ACCOUNT_ID && roles.includes('developer')};
 }
 async list(a:AuthUser,admin=false) {
  const auth=await this.auth(a);
  if(admin&&!auth.manage) throw new ForbiddenException();
  const rows=admin
   ? await this.prisma.$queryRaw<any[]>`SELECT id,title,category,instructions,video,roles,published FROM eleeveon_help_tutorial ORDER BY category,title`
   : await this.prisma.$queryRaw<any[]>`SELECT id,title,category,instructions,video,roles,published FROM eleeveon_help_tutorial WHERE published = true AND (roles = '[]'::jsonb OR roles @> ${JSON.stringify(auth.roles)}::jsonb) ORDER BY category,title`;
  return {tutorials:rows};
 }
 async remove(a:AuthUser,id:string) {
  if(!(await this.auth(a)).manage) throw new ForbiddenException();
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new BadRequestException('Invalid tutorial ID.');
  await this.prisma.$executeRaw`DELETE FROM eleeveon_help_tutorial WHERE id=${id}`;
  return {ok:true};
 }
 async save(a:AuthUser,b:Record<string,unknown>) {
  if(!(await this.auth(a)).manage) throw new ForbiddenException();
  const str=(v:unknown,n:number)=>typeof v==='string'?v.trim().slice(0,n):'';
  const id=str(b.id,36)||randomUUID(),title=str(b.title,180),category=str(b.category,100),instructions=str(b.instructions,20000),video=str(b.video,2000);
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)||!title||!category||(!instructions&&!video)) throw new BadRequestException('Title, category and content are required.');
  if(video){try{if(new URL(video).protocol!=='https:')throw Error();}catch{throw new BadRequestException('Use an HTTPS video URL.');}}
  if(!Array.isArray(b.roles)||b.roles.some(r=>!ALL_APP_ROLES.some(role=>role===r)))throw new BadRequestException('Invalid roles.');
  const roles=JSON.stringify([...new Set(b.roles)]),published=b.published===true;
  await this.prisma.$executeRaw`INSERT INTO eleeveon_help_tutorial(id,title,category,instructions,video,roles,published) VALUES (${id},${title},${category},${instructions},${video},${roles}::jsonb,${published}) ON CONFLICT(id) DO UPDATE SET title=EXCLUDED.title,category=EXCLUDED.category,instructions=EXCLUDED.instructions,video=EXCLUDED.video,roles=EXCLUDED.roles,published=EXCLUDED.published`;
  return {id};
 }
}
