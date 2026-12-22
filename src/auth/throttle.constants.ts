/**
 * Rate limits, per client address.
 *
 * GENERAL applies to every route by default. It is sized for real use: a
 * storefront page makes several API calls, and the checkout screen polls
 * payment status every 3 seconds.
 *
 * STRICT is for routes an attacker would hammer: sign-in, codes, password
 * reset, starting a payment, and guessing an order's phone number.
 */
export const GENERAL_THROTTLE = {
  burst: { ttl: 60_000, limit: 240 },
  hourly: { ttl: 3_600_000, limit: 4_000 },
};

export const STRICT_THROTTLE = {
  burst: { ttl: 60_000, limit: 10 },
  hourly: { ttl: 3_600_000, limit: 30 },
};
