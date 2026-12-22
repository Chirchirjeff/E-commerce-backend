/**
 * Pickup stations and their delivery fees: the single source of truth.
 *
 * The fee a buyer is charged is always taken from this list on the server,
 * never from the request. The storefront and the mobile app carry a copy for
 * display; if a copy drifts, checkout is refused with the correct total rather
 * than charging the wrong amount.
 *
 * NOTE FOR THE BUSINESS: the fees below are the values that were already in
 * the storefront and app (KES 5 / 3 / 7). They look like test values. Set the
 * real stations and fees here (or move this list into the database) before
 * launch; no client release is needed for a fee change, only for a new or
 * renamed station.
 */
export interface PickupStation {
  id: string;
  label: string;
  /** Sent by clients as deliveryAddress; also used to recognise older clients. */
  address: string;
  city: string;
  state: string;
  zip: string;
  /** Delivery fee in whole KES, added to the item total. */
  fee: number;
}

export const PICKUP_STATIONS: readonly PickupStation[] = [
  {
    id: 'nairobi-cbd',
    label: 'Nairobi CBD',
    address: 'Nairobi CBD Pickup Point',
    city: 'Nairobi',
    state: 'Nairobi',
    zip: '00100',
    fee: 5,
  },
  {
    id: 'kasarani',
    label: 'Kasarani',
    address: 'Kasarani Pickup Point',
    city: 'Kasarani, Nairobi',
    state: 'Nairobi',
    zip: '00300',
    fee: 3,
  },
  {
    id: 'rongai',
    label: 'Rongai',
    address: 'Rongai Pickup Point',
    city: 'Rongai, Kajiado',
    state: 'Kajiado',
    zip: '00511',
    fee: 7,
  },
];

/**
 * Resolve the station for an order.
 *
 * - `pickupStationId` is what current clients send.
 * - Clients released before that field existed send only the station's
 *   address as `deliveryAddress`, so an exact address match is also accepted.
 * - Anything else is a free-text address (the multi-step web checkout), which
 *   carries no platform delivery fee: the seller confirms delivery afterwards.
 *
 * Returns `undefined` for "no station", and `null` when an id was given but is
 * not on the list (the caller should reject the request).
 */
export function resolvePickupStation(
  pickupStationId: string | null | undefined,
  deliveryAddress: string | null | undefined,
): PickupStation | null | undefined {
  if (pickupStationId) {
    return PICKUP_STATIONS.find((s) => s.id === pickupStationId) ?? null;
  }
  const address = (deliveryAddress ?? '').trim().toLowerCase();
  return PICKUP_STATIONS.find((s) => s.address.toLowerCase() === address);
}
