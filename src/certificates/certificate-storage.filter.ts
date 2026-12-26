import {ArgumentsHost,Catch,Logger} from "@nestjs/common";
import {BaseExceptionFilter} from "@nestjs/core";
import {Prisma} from "@prisma/client";

export function certificateStorageNeedsMigration(error: unknown): boolean {
  return !!error && typeof error==="object" && ["P2021","P2022","P1014"].includes(String((error as {code?:unknown}).code));
}
/** Only handle missing certificate schema with an actionable status. A genuine
 * database outage must never be rendered as a successful empty certificate list. */
@Catch(Prisma.PrismaClientKnownRequestError)
export class CertificateStorageFilter extends BaseExceptionFilter {
  private readonly logger = new Logger(CertificateStorageFilter.name);
  catch(error: Prisma.PrismaClientKnownRequestError, host: ArgumentsHost) {
    if (!certificateStorageNeedsMigration(error)) { super.catch(error,host); return; }
    this.logger.error("Certificate registry schema needs migration: "+error.code);
    const response=host.switchToHttp().getResponse();
    response.status(503).json({statusCode:503,code:"CERTIFICATE_STORAGE_SETUP_REQUIRED",message:"Certificate storage needs setup. Ask your administrator to apply the certificate database migration."});
  }
}
