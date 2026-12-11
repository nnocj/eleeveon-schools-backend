import { Body, Controller, Get, Header, Param, Post, Req, UseGuards, BadRequestException, ForbiddenException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { AuthRequest } from '../common/auth-user';
import { PrismaService } from '../prisma/prisma.service';
import { renewableDeviceInventory, releaseRenewableDevice } from './renewable-device-lifecycle';
import { renewableLifecycleStatus, reconcileRenewableLifecycle, expiredRenewableOwnerRecovery } from './renewable-subscription-settlement';
import { initializePilotCheckout, preparePilotCheckout, renewableCheckoutStatus, verifyPilotCheckout, previewPilotCheckout, renewableCheckoutHistory, cancelUninitializedPilotCheckout, RenewableCheckoutError } from './renewable-subscription-checkout';

@UseGuards(JwtAuthGuard)
@Controller('licenses/renewable-checkout')
export class RenewableSubscriptionCheckoutController {
 constructor(private readonly prisma:PrismaService){}
 private actor(req:AuthRequest){return {accountId:req.user.accountId,userId:req.user.id};}
 private async safe<T>(fn:()=>Promise<T>):Promise<T>{try{return await fn();}catch(e){
  if(e instanceof RenewableCheckoutError){if(e.code==='disabled')throw new ForbiddenException(e.message);if(e.code==='invalid')throw new BadRequestException(e.message);if(e.code==='recovery')throw new ConflictException(e.message);throw new ServiceUnavailableException(e.message);}
  // Avoid leaking provider responses, database errors or payment evidence.
  throw new ConflictException('Subscription checkout requires review. Retrieve the existing payment status before retrying.');
 }}
 @Post('preview') @Header('Cache-Control','private, no-store')
 preview(@Req() req:AuthRequest,@Body() body:{action?:unknown;configuration?:unknown}){return this.safe(()=>previewPilotCheckout(this.prisma,this.actor(req),body?.action,body?.configuration));}
 @Get('history') @Header('Cache-Control','private, no-store')
 history(@Req() req:AuthRequest){return this.safe(()=>renewableCheckoutHistory(this.prisma,this.actor(req)));}
 @Post('prepare') @Header('Cache-Control','private, no-store')
 prepare(@Req() req:AuthRequest,@Body() body:{action?:unknown;configuration?:unknown}){return this.safe(()=>preparePilotCheckout(this.prisma,this.actor(req),body?.action,body?.configuration,req.user.email));}
 @Get('latest') @Header('Cache-Control','private, no-store')
 latest(@Req() req:AuthRequest){return this.safe(()=>renewableCheckoutStatus(this.prisma,this.actor(req)));}
 @Get('lifecycle') @Header('Cache-Control','private, no-store')
 lifecycle(@Req() req:AuthRequest){return this.safe(()=>renewableLifecycleStatus(this.prisma,this.actor(req)));}
 @Post('lifecycle/reconcile') @Header('Cache-Control','private, no-store')
 reconcile(@Req() req:AuthRequest){return this.safe(()=>reconcileRenewableLifecycle(this.prisma,this.actor(req)));}
 @Post('lifecycle/expired-recovery') @Header('Cache-Control','private, no-store')
 expiredRecovery(@Req() req:AuthRequest,@Body() body:{installationId?:unknown;licenseId?:unknown;action?:unknown}){return this.safe(()=>expiredRenewableOwnerRecovery(this.prisma,this.actor(req),body));}
 @Get('lifecycle/devices') @Header('Cache-Control','private, no-store')
 devices(@Req() req:AuthRequest){return this.safe(()=>renewableDeviceInventory(this.prisma,this.actor(req)));}
 @Post('lifecycle/devices/release') @Header('Cache-Control','private, no-store')
 release(@Req() req:AuthRequest,@Body() body:{licenseId?:unknown;deviceId?:unknown;confirmPreservedWork?:unknown}){return this.safe(()=>releaseRenewableDevice(this.prisma,this.actor(req),body));}
 @Get(':id') @Header('Cache-Control','private, no-store')
 status(@Req() req:AuthRequest,@Param('id') id:string){return this.safe(()=>renewableCheckoutStatus(this.prisma,this.actor(req),id));}
 @Post(':id/cancel') @Header('Cache-Control','private, no-store')
 cancel(@Req() req:AuthRequest,@Param('id') id:string){return this.safe(()=>cancelUninitializedPilotCheckout(this.prisma,this.actor(req),id));}
 @Post(':id/initialize') @Header('Cache-Control','private, no-store')
 initialize(@Req() req:AuthRequest,@Param('id') id:string){return this.safe(()=>initializePilotCheckout(this.prisma,this.actor(req),id));}
 @Post(':id/verify') @Header('Cache-Control','private, no-store')
 verify(@Req() req:AuthRequest,@Param('id') id:string){return this.safe(()=>verifyPilotCheckout(this.prisma,this.actor(req),id));}
}
