import { Controller, Post, Body, Req, UseGuards, ForbiddenException, Header } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { AuthUser } from '../common/auth-user';
import { PrismaService } from '../prisma/prisma.service';
import { captureCloudMigrationSource,migrationSourceIdentity } from './package-migration-preflight';
import {cloudMigrationFence} from './package-migration-cloud-fence';
import {persistentCloudStage} from './package-migration-postgres-stage';
import {rehearseCloudDestination} from './package-migration-postgres-rehearsal';
import {transitionCatalogue,transitionCommercialReview} from './package-transition-commercial';
@Controller('sync/package-migration')
@UseGuards(JwtAuthGuard)
export class PackageMigrationController {
 constructor(private readonly prisma:PrismaService){}
 @Post('commercial-catalogue') @Header('Cache-Control','no-store')
 async commercialCatalogue(@Req() req:{user:AuthUser}){
  try{return await this.prisma.$transaction(tx=>transitionCatalogue(tx,req.user),{isolationLevel:'RepeatableRead'});}catch{throw new ForbiddenException('Transition catalogue unavailable');}
 }
 @Post('commercial-review') @Header('Cache-Control','no-store')
 async commercialReview(@Req() req:{user:AuthUser},@Body() body:unknown){
  try{return await this.prisma.$transaction(tx=>transitionCommercialReview(tx,req.user,body),{isolationLevel:'RepeatableRead',timeout:15000});}catch{throw new ForbiddenException('Transition review unavailable; refresh the catalogue and reconcile source eligibility');}
 }
 @Post('cloud-source-fence') @Header('Cache-Control','no-store')
 async cloudSourceFence(@Req() req:{user:AuthUser},@Body() body:unknown){
  try{return await this.prisma.$transaction(tx=>cloudMigrationFence(tx,req.user,body),{isolationLevel:'Serializable',timeout:20000});}catch{throw new ForbiddenException('Cloud synchronization fence unavailable or requires reconciliation');}
 }
 @Post('cloud-destination-stage') @Header('Cache-Control','no-store')
 async cloudDestinationStage(@Req() req:{user:AuthUser},@Body() body:unknown){
  try{return await this.prisma.$transaction(tx=>persistentCloudStage(tx,req.user,body),{isolationLevel:'Serializable',timeout:20000});}catch{throw new ForbiddenException('Inactive Cloud staging unavailable or requires reconciliation; source and entitlement unchanged');}
 }
 @Post('cloud-destination-rehearsal') @Header('Cache-Control','no-store')
 async cloudDestinationRehearsal(@Req() req:{user:AuthUser},@Body() body:unknown){
  try{return await this.prisma.$transaction(tx=>rehearseCloudDestination(tx,req.user,body),{isolationLevel:'RepeatableRead',timeout:20000});}catch{throw new ForbiddenException('Cloud destination rehearsal unavailable, exceeds pilot limits, or failed verification');}
 }
 @Post('identity') @Header('Cache-Control','no-store')
 async identity(@Req() req:{user:AuthUser}){
  try{return await this.prisma.$transaction(tx=>migrationSourceIdentity(tx,req.user),{isolationLevel:'RepeatableRead'});}catch{throw new ForbiddenException('Migration source unavailable or requires reconciliation');}
 }
 @Post('cloud-source') @Header('Cache-Control','no-store')
 async cloud(@Req() req:{user:AuthUser}){
  try{
   const result=await this.prisma.$transaction(tx=>captureCloudMigrationSource(tx,req.user),{isolationLevel:'RepeatableRead',timeout:20000});
   const latest=await this.prisma.$transaction(tx=>migrationSourceIdentity(tx,req.user),{isolationLevel:'RepeatableRead'});
   for(const key of ['accountId','userId','membershipId','entitlementId','entitlementVersion','source','licenseId'] as const)if(result[key]!==latest[key])throw Error('Source authorization changed');
   return result;
  }catch{throw new ForbiddenException('Cloud migration source unavailable, exceeds pilot limits, or requires reconciliation');}
 }
}
