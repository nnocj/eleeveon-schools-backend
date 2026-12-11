/** PostgreSQL staging-only rehearsal. Never inserts into the operational SyncRecord
 * relation. A transaction-local temporary table uses its real column definitions
 * and indexes. The caller must supply an interactive Prisma transaction. */
import { randomUUID,createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { AuthUser } from '../common/auth-user';
import { MIGRATION_TABLES,migrationSourceIdentity,safePayload } from './package-migration-preflight';
const names=new Set<string>(MIGRATION_TABLES);
const plain=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const identifier=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=160;
function canonical(v:unknown):string {if(Array.isArray(v))return '['+v.map(canonical).join(',')+']';if(plain(v))return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';return JSON.stringify(v);}
const digest=(v:unknown)=>createHash('sha256').update(canonical(v)).digest('hex');
export async function rehearseCloudDestination(tx:Prisma.TransactionClient,actor:AuthUser,body:unknown,env=process.env){
 const identity=await migrationSourceIdentity(tx,actor,env);
 if(identity.source==='cloud'||!plain(body)||body.destination!=='cloud'||body.entitlementId!==identity.entitlementId||body.entitlementVersion!==identity.entitlementVersion||body.licenseId!==identity.licenseId||typeof body.candidateDigest!=='string'||!/^[a-f0-9]{64}$/.test(body.candidateDigest)||!Array.isArray(body.records)||body.records.length>5000||Buffer.byteLength(JSON.stringify(body))>1500000)throw Error('Invalid Cloud destination rehearsal');
 const seen=new Set<string>();
 const records=body.records.map((r:unknown)=>{
  if(!plain(r)||!identifier(r.tableName)||!names.has(r.tableName)||!identifier(r.localId)||!Number.isInteger(r.version)||Number(r.version)<1||Number(r.version)>2147483647||!Number.isSafeInteger(r.updatedAt)||Number(r.updatedAt)<0||typeof r.isDeleted!=='boolean'||!plain(r.payload)||r.payload.accountId!==identity.accountId||r.payload.id!==r.localId||r.payload.version!==r.version||r.payload.updatedAt!==r.updatedAt||r.payload.isDeleted!==r.isDeleted||!safePayload(r.payload))throw Error('Invalid account-bound Cloud row');
  const key=JSON.stringify([r.tableName,r.localId]);if(seen.has(key))throw Error('Duplicate destination identity');seen.add(key);
  return {id:randomUUID(),accountId:identity.accountId,tableName:r.tableName,localId:r.localId,version:Number(r.version),updatedAt:Number(r.updatedAt),isDeleted:r.isDeleted,payload:r.payload};
 });
 const input=JSON.stringify(records);
 // Static SQL and bound JSON input; never accept SQL identifiers from the caller.
 await tx.$executeRaw`CREATE TEMP TABLE "eleeveon_package_migration_rehearsal" (LIKE "SyncRecord" INCLUDING ALL) ON COMMIT DROP`;
 await tx.$executeRaw`INSERT INTO pg_temp."eleeveon_package_migration_rehearsal" ("id","accountId","tableName","localId","deviceId","version","updatedAt","isDeleted","payload","createdAt") SELECT r."id",r."accountId",r."tableName",r."localId",'migration-rehearsal',r."version",r."updatedAt",r."isDeleted",r."payload",CURRENT_TIMESTAMP FROM jsonb_to_recordset(${input}::jsonb) AS r("id" text,"accountId" text,"tableName" text,"localId" text,"version" integer,"updatedAt" bigint,"isDeleted" boolean,"payload" jsonb)`;
 const found=await tx.$queryRaw<Array<{id:string;accountId:string;tableName:string;localId:string;version:number;updatedAt:bigint;isDeleted:boolean;payload:unknown}>>`SELECT "id","accountId","tableName","localId","version","updatedAt","isDeleted","payload" FROM pg_temp."eleeveon_package_migration_rehearsal"`;
 const sort=(xs:unknown[])=>xs.map(canonical).sort();
 if(found.length!==records.length||JSON.stringify(sort(found.map(r=>({...r,updatedAt:Number(r.updatedAt)}))))!==JSON.stringify(sort(records)))throw Error('PostgreSQL readback differs');
 await tx.$executeRaw`DROP TABLE pg_temp."eleeveon_package_migration_rehearsal"`;
 // No entitlement, writer or persistent database mutation. This is not a cutover.
 return {accountId:identity.accountId,entitlementId:identity.entitlementId,entitlementVersion:identity.entitlementVersion,licenseId:identity.licenseId,candidateDigest:body.candidateDigest,verifiedRows:records.length,readbackDigest:digest(records),engine:'postgresql-temporary-sync-record' as const,temporaryTableDropped:true as const,activationAllowed:false as const};
}
