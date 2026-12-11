import {
  Body,
  BadRequestException,
  Controller,
  Get,
  Header,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";

import { requireCommercialOperator } from "./commercial-operator";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import type { AuthRequest } from "../common/auth-user";

import { ActivateLicenseDto } from "./dto/activate-license.dto";
import { CreatePerpetualLicenseDto } from "./dto/create-perpetual-license.dto";
import { CreateLicenseUpgradeOfferDto } from "./dto/create-upgrade-offer.dto";
import { ValidateLicenseDto } from "./dto/validate-license.dto";

import { OfflineCertificateService } from "./offline-certificate.service";
import { LicenseActivationService } from "./license-activation.service";
import { LicenseUpgradeService } from "./license-upgrade.service";
import { LicenseValidationService } from "./license-validation.service";
import { PerpetualLicenseService } from "./perpetual-license.service";

@Controller("licenses")
export class LicensesController {
  constructor(
    private readonly licenses: PerpetualLicenseService,
    private readonly activations: LicenseActivationService,
    private readonly validation: LicenseValidationService,
    private readonly upgrades: LicenseUpgradeService,
    private readonly offlineCertificates: OfflineCertificateService,
  ) {}

  @UseGuards(JwtAuthGuard)
  @Post("provision-browser")
  async provisionBrowser(@Body() body: { installationId: string }, @Req() request: AuthRequest) {
    return this.offlineCertificates.provisionBrowser(body?.installationId, request.user, this.activations);
  }

  @UseGuards(JwtAuthGuard)
  @Header("Cache-Control", "private, no-store")
  @Post(":id/renewable-certificate")
  renewSubscription(@Param("id") licenseId:string,@Body() body:{installationId:string},@Req() request:AuthRequest) {
    return this.offlineCertificates.renewSubscription({licenseId,installationId:body?.installationId},request.user);
  }

  @UseGuards(JwtAuthGuard)
  @Header("Cache-Control", "private, no-store")
  @Post(":id/renewable-reactivate")
  reactivateRenewable(@Param("id") licenseId:string,@Body() body:{installationId:string;confirmReactivation?:boolean},@Req() request:AuthRequest) {
    if(body?.confirmReactivation!==true)throw new BadRequestException('Explicit reactivation confirmation required');
    return this.offlineCertificates.renewSubscription({licenseId,installationId:body.installationId},request.user,false,true);
  }

  /** Dedicated pilot activation; never routes through the permanent key flow. */
  @UseGuards(JwtAuthGuard)
  @Header("Cache-Control", "private, no-store")
  @Post(":id/renewable-activate")
  activateRenewable(@Param("id") licenseId:string,@Body() body:{installationId:string},@Req() request:AuthRequest) {
    return this.offlineCertificates.renewSubscription({licenseId,installationId:body?.installationId},request.user,true);
  }

  /** Issue only after a settled Paystack-backed permanent ownership and authorized device activation. */
  @UseGuards(JwtAuthGuard)
  @Post(":id/offline-certificate")
  offlineCertificate(
    @Param("id") licenseId: string,
    @Body() body: { installationId: string },
    @Req() request: AuthRequest,
  ) {
    return this.offlineCertificates.issue({licenseId,installationId:body.installationId},request.user);
  }

  /**
   * Public activation endpoint. The raw licence key is the credential.
   */
  @Post("activate")
  activate(@Body() dto: ActivateLicenseDto) {
    return this.activations.activate(dto);
  }

  /**
   * Public validation endpoint used by offline installations whenever
   * connectivity is available.
   */
  @Post("validate")
  validate(@Body() dto: ValidateLicenseDto) {
    return this.validation.validate(dto);
  }

  @UseGuards(JwtAuthGuard)
  @Get("owned-devices")
  @Header("Cache-Control", "private, no-store")
  listOwnedDevices(@Req() request: AuthRequest) {
    return this.activations.listOwnedDevices(request.user);
  }

  @UseGuards(JwtAuthGuard)
  @Post("deactivate")
  deactivate(
    @Body()
    dto: {
      licenseId: string;
      deviceId: string;
    },
    @Req() request: AuthRequest,
  ) {
    return this.activations.deactivate(
      dto.licenseId,
      dto.deviceId,
      request.user,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post()
  issue(
    @Body() dto: CreatePerpetualLicenseDto,
    @Req() request: AuthRequest,
  ) {
    requireCommercialOperator(request.user);
    return this.licenses.issue(
      dto,
      request.user,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Get()
  list(
    @Req() request: AuthRequest,
    @Query("accountId") accountId?: string,
  ) {
    return this.licenses.getForAccount(
      accountId ??
        request.user.accountId,
      request.user,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post(":id/suspend")
  suspend(
    @Param("id") id: string,
    @Body() dto: { reason?: string },
    @Req() request: AuthRequest,
  ) {
    requireCommercialOperator(request.user);
    return this.licenses.suspend(
      id,
      dto.reason,
      request.user,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post(":id/revoke")
  revoke(
    @Param("id") id: string,
    @Body() dto: { reason?: string },
    @Req() request: AuthRequest,
  ) {
    requireCommercialOperator(request.user);
    return this.licenses.revoke(
      id,
      dto.reason,
      request.user,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Get("owned-upgrades")
  @Header("Cache-Control", "private, no-store")
  ownedUpgradeQuotes(@Req() request: AuthRequest) { return this.upgrades.ownedUpgradeQuotes(request.user); }

  @UseGuards(JwtAuthGuard)
  @Post("owned-upgrades/:id/checkout")
  startOwnedUpgrade(@Param("id") id: string, @Req() request: AuthRequest) { return this.upgrades.startOwnedUpgrade(request.user,id); }

  @UseGuards(JwtAuthGuard)
  @Post("owned-upgrades/:id/verify")
  verifyOwnedUpgrade(@Param("id") id: string, @Req() request: AuthRequest) { return this.upgrades.verifyOwnedUpgrade(request.user,id); }

  @UseGuards(JwtAuthGuard)
  @Post("upgrade-offers")
  createUpgradeOffer(
    @Body()
    dto: CreateLicenseUpgradeOfferDto,
    @Req() request: AuthRequest,
  ) {
    requireCommercialOperator(request.user);
    return this.upgrades.createOffer(
      dto,
      request.user,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post("upgrade-offers/:id/paid")
  markUpgradePaid(
    @Param("id") id: string,
    @Body() dto: { paymentId?: string },
    @Req() request: AuthRequest,
  ) {
    requireCommercialOperator(request.user);
    return this.upgrades.markPaid(
      id,
      dto.paymentId,
      request.user,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post("upgrade-offers/:id/apply")
  applyUpgrade(
    @Param("id") id: string,
    @Req() request: AuthRequest,
  ) {
    requireCommercialOperator(request.user);
    return this.upgrades.apply(
      id,
      request.user,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post("upgrade-offers/:id/cancel")
  cancelUpgrade(@Param("id") id: string, @Req() request: AuthRequest) {
    requireCommercialOperator(request.user);
    return this.upgrades.cancel(id, request.user);
  }
}
