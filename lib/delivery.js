// Delivery helpers shared by the browser and the server (028/029). Pure
// functions only: nothing here reads the database. Pricing lives in
// lib/delivery-server.js.

import { formatNaira } from '@/lib/pricing'

export const FULFILMENT_METHODS = ['delivery', 'pickup']

// How door delivery is priced in a state (031):
//   fixed  the chosen area's price, paid at checkout (Oyo/Ibadan)
//   quote  agreed with the customer by call or WhatsApp after the order
export const PRICING_MODES = ['fixed', 'quote']

// How a door-delivery price is applied to an order (036), chosen by the admin:
//   per_order  the area's price once, whatever is in the cart
//   per_item   the area's price for every item; a product with its own
//              delivery fee per item uses that instead
export const DELIVERY_FEE_MODES = ['per_order', 'per_item']
export const normalizeFeeMode = (v) => (v === 'per_item' ? 'per_item' : 'per_order')

// How many items a cart line counts as when delivery is charged per item.
// Pieces count one each. A weighed line (kg) is one item however much it
// weighs: 8.7 kg of meat is one parcel, and 8.7 × the area's price would be
// nonsense.
export function deliveryUnits(quantity, unitType) {
  if (unitType === 'kg') return 1
  const n = Math.round(Number(quantity) || 0)
  return n > 0 ? n : 0
}

// The door-delivery fee for an order at an area's price (036).
//   lines: [{ quantity, unit_type, delivery_fee_per_item }] — the product's
//          own fee is only used per item
// Returns { fee, mode, rate, units, custom } where custom says a product's
// own fee was used (so "rate × units" alone doesn't explain the total).
// With no lines (nothing to count yet) per-item charges as one item.
export function doorDeliveryFee({ mode, areaFee, lines = [] }) {
  const rate = Number(areaFee) || 0
  const feeMode = normalizeFeeMode(mode)
  if (feeMode === 'per_order') {
    return { fee: rate, mode: feeMode, rate, units: null, custom: false }
  }
  let fee = 0
  let units = 0
  let custom = false
  for (const line of lines) {
    const n = deliveryUnits(line.quantity, line.unit_type)
    const own = line.delivery_fee_per_item
    const each = own === null || own === undefined || own === '' ? rate : Number(own)
    if (each !== rate) custom = true
    fee += each * n
    units += n
  }
  if (units === 0) return { fee: rate, mode: feeMode, rate, units: 1, custom: false }
  return { fee: Math.round(fee * 100) / 100, mode: feeMode, rate, units, custom }
}

// A delivery order whose fee is still to be agreed with the customer.
export const isQuoteDelivery = (order) =>
  order?.fulfilment_method !== 'pickup' && order?.delivery?.pricing === 'quote'

// What an order's delivery line says, everywhere it's shown. A quote order
// carries shipping_fee 0 until staff agree the fee — it must never read
// "Free", which is a promise the shop hasn't made.
export function deliveryFeeLabel(order) {
  if (isQuoteDelivery(order)) return 'To be agreed'
  const fee = Number(order?.shipping_fee)
  if (!Number.isFinite(fee)) return null
  return fee === 0 ? 'Free' : formatNaira(fee)
}

// A Nigerian phone number as wa.me wants it: "0803 123 4567" or
// "+234 803 123 4567" → "2348031234567". Null when it doesn't look like one.
export function waDigits(phone) {
  let d = String(phone || '').replace(/\D/g, '')
  if (d.startsWith('0') && d.length === 11) d = `234${d.slice(1)}`
  return d.length >= 10 && d.length <= 15 ? d : null
}

// The shop's own number, or null while it's empty or still a placeholder like
// "0800 000 0000" — showing that as "call us" sends customers nowhere.
export function realPhoneDigits(phone) {
  const d = waDigits(phone)
  if (!d) return null
  const national = d.startsWith('234') ? d.slice(3) : d
  return /^[1-9]0+$/.test(national) || /^(\d)\1+$/.test(national) ? null : d
}

// Staff's link to message a customer on WhatsApp about their order.
export function customerWhatsappLink(phone, message) {
  const d = waDigits(phone)
  if (!d) return null
  return message ? `https://wa.me/${d}?text=${encodeURIComponent(message)}` : `https://wa.me/${d}`
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const isUuid = (v) => typeof v === 'string' && UUID.test(v)

// "52.5 kg", "800 g". Only orders placed before 029 (weight pricing) carry a
// weight; their order pages and emails still show it. Tabular figures are the
// caller's job.
export function formatWeight(kg) {
  const n = Number(kg) || 0
  if (n > 0 && n < 1) return `${Math.round(n * 1000)} g`
  return `${new Intl.NumberFormat('en-NG', { maximumFractionDigits: 1 }).format(n)} kg`
}

// A Google Maps link for a GPS point — orders placed before 029 could carry
// the customer's location. A plain URL: no API key, no cost, and it opens the
// Maps app on a rider's phone.
export function mapsLink(location) {
  const lat = Number(location?.lat)
  const lng = Number(location?.lng)
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null
  return `https://www.google.com/maps/search/?api=1&query=${lat.toFixed(6)},${lng.toFixed(6)}`
}

// Six digits, shown to the customer and checked by staff at collection.
export function newPickupCode() {
  const bytes = new Uint32Array(1)
  globalThis.crypto.getRandomValues(bytes)
  return String(bytes[0] % 1_000_000).padStart(6, '0')
}

// A map link for a pickup point: the shop's own Google Maps link if they
// pasted one, otherwise a search for the address.
export function pickupMapLink(point) {
  if (!point) return null
  if (point.map_url && /^https:\/\//i.test(point.map_url)) return point.map_url
  const where = [point.address, point.city, point.state].filter(Boolean).join(', ')
  return where ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(where)}` : null
}

// The pickup code only means something between payment and collection:
// before payment there's nothing to collect, and afterwards it's spent.
export function pickupCodeVisible(order) {
  return Boolean(
    order?.fulfilment_method === 'pickup' &&
      order.pickup_code &&
      ['paid', 'processing', 'shipped'].includes(order.status)
  )
}
