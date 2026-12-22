import { Logger } from '@nestjs/common';

/**
 * Values that have appeared in example files or as code fallbacks. A token
 * signed with any of them can be forged by anyone who has read this
 * repository, so they are refused outright.
 */
const KNOWN_PLACEHOLDERS = new Set([
  'your-secret-key',
  'your-jwt-secret-here',
  'secret',
  'changeme',
]);

let warnedShort = false;

/**
 * The JWT signing secret, or an error if it is missing.
 *
 * There is deliberately no fallback: the API must refuse to start (and refuse
 * to verify tokens) without a real secret, rather than silently signing
 * sessions with a publicly known string.
 */
export function jwtSecret(): string {
  // Returned exactly as configured so existing sessions stay valid.
  const secret = process.env.JWT_SECRET;
  if (!secret?.trim() || KNOWN_PLACEHOLDERS.has(secret.trim().toLowerCase())) {
    throw new Error(
      'JWT_SECRET is not set (or is a placeholder). Generate one with: ' +
        `node -e "console.log(require('crypto').randomBytes(64).toString('base64'))"`,
    );
  }
  if (secret.length < 32 && !warnedShort) {
    warnedShort = true;
    new Logger('JwtSecret').warn(
      'JWT_SECRET is shorter than 32 characters. Rotate it to a longer random value.',
    );
  }
  return secret;
}
