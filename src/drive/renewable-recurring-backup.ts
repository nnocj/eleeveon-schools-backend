import {verifyInitialSchoolSnapshot} from './renewable-initial-backup';
import {catchUpStaffSnapshot,staffEncodedRevision,type StaffJournalSource} from './staffJournalCatchup';
/** A recurring snapshot may only consolidate the already-published authoritative
 * record history. It is not an alternate write channel. No journals are deleted. */
export async function verifyRecurringSchoolSnapshot(candidate:unknown,previous:unknown,accountId:string,licenseId:string,provider:StaffJournalSource){
 const info=verifyInitialSchoolSnapshot(candidate,accountId,licenseId,true);
 verifyInitialSchoolSnapshot(previous,accountId,licenseId,true);
 const verified=await catchUpStaffSnapshot(previous,accountId,provider,true,true);
 if(!verified.baseline||!verified.receiptEvidence)throw Error('Verified journal evidence required');
 // All table keys and encoded values must be exact, independent of cursor order.
 const normalize=(v:any)=>v.tables.map((t:any)=>({name:t.name,keyPath:t.keyPath,autoIncrement:t.autoIncrement,rows:t.rows.map((r:any)=>({key:r.key,value:r.value})).sort((a:any,b:any)=>JSON.stringify(a.key).localeCompare(JSON.stringify(b.key)))})).sort((a:any,b:any)=>a.name.localeCompare(b.name));
 if(staffEncodedRevision(normalize(candidate))!==staffEncodedRevision(normalize(verified.source)))throw Error('Local snapshot differs from authoritative journal history');
 const c=candidate as {journalBaseline:{receipts:any[]}};
 const receipts=c.journalBaseline.receipts.map(r=>{
  if(!r||r.accountId!==accountId||typeof r.id!=='string'||!Number.isFinite(Date.parse(r.createdAt))||! /^[a-f0-9]{64}$/.test(r.digest))throw Error('Invalid committed receipt');
  return {id:r.id,digest:r.digest,...(r.batchId!==undefined?{batchId:r.batchId}:{}),...(r.driveCheckpoint!==undefined?{driveCheckpoint:r.driveCheckpoint}:{})};
 });
 const ordered=(r:any[])=>r.sort((a,b)=>a.id.localeCompare(b.id));
 if(staffEncodedRevision(ordered(receipts))!==staffEncodedRevision(ordered(verified.receiptEvidence)))throw Error('Local journal receipts do not match verified Drive history');
 return info;
}
