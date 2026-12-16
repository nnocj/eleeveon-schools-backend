import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const BROWSER_SESSION_MS = 30 * 24 * 60 * 60 * 1000;

/** Fixed 30-day, revocable browser sessions. The opaque secret never reaches JS. */
@Injectable()
export class DurableSessionService {
  constructor(private readonly prisma: PrismaService) {}
  private hash(secret: string) { return createHash('sha256').update(secret).digest('hex'); }
  async issue(accountId: string, userId: string, metadata: { userAgent?: string; ipAddress?: string } = {}) {
    const secret = randomBytes(48).toString('base64url');
    const expiresAt = new Date(Date.now() + BROWSER_SESSION_MS);
    const record = await this.prisma.userSession.create({
      data: { accountId, userId, refreshTokenHash: this.hash(secret),
        userAgent: metadata.userAgent?.slice(0, 500), ipAddress: metadata.ipAddress?.slice(0, 100), expiresAt },
      select: { id: true },
    });
    return { refreshToken: `${record.id}.${secret}`, expiresAt, sessionId: record.id };
  }
  async validate(presented: string) {
    const [id, secret, extra] = presented.split('.');
    if (!id || id.length > 128 || !secret || extra !== undefined || !/^[A-Za-z0-9_-]{64}$/.test(secret))
      throw new UnauthorizedException('Invalid refresh session');
    const record = await this.prisma.userSession.findUnique({
      where: { id }, select: { userId: true, accountId: true, revokedAt: true, expiresAt: true, lastSeenAt: true, refreshTokenHash: true, user: { select: { active: true, account: { select: { status: true } } } } },
    });
    const hash = this.hash(secret);
    if (!record || record.revokedAt || !record.expiresAt || record.expiresAt.getTime() <= Date.now() ||
      !record.refreshTokenHash || record.refreshTokenHash.length !== hash.length ||
      !timingSafeEqual(Buffer.from(record.refreshTokenHash), Buffer.from(hash)) ||
      !record.user.active || record.user.account.status !== 'active') {
      throw new UnauthorizedException('Session revoked or expired');
    }
    if (!record.lastSeenAt || Date.now() - record.lastSeenAt.getTime() >= 15 * 60_000) {
      await this.prisma.userSession.updateMany({ where: { id, revokedAt: null, expiresAt: { gt: new Date() } }, data: { lastSeenAt: new Date() } });
    }
    // A fixed cookie avoids invalidating another tab or a retry after a lost response.
    // Only its hash is stored; expiration is never extended by refresh.
    return { userId: record.userId, accountId: record.accountId, expiresAt: record.expiresAt, sessionId: id };
  }
  async revoke(presented: string | undefined) {
    if (!presented) return;
    const [id, secret] = presented.split('.');
    if (!id || !secret) return;
    await this.prisma.userSession.updateMany({
      where: { id, refreshTokenHash: this.hash(secret), revokedAt: null },
      data: { revokedAt: new Date(), refreshTokenHash: null },
    });
  }
}
