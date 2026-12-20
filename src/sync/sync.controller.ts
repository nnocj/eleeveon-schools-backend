/**
 * src/sync/sync.controller.ts
 * --------------------------------------------------------------------------
 * JWT-authoritative synchronization controller.
 *
 * Every data-bearing operation is policy-checked inside SyncService through
 * SubscriptionSyncPolicyService. The request body can never override the JWT
 * account scope.
 */

import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
  UploadedFile,
} from "@nestjs/common";

import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import type { AuthUser } from "../common/auth-user";
import { Roles } from "../common/roles.decorator";
import { RolesGuard } from "../common/roles.guard";

import {
  FinanceAssessmentPreviewScopeDto,
  FinanceAssessmentPreviewWriteDto,
  FinanceRequirementsPreviewWriteDto,
  PlatformCacheDto,
  PullSyncDto,
  PushSyncDto,
  RegisterSyncDeviceDto,
  ResolveSyncConflictDto,
  WorkspaceBootstrapDto,
} from "./dto/sync.dto";

import { SyncService } from "./sync.service";
import { DocumentReadDto, DocumentWriteDto, DocumentScopeDto, DocumentFileDto } from "./documents/documents.dto";

import { FileInterceptor } from "@nestjs/platform-express";
import { memoryStorage } from "multer";
import { MATERIAL_MAX_BYTES } from "./documents/material-model";
import type { MaterialUploadFile } from "./documents/material-storage";

type AuthenticatedRequest = {
  user: AuthUser;
};

@Controller("sync")
@UseGuards(JwtAuthGuard, RolesGuard)
export class SyncController {
  constructor(
    private readonly syncService: SyncService,
  ) {}

  @Get("status")
  status(
    @Req() req: AuthenticatedRequest,
  ) {
    return this.syncService.status(
      req.user,
    );
  }

  /**
   * Resolve the server-authoritative execution policy used by runSync().
   * The request body may contain accountId for backward compatibility, but
   * it is deliberately ignored; JWT account scope is authoritative.
   */
  @Post("policy")
  policy(
    @Req() req: AuthenticatedRequest,
  ) {
    return this.syncService.policy(
      req.user,
    );
  }

  @Post("push")
  push(
    @Req() req: AuthenticatedRequest,
    @Body() dto: PushSyncDto,
  ) {
    return this.syncService.push(
      req.user,
      {
        ...dto,
        accountId:
          req.user.accountId,
        deviceId:
          dto.deviceId,
      },
    );
  }

  @Post("finance-assessment-preview/read")
  financeAssessmentPreviewRead(@Req() req: AuthenticatedRequest, @Body() dto: FinanceAssessmentPreviewScopeDto) {
    return this.syncService.financeAssessmentPreviewRead(req.user, dto);
  }

  @Post("finance-assessment-preview/write")
  financeAssessmentPreviewWrite(@Req() req: AuthenticatedRequest, @Body() dto: FinanceAssessmentPreviewWriteDto) {
    return this.syncService.financeAssessmentPreviewWrite(req.user, dto);
  }

  @Post("finance-requirements-preview/read")
  financeRequirementsPreviewRead(@Req() req: AuthenticatedRequest, @Body() dto: FinanceAssessmentPreviewScopeDto) {
    return this.syncService.financeRequirementsPreviewRead(req.user, dto);
  }

  @Post("finance-requirements-preview/write")
  financeRequirementsPreviewWrite(@Req() req: AuthenticatedRequest, @Body() dto: FinanceRequirementsPreviewWriteDto) {
    return this.syncService.financeRequirementsPreviewWrite(req.user, dto);
  }

  @Post("documents/format")
  documentsFormat(@Req() req: AuthenticatedRequest, @Body() dto: DocumentScopeDto) {
    return this.syncService.documentsFormat(req.user, dto);
  }

  @Post("documents/read")
  documentsRead(@Req() req: AuthenticatedRequest, @Body() dto: DocumentReadDto) {
    return this.syncService.documentsRead(req.user, dto);
  }

  @Post("documents/write")
  documentsWrite(@Req() req: AuthenticatedRequest, @Body() dto: DocumentWriteDto) {
    return this.syncService.documentsWrite(req.user, dto);
  }

  @Post("documents/file/upload")
  @UseInterceptors(FileInterceptor("file",{storage:memoryStorage(),limits:{files:1,fileSize:MATERIAL_MAX_BYTES,fields:4,fieldSize:256}}))
  documentsFileUpload(@Req() req:AuthenticatedRequest,@Body() dto:DocumentFileDto,@UploadedFile() file:MaterialUploadFile){
    return this.syncService.documentsFileUpload(req.user,dto,file);
  }

  @Post("documents/file/download")
  documentsFileDownload(@Req() req:AuthenticatedRequest,@Body() dto:DocumentFileDto){
    return this.syncService.documentsFileDownload(req.user,dto);
  }

  @Post("changes")
  changes(@Req() req: AuthenticatedRequest, @Body() dto: PullSyncDto) {
    return this.syncService.pull(req.user, { ...dto, accountId: req.user.accountId, limit: 1 }, true);
  }

  @Post("pull")
  pull(
    @Req() req: AuthenticatedRequest,
    @Body() dto: PullSyncDto,
  ) {
    return this.syncService.pull(
      req.user,
      {
        ...dto,
        accountId:
          req.user.accountId,
        deviceId:
          dto.deviceId,
      },
    );
  }

  @Post("workspace-bootstrap")
  workspaceBootstrap(
    @Req() req: AuthenticatedRequest,
    @Body() dto: WorkspaceBootstrapDto,
  ) {
    return this.syncService.workspaceBootstrap(
      req.user,
      {
        ...dto,
        accountId:
          req.user.accountId,
        deviceId:
          dto.deviceId,
      },
    );
  }

  /**
   * Platform bootstrap remains available for offline/platform-only accounts so
   * licences, entitlements, developer notices and account metadata can refresh.
   */
  @Post("bootstrap")
  bootstrap(
    @Req() req: AuthenticatedRequest,
    @Body() dto: PlatformCacheDto,
  ) {
    return this.syncService.bootstrap(
      req.user,
      {
        ...dto,
        accountId:
          req.user.accountId,
      },
    );
  }

  @Post("platform-cache")
  platformCache(
    @Req() req: AuthenticatedRequest,
    @Body() dto: PlatformCacheDto,
  ) {
    return this.syncService.platformCache(
      req.user,
      {
        ...dto,
        accountId:
          req.user.accountId,
      },
    );
  }

  @Post("devices/register")
  registerDevice(
    @Req() req: AuthenticatedRequest,
    @Body() dto: RegisterSyncDeviceDto,
  ) {
    return this.syncService.registerDevice(
      req.user,
      {
        ...dto,
        accountId:
          req.user.accountId,
      },
    );
  }

  @Get("conflicts")
  conflicts(
    @Req() req: AuthenticatedRequest,
    @Query("status") status?: string,
  ) {
    return this.syncService.listConflicts(
      req.user,
      status || "open",
    );
  }

  @Post("conflicts/:id/resolve")
  resolveConflict(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body() dto: ResolveSyncConflictDto,
  ) {
    return this.syncService.resolveConflict(
      req.user,
      id,
      dto,
    );
  }

  @Roles(
    "developer",
    "platform_team",
  )
  @Get("diagnostics")
  diagnostics(
    @Req() req: AuthenticatedRequest,
    @Query("accountId") accountId?: string,
  ) {
    return this.syncService.diagnostics(
      req.user,
      accountId,
    );
  }
}
