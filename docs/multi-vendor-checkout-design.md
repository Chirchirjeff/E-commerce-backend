# Multi-Vendor Cart, Unified Checkout & Independent Vendor Fulfilment — Implementation Plan

Status: PROPOSED (awaiting approval). No code changes made yet.

## Current state (verified in code)

| Area | Today | Blocking the goal |
|---|---|---|
| Cart (Mall `src/state/bag.tsx`) | One global cart across all vendors, per-account AsyncStorage persistence | Nothing — already multi-vendor |
| Checkout (`ExpressCheckoutScreen.tsx`) | Filters bag to one `shopId`; one STK push per shop; hardcoded pickup fees | Per-shop payment boundary |
| `Order` (schema line 697) | `shopId` required, single; one `orderNumber` per order | No parent/child structure |
| `MpesaTransaction` (schema line 1047) | `orderId` unique 1:1 | One payment can map to only one order |
| Order creation | Happens in the M-Pesa callback from `callbackMetadata` (client-supplied items/prices/total, trusted) | No server-side recomputation |
| Delivery fees | None in backend; 3 hardcoded pickup points in the app | Needs per-vendor fee model |
| Escrow | `escrowStatus` string, set `HELD` once, never released; `Payout` model unused; 10% commission hardcoded in analytics | Full escrow engine is greenfield |
| Stock | Blind decrement in callback (can go negative); check-then-act race in `POST /orders` | Needs guarded decrement |
| Vendor isolation | Done well: `sellerShopIds(userId)`, `order.shop.ownerId` checks, buyer-contact stripping | Reusable as-is |

**Design principle: extend, don't duplicate.** The existing `Order` becomes the *vendor (child) order* — it already is per-shop with its own items, events, fulfillment machine, returns and disputes. We add a `ParentOrder` above it and an escrow ledger beside it. The cart stays client-side (it already works multi-vendor); we add a server-side **quote** endpoint for authoritative pricing.

---

## 1. Database changes (Prisma + migration)

### New models

```prisma
model ParentOrder {
  id            String   @id @default(uuid())
  parentNumber  String   @unique      // QZP-<seq>, distinct series from QZ
  trackingToken String   @unique      // guest tracking
  buyerId       String?
  buyer         User?   @relation(...)
  // Buyer snapshot
  customerName  String
  customerEmail String?
  customerPhone String
  deliveryName  String?
  deliveryPhone String?
  deliveryAddress String?   // shared home-delivery address
  deliveryCity  String?
  deliveryState String?
  deliveryZip   String?
  // Money
  itemsTotal     Float    // Σ child itemsSubtotal
  deliveryTotal  Float    // Σ child deliveryFee
  platformFee    Float    // platform-level charge if any (0 initially)
  grandTotal     Float    // what the single M-Pesa payment equals
  paymentStatus  String   @default("PENDING")  // PAID / REFUNDED / PARTIALLY_REFUNDED
  status         String   @default("PENDING")  // PENDING / PROCESSING / PARTIALLY_FULFILLED / COMPLETED / PARTIALLY_CANCELLED / CANCELLED
  children       Order[]                // back-relation
  allocations    EscrowAllocation[]
  mpesaTransaction MpesaTransaction?
  createdAt/updatedAt
  @@index([buyerId]) @@index([paymentStatus])
  @@map("parent_orders")
}

model EscrowAllocation {
  id              String  @id @default(uuid())
  order           Order   @relation(...)        // the child order — unique
  orderId         String  @unique
  parentOrderId   String
  parentOrder     ParentOrder @relation(...)
  shopId          String
  shop            Shop    @relation(...)
  itemsSubtotal   Float   // vendor goods value
  deliveryFee     Float   // vendor delivery fee
  commissionAmount Float  // platform commission on goods subtotal
  netToVendor      Float   // itemsSubtotal - commission (+ deliveryFee handling per config)
  status          String  @default("HELD")
  // HELD → RELEASE_READY → RELEASED ; REFUND_PENDING → REFUNDED ; PARTIALLY_REFUNDED
  heldAt          DateTime @default(now())
  releaseEligibleAt DateTime?   // set on fulfilment completion (+ return window)
  releasedAt      DateTime?
  refundedAmount  Float   @default(0)
  payoutId        String?  // links to Payout when settled
  @@index([shopId]) @@index([parentOrderId]) @@index([status])
  @@map("escrow_allocations")
}
```

### Altered models

