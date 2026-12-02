import { createClient } from '@/lib/supabase/server'

// Store settings live in the `settings` table (jsonb key → value) so an admin
// can change them without a deploy. This module is the ONLY place the server
// reads them, and it always falls back to safe defaults — a missing row or a
// database blip must never break checkout or produce a free order.

export const SETTING_DEFAULTS = {
  store_name: 'Jvigor',
  currency: 'NGN',
  shipping_flat_fee: 1500,
  vat_rate: 0.075, // decimal, i.e. 7.5% — only a default for new products
  support_email: '',
  support_phone: '',
  free_shipping_threshold: null, // null = never free
  // 029: the two ways an order can reach the customer. Each can be switched
  // off from the admin Delivery page; checkout offers only what's on.
  doorstep_delivery_enabled: true,
  store_pickup_enabled: true,
  // 036: an area's door-delivery price once per order, or for every item.
  delivery_fee_mode: 'per_order',
}

// Settings change rarely and checkout reads them on every order, so cache in
// module memory. Short TTL keeps an admin edit visible within a minute without
// hammering the database.
const TTL_MS = 60 * 1000
let cache = null
let cachedAt = 0

const num = (v, fallback) => {
  if (v === null || v === undefined || v === '') return fallback
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

export async function getSettings() {
  if (cache && Date.now() - cachedAt < TTL_MS) return cache

  try {
    const supabase = await createClient()
    const { data, error } = await supabase.from('settings').select('key, value')
    if (error) throw error

    const raw = Object.fromEntries((data || []).map((r) => [r.key, r.value]))

    cache = {
      ...SETTING_DEFAULTS,
      store_name: raw.store_name || SETTING_DEFAULTS.store_name,
      currency: raw.currency || SETTING_DEFAULTS.currency,
      shipping_flat_fee: num(raw.shipping_flat_fee, SETTING_DEFAULTS.shipping_flat_fee),
      vat_rate: num(raw.vat_rate, SETTING_DEFAULTS.vat_rate),
      support_email: raw.support_email ?? SETTING_DEFAULTS.support_email,
      support_phone: raw.support_phone ?? SETTING_DEFAULTS.support_phone,
      // null is meaningful here (free shipping disabled), so don't coerce to 0
      free_shipping_threshold:
        raw.free_shipping_threshold === null || raw.free_shipping_threshold === undefined
          ? null
          : num(raw.free_shipping_threshold, null),
      // Only an explicit false switches one off; a missing row (029 not run
      // yet) leaves it on, as the shop always offered both.
      doorstep_delivery_enabled: raw.doorstep_delivery_enabled !== false,
      store_pickup_enabled: raw.store_pickup_enabled !== false,
      // Anything but an explicit per_item (no row before 036) is per order.
      delivery_fee_mode: raw.delivery_fee_mode === 'per_item' ? 'per_item' : 'per_order',
    }
    cachedAt = Date.now()
    return cache
  } catch (e) {
    console.error('Settings load failed, using defaults:', e.message)
    return { ...SETTING_DEFAULTS }
  }
}

// The subset calcTotals() needs. Keeps pricing decoupled from the settings shape.
export async function getPricingConfig() {
  const s = await getSettings()
  return {
    shippingFlat: s.shipping_flat_fee,
    freeShippingOver: s.free_shipping_threshold,
  }
}

// Called after an admin saves so the next request sees the change immediately.
export function invalidateSettingsCache() {
  cache = null
  cachedAt = 0
}
