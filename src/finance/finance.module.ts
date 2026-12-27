import { FinanceAuditController } from "./finance-audit.controller";
import { EntitlementsModule } from "../entitlements/entitlements.module";
import { Module } from "@nestjs/common";

import { AuthModule } from "../auth/auth.module";
import { PaymentGatewayModule } from "../payment-gateway/payment-gateway.module";
import { FinanceController } from "./finance.controller";
import { FinanceService } from "./finance.service";

@Module({
  imports: [EntitlementsModule, AuthModule, PaymentGatewayModule],
  controllers: [FinanceController, FinanceAuditController],
  providers: [FinanceService],
  exports: [FinanceService],
})
export class FinanceModule {}