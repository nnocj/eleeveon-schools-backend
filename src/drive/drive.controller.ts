import { Controller, Header, Get, Post, Body, Param, Query, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { AuthUser } from '../common/auth-user';
import { DriveService } from './drive.service';
@Controller('drive-connection')
@UseGuards(JwtAuthGuard)
export class DriveController {
 constructor(private readonly drive: DriveService) {}
 @Post('recovery/verify') verifyRecovery(@Req() req:{user:AuthUser}, @Body() body:{password:string;accountId:string}) { return this.drive.verifyRecovery(req.user,body?.password,body?.accountId); }
 @Get('managed-recovery/latest') @Header('Cache-Control','no-store') latestManaged(@Req() req:{user:AuthUser}) {return this.drive.latestManagedBackup(req.user);}
 @Get('managed-recovery/inventory') @Header('Cache-Control','no-store') managedInventory(@Req() req:{user:AuthUser}) {return this.drive.managedBackupInventory(req.user);}
 @Get('managed-recovery/key') @Header('Cache-Control','no-store') readManagedKey(@Req() req:{user:AuthUser}) {return this.drive.managedRecoveryKey(req.user);}
 @Post('managed-recovery/key') @Header('Cache-Control','no-store') createManagedKey(@Req() req:{user:AuthUser}) {return this.drive.managedRecoveryKey(req.user,true);}
 @Post('staff-sync/recovery-consent') @Header('Cache-Control','no-store') staffRecoveryConsent(@Req() req:{user:AuthUser},@Body() b:{enabled:boolean}){return this.drive.setStaffRecoveryConsent(req.user,b?.enabled);}
 @Post('managed-recovery/renewable-setup') @Header('Cache-Control','no-store') renewableSetup(@Req() req:{user:AuthUser},@Body() b:Parameters<DriveService['renewableDriveSetup']>[1]){return this.drive.renewableDriveSetup(req.user,b);}
 @Post('managed-recovery/renewable-initial-backup') @Header('Cache-Control','no-store') renewableInitialBackup(@Req() req:{user:AuthUser},@Body() b:Parameters<DriveService['renewableInitialBackup']>[1]){return this.drive.renewableInitialBackup(req.user,b);}
 @Post('managed-recovery/renewable-restore') @Header('Cache-Control','no-store') renewableOwnerRestore(@Req() req:{user:AuthUser},@Body() b:{licenseId:string;installationId:string;membershipId:string;subscriptionId:string;periodId:string}){return this.drive.renewableOwnerRestore(req.user,b);}
 @Post('managed-recovery/renewable-journal') @Header('Cache-Control','no-store') renewableOwnerJournal(@Req() req:{user:AuthUser},@Body() b:Parameters<DriveService['renewableOwnerJournal']>[1]){return this.drive.renewableOwnerJournal(req.user,b);}
 @Post('managed-recovery/renewable-verify') @Header('Cache-Control','no-store') verifyRenewableOwnerRecovery(@Req() req:{user:AuthUser},@Body() b:{licenseId:string;installationId:string;membershipId:string;subscriptionId:string;periodId:string}){return this.drive.verifyRenewableOwnerRecovery(req.user,b);}
 @Post('staff-sync/renewable-summary') @Header('Cache-Control','no-store') renewableStaffSummary(@Req() req:{user:AuthUser},@Body() b:{licenseId:string;installationId:string;membershipId:string;subscriptionId:string;periodId:string}){return this.drive.renewableStaffSummary(req.user,b);}
 @Post('staff-sync/renewable-proposals') @Header('Cache-Control','no-store') renewableProposal(@Req() req:{user:AuthUser},@Body() b:Parameters<DriveService['submitRenewableStaffProposal']>[1]){return this.drive.submitRenewableStaffProposal(req.user,b);}
 @Post('staff-sync/renewable-owner-review') @Header('Cache-Control','no-store') renewableOwnerReview(@Req() req:{user:AuthUser},@Body() b:Parameters<DriveService['renewableOwnerProposals']>[1]){return this.drive.renewableOwnerProposals(req.user,b);}
 @Post('staff-sync/renewable-writer') @Header('Cache-Control','no-store') renewableWriter(@Req() req:{user:AuthUser},@Body() b:Parameters<DriveService['renewableWriterLifecycle']>[1]){return this.drive.renewableWriterLifecycle(req.user,b);}
 @Post('staff-sync/renewable-owner-publication') @Header('Cache-Control','no-store') renewablePublication(@Req() req:{user:AuthUser},@Body() b:Parameters<DriveService['renewableOwnerPublication']>[1]){return this.drive.renewableOwnerPublication(req.user,b);}
 @Post('staff-sync/renewable-acknowledgements') @Header('Cache-Control','no-store') renewableAcknowledgements(@Req() req:{user:AuthUser},@Body() b:Parameters<DriveService['renewableStaffAcknowledgements']>[1]){return this.drive.renewableStaffAcknowledgements(req.user,b);}
 @Post('staff-sync/renewable-restore') @Header('Cache-Control','no-store') renewableStaffRestore(@Req() req:{user:AuthUser},@Body() b:{licenseId:string;installationId:string;membershipId:string;subscriptionId:string;periodId:string}){return this.drive.renewableStaffRestore(req.user,b);}
 @Post('staff-sync/workspace') @Header('Cache-Control','no-store') staffWorkspace(@Req() req:{user:AuthUser},@Body() b:{licenseId:string;installationId:string;proposalIds?:unknown}){return this.drive.readStaffWorkspace(req.user,b?.licenseId,b?.installationId,b?.proposalIds);}
 @Get('status') status(@Req() req:{user:AuthUser}) { return this.drive.status(req.user); }
 @Post('begin') begin(@Req() req:{user:AuthUser}) { return this.drive.begin(req.user); }
 @Post('complete') complete(@Req() req:{user:AuthUser}, @Body() body:{code:string;state:string}) { return this.drive.complete(req.user,body?.code,body?.state); }
 @Post('validate') validate(@Req() req:{user:AuthUser}) { return this.drive.validate(req.user); }
 @Get('backups') list(@Req() req:{user:AuthUser}) { return this.drive.listBackups(req.user); }
 @Get('backups/:id') download(@Req() req:{user:AuthUser}, @Param('id') id:string) { return this.drive.downloadBackup(req.user,id); }
 @Post('backups') upload(@Req() req:{user:AuthUser}, @Body() body:{encrypted:string}) { return this.drive.uploadBackup(req.user,body?.encrypted); }
 @Post('transfers/start') startTransfer(@Req() req:{user:AuthUser},@Body() b:{size:number;managed?:boolean}) {return this.drive.startTransfer(req.user,b?.size,b?.managed===true);}
 @Post('transfers/start-automatic') @Header('Cache-Control','no-store') startAutomatic(@Req() req:{user:AuthUser},@Body() b:{size:number;automatic:{writer:string;generation:number;previousId:string|null;sha256:string;attemptId?:string}}) {return this.drive.startAutomaticTransfer(req.user,b?.size,b?.automatic);}
 @Post('transfers/abandon-automatic') @Header('Cache-Control','no-store') abandonAutomatic(@Req() req:{user:AuthUser},@Body() b:{attemptId:string;writer:string;generation:number}){return this.drive.abandonAutomaticAttempt(req.user,b);}
 @Post('transfers/recover-automatic') @Header('Cache-Control','no-store') recoverAutomatic(@Req() req:{user:AuthUser},@Body() b:{attemptId:string;writer:string;generation:number;previousId:string|null;sha256:string;bytes:number;fileId:string}){return this.drive.recoverAutomaticPublication(req.user,b);}
 @Post('transfers/:id/publish-automatic') @Header('Cache-Control','no-store') publishAutomatic(@Req() req:{user:AuthUser},@Param('id') id:string){return this.drive.publishAutomaticBackup(req.user,id);}
 @Post('transfers/:id/chunk') chunk(@Req() req:{user:AuthUser},@Param('id') id:string,@Body() b:{offset:number;data?:string}) {return this.drive.sendChunk(req.user,id,b?.offset,b?.data);}
 @Post('transfers/:id/cancel') cancel(@Req() req:{user:AuthUser},@Param('id') id:string) {return this.drive.cancelTransfer(req.user,id);}
 @Post('backups/:id/chunk') downloadChunk(@Req() req:{user:AuthUser},@Param('id') id:string,@Body() b:{offset:number}) {return this.drive.downloadChunk(req.user,id,b?.offset);}
 @Post('journal-key') @Header('Cache-Control','no-store') provisionKey(@Req() req:{user:AuthUser},@Body() body:{secret:string}){return this.drive.provisionJournalKey(req.user,body?.secret);}
 @Post('staff-sync/assignments') @Header('Cache-Control','no-store') setAssignments(@Req() req:{user:AuthUser},@Body() b:{membershipId:string;assignments:unknown}){return this.drive.setTeacherAssignments(req.user,b?.membershipId,b?.assignments);}
 @Post('staff-sync/roster') @Header('Cache-Control','no-store') publishRoster(@Req() req:{user:AuthUser},@Body() b:{membershipId:string;records:unknown}){return this.drive.publishStaffRoster(req.user,b?.membershipId,b?.records);}
 @Get('staff-sync/roster') @Header('Cache-Control','no-store') readRoster(@Req() req:{user:AuthUser}){return this.drive.readStaffRoster(req.user);}
 @Post('staff-sync/proposals/verify') @Header('Cache-Control','no-store') verifyProposal(@Req() req:{user:AuthUser},@Body() b:{tag:string}){return this.drive.verifyStaffProposal(req.user,b?.tag);}
 @Get('staff-sync/proposals') @Header('Cache-Control','no-store') listProposals(@Req() req:{user:AuthUser},@Query('page') page?:string){return this.drive.listStaffProposals(req.user,page);}
 @Post('staff-sync/proposals') @Header('Cache-Control','no-store') submitProposal(@Req() req:{user:AuthUser},@Body() b:unknown){return this.drive.submitStaffMutation(req.user,b);}
 @Get('staff-sync/status') @Header('Cache-Control','no-store') staffSyncStatus(@Req() req:{user:AuthUser}){return this.drive.staffSyncStatus(req.user);}
 @Get('journal-key') @Header('Cache-Control','no-store') retrieveKey(@Req() req:{user:AuthUser}){return this.drive.retrieveJournalKey(req.user);}
 @Get('journal') journalList(@Req() req:{user:AuthUser},@Query('page') page?:string){return this.drive.journalList(req.user,page);}
 @Post('journal-writer/status') @Header('Cache-Control','no-store') writerStatus(@Req() req:{user:AuthUser},@Body() b:{secret?:string}){return this.drive.journalWriterStatus(req.user,b?.secret);}
 @Post('journal-writer/recover') @Header('Cache-Control','no-store') recoverWriter(@Req() req:{user:AuthUser},@Body() b:{password:string;generation:number;targetSecret:string;acknowledgement:string}){return this.drive.recoverAbandonedJournalWriter(req.user,b?.password,b?.generation,b?.targetSecret,b?.acknowledgement);}
 @Post('journal-writer/transfer') @Header('Cache-Control','no-store') transferWriter(@Req() req:{user:AuthUser},@Body() b:{secret:string;generation:number;targetDigest:string;queuesDrained:boolean}){return this.drive.transferJournalWriter(req.user,b?.secret,b?.generation,b?.targetDigest,b?.queuesDrained);}
 @Post('journal-writer') @Header('Cache-Control','no-store') claimWriter(@Req() req:{user:AuthUser},@Body() b:{secret:string}){return this.drive.claimJournalWriter(req.user,b?.secret);}
 @Post('journal') journalPut(@Req() req:{user:AuthUser},@Body() b:{digest:string;encrypted:string;writer:string;proposalTag?:string;generation?:number}){return this.drive.journalPut(req.user,b?.digest,b?.encrypted,b?.writer,b?.proposalTag,b?.generation);}
 @Get('journal/:id') journalGet(@Req() req:{user:AuthUser},@Param('id') id:string){return this.drive.journalGet(req.user,id);}
 @Post('disconnect') disconnect(@Req() req:{user:AuthUser}) { return this.drive.disconnect(req.user); }
}
