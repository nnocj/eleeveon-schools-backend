// Run from backend root: node --test tests/writer-recovery.cjs
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const ts=require('typescript');
const Module=require('node:module');
const path=require('node:path');
const crypto=require('node:crypto');
const source=path.resolve('src/drive/drive.service.ts');
const compiled=ts.transpileModule(fs.readFileSync(source,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,experimentalDecorators:true}}).outputText;
const m=new Module(source,module);m.filename=source;m.paths=Module._nodeModulePaths(path.dirname(source));
const original=m.require.bind(m);
m.require=(id)=>id==='./staffMutation'||id==='./staffProjection'||id==='../prisma/prisma.service'?{}:original(id);
m._compile(compiled,source);
const {DriveService}=m.exports;
const account='isolated-test';const u={id:'owner',accountId:account,role:'super_admin',activeMembershipId:'membership'};
const a='a'.repeat(64),b='b'.repeat(64),c='c'.repeat(64),ack='LOCAL_ONLY_RECORDS_MAY_BE_LOST';
const digest=s=>crypto.createHash('sha256').update(s).digest('hex');
function fixture({expired=true,pending=0}={}){
 let row={id:'google-drive:'+account+':journal-writer-v1',accountId:account,provider:'independent_journal_writer',status:'active',credentialReference:digest(a),schemaVersion:1,updatedAt:new Date(Date.now()-(expired?180000:1000))};
 let tail=Promise.resolve();
 function matches(w){return Object.entries(w).every(([k,v])=>v&&typeof v==='object'&&!(v instanceof Date)?Object.entries(v).every(([op,x])=>op==='not'?row[k]!==x:op==='gt'?row[k]>x:op==='lte'?row[k]<=x:false):row[k]===v)}
 const table={findUnique:async({where})=>matches(where)?{...row}:null,upsert:async()=>({...row}),count:async()=>pending,updateMany:async({where,data})=>{if(!matches(where))return {count:0};row={...row,...data,updatedAt:data.updatedAt??new Date()};return {count:1}},update:async({data})=>{row={...row,...data};return {...row}}};
 const prisma={backupConnection:table,$transaction(fn){const p=tail.then(async()=>{const before={...row};try{return await fn({backupConnection:table})}catch(e){row=before;throw e}});tail=p.catch(()=>{});return p}};
 const s=new DriveService(prisma);s.authorizeJournalKey=async user=>{if(user.role!=='super_admin'||user.accountId!==account)throw Error('unauthorized')};s.verifyRecovery=async(_u,p)=>{if(p!=='correct')throw Error('password')};
 return {s,row:()=>row,recover:(secret=b,g=1,password='correct',confirmation=ack,user=u)=>s.recoverAbandonedJournalWriter(user,password,g,secret,confirmation)};
}
process.env.INDEPENDENT_WRITER_TRANSFER_TEST_ACCOUNT=account;
test('expired writer recovery advances generation and rejects old credential',async()=>{const f=fixture();assert.equal((await f.recover()).generation,2);assert.equal(f.row().credentialReference,digest(b));await assert.rejects(f.s.claimJournalWriter(u,a));assert.equal((await f.s.claimJournalWriter(u,b)).generation,2);await assert.rejects(f.s.requireJournalWriter(u,b,1));});
test('active lease cannot be recovered',async()=>{const f=fixture({expired:false});await assert.rejects(f.recover());assert.equal(f.row().schemaVersion,1)});
test('pending reservations roll back recovery',async()=>{const f=fixture({pending:1});const before={...f.row()};await assert.rejects(f.recover());assert.deepEqual(f.row(),before)});
test('password, acknowledgement and role required',async()=>{const f=fixture();await assert.rejects(f.recover(b,1,'wrong'));await assert.rejects(f.recover(b,1,'correct',''));await assert.rejects(f.recover(b,1,'correct',ack,{...u,role:'teacher'}));assert.equal(f.row().schemaVersion,1)});
test('competing recoveries yield one winner in serialized transaction model',async()=>{const f=fixture();const results=await Promise.allSettled([f.recover(b),f.recover(c)]);assert.equal(results.filter(x=>x.status==='fulfilled').length,1);assert.equal(f.row().schemaVersion,2)});
test('lost response: status recognizes new credential without renewing',async()=>{const f=fixture();await f.recover();const before=f.row().updatedAt;const status=await f.s.journalWriterStatus(u,b);assert.equal(status.credentialMatches,true);assert.equal(status.generation,2);assert.equal(f.row().updatedAt,before);await assert.rejects(f.recover())});
test('cooperative transfer requires live lease and drained queues',async()=>{const f=fixture({expired:false});await assert.rejects(f.s.transferJournalWriter(u,a,1,digest(b),false));assert.equal((await f.s.transferJournalWriter(u,a,1,digest(b),true)).generation,2);await assert.rejects(f.s.claimJournalWriter(u,a))});
test('disabled account rejects recovery',async()=>{const f=fixture();delete process.env.INDEPENDENT_WRITER_TRANSFER_TEST_ACCOUNT;try{await assert.rejects(f.recover());assert.equal(f.row().schemaVersion,1)}finally{process.env.INDEPENDENT_WRITER_TRANSFER_TEST_ACCOUNT=account}});
