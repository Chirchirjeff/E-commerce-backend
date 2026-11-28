import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PrismaService } from '../prisma.service';

/**
 * Progressive account-lockout policy aligned with NIST SP 800-63B and
 * OWASP Authentication Cheat Sheet recommendations.
 *
 * Thresholds  (cumulative failures since last successful login)
 * ─────────────────────────────────────────────────────────────
 *  1 – 4   → no lockout, error returned immediately
 *  5 – 7   → locked for  5 minutes
 *  8 – 9   → locked for 20 minutes
 * 10 +     → locked for 60 minutes
 *
 * The counter is reset to 0 only on a successful authentication.
 * Every failed attempt while already locked simply extends no extra time
 * (the existing lockedUntil is kept); we just surface the remaining wait.
 *
 * All state is stored in the DB so the lockout survives server restarts
 * and cannot be bypassed by clearing browser storage, cookies, or tokens.
 */

/** Returned to callers that need to tell the UI how long to wait. */
export interface LockoutInfo {
  locked: boolean;
  /** Seconds remaining before the account unlocks (0 when not locked). */
  retryAfterSeconds: number;
}

/** Map: minimum attempt count → lockout duration in minutes */
const LOCKOUT_TIERS: [number, number][] = [
  [10, 60],
  [8, 20],
  [5, 5],
];

function lockoutMinutes(attempts: number): number {
  for (const [threshold, minutes] of LOCKOUT_TIERS) {
    if (attempts >= threshold) return minutes;
  }
  return 0;
}

/** Human-readable "X min Y sec" for the error message. */
function formatWait(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  if (m > 0 && s > 0) return `${m} min ${s} sec`;
  if (m > 0) return `${m} minute${m > 1 ? 's' : ''}`;
  return `${s} second${s !== 1 ? 's' : ''}`;
}

@Injectable()
export class LockoutService {
  constructor(private readonly prisma: PrismaService) {}

  // ─── Admin ────────────────────────────────────────────────────────────────

  /** Call BEFORE verifying the password. Throws if the account is locked. */
  async checkAdminLockout(adminId: string): Promise<void> {
    const row = await this.prisma.client.admin.findUnique({
      where: { id: adminId },
      select: { lockedUntil: true, loginAttempts: true },
    });
    if (!row) return;
    this.assertNotLocked(row.lockedUntil, row.loginAttempts);
  }

  /** Call AFTER a failed password check. Increments counter and locks if needed. */
  async recordAdminFailure(adminId: string): Promise<void> {
    const row = await this.prisma.client.admin.update({
      where: { id: adminId },
      data: { loginAttempts: { increment: 1 } },
      select: { loginAttempts: true, lockedUntil: true },
    });

    const minutes = lockoutMinutes(row.loginAttempts);
    if (minutes > 0) {
      // Only extend the lock — never shorten an existing one.
      const newLockedUntil = new Date(Date.now() + minutes * 60 * 1000);
      const currentLock = row.lockedUntil;
      if (!currentLock || newLockedUntil > currentLock) {
        await this.prisma.client.admin.update({
          where: { id: adminId },
          data: { lockedUntil: newLockedUntil },
        });
      }
    }
  }

  /** Call AFTER a successful password check. Resets counter and clears lock. */
  async recordAdminSuccess(adminId: string): Promise<void> {
    await this.prisma.client.admin.update({
      where: { id: adminId },
      data: { loginAttempts: 0, lockedUntil: null },
    });
  }

  // ─── User (sellers & buyers share the users table) ────────────────────────

  async checkUserLockout(userId: string): Promise<void> {
    const row = await this.prisma.client.user.findUnique({
      where: { id: userId },
      select: { lockedUntil: true, loginAttempts: true },
    });
    if (!row) return;
    this.assertNotLocked(row.lockedUntil, row.loginAttempts);
  }

  async recordUserFailure(userId: string): Promise<void> {
    const row = await this.prisma.client.user.update({
      where: { id: userId },
      data: { loginAttempts: { increment: 1 } },
      select: { loginAttempts: true, lockedUntil: true },
    });

    const minutes = lockoutMinutes(row.loginAttempts);
    if (minutes > 0) {
      const newLockedUntil = new Date(Date.now() + minutes * 60 * 1000);
      const currentLock = row.lockedUntil;
      if (!currentLock || newLockedUntil > currentLock) {
        await this.prisma.client.user.update({
          where: { id: userId },
          data: { lockedUntil: newLockedUntil },
        });
      }
    }
  }

  async recordUserSuccess(userId: string): Promise<void> {
    await this.prisma.client.user.update({
      where: { id: userId },
      data: { loginAttempts: 0, lockedUntil: null },
    });
  }

  // ─── Shared ───────────────────────────────────────────────────────────────

  /**
   * Throws a 401 when the account is currently locked, carrying a
   * structured retryAfterSeconds field the frontends use for countdown UI.
   *
   * We deliberately throw UnauthorizedException (401) rather than a 429 so
   * the status code is identical to a wrong-password failure — this prevents
   * enumeration: an attacker cannot distinguish "account locked" from
   * "wrong password" by the status code alone. The structured
   * retryAfterSeconds field inside the response body gives the genuine
   * client everything it needs to show a countdown timer.
   */
  private assertNotLocked(lockedUntil: Date | null, attempts: number): void {
    if (!lockedUntil) return;
    const remaining = Math.ceil((lockedUntil.getTime() - Date.now()) / 1000);
    if (remaining > 0) {
      throw new UnauthorizedException({
        message: `Account temporarily locked after too many failed attempts. Please try again in ${formatWait(remaining)}.`,
        retryAfterSeconds: remaining,
      });
    }
    // Lock has naturally expired — the next successful login will clear the
    // counter via recordAdminSuccess / recordUserSuccess.
  }

  /**
   * Returns lockout status for a given locked-until timestamp without throwing.
   * Useful for pre-flight checks that want to show UI state rather than error.
   */
  static lockoutInfo(lockedUntil: Date | null): LockoutInfo {
    if (!lockedUntil) return { locked: false, retryAfterSeconds: 0 };
    const remaining = Math.ceil((lockedUntil.getTime() - Date.now()) / 1000);
    if (remaining <= 0) return { locked: false, retryAfterSeconds: 0 };
    return { locked: true, retryAfterSeconds: remaining };
  }
}
