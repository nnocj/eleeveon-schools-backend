/** A bounded, explicit Cloud SyncRecord write fence. This is NOT a full school
 * freeze: relational writes, local offline queues, and Independent sources are
 * not covered. The separate staging trigger must be installed first. */
import {randomUUID} from 'node:crypto';
import type {Prisma} from '@prisma/client';
import type {AuthUser} from '../common/auth-user';
import {migrationSourceIdentity} from './package-migration-preflight';
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
type Fence={token:string|null;ownerUserId:string|null;entitlementId:string|null;entitlementVersion:number|null;expiresAt:Date|null;active:boolean};
export async function cloudMigrationFence(tx:Prisma.TransactionClient,actor:AuthUser,body:unknown,env=process.env){
 if(env.PACKAGE_MIGRATION_CLOUD_FENCE_MODE!=='test'||!object(body)||!['acquire','status','release'].includes(String(body.action)))throw Error('Cloud fence disabled');
 const identity=await migrationSourceIdentity(tx,actor,env);
 if(identity.source!=='cloud'||body.entitlementId!==identity.entitlementId||body.entitlementVersion!==identity.entitlementVersion)throw Error('Verified Cloud source required');
 const triggers=await tx.$queryRaw<{enabled:boolean}[]>`SELECT EXISTS(SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid JOIN pg_namespace n ON n.oid=p.pronamespace WHERE t.tgrelid='public."SyncRecord"'::regclass AND t.tgname='eleeveon_package_migration_sync_fence_v1' AND t.tgenabled IN ('O','A') AND p.proname='eleeveon_package_migration_sync_fence_v1' AND n.nspname='public' AND NOT t.tgisinternal) AS enabled`;
 if(triggers.length!==1||!triggers[0].enabled)throw Error('Staging fence trigger unavailable');
 // Same account row and lock as the trigger. Active DML drains before the
 // acquisition commits; older repeatable-read writers fail serialization.
 await tx.$executeRaw`INSERT INTO "PackageMigrationSyncFence" ("accountId") VALUES (${identity.accountId}) ON CONFLICT ("accountId") DO NOTHING`;
 const read=async()=>{const rows=await tx.$queryRaw<Fence[]>`SELECT "token","ownerUserId","entitlementId","entitlementVersion","expiresAt",COALESCE("expiresAt">(clock_timestamp() AT TIME ZONE 'UTC'),false) AS active FROM "PackageMigrationSyncFence" WHERE "accountId"=${identity.accountId} FOR UPDATE`;if(rows.length!==1)throw Error('Fence coordination unavailable');return rows[0];};
 let fence=await read();const fresh=await migrationSourceIdentity(tx,actor,env);if(JSON.stringify(fresh)!==JSON.stringify(identity))throw Error('Source authorization changed');
 const same=()=>fence.ownerUserId===identity.userId&&fence.entitlementId===identity.entitlementId&&fence.entitlementVersion===identity.entitlementVersion&&typeof fence.token==='string';
 if(body.action==='acquire'){
  if(body.confirm!==true)throw Error('Explicit SyncRecord suspension confirmation required');
  if(fence.active&&!same())throw Error('Another active fence requires review');
  if(!fence.active){const token=randomUUID();await tx.$executeRaw`UPDATE "PackageMigrationSyncFence" SET "token"=${token},"ownerUserId"=${identity.userId},"entitlementId"=${identity.entitlementId},"entitlementVersion"=${identity.entitlementVersion},"expiresAt"=(clock_timestamp() AT TIME ZONE 'UTC')+INTERVAL '15 minutes' WHERE "accountId"=${identity.accountId}`;fence=await read();if(!fence.active||!same()||fence.token!==token)throw Error('Fence readback failed');}
 }else if(body.action==='release'){
  if(!same()||body.token!==fence.token)throw Error('Exact fence token required');
  await tx.$executeRaw`UPDATE "PackageMigrationSyncFence" SET "token"=NULL,"ownerUserId"=NULL,"entitlementId"=NULL,"entitlementVersion"=NULL,"expiresAt"=NULL WHERE "accountId"=${identity.accountId} AND "token"=${fence.token}`;fence=await read();if(fence.active||fence.token!==null)throw Error('Fence release failed');
 }
 return {...identity,scope:'cloud-sync-record-writes-only' as const,active:fence.active,token:fence.active&&same()?fence.token:null,expiresAt:fence.active&&fence.expiresAt?fence.expiresAt.toISOString():null,fullSourceSuspension:false as const,activationAllowed:false as const};
}
