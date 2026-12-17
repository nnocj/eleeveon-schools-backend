/** Additive candidate stores. Activation requires synchronized runtime/restore upgrades. */
import { branchScopedIndexes } from '../core/indexes';
import type { SyncRecordBase, BranchScopedRecord } from '../core/base';

export interface ScopedRecord extends SyncRecordBase, BranchScopedRecord {}
export interface PeriodRecord extends ScopedRecord { academicPeriodId: string }
export interface AssessmentContext extends PeriodRecord {
  name: string; shortName?: string; description?: string; order: number;
  active: boolean; revision: number; status: 'draft' | 'open' | 'closed' | 'published';
  opensAt?: number; closesAt?: number; reportTemplateId?: string; broadsheetTemplateId?: string;
}
/** Materialized class/subject applicability; never match a context by its name. */
export interface AssessmentContextSubject extends PeriodRecord {
  contextId: string; classId: string; classSubjectId: string; subjectId: string;
  assessmentStructureId: string; gradingStructureId?: string;
  candidateMode: 'all' | 'selected'; active: boolean;
}
export interface AssessmentContextCandidate extends PeriodRecord {
  contextId: string; classId: string; studentId: string; active: boolean;
}
export interface ContextScore extends PeriodRecord {
  contextId: string; contextSubjectId: string; classId: string; classSubjectId: string;
  subjectId: string; studentId: string; assessmentStructureItemId: string;
  status: 'scored' | 'absent' | 'exempt' | 'pending'; score?: number;
}
export interface ContextSubjectResult extends PeriodRecord {
  contextId: string; contextSubjectId: string; classId: string; classSubjectId: string;
  subjectId: string; studentId: string; configurationRevision: number;
  status: 'complete' | 'incomplete' | 'absent' | 'exempt'; percentage?: number; grade?: string; gradePoints?: number;
}
export interface AggregateRuleSet extends PeriodRecord {
  contextId: string; name: string; revision: number; active: boolean;
  direction: 'lowest' | 'highest'; operation: 'sum' | 'mean'; metric: 'gradePoints' | 'percentage';
  /** Atomic preview configuration; normalized group store remains staged. */
  classId?: string; groups?: import('../../../publication/assessments/aggregateConfiguration').Group[];
  gradeMappings?: import('../../../publication/assessments/aggregateConfiguration').GradeMap[];
}
export interface AggregateRuleGroup extends ScopedRecord {
  ruleSetId: string; name: string; order: number; mode: 'all' | 'best'; count?: number; subjectIds: string[];
}
export interface ContextAggregateResult extends PeriodRecord {
  contextId: string; ruleSetId: string; ruleRevision: number; classId: string; studentId: string;
  status: 'complete' | 'incomplete'; value?: number; selectedSubjectIds: string[]; warnings: string[];
}
export interface ContextReportSnapshot extends PeriodRecord {
  contextId: string; classId: string; studentId: string; configurationRevision: number;
  issuedAt: number; templateId: string; payload: import('../core/base').JsonValue;
}
export interface RequirementCatalogItem extends ScopedRecord { name: string; unit: string; category?: string; active: boolean }
export interface RequirementTemplate extends ScopedRecord { name: string; revision: number; active: boolean }
export interface RequirementTemplateItem extends ScopedRecord {
  templateId: string; catalogItemId?: string; name: string; unit: string; quantity: number;
  required: boolean; instructions?: string; order: number;
}
export interface RequirementAssignment extends PeriodRecord {
  templateId: string; templateRevision: number; classId?: string;
  target: 'branch' | 'class' | 'selected'; active: boolean;
}
export interface RequirementAssignmentRecipient extends ScopedRecord { assignmentId: string; studentId: string; classId: string }
export interface StudentRequirement extends PeriodRecord {
  assignmentId: string; templateItemId: string; studentId: string; classId: string;
  name: string; unit: string; quantity: number; required: boolean; instructions?: string;
  status: 'active' | 'waived' | 'cancelled'; legacyInvoiceItemId?: string;
}
export interface StudentRequirementReceipt extends ScopedRecord {
  studentRequirementId: string; studentId: string; quantity: number; receivedAt: number;
  receivedByUserId: string; reversalOfId?: string; note?: string;
}
export interface TermNoticeSnapshot extends PeriodRecord {
  studentId: string; classId: string; issuedAt: number; documentName: string;
  payload: import('../core/base').JsonValue;
}
export interface FinanceAssessmentTables {
  assessmentContexts: AssessmentContext; assessmentContextSubjects: AssessmentContextSubject;
  assessmentContextCandidates: AssessmentContextCandidate; contextScores: ContextScore;
  contextSubjectResults: ContextSubjectResult; aggregateRuleSets: AggregateRuleSet;
  aggregateRuleGroups: AggregateRuleGroup; contextAggregateResults: ContextAggregateResult;
  contextReportSnapshots: ContextReportSnapshot; requirementCatalogItems: RequirementCatalogItem;
  requirementTemplates: RequirementTemplate; requirementTemplateItems: RequirementTemplateItem;
  requirementAssignments: RequirementAssignment; requirementAssignmentRecipients: RequirementAssignmentRecipient;
  studentRequirements: StudentRequirement; studentRequirementReceipts: StudentRequirementReceipt;
  termNoticeSnapshots: TermNoticeSnapshot;
}
export const FINANCE_ASSESSMENT_STORES = Object.freeze({
  assessmentContexts: branchScopedIndexes('academicPeriodId,active,status,[accountId+branchId+academicPeriodId]'),
  assessmentContextSubjects: branchScopedIndexes('contextId,classId,classSubjectId,subjectId,academicPeriodId,[contextId+classSubjectId]'),
  assessmentContextCandidates: branchScopedIndexes('contextId,classId,studentId,academicPeriodId,[contextId+studentId]'),
  contextScores: branchScopedIndexes('contextId,contextSubjectId,classId,classSubjectId,studentId,academicPeriodId,[contextSubjectId+studentId+assessmentStructureItemId]'),
  contextSubjectResults: branchScopedIndexes('contextId,contextSubjectId,classId,classSubjectId,studentId,academicPeriodId,[contextSubjectId+studentId]'),
  aggregateRuleSets: branchScopedIndexes('contextId,academicPeriodId,active'),
  aggregateRuleGroups: branchScopedIndexes('ruleSetId,order'),
  contextAggregateResults: branchScopedIndexes('contextId,ruleSetId,classId,studentId,academicPeriodId,[ruleSetId+studentId]'),
  contextReportSnapshots: branchScopedIndexes('contextId,classId,studentId,academicPeriodId,issuedAt'),
  requirementCatalogItems: branchScopedIndexes('name,active'),
  requirementTemplates: branchScopedIndexes('name,active'),
  requirementTemplateItems: branchScopedIndexes('templateId,order'),
  requirementAssignments: branchScopedIndexes('templateId,classId,academicPeriodId,active'),
  requirementAssignmentRecipients: branchScopedIndexes('assignmentId,classId,studentId,[assignmentId+studentId]'),
  studentRequirements: branchScopedIndexes('assignmentId,templateItemId,studentId,classId,academicPeriodId,status,legacyInvoiceItemId,[assignmentId+templateItemId+studentId]'),
  studentRequirementReceipts: branchScopedIndexes('studentRequirementId,studentId,receivedAt,reversalOfId'),
  termNoticeSnapshots: branchScopedIndexes('studentId,classId,academicPeriodId,issuedAt'),
} satisfies Record<keyof FinanceAssessmentTables, string>);
export const FINANCE_ASSESSMENT_TABLE_NAMES = Object.freeze(Object.keys(FINANCE_ASSESSMENT_STORES) as (keyof FinanceAssessmentTables)[]);
