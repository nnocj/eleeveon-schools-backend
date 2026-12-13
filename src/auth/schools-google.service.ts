import { Injectable, ServiceUnavailableException, UnauthorizedException, HttpException, HttpStatus } from "@nestjs/common";
import { createHash, randomBytes } from "node:crypto";
import { OAuth2Client } from "google-auth-library";
import { PrismaService } from "../prisma/prisma.service";

export type SchoolsGoogleProfile = { subject: string; email: string; fullName: string; emailAuthoritative: boolean };
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const random = () => randomBytes(32).toString("base64url");
const validRandom = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);

@Injectable()
export class SchoolsGoogleService {
  private readonly verifier = new OAuth2Client();
  constructor(private readonly prisma: PrismaService) {}

  private clientId() {
    const clientId = process.env.SCHOOLS_GOOGLE_CLIENT_ID?.trim();
    if (process.env.SCHOOLS_GOOGLE_AUTH_ENABLED !== "true" ||
        !clientId || !clientId.endsWith(".apps.googleusercontent.com"))
      throw new ServiceUnavailableException("Google sign-in is not enabled.");
    return clientId;
  }

  async challenge(purpose: "login" | "register") {
    if (purpose !== "login" && purpose !== "register")
      throw new UnauthorizedException("Invalid Google authentication purpose.");
    return this.createChallenge(purpose);
  }

  private linkPurpose(userId: string, accountId: string) {
    if (process.env.SCHOOLS_GOOGLE_LINK_ENABLED !== "true")
      throw new ServiceUnavailableException("Google account linking is not enabled.");
    return `link:${hash(JSON.stringify([userId, accountId]))}`;
  }

  async linkChallenge(userId: string, accountId: string) {
    const purpose = this.linkPurpose(userId, accountId);
    this.clientId();
    // Distributed fixed-window limit: at most five password-proof challenges
    // per authenticated user per 15 minutes, across all backend instances.
    const now = Date.now();
    const windowMs = 15 * 60_000;
    const windowStart = Math.floor(now / windowMs) * windowMs;
    const key = hash(JSON.stringify([userId, windowStart]));
    const rate = await this.prisma.schoolsGoogleLinkRate.upsert({
      where: { key },
      create: { key, attempts: 1, expiresAt: new Date(windowStart + windowMs) },
      update: { attempts: { increment: 1 } },
    });
    if (rate.attempts > 5)
      throw new HttpException("Too many linking attempts. Try again in 15 minutes.", HttpStatus.TOO_MANY_REQUESTS);
    await this.prisma.schoolsGoogleLinkRate.deleteMany({ where: { expiresAt: { lte: new Date(now - 24 * 60 * 60_000) } } });
    return this.createChallenge(purpose);
  }

  async verifyLink(credential: string, browser: string | undefined, userId: string, accountId: string) {
    return this.verifyChallenge(credential, browser, this.linkPurpose(userId, accountId));
  }

  private async createChallenge(purpose: string) {
    const clientId = this.clientId();
    const nonce = random();
    const browser = random();
    const now = new Date();
    await this.prisma.schoolsGoogleChallenge.deleteMany({ where: { expiresAt: { lte: now } } });
    await this.prisma.schoolsGoogleChallenge.create({ data: {
      nonceHash: hash(nonce), browserHash: hash(browser), purpose,
      expiresAt: new Date(now.getTime() + 5 * 60_000),
    } });
    return { nonce, browser, clientId };
  }

  async verify(credential: string, browser: string | undefined, purpose: "login" | "register"): Promise<SchoolsGoogleProfile> {
    if (purpose !== "login" && purpose !== "register")
      throw new UnauthorizedException("Invalid Google authentication purpose.");
    return this.verifyChallenge(credential, browser, purpose);
  }

  private async verifyChallenge(credential: string, browser: string | undefined, purpose: string): Promise<SchoolsGoogleProfile> {
    const audience = this.clientId();
    if (!validRandom(browser) || typeof credential !== "string" || credential.length > 12000)
      throw new UnauthorizedException("Google sign-in expired. Start again.");
    let claims;
    try {
      claims = (await this.verifier.verifyIdToken({ idToken: credential, audience })).getPayload();
    } catch {
      throw new UnauthorizedException("Google identity could not be verified.");
    }
    const nonce = (claims as { nonce?: unknown } | undefined)?.nonce;
    if (!claims || !validRandom(nonce) || !claims.sub || claims.sub.length > 255 ||
        !["accounts.google.com", "https://accounts.google.com"].includes(claims.iss) ||
        claims.aud !== audience || claims.email_verified !== true || !claims.email)
      throw new UnauthorizedException("Google identity could not be verified.");
    const email = claims.email.trim().toLowerCase();
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      throw new UnauthorizedException("Google email is unavailable.");
    // Single atomic consume across replicas. Bind to the initiating browser and operation.
    const consumed = await this.prisma.schoolsGoogleChallenge.deleteMany({ where: {
      nonceHash: hash(nonce), browserHash: hash(browser), purpose, expiresAt: { gt: new Date() },
    } });
    if (consumed.count !== 1) throw new UnauthorizedException("Google sign-in expired. Start again.");
    const fullName = (claims.name || email.split("@")[0]).trim().slice(0, 200) || "Google user";
    // Google is not authoritative for third-party email addresses without a hosted domain.
    const emailAuthoritative = email.endsWith("@gmail.com") || Boolean(claims.hd);
    return { subject: claims.sub, email, fullName, emailAuthoritative };
  }
}
