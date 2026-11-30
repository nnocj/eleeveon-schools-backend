// Run from backend root after npm run build. Uses a real, disposable PostgreSQL database.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID,createHash}=require('node:crypto');
const {PrismaClient}=require('@prisma/client');
const {PrismaPg}=require('@prisma/adapter-pg');
const url=process.env.WRITER_TEST_DATABASE_URL;
if(!url || process.env.WRITER_TEST_DISPOSABLE!=='YES') throw Error('Explicit disposable database URL and acknowledgement required');
const parsed=new URL(url);
if(!['localhost','127.0.0.1','[::1]'].includes(parsed.hostname)||!/^\/eleeveon_writer_test(?:_[a-z0-9]+)?$/.test(parsed.pathname)) throw Error('Only a local dedicated eleeveon_writer_test database is allowed');
process.env.DATABASE_URL=url;
const {DriveService}=require('../dist/src/drive/drive.service.js');
const db=new PrismaClient({adapter:new PrismaPg({connectionString:url,max:5})});
const digest=s=>createHash('sha256').update(s).digest('hex');
const a='a'.repeat(64),b='b'.repeat(64),c='c'.repeat(64);
const ack='LOCAL_ONLY_RECORDS_MAY_BE_LOST';
test('real PostgreSQL writer coordination',async t=>{
 const accountId=randomUUID(), id='google-drive:'+accountId+':journal-writer-v1';
 const u={id:'test-owner',accountId,role:'super_admin'};
 const s=new DriveService(db); // Only authorization and password checks are stubbed.
 s.authorizeJournalKey=async()=>{};s.verifyRecovery=async()=>{};
 const old=process.env.INDEPENDENT_WRITER_TRANSFER_TEST_ACCOUNT;
 process.env.INDEPENDENT_WRITER_TRANSFER_TEST_ACCOUNT=accountId;
 const row=()=>db.backupConnection.findUniqueOrThrow({where:{id}});
 const recover=secret=>s.recoverAbandonedJournalWriter(u,'test',1,secret,ack);
 try{
 await db.account.create({data:{id:accountId,name:'Disposable writer test'}});
 await db.backupConnection.create({data:{id,accountId,provider:'independent_journal_writer',status:'active',credentialReference:digest(a),schemaVersion:1,updatedAt:new Date(0)}});
 await t.test('reservation blocks recovery and rolls back',async()=>{
 const rid=id+':test-reservation';await db.backupConnection.create({data:{id:rid,accountId,provider:'independent_journal_upload',status:'active',updatedAt:new Date()}});
 try{await assert.rejects(recover(b),/reservations/);assert.equal((await row()).schemaVersion,1);assert.equal((await row()).credentialReference,digest(a));}finally{await db.backupConnection.delete({where:{id:rid}});}
 });
 await t.test('two competing recoveries: exactly one winner',async()=>{
 const results=await Promise.allSettled([recover(b),recover(c)]);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal((await row()).schemaVersion,2);
 const winner=results[0].status==='fulfilled'?b:c;const loser=winner===b?c:b;
 await assert.rejects(s.claimJournalWriter(u,a));await assert.rejects(s.claimJournalWriter(u,loser));
 assert.equal((await s.journalWriterStatus(u,winner)).credentialMatches,true);
 assert.equal((await s.claimJournalWriter(u,winner)).generation,2);
 await assert.rejects(s.recoverAbandonedJournalWriter(u,'test',2,a,ack),/active|generation/);
 });
 await t.test('two competing cooperative transfers: exactly one winner',async()=>{
 const current=(await row()).credentialReference===digest(b)?b:c;
 const results=await Promise.allSettled([s.transferJournalWriter(u,current,2,digest(a),true),s.transferJournalWriter(u,current,2,digest(current===b?c:b),true)]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal((await row()).schemaVersion,3);await assert.rejects(s.claimJournalWriter(u,current));
 });
 }finally{try{await db.account.deleteMany({where:{id:accountId}});}finally{if(old===undefined)delete process.env.INDEPENDENT_WRITER_TRANSFER_TEST_ACCOUNT;else process.env.INDEPENDENT_WRITER_TRANSFER_TEST_ACCOUNT=old;await db.$disconnect();}}
});