- **Order** (child): add `parentOrderId String?` (nullable — legacy single-shop orders and the unchanged direct storefront path keep working), `vendorOrderNumber String? @unique` (per-vendor reference, e.g. `QZ-…-V1`), `deliveryFee Float @default(0)`, `itemsSubtotal Float`, `deliveryMode String?` (`HOME` | `PICKUP`), `pickupPoint String?`, `commissionAmount Float @default(0)`.
- **MpesaTransaction**: add `parentOrderId String? @unique` + relation. New unified payments link to the parent; legacy `orderId` link retained for the single-shop path.
- **Shop**: add `supportsHomeDelivery Boolean @default(true)`, `homeDeliveryFee Float @default(0)`, `supportsPickup Boolean @default(true)`, `pickupFee Float @default(0)`, `pickupAddress String?`, `returnWindowDays Int @default(7)`. (Vendors manage these via seller app later; defaults keep current behaviour.)
- Commission rate: `PlatformSettings` key `commission_rate` (default 0.10) — already a key/value table.

One migration: `20261201xxxxxx_add_parent_orders_and_escrow`.

---

## 2. API changes

### Quote (server-authoritative pricing — also fixes the trust gap)

`POST /checkout/quote` (public):

```json
{
  "items": [{ "productId": "...", "quantity": 2 }]
}
```
returns per-shop groups with DB prices (`salePrice ?? price`), stock, `itemsSubtotal`, `deliveryOptions` (`home: {fee}` and/or `pickup: {fee, address}`), `itemsTotal`, `platformFee`, `grandTotalEstimate`.

### Initiate payment

`POST /mpesa/mall-stk-push` (public, mirrors existing `/mpesa/stk-push`):

```json
{
  "phoneNumber": "...",
  "customerName": "...",
  "customerEmail": null,
  "customerPhone": "...",
  "deliveryAddress": "...",
  "groups": [
    { "shopId": "...", "deliveryMode": "HOME|PICKUP", "pickupPoint": null,
      "items": [{ "productId": "...", "quantity": 1 }] }
  ],
  "buyerId": null
}
```
The service re-quotes server-side, computes `grandTotal`, reserves a `parentNumber`, and pushes **one** STK Push for that amount. Item prices and totals are never taken from the client. The full quote snapshot is stored on the transaction (`callbackMetadata`), as today.

`POST /mpesa/callback` — unchanged route, new branch when the transaction is a mall payment.

### Parent order endpoints (new `parent-orders` module)

- `GET /parent-orders/mine` — buyer's consolidated history.
- `GET /parent-orders/:id` (buyer or `?trackingToken=`) — parent + children with per-vendor `fulfillmentStatus`, `deliveryStatus`, `escrowStatus` (buyer-safe fields only).
- `POST /parent-orders/public/lookup` — order-number + phone lookup (guest).

### Child (vendor) orders

All existing seller endpoints (`/orders/seller/*`, fulfillment, dispatch) work unchanged — they already scope by shop ownership. Additions:
- `GET /orders/seller/list?parentOrderId=` filter.
- `GET /orders/seller/:id/escrow` — the vendor's allocation: held amount, commission, release eligibility.
- Cancellation of a child (`fulfillmentStatus → CANCELLED`) now also: restocks items (guarded), sets that child's allocation to `REFUND_PENDING`, leaves siblings untouched; parent rolls up to `PARTIALLY_CANCELLED` / derives overall status.

### Escrow / settlement

- On child `COMPLETED` (+ `returnWindowDays` elapse with no open return) → allocation `RELEASE_READY` (scheduled sweeper or lazy evaluation on read).
- `Payout` creation per shop per allocation (admin-triggered initially, B2C disbursement later): marks allocation `RELEASED`, records `payoutId`.
- Partial refunds: `refundedAmount` on the allocation; parent `PARTIALLY_REFUNDED`.

---

## 3. M-Pesa callback (the critical path)

Single `prisma.$transaction`:
1. Idempotency: lock on `MpesaTransaction` (`checkoutRequestId`, status `PENDING` → in-flight guard; re-delivered callbacks after `SUCCESS` no-op).
2. Verify amount vs stored quote.
3. Create `ParentOrder` (paid, `PAID`).
4. Per group: create child `Order` (own `orderNumber`, `paymentStatus: PAID`, `fulfillmentStatus: NEW`, `escrowStatus: HELD`, `deliveryMode`, `deliveryFee`), `OrderItem`s, `EscrowAllocation`, `ORDER_PLACED` + vendor notification event.
5. Stock: `updateMany({ where: { id, stockQuantity: { gte: qty } }, data: { stockQuantity: { decrement: qty } } })` — abort the whole transaction if any update hits 0 rows (prevents oversell, unlike today).
6. Link transaction to parent; mark `SUCCESS`.

