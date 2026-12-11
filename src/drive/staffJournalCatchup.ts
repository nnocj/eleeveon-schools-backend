import {createHash,createDecipheriv} from 'crypto';
// Work only on encoded archive values. Their canonical encoding is identical to
// the browser's recordRevision input; never hash a redacted staff projection.
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const digest=(s:unknown):s is string=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const batchId=(s:unknown):s is string=>typeof s==='string'&&/^[\w.:-]{1,160}$/.test(s);
const fileId=(s:unknown):s is string=>typeof s==='string'&&/^[a-zA-Z0-9_-]{1,200}$/.test(s);
const object=(v:any)=>v!==null&&typeof v==='object'&&!Array.isArray(v);
function canonical(v:any,depth=0):string{
 if(depth>80)throw Error('Journal nesting limit');
 if(v===null||typeof v==='string'||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return JSON.stringify(v);
 if(Array.isArray(v))return '['+v.map(x=>canonical(x,depth+1)).join(',')+']';
 if(!object(v))throw Error('Invalid encoded value');
 return '{'+Object.keys(v).sort().map(k=>{if(['__proto__','constructor','prototype'].includes(k))throw Error('Unsafe encoded property');return JSON.stringify(k)+':'+canonical(v[k],depth+1);}).join(',')+'}';
}
export const staffEncodedRevision=(v:any)=>v===undefined?'missing':hash(canonical(v));
export type StaffJournalFile={id:string;appProperties?:{journalDigest?:string;eleeveonJournal?:string}};
export type StaffJournalSource={list:(page?:string)=>Promise<{files:StaffJournalFile[];nextPageToken?:string}>,get:(id:string)=>Promise<string>,key:()=>Promise<string>};
export function openStaffJournal(raw:string,expected:string,accountId:string,secret:string){
 if(Buffer.byteLength(raw)>1000000||hash(raw)!==expected||!digest(secret))throw Error('Invalid journal integrity or key');
 const e=JSON.parse(raw);if(e?.format!=='eleeveon-journal'||![1,2].includes(e.version)||typeof e.iv!=='string'||typeof e.payload!=='string')throw Error('Invalid journal envelope');
 const iv=Buffer.from(e.iv,'base64'),bytes=Buffer.from(e.payload,'base64');if(iv.length!==12||bytes.length<=16)throw Error('Invalid journal encoding');
 const c=createDecipheriv('aes-256-gcm',Buffer.from(secret,'hex'),iv);c.setAAD(Buffer.from('eleeveon-journal-v'+e.version+':'+accountId));c.setAuthTag(bytes.subarray(-16));
 const b=JSON.parse(Buffer.concat([c.update(bytes.subarray(0,-16)),c.final()]).toString('utf8'));
 if(b?.accountId!==accountId||!batchId(b.batchId)||typeof b.deviceId!=='string'||!b.deviceId||!Number.isFinite(Date.parse(b.createdAt))||!Array.isArray(b.changes)||!b.changes.length||b.changes.length>10000)throw Error('Invalid journal batch');
 const p=b.proposalReceipt; if(e.version===1?p!==undefined:!p||!digest(p.tag)||!digest(p.fingerprint))throw Error('Invalid proposal binding');
 return b;
}
/** Pilot catch-up is bounded and fail-closed. No Drive or database mutations; a
 * failure discards the transient archive before any staff projection is sent. */
export async function catchUpStaffSnapshot(source:unknown,accountId:string,provider:StaffJournalSource,strictHistory=false,materializeEvidence=false):Promise<{source:unknown;applied:number;baseline:boolean;journalDigests?:string[];publishedProposalReceipts?:{tag:string;fingerprint:string}[];receiptEvidence?:{id:string;digest:string;batchId?:string;driveCheckpoint?:{v:1;fileId:string;proposal:{tag:string;fingerprint:string}|null}}[]}>{
 const s=source as any;
 if(!object(s)||s.accountId!==accountId||s.format!=='eleeveon-independent-snapshot'||s.version!==1||!Array.isArray(s.tables))throw Error('Invalid backup scope');
 if(s.journalBaseline===undefined)return {source,applied:0,baseline:false};
 const baseline=s.journalBaseline;if(baseline?.version!==1||baseline.accountId!==accountId||!Array.isArray(baseline.receipts)||baseline.receipts.length>30000)throw Error('Invalid journal baseline');
 const batches=new Map<string,string>(),knownDigests=new Map<string,string>(),proposals=new Map<string,{batchId:string;digest:string}>(),checkpoints=new Map<string,string>();
 for(const r of baseline.receipts){
  if(!r||r.accountId!==accountId||!digest(r.digest)||typeof r.id!=='string'||!Number.isFinite(Date.parse(r.createdAt)))throw Error('Invalid baseline receipt');
  const p=JSON.parse(r.id);if(!Array.isArray(p)||p[0]!==accountId||JSON.stringify(p)!==r.id)throw Error('Invalid baseline binding');
  if(p.length===2&&batchId(p[1])&&r.batchId===undefined){
   if(batches.has(p[1])||knownDigests.has(r.digest))throw Error('Duplicate baseline batch');batches.set(p[1],r.digest);knownDigests.set(r.digest,p[1]);
   if(r.driveCheckpoint!==undefined){const c=r.driveCheckpoint;if(c?.v!==1||!fileId(c.fileId)||checkpoints.has(c.fileId)||!(c.proposal===null||c.proposal&&digest(c.proposal.tag)&&digest(c.proposal.fingerprint)))throw Error('Invalid baseline checkpoint');checkpoints.set(c.fileId,r.digest);}
  }else if(p.length===3&&p[1]==='staff-proposal'&&digest(p[2])&&batchId(r.batchId)&&r.driveCheckpoint===undefined){if(proposals.has(p[2]))throw Error('Duplicate baseline proposal');proposals.set(p[2],{batchId:r.batchId,digest:r.digest});}
  else throw Error('Unresolved baseline receipt');
 }
 for(const p of proposals.values())if(!batches.has(p.batchId))throw Error('Missing proposal batch');
 for(const r of baseline.receipts){const p=r.driveCheckpoint?.proposal;if(p){const prior=proposals.get(p.tag);if(!prior||prior.batchId!==JSON.parse(r.id)[1]||prior.digest!==p.fingerprint)throw Error('Invalid baseline proposal checkpoint');}}
 const files=new Map<string,string>(),pages=new Set<string>(),pending:any[]=[];let page:string|undefined,scanned=0,downloaded=0,bytes=0,secret:string|undefined;
 do{
  if(page){if(pages.has(page)||pages.size>=20||page.length>2048)throw Error('Journal pagination limit');pages.add(page);}
  const list=await provider.list(page);if(!Array.isArray(list.files))throw Error('Invalid journal listing');
  for(const f of list.files){
   if(++scanned>2000||!fileId(f.id)||!digest(f.appProperties?.journalDigest)||f.appProperties?.eleeveonJournal!==hash(accountId))throw Error('Invalid journal metadata or listing limit');
   const d=f.appProperties.journalDigest,previous=files.get(f.id);if(previous){if(previous!==d)throw Error('Conflicting journal metadata');continue;}files.set(f.id,d);
   if(checkpoints.has(f.id)&&checkpoints.get(f.id)!==d)throw Error('Checkpoint digest changed');
   if(knownDigests.has(d))continue;
   if(++downloaded>64)throw Error('Staff journal catch-up limit; publish a newer managed backup');
   const raw=await provider.get(f.id);bytes+=Buffer.byteLength(raw);if(bytes>16*1024*1024)throw Error('Staff journal byte limit; publish a newer managed backup');
   secret??=await provider.key();const b=openStaffJournal(raw,d,accountId,secret);
   if(batches.has(b.batchId))throw Error('Conflicting batch identity');batches.set(b.batchId,d);knownDigests.set(d,b.batchId);
   pending.push(b);
  }
  page=list.nextPageToken;
 }while(page);
 if(strictHistory)for(const id of checkpoints.keys())if(!files.has(id))throw Error('Previously verified journal missing from Drive');
 // A local snapshot receipt alone is NOT evidence of a published journal.
 const publishedDigests=new Set(files.values());
 const publishedProposalReceipts=()=>[...proposals.entries()].filter(([,p])=>publishedDigests.has(batches.get(p.batchId)??'')).map(([tag,p])=>({tag,fingerprint:p.digest}));
 const receiptEvidence=()=>{
  if(!materializeEvidence)return {};
  const ids=new Map<string,string>();for(const [id,d] of files){if(ids.has(d))throw Error('Ambiguous duplicate journal digest');ids.set(d,id);}
  const byBatch=new Map<string,{tag:string;fingerprint:string}>();for(const [tag,p] of proposals){if(byBatch.has(p.batchId))throw Error('Ambiguous proposal batch');byBatch.set(p.batchId,{tag,fingerprint:p.digest});}
  const receipts:Array<{id:string;digest:string;batchId?:string;driveCheckpoint?:{v:1;fileId:string;proposal:{tag:string;fingerprint:string}|null}}>=[];
  for(const [b,d] of batches){const fileId=ids.get(d);if(!fileId)throw Error('Committed journal missing from Drive');receipts.push({id:JSON.stringify([accountId,b]),digest:d,driveCheckpoint:{v:1,fileId,proposal:byBatch.get(b)??null}});}
  for(const [tag,p] of proposals)receipts.push({id:JSON.stringify([accountId,'staff-proposal',tag]),digest:p.digest,batchId:p.batchId});
  return {receiptEvidence:receipts};
 };
 if(!pending.length)return {source,applied:0,baseline:true,journalDigests:[...knownDigests.keys()].sort(),publishedProposalReceipts:publishedProposalReceipts(),...receiptEvidence()};
 // Clone only after the bounded downloads, never mutate caller's snapshot on error.
 const updated=structuredClone(s),tables=new Map<string,{table:any;rows:Map<string,any>}>();let count=0;
 for(const t of updated.tables){if(!object(t)||typeof t.name!=='string'||tables.has(t.name)||!Array.isArray(t.rows))throw Error('Invalid archive table');
  const rows=new Map<string,any>();for(const r of t.rows){if(++count>100000||!object(r)||!object(r.value)||r.value.accountId!==accountId)throw Error('Invalid archive row');const k=canonical(r.key);if(rows.has(k))throw Error('Duplicate archive key');rows.set(k,r);}
  tables.set(t.name,{table:t,rows});
 }
 pending.sort((a,b)=>a.createdAt.localeCompare(b.createdAt)||a.batchId.localeCompare(b.batchId));
 for(const b of pending){
  const p=b.proposalReceipt;if(p){if(proposals.has(p.tag))throw Error('Proposal already committed');proposals.set(p.tag,{batchId:b.batchId,digest:p.fingerprint});}
  for(const c of b.changes){
   const entry=tables.get(c?.table);if(!entry||!['put','delete'].includes(c.operation)||typeof c.key!=='string'||!c.key||typeof entry.table.keyPath!=='string'||entry.table.keyPath.includes('.')||entry.table.autoIncrement!==false)throw Error('Unsupported staff catch-up journal change');
   const k=canonical(c.key),old=entry.rows.get(k);if(staffEncodedRevision(old?.value)!==(c.baseRevision??'missing'))throw Error('Incoming record revision conflict');
   if(c.operation==='delete'){if(!c.baseRevision||!old)throw Error('Deletion requires existing revision');entry.rows.delete(k);count--;}
   else{if(!object(c.value)||c.value.accountId!==accountId||c.value[entry.table.keyPath]!==c.key)throw Error('Journal account or key mismatch');canonical(c.value);if(!old&&++count>100000)throw Error('Staff archive record limit');entry.rows.set(k,{key:c.key,value:c.value});}
  }
 }
 for(const {table,rows} of tables.values())table.rows=[...rows.values()];
 return {source:updated,applied:pending.length,baseline:true,journalDigests:[...knownDigests.keys()].sort(),publishedProposalReceipts:publishedProposalReceipts(),...receiptEvidence()};
}
