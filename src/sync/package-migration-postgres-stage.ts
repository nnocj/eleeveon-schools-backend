/** Persistent, inactive Cloud destination. No operational SyncRecord, media,
 * billing or entitlement writes. Explicit staging consent, one slot per account. */
import {createHash} from 'node:crypto';
import type {Prisma} from '@prisma/client';
import type {AuthUser} from '../common/auth-user';
import {MIGRATION_TABLES,migrationSourceIdentity,safePayload} from './package-migration-preflight';
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const id=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=160;
const hex=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const names=new Set<string>(MIGRATION_TABLES);
function canonical(v:unknown):string {if(Array.isArray(v))return '['+v.map(canonical).join(',')+']';if(object(v))return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';return JSON.stringify(v);}
const sha=(v:unknown)=>createHash('sha256').update(canonical(v)).digest('hex');
const absent=(v:unknown)=>v==null||object(v)&&v.__eleeveonType==='undefined'&&Object.keys(v).length===1;
function mediaSafe(v:unknown,depth=0):boolean {if(depth>40)return false;if(Array.isArray(v))return v.every(x=>mediaSafe(x,depth+1));if(!object(v))return safePayload(v);if(v.__eleeveonType!==undefined)return absent(v);return Object.entries(v).every(([k,x])=>safePayload({[k]:null})&&mediaSafe(x,depth+1));}
export function validateStageRecords(raw:unknown,accountId:string){
 if(!Array.isArray(raw)||raw.length>5000)throw Error('Stage row limit');const seen=new Set<string>();
 return raw.map(r=>{if(!object(r)||!id(r.tableName)||!names.has(r.tableName)||!id(r.localId)||!Number.isInteger(r.version)||Number(r.version)<1||Number(r.version)>2147483647||!Number.isSafeInteger(r.updatedAt)||Number(r.updatedAt)<0||typeof r.isDeleted!=='boolean'||!object(r.payload)||r.payload.accountId!==accountId||r.payload.id!==r.localId||r.payload.version!==r.version||r.payload.updatedAt!==r.updatedAt||r.payload.isDeleted!==r.isDeleted||!safePayload(r.payload))throw Error('Invalid destination row');const k=JSON.stringify([r.tableName,r.localId]);if(seen.has(k))throw Error('Duplicate destination identity');seen.add(k);return {tableName:r.tableName,localId:r.localId,version:Number(r.version),updatedAt:Number(r.updatedAt),isDeleted:r.isDeleted,payload:r.payload};}).sort((a,b)=>a.tableName.localeCompare(b.tableName)||a.localId.localeCompare(b.localId));
}
/** Validate both halves of the local archive, including actual decoded bytes. */
export function validateStageMedia(raw:unknown,accountId:string){
 if(raw===undefined||raw===null)return [];
 if(!Array.isArray(raw)||raw.length!==2)throw Error('Both media tables required');const assets=raw.find(t=>object(t)&&t.name==='mediaAssets'),blobs=raw.find(t=>object(t)&&t.name==='mediaBlobs');
 if(!object(assets)||!object(blobs)||assets.keyPath!=='id'||assets.autoIncrement!==false||blobs.keyPath!=='id'||blobs.autoIncrement!==true||!Array.isArray(assets.rows)||!Array.isArray(blobs.rows)||assets.rows.length!==blobs.rows.length||assets.rows.length>500)throw Error('Invalid media tables');
 const seen=new Set<string>(),blobIds=new Set<number>(),used=new Set<number>();const binary=blobs.rows.map(r=>{if(!object(r)||!Number.isSafeInteger(r.key)||Number(r.key)<=0||!object(r.value)||r.value.accountId!==accountId||r.value.id!==r.key||!id(r.value.assetId)||blobIds.has(Number(r.key)))throw Error('Invalid media blob identity');blobIds.add(Number(r.key));return r.value;});
 return assets.rows.map(r=>{if(!object(r)||!id(r.key)||!object(r.value)||r.value.accountId!==accountId||r.value.id!==r.key||seen.has(r.key)||!mediaSafe(r.value)||!hex(r.value.checksum))throw Error('Invalid media asset');seen.add(r.key);const a=r.value, matches=binary.filter(b=>b.assetId===r.key);if(matches.length!==1)throw Error('Missing or ambiguous media blob');const b=matches[0],blob=b.blob;
 if(!object(blob)||Object.keys(blob).sort().join(',')!=='__eleeveonType,data,mime'||blob.__eleeveonType!=='blob'||typeof blob.data!=='string'||typeof blob.mime!=='string'||blob.mime.length>160||!blob.mime||blob.data.length>2_000_000||blob.mime!==a.mimeType||b.mimeType!==a.mimeType||b.sizeBytes!==a.sizeBytes||!Number.isSafeInteger(a.sizeBytes)||Number(a.sizeBytes)<0||!absent(a.localBlobId)&&a.localBlobId!==b.id||!mediaSafe(Object.fromEntries(Object.entries(b).filter(([k])=>k!=='blob'))))throw Error('Media metadata mismatch');
 const bytes=Buffer.from(blob.data,'base64');if(bytes.toString('base64')!==blob.data||bytes.length!==a.sizeBytes||createHash('sha256').update(bytes).digest('hex')!==a.checksum||used.has(Number(b.id)))throw Error('Media integrity mismatch');used.add(Number(b.id));return {assetId:r.key,blobId:Number(b.id),checksum:a.checksum as string,mime:blob.mime,sizeBytes:bytes.length,asset:a,blobMeta:Object.fromEntries(Object.entries(b).filter(([k])=>k!=='blob')),data:blob.data};}).sort((a,b)=>a.assetId.localeCompare(b.assetId));
}
type Row={accountId:string;candidateDigest:string;sourceBinding:string;contentDigest:string;records:unknown;media:unknown;createdAt:Date};
async function lock(tx:Prisma.TransactionClient,accountId:string){await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext('package-migration-stage-v1'),hashtext(${accountId}))`;}
async function get(tx:Prisma.TransactionClient,accountId:string){const rows=await tx.$queryRaw<Row[]>`SELECT "accountId","candidateDigest","sourceBinding","contentDigest","records","media","createdAt" FROM "PackageMigrationCloudStage" WHERE "accountId"=${accountId} FOR UPDATE`;if(rows.length>1)throw Error('Ambiguous Cloud destination');return rows[0];}
export async function persistentCloudStage(tx:Prisma.TransactionClient,actor:AuthUser,body:unknown,env=process.env){
 if(env.PACKAGE_MIGRATION_PERSISTENT_CLOUD_STAGE_MODE!=='test'||!object(body)||!['install','verify','discard'].includes(String(body.action))||!hex(body.candidateDigest))throw Error('Persistent destination disabled or invalid request');
 // Fresh authorization before and after coordination; only the configured pilot account.
 const first=await migrationSourceIdentity(tx,actor,env);await lock(tx,first.accountId);const identity=await migrationSourceIdentity(tx,actor,env);
 if(canonical(first)!==canonical(identity)||identity.source==='cloud'||body.entitlementId!==identity.entitlementId||body.entitlementVersion!==identity.entitlementVersion||body.licenseId!==identity.licenseId)throw Error('Source identity changed');
 const binding=sha(identity),old=await get(tx,identity.accountId);if(old&&(old.candidateDigest!==body.candidateDigest||old.sourceBinding!==binding))throw Error('Different inactive destination exists; do not overwrite');
 if(body.action==='discard'){if(body.records!==undefined||body.media!==undefined)throw Error('Invalid discard');if(old)await tx.$executeRaw`DELETE FROM "PackageMigrationCloudStage" WHERE "accountId"=${identity.accountId} AND "candidateDigest"=${body.candidateDigest} AND "sourceBinding"=${binding}`;return {...identity,candidateDigest:body.candidateDigest,discarded:!!old,activationAllowed:false as const};}
 let expectedDigest:string|undefined;
 if(body.action==='install'){
  if(body.consent!==true||Buffer.byteLength(JSON.stringify(body))>1_500_000)throw Error('Explicit staging consent and size limit required');const records=validateStageRecords(body.records,identity.accountId),media=validateStageMedia(body.media,identity.accountId);expectedDigest=sha({records,media});
  if(old&&old.contentDigest!==expectedDigest)throw Error('Candidate content differs from stored destination');
  if(!old)await tx.$executeRaw`INSERT INTO "PackageMigrationCloudStage" ("accountId","candidateDigest","sourceBinding","contentDigest","records","media","createdAt") VALUES (${identity.accountId},${body.candidateDigest},${binding},${expectedDigest},${JSON.stringify(records)}::jsonb,${JSON.stringify(media)}::jsonb,CURRENT_TIMESTAMP)`;
 }else if(body.records!==undefined||body.media!==undefined)throw Error('Invalid verify');
 const found=await get(tx,identity.accountId);if(!found||found.candidateDigest!==body.candidateDigest||found.sourceBinding!==binding||!Array.isArray(found.records)||!Array.isArray(found.media)||sha({records:found.records,media:found.media})!==found.contentDigest||expectedDigest!==undefined&&found.contentDigest!==expectedDigest)throw Error('Persistent destination readback differs');
 const latest=await migrationSourceIdentity(tx,actor,env);if(canonical(latest)!==canonical(identity))throw Error('Source authorization changed');
 return {...identity,candidateDigest:body.candidateDigest,contentDigest:found.contentDigest,verifiedRows:found.records.length,verifiedMediaRows:found.media.length,resumed:!!old,engine:'postgresql-persistent-inactive-stage' as const,sourceStillWritable:true as const,activationAllowed:false as const};
}
