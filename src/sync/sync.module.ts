import {
  Module,
} from "@nestjs/common";

import {
  AuthModule,
} from "../auth/auth.module";

import {
  SyncController,
} from "./sync.controller";
import {
  SyncService,
} from "./sync.service";
import {
  SubscriptionSyncPolicyService,
} from "./subscription-sync-policy.service";

import { PackageMigrationController } from "./package-migration.controller";

import { AdmissionNumberService } from "../admissions/admission-number.service";

@Module({
  imports: [
    AuthModule,
  ],
  controllers: [
    SyncController,
    PackageMigrationController,
  ],
  providers: [
  SyncService,
  SubscriptionSyncPolicyService,
  AdmissionNumberService,
],
  exports: [
    SyncService,
    SubscriptionSyncPolicyService,
  ],
})
export class SyncModule {}
