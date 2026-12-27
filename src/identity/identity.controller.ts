import { FeatureGuard } from "../entitlements/feature.guard";
import { RequireFeature } from "../entitlements/decorators/require-feature.decorator";
import { Body, Controller, Get, Header, Param, Post, Query, Req, UseGuards } from "@nestjs/common";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import type { AuthRequest } from "../common/auth-user";
import { IdentityService } from "./identity.service";
import { IndependentIdentityService } from "./independent-identity.service";
import { IdentityPolicyDto, IdentityIssueDto, IdentityCardTargetDto } from "./identity.dto";

@Controller("identity")
@UseGuards(JwtAuthGuard)
export class IdentityController {
  constructor(private readonly identity: IdentityService, private readonly independent: IndependentIdentityService) {}

  @Post("independent/issuer")
  registerIndependentIssuer(@Req() req: AuthRequest, @Body() body: unknown) { return this.independent.register(req.user,body); }

  @Post("independent/revoke")
  revokeIndependent(@Req() req: AuthRequest, @Body() body: unknown) { return this.independent.revoke(req.user,body); }

  @Get("policy")
  policy(@Req() req: AuthRequest, @Query("schoolId") schoolId: string, @Query("branchId") branchId: string) {
    return this.identity.getPolicy(req.user, schoolId, branchId);
  }

  @Post("policy")
  savePolicy(@Req() req: AuthRequest, @Body() body: IdentityPolicyDto) { return this.identity.savePolicy(req.user, body); }

  @Get("lookup") @Header("Cache-Control","private, no-store")
  lookup(@Req() req:AuthRequest,@Query("schoolId") schoolId:string,@Query("branchId") branchId:string,@Query("id") id:string,@Query("token") token?:string){
    return this.identity.lookup(req.user,{schoolId,branchId},id,token);
  }

  @Get("card")
  getCard(@Req() req: AuthRequest, @Query("subjectType") subjectType: "student"|"teacher",
    @Query("subjectId") subjectId: string, @Query("schoolId") schoolId: string,
    @Query("branchId") branchId: string) {
    return this.identity.getCard(req.user, {subjectType,subjectId,schoolId,branchId});
  }

  @Post("card/issue")
  @UseGuards(FeatureGuard)
  @RequireFeature("identityCards")
  issue(@Req() req: AuthRequest, @Body() body: IdentityIssueDto) { return this.identity.issue(req.user, body); }

  @Post("card/revoke")
  revoke(@Req() req: AuthRequest, @Body() body: IdentityCardTargetDto) { return this.identity.revoke(req.user, body); }
}

// Public endpoint: no authentication, intentionally returns a minimal profile.
@Controller("identity/verify")
export class PublicIdentityController {
  constructor(private readonly identity: IdentityService, private readonly independent: IndependentIdentityService) {}
  @Get(":token") verify(@Param("token") token: string) {
    return token.startsWith("eid1.") ? this.independent.verify(token) : this.identity.verify(token);
  }
}
