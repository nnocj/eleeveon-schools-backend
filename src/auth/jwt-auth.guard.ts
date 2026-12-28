/**
 * src/auth/jwt-auth.guard.ts
 * --------------------------------------------------------------------------
 * Passport JWT authentication guard.
 *
 * Important:
 * - delegates token extraction and verification to JwtStrategy;
 * - JwtStrategy validates the database user, account and active memberships;
 * - req.user receives the complete AuthenticatedSessionActor;
 * - does not manually decode or verify the token.
 */

import {
  ExecutionContext,
  Injectable,
  ForbiddenException,
  SetMetadata,
  UnauthorizedException,
} from "@nestjs/common";

import {
  AuthGuard,
} from "@nestjs/passport";

import { actorHasRestrictedPlatformRole } from "../common/roles";

export const RESTRICTED_PLATFORM_ACCESS = "eleeveon.restricted-platform-access";
export const AllowRestrictedPlatform = () => SetMetadata(RESTRICTED_PLATFORM_ACCESS, true);

@Injectable()
export class JwtAuthGuard extends AuthGuard(
  "jwt",
) {
  handleRequest<TUser = any>(
    error: any,
    user: TUser,
    info: any,
    context: ExecutionContext,
  ): TUser {
    if (error) {
      throw error;
    }

    if (!user) {
      const message =
        info?.name ===
        "TokenExpiredError"
          ? "Your session has expired. Please sign in again."
          : info?.message ||
            "Your session is invalid or no longer active.";

      throw new UnauthorizedException(
        message,
      );
    }

    if (actorHasRestrictedPlatformRole(user as any) &&
        !Reflect.getMetadata(RESTRICTED_PLATFORM_ACCESS, context.getHandler()) &&
        !Reflect.getMetadata(RESTRICTED_PLATFORM_ACCESS, context.getClass())) {
      throw new ForbiddenException("This internal role can access only its assigned operations workspace.");
    }
    return user;
  }
}