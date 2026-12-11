import { Body, Controller, Get, Param, Post, Req, UseGuards } from "@nestjs/common";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import type { AuthRequest } from "../common/auth-user";
import { LicenseUpgradeService } from "./license-upgrade.service";
import { IndependentCheckoutService } from "./independent-checkout.service";
@UseGuards(JwtAuthGuard)
@Controller("licenses/independent-checkout")
export class IndependentCheckoutController {
 constructor(private readonly checkout:IndependentCheckoutService,private readonly upgrades:LicenseUpgradeService){}
 @Post("payments/:id/recover-settlement") recoverSettlement(@Req() req:AuthRequest,@Param("id") id:string){return this.checkout.recoverSettlement(req.user,id,this.upgrades);}
 @Post() start(@Req() req:AuthRequest,@Body() body:{planId:string;payerEmail:string}){return this.checkout.start(req.user,body.planId,body.payerEmail);}
 @Post("configured") configured(@Req() req:AuthRequest,@Body() body:{configuration:unknown;payerEmail:string}){return this.checkout.startConfigured(req.user,body?.configuration,body?.payerEmail);}
 @Post("flex") startFlex(@Req() req:AuthRequest,@Body() body:{configuration:unknown;acceptTrialTransition?:boolean}){return this.checkout.startFlex(req.user,body?.configuration,body?.acceptTrialTransition);}
 @Get("flex") flexStatus(@Req() req:AuthRequest){return this.checkout.flexStatus(req.user);}
 @Post("flex/:id/pay") payFlex(@Req() req:AuthRequest,@Param("id") id:string,@Body() body:{kind:string;payerEmail:string}){return this.checkout.payFlex(req.user,id,body?.kind,body?.payerEmail);}
 @Post("flex/payments/:id/verify") verifyFlex(@Req() req:AuthRequest,@Param("id") id:string){return this.checkout.verifyFlex(req.user,id);}
 @Get("latest") latest(@Req() req:AuthRequest){return this.checkout.latest(req.user);}
 @Get(":id") status(@Req() req:AuthRequest,@Param("id") id:string){return this.checkout.status(req.user,id);}
 @Post(":id/verify") verify(@Req() req:AuthRequest,@Param("id") id:string){return this.checkout.verify(req.user,id);}
}
