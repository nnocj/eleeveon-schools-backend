import { ArgumentsHost, Catch, Logger } from "@nestjs/common";
import { BaseExceptionFilter } from "@nestjs/core";
import { Prisma } from "@prisma/client";

/** A database error is never equivalent to an empty tutorial catalogue. */
export function tutorialDatabaseNeedsSetup(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: unknown; meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown } } } };
  if (["P2021", "P2022", "P1014"].includes(String(e.code))) return true;
  // PostgreSQL undefined table/column; insufficient privilege is a different issue.
  return e.code === "P2010" &&
    ["42P01", "42703"].includes(String(e.meta?.code ?? e.meta?.driverAdapterError?.cause?.originalCode));
}

@Catch(Prisma.PrismaClientKnownRequestError)
export class TutorialDatabaseFilter extends BaseExceptionFilter {
  private readonly logger = new Logger(TutorialDatabaseFilter.name);
  catch(error: Prisma.PrismaClientKnownRequestError, host: ArgumentsHost) {
    if (!tutorialDatabaseNeedsSetup(error)) {
      super.catch(error, host);
      return;
    }
    this.logger.error("Hub tutorial database schema needs setup: " + error.code);
    // No SQL strings, database connection details, tokens or row data in clients.
    const response = host.switchToHttp().getResponse();
    response.status(503).json({
      statusCode: 503,
      code: "HUB_TUTORIAL_DATABASE_SETUP_REQUIRED",
      message: "Tutorial storage needs database setup. Ask your administrator to apply the Hub tutorial database migration.",
    });
  }
}
