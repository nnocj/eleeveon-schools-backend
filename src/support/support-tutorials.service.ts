import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { requestMemberships } from '../auth/request-authorization';
import type { AuthUser } from '../common/auth-user';
import { ALL_APP_ROLES } from '../common/roles';
import { randomUUID } from 'node:crypto';
@Injectable()
export class SupportTutorialsService {
 constructor(private readonly prisma: PrismaService) {}
 private async auth(a: AuthUser) {
  if (!a.id || !a.accountId) throw new ForbiddenException();
  const memberships = requestMemberships(a,a.accountId,a.id) ?? await this.prisma.userMembership.findMany({where:{accountId:a.accountId,userId:a.id,active:true,status:'active'},select:{role:true}});
  if (!memberships.length) throw new ForbiddenException();
  const roles = memberships.map(m=>String(m.role));
  return {roles,manage:a.accountId===process.env.ELEEVEON_PLATFORM_ACCOUNT_ID && roles.includes('developer')};
 }
 async list(a:AuthUser,admin=false) {
  const auth=await this.auth(a);
  if(admin&&!auth.manage) throw new ForbiddenException();
  const rows=await this.prisma.$queryRaw<any[]>`SELECT id,title,category,instructions,video,roles,published FROM eleeveon_help_tutorial ORDER BY category,title`;
  return {tutorials:rows.filter(r=>admin || (r.published && (!r.roles.length || r.roles.some((role:string)=>auth.roles.includes(role)))))};
 }
 async save(a:AuthUser,b:Record<string,unknown>) {
  if(!(await this.auth(a)).manage) throw new ForbiddenException();
  const str=(v:unknown,n:number)=>typeof v==='string'?v.trim().slice(0,n):'';
  const id=str(b.id,36)||randomUUID(),title=str(b.title,180),category=str(b.category,100),instructions=str(b.instructions,20000),video=str(b.video,2000);
  if(!/^[0-9a-f-]{36}$/i.test(id)||!title||!category||(!instructions&&!video)) throw new BadRequestException('Title, category and content are required.');
  if(video){try{if(new URL(video).protocol!=='https:')throw Error();}catch{throw new BadRequestException('Use an HTTPS video URL.');}}
  if(!Array.isArray(b.roles)||b.roles.some(r=>!ALL_APP_ROLES.includes(r)))throw new BadRequestException('Invalid roles.');
  const roles=JSON.stringify([...new Set(b.roles)]),published=b.published===true;
  await this.prisma.$executeRaw`INSERT INTO eleeveon_help_tutorial(id,title,category,instructions,video,roles,published) VALUES (${id},${title},${category},${instructions},${video},${roles}::jsonb,${published}) ON CONFLICT(id) DO UPDATE SET title=EXCLUDED.title,category=EXCLUDED.category,instructions=EXCLUDED.instructions,video=EXCLUDED.video,roles=EXCLUDED.roles,published=EXCLUDED.published`;
  return {id};
 }
}
