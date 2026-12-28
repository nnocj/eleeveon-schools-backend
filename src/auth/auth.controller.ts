import { Body, Controller, Get, Post, Req, Res, UseGuards, UnauthorizedException, ForbiddenException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AuthService, type AuthenticatedSessionActor } from './auth.service';
import { DurableSessionService } from './durable-session.service';
import { LoginDto, RegisterDto, GoogleChallengeDto, GoogleLoginDto, GoogleRegisterDto, GoogleLinkDto } from './dto/auth.dto';
import { JwtAuthGuard, AllowRestrictedPlatform } from './jwt-auth.guard';
import { SchoolsGoogleService } from './schools-google.service';
import { OfflineGrantService } from './offline-grant.service';

type AuthenticatedRequest = Request & { user: AuthenticatedSessionActor };
const COOKIE = 'eleeveon_refresh';
const GOOGLE_COOKIE = 'eleeveon_schools_google';
function cookieValue(req: Request, name = COOKIE): string | undefined {
  const match = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith(`${name}=`));
  if (!match) return undefined;
  try { return decodeURIComponent(match.slice(name.length + 1)); } catch { return undefined; }
}
function allowedOrigin(req: Request) {
  const origin = req.headers.origin;
  if (!origin) throw new ForbiddenException('Origin header required for session changes');
  const allowed = (process.env.ELEEVEON_ALLOWED_FRONTEND_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean);
  if (!allowed.includes(origin)) throw new ForbiddenException('Untrusted session origin');
}
function cookieOptions(req: Request) {
  // Cross-origin frontend/backend requires SameSite=None; production requires HTTPS.
  const crossSite = process.env.ELEEVEON_REFRESH_CROSS_SITE === '1';
  return { httpOnly: true as const, secure: process.env.NODE_ENV === 'production' || crossSite,
    sameSite: crossSite ? 'none' as const : 'lax' as const, path: '/auth' };
}
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService, private readonly sessions: DurableSessionService, private readonly offlineGrants: OfflineGrantService, private readonly google: SchoolsGoogleService) {}
  @Post('register') async register(@Body() dto: RegisterDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    allowedOrigin(req);
    const result = await this.authService.register(dto);
    return this.issueBrowserSession(result, req, res);
  }
  @Post('login') async login(@Body() dto: LoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    allowedOrigin(req);
    const result = await this.authService.login(dto);
    return this.issueBrowserSession(result, req, res);
  }
  @Post('google/challenge') async googleChallenge(@Body() dto: GoogleChallengeDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    allowedOrigin(req);
    res.setHeader('Cache-Control', 'no-store');
    const { nonce, browser, clientId } = await this.google.challenge(dto.purpose);
    res.cookie(GOOGLE_COOKIE, browser, { ...cookieOptions(req), maxAge: 5 * 60_000 });
    return { nonce, clientId };
  }
  @Post('google/login') async googleLogin(@Body() dto: GoogleLoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    allowedOrigin(req);
    res.setHeader('Cache-Control', 'no-store');
    const profile = await this.google.verify(dto.credential, cookieValue(req, GOOGLE_COOKIE), 'login');
    res.clearCookie(GOOGLE_COOKIE, cookieOptions(req));
    const result = await this.authService.loginWithGoogle(profile);
    return this.issueBrowserSession(result, req, res);
  }
  @Post('google/register') async googleRegister(@Body() dto: GoogleRegisterDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    allowedOrigin(req);
    res.setHeader('Cache-Control', 'no-store');
    const profile = await this.google.verify(dto.credential, cookieValue(req, GOOGLE_COOKIE), 'register');
    res.clearCookie(GOOGLE_COOKIE, cookieOptions(req));
    const result = await this.authService.registerWithGoogle(profile, dto);
    return this.issueBrowserSession(result, req, res);
  }
  @UseGuards(JwtAuthGuard)
  @Get('google/link/status') async googleLinkStatus(@Req() req: AuthenticatedRequest, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    return this.authService.googleLinkStatus(req.user);
  }
  @UseGuards(JwtAuthGuard)
  @Post('google/link/challenge') async googleLinkChallenge(@Req() req: AuthenticatedRequest, @Res({ passthrough: true }) res: Response) {
    allowedOrigin(req);
    res.setHeader('Cache-Control', 'no-store');
    const status = await this.authService.googleLinkStatus(req.user);
    if (status.linked) throw new ForbiddenException('A Google identity is already linked.');
    const { nonce, browser, clientId } = await this.google.linkChallenge(req.user.id, req.user.accountId);
    res.cookie(GOOGLE_COOKIE, browser, { ...cookieOptions(req), maxAge: 5 * 60_000 });
    return { nonce, clientId };
  }
  @UseGuards(JwtAuthGuard)
  @Post('google/link') async googleLink(@Body() dto: GoogleLinkDto, @Req() req: AuthenticatedRequest, @Res({ passthrough: true }) res: Response) {
    allowedOrigin(req);
    res.setHeader('Cache-Control', 'no-store');
    const profile = await this.google.verifyLink(dto.credential, cookieValue(req, GOOGLE_COOKIE), req.user.id, req.user.accountId);
    res.clearCookie(GOOGLE_COOKIE, cookieOptions(req));
    // No new session, account, membership, or offline grant is created here.
    return this.authService.linkGoogle(req.user, profile, dto.currentPassword);
  }
  private async issueBrowserSession<T extends { user: { id: string; accountId: string }; accessToken?: string }>(result: T, req: Request, res: Response) {
    const actor = result.user;
    if (!actor?.id || !actor?.accountId) throw new UnauthorizedException('Invalid authenticated user');
    const session = await this.sessions.issue(actor.accountId, actor.id, { userAgent: req.headers['user-agent'], ipAddress: req.ip });
    const bound = await this.authService.bindBrowserSession(result, session);
    res.setHeader('Cache-Control', 'no-store');
    res.cookie(COOKIE, session.refreshToken, { ...cookieOptions(req), expires: session.expiresAt });
    return bound;
  }
  @Post('refresh') async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    allowedOrigin(req);
    const secret = cookieValue(req);
    if (!secret) throw new UnauthorizedException('No refresh session');
    res.setHeader('Cache-Control', 'no-store');
    const session = await this.sessions.validate(secret);
    const result = await this.authService.refreshForUser(session.userId, session);
    if (result.user.accountId !== session.accountId) throw new UnauthorizedException('Session account changed');
    return this.authService.bindBrowserSession(result, session);
  }
  @Post('logout') async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    allowedOrigin(req);
    await this.sessions.revoke(cookieValue(req));
    res.clearCookie(COOKIE, cookieOptions(req));
    return { ok: true };
  }
  @UseGuards(JwtAuthGuard)
  @Post('offline-grant') offlineGrant(@Req() req: AuthenticatedRequest, @Body() body: { membershipId: string; licenseId: string; installationId: string }) {
    return this.offlineGrants.issue(req.user, body);
  }
  @UseGuards(JwtAuthGuard)
  @Get('renewable-entry') renewableEntry(@Req() req: AuthenticatedRequest) {
    return this.offlineGrants.renewableEntry(req.user);
  }
  @UseGuards(JwtAuthGuard)
  @Post('renewable-workspace') renewableWorkspace(@Req() req: AuthenticatedRequest, @Body() body: { membershipId: string; installationId: string }) {
    return this.offlineGrants.discoverRenewable(req.user, body);
  }
  @UseGuards(JwtAuthGuard)
  @Post('renewable-offline-grant') renewableOfflineGrant(@Req() req: AuthenticatedRequest, @Body() body: { membershipId: string; licenseId: string; installationId: string }) {
    return this.offlineGrants.issueRenewable(req.user, body);
  }
  @UseGuards(JwtAuthGuard)
  @Post('cloud-offline-grants') cloudOfflineGrants(@Req() req: AuthenticatedRequest, @Body() body: { installationId: string }) {
    return this.offlineGrants.issueCloud(req.user, body);
  }
  @UseGuards(JwtAuthGuard)
  @Get('deployment-context') deploymentContext(@Req() req: AuthenticatedRequest) { return this.authService.deploymentContext(req.user); }
  @UseGuards(JwtAuthGuard)
  @AllowRestrictedPlatform()
  @Get('me') me(@Req() req: AuthenticatedRequest) { return this.authService.me(req.user); }
}
