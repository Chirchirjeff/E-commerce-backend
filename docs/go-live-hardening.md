# Go-live hardening: what changed and how to deploy it

Date: 22 December 2026 · Branch: `fix/go-live-hardening` in four repositories
(`E-commerce-backend`, `E-commerce-seller-onboard`, `E-commerce-webapp`, `Mall`).
The branch is stacked on `feat/legal-framework`, so it includes that work.

This is the follow-up to `Quza-Go-Live-Readiness-Report.pdf`. It fixes the
problems in that report that could be fixed in code without a business
decision. It does **not** make the platform ready for launch on its own: see
[What is still open](#what-is-still-open).

## Deploy in this order

1. **API first.** The new storefront and app send a field (`pickupStationId`)
   that the old API rejects. The new API accepts both old and new clients.
2. Set the new environment variables on the API host (next section) and
   redeploy. Check the log for `JWT_SECRET` or `MPESA_CALLBACK_SECRET` warnings.
3. Seller dashboard, then storefront. Until the seller dashboard is redeployed
   sellers get two "new sale" emails per order (one from the API, one from the
   old browser code). That is harmless.
4. The Android app can ship whenever its next build is made.
5. Run one sandbox payment end to end and one real low-value payment before
   telling anyone it is live.

No database migration is needed. Two new values appear in
`mpesa_transactions.status` (`PROCESSING`, `PAID_NO_ORDER`) and one new order
event type (`STOCK_SHORTFALL`); both columns are plain text.

## Settings to add on the API host

| Variable | Needed? | What it does |
|---|---|---|
| `JWT_SECRET` | Already required | The API now **refuses to start** if this is missing or a placeholder. Nothing to do if it is already set to a real value. |
| `MPESA_CALLBACK_SECRET` | Strongly recommended | A long random string. The API appends it to `MPESA_CALLBACK_URL` when it talks to Safaricom, so the callback address cannot be guessed. Leave `MPESA_CALLBACK_URL` as it is (ending in `/mpesa/callback`). |
| `OPS_ALERT_EMAIL` | Strongly recommended | Who is emailed when money was received but the order could not be created, or stock ran short on a paid order. Comma-separated for several people. |
| `MPESA_ENV` | Optional | `sandbox` to use Safaricom's sandbox. Anything else is production, as before. |
| `KYC_PRIVATE_STORAGE` | Optional, off by default | `true` stores new identity documents privately. Read [Identity documents](#identity-documents-optional-switch) first. |
| `MPESA_TRUST_CALLBACK_WITHOUT_QUERY` | Leave unset | Emergency switch for an outage of Safaricom's query API. |
| `MPESA_RECONCILE_DISABLED` | Leave unset | Turns off the once-a-minute check for unconfirmed payments. |

Generate a secret with:
`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`

## What changed in the API

### Payments

| Problem | Fix |
|---|---|
| The buyer's device set the amount and the item prices. | `MpesaService.priceOrder` computes the total from the products table (sale price only when lower than the regular price) plus the delivery fee from the server's station list. If the amount sent differs, the request is refused with HTTP 409 and the correct figure (`expectedAmount`, `itemsTotal`, `deliveryFee`). Nothing is charged. Order lines are saved with the server's prices. |
| Anyone could post a "payment succeeded" callback. | A callback is now only a prompt to look. Before an order is created or a payment is marked failed, the API asks Safaricom directly (STK query) what happened. A forged success creates nothing; a forged failure cannot cancel a real payment. `MPESA_CALLBACK_SECRET` additionally hides the address. |
| A confirmation arriving after the 5-minute timeout was thrown away. | `TIMEOUT` is no longer final. A late confirmation still creates the order. |
| A callback that never arrived left the payment unresolved for ever. | The status poll asks Safaricom itself after 15 seconds, and a background check runs every minute for 24 hours on anything unconfirmed. |
| Paid, but saving the order failed: marked "failed", nobody told. | New status `PAID_NO_ORDER`, an error log line starting `PAID BUT NO ORDER`, and an email to `OPS_ALERT_EMAIL`. The buyer is told not to pay again and to quote the order number. |
| Stock could go below zero; no stock check before charging. | Stock is checked before the STK push. At settlement stock is reduced only if enough remains; otherwise it is set to zero, the order gets a `STOCK_SHORTFALL` event, and the seller and operations are told. |
| The order could be attached to any account by sending a `buyerId`. | The buyer is taken from the session token. `buyerId` in the request is ignored. |
| Delivery fees lived only in the storefront and the app. | `src/delivery/pickup-stations.ts` is the single list. `GET /delivery/pickup-stations` serves it. Older clients that send only the station address are recognised. |
| Safaricom error details were returned to the buyer. | Logged only; the buyer gets a plain message. |
| A new Safaricom token was fetched for every request. | Cached until a minute before expiry. |
| Sellers were emailed about a sale only if their dashboard was open. | The API sends the "New sale" email when payment is confirmed. |
| Quantities could be fractions; an order could have no items. | Whole numbers 1–1000, 1–100 lines. |

**The fees in `pickup-stations.ts` are the values that were already in the
apps (KES 5, 3, 7). They look like test values. Set the real ones there.**

### Access control and privacy

| Problem | Fix |
|---|---|
| `GET /shops` showed every owner's name, login email and contact phone to anyone. | The public (and signed-in non-admins) get the shop profile only. Administrators still get the full record, so the admin Vendors page is unchanged. The public shop-link pages no longer return the owner either. |
| Any signed-in user could edit any shop (`PATCH`/`PUT /shops/:id`), including `ownerId` and `verificationStatus`. | Owner or administrator only, and only six profile fields are applied. `POST /shops` likewise ignores everything but the profile fields. |
| Any signed-in user could read any shop's sales figures. | `GET /shops/:id/stats` is owner or administrator only. |
| Any seller could delete another seller's product. | `DELETE /products/:id` and `GET /products/:id/can-delete` check ownership. |
| The "bought in the last 90 days" delete guard and the best-seller ranking never worked. | They looked for payment status `SUCCESS`; orders are stored as `PAID`. Both are accepted now. |
| Tokens were signed with `your-secret-key` if the secret was missing. | No fallback. Start-up fails with a clear message (`src/auth/jwt-secret.ts`). |
| A signed-in buyer could not edit delivery details on their own order. | `PATCH /orders/:id/delivery` now reads the session token. |

### Rate limiting (found while fixing, confirmed on the live API)

The limit meant for sign-in (10 requests a minute, 30 an hour, per address) was
applied to **every route**. A buyer browsing, the checkout screen polling every
3 seconds, and Safaricom's own callbacks were all subject to it.

- General limit: 240 a minute, 4,000 an hour.
- Strict limit (10 a minute, 30 an hour) on: all `/auth` routes except reading
  your own profile, starting a payment, and guest order lookup.
- No limit on the M-Pesa callback.

Limits are in `src/auth/throttle.constants.ts`.

### Other

- Security headers on every response; `X-Powered-By` removed; the blanket
  `Access-Control-Allow-Origin: *` removed, so only `ALLOWED_ORIGINS` applies.
- Request bodies and query strings are no longer written to the log on errors.

### Identity documents (optional switch)

With `KYC_PRIVATE_STORAGE=true`, newly uploaded identity documents and business
licences are stored without a public address. The database holds a reference
(`cld-private:…`), and the KYC endpoints return a signed link that expires after
five minutes. Existing records with public URLs keep working.

**This has unit tests but has not been run against the real Cloudinary
account.** Before relying on it:

1. Switch it on in a test deployment, submit a seller verification with one
   image and one PDF, and confirm both open from the admin dashboard.
2. Then move the existing documents:
   `npx ts-node --transpile-only prisma/scripts/make-kyc-docs-private.ts`
   (dry run), then `--apply --limit 1`, check that record, then `--apply`.
   Back up the database first.

## What changed in the other apps

**Seller dashboard**
- `/api/notify-seller` is deleted. It let anyone send email in Quzaurban's
  name. The `SMTP_*` variables are no longer used by this app and can be removed
  from its host; the `nodemailer` package is now unused.
- Session cookie is marked `Secure` on HTTPS.
- Middleware also covers `/collections`, `/categories` and `/settings`.
- The image optimiser no longer accepts local network addresses or plain HTTP
  hosts outside development.

**Storefront**
- Checkout sends `pickupStationId`.
- After Google sign-in, only same-site paths are followed.
- A client-side timeout no longer says the prompt "expired, try again"; it warns
  against paying twice.
- `robots.txt` added.

**Android app**
- Checkout sends `pickupStationId`.
- "No money was taken" is shown only when the buyer cancelled the prompt.

## How it was checked

- API unit tests: 124 of 127 pass (88 before, of which 8 failed). The 3
  failures are in `marketplace-categories.service.spec.ts`, predate this work
  and are unrelated (the test mocks no longer match the service). New tests
  cover pricing, forged callbacks, late and duplicate confirmations,
  reconciliation, shop ownership, the secret check and document links. Six
  scaffold test files that had never run now do.
- The API was started against the local database and exercised over HTTP:
  tampered amount (409), unknown station (400), fractional quantity (400),
  editing another seller's shop (403), deleting another seller's product (403),
  another shop's figures (403), public shop list without owner data.
- TypeScript checks pass in all four repositories.
- **Not done:** a real or sandbox M-Pesa payment. The Safaricom calls are
  mocked in tests. In particular the STK query's replies (result codes, and the
  error returned while the buyer has not yet answered) are handled as Safaricom
  documents them and need one sandbox run to confirm. Web and mobile apps were
  type-checked, not built or run.

## What is still open

From the readiness report, unchanged by this work:

- **Money out:** no seller payouts, commission, refunds, cancellation, or
  handling of return requests and disputes. No payment partner or legal
  structure for holding buyers' money.
- **Legal:** draft documents with unfilled blanks; company and contact details.
- **Admin dashboard:** the Orders, Payouts, Reports, Reviews and Products pages
  still call addresses that do not exist; per-permission checks on the server.
- **Sessions:** 30 minutes with no renewal; no account deletion.
- **Checkout:** the older multi-step web checkout still takes a free-text
  address and no delivery fee. Retire it or give it stations.
- **Unverified shops** can still take orders; `POST /shops` needs no
  verification.
- **Operations:** always-on hosting, own API domain, staging, monitoring,
  backups, SMS, push notifications, Android release signing and app ID.
- **Production data:** remove test shops and products, confirm no seeded
  default accounts exist, rotate secrets.
