import { appendPeopleAudit, peopleAuditModule, STUDENT_AUDIT_MODULE, TEACHER_AUDIT_MODULE } from "../audit/record-audit-write";
import { FINANCE_AUDIT_MODULE, isFinanceAuditTable, persistFinancePush, appendFinanceAudit, financeAuditData } from "../finance/finance-audit-write";
import { narrowWorkspaceRecords } from "./progressive-workspace-scope";
import { requestMemberships } from "../auth/request-authorization";
import { MATERIAL_FORMAT_VERSION, sameMaterialFile, type MaterialAttachment } from "./documents/material-model";
import { uploadMaterialBytes, materialDownloadUrl, removeMaterialBytes, type MaterialUploadFile } from "./documents/material-storage";
import { LESSON_FORMAT_VERSION } from "./documents/lesson-plan";
import { EXAM_FORMAT_VERSION } from "./documents/exam-layout";
import { QUESTION_FORMAT_VERSION } from "./documents/question-set";
import { RICH_FORMAT_VERSION } from "./documents/rich-document";
import { DocumentReadDto, DocumentWriteDto, DocumentScopeDto, DocumentFileDto } from "./documents/documents.dto";
import { DOCUMENT_TABLE, DOCUMENT_PAGE_SIZE, uid, uuid, parseGroup, parseCommand, fieldsFor, canAccessGroup, canCreateDocument, readDocumentAttribution, documentAuthorName, DOCUMENT_ATTRIBUTION_VERSION, validPeriod, sameGroup, sameTenant, prepareDocument, type DocumentScope, type DocumentGroup, type DocumentCommand, type SchoolDocument, type Relations } from "./documents/document-model";
import { isAssessmentDocumentPreference, validAssessmentPreference, assessmentDocumentPreferenceIdentity } from "./assessment-report-preferences";
import { FINANCE_PREVIEW_TABLES, FINANCE_RELATIONS, financePreviewRows, prepareFinanceMutation, planFinanceDeletion, type FinanceData } from "./finance-requirements-preview";
import { freezeEditedAssessment, preserveOpeningFreeze, assertFrozenScore, preparePublication } from './finance-assessment-publication';
import { PREVIEW_TABLES, PREVIEW_RELATIONS, preparePreviewWrite, planAssessmentDeletion, visiblePreviewRows, type PreviewData } from "./finance-assessment-preview";
import type { Membership, Row } from "./finance-assessment-access";
import { normalizeRole } from "../common/roles";
import { hasVerifiedAccount } from "../auth/authorization-revision";
import { createBatchScopeReader } from "./request-scope";
import { featureWriteEnforced, featureForSyncWrite, permitsFeatureWrite } from "../entitlements/feature-write-policy";
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { includesPlatformCacheTable, platformCacheQueryArgs, CORE_PLATFORM_CACHE_TABLES, OPTIONAL_PLATFORM_CACHE_TABLES } from "./platform-cache-policy";
import { Prisma } from "@prisma/client";
import { AdmissionNumberService } from "../admissions/admission-number.service";
import { PrismaService } from "../prisma/prisma.service";
import type { AuthUser } from "../common/auth-user";
import { RealtimeEventsService } from "../realtime/realtime-events.service";
import { SubscriptionSyncPolicyService } from "./subscription-sync-policy.service";
import {
  FinanceAssessmentPreviewScopeDto,
  FinanceAssessmentPreviewWriteDto,
  FinanceRequirementsPreviewWriteDto,
  DEFAULT_SYNC_PULL_LIMIT,
  MAX_SYNC_PULL_LIMIT,
  PlatformCacheDto,
  PullSyncDto,
  PushSyncDto,
  RegisterSyncDeviceDto,
  ResolveSyncConflictDto,
  SyncPushRecordDto,
  WorkspaceBootstrapDto,
  type SyncPullCursor,
} from "./dto/sync.dto";
import {
  BLOCKED_PUSH_TABLES,
  BRANCH_REQUIRED_TABLES,
  LOCAL_FIRST_TABLES,
  LOCAL_FIRST_SYNC_TABLE_NAMES,
  PLATFORM_CACHE_TABLE_NAMES,
  SCHOOL_REQUIRED_TABLES,
  WORKSPACE_BOOTSTRAP_SCHEMA_VERSION,
  WORKSPACE_BOOTSTRAP_TABLES,
  type WorkspaceBootstrapRole,
  validateSyncTableRegistry,
} from "./sync-table-registry";


/**
 * Phase 2 note: existing synchronization behaviour is preserved here.
 * Subscription quota enforcement is introduced in the dedicated enforcement phase.
 *
 * Phase 4 pull pagination:
 * - stable cursor: updatedAt + id;
 * - bounded page sizes;
 * - deterministic ascending order;
 * - no timestamp-only record loss when many records share updatedAt.
 */

type SyncResult = {
  tableName: string;
  localId: string;
  cloudId?: string;
  version: number;
  updatedAt: number;
  ok: boolean;
  error?: string;
  conflictId?: string;
  admissionNumber?: string;
  admissionNumberConfirmed?: boolean;
};

/**
 * localId is a permanent client-generated UUID string.
 * It must remain unchanged through validation, persistence, conflict handling,
 * pull responses, media ownership and result output.
 */
type NormalizedSyncPushRecord = Omit<SyncPushRecordDto, "localId"> & {
  localId: string;
  auditClient?: unknown;
  auditDeviceTime?: number;
};

/** Membership-authorized scope, never selected from untrusted client IDs. */
type WorkspaceReadScope = {
  role: WorkspaceBootstrapRole;
  schoolId?: string;
  branchId?: string;
  teacherId?: string;
  studentId?: string;
  parentId?: string;
};

/**
 * Display fields permitted for colleagues sharing an assigned class.
 * The source SyncRecord remains unchanged in PostgreSQL.
 */
const COLLEAGUE_TEACHER_DISPLAY_FIELDS = [
  "id", "accountId", "schoolId", "branchId", "fullName", "displayName",
  "name", "firstName", "middleName", "lastName", "surname",
  "otherNames", "preferredName", "title", "prefix", "suffix",
  "active", "isDeleted", "createdAt", "updatedAt", "version",
] as const;

/**
 * Browser-push allow-list for local-first Dexie tables.
 *
 * IMPORTANT:
 * This backend list must match the frontend local-first sync registry.
 * If a table exists in Dexie/PUSH_SYNC_TABLES but is missing here,
 * pushSync will fail with: "<table> is not allowed to be pushed from the browser."
 */
const MEDIA_ASSETS_TABLE = "mediaAssets";

/**
 * Media fields that contain collections rather than one replaceable asset.
 * Every item in these fields must keep its own SyncRecord and remain active
 * beside sibling assets owned by the same record.
 */
const MULTI_MEDIA_FIELD_KEYS = new Set([
  "gallery",
  "schoolGalleryImages",
]);

const SAFE_MEDIA_ASSET_FIELDS = new Set([
  "accountId",
  "schoolId",
  "branchId",
  "cloudId",
  "ownerTable",
  "ownerId",
  "ownerTempKey",
  "fieldKey",
  "ownerIdentityKey",
  "identityVersion",
  "fileName",
  "originalFileName",
  "extension",
  "mimeType",
  "assetKind",
  "sizeBytes",
  "originalSizeBytes",
  "width",
  "height",
  "durationMs",
  "checksum",
  "thumbnailDataUrl",
  "previewDataUrl",
  "remoteUrl",
  "publicUrl",
  "remoteKey",
  "remoteProvider",
  "uploadStatus",
  "uploadedAt",
  "lastUploadAttemptAt",
  "uploadError",
  "metadata",
  "active",
  "isDeleted",
  "createdAt",
  "updatedAt",
  "version",
  "deviceId",
]);

