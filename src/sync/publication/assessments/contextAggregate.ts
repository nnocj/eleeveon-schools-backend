/** Pure cross-subject engine; names, subject IDs and grade points are supplied by the school. */
export type AggregateMetric = 'gradePoints' | 'percentage';
export interface AggregateInput { subjectId: string; status: 'complete' | 'incomplete' | 'absent' | 'exempt'; gradePoints?: number; percentage?: number }
export interface AggregateGroup { id: string; mode: 'all' | 'best'; subjectIds: readonly string[]; count?: number }
export interface AggregateRule { metric: AggregateMetric; direction: 'lowest' | 'highest'; operation: 'sum' | 'mean'; groups: readonly AggregateGroup[] }
export interface AggregateOutput { status: 'complete' | 'incomplete'; value?: number; selectedSubjectIds: string[]; warnings: string[] }
export function computeContextAggregate(rule: AggregateRule, results: readonly AggregateInput[]): AggregateOutput {
  if (!['gradePoints','percentage'].includes(rule.metric) || !['lowest','highest'].includes(rule.direction) || !['sum','mean'].includes(rule.operation)) throw Error('Invalid aggregate rule');
  if (!rule.groups.length) throw Error('At least one subject group is required');
  const seenGroups = new Set<string>(); const seenSubjects = new Set<string>();
  for (const g of rule.groups) {
    if (!g.id.trim() || seenGroups.has(g.id) || !g.subjectIds.length || !['all','best'].includes(g.mode)) throw Error('Invalid subject group');
    seenGroups.add(g.id);
    if (g.mode === 'best' && (!Number.isInteger(g.count) || g.count! < 1 || g.count! > g.subjectIds.length)) throw Error('Invalid best-subject count');
    for (const id of g.subjectIds) {
      // Disjoint groups deliberately prevent silently double-counting a subject.
      if (!id.trim() || seenSubjects.has(id)) throw Error('Subject groups overlap or contain an invalid ID');
      seenSubjects.add(id);
    }
  }
  const byId = new Map<string, AggregateInput>();
  for (const result of results) {
    if (!result.subjectId.trim() || byId.has(result.subjectId)) throw Error('Duplicate or invalid subject result');
    byId.set(result.subjectId, result);
  }
  const selected: { id: string; value: number; order: number }[] = []; const warnings: string[] = [];
  for (const g of rule.groups) {
    const candidates = g.subjectIds.flatMap((id, order) => {
      const r = byId.get(id); const value = r?.[rule.metric];
      return r?.status === 'complete' && typeof value === 'number' && Number.isFinite(value) && (rule.metric !== 'percentage' || (value >= 0 && value <= 100)) ? [{id,value,order}] : [];
    });
    const count = g.mode === 'all' ? g.subjectIds.length : g.count!;
    // Strict default: incomplete optional results might change the best-N selection.
    if (candidates.length !== g.subjectIds.length) { warnings.push(`Group ${g.id}: missing or invalid subject results`); continue; }
    if (g.mode === 'best') candidates.sort((a,b) => (rule.direction === 'lowest' ? a.value-b.value : b.value-a.value) || a.order-b.order);
    selected.push(...candidates.slice(0,count));
  }
  if (warnings.length) return {status:'incomplete',selectedSubjectIds:[],warnings};
  const total = selected.reduce((sum,r)=>sum+r.value,0);
  const value = rule.operation === 'mean' ? total/selected.length : total;
  if (!Number.isFinite(value)) throw Error('Aggregate exceeds numeric range');
  return {status:'complete',value,selectedSubjectIds:selected.map(r=>r.id),warnings:[]};
}
