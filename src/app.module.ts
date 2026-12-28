
import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";

// Core platform
import { PrismaModule } from "./prisma/prisma.module";
import { AuthModule } from "./auth/auth.module";
import { AccountsModule } from "./accounts/accounts.module";
import { StaffInvitationsModule } from "./staff-invitations/staff-invitations.module";
import { MembershipsModule } from "./memberships/memberships.module";
import { PermissionsModule } from "./permissions/permissions.module";
import { EntitlementsModule } from "./entitlements";

// Business and finance
import { BillingModule } from "./billing/billing.module";
import { LicensesModule } from "./licenses/licenses.module";
import { FinanceModule } from "./finance/finance.module";
import { PaymentGatewayModule } from "./payment-gateway/payment-gateway.module";
import { PayrollModule } from "./payroll/payroll.module";

// Platform services
import { MediaModule } from "./media/media.module";
import { RealtimeModule } from "./realtime/realtime.module";
import { SyncModule } from "./sync/sync.module";
import { IdentityModule } from "./identity/identity.module";
import { AcademicTemplatesModule } from "./academic-templates/academic-templates.module";
import { CertificatesModule } from "./certificates/certificates.module";
import { PublicWebsitesModule } from "./public-websites/public-websites.module";

// Eleeveon Hub
import { SupportModule } from "./support/support.module";

import { PlatformOperationsModule } from "./platform-operations/platform-operations.module";

import { DriveModule } from "./drive/drive.module";

@Module({
  imports: [
    // Global environment configuration
    ConfigModule.forRoot({
      isGlobal: true,
    }),

    // Core platform
    PrismaModule,
    DriveModule,
    AuthModule,
    AccountsModule,
    MembershipsModule,
    StaffInvitationsModule,
    PermissionsModule,
    EntitlementsModule,

    // Business and finance
    BillingModule,
    LicensesModule,
    FinanceModule,
    PaymentGatewayModule,
    PayrollModule,

    // Platform services
    MediaModule,
    RealtimeModule,
    SyncModule,
    IdentityModule,
    CertificatesModule,
    AcademicTemplatesModule,
    PublicWebsitesModule,

    // Hub: chat, devices, history, surveys, calls, backgrounds
    SupportModule,
    PlatformOperationsModule,
  ],
})
export class AppModule {}