@Injectable()
export class SyncService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeEventsService,
    private readonly syncPolicy: SubscriptionSyncPolicyService,
    private readonly admissionNumbers: AdmissionNumberService,
  ) {
    const registryIssues = validateSyncTableRegistry();
    if (registryIssues.length) {
      throw new Error(
        [
          "Invalid backend sync table registry:",
          ...registryIssues.map((issue) => `- ${issue}`),
        ].join("\n"),
      );
    }
  }

  async status(user?: { accountId?: string; email?: string; role?: string }) {
    const access = user?.accountId
      ? await this.syncPolicy.resolve({
          accountId: user.accountId,
          role: user.role,
        })
      : null;

    return {
      ok: true,
      service: "Eleeveon Sync Service",
      workspaceBootstrapSchemaVersion:
        WORKSPACE_BOOTSTRAP_SCHEMA_VERSION,
      accountId: user?.accountId,
      user: user?.email,
      role: user?.role,
      syncPolicy: access,
      registry: {
        localFirstTables: LOCAL_FIRST_SYNC_TABLE_NAMES.length,
        platformCacheTables: PLATFORM_CACHE_TABLE_NAMES.length,
      },
      serverTime: Date.now(),
    };
  }

  async policy(actor: AuthUser) {
    const accountId = this.requireActorAccount(
      actor,
      actor.accountId,
    );

    if (!accountId) {
      throw new BadRequestException(
        "Account session is missing. Please log out and sign in again.",
      );
    }

    await this.ensureAccount(accountId, actor);

    return this.syncPolicy.resolveFrontendPolicy({
      accountId,
      role: actor.role,
    });
  }

  /** Dedicated route; authenticated account, subscription policy and selected membership remain mandatory. */
  private async financeAssessmentPreviewAccount(actor: AuthUser, dto: FinanceAssessmentPreviewScopeDto) {
    const accountId = this.requireActorAccount(actor, dto.accountId);
    if (dto.accountId !== accountId) {
      throw new ForbiddenException("Finance and assessment preview is not available.");
    }
    if (!this.cleanString(dto.membershipId) || !this.cleanString(actor.id)) throw new ForbiddenException("Selected membership required.");
    return accountId;
  }

  private async financeAssessmentPreviewMembership(tx: Prisma.TransactionClient, actor: AuthUser, accountId: string, membershipId: string, write: boolean): Promise<Membership> {
    const m = await tx.userMembership.findFirst({ where: {
      id: membershipId, accountId, userId: actor.id, active: true, status: "active", endedAt: null, suspendedAt: null,
      user: { active: true, accountId }, account: { status: "active" },
    }});
    const role = normalizeRole(m?.role);
    if (!m || !m.schoolId || !m.branchId || (role !== "branch_admin" && role !== "teacher") || (role === "teacher" && !m.teacherId)) {
      throw new ForbiddenException("The selected membership does not have access to these records.");
    }
    // Like ordinary scoped pull, use the authenticated user's explicitly selected
    // active membership, not the default role embedded in a multi-role JWT.
    // Commercial policy must also be evaluated for that verified role.
    const selectedActor: AuthUser = { ...actor, role, activeRole: role, activeMembershipId: m.id };
    if (write) await this.syncPolicy.assertCanPush(selectedActor, accountId);
    else await this.syncPolicy.assertCanPull(selectedActor, accountId);
    return { id:m.id, userId:actor.id, accountId, schoolId:m.schoolId, branchId:m.branchId,
      role, teacherId:m.teacherId ?? undefined, active:true, status:"active" };
  }

  private financeAssessmentPreviewRow(r: { localId: string | null; accountId: string; version: number; updatedAt: bigint; isDeleted: boolean; payload: unknown }): Row {
    const payload = r.payload;
    if (!r.localId || !payload || typeof payload !== "object" || Array.isArray(payload)) throw new ConflictException("Invalid stored record; reconcile preview data.");
    const row = payload as Row;
    if (row.accountId !== r.accountId || (row.id !== undefined && row.id !== r.localId)) throw new ConflictException("Stored record identity mismatch.");
    return { ...row, id:r.localId, accountId:r.accountId, version:r.version, updatedAt:Number(r.updatedAt), isDeleted:r.isDeleted || row.isDeleted===true };
  }

  private async financeAssessmentPreviewData(tx: Prisma.TransactionClient, m: Membership): Promise<PreviewData> {
    const records = await tx.syncRecord.findMany({ where: {
      accountId:m.accountId, tableName:{ in:[...PREVIEW_TABLES,...PREVIEW_RELATIONS,"contextReportSnapshots"] },
      AND:[{ payload:{ path:["schoolId"], equals:m.schoolId } },{ payload:{ path:["branchId"], equals:m.branchId } }],
    }, take:20001 });
    if (records.length>20000) throw new ConflictException("Preview branch exceeds the bounded snapshot limit; use a future paged release.");
    const data: Record<string,Row[]> = {};
    const identities = new Set<string>();
    for (const record of records) {
      const row=this.financeAssessmentPreviewRow(record);
      const key=record.tableName+":"+record.localId;
      if (identities.has(key)) throw new ConflictException("Duplicate stored identity; reconcile before preview synchronization.");
      identities.add(key);
      (data[record.tableName]??=[]).push(row);
    }
    return data as PreviewData;
  }

  async financeAssessmentPreviewRead(actor: AuthUser, dto: FinanceAssessmentPreviewScopeDto) {
    const accountId=await this.financeAssessmentPreviewAccount(actor,dto);
    return this.prisma.$transaction(async tx=>{
      const m=await this.financeAssessmentPreviewMembership(tx,actor,accountId,dto.membershipId,false);
      const data=await this.financeAssessmentPreviewData(tx,m);
      return { membershipId:m.id, accountId, schoolId:m.schoolId, branchId:m.branchId, role:m.role,
        records:visiblePreviewRows(m,actor.id,data,Date.now()) };
    },{ isolationLevel:Prisma.TransactionIsolationLevel.Serializable });
  }

  async financeAssessmentPreviewWrite(actor: AuthUser, dto: FinanceAssessmentPreviewWriteDto) {
    const accountId=await this.financeAssessmentPreviewAccount(actor,dto);
    if (!PREVIEW_TABLES.includes(dto.tableName as typeof PREVIEW_TABLES[number])) throw new ForbiddenException("Preview table is not writable.");
    const localId=this.requireLocalId(dto.localId,dto.tableName);
    // All relationship reads, duplicate checks and writes share one SERIALIZABLE transaction.
    // A serialization failure is a retryable conflict; never retry with stale evidence.
    try {
      return await this.prisma.$transaction(async tx=>{
        const m=await this.financeAssessmentPreviewMembership(tx,actor,accountId,dto.membershipId,true);
        const data=await this.financeAssessmentPreviewData(tx,m);
        const matches=await tx.syncRecord.findMany({where:{accountId,tableName:dto.tableName,localId},take:2});
        if(matches.length>1) throw new ConflictException("Duplicate stored identity; reconcile before writing.");
        const existing=matches[0];
        const previous=existing?{row:this.financeAssessmentPreviewRow(existing),version:existing.version}:undefined;
        const now=Date.now();
        if(dto.payload.delete===true){
          let targets:ReturnType<typeof planAssessmentDeletion>;
          try{targets=planAssessmentDeletion(m,actor.id,data,{...dto,localId},previous,now);}catch(error){throw new ConflictException(error instanceof Error?error.message:"Deletion failed.");}
          for(const target of targets){
            const version=Number(target.row.version)+1;
            const result=await tx.syncRecord.updateMany({where:{accountId,tableName:target.tableName,localId:String(target.row.id),version:version-1,isDeleted:false},data:{version,updatedAt:BigInt(now),isDeleted:true,payload:{...target.row,version,updatedAt:now,isDeleted:true,active:false} as Prisma.InputJsonObject}});
            if(result.count!==1)throw new ConflictException("Record changed; refresh and try again.");
          }
          return {membershipId:m.id,accountId,schoolId:m.schoolId,branchId:m.branchId,role:m.role,records:[]};
        }
        let row:Row;
        let publication:Row[]=[];
        try {
          if(dto.tableName==='assessmentContexts'&&dto.payload.status==='published') {
            const result=preparePublication(m,data,{...dto,localId},previous,now,randomUUID);
            row=result.row; publication=result.snapshots;
          } else {
            row=preparePreviewWrite(m,actor.id,data,{...dto,localId},previous,now);
            if(dto.tableName==='assessmentContexts') {
              row=row.status==='open'&&previous?.row.status==='draft'?{...row,frozenAssessment:freezeEditedAssessment(m,data,row,previous?.row,now)}:preserveOpeningFreeze(row,previous?.row);
            } else if(dto.tableName==='contextScores') assertFrozenScore(m,data,row);
          }
        }
        catch(error) { throw new ConflictException(error instanceof Error?error.message:"Preview validation failed."); }
        const version=(existing?.version??0)+1;
        const payload={...row,version,updatedAt:now,createdAt:previous?.row.createdAt??now};
        const recordData={version,updatedAt:BigInt(now),isDeleted:false,payload:payload as Prisma.InputJsonObject};
        const saved=existing?await tx.syncRecord.update({where:{id:existing.id},data:recordData}):
          await tx.syncRecord.create({data:{...recordData,accountId,tableName:dto.tableName,localId,deviceId:"finance-assessment-preview"}});
        if(publication.length) await tx.syncRecord.createMany({data:publication.map(snapshot=>({accountId,tableName:"contextReportSnapshots",localId:String(snapshot.id),deviceId:"finance-assessment-preview",version:1,updatedAt:BigInt(now),isDeleted:false,payload:{...snapshot,version:1,createdAt:now,updatedAt:now} as Prisma.InputJsonObject}))});
        const responseRow=this.financeAssessmentPreviewRow(saved);
        delete responseRow.frozenAssessment; delete responseRow.publishedByUserId;
        return { membershipId:m.id,accountId,schoolId:m.schoolId,branchId:m.branchId,role:m.role,
          records:[{tableName:dto.tableName,row:responseRow}] };
      },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
    } catch(error) {
      if ((error as {code?:string})?.code==="P2034" || (error as {code?:string})?.code==="P2002") throw new ConflictException("Concurrent write; refresh and reconcile before retrying.");
      throw error;
    }
  }

  // Dedicated prospectus preview stays isolated from legacy financial balances.
  private async financeRequirementsAccount(actor: AuthUser, dto: FinanceAssessmentPreviewScopeDto) {
    return this.financeAssessmentPreviewAccount(actor,dto);
  }

  private async financeRequirementsData(tx: Prisma.TransactionClient,m: Membership): Promise<FinanceData> {
    if(m.role!=="branch_admin") throw new ForbiddenException("Branch Admin required.");
    const stored=await tx.syncRecord.findMany({where:{accountId:m.accountId,tableName:{in:[...FINANCE_PREVIEW_TABLES,...FINANCE_RELATIONS]},AND:[{payload:{path:["schoolId"],equals:m.schoolId}},{payload:{path:["branchId"],equals:m.branchId}}]},take:20001});
    if(stored.length>20000) throw new ConflictException("Dedicated requirements preview exceeds branch limit.");
    const data:Record<string,Row[]>={};const seen=new Set<string>();
    for(const r of stored){const key=r.tableName+":"+r.localId;if(seen.has(key))throw new ConflictException("Duplicate stored identity.");seen.add(key);(data[r.tableName]??=[]).push(this.financeAssessmentPreviewRow(r));}
    return data;
  }

  async financeRequirementsPreviewRead(actor: AuthUser,dto: FinanceAssessmentPreviewScopeDto) {
    const accountId=await this.financeRequirementsAccount(actor,dto);
    return this.prisma.$transaction(async tx=>{
      const m=await this.financeAssessmentPreviewMembership(tx,actor,accountId,dto.membershipId,false);
      const data=await this.financeRequirementsData(tx,m);
      const records=financePreviewRows(m,actor.id,data);
      if(JSON.stringify(records).length>4000000)throw new ConflictException("Requirements preview exceeds response limit.");
      return {accountId,membershipId:m.id,schoolId:m.schoolId,branchId:m.branchId,role:m.role,records};
    },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
  }

  async financeRequirementsPreviewWrite(actor: AuthUser,dto: FinanceRequirementsPreviewWriteDto) {
    const accountId=await this.financeRequirementsAccount(actor,dto);
    try{return await this.prisma.$transaction(async tx=>{
      const m=await this.financeAssessmentPreviewMembership(tx,actor,accountId,dto.membershipId,true);
      const data=await this.financeRequirementsData(tx,m);const now=Date.now();
      if(dto.action==='delete'){
        let deletion:ReturnType<typeof planFinanceDeletion>;
        try{const fingerprint=createHash("sha256").update(JSON.stringify([dto.action,dto.payload])).digest("hex");deletion=planFinanceDeletion(m,actor.id,data,dto,fingerprint);}catch(error){throw new ConflictException(error instanceof Error?error.message:"Deletion failed.");}
        const merged:Record<string,readonly Row[]>={...data};
        for(const target of deletion.rows){
          const version=Number(target.row.version)+1;
          const row={...target.row,version,updatedAt:now,isDeleted:true,active:false};
          const result=await tx.syncRecord.updateMany({where:{accountId,tableName:target.tableName,localId:String(target.row.id),version:version-1,isDeleted:false},data:{version,updatedAt:BigInt(now),isDeleted:true,payload:row as Prisma.InputJsonObject}});
          if(result.count!==1)throw new ConflictException("Record changed; refresh and try again.");
          await appendFinanceAudit(tx, financeAuditData(actor,target.tableName,String(target.row.id),data[target.tableName as keyof typeof data]?.find(r=>r.id===target.row.id),row,"requirements", "server",version-1,version));
          merged[target.tableName]=(merged[target.tableName]??[]).map(r=>r.id===target.row.id?row:r);
        }
        return {accountId,membershipId:m.id,schoolId:m.schoolId,branchId:m.branchId,role:m.role,records:financePreviewRows(m,actor.id,merged),replayed:deletion.replayed};
      }
      let result:Awaited<ReturnType<typeof prepareFinanceMutation>>;
      try{const fingerprint=createHash("sha256").update(JSON.stringify([dto.action,dto.payload])).digest("hex");result=await prepareFinanceMutation(m,actor.id,data,dto,now,randomUUID,fingerprint);}catch(error){throw new ConflictException(error instanceof Error?error.message:"Invalid requirement mutation.");}
      if(Object.values(data).reduce((n,rows)=>n+rows.length,0)+result.rows.length>20000)throw new ConflictException("Requirements preview exceeds branch limit.");
      const merged:Record<string,readonly Row[]>={...data};for(const {tableName,row} of result.rows)merged[tableName]=[...(merged[tableName]??[]),row];
      const records=financePreviewRows(m,actor.id,merged);
      if(JSON.stringify(records).length>4000000)throw new ConflictException("Requirements preview exceeds response limit.");
      if(result.rows.length)await tx.syncRecord.createMany({data:result.rows.map(({tableName,row})=>({accountId,tableName,localId:String(row.id),deviceId:"finance-requirements-preview",version:1,updatedAt:BigInt(now),isDeleted:false,payload:row as Prisma.InputJsonObject}))});
      const audits=result.rows.map(({tableName,row})=>financeAuditData(actor,tableName,String(row.id),undefined,row,"requirements","server",undefined,1)).filter((row):row is NonNullable<typeof row>=>row!==null);
      if(audits.length)await tx.auditLog.createMany({data:audits});
      return {accountId,membershipId:m.id,schoolId:m.schoolId,branchId:m.branchId,role:m.role,records,replayed:result.replayed};
    },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});}catch(error){if(["P2034","P2002"].includes((error as {code?:string})?.code??""))throw new ConflictException("Concurrent requirement update; retry the same request after reconciliation.");throw error;}
  }

  /** Documents are a dedicated, bounded school-owned SyncRecord namespace.
   * The existing normal pull/push registries intentionally do not expose it. */
  private async verifiedDocumentScope(tx: Prisma.TransactionClient, actor: AuthUser, dto: DocumentScopeDto, write: boolean): Promise<DocumentScope> {
    const accountId=this.requireActorAccount(actor,dto.accountId);
    if(!accountId||dto.accountId!==accountId||!actor.id||!uid(dto.membershipId))throw new ForbiddenException("Documents are unavailable for this session.");
    const m=await tx.userMembership.findFirst({where:{id:dto.membershipId,accountId,userId:actor.id,active:true,status:"active",endedAt:null,suspendedAt:null,user:{active:true,accountId},account:{status:"active"}}});
    const role=normalizeRole(m?.role);
    if(!m||!m.schoolId||!m.branchId||(role!=="branch_admin"&&role!=="teacher")||(role==="teacher"&&!m.teacherId))throw new ForbiddenException("Documents are unavailable for this workspace.");
    const selectedActor:AuthUser={...actor,role,activeRole:role,activeMembershipId:m.id};
    if(write)await this.syncPolicy.assertCanPush(selectedActor,accountId);else await this.syncPolicy.assertCanPull(selectedActor,accountId);
    return {accountId,membershipId:m.id,schoolId:m.schoolId,branchId:m.branchId,role,teacherId:role==="teacher"?(m.teacherId??""):""};
  }

  private async documentRelations(tx:Prisma.TransactionClient,scope:DocumentScope,group:DocumentGroup,periodId?:string):Promise<Relations>{
    const where={accountId:scope.accountId,AND:[{payload:{path:["schoolId"],equals:scope.schoolId}},{payload:{path:["branchId"],equals:scope.branchId}}]};
    // Only fetch relations for the requested class and subject; no student data.
    const stored=await tx.syncRecord.findMany({where:{...where,OR:[
      {tableName:"classes",localId:group.classId},{tableName:"subjects",localId:group.subjectId},
      {tableName:"classSubjects",AND:[{payload:{path:["classId"],equals:group.classId}},{payload:{path:["subjectId"],equals:group.subjectId}}]},
      {tableName:"schoolBranchSettings"},...(periodId?[{tableName:"academicPeriods",localId:periodId}]:[])
    ]},take:2001});
    if(stored.length>2000)throw new ConflictException("Too many matching academic records.");
    const result:Relations={classes:[],subjects:[],classSubjects:[],academicPeriods:[],schoolBranchSettings:[]};
    const seen=new Set<string>();
    for(const r of stored){
      const key=r.tableName+":"+r.localId;
      if(seen.has(key))throw new ConflictException("Duplicate academic records.");
      seen.add(key);
      const rows=result[r.tableName as keyof Relations];
      if(rows)rows.push(this.financeAssessmentPreviewRow(r));
    }
    if(!canAccessGroup(scope,group,result))throw new ForbiddenException("You do not have access to this class subject.");
    return result;
  }

  private storedDocument(r:{localId:string|null;accountId:string;payload:unknown;version:number;updatedAt:bigint;isDeleted:boolean}):SchoolDocument{
    const row=this.financeAssessmentPreviewRow(r);
    const group=parseGroup(row);
    const fields=fieldsFor(group.kind,row);
    if(!uuid(row.id)||!uid(row.schoolId)||!uid(row.branchId)||typeof row.createdByUserId!=="string"||typeof row.createdByTeacherId!=="string"||typeof row.updatedByUserId!=="string"||typeof row.createdAt!=="number")throw new ConflictException("Stored document is invalid.");
    return {...group,...fields,...readDocumentAttribution(row),id:row.id,accountId:r.accountId,schoolId:row.schoolId,branchId:row.branchId,createdByUserId:row.createdByUserId,createdByTeacherId:row.createdByTeacherId,updatedByUserId:row.updatedByUserId,createdAt:row.createdAt,updatedAt:Number(r.updatedAt),version:r.version,isDeleted:r.isDeleted||row.isDeleted===true};
  }

  /** Resolve only identities already present on authorised school documents.
   * Store snapshots on subsequent writes, including after a staff account ends.
   * Never expose email, telephone or other account details. */
  private async documentAuthorNames(tx:Prisma.TransactionClient,accountId:string,records:SchoolDocument[],actorId?:string){
    const ids=new Set<string>();
    if(actorId)ids.add(actorId);
    for(const record of records){
      if(!record.createdByName&&record.createdByUserId)ids.add(record.createdByUserId);
      if(!record.updatedByName&&record.updatedByUserId)ids.add(record.updatedByUserId);
    }
    const rows=ids.size?await tx.appUser.findMany({where:{accountId,id:{in:[...ids]}},select:{id:true,fullName:true}}):[];
    return new Map(rows.map(row=>[row.id,documentAuthorName(row.fullName)]));
  }
  private attributedDocument(record:SchoolDocument,names:Map<string,string>):SchoolDocument{
    const createdByName=documentAuthorName(record.createdByName)||names.get(record.createdByUserId)||"";
    const updatedByName=documentAuthorName(record.updatedByName)||names.get(record.updatedByUserId)||"";
    return {...record,...(createdByName?{createdByName}:{}),...(updatedByName?{updatedByName}:{}),attributionVersion:DOCUMENT_ATTRIBUTION_VERSION};
  }

  async documentsFormat(actor:AuthUser,dto:DocumentScopeDto){
    const identity=await this.prisma.$transaction(tx=>this.verifiedDocumentScope(tx,actor,dto,true));
    return {identity,formatVersion:RICH_FORMAT_VERSION,questionFormatVersion:QUESTION_FORMAT_VERSION,examFormatVersion:EXAM_FORMAT_VERSION,lessonFormatVersion:LESSON_FORMAT_VERSION,materialFormatVersion:MATERIAL_FORMAT_VERSION};
  }

  async documentsRead(actor:AuthUser,dto:DocumentReadDto){
    let group:DocumentGroup;
    const known=new Map<string,number>();
    try{
      group=parseGroup(dto.group);
      if(dto.afterId!==undefined&&!uuid(dto.afterId))throw Error("Invalid document cursor.");
      if(dto.knownVersions!==undefined){
        const entries=Object.entries(dto.knownVersions);
        if(entries.length>1000)throw Error("Too many cached document versions.");
        for(const [id,version] of entries){
          if(!uuid(id)||typeof version!=="number"||!Number.isSafeInteger(version)||version<1)throw Error("Invalid cached document version.");
          known.set(id,version);
        }
      }
    }catch(error){throw new BadRequestException(error instanceof Error?error.message:"Invalid group.");}
    return this.prisma.$transaction(async tx=>{
      const identity=await this.verifiedDocumentScope(tx,actor,dto,false);
      await this.documentRelations(tx,identity,group);
      const where:Prisma.SyncRecordWhereInput={accountId:identity.accountId,tableName:DOCUMENT_TABLE,deviceId:"school-documents-v1",isDeleted:false,localId:{not:null,...(dto.afterId?{gt:dto.afterId}:{})},AND:[
        {payload:{path:["schoolId"],equals:identity.schoolId}},{payload:{path:["branchId"],equals:identity.branchId}},
        {payload:{path:["classId"],equals:group.classId}},{payload:{path:["subjectId"],equals:group.subjectId}},{payload:{path:["kind"],equals:group.kind}}
      ]};
      // On repeated visits, fetch only small indexed identities/versions from
      // Supabase first; do not transfer the unchanged image/document payloads.
      const metadata=await tx.syncRecord.findMany({where,select:{localId:true,version:true},orderBy:{localId:"asc"},take:DOCUMENT_PAGE_SIZE+1});
      const page=metadata.slice(0,DOCUMENT_PAGE_SIZE);
      const unchangedIds=page.filter(r=>r.localId&&known.get(r.localId)===r.version).map(r=>r.localId!);
      const unchanged=new Set(unchangedIds);
      const changedIds=page.flatMap(r=>r.localId&&!unchanged.has(r.localId)?[r.localId]:[]);
      const stored=changedIds.length?await tx.syncRecord.findMany({where:{AND:[where,{localId:{in:changedIds}}]},orderBy:{localId:"asc"}}):[];
      const loaded=stored.map(r=>this.storedDocument(r)).filter(r=>!r.isDeleted);
      const names=await this.documentAuthorNames(tx,identity.accountId,loaded);
      const records=loaded.map(record=>this.attributedDocument(record,names));
      return {identity,group,records,unchangedIds,nextCursor:metadata.length>DOCUMENT_PAGE_SIZE?metadata[DOCUMENT_PAGE_SIZE-1].localId:null};
    },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
  }

  /** A file can only be uploaded/downloaded for the current stored material,
   * with its exact current attachment identity and current class-subject access. */
  private async documentFileAccess(actor:AuthUser,dto:DocumentFileDto,write:boolean){
    if(!uuid(dto.documentId)||!uuid(dto.attachmentId))throw new BadRequestException("Invalid resource file.");
    return this.prisma.$transaction(async tx=>{
      const identity=await this.verifiedDocumentScope(tx,actor,dto,write);
      const rows=await tx.syncRecord.findMany({where:{accountId:identity.accountId,tableName:DOCUMENT_TABLE,deviceId:"school-documents-v1",localId:dto.documentId,isDeleted:false},take:2});
      if(rows.length!==1)throw new NotFoundException("Resource is unavailable.");
      const record=this.storedDocument(rows[0]);
      if(record.isDeleted||!sameTenant(record,identity)||record.kind!=="material")throw new NotFoundException("Resource is unavailable.");
      await this.documentRelations(tx,identity,record);
      const attachment=record.materialInfo?.attachment;
      if(!attachment||attachment.id!==dto.attachmentId)throw new NotFoundException("Resource file has changed.");
      return {identity,record,attachment};
    });
  }
  async documentsFileUpload(actor:AuthUser,dto:DocumentFileDto,file:MaterialUploadFile){
    const access=await this.documentFileAccess(actor,dto,true);
    await uploadMaterialBytes(access.record,access.attachment,file);
    // The document might be deleted/replaced during the network transfer.
    // Recheck authority and the exact attachment before acknowledging.
    try{
      const current=await this.documentFileAccess(actor,dto,true);
      if(!sameMaterialFile(current.attachment,access.attachment))throw new ConflictException("Resource file has changed.");
    }catch(error){
      // A concurrent remove/replace may have completed before the upload.
      // Do not remove on loss of permission alone: the next teacher may need it.
      try{
        const rows=await this.prisma.syncRecord.findMany({where:{accountId:access.identity.accountId,tableName:DOCUMENT_TABLE,deviceId:"school-documents-v1",localId:access.record.id,isDeleted:false},take:2});
        if(rows.length===0||rows.length===1&&!sameMaterialFile(this.storedDocument(rows[0]).materialInfo?.attachment,access.attachment))await removeMaterialBytes(access.record,access.attachment).catch(()=>{});
      }catch{/* inaccessible obsolete object can be cleaned by storage administration */}
      throw error;
    }
    return {identity:access.identity,documentId:access.record.id,attachment:access.attachment};
  }
  async documentsFileDownload(actor:AuthUser,dto:DocumentFileDto){
    const access=await this.documentFileAccess(actor,dto,false);
    const url=await materialDownloadUrl(access.record,access.attachment);
    return {identity:access.identity,documentId:access.record.id,attachment:access.attachment,url};
  }

  async documentsWrite(actor:AuthUser,dto:DocumentWriteDto){
    let command:DocumentCommand;
    try{command=parseCommand(dto.command);}catch(error){throw new BadRequestException(error instanceof Error?error.message:"Invalid document action.");}
    try{const result=await this.prisma.$transaction(async tx=>{
      const identity=await this.verifiedDocumentScope(tx,actor,dto,true);
      const relations=await this.documentRelations(tx,identity,command.group,command.fields.academicPeriodId);
      const matches=await tx.syncRecord.findMany({where:{accountId:identity.accountId,tableName:DOCUMENT_TABLE,localId:command.id},take:2});
      if(matches.length>1)throw new ConflictException("Duplicate document identity.");
      const existing=matches[0];
      const previous=existing?this.storedDocument(existing):undefined;
      if(previous&&(!sameTenant(previous,identity)||!sameGroup(previous,command.group)))throw new ForbiddenException("Document outside this workspace.");
      const fingerprint=createHash("sha256").update(JSON.stringify([actor.id,command])).digest("hex");
      const metadata=existing?.payload as Record<string,unknown>|undefined;
      // Safe replay after a lost response; never apply the same mutation twice.
      if(previous&&metadata?.lastMutationId===command.mutationId){
        if(metadata.lastMutationFingerprint!==fingerprint)throw new ConflictException("Document action already used.");
        const names=await this.documentAuthorNames(tx,identity.accountId,[previous]);
        return {identity,record:this.attributedDocument(previous,names),removed:undefined as MaterialAttachment|undefined};
      }
      if(!previous&&command.operation==="save"&&!canCreateDocument(identity,command.group,relations))throw new ForbiddenException("Choose an available class subject for a new document.");
      if(command.operation==="save"&&(!previous||previous.academicPeriodId!==command.fields.academicPeriodId)&&!validPeriod(identity,command.fields.academicPeriodId,relations))throw new BadRequestException("Choose an academic period belonging to this branch.");
      let record:SchoolDocument;
      const names=await this.documentAuthorNames(tx,identity.accountId,previous?[previous]:[],actor.id);
      const attributed=previous?this.attributedDocument(previous,names):undefined;
      try{record=prepareDocument(identity,actor.id,command,attributed,Date.now(),names.get(actor.id)??"");}catch(error){throw new ConflictException(error instanceof Error?error.message:"Document changed.");}
      const data={version:record.version,updatedAt:BigInt(record.updatedAt),isDeleted:record.isDeleted,payload:{...record,lastMutationId:command.mutationId,lastMutationFingerprint:fingerprint} as Prisma.InputJsonObject};
      if(existing){
        const saved=await tx.syncRecord.updateMany({where:{id:existing.id,version:command.expectedVersion,isDeleted:false},data});
        if(saved.count!==1)throw new ConflictException("This document changed elsewhere.");
      }else await tx.syncRecord.create({data:{...data,accountId:identity.accountId,tableName:DOCUMENT_TABLE,localId:record.id,deviceId:"school-documents-v1"}});
      const oldFile=previous?.materialInfo?.attachment;
      const removed=oldFile&&(record.isDeleted||!sameMaterialFile(oldFile,record.materialInfo?.attachment))?oldFile:undefined;
      return {identity,record,removed};
    },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
    // Storage I/O occurs after the database transaction. Deleted/superseded
    // descriptors are immediately inaccessible; failed physical cleanup is best effort.
    if(result.removed)await removeMaterialBytes(result.record,result.removed).catch(()=>{});
    return {identity:result.identity,record:result.record};
    }catch(error){
      if(["P2034","P2002"].includes((error as {code?:string})?.code??""))throw new ConflictException("This document changed elsewhere.");
      throw error;
    }
  }

  async push(actor: AuthUser, dto: PushSyncDto) {
    const results: SyncResult[] = [];
    const changedTables = new Set<string>();
    const accountId = this.requireActorAccount(actor, dto.accountId);

    if (!accountId) {
      return {
        ok: false,
        results: [],
        serverTime: Date.now(),
        error: "Account session is missing. Please log out and sign in again.",
      };
    }

    await this.ensureAccount(accountId, actor);
    await this.syncPolicy.assertCanPush(actor, accountId);
    const enforceFeatureWrites = featureWriteEnforced();
    // Only load a feature snapshot when a mapped write is encountered. Share
    // the lookup within this request, never across accounts or requests.
    let featureSnapshot: Promise<{accountId:string;status:unknown;validUntil?:Date|null;graceEndsAt?:Date|null;featureFlags:unknown} | null> | undefined;
    const started = Date.now();
    let initial = true;
    const readScope = process.env.SYNC_BATCH_SCOPE_REUSE === "off"
      ? () => this.actorTenantScope(actor)
      : createBatchScopeReader(() => {
          const reuse = initial && Date.now() - started < 1000;
          initial = false;
          return this.actorTenantScope(actor, reuse);
        });
    for (const record of dto.records || []) {
      try {
        const tableName = this.cleanTableName(record.tableName);

        if (!tableName) throw new BadRequestException("Missing table name.");

        if (BLOCKED_PUSH_TABLES.has(tableName) || !LOCAL_FIRST_TABLES.has(tableName)) {
          throw new ForbiddenException(`${tableName} is not allowed to be pushed from the browser.`);
        }

        const localId = this.requireLocalId(
          record.localId,
          tableName,
        );

        const normalizedRecord: NormalizedSyncPushRecord = {
          ...record,
          tableName,
          accountId,
          localId,
          cloudId: this.cleanString(record.cloudId),
          deviceId: this.cleanString(record.deviceId || dto.deviceId),
          version: Number(record.version || 1),
          updatedAt: Number(record.updatedAt || Date.now()),
          isDeleted: Boolean(record.isDeleted),
          payload: this.sanitizePayload(record.payload || {}, tableName),
        };

        // Client evidence is retained in the private audit only, never in the shared record payload.
        if (isFinanceAuditTable(tableName) || peopleAuditModule(tableName)) {
          const clientEvidence=normalizedRecord.payload.auditClient;
          normalizedRecord.auditClient = clientEvidence?.version===record.version && clientEvidence?.updatedAt===record.updatedAt ? clientEvidence : undefined;
          normalizedRecord.auditDeviceTime = record.updatedAt;
          delete normalizedRecord.payload.auditClient;
        }
        await this.validateIncomingSyncRecord(
          actor,
          normalizedRecord,
          accountId,
          readScope,
        );

        if (enforceFeatureWrites) {
          const feature = featureForSyncWrite(tableName, Boolean(normalizedRecord.isDeleted));
          if (feature) {
            featureSnapshot ??= this.prisma.accountEntitlement.findUnique({
              where: { accountId },
              select: { accountId: true, status: true, validUntil: true, graceEndsAt: true, featureFlags: true },
            });
            if (!permitsFeatureWrite(await featureSnapshot, accountId, feature)) {
              throw new ForbiddenException(`The ${feature} feature is not available for this account. Local changes require review before synchronization.`);
            }
          }
        }
        const financeResult = isFinanceAuditTable(tableName) && (tableName!=="schoolCurrencySettings" || Boolean(normalizedRecord.payload?.branchId)) ? await persistFinancePush(this.prisma, actor, {...normalizedRecord, accountId}) : null;
        const saved = financeResult ? financeResult.conflicted ? {
          ...financeResult.record, conflictId: (await this.recordConflict({existing:financeResult.record,incoming:normalizedRecord,reason:"finance_version_conflict"}))?.id,
        } : financeResult.record : await this.upsertRecord(actor, normalizedRecord);
        // The stale-write branch returns the EXISTING server row, even when
        // recording the conflict fails. Never acknowledge this as a write.
        if ("conflictId" in saved) {
          results.push({ ok: false, tableName, localId: normalizedRecord.localId,
            cloudId: saved.id, version: saved.version, updatedAt: Number(saved.updatedAt),
            conflictId: saved.conflictId, error: "Newer server record. Review this sync conflict." });
          continue;
        }

        results.push({
          tableName,
          localId: normalizedRecord.localId,
          cloudId: saved.id,
          version: saved.version,
          updatedAt: Number(saved.updatedAt),
          ok: true,
          ...(tableName === "students" && !saved.isDeleted
            ? { admissionNumber: String((saved.payload as any)?.admissionNumber || "") || undefined, admissionNumberConfirmed: Boolean((saved.payload as any)?.admissionNumberConfirmed) }
            : {}),
        });

        if (!financeResult?.replayed) changedTables.add(tableName);
      } catch (error: any) {
        results.push({
          tableName: record.tableName,
          localId: this.cleanString(record.localId) || "",
          cloudId: this.cleanString(record.cloudId) || undefined,
          version: Number(record.version || 1),
          updatedAt: Number(record.updatedAt || Date.now()),
          ok: false,
          error: this.safeSyncError(error),
        });
      }
    }

    if (changedTables.size > 0) {
      await this.touchDevice({
        accountId, userId: actor.id,
        deviceId: dto.deviceId,
        lastPushAt: new Date(),
      });
      this.realtime.emitAccountDataChanged({
        accountId,
        changedTables: [...changedTables],
        sourceDeviceId: dto.deviceId,
        metadata: {
          action: "sync-push",
          successfulRecords: results.filter((item) => item.ok).length,
        },
      });
    }

    return { ok: results.every((item) => item.ok), results, serverTime: Date.now() };
  }

  /**
   * Role- and membership-authorized incremental pull.
   *
   * A caller cannot upgrade itself by choosing another role or a table name.
   * The active JWT user must own the selected, active membership. Scope and
   * profile IDs are taken from that membership, not trusted from the request.
   *
   * Legacy clients that omit membershipId work ONLY if exactly one active
   * membership exists. Multi-role clients must send membershipId explicitly.
   *
   * Probe only for changes after the device checkpoint. A negative probe
   * avoids downloading a candidate set into the API. A positive probe still
   * requires the existing relationship, membership and row checks.
   */
  async pull(actor: AuthUser, dto: PullSyncDto, checkOnly = false) {
    const accountId = this.requireActorAccount(actor, dto.accountId);
    await this.ensureAccount(accountId, actor);
    await this.syncPolicy.assertCanPull(actor, accountId);

    if (!this.cleanString(actor.id)) {
      throw new ForbiddenException("The authenticated user identity is missing.");
    }

    const membershipId = this.cleanId(dto.membershipId);
    const memberships = requestMemberships(actor, accountId, actor.id)?.filter(row => !membershipId || row.id === membershipId)
        ?? await this.prisma.userMembership.findMany({
      where: {
        accountId,
        userId: actor.id, endedAt: null, suspendedAt: null,
        active: true,
        status: "active",
        ...(membershipId ? { id: membershipId } : {}),
      },
      orderBy: { createdAt: "asc" },
      take: membershipId ? 1 : 2,
    });

    if (!memberships.length) {
      throw new ForbiddenException(
        "The selected synchronization membership is unavailable or inactive.",
      );
    }
    if (!membershipId && memberships.length !== 1) {
      throw new ForbiddenException(
        "Select an active workspace membership before synchronization.",
      );
    }

    const membership = memberships[0];
    const membershipRole = this.normalizeWorkspaceRole(membership.role);
    const requestedRole = dto.role
      ? this.normalizeWorkspaceRole(dto.role)
      : membershipRole;
    // Historical school-admin memberships may store role="admin".
    // Using school_admin in that case is equivalent or narrower; other role
    // substitutions are forbidden.
    if (
      requestedRole !== membershipRole &&
      !(membershipRole === "admin" && requestedRole === "school_admin")
    ) {
      throw new ForbiddenException("The selected role does not match the membership.");
    }
    const role = requestedRole;

    const accountWide = ["developer", "platform_team", "super_admin"].includes(role);
    const schoolId = this.cleanId(membership.schoolId);
    const branchId = this.cleanId(membership.branchId);
    const teacherId = this.cleanId(membership.teacherId);
    const studentId = this.cleanId(membership.studentId);
    const parentId = this.cleanId(membership.parentId);

    // A school/branch/profile-limited membership MUST carry its own stored
    // scope. Never borrow another membership's scope or a client-supplied ID.
    if (!accountWide && !schoolId) {
      throw new ForbiddenException("The selected membership has no school scope.");
    }
    if (["branch_admin", "accountant", "teacher", "student", "parent"].includes(role) && !branchId) {
      throw new ForbiddenException("The selected membership has no branch scope.");
    }
    if (role === "teacher" && !teacherId) {
      throw new ForbiddenException("The teacher profile is not linked to this membership.");
    }
    if (role === "student" && !studentId) {
      throw new ForbiddenException("The student profile is not linked to this membership.");
    }
    if (role === "parent" && !parentId) {
      throw new ForbiddenException("The parent profile is not linked to this membership.");
    }

    for (const field of ["schoolId", "branchId", "teacherId", "studentId", "parentId"] as const) {
      const requested = this.cleanId(dto[field]);
      const assigned = this.cleanId(membership[field]);
      // Account-wide members may use school/branch UI selectors without
      // reducing their authorization. School admins may likewise select a
      // branch within their school; this pull always uses their stored scope.
      if (
        requested && !accountWide &&
        !(field === "branchId" && ["admin", "school_admin"].includes(role) && !assigned) &&
        requested !== assigned
      ) {
        throw new ForbiddenException(
          `The requested ${field} is outside this selected membership.`,
        );
      }
    }

    const roleTables = this.workspaceBootstrapTables(role).sort();
    const allowedTables = new Set(roleTables);
    const requestedTables = Array.isArray(dto.tableNames)
      ? dto.tableNames.map((table) => this.cleanString(table))
      : [];
    if (requestedTables.some((table) => !table || !allowedTables.has(table))) {
      throw new ForbiddenException(
        "A requested synchronization table is not allowed for this membership.",
      );
    }
    const tables = requestedTables.length
      ? [...new Set(requestedTables as string[])].sort()
      : roleTables;
    const pageLimit = Number(dto.limit ?? DEFAULT_SYNC_PULL_LIMIT);
    if (!Number.isInteger(pageLimit) || pageLimit < 1 || pageLimit > MAX_SYNC_PULL_LIMIT) {
      throw new BadRequestException(
        `Synchronization limit must be between 1 and ${MAX_SYNC_PULL_LIMIT}.`,
      );
    }

    const cursor = this.resolvePullCursor(dto);
    const since = cursor ? 0 : Number(dto.since ?? 0);
    if (!Number.isSafeInteger(since) || since < 0) {
      throw new BadRequestException("Invalid synchronization since timestamp.");
    }

    let page: any[];
    let hasMore: boolean;
    const readScope: WorkspaceReadScope = {
      role, schoolId, branchId, teacherId, studentId, parentId,
    };

    // Use the identical role, table set, compound cursor and tombstones.
    // A probe cannot return records, write device metadata or move a cursor.
    if (accountWide && checkOnly) {
      const candidate = await this.prisma.syncRecord.findFirst({
        where: {
          accountId, tableName: { in: tables },
          ...(cursor ? { OR: [
            { updatedAt: { gt: BigInt(cursor.updatedAt) } },
            { updatedAt: BigInt(cursor.updatedAt), id: { gt: cursor.id } },
          ] } : since > 0 ? { updatedAt: { gt: BigInt(since) } } : {}),
        },
        select: { id: true },
      });
      return { changed: !!candidate, membershipId: membership.id, accountId };
    }
    if (accountWide) {
      // Owner/platform memberships do not need relationship filtering. Keep
      // their incremental pull on indexed, bounded Prisma queries instead of
      // loading the account's complete record collection for every page.
      const fetched = await this.prisma.syncRecord.findMany({
        where: {
          accountId,
          tableName: { in: tables },
          ...(cursor
            ? {
                OR: [
                  { updatedAt: { gt: BigInt(cursor.updatedAt) } },
                  {
                    AND: [
                      { updatedAt: BigInt(cursor.updatedAt) },
                      { id: { gt: cursor.id } },
                    ],
                  },
                ],
              }
            : since > 0
              ? { updatedAt: { gt: BigInt(since) } }
              : {}),
        },
        orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
        take: pageLimit + 1,
      });
      hasMore = fetched.length > pageLimit;
      page = fetched.slice(0, pageLimit);
    } else {
      // The indexed probe checks ONLY whether a requested row could qualify.
      // It never returns data to a client and never advances a checkpoint.
      // Keep deleted rows and the ID tie-breaker for same-millisecond writes.
      const changed = await this.prisma.syncRecord.findFirst({
        where: {
          accountId,
          tableName: { in: tables },
          ...(cursor ? { OR: [
            { updatedAt: { gt: BigInt(cursor.updatedAt) } },
            { updatedAt: BigInt(cursor.updatedAt), id: { gt: cursor.id } },
          ] } : { updatedAt: { gt: BigInt(since) } }),
        },
        select: { id: true },
      });
      // A changed row in another class or branch can keep the probe positive.
      // Filter bounded batches and load only the dependencies of that scope.
      // Keep the private scan position separate from the client checkpoint.
      const eligible = changed ? await this.prisma.$transaction(
        (tx) => this.scopedPullPage(tx, accountId, roleTables, tables, readScope, cursor, since, pageLimit),
        { isolationLevel: "RepeatableRead", timeout: 15000 },
      ) : [];
      hasMore = eligible.length > pageLimit;
      page = eligible.slice(0, pageLimit);
    }
    if (checkOnly) return { changed: page.length > 0, membershipId: membership.id, accountId };
    const lastRecord = page.length ? page[page.length - 1] : null;
    const nextCursor: SyncPullCursor | null = lastRecord
      ? { updatedAt: Number(lastRecord.updatedAt), id: lastRecord.id }
      : cursor;

    const records: any[] = [];
    const quarantineRecords: any[] = [];
    // Reuse the actor's tenant scope for this page, exactly as paginated
    // workspace bootstrap does. Individual record integrity checks remain.
    const pageScope = await this.actorTenantScope(actor, true);
    for (const record of page) {
      const integrity = await this.validateStoredPullRecord(
        actor, record, accountId, pageScope,
      );
      // Invalid UUIDs must be quarantined rather than throwing and blocking
      // every later record. No unverified row is returned outside the scope.
      if (integrity.ok) {
        records.push(this.toBootstrapPullRecord(record, readScope));
      } else {
        quarantineRecords.push(this.toQuarantinePullRecord(
          record, integrity.reason || "INVALID_PULL_RECORD", readScope,
        ));
      }
    }

    const latestScope = await this.actorTenantScope(actor);
    const sameIds = (a: Set<string>, b: Set<string>) =>
      a.size === b.size && [...a].every(id => b.has(id));
    if (latestScope.accountId !== pageScope.accountId ||
        latestScope.accountWide !== pageScope.accountWide ||
        !sameIds(latestScope.schoolIds, pageScope.schoolIds) ||
        !sameIds(latestScope.branchIds, pageScope.branchIds)) {
      throw new ForbiddenException("Workspace membership changed during synchronization. Select your role again.");
    }
    // Detect a revocation that happens while the page is being assembled.
    const stillActive = await this.prisma.userMembership.findFirst({
      where: {
        id: membership.id,
        accountId,
        userId: actor.id,
        active: true,
        status: "active",
        updatedAt: membership.updatedAt, endedAt: null, suspendedAt: null,
      },
      select: { id: true },
    });
    if (!stillActive) {
      throw new ForbiddenException(
        "Workspace membership changed during synchronization. Select your role again.",
      );
    }


    if (records.length) await this.touchDevice({
      accountId,
      userId: actor.id,
      deviceId: dto.deviceId,
      lastPullAt: new Date(),
    });

    return {
      records,
      quarantineRecords,
      membershipId: membership.id,
      role,
      accountId,
      serverTime: Date.now(),
      hasMore,
      nextCursor,
      pageSize: page.length,
      validPageSize: records.length,
      quarantinedPageSize: quarantineRecords.length,
      requestedLimit: pageLimit,
    };
  }


  /**
   * Phase 21 priority workspace bootstrap.
   *
   * This endpoint is intentionally separate from the ordinary incremental pull:
   * - the authenticated JWT account remains authoritative;
   * - one active membership selects the permitted workspace;
   * - only role-essential tables are returned;
   * - records are tenant-scoped and integrity-validated;
   * - the client can apply the complete bundle in one Dexie transaction before
   *   opening the selected portal.
   */
  async workspaceBootstrap(
    actor: AuthUser,
    dto: WorkspaceBootstrapDto,
  ) {
    // Strict opt-in: older frontend builds receive the original full bundle.
    if (dto.pageSize !== undefined || Boolean(dto.cursor) || dto.manifestOnly || dto.recordIds || dto.classId || dto.classSubjectId) {
      return this.workspaceBootstrapPaged(actor, dto);
    }

    const accountId =
      this.requireActorAccount(
        actor,
        dto.accountId,
      );

    await this.ensureAccount(
      accountId, actor,
    );

    await this.syncPolicy.assertCanWorkspaceBootstrap(
      actor,
      accountId,
    );

    const membership =
      await this.resolveWorkspaceMembership(
        actor,
        dto,
      );

    const role =
      this.normalizeWorkspaceRole(
        dto.role ||
          membership.role ||
          actor.role,
      );

    const schoolId =
      this.cleanId(
        dto.schoolId ??
          membership.schoolId,
      );

    const branchId =
      this.cleanId(
        dto.branchId ??
          membership.branchId,
      );

    const teacherId =
      this.cleanId(
        dto.teacherId ??
          membership.teacherId,
      );

    const studentId =
      this.cleanId(
        dto.studentId ??
          membership.studentId,
      );

    const parentId =
      this.cleanId(
        dto.parentId ??
          membership.parentId,
      );

    await this.assertWorkspaceScope({
      actor,
      role,
      schoolId,
      branchId,
      teacherId,
      studentId,
      parentId,
    });

    const roleTables = this.workspaceBootstrapTables(role);
    const tables = this.workspaceBootstrapTables(role, dto.tableNames);
    const selectedTables = new Set(tables);

    // Teacher/parent relationships must be derived from the FULL role dataset.
    // Fetching only a requested subset (for example, teachers) loses the
    // classSubjects/classTeachers links needed to authorize those profiles.
    const fetched = await this.prisma.syncRecord.findMany({
      where: {
        accountId,
        tableName: { in: roleTables },
      },
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    });

    const readScope: WorkspaceReadScope = {
      role, schoolId, branchId, teacherId, studentId, parentId,
    };
    const scoped = this.filterWorkspaceBootstrapRecords(fetched, readScope)
      .filter((record) => selectedTables.has(record.tableName));

    const records: any[] = [];
    const quarantineRecords: any[] = [];
    const changedTables =
      new Set<string>();

    const tableCounts: Record<string, number> = {};

    const pageScope = await this.actorTenantScope(actor, true);
    for (const record of scoped) {
      const integrity =
        await this.validateStoredPullRecord(
          actor,
          record,
          accountId,
          pageScope,
        );

      if (integrity.ok) {
        records.push(this.toBootstrapPullRecord(record, readScope));
        changedTables.add(record.tableName);
        tableCounts[record.tableName] =
          (tableCounts[record.tableName] || 0) + 1;
      } else {
        quarantineRecords.push(this.toQuarantinePullRecord(
          record, integrity.reason || "INVALID_BOOTSTRAP_RECORD", readScope,
        ));
      }
    }

    const workspace =
      this.buildWorkspaceSummary(
        records,
        {
          role,
          schoolId,
          branchId,
          teacherId,
          studentId,
          parentId,
        },
      );

    const platformCache =
      await this.lightweightWorkspacePlatformCache(
        actor,
        accountId,
      );

    const bootstrapRevision =
      this.buildWorkspaceBootstrapRevision({
        accountId,
        membershipId:
          membership.id,
        role,
        schoolId,
        branchId,
        records,
        platformRecords:
          platformCache.records,
      });

    // Recheck the selected grant at delivery even on the legacy bootstrap.
    const finalGrant = await this.resolveWorkspaceMembership(actor, { ...dto, membershipId: membership.id });
    if (+finalGrant.updatedAt !== +membership.updatedAt) {
      throw new ForbiddenException("Workspace membership changed during download. Select your role again.");
    }
    if (records.length) await this.touchDevice({
      accountId,
      userId: actor.id,
      deviceId: dto.deviceId,
      lastPullAt: new Date(),
      lastSeenAt: new Date(),
    });

    return {
      ok: true,
      accountId,
      membershipId:
        membership.id,
      role,
      schoolId,
      branchId,
      teacherId,
      studentId,
      parentId,
      workspace,

      // Explicit fields for the first-entry appearance handoff. Keep workspace
      // for backward compatibility with existing clients.
      school: workspace.school,
      branch: workspace.branch,
      schoolBranchSettings:
        workspace.settings,
      requiredTables: tables,
      completed: true,

      records,
      cacheRecords:
        platformCache.records,
      quarantineRecords,
      changedTables:
        [...changedTables],

      // The frontend stores these values in the scoped readiness marker.
      // An old or partial marker is never accepted as a complete workspace.
      bootstrapSchemaVersion:
        WORKSPACE_BOOTSTRAP_SCHEMA_VERSION,
      includedTables:
        tables,
      tablesWithRecords:
        Object.keys(tableCounts),

      bootstrapRevision,
      revision: bootstrapRevision,
      serverTime:
        Date.now(),
      recordCount:
        records.length,
      totalRecords:
        records.length + platformCache.records.length,
      tableCounts,
      quarantinedCount:
        quarantineRecords.length,
      truncated: false,
    };
  }

  /**
   * Paginated, role-authorized workspace-bootstrap response.
   *
   * COMPATIBILITY: activated only by pageSize/cursor. Legacy requests still
   * receive the unchanged one-response bundle from workspaceBootstrap().
   *
   * The current data model keeps relationship-based roles in JSON SyncRecords.
   * To avoid incorrect parent/media access, this first implementation builds
   * the complete authorized candidate set and then pages its result. Thus it
   * saves NETWORK bandwidth and lets the client commit incrementally, but it
   * is not database-side streaming. Replace with indexed, snapshot-consistent
   * SQL/Prisma paging when those relationships are available as indexed data.
   *
   * A cursor is bound to account, membership, selected profiles, selected
   * tables, page size, and a SHA-256 revision of the ordered scoped dataset.
   * When that dataset changes, the caller MUST restart the page traversal.
   */
  private async workspaceBootstrapPaged(
    actor: AuthUser,
    dto: WorkspaceBootstrapDto,
  ) {
    const accountId = this.requireActorAccount(actor, dto.accountId);
    await this.ensureAccount(accountId, actor);
    await this.syncPolicy.assertCanWorkspaceBootstrap(actor, accountId);

    const membership = await this.resolveWorkspaceMembership(actor, dto);
    const role = this.normalizeWorkspaceRole(membership.role);
    const schoolId = this.cleanId(dto.schoolId ?? membership.schoolId);
    const branchId = this.cleanId(dto.branchId ?? membership.branchId);
    const teacherId = this.cleanId(dto.teacherId ?? membership.teacherId);
    const studentId = this.cleanId(dto.studentId ?? membership.studentId);
    const parentId = this.cleanId(dto.parentId ?? membership.parentId);

    await this.assertWorkspaceScope({
      actor, role, schoolId, branchId, teacherId, studentId, parentId,
    });

    const roleTables = this.workspaceBootstrapTables(role).sort();
    const allowed = new Set(roleTables);
    const requested = Array.isArray(dto.tableNames)
      ? dto.tableNames.map((table) => this.cleanTableName(table))
      : [];

    // Do not silently fall back to ALL tables after an invalid narrow request.
    if (requested.some((table) => !table || !allowed.has(table))) {
      throw new ForbiddenException(
        "A requested workspace table is not allowed for this membership.",
      );
    }

    const tables = requested.length
      ? [...new Set(requested as string[])].sort()
      : roleTables;
    const selected = new Set(tables);
    const progressive = dto.manifestOnly === true || Array.isArray(dto.recordIds);
    const focusClass = this.cleanId(dto.classId);
    const focusSubject = this.cleanId(dto.classSubjectId);
    if ((dto.classId && !focusClass) || (dto.classSubjectId && (!focusSubject || !focusClass)) ||
        ((focusClass || focusSubject) && !progressive) ||
        (progressive && (!requested.length || (dto.manifestOnly && dto.recordIds) ||
          (dto.recordIds && (!dto.snapshotRevision || !dto.recordIds.length || dto.cursor))))) {
      throw new BadRequestException("Invalid progressive workspace request.");
    }

    const pageSize = Number(dto.pageSize ?? 150);
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 500) {
      throw new BadRequestException("pageSize must be between 1 and 500.");
    }

    // School identity tables are tenant-scoped shared definitions for every
    // role that is authorized to request them. They do not depend on class,
    // student, parent, report or media relationships. Avoid scanning the
    // entire school on the critical first-entry path. Narrower requests
    // retain the relationships needed by the role and workspace summary.
    const identityOnly = tables.every(table =>
      ["schools", "branches", "schoolBranchSettings"].includes(table),
    );
    let candidateTables = identityOnly
      ? roleTables.filter(table => ["schools", "branches", "schoolBranchSettings", "academicPeriods"].includes(table))
      : this.scopedCandidateTables(role, roleTables, tables, true);
    if (progressive && tables.includes("mediaAssets")) {
      candidateTables = [...new Set([...this.scopedCandidateTables(role,roleTables,tables.filter(t=>t!=="mediaAssets"),true),"mediaAssets"])];
    }
    if (focusClass) {
      const dependencies = ["classes","classSubjects","students","studentEnrollments","studentParents","reportCards","studentFeeInvoices","studentRequirements","announcements"];
      candidateTables = [...new Set([...candidateTables, ...dependencies.filter(t => allowed.has(t))])];
    }
    const scope: WorkspaceReadScope = {
      role, schoolId, branchId, teacherId, studentId, parentId,
    };
    // Only tenant-scoped administrative roles use this projection. Relationship-
    // scoped profiles continue to supply their complete authorization payloads.
    const compact = !identityOnly && ["branch_admin", "school_admin", "accountant", "admin",
      "super_admin", "platform_team", "developer"].includes(role);
    const readPage = async (tx: Prisma.TransactionClient) => {
      const candidates = compact
        ? await tx.$queryRaw<Array<{
            id: string; localId: string | null; tableName: string; version: number;
            updatedAt: bigint; isDeleted: boolean; payload: Record<string, unknown>;
          }>>`
          SELECT "id", "localId", "tableName", "version", "updatedAt", "isDeleted",
            CASE WHEN "tableName" IN ('schools','branches','schoolBranchSettings','academicPeriods')
                 THEN "payload"
                 ELSE jsonb_strip_nulls(jsonb_build_object(
                   'id', "payload"->'id', 'schoolId', "payload"->'schoolId',
                   'branchId', "payload"->'branchId', 'ownerTable', "payload"->'ownerTable',
                   'ownerId', "payload"->'ownerId',
                   'classId', "payload"->'classId', 'currentClassId', "payload"->'currentClassId',
                   'classSubjectId', "payload"->'classSubjectId', 'subjectId', "payload"->'subjectId',
                   'studentId', "payload"->'studentId', 'parentId', "payload"->'parentId',
                   'reportCardId', "payload"->'reportCardId', 'invoiceId', "payload"->'invoiceId',
                   'studentFeeInvoiceId', "payload"->'studentFeeInvoiceId',
                   'studentRequirementId', "payload"->'studentRequirementId', 'announcementId', "payload"->'announcementId'
                 )) END AS "payload"
          FROM public."SyncRecord"
          WHERE "accountId" = ${accountId}
            AND "tableName" IN (SELECT jsonb_array_elements_text(${JSON.stringify(candidateTables)}::jsonb))
          ORDER BY "updatedAt" ASC, "id" ASC`
        : await tx.syncRecord.findMany({
            where: { accountId, tableName: { in: candidateTables } },
            orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
          });
      const roleScoped = this.filterWorkspaceBootstrapRecords(candidates, scope);
      if (focusClass && !roleScoped.some(r => r.tableName === "classes" && !r.isDeleted &&
          this.cleanId(r.payload?.id || r.localId) === focusClass)) {
        throw new ForbiddenException("Class is not available for this workspace.");
      }
      if (focusSubject && !roleScoped.some(r => r.tableName === "classSubjects" && !r.isDeleted &&
          this.cleanId(r.payload?.id || r.localId) === focusSubject && r.payload?.classId === focusClass)) {
        throw new ForbiddenException("Class subject is not available for this workspace.");
      }
      const focused = focusClass ? narrowWorkspaceRecords(roleScoped, focusClass, focusSubject) : roleScoped;
      const eligible = focused.filter((record) => selected.has(record.tableName));

      // The role/table authorization and this ordered record-set digest bind
      // every page. Invalidated snapshots restart rather than skip records.
      const scopeKey = [
        accountId, membership.id, role, schoolId || "", branchId || "",
        teacherId || "", studentId || "", parentId || "", tables.join(","),
      ].concat(progressive ? ["phase11", focusClass || "", focusSubject || ""] : []).join("|");
      const revision = createHash("sha256")
        .update(scopeKey)
        .update(JSON.stringify(eligible.map((record) => [
          record.id,
          record.tableName,
          String(record.updatedAt),
          record.version,
          Boolean(record.isDeleted),
        ])))
        .digest("hex");

      // Large role table lists can exceed our own 4096-character token
      // limit on page two. Use a compact binding for those scopes, preserving
      // old v1 cursors and the full scope and eligible set in the revision.
      const cursorScopeKey = Buffer.byteLength(scopeKey, "utf8") > 2600
        ? "scope-" + createHash("sha256").update(scopeKey).digest("hex")
        : scopeKey;
      let offset = 0;
      if (dto.cursor) {
        if (dto.cursor.length > 4096) {
          throw new BadRequestException("Invalid workspace page cursor.");
        }
        let decoded: {
          v?: number;
          scopeKey?: string;
          revision?: string;
          offset?: number;
          pageSize?: number;
        };
        try {
          decoded = JSON.parse(
            Buffer.from(dto.cursor, "base64url").toString("utf8"),
          );
        } catch {
          throw new BadRequestException("Invalid workspace cursor encoding.");
        }
        if (
          decoded?.v !== 1 ||
          (decoded.scopeKey !== scopeKey && decoded.scopeKey !== cursorScopeKey) ||
          decoded.pageSize !== pageSize ||
          !Number.isSafeInteger(decoded.offset) ||
          (decoded.offset ?? -1) < 0 ||
          (decoded.offset ?? 0) > Number.MAX_SAFE_INTEGER
        ) {
          throw new BadRequestException(
            "Workspace cursor does not match the requested membership, tables or page size.",
          );
        }
        if (decoded.revision !== revision) {
          throw new BadRequestException(
            "WORKSPACE_SNAPSHOT_CHANGED: Restart workspace download from page one.",
          );
        }
        offset = decoded.offset!;
        if (offset >= eligible.length) throw new BadRequestException("WORKSPACE_SNAPSHOT_CHANGED: Reconcile saved records.");
      }

      if (dto.snapshotRevision && dto.snapshotRevision !== revision) {
        throw new BadRequestException("WORKSPACE_SNAPSHOT_CHANGED: Reconcile saved records.");
      }
      const ids = dto.recordIds ? new Set(dto.recordIds) : null;
      const selectedPage = ids ? eligible.filter(row => ids.has(row.id)) : eligible.slice(offset, offset + pageSize);
      if (ids && (selectedPage.length !== ids.size || ids.size !== dto.recordIds!.length)) {
        throw new ForbiddenException("Requested records are not in the authorized snapshot.");
      }
      let page = selectedPage;
      if (compact && selectedPage.length && !dto.manifestOnly) {
        // Read the full page under the same repeatable-read snapshot. Preserve
        // the exact order used by the revision and opaque page token.
        const full = await tx.syncRecord.findMany({
          where: { accountId, tableName: { in: tables }, id: { in: selectedPage.map(row => row.id) } },
        });
        const byId = new Map(full.map(row => [row.id, row]));
        page = selectedPage.map(meta => {
          const record = byId.get(meta.id);
          if (!record || record.tableName !== meta.tableName || record.version !== meta.version ||
              record.updatedAt !== meta.updatedAt || record.isDeleted !== meta.isDeleted ||
              !this.recordMatchesWorkspaceTenant(record, scope.schoolId, scope.branchId)) {
            throw new BadRequestException("WORKSPACE_SNAPSHOT_CHANGED: Restart workspace download from page one.");
          }
          return record;
        });
      }
      const hasMore = !ids && offset + page.length < eligible.length;
      const nextCursor = hasMore
        ? Buffer.from(JSON.stringify({
            v: 1, scopeKey: cursorScopeKey, revision, offset: offset + page.length, pageSize,
          })).toString("base64url")
        : null;

      return { page, eligibleCount: eligible.length, roleScoped, offset, nextCursor, revision, hasMore };
    };
    const { page, eligibleCount, roleScoped, offset, nextCursor, revision, hasMore } = compact
      ? await this.prisma.$transaction(readPage, { isolationLevel: "RepeatableRead", timeout: 15000 })
      : await readPage(this.prisma);

    // Revalidate current membership before sending page data. This check is
    // necessary but cannot substitute for immediate permission revocation in
    // a previously cached offline client.
    await this.resolveWorkspaceMembership(actor, {
      ...dto,
      membershipId: membership.id,
    });

    const records: any[] = [];
    const quarantineRecords: any[] = [];
    const changedTables = new Set<string>();
    const tableCounts: Record<string, number> = {};

    // Every record still gets the original tenant/integrity check. Read the
    // same authenticated membership scope once per page, not once per row.
    const pageScope = await this.actorTenantScope(actor, true);
    for (const record of dto.manifestOnly ? [] : page) {
      const integrity = await this.validateStoredPullRecord(
        actor, record, accountId, pageScope,
      );
      // Never throw for invalid UUIDs before quarantining them.
      if (integrity.ok) {
        records.push(this.toBootstrapPullRecord(record, scope));
        changedTables.add(record.tableName);
        tableCounts[record.tableName] =
          (tableCounts[record.tableName] || 0) + 1;
      } else {
        quarantineRecords.push(this.toQuarantinePullRecord(
          record, integrity.reason || "INVALID_BOOTSTRAP_RECORD", scope,
        ));
      }
    }

    // Compute presentation data before pagination. The school/branch
    // metadata is useful on the first page regardless of the requested table.
    const workspace = this.buildWorkspaceSummary(
      roleScoped.map((record) => ({
        tableName: record.tableName,
        localId: record.localId,
        payload: record.payload,
      })),
      scope,
    );

    const platformCache = !progressive && offset === 0
      ? await this.lightweightWorkspacePlatformCache(actor, accountId)
      : { records: [] as any[] };

    // Do not send a page if the active role or tenant grants changed during assembly.
    await this.resolveWorkspaceMembership(actor, { ...dto, membershipId: membership.id });
    const latestScope = await this.actorTenantScope(actor);
    const sameIds = (a: Set<string>, b: Set<string>) =>
      a.size === b.size && [...a].every(id => b.has(id));
    if (latestScope.accountId !== pageScope.accountId ||
        latestScope.accountWide !== pageScope.accountWide ||
        !sameIds(latestScope.schoolIds, pageScope.schoolIds) ||
        !sameIds(latestScope.branchIds, pageScope.branchIds)) {
      throw new ForbiddenException("Workspace membership changed during download. Select your role again.");
    }

    if (records.length) await this.touchDevice({
      accountId,
      userId: actor.id,
      deviceId: dto.deviceId,
      lastPullAt: new Date(),
      lastSeenAt: new Date(),
    });

    return {
      ok: true,
      accountId,
      membershipId: membership.id,
      role, schoolId, branchId, teacherId, studentId, parentId,
      workspace,
      school: workspace.school,
      branch: workspace.branch,
      schoolBranchSettings: workspace.settings,
      requiredTables: tables,
      roleRequiredTables: roleTables,
      allRoleTablesRequested: !progressive && tables.length === roleTables.length,
      completed: !hasMore,
      hasMore,
      nextCursor,
      pageSize,
      pageOffset: offset,
      records,
      ...(progressive ? {
        progressive: true,
        classId: focusClass || null, classSubjectId: focusSubject || null,
        ...(dto.manifestOnly ? { recordManifest: page.map(r => ({
          cloudId: r.id, localId: r.localId, tableName: r.tableName,
          version: r.version, updatedAt: Number(r.updatedAt), isDeleted: Boolean(r.isDeleted),
        })) } : {}),
      } : {}),
      cacheRecords: platformCache.records,
      quarantineRecords,
      changedTables: [...changedTables],
      bootstrapSchemaVersion: WORKSPACE_BOOTSTRAP_SCHEMA_VERSION,
      includedTables: tables,
      // This page's populated tables. Individual page results alone must
      // NEVER be treated as proof of full workspace/table completeness.
      tablesWithRecords: Object.keys(tableCounts),
      bootstrapRevision: revision,
      revision,
      serverTime: Date.now(),
      recordCount: records.length,
      // This is the full number of role-scoped rows BEFORE integrity rejection.
      totalRecords: eligibleCount + platformCache.records.length,
      tableCounts,
      quarantinedCount: quarantineRecords.length,
      truncated: false,
    };
  }

  async bootstrap(user: { id?: string; accountId?: string; email?: string; role?: string }, dto?: PlatformCacheDto) {
    const accountId = this.requireActorAccount(user as AuthUser, dto?.accountId);
    if (!accountId) throw new BadRequestException("Account session is missing.");

    const platformCache = await this.platformCache(user as AuthUser, { accountId, deviceId: dto?.deviceId, since: dto?.since, profile: dto?.profile });
    const syncStatus = await this.diagnostics(user as AuthUser, accountId);

    return {
      ok: true,
      accountId,
      serverTime: Date.now(),
      platformCache,
      syncStatus,
    };
  }

  async platformCache(actor: AuthUser, dto: PlatformCacheDto) {
    const accountId = this.requireActorAccount(actor, dto.accountId);
    if (!accountId) throw new BadRequestException("Account session is missing.");

    await this.ensureAccount(accountId, actor);
    await this.syncPolicy.assertCanPlatformCache(actor, accountId);
    await this.touchDevice({
      accountId,
      userId: actor.id,
      deviceId: dto.deviceId,
      lastSeenAt: new Date(),
    });

    const profile = dto.profile === "core" ? "core" : "full";
    // Use a lower-bound watermark from BEFORE querying, not the response end.
    // A small overlap on the next core request also covers clock granularity.
    const checkpoint = Date.now();
    const sinceDate = dto.since && Number(dto.since) <= checkpoint
      ? new Date(Math.max(0, Number(dto.since) - 2_000)) : undefined;
    // Explicit full profile is a snapshot, including the bounded billing lists.
    // Only old clients keep the original invoice/payment/billing event delta.
    const legacySince = dto.profile === undefined ? sinceDate : undefined;
    const records: any[] = [];
    const unavailableTables: string[] = [];
    const unsupportedTables: string[] = [];
    const prisma = this.prisma as unknown as Record<string, any>;

    const add = (tableName: string, rowOrRows: any) => {
      const rows = Array.isArray(rowOrRows)
        ? rowOrRows
        : rowOrRows
          ? [rowOrRows]
          : [];

      for (const row of rows) {
        const payload = this.sanitizePlatformCachePayload(
          tableName,
          this.toPlain(row),
        );

        records.push({
          tableName,
          id: payload.id || payload.accountId,
          cloudId: payload.id || payload.accountId,
          accountId,
          updatedAt: payload.updatedAt || payload.createdAt || Date.now(),
          isDeleted: false,
          payload,
        });
      }
    };

    const query = async (
      tableName: string,
      delegateName: string,
      methodName: "findUnique" | "findMany",
      args: Record<string, unknown>,
    ) => {
      if (!includesPlatformCacheTable(profile, tableName)) return;
      const delegate = prisma[delegateName];
      const method = delegate?.[methodName];

      if (typeof method !== "function") {
        (OPTIONAL_PLATFORM_CACHE_TABLES.has(tableName) ? unsupportedTables : unavailableTables).push(tableName);
        return;
      }

      try {
        const result =
          await method.call(
            delegate,
            platformCacheQueryArgs(profile, tableName, args, sinceDate),
          );

        add(tableName, result);
      } catch (error) {
        unavailableTables.push(
          tableName,
        );

        console.warn(
          `[sync:platform-cache] ${tableName} could not be loaded.`,
          error instanceof Error
            ? error.message
            : String(error),
        );
      }
    };

    await Promise.all([
      query("accounts", "account", "findUnique", { where: { id: accountId } }),
      query("appUsers", "appUser", "findMany", { omit: { passwordHash: true }, where: { accountId }, orderBy: { updatedAt: "desc" }, take: 1000 }),
      query("userMemberships", "userMembership", "findMany", { where: { accountId }, orderBy: { updatedAt: "desc" }, take: 2000 }),
      query("permissionRules", "permissionRule", "findMany", { where: { accountId }, orderBy: { updatedAt: "desc" } }),
      query("userSessions", "userSession", "findMany", { omit: { refreshTokenHash: true }, where: { accountId }, orderBy: { updatedAt: "desc" }, take: 100 }),

      query("commercialPlans", "commercialPlan", "findMany", { where: { active: true }, orderBy: { createdAt: "asc" } }),
      query("subscriptionPlans", "subscriptionPlan", "findMany", { where: { active: true }, orderBy: { priceMonthly: "asc" } }),
      query("accountSubscriptions", "accountSubscription", "findUnique", { where: { accountId }, include: { plan: true } }),
      query("subscriptionPeriods", "subscriptionPeriod", "findMany", { where: { accountId }, orderBy: { createdAt: "desc" }, take: 100 }),
      query("subscriptionChangeOrders", "subscriptionChangeOrder", "findMany", { where: { accountId }, orderBy: { createdAt: "desc" }, take: 100 }),
      query("privateOffers", "privateOffer", "findMany", { where: { active: true }, orderBy: { createdAt: "desc" }, take: 100 }),
      query("privateOfferAssignments", "privateOfferAssignment", "findMany", { where: { accountId }, orderBy: { createdAt: "desc" }, take: 100 }),
      query("pricingOverrides", "accountPricingOverride", "findMany", { where: { accountId }, orderBy: { createdAt: "desc" }, take: 100 }),
      query("accountUsageSnapshots", "accountUsageSnapshot", "findMany", { where: { accountId }, orderBy: { calculatedAt: "desc" }, take: 24 }),
      query("accountEntitlements", "accountEntitlement", "findUnique", { where: { accountId } }),

      query("perpetualLicenses", "perpetualLicense", "findMany", { where: { accountId }, orderBy: { createdAt: "desc" } }),
      query("licenseActivations", "licenseActivation", "findMany", { where: { accountId }, orderBy: { createdAt: "desc" }, take: 100 }),
      query(
        "licenseValidationEvents",
        "licenseValidationEvent",
        "findMany",
        {
          where: {
            accountId,
          },
          orderBy: {
            validatedAt: "desc",
          },
          take: 100,
        },
      ),
      query("licenseUpgradeOffers", "licenseUpgradeOffer", "findMany", { where: { accountId }, orderBy: { createdAt: "desc" }, take: 100 }),

      query("supportedLocales", "supportedLocale", "findMany", { where: { active: true }, orderBy: { code: "asc" } }),
      query("accountLocaleSettings", "accountLocaleSetting", "findUnique", { where: { accountId } }),
      query("userLocalePreferences", "userLocalePreference", "findMany", { where: { accountId }, orderBy: { updatedAt: "desc" }, take: 1000 }),
      query("membershipLocalePreferences", "membershipLocalePreference", "findMany", { where: { accountId }, orderBy: { updatedAt: "desc" }, take: 2000 }),

      query(
        "platformReleases",
        "platformRelease",
        "findMany",
        {
          where: {
            status: "published",
          },
          orderBy: [
            {
              publishedAt: "desc",
            },
            {
              createdAt: "desc",
            },
          ],
          take: 50,
        },
      ),
      query(
        "platformAnnouncements",
        "platformAnnouncement",
        "findMany",
        {
          where: {
            status: "published",
            AND: [
              {
                OR: [
                  {
                    startsAt: null,
                  },
                  {
                    startsAt: {
                      lte: new Date(),
                    },
                  },
                ],
              },
              {
                OR: [
                  {
                    expiresAt: null,
                  },
                  {
                    expiresAt: {
                      gt: new Date(),
                    },
                  },
                ],
              },
            ],
          },
          orderBy: [
            {
              publishedAt: "desc",
            },
            {
              createdAt: "desc",
            },
          ],
          take: 100,
        },
      ),

      query("platformReleaseNotes", "platformReleaseNote", "findMany", { where: { active: true }, orderBy: { createdAt: "desc" }, take: 200 }),
      query("invoices", "invoice", "findMany", { where: { accountId, ...(legacySince ? { updatedAt: { gte: legacySince } } : {}) }, orderBy: { updatedAt: "desc" }, take: 100 }),
      query("appPayments", "appPayment", "findMany", { where: { accountId, ...(legacySince ? { updatedAt: { gte: legacySince } } : {}) }, orderBy: { updatedAt: "desc" }, take: 100 }),
      query("billingEvents", "billingEvent", "findMany", { where: { accountId, ...(legacySince ? { createdAt: { gte: legacySince } } : {}) }, orderBy: { createdAt: "desc" }, take: 100 }),
      query("syncDevices", "syncDevice", "findMany", { where: { accountId }, orderBy: { updatedAt: "desc" }, take: 100 }),
      query("syncConflicts", "syncConflict", "findMany", { omit: { clientPayload: true, serverPayload: true, resolutionPayload: true }, where: { accountId, status: { in: ["open", "resolved", "ignored"] } }, orderBy: { detectedAt: "desc" }, take: 100 }),
      query("apiClients", "apiClient", "findMany", { where: { accountId }, orderBy: { updatedAt: "desc" }, take: 100 }),
      query("apiKeys", "apiKey", "findMany", { where: { accountId, active: true }, orderBy: { createdAt: "desc" }, take: 100 }),
      query("webhooks", "webhook", "findMany", { where: { accountId }, orderBy: { updatedAt: "desc" }, take: 100 }),
      query("webhookLogs", "webhookLog", "findMany", { where: { accountId }, orderBy: { createdAt: "desc" }, take: 100 }),
      query("integrationMappings", "integrationMapping", "findMany", { where: { accountId, active: true }, orderBy: { updatedAt: "desc" }, take: 500 }),
      query("auditLogs", "auditLog", "findMany", { where: { accountId, OR:[{moduleKey:null},{moduleKey:{notIn:[FINANCE_AUDIT_MODULE,STUDENT_AUDIT_MODULE,TEACHER_AUDIT_MODULE]}}] }, orderBy: { createdAt: "desc" }, take: 100 }),
      query("backgroundJobs", "backgroundJob", "findMany", { where: { accountId }, orderBy: { createdAt: "desc" }, take: 100 }),
      query("storageUsages", "storageUsage", "findUnique", { where: { accountId } }),
      query("accountFeatureFlags", "accountFeatureFlag", "findMany", { where: { accountId }, orderBy: { key: "asc" } }),
      query("accountSystemSettings", "accountSystemSetting", "findMany", { where: { accountId }, orderBy: { key: "asc" } }),
      query("notificationDeliveryLogs", "notificationDeliveryLog", "findMany", { where: { accountId }, orderBy: { createdAt: "desc" }, take: 100 }),
    ]);

    return {
      ok: true,
      records,
      serverTime: Date.now(),
      profile,
      checkpoint,
      requestedTables: profile === "core" ? CORE_PLATFORM_CACHE_TABLES.length : PLATFORM_CACHE_TABLE_NAMES.length,
      returnedTables: [...new Set(records.map((record) => record.tableName))],
      unavailableTables: [...new Set(unavailableTables)],
      unsupportedTables: [...new Set(unsupportedTables)],
    };
  }

  private sanitizePlatformCachePayload(
    tableName: string,
    payload: Record<string, any>,
  ) {
    const sanitized = { ...payload };

    for (const key of [
      "password", "encryptedPassword", "passwordSalt", "passwordHash",
      "secret", "secretHash", "token", "tokenHash", "refreshToken",
      "refreshTokenHash", "resetToken", "verificationToken",
      "privateKey", "apiKeyHash", "challenge", "challengeHash",
    ]) {
      delete sanitized[key];
    }

    if (tableName === "apiKeys") {
      delete sanitized.key;
      delete sanitized.rawKey;
    }

    if (tableName === "userSessions") {
      delete sanitized.refreshToken;
      delete sanitized.accessToken;
    }

    return sanitized;
  }

  async registerDevice(user: { id?: string; accountId?: string }, dto: RegisterSyncDeviceDto) {
    const accountId = this.requireActorAccount(user as AuthUser, dto.accountId);
    const deviceId = this.cleanString(dto.deviceId);

    if (!accountId || !deviceId) {
      throw new BadRequestException("accountId and deviceId are required.");
    }

    await this.ensureAccount(accountId, user);

    const access = await this.syncPolicy.resolve({
      accountId,
      role: (user as AuthUser).role,
    });

    const device = await this.prisma.syncDevice.upsert({
      where: { accountId_deviceId: { accountId, deviceId } },
      update: {
        userId: user.id || undefined,
        name: dto.name || dto.deviceName || undefined,
        platform: dto.platform || "web",
        syncPolicy: access.syncPolicy,
        lastSeenAt: new Date(),
        active: true,
      },
      create: {
        accountId,
        userId: user.id || undefined,
        deviceId,
        name: dto.name || dto.deviceName || undefined,
        platform: dto.platform || "web",
        syncPolicy: access.syncPolicy,
        lastSeenAt: new Date(),
        active: true,
      },
    });

    return { ok: true, device: { ...this.toPlain(device), deviceName: device.name } };
  }

  async listConflicts(actor: AuthUser, status = "open") {
    const cleanAccountId = this.requireActorAccount(actor);
    if (!cleanAccountId) throw new BadRequestException("accountId is required.");

    const conflicts = await this.prisma.syncConflict.findMany({
      where: { accountId: cleanAccountId, ...(status ? { status } : {}) },
      orderBy: { detectedAt: "desc" },
      take: 200,
    });

    return { conflicts: conflicts.map((c) => this.toPlain(c)), serverTime: Date.now() };
  }

  async resolveConflict(actor: AuthUser, conflictId: string, dto: ResolveSyncConflictDto) {
    const accountId = this.requireActorAccount(actor);
    await this.syncPolicy.assertCanResolveConflicts(
      actor,
      accountId,
    );
    const userId = actor.id;
    const conflict = await this.prisma.syncConflict.findUnique({ where: { id: conflictId } });

    if (!conflict || conflict.accountId !== accountId) {
      throw new NotFoundException("Conflict not found.");
    }

    const updated = await this.prisma.syncConflict.update({
      where: { id: conflictId },
      data: {
        status: "resolved",
        resolutionPayload: dto.resolutionPayload || conflict.serverPayload || conflict.clientPayload || undefined,
        note: dto.note || dto.resolution,
        resolvedAt: new Date(),
        resolvedByUserId: userId,
      },
    });

    return { ok: true, conflict: this.toPlain(updated) };
  }

  async diagnostics(actor: AuthUser, requestedAccountId?: string) {
    const actorAccountId = this.requireActorAccount(actor);
    const normalizedRole = String(actor.role || "").toLowerCase();
    const mayCrossAccounts = ["developer", "platform_team"].includes(normalizedRole);
    const accountId = mayCrossAccounts
      ? this.cleanId(requestedAccountId) || actorAccountId
      : actorAccountId;
    const where = { accountId };

    const [total, deleted, conflicts, devices, tables] = await Promise.all([
      this.prisma.syncRecord.count({ where }),
      this.prisma.syncRecord.count({ where: { ...where, isDeleted: true } }),
      this.prisma.syncConflict.count({ where: { accountId, status: "open" } }),
      this.prisma.syncDevice.count({ where: { accountId, active: true } }),
      this.prisma.syncRecord.groupBy({
        by: ["tableName"],
        where,
        _count: { tableName: true },
        orderBy: { _count: { tableName: "desc" } },
      }),
    ]);

    return { total, deleted, conflicts, devices, tables };
  }

  private requireActorAccount(
    actor: AuthUser,
    suppliedAccountId?: string | null,
  ) {
    const jwtAccountId = this.cleanId(actor?.accountId);
    const requestAccountId = this.cleanId(suppliedAccountId);

    if (!jwtAccountId) {
      throw new ForbiddenException(
        "The authenticated session has no accountId.",
      );
    }

    if (
      requestAccountId &&
      requestAccountId !== jwtAccountId
    ) {
      throw new ForbiddenException(
        "The request accountId does not match the authenticated JWT accountId.",
      );
    }

    return jwtAccountId;
  }

  private async actorTenantScope(actor: AuthUser, fromRequest = false) {
    const accountId = this.requireActorAccount(actor);
    const userId = this.cleanString(actor?.id);
    const role = normalizeRole(actor?.role);

    if (!userId) {
      throw new ForbiddenException(
        "The authenticated session has no user id.",
      );
    }

    const memberships = (fromRequest ? requestMemberships(actor, accountId, userId) : undefined) ??
      await this.prisma.userMembership.findMany({
        where: {
          accountId,
          userId,
          active: true,
          status: "active", endedAt: null, suspendedAt: null,
          user: { active: true, accountId },
          account: { status: "active" },
        },
        select: {
          id: true,
          role: true,
          schoolId: true,
          branchId: true,
          active: true,
        },
      });

    if (!memberships.length) {
      throw new ForbiddenException(
        "No active membership grants access to this account.",
      );
    }

    // Recheck the selected membership itself. An old actor role must not
    // continue granting broad scope after a role change or revocation.
    const selected = actor.activeMembershipId
      ? memberships.find(membership => membership.id === actor.activeMembershipId)
      : memberships.find(membership => normalizeRole(membership.role) === role);
    if (!selected || normalizeRole(selected.role) !== role) {
      throw new ForbiddenException("The selected membership is no longer authorized.");
    }
    const roles = new Set([
      String(selected.role || "").toLowerCase(),
      ...(role ? [role] : []),
      ...memberships.map(membership => String(membership.role || "").toLowerCase()),
    ]);

    const accountWide =
      roles.has("developer") ||
      roles.has("platform_team") ||
      roles.has("super_admin") ||
      memberships.some(
        (membership) =>
          ["super_admin", "admin"].includes(
            String(membership.role || "").toLowerCase(),
          ) &&
          !membership.schoolId &&
          !membership.branchId,
      );

    const schoolIds = new Set<string>();
    const branchIds = new Set<string>();

    for (const membership of memberships) {
      const schoolId = this.cleanId(membership.schoolId);
      const branchId = this.cleanId(membership.branchId);
      if (schoolId) schoolIds.add(schoolId);
      if (branchId) branchIds.add(branchId);
    }

    return {
      accountId,
      accountWide,
      schoolIds,
      branchIds,
    };
  }

  private tenantIdsForRecord(
    tableName: string,
    payload: Record<string, any>,
    localId?: string,
  ) {
    const schoolId = this.cleanId(
      payload.schoolId ||
        (tableName === "schools" ? payload.id || localId : undefined),
    );

    const branchId = this.cleanId(
      payload.branchId ||
        (tableName === "branches" ? payload.id || localId : undefined),
    );

    return { schoolId, branchId };
  }

  private async assertActorTenantAccess(
    actor: AuthUser,
    tableName: string,
    payload: Record<string, any>,
    localId?: string,
    pageScope?: Awaited<ReturnType<SyncService["actorTenantScope"]>>,
  ) {
    const scope = pageScope ?? await this.actorTenantScope(actor);

    if (scope.accountWide) return;

    const { schoolId, branchId } =
      this.tenantIdsForRecord(tableName, payload, localId);

    if (branchId) {
      if (!scope.branchIds.has(branchId)) {
        throw new ForbiddenException(
          `${tableName} belongs to a branch outside the authenticated user's membership scope.`,
        );
      }

      if (schoolId && !scope.schoolIds.has(schoolId)) {
        throw new ForbiddenException(
          `${tableName} belongs to a school outside the authenticated user's membership scope.`,
        );
      }

      return;
    }

    if (schoolId) {
      if (!scope.schoolIds.has(schoolId)) {
        throw new ForbiddenException(
          `${tableName} belongs to a school outside the authenticated user's membership scope.`,
        );
      }

      return;
    }

    // Account-level records are visible to any active account membership.
  }


  private appearanceScopeForWorkspaceRole(
    role: WorkspaceBootstrapRole,
  ): "platform" | "account" | "school" | "branch" {
    if (["developer", "platform_team"].includes(role)) {
      return "platform";
    }

    if (role === "super_admin") {
      return "account";
    }

    if (["admin", "school_admin"].includes(role)) {
      return "school";
    }

    return "branch";
  }

  private normalizeWorkspaceRole(
    value?: string | null,
  ): WorkspaceBootstrapRole {
    const role =
      String(value || "")
        .trim()
        .toLowerCase()
        .replace(/-/g, "_");

    const aliases:
      Record<
        string,
        WorkspaceBootstrapRole
      > = {
      owner: "super_admin",
      school_owner:
        "super_admin",
      schooladmin:
        "school_admin",
      branchadmin:
        "branch_admin",
    };

    const normalized =
      aliases[role] ||
      role;

    if (
      !Object.prototype.hasOwnProperty.call(
        WORKSPACE_BOOTSTRAP_TABLES,
        normalized,
      )
    ) {
      throw new BadRequestException(
        `Unsupported workspace role: ${role || "missing role"}.`,
      );
    }

    return normalized as WorkspaceBootstrapRole;
  }

  private async resolveWorkspaceMembership(
    actor: AuthUser,
    dto: WorkspaceBootstrapDto,
  ) {
    const accountId =
      this.requireActorAccount(
        actor,
        dto.accountId,
      );

    const requestedRole =
      dto.role
        ? this.normalizeWorkspaceRole(
            dto.role,
          )
        : undefined;

    const membership =
      await this.prisma.userMembership.findFirst({
        where: {
          accountId,
          userId: actor.id,
          active: true,
          status: "active", endedAt: null, suspendedAt: null,
          user: { active: true, accountId }, account: { status: "active" },
          ...(dto.membershipId
            ? {
                id:
                  dto.membershipId,
              }
            : {}),
          ...(requestedRole
            ? {
                role: {
                  in:
                    this.membershipRoleCandidates(
                      requestedRole,
                    ),
                },
              }
            : {}),
        },
        orderBy: {
          createdAt: "asc",
        },
      });

    if (!membership) {
      throw new ForbiddenException(
        "The selected role membership is not active for this account.",
      );
    }

    const requestedSchoolId =
      this.cleanId(
        dto.schoolId,
      );

    const requestedBranchId =
      this.cleanId(
        dto.branchId,
      );

    if (
      membership.schoolId &&
      requestedSchoolId &&
      this.cleanId(
        membership.schoolId,
      ) !== requestedSchoolId
    ) {
      throw new ForbiddenException(
        "The selected school is outside this membership.",
      );
    }

    if (
      membership.branchId &&
      requestedBranchId &&
      this.cleanId(
        membership.branchId,
      ) !== requestedBranchId
    ) {
      throw new ForbiddenException(
        "The selected branch is outside this membership.",
      );
    }

    // Profile memberships must resolve to their own permanent linked ID.
    // This also protects legacy non-paginated workspace bootstrap.
    const membershipRole = this.normalizeWorkspaceRole(membership.role);
    const profileField: "teacherId" | "studentId" | "parentId" | null =
      membershipRole === "teacher" ? "teacherId"
        : membershipRole === "student" ? "studentId"
          : membershipRole === "parent" ? "parentId"
            : null;
    if (profileField) {
      const linkedId = this.cleanId((membership as any)[profileField]);
      const requestedId = this.cleanId((dto as any)[profileField]);
      if (!linkedId || (requestedId && requestedId !== linkedId)) {
        throw new ForbiddenException(
          `The selected ${profileField} is not linked to this membership.`,
        );
      }
    }

    return membership;
  }

  private membershipRoleCandidates(
    role: WorkspaceBootstrapRole,
  ) {
    if (role === "school_admin") {
      return [
        "school_admin",
        "admin",
      ];
    }

    if (role === "super_admin") {
      return [
        "super_admin",
        "owner",
      ];
    }

    return [role];
  }

  private async assertWorkspaceScope(
    input: {
      actor: AuthUser;
      role:
        WorkspaceBootstrapRole;
      schoolId?: string;
      branchId?: string;
      teacherId?: string;
      studentId?: string;
      parentId?: string;
    },
  ) {
    const {
      actor,
      role,
      schoolId,
      branchId,
      teacherId,
      studentId,
      parentId,
    } = input;

    if (
      [
        "branch_admin",
        "teacher",
        "student",
        "parent",
        "accountant",
      ].includes(role) &&
      !branchId
    ) {
      throw new BadRequestException(
        `${role} workspace bootstrap requires branchId.`,
      );
    }

    if (
      ![
        "developer",
        "platform_team",
        "super_admin",
      ].includes(role) &&
      !schoolId
    ) {
      throw new BadRequestException(
        `${role} workspace bootstrap requires schoolId.`,
      );
    }

    if (
      role === "teacher" &&
      !teacherId
    ) {
      throw new BadRequestException(
        "Teacher workspace bootstrap requires teacherId.",
      );
    }

    if (
      role === "student" &&
      !studentId
    ) {
      throw new BadRequestException(
        "Student workspace bootstrap requires studentId.",
      );
    }

    if (
      role === "parent" &&
      !parentId
    ) {
      throw new BadRequestException(
        "Parent workspace bootstrap requires parentId.",
      );
    }

    if (
      [
        "developer",
        "platform_team",
        "super_admin",
      ].includes(role)
    ) {
      return;
    }

    await this.assertActorTenantAccess(
      actor,
      branchId
        ? "schoolBranchSettings"
        : "academicPeriods",
      {
        schoolId,
        branchId,
      },
    );
  }

  private workspaceBootstrapTables(
    role: WorkspaceBootstrapRole,
    requested?: string[],
  ) {
    const allowed =
      new Set(
        WORKSPACE_BOOTSTRAP_TABLES[
          role
        ],
      );

    if (
      !requested ||
      !requested.length
    ) {
      return [...allowed];
    }

    const filtered =
      requested
        .map((table) =>
          this.cleanTableName(
            table,
          ),
        )
        .filter(
          (
            table,
          ): table is string =>
            Boolean(
              table &&
              allowed.has(
                table,
              ) &&
              LOCAL_FIRST_TABLES.has(
                table,
              ),
            ),
        );

    return filtered.length
      ? [...new Set(filtered)]
      : [...allowed];
  }

  // The rows and their authorization dependencies must come from one snapshot.
  // The caller still validates membership and tenant scope before responding.
  private async scopedPullPage(
    tx: Prisma.TransactionClient, accountId: string, allowed: string[], tables: string[],
    scope: WorkspaceReadScope, cursor: SyncPullCursor | null, since: number, limit: number,
  ) {
    const visible: any[] = [];
    const related: any[] = [];
    const loaded = new Set<string>();
    const permitted = new Set(allowed);
    const relationships = this.scopedCandidateTables(scope.role, allowed, [], false);
    // Media access is derived from current owner records, even if they predate the checkpoint.
    // Never accept an owner table outside the role registry or a client-provided grant.
    const take = Math.min(1000, Math.max(64, limit + 1));
    let stamp = BigInt(cursor?.updatedAt ?? since);
    let tie = cursor?.id;
    while (visible.length <= limit) {
      const batch = await tx.syncRecord.findMany({
        where: {
          accountId, tableName: { in: tables },
          ...(tie ? { OR: [
            { updatedAt: { gt: stamp } },
            { updatedAt: stamp, id: { gt: tie } },
          ] } : { updatedAt: { gt: stamp } }),
        },
        orderBy: [{ updatedAt: "asc" }, { id: "asc" }], take,
      });
      if (!batch.length) break;
      const needed = new Set(relationships);
      for (const row of batch) {
        if (row.tableName !== MEDIA_ASSETS_TABLE) continue;
        const media = row.payload as Record<string, any> | null;
        const owner = this.cleanString(media?.ownerTable);
        if (owner && owner !== MEDIA_ASSETS_TABLE && permitted.has(owner) && this.cleanId(media?.ownerId)) {
          needed.add(owner);
        }
      }
      const missing = [...needed].filter(table => !loaded.has(table));
      if (missing.length) {
        const dependencies = await tx.syncRecord.findMany({
          where: { accountId, tableName: { in: missing } },
        });
        for (const row of dependencies) related.push(row);
        for (const table of missing) loaded.add(table);
      }

      // The permission filter preserves object identity. Only selected batch
      // records can advance the returned page or be sent to the device.
      const allowedRows = new Set(this.filterWorkspaceBootstrapRecords(
        related.length ? related.concat(batch) : batch, scope,
      ));
      for (const row of batch) {
        if (allowedRows.has(row)) visible.push(row);
        if (visible.length > limit) break;
      }
      if (batch.length < take || visible.length > limit) break;
      const tail = batch[batch.length - 1];
      if (tail.id === tie && tail.updatedAt === stamp) {
        throw new ConflictException("Workspace scan did not advance. Retry synchronization.");
      }
      stamp = tail.updatedAt;
      tie = tail.id;
    }
    return visible;
  }

  // Keep all data needed to reconstruct class, parent and media permissions.
  // A media owner may be any allowed table. Full and media requests therefore
  // retain the original candidate set; narrow non-media reads can omit the rest.
  private scopedCandidateTables(
    role: WorkspaceBootstrapRole, allowed: string[], selected: string[], summary: boolean,
  ): string[] {
    if (selected.includes("mediaAssets") || selected.length === allowed.length) return allowed;
    const needed = new Set(selected);
    if (summary) {
      for (const table of ["schools","branches","schoolBranchSettings","academicPeriods"]) needed.add(table);
    }
    if (role === "teacher") {
      for (const table of ["classTeachers","classSubjects","studentEnrollments","reportCards"]) needed.add(table);
    }
    if (role === "parent") needed.add("studentParents");
    return allowed.filter(table => needed.has(table));
  }

  private filterWorkspaceBootstrapRecords(
    records: any[],
    scope: WorkspaceReadScope,
  ) {
    const tenantMatches = (record: any): boolean =>
      this.recordMatchesWorkspaceTenant(record, scope.schoolId, scope.branchId);
    const live = (record: any): boolean =>
      !record.isDeleted && record.payload?.isDeleted !== true &&
      record.payload?.active !== false && tenantMatches(record);
    const recordId = (record: any): string | undefined =>
      this.cleanId(record.payload?.id || record.localId);

    // Preserve existing parent-child authorization.
    const childStudentIds = new Set<string>();
    if (scope.role === "parent" && scope.parentId) {
      for (const record of records) {
        if (record.tableName !== "studentParents" || !live(record)) continue;
        const payload = (record.payload || {}) as Record<string, any>;
        if (this.cleanId(payload.parentId) === scope.parentId) {
          const id = this.cleanId(payload.studentId);
          if (id) childStudentIds.add(id);
        }
      }
    }

    // Class permissions come from stored, active tenant-scoped assignments,
    // NOT a client-provided class list or the frontend's filter selection.
    const assignedClassIds = new Set<string>();
    const enrolledStudentIds = new Set<string>();
    const assignedClassSubjectIds = new Set<string>();
    const visibleTeacherIds = new Set<string>();
    const visibleReportCardIds = new Set<string>();

    if (scope.role === "teacher" && scope.teacherId) {
      visibleTeacherIds.add(scope.teacherId);

      // Pass 1: determine which classes the logged-in teacher is assigned.
      for (const record of records) {
        if (!live(record) ||
            (record.tableName !== "classTeachers" &&
             record.tableName !== "classSubjects")) continue;
        const p = record.payload || {};
        if (this.cleanId(p.teacherId) === scope.teacherId) {
          const classId = this.cleanId(p.classId);
          if (classId) assignedClassIds.add(classId);
        }
      }

      // Pass 2: find other subject teachers and student enrollment records
      // related to those classes. Names are only returned for such colleagues.
      for (const record of records) {
        if (!live(record)) continue;
        const p = record.payload || {};
        const classId = this.cleanId(p.classId);
        if (!classId || !assignedClassIds.has(classId)) continue;

        if (record.tableName === "classTeachers" ||
            record.tableName === "classSubjects") {
          const colleagueId = this.cleanId(p.teacherId);
          if (colleagueId) visibleTeacherIds.add(colleagueId);
          if (record.tableName === "classSubjects") {
            const id = recordId(record);
            if (id) assignedClassSubjectIds.add(id);
          }
        }
        if (record.tableName === "studentEnrollments" &&
            p.status === "active") {
          const studentId = this.cleanId(p.studentId);
          if (studentId) enrolledStudentIds.add(studentId);
        }
      }

      // Pass 3: report items can be authorized through their reportCardId.
      for (const record of records) {
        if (!live(record) || record.tableName !== "reportCards") continue;
        const p = record.payload || {};
        const classId = this.cleanId(p.classId);
        const studentId = this.cleanId(p.studentId);
        const allowedByClass = Boolean(classId && assignedClassIds.has(classId));
        const allowedByStudent = Boolean(
          studentId && enrolledStudentIds.has(studentId) &&
          (!classId || assignedClassIds.has(classId)),
        );
        if (allowedByClass || allowedByStudent) {
          const id = recordId(record);
          if (id) visibleReportCardIds.add(id);
        }
      }
    }

    const roleScopedNonMedia = records.filter((record) => {
      if (record.tableName === "mediaAssets") return false;
      if (!tenantMatches(record)) return false;
      if (scope.role === "student" && scope.studentId) {
        return this.recordMatchesStudentWorkspace(record, scope.studentId);
      }
      if (scope.role === "parent" && scope.parentId) {
        return this.recordMatchesParentWorkspace(record, scope.parentId, childStudentIds);
      }
      if (scope.role === "teacher") {
        if (!scope.teacherId) return false;
        return this.recordMatchesTeacherWorkspace(record, scope.teacherId, {
          assignedClassIds,
          enrolledStudentIds,
          assignedClassSubjectIds,
          visibleTeacherIds,
          visibleReportCardIds,
        });
      }
      return true;
    });

    // An asset is visible only if its owner record is authorized.
    const allowedOwnerIds = new Map<string, Set<string>>();
    for (const record of roleScopedNonMedia) {
      const id = recordId(record);
      if (!id) continue;
      const ids = allowedOwnerIds.get(record.tableName) || new Set<string>();
      ids.add(id);
      allowedOwnerIds.set(record.tableName, ids);
    }

    const profileScoped = ["student", "parent", "teacher"].includes(scope.role);
    const scopedMedia = records.filter((record) => {
      if (record.tableName !== "mediaAssets" || !tenantMatches(record)) return false;
      const p = (record.payload || {}) as Record<string, any>;
      const ownerTable = this.cleanString(p.ownerTable);
      const ownerId = this.cleanId(p.ownerId);

      // Name-only colleague profiles must NEVER cause their private media
      // (contracts, signatures, documents, photos) to be downloaded.
      if (scope.role === "teacher" && ownerTable === "teachers" &&
          ownerId !== scope.teacherId) return false;

      if (ownerTable && ownerId) {
        return Boolean(allowedOwnerIds.get(ownerTable)?.has(ownerId));
      }
      return !profileScoped;
    });

    // Keep stable record order for pagination.
    const authorized = new Set([...roleScopedNonMedia, ...scopedMedia]);
    return records.filter((record) => authorized.has(record));
  }

  private recordMatchesWorkspaceTenant(
    record: any,
    schoolId?: string,
    branchId?: string,
  ) {
    const payload =
      (record.payload || {}) as Record<
        string,
        any
      >;

    const recordSchoolId =
      this.cleanId(
        payload.schoolId ||
          (
            record.tableName ===
            "schools"
              ? payload.id ||
                record.localId
              : undefined
          ),
      );

    const recordBranchId =
      this.cleanId(
        payload.branchId ||
          (
            record.tableName ===
            "branches"
              ? payload.id ||
                record.localId
              : undefined
          ),
      );

    if (
      schoolId &&
      recordSchoolId &&
      recordSchoolId !==
        schoolId
    ) {
      return false;
    }

    if (
      branchId &&
      recordBranchId &&
      recordBranchId !==
        branchId
    ) {
      return false;
    }

    if (
      BRANCH_REQUIRED_TABLES.has(
        record.tableName,
      ) &&
      branchId &&
      recordBranchId !==
        branchId
    ) {
      return false;
    }

    if (
      SCHOOL_REQUIRED_TABLES.has(
        record.tableName,
      ) &&
      schoolId &&
      recordSchoolId !==
        schoolId
    ) {
      return false;
    }

    return true;
  }

  private recordMatchesStudentWorkspace(
    record: any,
    studentId: string,
  ) {
    const sharedTables =
      new Set([
        "schools",
        "branches",
        "schoolBranchSettings",
        "identityCredentialDesignSettings",
        "academicPeriods",
        "classes",
        "subjects",
        "classSubjects",
        "announcements",
        "identityDevices",
        "identityAccessPoints",
        "schoolVehicles",
        "transportRoutes",
        "transportStops",
        "transportJourneys",
        "emergencyRollCallSessions",
      ]);

    if (
      sharedTables.has(
        record.tableName,
      )
    ) {
      return true;
    }

    const payload =
      (record.payload || {}) as Record<
        string,
        any
      >;

    const directStudentId = this.cleanId(
      payload.studentId ||
        (
          record.tableName === "students"
            ? payload.id || record.localId
            : undefined
        ),
    );

    if (directStudentId === studentId) {
      return true;
    }

    const identitySubjectId = this.cleanId(
      payload.subjectId || payload.personId,
    );

    const identitySubjectType = String(
      payload.subjectType || payload.personType || "",
    ).toLowerCase();

    return (
      identitySubjectId === studentId &&
      identitySubjectType === "student"
    );
  }

  private recordMatchesParentWorkspace(
    record: any,
    parentId: string,
    childStudentIds:
      Set<string>,
  ) {
    const sharedTables =
      new Set([
        "schools",
        "branches",
        "schoolBranchSettings",
        "identityCredentialDesignSettings",
        "academicPeriods",
        "classes",
        "announcements",
        "identityDevices",
        "identityAccessPoints",
        "schoolVehicles",
        "transportRoutes",
        "transportStops",
        "transportJourneys",
        "emergencyRollCallSessions",
      ]);

    if (
      sharedTables.has(
        record.tableName,
      )
    ) {
      return true;
    }

    const payload =
      (record.payload || {}) as Record<
        string,
        any
      >;

    const recordParentId =
      this.cleanId(
        payload.parentId ||
          (
            record.tableName ===
            "parents"
              ? payload.id ||
                record.localId
              : undefined
          ),
      );

    if (
      recordParentId ===
      parentId
    ) {
      return true;
    }

    const studentId =
      this.cleanId(
        payload.studentId ||
          (
            record.tableName ===
            "students"
              ? payload.id ||
                record.localId
              : undefined
          ),
      );

    if (
      studentId &&
      childStudentIds.has(studentId)
    ) {
      return true;
    }

    const subjectId = this.cleanId(
      payload.subjectId || payload.personId,
    );

    const subjectType = String(
      payload.subjectType || payload.personType || "",
    ).toLowerCase();

    if (
      subjectType === "parent" &&
      subjectId === parentId
    ) {
      return true;
    }

    if (
      subjectType === "student" &&
      subjectId &&
      childStudentIds.has(subjectId)
    ) {
      return true;
    }

    const authorizedPersonId = this.cleanId(
      payload.authorizedPersonId ||
        payload.collectorSubjectId,
    );

    return Boolean(
      authorizedPersonId === parentId,
    );
  }

  private recordMatchesTeacherWorkspace(
    record: any,
    teacherId: string,
    access: {
      assignedClassIds: Set<string>;
      enrolledStudentIds: Set<string>;
      assignedClassSubjectIds: Set<string>;
      visibleTeacherIds: Set<string>;
      visibleReportCardIds: Set<string>;
    },
  ) {
    const {
      assignedClassIds, enrolledStudentIds, assignedClassSubjectIds,
      visibleTeacherIds, visibleReportCardIds,
    } = access;
    const p = (record.payload || {}) as Record<string, any>;
    const table = record.tableName;
    const id = this.cleanId(p.id || record.localId);
    const classId = this.cleanId(p.classId);
    const studentId = this.cleanId(p.studentId);
    const classSubjectId = this.cleanId(p.classSubjectId);
    const linkedTeacherId = this.cleanId(p.teacherId);

    if (table === "teachers") return Boolean(id && visibleTeacherIds.has(id));
    if (table === "classes") return Boolean(id && assignedClassIds.has(id));
    if (table === "classTeachers" || table === "classSubjects") {
      return Boolean(classId && assignedClassIds.has(classId));
    }
    if (table === "students") return Boolean(id && enrolledStudentIds.has(id));
    if (table === "studentEnrollments") {
      return Boolean(classId && assignedClassIds.has(classId));
    }
    if (table === "reportCards") return Boolean(id && visibleReportCardIds.has(id));
    if (table === "reportCardItems") {
      const reportCardId = this.cleanId(p.reportCardId);
      if (reportCardId) return visibleReportCardIds.has(reportCardId);
      // Legacy report items sometimes carry class/student instead of card ID.
      return Boolean(
        (classId && assignedClassIds.has(classId)) ||
        (studentId && enrolledStudentIds.has(studentId) &&
         (!classId || assignedClassIds.has(classId))),
      );
    }

    // The full class report includes scores entered by OTHER subject teachers.
    // Check every supplied relationship; never accept an unrelated class.
    if (["assessmentEntries", "computedResults", "assessmentComponents",
         "attendance", "studentAttendanceSummaries"].includes(table)) {
      if (classId && !assignedClassIds.has(classId)) return false;
      if (studentId && !enrolledStudentIds.has(studentId)) return false;
      if (classSubjectId && !assignedClassSubjectIds.has(classSubjectId)) return false;
      return Boolean(classId || studentId || classSubjectId);
    }
    if (table === "assessmentApplicabilities") {
      if (classId && !assignedClassIds.has(classId)) return false;
      if (classSubjectId && !assignedClassSubjectIds.has(classSubjectId)) return false;
      return true;
    }
    if (table === "teacherAttendance") return linkedTeacherId === teacherId;

    // Definitions/templates are shared within the scoped school or branch.
    const sharedDefinitions = new Set([
      "schools", "branches", "schoolBranchSettings", "academicPeriods",
      "subjects", "academicStructures", "gradingStructures", "gradeRules",
      "reportCardTemplates", "reportCardTemplateSettings",
      "reportCardTemplateAssignments", "assessmentStructures",
      "assessmentStructureItems", "identityDevices", "identityAccessPoints",
      "emergencyRollCallSessions",
    ]);
    if (sharedDefinitions.has(table)) return true;

    // Other existing teacher-associated records remain available ONLY if
    // their explicit class/student/subject linkage is also authorized.
    if (classId && !assignedClassIds.has(classId)) return false;
    if (studentId && !enrolledStudentIds.has(studentId)) return false;
    if (classSubjectId && !assignedClassSubjectIds.has(classSubjectId)) return false;
    if (linkedTeacherId === teacherId) return true;

    const subjectId = this.cleanId(p.subjectId || p.personId);
    const subjectType = String(p.subjectType || p.personType || "").toLowerCase();
    return subjectId === teacherId && ["teacher", "staff"].includes(subjectType);
  }

  /**
   * All read endpoints use this projection. Never return the full colleague
   * teacher profile to a different teacher membership.
   */
  private toBootstrapPullRecord(
    record: any,
    scope?: WorkspaceReadScope,
  ) {
    let payload = record.payload;
    let deviceId = record.deviceId || undefined;

    if (scope?.role === "teacher" && record.tableName === "teachers") {
      const original = (record.payload || {}) as Record<string, any>;
      const id = this.cleanId(original.id || record.localId);
      if (id !== scope.teacherId) {
        const display: Record<string, any> = {};
        for (const field of COLLEAGUE_TEACHER_DISPLAY_FIELDS) {
          if (original[field] !== undefined) display[field] = original[field];
        }
        display.id = id;
        payload = display;
        deviceId = undefined;
      }
    }

    return {
      tableName: record.tableName,
      localId: this.cleanString(record.localId),
      cloudId: record.id,
      accountId: record.accountId,
      deviceId,
      version: record.version,
      updatedAt: Number(record.updatedAt),
      isDeleted: record.isDeleted,
      payload,
    };
  }

  /** Invalid records cannot bypass teacher-profile projection in quarantine. */
  private toQuarantinePullRecord(
    record: any,
    reason: string,
    scope?: WorkspaceReadScope,
  ) {
    if (scope?.role === "teacher") {
      return {
        reason,
        record: {
          tableName: record.tableName,
          localId: this.cleanString(record.localId),
          cloudId: record.id,
          accountId: record.accountId,
          isDeleted: Boolean(record.isDeleted),
        },
      };
    }
    return { reason, record: this.toBootstrapPullRecord(record, scope) };
  }

  private buildWorkspaceSummary(
    records: any[],
    scope: {
      role:
        WorkspaceBootstrapRole;
      schoolId?: string;
      branchId?: string;
      teacherId?: string;
      studentId?: string;
      parentId?: string;
    },
  ) {
    const latest = (
      tableName: string,
      predicate?:
        (
          payload:
            Record<
              string,
              any
            >,
          record: any,
        ) => boolean,
    ) =>
      [...records]
        .reverse()
        .find(
          (record) => {
            if (
              record.tableName !==
              tableName
            ) {
              return false;
            }

            return predicate
              ? predicate(
                  record.payload ||
                    {},
                  record,
                )
              : true;
          },
        )?.payload ||
      null;

    const appearanceScope =
      this.appearanceScopeForWorkspaceRole(
        scope.role,
      );

    const exactBranchSettings =
      appearanceScope === "branch"
        ? latest(
            "schoolBranchSettings",
            (payload) =>
              (!scope.schoolId ||
                this.cleanId(payload.schoolId) === scope.schoolId) &&
              (!scope.branchId ||
                this.cleanId(payload.branchId) === scope.branchId),
          )
        : null;

    return {
      role:
        scope.role,
      appearanceScope,
      school:
        latest(
          "schools",
          (payload, record) =>
            !scope.schoolId ||
            this.cleanId(
              payload.id ||
                record.localId,
            ) ===
              scope.schoolId,
        ),
      branch:
        latest(
          "branches",
          (payload, record) =>
            !scope.branchId ||
            this.cleanId(
              payload.id ||
                record.localId,
            ) ===
              scope.branchId,
        ),
      // Branch settings are effective only for branch-scoped memberships.
      // They may still be present in the record bundle for management pages,
      // but they must never become the Owner/Developer/School portal theme.
      settings:
        exactBranchSettings,
      academicPeriod:
        latest(
          "academicPeriods",
          (payload) =>
            payload.active ===
              true ||
            payload.isCurrent ===
              true ||
            payload.current ===
              true,
        ) ||
        latest(
          "academicPeriods",
        ),
    };
  }

  private async lightweightWorkspacePlatformCache(
    actor: AuthUser,
    accountId: string,
  ) {
    const [
      account,
      user,
      memberships,
      permissionRules,
    ] = await Promise.all([
      this.prisma.account.findUnique({
        where: {
          id: accountId,
        },
      }),
      this.prisma.appUser.findUnique({
        where: {
          id: actor.id,
        },
        select: {
          id: true,
          accountId: true,
          fullName: true,
          email: true,
          phone: true,
          role: true,
          active: true,
          lastLoginAt: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
      this.prisma.userMembership.findMany({
        where: {
          accountId,
          userId: actor.id,
          active: true,
        },
        orderBy: {
          createdAt: "asc",
        },
      }),
      this.prisma.permissionRule.findMany({
        where: {
          accountId,
        },
        orderBy: {
          moduleKey: "asc",
        },
      }),
    ]);

    const records: any[] = [];

    const add = (
      tableName: string,
      value: any,
    ) => {
      const rows =
        Array.isArray(value)
          ? value
          : value
            ? [value]
            : [];

      for (const row of rows) {
        const payload =
          this.sanitizePlatformCachePayload(tableName, this.toPlain(row));

        records.push({
          tableName,
          id:
            payload.id ||
            payload.accountId,
          cloudId:
            payload.id ||
            payload.accountId,
          accountId,
          updatedAt:
            payload.updatedAt ||
            payload.createdAt ||
            Date.now(),
          isDeleted: false,
          payload,
        });
      }
    };

    add(
      "accounts",
      account,
    );
    add(
      "appUsers",
      user,
    );
    add(
      "userMemberships",
      memberships,
    );
    add(
      "permissionRules",
      permissionRules,
    );

    return {
      records,
    };
  }

  private buildWorkspaceBootstrapRevision(
    input: {
      accountId: string;
      membershipId: string;
      role:
        WorkspaceBootstrapRole;
      schoolId?: string;
      branchId?: string;
      records: any[];
      platformRecords: any[];
    },
  ) {
    const signature = [
      input.accountId,
      input.membershipId,
      input.role,
      input.schoolId ||
        "",
      input.branchId ||
        "",
      ...input.records.map(
        (record) =>
          [
            record.cloudId,
            record.version,
            record.updatedAt,
            record.isDeleted
              ? 1
              : 0,
          ].join(":"),
      ),
      ...input.platformRecords.map(
        (record) =>
          [
            record.tableName,
            record.cloudId,
            record.updatedAt,
          ].join(":"),
      ),
    ].join("|");

    /**
     * A compact deterministic revision without adding a database column.
     */
    let hash = 2166136261;

    for (
      let index = 0;
      index <
      signature.length;
      index += 1
    ) {
      hash ^=
        signature.charCodeAt(
          index,
        );

      hash =
        Math.imul(
          hash,
          16777619,
        );
    }

    return (
      "ws-" +
      (hash >>> 0)
        .toString(16)
        .padStart(8, "0")
    );
  }

  private async ensureAccount(accountId: string, actor?: object): Promise<void> {
    if (hasVerifiedAccount(actor, accountId)) return;
    const existing = await this.prisma.account.findUnique({ where: { id: accountId }, select: { status: true } });
    if (existing?.status !== "active") throw new ForbiddenException("The account is unavailable or inactive.");
  }

  /**
   * Student-only authoritative write path. Every other sync table retains its
   * original upsert behaviour. Admission identity and SyncRecord are committed
   * in one serializable transaction (including any legacy identity backfill).
   */
  /**
   * Capacity is checked INSIDE the same SERIALIZABLE transaction as the
   * student insertion. Conflicting concurrent admissions retry the entire
   * transaction, including this read, rather than racing against a cached
   * AccountUsageSnapshot. No changes to the quota snapshot are required here.
   *
   * Rollout: STUDENT_QUOTA_ENFORCEMENT=observe (default) logs legacy overages; configured sales/trials enforce;
   *          STUDENT_QUOTA_ENFORCEMENT=enforce rejects over-limit additions.
   * This deliberately does not claim to guard other, unprovided write paths.
   */
  private async assertStudentCapacityInTransaction(
    tx: Prisma.TransactionClient,
    accountId: string,
    incomingStudentId: string,
  ): Promise<void> {
    const mode = String(process.env.STUDENT_QUOTA_ENFORCEMENT || "observe").toLowerCase();
    if (mode === "off") return;

    const [entitlement, subscription] = await Promise.all([
      tx.accountEntitlement.findUnique({
        where: { accountId },
        select: { status: true, validFrom: true, validUntil: true, graceEndsAt: true, maxStudents: true, subscriptionId: true, planId: true },
      }),
      tx.accountSubscription.findUnique({
        where: { accountId },
        select: { id: true, planId: true, status: true, metadata: true, trialEndsAt: true, currentPeriodStart: true, currentPeriodEnd: true },
      }),
    ]);
    const now = new Date();
    const status = String(entitlement?.status || "missing").toLowerCase();
    const datedOut = Boolean(entitlement?.validUntil && entitlement.validUntil <= now);
    const notStarted = Boolean(entitlement?.validFrom && entitlement.validFrom > now);
    let canAdmit = !!entitlement && !notStarted && !datedOut && (status === "active" || status === "trial");
    let limit = entitlement?.maxStudents ?? null;
    // New configured Cloud sales and trials have an account-specific allowance.
    // Legacy accounts retain the observe/enforce rollout; a configured purchase
    // must not silently become observe-only because the global default is observe.
    const meta = subscription?.metadata as Record<string, unknown> | null | undefined;
    const trial = meta?.configuredTrialV1 as Record<string, unknown> | undefined;
    const configuredTrial = subscription?.status === "trial" && Boolean(trial);
    const configuredPaid = Boolean(meta?.commercialSubscriptionVersion);
    const configured = configuredTrial || configuredPaid;
    if (configured && subscription) {
      const selected = configuredTrial ? trial?.students : meta?.commercialSubscriptionStudents;
      const trialEnd = configuredTrial ? Date.parse(String(trial?.endsAt ?? "")) : Infinity;
      const currentEnd = subscription.currentPeriodEnd?.getTime() ?? NaN;
      const expiry = Math.min(currentEnd, trialEnd, configuredTrial ? subscription.trialEndsAt?.getTime() ?? NaN : Infinity);
      const selectedValid = selected === null || (typeof selected === "number" && Number.isSafeInteger(selected) && selected > 0);
      canAdmit = canAdmit && selectedValid && Number.isFinite(expiry) && expiry > now.getTime() &&
        (!subscription.currentPeriodStart || subscription.currentPeriodStart <= now) &&
        (configuredTrial ? subscription.status === "trial" && trial?.planId === subscription.planId : subscription.status === "active") &&
        entitlement?.subscriptionId === subscription.id && entitlement?.planId === subscription.planId;
      if (typeof selected === "number" && selectedValid) limit = limit === null ? selected : Math.min(limit, selected);
    }

    // Count unique permanent student identities, not duplicate device copies.
    const rows = await tx.syncRecord.findMany({
      where: { accountId, tableName: "students", isDeleted: false },
      select: { localId: true },
    });
    const ids = new Set<string>();
    for (const row of rows) {
      const id = this.cleanId(row.localId);
      if (id) ids.add(id);
    }
    const isNewIdentity = !ids.has(incomingStudentId);
    const overLimit = isNewIdentity && limit !== null && ids.size >= limit;
    if (canAdmit && !overLimit) return;

    const reason = !canAdmit
      ? `Student admission requires a current active or trial entitlement (status: ${status}${datedOut ? ", expired" : ""}).`
      : `Student limit reached (${ids.size}/${limit}). Existing students may still be edited or exported.`;
    if (mode === "enforce" || configured) throw new ConflictException(reason);
    console.warn(`[student-quota][observe] account=${accountId} ${reason}`);
  }

  private async upsertStudentWithAdmission(actor: AuthUser, record: NormalizedSyncPushRecord) {
    const accountId = this.cleanId(record.accountId);
    const studentId = this.requireLocalId(record.localId, "students");
    const schoolId = this.cleanId(record.payload?.schoolId);
    const branchId = this.cleanId(record.payload?.branchId);
    if (!accountId || !schoolId || !branchId) {
      throw new BadRequestException("Student must have accountId, schoolId and branchId.");
    }

    // Retrying a SERIALIZABLE transaction must retry *all* its reads/writes.
    let saved: any;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        saved = await this.prisma.$transaction(async (tx) => {
          const existing = await tx.syncRecord.findFirst({
            where: { accountId, tableName: "students", localId: studentId },
            orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
          });
          const audited = async (write: PromiseLike<any>) => appendPeopleAudit(tx, actor, existing, await write, record);
          if (record.cloudId) {
            const byCloud = await tx.syncRecord.findUnique({ where: { id: record.cloudId } });
            if (byCloud && (byCloud.accountId !== accountId || byCloud.tableName !== "students" || byCloud.localId !== studentId)) {
              throw new ForbiddenException("Student cloud identity does not match its permanent UUID.");
            }
          }
          if (existing) {
            const oldPayload = (existing.payload || {}) as Record<string, any>;
            if (this.cleanId(oldPayload.schoolId) !== schoolId || this.cleanId(oldPayload.branchId) !== branchId) {
              throw new BadRequestException("Moving a student to another branch requires a separate authorized transfer workflow.");
            }
            // A server-confirmed number is immutable via ordinary student sync.
            // Do not let a stale (even higher-version) device change it back.
            const registered = await tx.studentAdmissionIdentity.findUnique({
              where: { accountId_studentId: { accountId, studentId } },
            });
            const confirmed = String(registered?.admissionNumber || oldPayload.admissionNumber || "").trim();
            const pushed = String(record.payload?.admissionNumber || "").trim();
            if (confirmed && pushed && this.admissionNumbers.normalizeNumber(pushed) !== this.admissionNumbers.normalizeNumber(confirmed)) {
              // An ordinary sync push is not an authorized admission correction.
              // Return the authoritative row and issue the existing conflict hint.
              return { ...existing, admissionStale: true };
            }
            const incomingVersion = Number(record.version || 1);
            const incomingUpdatedAt = Number(record.updatedAt || Date.now());
            if (!(incomingVersion > existing.version || incomingUpdatedAt >= Number(existing.updatedAt))) {
              // Preserve the accepted record; a stale write must not allocate a number.
              return { ...existing, admissionStale: true };
            }
          }

          // Register historical admissions before making any allocation. Never
          // silently choose one if distinct student UUIDs share the same number.
          // This also prevents new numbers from colliding with unbackfilled data.
          const branchStudents = await tx.syncRecord.findMany({
            where: { accountId, tableName: "students", isDeleted: false },
            orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
          });
          const deduped = new Map<string, Record<string, any>>();
          for (const row of branchStudents) {
            const p = (row.payload || {}) as Record<string, any>;
            if (this.cleanId(p.schoolId) !== schoolId || this.cleanId(p.branchId) !== branchId) continue;
            const id = this.cleanId(p.id || row.localId);
            if (id && !deduped.has(id)) deduped.set(id, p);
          }
          for (const [id, p] of deduped) {
            if (id === studentId) continue; // current student is processed below
            const raw = String(p.admissionNumber ?? "").trim();
            if (!raw) continue;
            const norm = this.admissionNumbers.normalizeNumber(raw);
            const matched = await tx.studentAdmissionIdentity.findUnique({
              where: { accountId_studentId: { accountId, studentId: id } },
            });
            if (matched) {
              if (matched.schoolId !== schoolId || matched.branchId !== branchId || matched.normalizedNumber !== norm) {
                throw new BadRequestException("Historical admission identity conflict: reconciliation is required.");
              }
              continue;
            }
            await tx.studentAdmissionIdentity.create({
              data: { accountId, schoolId, branchId, studentId: id, admissionNumber: raw, normalizedNumber: norm },
            });
          }

          // Deletion does not release an assigned number for reuse.
          if (record.isDeleted) {
            const newPayload = { ...record.payload, accountId };
            if (existing) return audited(tx.syncRecord.update({
              where: { id: existing.id },
              data: { deviceId: record.deviceId || existing.deviceId, version: record.version, updatedAt: BigInt(record.updatedAt), isDeleted: true, payload: { ...newPayload, cloudId: existing.id } },
            }));
            return audited(tx.syncRecord.create({
              data: { accountId, tableName: "students", localId: studentId, cloudId: record.cloudId || undefined, deviceId: record.deviceId || undefined, version: record.version, updatedAt: BigInt(record.updatedAt), isDeleted: true, payload: newPayload },
            }));
          }

          // Apply quota only to a new active student (including restoration).
          // Edits to already-active students and deletions remain available at cap.
          if (!existing || existing.isDeleted) {
            await this.assertStudentCapacityInTransaction(tx, accountId, studentId);
          }

          const settings = await tx.syncRecord.findMany({
            where: { accountId, tableName: "schoolBranchSettings", isDeleted: false },
            orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
          });
          const settingsPayload = settings.map(s => (s.payload || {}) as Record<string, any>)
            .find(p => this.cleanId(p.schoolId) === schoolId && this.cleanId(p.branchId) === branchId);
          const config = this.admissionNumbers.normalizeConfig(settingsPayload?.admissionNumbers);
          const oldNumber = String(((existing?.payload || {}) as any).admissionNumber || "").trim();
          // Protect the already-issued number of the current student as legacy
          // data, including when the branch has since switched to auto mode.
          if (oldNumber) {
            const registered = await tx.studentAdmissionIdentity.findUnique({
              where: { accountId_studentId: { accountId, studentId } },
            });
            const norm = this.admissionNumbers.normalizeNumber(oldNumber);
            if (!registered) {
              await tx.studentAdmissionIdentity.create({
                data: { accountId, schoolId, branchId, studentId,
                  admissionNumber: oldNumber, normalizedNumber: norm },
              });
            } else if (registered.normalizedNumber !== norm || registered.schoolId !== schoolId || registered.branchId !== branchId) {
              throw new BadRequestException("Existing student admission identity conflicts with the registry.");
            }
          }
          const supplied = String(record.payload.admissionNumber || oldNumber || "").trim();
          const provisional = config.mode === "automatic" ||
            (config.mode === "automatic_or_manual" && record.payload.admissionNumberProvisional === true);
          // In mixed mode, a provisional number is reassigned. In manual mode
          // and for historical confirmed IDs, existing values are retained.
          const assignment = await this.admissionNumbers.assignInTransaction(tx, {
            accountId, schoolId, branchId, studentId, supplied,
            provisionalAutomatic: provisional && !oldNumber,
            config,
          });
          const payload = {
            ...record.payload,
            accountId,
            id: studentId,
            admissionNumber: assignment?.admissionNumber || supplied || undefined,
            admissionNumberProvisional: false,
            admissionNumberConfirmed: Boolean(assignment),
          };
          if (existing) {
            return audited(tx.syncRecord.update({
              where: { id: existing.id },
              data: { localId: studentId, cloudId: existing.id, deviceId: record.deviceId || existing.deviceId,
                version: record.version, updatedAt: BigInt(record.updatedAt), isDeleted: false,
                payload: { ...payload, cloudId: existing.id } },
            }));
          }
          const created = await tx.syncRecord.create({
            data: { accountId, tableName: "students", localId: studentId,
              deviceId: record.deviceId || undefined, version: record.version,
              updatedAt: BigInt(record.updatedAt), isDeleted: false, payload },
          });
          return audited(tx.syncRecord.update({
            where: { id: created.id },
            data: { cloudId: created.id, payload: { ...payload, cloudId: created.id } },
          }));
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30000 });
        break;
      } catch (error: any) {
        if ((error?.code === "P2034" || error?.code === "P2002") && attempt < 3) continue;
        throw error;
      }
    }
    if (!saved) throw new Error("Student admission transaction failed.");
    if (saved.admissionStale) {
      const conflict = await this.recordConflict({ existing: saved, incoming: record, reason: "version_conflict" });
      return { ...saved, conflictId: conflict?.id };
    }
    await this.afterUpsertRecord(saved, record);
    return saved;
  }

  private async upsertRecord(actor: AuthUser, record: NormalizedSyncPushRecord) {
    if (record.tableName === "students") return this.upsertStudentWithAdmission(actor, record);
    const accountId = this.cleanId(record.accountId);

    if (!accountId) {
      throw new Error("Account session is missing. Please log out and sign in again.");
    }

    const localId = this.requireLocalId(
      record.localId,
      record.tableName,
    );
    const storedLocalId = this.localIdToStorageString(
      localId,
      record.tableName,
    );
    const profilePhoto = record.tableName === MEDIA_ASSETS_TABLE && this.isProfilePhotoPayload(record.payload);
    const cloudId = profilePhoto ? undefined : this.cleanString(record.cloudId);
    const preference = record.tableName === "reportCardTemplateSettings" && isAssessmentDocumentPreference(record.payload);
    // Stable cross-device identity; a unique device key also prevents concurrent duplicate creation.
    const deviceId = preference ? "assessment-document-preferences" : this.cleanString(record.deviceId);
    const now = Date.now();
    const updatedAt = BigInt(Number(record.updatedAt || now));

    const basePayload = {
      ...(record.payload || {}),
      accountId,
      cloudId: profilePhoto ? undefined : cloudId || record.payload?.cloudId,
    };

    const payload =
      record.tableName === MEDIA_ASSETS_TABLE
        ? this.normalizeMediaPayload(
            basePayload,
            accountId,
            deviceId,
            Boolean(record.isDeleted),
          )
        : basePayload;

    const existing = await this.findExistingSyncRecord({
      accountId,
      tableName: record.tableName,
      cloudId,
      localId,
      deviceId,
      payload,
      deleting: Boolean(record.isDeleted),
    });

    if (existing) {
      if (existing.accountId !== accountId) {
        throw new Error("This synced record belongs to another account. Please clear local app data and sign in again.");
      }

      if (profilePhoto) {
        const prior = (existing.payload || {}) as Record<string, any>;
        const media = payload as Record<string, any>;
        if (!this.isProfilePhotoPayload(prior) || prior.ownerTable !== media.ownerTable ||
            (prior.ownerId && prior.ownerId !== media.ownerId)) {
          throw new ConflictException("This photo ID is already attached to another owner.");
        }
        // A delayed metadata-only edit must not erase a completed upload.
        if (!record.isDeleted && !existing.isDeleted && (prior.publicUrl || prior.remoteUrl) &&
            !media.publicUrl && !media.remoteUrl) {
          media.publicUrl = prior.publicUrl || prior.remoteUrl;
          media.remoteUrl = prior.remoteUrl || prior.publicUrl;
          media.uploadStatus = "uploaded";
          if (prior.uploadedAt) media.uploadedAt = prior.uploadedAt;
          delete media.uploadError;
        }
      }

      const storedPreference = existing.tableName === "reportCardTemplateSettings" &&
        isAssessmentDocumentPreference(existing.payload);
      if ((preference || storedPreference) &&
          (!preference || !storedPreference || existing.localId !== storedLocalId ||
           assessmentDocumentPreferenceIdentity(existing.payload) !== assessmentDocumentPreferenceIdentity(payload))) {
        throw new ForbiddenException("Assessment document settings cannot change their identity.");
      }

      const incomingVersion = Number(record.version || 1);
      const incomingUpdatedAt = Number(record.updatedAt || now);
      const existingUpdatedAt = Number(existing.updatedAt);
      const incomingIsNewer = incomingVersion > existing.version || incomingUpdatedAt >= existingUpdatedAt;

      if (!incomingIsNewer) {
        const conflict = await this.recordConflict({ existing, incoming: record, reason: "version_conflict" });
        return { ...existing, conflictId: conflict?.id } as any;
      }

      const update: Prisma.SyncRecordUpdateArgs = {
        where: { id: existing.id },
        data: {
          tableName: record.tableName,
          localId: storedLocalId,
          cloudId: cloudId || existing.cloudId || existing.id,
          deviceId,
          version: incomingVersion,
          updatedAt,
          isDeleted: Boolean(record.isDeleted),
          payload: {
            ...payload,
            cloudId: cloudId || existing.cloudId || existing.id,
          },
        },
      };
      const saved = peopleAuditModule(record.tableName) ? await this.prisma.$transaction(async tx => {
        // Capture the actual predecessor in the same transaction, not a stale
        // snapshot from the earlier lookup. A concurrent change is retried by sync.
        const prior=await tx.syncRecord.findUnique({where:{id:existing.id}});
        if(!prior||prior.version!==existing.version||prior.updatedAt!==existing.updatedAt||prior.isDeleted!==existing.isDeleted)throw new ConflictException("Record changed while syncing; retry this revision.");
        const row = await tx.syncRecord.update({...update,where:{id:prior.id,version:prior.version,updatedAt:prior.updatedAt,isDeleted:prior.isDeleted}});
        return appendPeopleAudit(tx,actor,prior,row,record);
      },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable}) : await this.prisma.syncRecord.update(update);

      await this.afterUpsertRecord(saved, record);

      return saved;
    }

    const create: Prisma.SyncRecordCreateArgs = {
      data: {
        accountId,
        tableName: record.tableName,
        localId: storedLocalId,
        cloudId: cloudId || undefined,
        deviceId,
        version: Number(record.version || 1),
        updatedAt,
        isDeleted: Boolean(record.isDeleted),
        payload,
      },
    };
    const saved = peopleAuditModule(record.tableName) ? await this.prisma.$transaction(async tx => {
      const row=await tx.syncRecord.create(create);
      return appendPeopleAudit(tx,actor,undefined,row,record);
    }) : await this.prisma.syncRecord.create(create);

    await this.afterUpsertRecord(saved, record);

    return saved;
  }

  private async findExistingSyncRecord(args: {
    accountId: string;
    tableName: string;
    cloudId?: string;
    localId?: string;
    deviceId?: string;
    payload: Record<string, any>;
    deleting?: boolean;
  }) {
    // A photo is an immutable upload. Different photo IDs can share a person
    // and field. A deletion must only target the exact asset, even if a legacy
    // client has reused a cloud ID for a different photo.
    if (args.tableName === MEDIA_ASSETS_TABLE && args.localId &&
        (this.isProfilePhotoPayload(args.payload) || args.payload?.isDeleted === true ||
          args.payload?.active === false || args.deleting)) {
      return this.prisma.syncRecord.findFirst({
        where: {accountId:args.accountId, tableName:MEDIA_ASSETS_TABLE, localId:args.localId},
        orderBy: {updatedAt:"desc"},
      });
    }
    if (args.cloudId) {
      const byCloudId = await this.prisma.syncRecord.findUnique({ where: { id: args.cloudId } });
      if (byCloudId) return byCloudId;
    }

    if (args.tableName === MEDIA_ASSETS_TABLE) {
      const mediaExisting = await this.findExistingMediaSyncRecord(args);
      if (mediaExisting) return mediaExisting;
    }

    return this.prisma.syncRecord.findFirst({
      where: {
        accountId: args.accountId,
        tableName: args.tableName,
        localId:
          args.localId === undefined
            ? undefined
            : this.localIdToStorageString(
                args.localId,
                args.tableName,
              ),
        ...(args.deviceId && !(args.tableName === "reportCardTemplateSettings" &&
          isAssessmentDocumentPreference(args.payload)) ? { deviceId: args.deviceId } : {}),
      },
      orderBy: { createdAt: "desc" },
    });
  }

  private async findExistingMediaSyncRecord(args: {
    accountId: string;
    tableName: string;
    cloudId?: string;
    localId?: string;
    deviceId?: string;
    payload: Record<string, any>;
  }) {
    const payload = args.payload || {};

    const ownerTable = this.cleanString(payload.ownerTable);
    const fieldKey = this.cleanString(payload.fieldKey);
    const ownerId = this.cleanId(payload.ownerId);
    const ownerTempKey = this.cleanString(payload.ownerTempKey);

    /*
     * The permanent client-generated media UUID is the first and strongest
     * identity. Do not include deviceId: the same media asset may be pushed
     * again from another device after pull/bootstrap.
     */
    if (args.localId) {
      const byLocalId = await this.prisma.syncRecord.findFirst({
        where: {
          accountId: args.accountId,
          tableName: MEDIA_ASSETS_TABLE,
          localId: this.localIdToStorageString(
            args.localId,
            MEDIA_ASSETS_TABLE,
          ),
        },
        orderBy: { updatedAt: "desc" },
      });

      if (byLocalId) return byLocalId;
    }

    /*
     * Multi-image fields intentionally share ownerTable + ownerId + fieldKey.
     * A new localId therefore means a new sibling asset, never a replacement.
     */
    if (this.isMultiMediaField(fieldKey)) {
      return null;
    }

    const ownerIdentityKey =
      this.cleanString(payload.ownerIdentityKey) ||
      this.buildMediaIdentityKey({
        accountId: args.accountId,
        ownerTable,
        fieldKey,
        ownerId,
        ownerTempKey,
      });

    if (ownerIdentityKey) {
      const candidates = await this.prisma.syncRecord.findMany({
        where: {
          accountId: args.accountId,
          tableName: MEDIA_ASSETS_TABLE,
          payload: {
            path: ["ownerIdentityKey"],
            equals: ownerIdentityKey,
          },
        },
        orderBy: { updatedAt: "desc" },
        take: 20,
      });

      const exact = candidates.find((row: any) => {
        const candidatePayload = (row.payload || {}) as Record<string, any>;
        return (
          this.cleanString(candidatePayload.ownerIdentityKey) === ownerIdentityKey &&
          this.cleanString(candidatePayload.ownerTable) === ownerTable &&
          this.cleanString(candidatePayload.fieldKey) === fieldKey
        );
      });

      if (exact) return exact;
    }

    if (ownerId && ownerTable && fieldKey) {
      const candidates = await this.prisma.syncRecord.findMany({
        where: {
          accountId: args.accountId,
          tableName: MEDIA_ASSETS_TABLE,
          payload: { path: ["ownerId"], equals: ownerId },
        },
        orderBy: { updatedAt: "desc" },
        take: 50,
      });

      const exact = candidates.find((row: any) => {
        const candidatePayload = (row.payload || {}) as Record<string, any>;
        return (
          this.cleanId(candidatePayload.ownerId) === ownerId &&
          this.cleanString(candidatePayload.ownerTable) === ownerTable &&
          this.cleanString(candidatePayload.fieldKey) === fieldKey
        );
      });

      if (exact) return exact;
    }

    if (ownerTempKey && ownerTable && fieldKey) {
      const candidates = await this.prisma.syncRecord.findMany({
        where: {
          accountId: args.accountId,
          tableName: MEDIA_ASSETS_TABLE,
          payload: { path: ["ownerTempKey"], equals: ownerTempKey },
        },
        orderBy: { updatedAt: "desc" },
        take: 50,
      });

      const exact = candidates.find((row: any) => {
        const candidatePayload = (row.payload || {}) as Record<string, any>;
        return (
          this.cleanString(candidatePayload.ownerTempKey) === ownerTempKey &&
          this.cleanString(candidatePayload.ownerTable) === ownerTable &&
          this.cleanString(candidatePayload.fieldKey) === fieldKey
        );
      });

      if (exact) return exact;
    }

    return null;
  }

  private isProfilePhotoPayload(p: Record<string, any>): boolean {
    return (p?.ownerTable === "students" || p?.ownerTable === "teachers") && p?.fieldKey === "photo";
  }

  private isMultiMediaField(
    fieldKey?: string | null,
  ): boolean {
    const normalizedFieldKey =
      this.cleanString(fieldKey) || "";

    return MULTI_MEDIA_FIELD_KEYS.has(
      normalizedFieldKey,
    );
  }

  private async afterUpsertRecord(
    saved: any,
    incoming: NormalizedSyncPushRecord,
  ) {
    if (
      incoming.tableName !==
      MEDIA_ASSETS_TABLE
    ) {
      return;
    }

    const originalPayload =
      (saved.payload || {}) as Record<
        string,
        any
      >;

    const normalizedPayload =
      this.normalizeMediaPayload(
        {
          ...originalPayload,
          cloudId: saved.id,
        },
        saved.accountId,
        this.cleanString(
          saved.deviceId ||
            incoming.deviceId,
        ),
        Boolean(
          saved.isDeleted ||
            incoming.isDeleted,
        ),
      );

    const payloadChanged =
      originalPayload.cloudId !==
        saved.id ||
      originalPayload.ownerIdentityKey !==
        normalizedPayload.ownerIdentityKey ||
      Number(
        originalPayload.identityVersion ||
          0,
      ) !== normalizedPayload.identityVersion ||
      originalPayload.deviceId !==
        normalizedPayload.deviceId;

    let finalRecord = saved;

    if (payloadChanged) {
      finalRecord =
        await this.prisma.syncRecord.update({
          where: {
            id: saved.id,
          },
          data: {
            cloudId:
              saved.cloudId ||
              saved.id,
            payload:
              normalizedPayload,
          },
        });
    }

    const finalPayload =
      (finalRecord.payload || {}) as Record<string, any>;

    if (
      !this.isMultiMediaField(
        this.cleanString(finalPayload.fieldKey),
      )
    ) {
      await this.deactivateReplacedMediaAssets(
        finalRecord,
      );
    }
  }

  private async deactivateReplacedMediaAssets(
    activeRecord: any,
  ) {
    const activePayload =
      (activeRecord.payload || {}) as Record<
        string,
        any
      >;

    const accountId =
      activeRecord.accountId;

    if (
      activeRecord.tableName !==
      MEDIA_ASSETS_TABLE
    ) {
      return;
    }

    if (
      activeRecord.isDeleted ||
      activePayload.active === false ||
      activePayload.isDeleted
    ) {
      return;
    }

    const ownerTable =
      this.cleanString(
        activePayload.ownerTable,
      );

    const fieldKey =
      this.cleanString(
        activePayload.fieldKey,
      );

    // Collection fields preserve every active sibling asset.
    if (this.isMultiMediaField(fieldKey)) {
      return;
    }

    const ownerId =
      this.cleanId(
        activePayload.ownerId,
      );

    const ownerTempKey =
      this.cleanString(
        activePayload.ownerTempKey,
      );

    const deviceId =
      this.cleanString(
        activePayload.deviceId ||
          activeRecord.deviceId,
      );

    const activeIdentityKey =
      this.cleanString(
        activePayload.ownerIdentityKey,
      ) ||
      this.buildMediaIdentityKey({
        accountId,
        ownerTable,
        fieldKey,
        ownerId,
        ownerTempKey,
      });

    if (
      !ownerTable ||
      !fieldKey ||
      !activeIdentityKey
    ) {
      return;
    }

    // Profile replacements already carry exact deletion records from the
    // owner editor. A delayed upload is never authority to retire a sibling.
    // This also avoids loading up to 500 media rows for each profile update.
    if (this.isProfilePhotoPayload(activePayload)) return;

    const candidates =
      await this.prisma.syncRecord.findMany({
        where: {
          accountId,
          tableName:
            MEDIA_ASSETS_TABLE,
          NOT: {
            id: activeRecord.id,
          },
        },
        orderBy: {
          updatedAt: "desc",
        },
        take: 500,
      });

    const now =
      BigInt(Date.now());

    const updates:
      Promise<any>[] = [];

    for (
      const candidate of
      candidates
    ) {
      const payload =
        (candidate.payload || {}) as Record<
          string,
          any
        >;

      if (
        candidate.isDeleted ||
        payload.isDeleted ||
        payload.active === false
      ) {
        continue;
      }

      if (
        this.cleanString(
          payload.ownerTable,
        ) !== ownerTable ||
        this.cleanString(
          payload.fieldKey,
        ) !== fieldKey
      ) {
        continue;
      }

      const candidateIdentityKey =
        this.cleanString(
          payload.ownerIdentityKey,
        ) ||
        this.buildMediaIdentityKey({
          accountId,
          ownerTable:
            this.cleanString(
              payload.ownerTable,
            ),
          fieldKey:
            this.cleanString(
              payload.fieldKey,
            ),
          ownerId:
            this.cleanId(
              payload.ownerId,
            ),
          ownerTempKey:
            this.cleanString(
              payload.ownerTempKey,
            ),
        });

      if (
        candidateIdentityKey !==
        activeIdentityKey
      ) {
        continue;
      }

      updates.push(
        this.prisma.syncRecord.update({
          where: {
            id: candidate.id,
          },
          data: {
            isDeleted: true,
            updatedAt: now,
            version:
              Number(
                candidate.version ||
                  1,
              ) + 1,
            payload: {
              ...payload,
              ownerIdentityKey:
                candidateIdentityKey,
              identityVersion: 1,
              active: false,
              isDeleted: true,
              replacedByCloudId:
                activeRecord.id,
              replacedAt:
                Number(now),
            },
          },
        }),
      );
    }

    if (updates.length) {
      await Promise.all(
        updates,
      );
    }
  }

  private async recordConflict(args: { existing: any; incoming: NormalizedSyncPushRecord; reason: string }) {
    try {
      const conflict = await this.prisma.syncConflict.create({
        data: {
          accountId: args.existing.accountId,
          tableName: args.existing.tableName,
          localId: this.localIdToStorageString(
            args.incoming.localId,
            args.existing.tableName,
          ),
          cloudId: args.existing.id,
          deviceId: args.incoming.deviceId,
          conflictType: args.reason,
          status: "open",
          severity: "medium",
          serverPayload: args.existing.payload || {},
          clientPayload: args.incoming.payload || {},
        },
      });

      this.realtime.emitConflictCreated({
        accountId: args.existing.accountId,
        tableName: args.existing.tableName,
        sourceDeviceId: args.incoming.deviceId,
        metadata: { conflictId: conflict.id, reason: args.reason },
      });

      return conflict;
    } catch {
      return null;
    }
  }

  // Coalesce metadata only. Never skip a sync operation or an access check.
  private readonly deviceTouches = new Map<string, number>();
  private async touchDevice(args: {
    accountId: string;
    userId?: string;
    deviceId?: string | null;
    lastSeenAt?: Date;
    lastPushAt?: Date;
    lastPullAt?: Date;
  }) {
    const deviceId = this.cleanString(args.deviceId);
    if (!deviceId) return;

    const key = JSON.stringify([args.accountId, args.userId, deviceId, args.lastPushAt ? "push" : args.lastPullAt ? "pull" : "seen"]);
    const previous = this.deviceTouches.get(key);
    const now = Date.now();
    if (!args.lastPushAt && !args.lastPullAt && previous !== undefined && now >= previous && now - previous < 5 * 60_000) return;
    try {
      await this.prisma.syncDevice.upsert({
        select: { id: true },
        where: { accountId_deviceId: { accountId: args.accountId, deviceId } },
        update: {
          userId: args.userId || undefined,
          lastSeenAt: args.lastSeenAt || new Date(),
          lastPushAt: args.lastPushAt,
          lastPullAt: args.lastPullAt,
          active: true,
        },
        create: {
          accountId: args.accountId,
          userId: args.userId,
          deviceId,
          platform: "web",
          lastSeenAt: args.lastSeenAt || new Date(),
          lastPushAt: args.lastPushAt,
          lastPullAt: args.lastPullAt,
          active: true,
        },
      });
      this.deviceTouches.delete(key);
      this.deviceTouches.set(key, now);
      const first = this.deviceTouches.keys().next().value;
      if (this.deviceTouches.size > 2048 && first !== undefined) this.deviceTouches.delete(first);
    } catch {
      // Device tracking should never break normal sync.
    }
  }

  /**
   * Resolve a stable compound pull cursor.
   *
   * New clients send cursorUpdatedAt + cursorId together. Older clients may
   * still send only `since`, which is handled separately by pull().
   *
   * Incomplete compound cursors are rejected because accepting only one side
   * could skip records that share the same timestamp.
   */
  private resolvePullCursor(dto: PullSyncDto): SyncPullCursor | null {
    const hasUpdatedAt =
      dto.cursorUpdatedAt !== undefined &&
      dto.cursorUpdatedAt !== null;

    const hasId = Boolean(this.cleanString(dto.cursorId));

    if (hasUpdatedAt !== hasId) {
      throw new BadRequestException(
        "cursorUpdatedAt and cursorId must be supplied together.",
      );
    }

    if (!hasUpdatedAt || !hasId) {
      return null;
    }

    const updatedAt = Number(dto.cursorUpdatedAt);
    const id = this.cleanString(dto.cursorId);

    if (!Number.isFinite(updatedAt) || updatedAt < 0 || !id) {
      throw new BadRequestException("Invalid synchronization cursor.");
    }

    return {
      updatedAt,
      id,
    };
  }

  private async validateIncomingSyncRecord(
    actor: AuthUser,
    record: NormalizedSyncPushRecord,
    activeAccountId: string,
    readScope?: () => Promise<Awaited<ReturnType<SyncService["actorTenantScope"]>>>,
  ) {
    const tableName =
      this.cleanTableName(
        record.tableName,
      );

    const accountId =
      this.cleanId(
        record.accountId,
      );

    if (
      !tableName ||
      BLOCKED_PUSH_TABLES.has(
        tableName,
      ) ||
      !LOCAL_FIRST_TABLES.has(
        tableName,
      )
    ) {
      throw new ForbiddenException(
        `${tableName || "Unknown table"} is not allowed to be pushed from the browser.`,
      );
    }

    if (
      !accountId ||
      accountId !==
        activeAccountId
    ) {
      throw new BadRequestException(
        "The synchronization record accountId does not match the active account.",
      );
    }

    this.requireLocalId(
      record.localId,
      tableName,
    );

    if (
      !Number.isFinite(
        Number(record.version),
      ) ||
      Number(record.version) <= 0
    ) {
      throw new BadRequestException(
        `${tableName} has an invalid version.`,
      );
    }

    if (
      !this.isValidSyncTimestamp(
        record.updatedAt,
      )
    ) {
      throw new BadRequestException(
        `${tableName} has an invalid updatedAt timestamp.`,
      );
    }

    if (
      !this.isPlainJsonObject(
        record.payload,
      )
    ) {
      throw new BadRequestException(
        `${tableName} payload must be a valid JSON object.`,
      );
    }

    const payloadAccountId =
      this.cleanId(
        record.payload.accountId,
      );

    if (
      payloadAccountId !==
        activeAccountId
    ) {
      throw new BadRequestException(
        `${tableName} payload belongs to another account.`,
      );
    }

    this.validateTenantFields(
      tableName,
      record.payload,
    );

    if (tableName === "reportCardTemplateSettings") {
      const incomingPreference = isAssessmentDocumentPreference(record.payload);
      const existing = await this.prisma.syncRecord.findFirst({ where: {
        accountId, tableName, localId: record.localId,
        payload: { path: ["reportType"], equals: "assessment_document_preferences" },
      } });
      if (existing && !incomingPreference) {
        throw new ForbiddenException("Assessment document settings cannot change their identity.");
      }
      if (incomingPreference) {
        if (!validAssessmentPreference(record.payload, record.localId, Boolean(record.isDeleted))) {
          throw new BadRequestException("Invalid assessment document settings.");
        }
        const p = record.payload;
        // Resolve the actual branch membership from the authenticated user.
        // A multi-role token's default role may differ from the portal in use.
        const memberships = requestMemberships(actor, accountId, actor.id)?.filter(m =>
          m.schoolId === p.schoolId && m.branchId === p.branchId) ?? await this.prisma.userMembership.findMany({ where: {
          accountId, userId: actor.id, schoolId: p.schoolId, branchId: p.branchId,
          active: true, status: "active", endedAt: null, suspendedAt: null,
          user: { active: true, accountId }, account: { status: "active" },
        } });
        const admin = memberships.find(m => normalizeRole(m.role) === "branch_admin");
        if (!admin) {
          throw new ForbiddenException("Only the branch administrator can configure assessment documents.");
        }
        const selectedActor: AuthUser = {
          ...actor, role: "branch_admin", activeRole: "branch_admin", activeMembershipId: admin.id,
        };
        await this.syncPolicy.assertCanPush(selectedActor, accountId);
        const metadata = p.metadata;
        const context = await this.prisma.syncRecord.findFirst({ where: {
          accountId, tableName: "assessmentContexts", localId: metadata.contextId,
        }, orderBy: { updatedAt: "desc" } });
        const c = context?.payload as Record<string,unknown> | undefined;
        if (!c || c.accountId !== accountId || c.schoolId !== p.schoolId || c.branchId !== p.branchId ||
            c.academicPeriodId !== metadata.periodId) {
          throw new BadRequestException("Assessment settings do not match the selected assessment.");
        }
        await this.assertActorTenantAccess(selectedActor, tableName, p, record.localId);
        return;
      }
    }

    await this.assertActorTenantAccess(
      actor,
      tableName,
      record.payload,
      this.requireLocalId(
        record.localId,
        tableName,
      ),
      readScope ? await readScope() : undefined,
    );
  }

  private async validateStoredPullRecord(
    actor: AuthUser,
    record: any,
    activeAccountId: string,
    pageScope?: Awaited<ReturnType<SyncService["actorTenantScope"]>>,
  ): Promise<{
    ok: boolean;
    reason?: string;
  }> {
    const reasons: string[] = [];

    const tableName =
      this.cleanTableName(
        record?.tableName,
      );

    if (
      !tableName ||
      !LOCAL_FIRST_TABLES.has(
        tableName,
      )
    ) {
      reasons.push(
        "TABLE_NOT_PULLABLE",
      );
    }

    if (
      this.cleanId(
        record?.accountId,
      ) !== activeAccountId
    ) {
      reasons.push(
        "ACCOUNT_MISMATCH",
      );
    }

    if (!this.isValidUuid(record?.localId)) {
      reasons.push(
        "INVALID_LOCAL_ID",
      );
    }

    if (
      !Number.isFinite(
        Number(record?.version),
      ) ||
      Number(record?.version) <= 0
    ) {
      reasons.push(
        "INVALID_VERSION",
      );
    }

    if (
      !this.isValidSyncTimestamp(
        record?.updatedAt,
      )
    ) {
      reasons.push(
        "INVALID_TIMESTAMP",
      );
    }

    if (
      !this.isPlainJsonObject(
        record?.payload,
      )
    ) {
      reasons.push(
        "INVALID_JSON_PAYLOAD",
      );
    } else {
      if (
        this.cleanId(
          record.payload.accountId,
        ) !== activeAccountId
      ) {
        reasons.push(
          "PAYLOAD_ACCOUNT_MISMATCH",
        );
      }

      if (tableName) {
        try {
          this.validateTenantFields(
            tableName,
            record.payload,
          );

          await this.assertActorTenantAccess(
            actor,
            tableName,
            record.payload,
            record.localId,
            pageScope,
          );
        } catch (error: any) {
          reasons.push(
            error?.message ||
              "INVALID_TENANT_FIELDS",
          );
        }
      }
    }

    return {
      ok:
        reasons.length === 0,
      reason:
        reasons.join(" | ") ||
        undefined,
    };
  }

  private validateTenantFields(
    tableName: string,
    payload: Record<string, any>,
  ) {
    const requiresSchool =
      SCHOOL_REQUIRED_TABLES.has(
        tableName,
      ) ||
      BRANCH_REQUIRED_TABLES.has(
        tableName,
      );

    if (
      requiresSchool &&
      !this.cleanId(
        payload.schoolId,
      )
    ) {
      throw new BadRequestException(
        `${tableName} requires a valid schoolId.`,
      );
    }

    if (
      BRANCH_REQUIRED_TABLES.has(
        tableName,
      ) &&
      !this.cleanId(
        payload.branchId,
      )
    ) {
      throw new BadRequestException(
        `${tableName} requires a valid branchId.`,
      );
    }
  }

  private isValidSyncTimestamp(
    value: unknown,
  ) {
    const timestamp =
      Number(value);

    return (
      Number.isFinite(
        timestamp,
      ) &&
      timestamp > 0 &&
      timestamp <=
        Date.now() +
          24 * 60 * 60 * 1000
    );
  }

  private isPlainJsonObject(
    value: unknown,
  ): value is Record<string, any> {
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value)
    ) {
      return false;
    }

    const prototype =
      Object.getPrototypeOf(
        value,
      );

    return (
      prototype ===
        Object.prototype ||
      prototype === null
    );
  }

  private normalizeMediaPayload(
    payload: Record<string, any>,
    accountId: string,
    recordDeviceId?: string,
    isDeleted = false,
  ) {
    const ownerTable = this.cleanString(payload.ownerTable);
    const fieldKey = this.cleanString(payload.fieldKey);
    const ownerId = this.cleanId(payload.ownerId);
    const ownerTempKey = this.cleanString(payload.ownerTempKey);
    const deviceId = this.cleanString(payload.deviceId || recordDeviceId);

    const ownerIdentityKey = this.buildMediaIdentityKey({
      accountId,
      ownerTable,
      fieldKey,
      ownerId,
      ownerTempKey,
    });

    const active =
      payload.active !== false &&
      payload.isDeleted !== true &&
      !isDeleted;

    if (
      active &&
      (!ownerTable || !fieldKey || !ownerIdentityKey)
    ) {
      throw new BadRequestException(
        "Active mediaAssets require accountId, ownerTable, fieldKey, and ownerId or ownerTempKey.",
      );
    }

    return {
      ...payload,
      accountId,
      ownerTable,
      ownerId,
      ownerTempKey,
      fieldKey,
      deviceId,
      ownerIdentityKey,
      identityVersion: 2,
    };
  }

  private buildMediaIdentityKey(input: {
    accountId?: string;
    ownerTable?: string;
    fieldKey?: string;
    ownerId?: string;
    ownerTempKey?: string;
  }) {
    const accountId = this.cleanString(input.accountId);
    const ownerTable = this.cleanString(input.ownerTable);
    const fieldKey = this.cleanString(input.fieldKey);

    if (!accountId || !ownerTable || !fieldKey) {
      return undefined;
    }

    const encode = (value: string | number) =>
      encodeURIComponent(String(value));

    if (input.ownerId) {
      return [
        encode(accountId),
        encode(ownerTable),
        encode(fieldKey),
        "owner",
        encode(input.ownerId),
      ].join("|");
    }

    if (input.ownerTempKey) {
      return [
        encode(accountId),
        encode(ownerTable),
        encode(fieldKey),
        "temp",
        encode(input.ownerTempKey),
      ].join("|");
    }

    return undefined;
  }

  private cleanString(value?: string | null) {
    const clean = String(value || "").trim();
    return clean.length ? clean : undefined;
  }

  private cleanId(value?: string | null) {
    return this.cleanString(value);
  }

  private cleanTableName(value?: string | null) {
    const clean = this.cleanString(value);
    if (!clean) return undefined;
    return clean.replace(/[^a-zA-Z0-9_]/g, "");
  }

  private cleanNumber(value?: number | string | null) {
    if (value === undefined || value === null || value === "") return undefined;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }

  private isValidUuid(value: unknown): value is string {
    const clean = this.cleanString(
      value === undefined || value === null
        ? undefined
        : String(value),
    );

    return Boolean(
      clean &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          clean,
        ),
    );
  }

  private requireLocalId(
    value: number | string | null | undefined,
    tableName?: string,
  ): string {
    const localId = this.cleanString(
      value === undefined || value === null
        ? undefined
        : String(value),
    );

    if (!localId || !this.isValidUuid(localId)) {
      throw new BadRequestException(
        `${tableName || "Sync record"} has no valid UUID localId.`,
      );
    }

    return localId;
  }

  /**
   * Prisma stores SyncRecord.localId and SyncConflict.localId as strings.
   * UUID local IDs are persisted exactly as generated by the client.
   */
  private localIdToStorageString(
    value: number | string | null | undefined,
    tableName?: string,
  ): string {
    return this.requireLocalId(
      value,
      tableName,
    );
  }

  private sanitizePayload(payload: Record<string, any>, tableName?: string) {
    const source = { ...(payload || {}) };

    delete source.password;
    delete source.passwordHash;
    delete source.refreshToken;
    delete source.refreshTokenHash;
    delete source.keyHash;
    delete source.secret;
    delete source.secretHash;

    if (tableName === MEDIA_ASSETS_TABLE) {
      const safeMediaPayload: Record<string, any> = {};

      for (const key of SAFE_MEDIA_ASSET_FIELDS) {
        if (source[key] !== undefined) {
          safeMediaPayload[key] = this.toPlain(source[key]);
        }
      }

      delete safeMediaPayload.blob;
      delete safeMediaPayload.file;
      delete safeMediaPayload.fileBlob;
      delete safeMediaPayload.originalFile;
      delete safeMediaPayload.optimizedFile;
      delete safeMediaPayload.localBlob;
      delete safeMediaPayload.localBlobData;
      delete safeMediaPayload.localBlobId;
      delete safeMediaPayload.data;
      delete safeMediaPayload.binary;
      delete safeMediaPayload.buffer;
      delete safeMediaPayload.arrayBuffer;
      delete safeMediaPayload.objectUrl;
      delete safeMediaPayload.localObjectUrl;
      delete safeMediaPayload.localPreviewUrl;
      delete safeMediaPayload.previewUrl;

      for (const key of [
        "remoteUrl",
        "publicUrl",
        "thumbnailDataUrl",
        "previewDataUrl",
      ]) {
        const value =
          safeMediaPayload[key];

        if (
          typeof value === "string" &&
          value.startsWith("blob:")
        ) {
          delete safeMediaPayload[key];
        }
      }

      return safeMediaPayload;
    }

    delete source.blob;
    delete source.file;
    delete source.fileBlob;
    delete source.originalFile;
    delete source.optimizedFile;
    delete source.localBlob;
    delete source.localBlobData;
    delete source.localBlobId;
    delete source.data;
    delete source.binary;
    delete source.buffer;
    delete source.arrayBuffer;
    delete source.objectUrl;
    delete source.localObjectUrl;
    delete source.localPreviewUrl;
    delete source.previewUrl;
    delete source.base64;
    delete source.thumbnailBase64;
    delete source.previewDataUrl;
    delete source.thumbnailDataUrl;

    return this.removeInlineMediaStrings(source);
  }

  private removeInlineMediaStrings(value: any): any {
    if (value === null || value === undefined) return value;

    if (typeof value === "string") {
      if (
        value.startsWith("data:image/") ||
        value.startsWith("data:application/") ||
        value.startsWith("blob:")
      ) {
        return "";
      }

      return value;
    }

    if (Array.isArray(value)) {
      return value.map((item) => this.removeInlineMediaStrings(item));
    }

    if (value instanceof Date) return value.toISOString();
    if (typeof value === "bigint") return Number(value);

    if (typeof value === "object") {
      const cleaned: Record<string, any> = {};
      for (const [key, item] of Object.entries(value)) {
        if (item !== undefined) cleaned[key] = this.removeInlineMediaStrings(item);
      }
      return cleaned;
    }

    return value;
  }

  private toPlain(value: any): any {
    if (value === null || value === undefined) return value;
    if (typeof value === "bigint") return Number(value);
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.map((v) => this.toPlain(v));

    if (typeof value === "object") {
      const out: any = {};
      for (const [key, val] of Object.entries(value)) {
        if (val !== undefined) out[key] = this.toPlain(val);
      }
      return out;
    }

    return value;
  }

  private safeSyncError(error: any) {
    return error?.message || "Sync failed for this record.";
  }
}
