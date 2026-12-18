import { createHash } from "node:crypto";

export const ASSESSMENT_DOCUMENT_TYPE = "assessment_document_preferences";
const FORMAT = "eleeveon-assessment-document-v1";
type Kind = "student" | "class" | "subject";
const controls = {
  "flags": {
    "student": [
      "showStudentPhoto",
      "showTeacherNames",
      "showGrade",
      "showSubjectRemarks",
      "showSubjectPosition",
      "showClassPosition",
      "showNumberOnRoll",
      "showAverage",
      "showTotal",
      "showWatermark",
      "showParentSignature",
      "showGeneratedDate",
      "showAssessmentBreakdown",
      "showAssessmentGroupHeaders",
      "flattenSingleChildAssessmentGroups",
      "showAssessmentParentItems",
      "showAssessmentChildItems",
      "showCalculatedAssessmentItems",
      "indentAssessmentChildren",
      "showAssessmentMaximumScores",
      "showAssessmentWeights",
      "showAssessmentRawScores",
      "showAssessmentWeightedScores",
      "showAssessmentHierarchyPath"
    ],
    "class": [
      "showBroadsheetLogo",
      "showBroadsheetWatermark",
      "showBroadsheetGeneratedDate",
      "showBroadsheetPageNumber",
      "showBroadsheetSignatures",
      "showBroadsheetSummary",
      "showBroadsheetStatistics",
      "showBroadsheetStudentPhoto",
      "showBroadsheetSubjectScores",
      "showBroadsheetGrade",
      "showBroadsheetSubjectGrades",
      "showBroadsheetTotal",
      "showBroadsheetAverage",
      "showBroadsheetClassPosition",
      "showBroadsheetClassHighestAverage",
      "showBroadsheetClassLowestAverage"
    ],
    "subject": [
      "showBroadsheetLogo",
      "showBroadsheetWatermark",
      "showBroadsheetGeneratedDate",
      "showBroadsheetPageNumber",
      "showBroadsheetSignatures",
      "showBroadsheetSummary",
      "showBroadsheetStatistics",
      "showBroadsheetStudentPhoto",
      "showBroadsheetAssessmentBreakdown",
      "showBroadsheetWeightedTotal",
      "showBroadsheetPercentage",
      "showBroadsheetGrade",
      "showBroadsheetRemark",
      "showBroadsheetPosition",
      "showBroadsheetHighestScore",
      "showBroadsheetLowestScore",
      "showBroadsheetClassAverage",
      "broadsheetShowAssessmentGroupHeaders",
      "showAssessmentParentItems",
      "showAssessmentChildItems",
      "showCalculatedAssessmentItems",
      "indentAssessmentChildren",
      "showAssessmentMaximumScores",
      "showAssessmentWeights",
      "showAssessmentRawScores",
      "showAssessmentWeightedScores",
      "showAssessmentHierarchyPath"
    ]
  },
  "labels": {
    "student": [
      "classTeacherLabel",
      "headTeacherLabel",
      "parentLabel",
      "numberOnRollLabel",
      "classPositionLabel",
      "subjectPositionLabel",
      "generatedDateLabel"
    ],
    "class": [
      "studentColumnLabel",
      "admissionNumberColumnLabel",
      "gradeColumnLabel",
      "positionColumnLabel",
      "broadsheetGeneratedDateLabel"
    ],
    "subject": [
      "studentColumnLabel",
      "admissionNumberColumnLabel",
      "gradeColumnLabel",
      "positionColumnLabel",
      "remarkColumnLabel",
      "broadsheetGeneratedDateLabel"
    ]
  },
  "templates": {
    "student": [
      "classic_formal",
      "modern_clean",
      "compact_print",
      "bordered_traditional",
      "letterhead_premium",
      "side_profile",
      "cambridge",
      "ib",
      "kindergarten",
      "montessori",
      "university_transcript",
      "school_bece_results",
      "school_wassce_results"
    ],
    "class": [
      "broadsheet_classic",
      "broadsheet_modern",
      "broadsheet_compact",
      "broadsheet_executive"
    ],
    "subject": [
      "broadsheet_classic",
      "broadsheet_modern",
      "broadsheet_compact",
      "broadsheet_executive"
    ]
  },
  "hierarchy": [
    "item_rules",
    "parents_only",
    "children_only",
    "parents_and_children",
    "compact"
  ],
  "density": [
    "compact",
    "comfortable",
    "spacious"
  ]
} as const;
const object = (value:unknown): Record<string,unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string,unknown> : {};
const nonempty = (value:unknown, max=160): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max && value.trim()===value;
export const isAssessmentDocumentPreference = (payload:unknown) => object(payload).reportType === ASSESSMENT_DOCUMENT_TYPE;
export function assessmentDocumentPreferenceIdentity(payload:unknown) {
  const p=object(payload), m=object(p.metadata);
  return JSON.stringify([FORMAT,p.accountId,p.schoolId,p.branchId,m.contextId,m.periodId,m.kind]);
}
export function assessmentDocumentPreferenceId(payload:unknown) {
  const bytes=createHash("sha256").update(assessmentDocumentPreferenceIdentity(payload)).digest().subarray(0,16);
  bytes[6]=(bytes[6]&15)|128; bytes[8]=(bytes[8]&63)|128;
  const h=bytes.toString("hex");
  return [h.slice(0,8),h.slice(8,12),h.slice(12,16),h.slice(16,20),h.slice(20)].join("-");
}
export function validAssessmentPreference(payload:unknown, localId:string, deleted:boolean): boolean {
  const p=object(payload), m=object(p.metadata), pref=object(m.preference), overrides=object(pref.overrides);
  const kind=m.kind as Kind;
  if (!isAssessmentDocumentPreference(p)||deleted||p.isDeleted===true||p.active!==true||
      !nonempty(p.accountId)||!nonempty(p.schoolId)||!nonempty(p.branchId)||
      m.format!==FORMAT||!nonempty(m.contextId)||!nonempty(m.periodId)||
      typeof m.contextName!=="string"||m.contextName.length>160||
      !["student","class","subject"].includes(kind)||
      assessmentDocumentPreferenceId(p)!==localId||
      (p.id!==undefined&&p.id!==localId)) return false;
  if (Object.keys(m).some(k=>!["format","contextId","periodId","contextName","kind","preference"].includes(k))||
      Object.keys(pref).some(k=>!["templateCode","overrides"].includes(k))||
      !pref.overrides||typeof pref.overrides!=="object"||Array.isArray(pref.overrides)||
      typeof pref.templateCode!=="string"||
      (pref.templateCode!==""&&!(controls.templates[kind] as readonly string[]).includes(pref.templateCode))) return false;
  const mode=kind==="student"?"assessmentHierarchyDisplay":"broadsheetAssessmentHierarchyDisplay";
  const depth=kind==="student"?"assessmentMaximumVisibleDepth":"broadsheetMaximumAssessmentDepth";
  return Object.entries(overrides).every(([key,value])=>{
    if ((controls.flags[kind] as readonly string[]).includes(key)) return typeof value==="boolean";
    if ((controls.labels[kind] as readonly string[]).includes(key)) return nonempty(value,100);
    if (key==="density") return typeof value==="string"&&(controls.density as readonly string[]).includes(value);
    if (kind!=="class"&&key===mode) return typeof value==="string"&&(controls.hierarchy as readonly string[]).includes(value);
    if (kind!=="class"&&key===depth) return value===null||(typeof value==="number"&&Number.isInteger(value)&&value>=0&&value<=12);
    return false;
  });
}
