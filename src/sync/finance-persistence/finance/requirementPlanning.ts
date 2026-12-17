/** Pure recipient and delivery calculations. Caller supplies a verified scoped roster. */
export interface RosterStudent { studentId: string; classId: string; active: boolean }
export type RequirementTarget = {mode:'branch'} | {mode:'class';classIds:readonly string[]} | {mode:'selected';studentIds:readonly string[]};
export function resolveRequirementRecipients(roster: readonly RosterStudent[], target: RequirementTarget): RosterStudent[] {
  const ids = new Set<string>();
  for (const row of roster) { if (!row.studentId.trim() || !row.classId.trim() || ids.has(row.studentId)) throw Error('Invalid or duplicate roster student'); ids.add(row.studentId); }
  const active = roster.filter(row=>row.active);
  if (target.mode === 'branch') return active;
  const requested = target.mode === 'class' ? target.classIds : target.studentIds;
  if (!requested.length || requested.some(id=>!id.trim()) || new Set(requested).size!==requested.length) throw Error('Invalid selection');
  const key = (row:RosterStudent)=>target.mode==='class'?row.classId:row.studentId;
  const available = new Set(active.map(key));
  if (requested.some(id=>!available.has(id))) throw Error('Selection contains unavailable recipients');
  const wanted = new Set(requested); return active.filter(row=>wanted.has(key(row)));
}
export interface Delivery { id:string; quantity:number; reversalOfId?:string }
export function requirementBalance(quantity:number, deliveries:readonly Delivery[], status:'active'|'waived'|'cancelled'='active') {
  if (!Number.isFinite(quantity) || quantity<=0) throw Error('Invalid requirement quantity');
  const byId=new Map<string,Delivery>(); const reversed=new Set<string>();
  for(const d of deliveries) { if(!d.id.trim()||byId.has(d.id)||!Number.isFinite(d.quantity)||d.quantity<=0) throw Error('Invalid delivery'); byId.set(d.id,d); }
  let received=0;
  for(const d of deliveries) {
    if(!d.reversalOfId) {received+=d.quantity;continue;}
    const original=byId.get(d.reversalOfId);
    if(!original||original.reversalOfId||reversed.has(original.id)||original.quantity!==d.quantity) throw Error('Invalid delivery reversal');
    reversed.add(original.id); received-=d.quantity;
  }
  if(!Number.isFinite(received)) throw Error('Delivery total exceeds numeric range');
  return {received,outstanding:status==='active'?Math.max(0,quantity-received):0,excess:Math.max(0,received-quantity)};
}
