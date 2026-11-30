import { Controller, Header, Get, Post, Body, Param, Query, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { AuthUser } from '../common/auth-user';
import { DriveService } from './drive.service';
@Controller('drive-connection')
@UseGuards(JwtAuthGuard)
export class DriveController {
 constructor(private readonly drive: DriveService) {}
 @Post('recovery/verify') verifyRecovery(@Req() req:{user:AuthUser}, @Body() body:{password:string;accountId:string}) { return this.drive.verifyRecovery(req.user,body?.password,body?.accountId); }
 @Get('status') status(@Req() req:{user:AuthUser}) { return this.drive.status(req.user); }
 @Post('begin') begin(@Req() req:{user:AuthUser}) { return this.drive.begin(req.user); }
 @Post('complete') complete(@Req() req:{user:AuthUser}, @Body() body:{code:string;state:string}) { return this.drive.complete(req.user,body?.code,body?.state); }
 @Post('validate') validate(@Req() req:{user:AuthUser}) { return this.drive.validate(req.user); }
 @Get('backups') list(@Req() req:{user:AuthUser}) { return this.drive.listBackups(req.user); }
 @Get('backups/:id') download(@Req() req:{user:AuthUser}, @Param('id') id:string) { return this.drive.downloadBackup(req.user,id); }
 @Post('backups') upload(@Req() req:{user:AuthUser}, @Body() body:{encrypted:string}) { return this.drive.uploadBackup(req.user,body?.encrypted); }
 @Post('transfers/start') startTransfer(@Req() req:{user:AuthUser},@Body() b:{size:number}) {return this.drive.startTransfer(req.user,b?.size);}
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