Failure of any step rolls back everything; transaction status handling distinguishes "M-Pesa failed" (FAILED/CANCELLED) from "order creation failed after payment" (flagged for manual reconciliation rather than silently marking FAILED — fixes an existing gap).

---

## 4. Mall app changes

| File | Change |
|---|---|
| `src/screens/BagScreen.tsx` | One **Checkout** button for the whole cart (all groups); per-shop checkout buttons removed |
| **new** `UnifiedCheckoutScreen.tsx` | All vendor groups on one screen; per-vendor delivery choice (home/pickup via quote API); cost breakdown: per-shop subtotals + delivery fees, platform fee, grand total; one M-Pesa prompt |
| `src/screens/CheckoutScreens.tsx` | On SUCCESS: `bag.clear()`, navigate to new **ParentOrderScreen** |
| **new** `ParentOrderScreen.tsx` | Parent summary + per-vendor child cards, each tappable into the existing order timeline |
| `src/screens/OrderScreens.tsx` | Orders list grouped by parent purchase; child order view gains its vendor order number |
| `src/api/types.ts`, `client.ts` | New types (`QuoteResponse`, `ParentOrder`) and endpoint keys |
| Navigation (`Navigator.tsx`, `App.tsx`) | Routes for the new screens; `Checkout` route changes from `{shopId}` to whole-cart |
| `src/utils/checkout.ts` | `shopGroup` retained; the per-shop comment/constraint removed |

Buy-now stays as a degenerate one-group unified checkout. Single-shop storefront flows elsewhere (webapp) are untouched.

---

## 5. Escrow independence (requirement F)

- Each child order has exactly one `EscrowAllocation`. Vendor A's allocation reaches `RELEASE_READY`/`RELEASED` purely on Vendor A's child's fulfilment — the parent's status is never a release condition.
- Undelivered/cancelled child → its allocation stays `HELD`/`REFUND_PENDING`.
- Commission is computed per allocation at payment time (rate from `PlatformSettings`), so settlement math is deterministic.
- Actual money movement (M-Pesa B2C) is out of scope for this phase; allocations become `RELEASE_READY` and `Payout` records are created — settlement execution follows configured banking arrangements.

---

## 6. Edge cases handled

- **Duplicate callbacks**: status-guard + unique links; second delivery no-ops.
- **Partial vendor cancellation**: only that child restocks/refunds; siblings continue.
- **Payment failure / timeout**: existing status polling + timeout behaviour retained; no orders created.
- **Stock exhaustion mid-checkout**: quote re-validated at push time and guarded decrement in callback; buyer gets a clear error before paying.
- **Vendor access isolation**: unchanged ownership checks; vendors only ever see their child (their `Order`), never siblings or the parent's financial detail.
- **Guests**: parent `trackingToken` lookup mirrors the existing child flow.

---

## 7. Tests (Jest, backend `*.spec.ts` convention)

1. Quote: price recomputation, stock validation, per-shop fees.
2. Callback: creates parent + N children + allocations atomically; **idempotent** on replay; amount mismatch rejected; stock guard aborts.
3. Fulfilment independence: child A completes, child B cancelled — escrow states diverge; parent rolls up correctly.
4. Vendor isolation: vendor cannot read sibling child or parent financials.
5. Partial cancellation restock and refund-pending transition.

---

## 8. What is deliberately NOT changed

- Existing per-shop STK path (`/mpesa/stk-push`) and webapp storefront checkout — kept working (buy-now, direct storefront).
- `Order` fulfillment state machine, returns, disputes — reused as-is for children.
- Cart state management in the app (already multi-vendor).
- M-Pesa Daraja credentials/transport — only a new payload branch.

## 9. Open questions

1. **Delivery fees**: per-shop flat fees (as modelled above) OK, or distance/zone-based pricing now?
2. **Home delivery**: one address for all HOME vendors (as proposed), or per-vendor addresses?
3. **Refund execution**: this phase records refund state only (no B2C disbursement). Confirm.
4. **Commission**: keep 10% flat, applied to goods subtotal only (delivery fee passed through to vendor)?

Implementation order once approved: migration & schema → quote + mall-stk-push + callback → parent-orders API → escrow engine → Mall app screens → tests.
