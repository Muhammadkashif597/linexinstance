import { createClerkClient, verifyToken } from '@clerk/backend';
import type { NextFunction, Request, Response } from 'express';
import type { PublicAppConfig } from '../src/types/spot.js';
import { isEmailAllowed, parseAllowedEmails } from '../src/utils/spotFleet.js';

export interface AuthedRequest extends Request {
  operatorEmail?: string | null;
  operatorFullName?: string | null;
  clerkUserId?: string | null;
}

interface CachedUserEmails {
  emails: string[];
  primaryEmail: string | null;
  fullName: string | null;
  expiresAt: number;
}

const USER_CACHE_TTL_MS = 30_000;
const userEmailCache = new Map<string, CachedUserEmails>();

export function getClerkPublishableKey(): string | null {
  const key =
    process.env.CLERK_PUBLISHABLE_KEY?.trim() ||
    process.env.VITE_CLERK_PUBLISHABLE_KEY?.trim() ||
    '';
  return key || null;
}

export function getClerkSecretKey(): string | null {
  const key = process.env.CLERK_SECRET_KEY?.trim() || '';
  return key || null;
}

export function isClerkEnabled(): boolean {
  return Boolean(getClerkPublishableKey() && getClerkSecretKey());
}

export function getAllowedOperatorEmails(): string[] {
  return parseAllowedEmails(process.env.ALLOWED_USER_EMAILS);
}

export function isAwsConfigured(): boolean {
  return Boolean(
    process.env.AWS_ACCESS_KEY_ID?.trim() &&
      process.env.AWS_SECRET_ACCESS_KEY?.trim() &&
      process.env.AWS_LAUNCH_TEMPLATE_ID?.trim()
  );
}

export function getPublicAppConfig(): PublicAppConfig {
  const publishableKey = getClerkPublishableKey();
  return {
    clerkPublishableKey: publishableKey,
    clerkEnabled: isClerkEnabled(),
    awsConfigured: isAwsConfigured(),
  };
}

export function getMissingClerkEnvVars(): string[] {
  const missing: string[] = [];
  if (!getClerkPublishableKey()) missing.push('CLERK_PUBLISHABLE_KEY');
  if (!getClerkSecretKey()) missing.push('CLERK_SECRET_KEY');
  return missing;
}

async function resolveVerifiedUserEmails(
  userId: string,
  secretKey: string
): Promise<{ emails: string[]; primaryEmail: string | null; fullName: string | null }> {
  const now = Date.now();
  const cached = userEmailCache.get(userId);
  if (cached && cached.expiresAt > now) {
    return {
      emails: cached.emails,
      primaryEmail: cached.primaryEmail,
      fullName: cached.fullName,
    };
  }

  const clerk = createClerkClient({ secretKey });
  const user = await clerk.users.getUser(userId);

  const verifiedEmails = user.emailAddresses
    .filter((addr) => addr.verification?.status === 'verified')
    .map((addr) => addr.emailAddress.toLowerCase());

  const allEmails = user.emailAddresses.map((addr) => addr.emailAddress.toLowerCase());
  const effectiveEmails = verifiedEmails.length > 0 ? verifiedEmails : allEmails;

  const primaryObj = user.emailAddresses.find(
    (addr) => addr.id === user.primaryEmailAddressId
  );
  const primaryEmail = primaryObj
    ? primaryObj.emailAddress.toLowerCase()
    : effectiveEmails[0] ?? null;

  const fullName =
    [user.firstName, user.lastName].filter(Boolean).join(' ').trim() ||
    user.username?.trim() ||
    null;

  userEmailCache.set(userId, {
    emails: effectiveEmails,
    primaryEmail,
    fullName,
    expiresAt: now + USER_CACHE_TTL_MS,
  });

  if (userEmailCache.size > 200) {
    for (const [k, v] of userEmailCache.entries()) {
      if (v.expiresAt <= now) userEmailCache.delete(k);
    }
  }

  return { emails: effectiveEmails, primaryEmail, fullName };
}

export async function requireAllowedOperator(
  req: AuthedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const secretKey = getClerkSecretKey();
  const publishableKey = getClerkPublishableKey();

  if (!secretKey) {
    // Fail-closed: never allow controlling live AWS EC2 without Clerk configured
    if (isAwsConfigured()) {
      res.status(503).json({
        code: 'CLERK_REQUIRED',
        error:
          'Add CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY in Secrets to sign in before controlling live AWS instances.',
      });
      return;
    }
    // Pure local sandbox preview before AWS/Clerk secrets are configured
    req.operatorEmail = null;
    req.clerkUserId = null;
    next();
    return;
  }

  const authHeader = req.headers.authorization;
  const token =
    authHeader && authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : null;

  if (!token) {
    res.status(401).json({
      code: 'AUTH_REQUIRED',
      error: 'Sign in with your authorized email account to access SpotPulse.',
      clerkConfigured: Boolean(publishableKey),
    });
    return;
  }

  try {
    const payload = await verifyToken(token, { secretKey });
    const userId = typeof payload.sub === 'string' ? payload.sub : null;
    if (!userId) {
      res.status(401).json({
        code: 'INVALID_SESSION',
        error: 'Session token is missing a valid user subject.',
      });
      return;
    }

    const { emails, primaryEmail, fullName } = await resolveVerifiedUserEmails(
      userId,
      secretKey
    );
    const allowlist = getAllowedOperatorEmails();

    // If ALLOWED_USER_EMAILS is configured, enforce it in addition to Clerk user existence.
    // Otherwise, every user manually created in Clerk is permitted.
    if (allowlist.length > 0 && !isEmailAllowed(emails, allowlist)) {
      res.status(403).json({
        code: 'NOT_ALLOWLISTED',
        error: 'Your email account is not authorized to access this console.',
        email: primaryEmail,
      });
      return;
    }

    req.operatorEmail = primaryEmail;
    req.operatorFullName = fullName;
    req.clerkUserId = userId;
    next();
  } catch {
    res.status(401).json({
      code: 'INVALID_TOKEN',
      error: 'Your Clerk session expired or is invalid. Please sign in again.',
    });
  }
}
