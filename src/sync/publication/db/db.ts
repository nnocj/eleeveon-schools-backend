export interface BaseSync {
  id: string;
  accountId: string;
  createdAt: number;
  updatedAt: number;
  version: number;
  deviceId: string;
  createdByDeviceId: string;
  updatedByDeviceId: string;
  synced: SyncStatus;
  isDeleted: boolean;
}
export interface GradeRule extends BaseSync {
  schoolId: string;
  branchId: string;
  gradingStructureId: string;
  /** @deprecated Mirror gradingStructureId during the no-version-bump transition. */
  gradingSystemId?: string;
  minScore: number;
  maxScore: number;
  grade: string;
  remark?: string;
  gpa?: number;
  color?: string;
  order: number;
  active?: boolean;
}
export interface AssessmentStructure extends BaseSync {
  schoolId: string;
  branchId: string;
  organizationId?: string;
  academicStructureId: string;
  name: string;
  description?: string;
  photo?: string;
  photoMediaId?: string;
  bannerImage?: string;
  bannerImageMediaId?: string;
  totalScore?: number;
  active?: boolean;
  locked?: boolean;
}
export interface AssessmentStructureItem extends BaseSync {
  schoolId: string;
  branchId: string;
  assessmentStructureId: string;
  name: string;
  weight: number;
  maxScore: number;
  order: number;
  compulsory?: boolean;
  active?: boolean;

  /** Platform V2 hierarchy. Existing flat items use null + level 0. */
  parentItemId?: string | null;
  level?: number;
  path?: string | null;
  itemType?: AssessmentItemType;
  aggregationMode?: AssessmentAggregationMode;
  contributionWeight?: number | null;
  bestNCount?: number | null;
  reportVisibility?: AssessmentReportVisibility;
  entryMode?: AssessmentEntryMode;
  allowChildEntry?: boolean;
  showChildrenOnReport?: boolean;
  showParentOnReport?: boolean;
  /** Number of decimal places used by recursive calculations. */
  calculationPrecision?: number;
  /** Scale child calculations into the parent contribution weight. */
  normalizeChildrenToParentWeight?: boolean;
  /** Minimum completed children required before a parent is complete. */
  minimumRequiredChildren?: number | null;
  /** Allows an authorised direct override of a calculated parent. */
  allowManualOverride?: boolean;
  metadata?: Record<string, unknown> | null;
}
export interface AssessmentEntry extends BaseSync {
  schoolId: string;
  branchId: string;

  classSubjectId?: string;

  organizationId?: string;
  academicStructureId?: string;
  academicPeriodId: string;

  gradingStructureId?: string;
  /** @deprecated Legacy foreign-key compatibility. */
  gradingSystemId?: string;
  assessmentStructureId?: string;
  assessmentStructureItemId: string;

  studentId: string;
  classId: string;
  subjectId: string;

  score: number;
  entrySource?: "direct" | "imported" | "override";
  rawScore?: number;
  normalizedScore?: number;
  overrideReason?: string;
  grade?: string;
  remark?: string;

  published?: boolean;
  locked?: boolean;
  active?: boolean;
}
export type AssessmentItemType = "group" | "scored_item" | "computed_total";
export type AssessmentAggregationMode =
  | "sum"
  | "weighted_sum"
  | "average"
  | "best_n"
  | "custom";
export type AssessmentReportVisibility = "show" | "hide" | "inherit";
export type AssessmentEntryMode = "direct" | "from_children" | "direct_or_children";
type SyncStatus = import('./syncStatus').SyncStatus;
