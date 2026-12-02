import { createClient } from '@/lib/supabase/server'
import { getSettings } from '@/lib/settings'
import { NIGERIAN_STATES } from '@/lib/nigeria'
import { doorDeliveryFee, isUuid } from '@/lib/delivery'

// Server-side delivery (029, 031). The checkout quote and create-order both
// call quoteDelivery(), so the number a customer sees is the number they're
// charged. The browser's copy of a quote is never trusted.
//
// The model, as the shop runs it:
//   * The customer chooses their STATE first. Each state is priced one way
//     (delivery_states.pricing_mode):
//       fixed  pick an area; pay that area's price at checkout (Oyo/Ibadan)
//       quote  place the order now; the shop calls or WhatsApps to agree the
//              delivery fee before dispatch (every other state, for now)
//     A fixed state with no priced area yet is treated as quote, so switching
//     a state to fixed before its prices are in never blocks anyone.
//   * In a fixed state an area with no price has no door delivery — its
//     customers collect instead (029).
//   * Door delivery at an area's price is charged once per order or for
//     every item, as the admin chooses (036, settings.delivery_fee_mode). Per
//     item, a product with its own delivery fee uses that instead.
//   * Pickup is from the store the customer chooses. Their area's store is
//     only the suggestion checkout starts with; without either, the only
//     store is used.
//   * Door delivery and pickup can each be switched off shop-wide (settings).

const STORE_COLUMNS = 'id, name, address, city, state, phone, hours, map_url, instructions, fee'
const AREA_COLUMNS = 'id, name, aliases, city, state, delivery_fee, pickup_point_id'

const money = (v) => (v === null || v === undefined ? null : Number(v))
const clip = (v, n) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, n) : '')

// 031 not run yet (no delivery_states table): behave as it would seed —
// Oyo fixed, everywhere else quote — rather than break checkout.
const missingTable = (error) => error?.code === '42P01' || /delivery_states/.test(error?.message || '')
const defaultMode = (state) => (state === 'Oyo' ? 'fixed' : 'quote')

async function stateModes(supabase) {
  const { data, error } = await supabase.from('delivery_states').select('state, pricing_mode')
  if (error) {
    if (missingTable(error)) return new Map(NIGERIAN_STATES.map((s) => [s, defaultMode(s)]))
    throw error
  }
  const modes = new Map((data || []).map((r) => [r.state, r.pricing_mode]))
  for (const s of NIGERIAN_STATES) if (!modes.has(s)) modes.set(s, 'quote')
  return modes
}

// The mode checkout actually uses: fixed only once there's a price to charge.
const effectiveMode = (mode, areas) =>
  mode === 'fixed' && areas.some((a) => a.delivery_fee !== null && a.delivery_fee !== undefined)
    ? 'fixed'
    : 'quote'

// The cart lines a per-item fee is counted from, read from the catalogue:
// the browser sends ids and quantities only. Before 036 there's no per-product
// fee column, so every product uses the area's price.
async function cartLines(supabase, lines) {
  const wanted = (Array.isArray(lines) ? lines : [])
    .filter((l) => isUuid(l?.id) && Number(l.quantity) > 0)
    .slice(0, 200)
  if (!wanted.length) return []
  const ids = [...new Set(wanted.map((l) => l.id))]
  let res = await supabase.from('items').select('id, unit_type, delivery_fee_per_item').in('id', ids)
  // 42703: column missing (036 not run). 42501: not readable by the
  // customer (036's grant missing). Either way, price at the area's rate.
  if (res.error && ['42703', '42501'].includes(res.error.code)) {
    res = await supabase.from('items').select('id, unit_type').in('id', ids)
  }
  if (res.error) throw res.error
  const byId = new Map((res.data || []).map((r) => [r.id, r]))
  return wanted
    .filter((l) => byId.has(l.id))
    .map((l) => ({
      quantity: Number(l.quantity),
      unit_type: byId.get(l.id).unit_type,
      delivery_fee_per_item: money(byId.get(l.id).delivery_fee_per_item),
    }))
}

// Returns:
//   ok        true when the order can be placed
//   reason    what to tell the customer when ok is false
//   method, pricing ('fixed' | 'quote' | null for pickup), fee, freeOver,
//   state, town, area, pickupPoint
//   feeMode, rate, units, custom   how a fixed door-delivery fee was worked
//                                  out (036): rate is the area's price
//   suggestedStoreId               the area's own store, for pickup
// A quote delivery is ok with fee 0: the fee is agreed after the order.
// `lines` ([{ id, quantity }]) is the cart; only per-item pricing reads it.
export async function quoteDelivery({
  method = 'delivery',
  state = null,
  areaId = null,
  city = null,
  pickupPointId = null,
  lines = [],
}) {
  const settings = await getSettings()
  const base = {
    ok: false,
    reason: null,
    method: method === 'pickup' ? 'pickup' : 'delivery',
    pricing: null,
    fee: null,
    freeOver: null,
    state: null,
    town: null,
    area: null,
    pickupPoint: null,
    feeMode: null,
    rate: null,
    units: null,
    custom: false,
    suggestedStoreId: null,
  }

  if (base.method === 'delivery' && !settings.doorstep_delivery_enabled) {
    return { ...base, reason: 'Delivery to your door isn’t available right now. Collect from our store instead.' }
  }
  if (base.method === 'pickup' && !settings.store_pickup_enabled) {
    return { ...base, reason: 'Store pickup isn’t available right now. Choose delivery to your door instead.' }
  }

  if (!NIGERIAN_STATES.includes(state)) return { ...base, reason: 'Choose your state.' }

  const supabase = await createClient()
  const [modes, areasRes] = await Promise.all([
    stateModes(supabase),
    supabase.from('delivery_areas').select(AREA_COLUMNS).eq('state', state).eq('is_active', true),
  ])
  if (areasRes.error) throw areasRes.error
  const areas = areasRes.data || []
  const mode = effectiveMode(modes.get(state), areas)

  const area = areaId ? areas.find((a) => a.id === areaId) || null : null
  if (areaId && !area) {
    return { ...base, state, reason: 'That area isn’t on our list for your state any more. Choose your area again.' }
  }

  const withPlace = {
    ...base,
    state,
    area: area ? { id: area.id, name: area.name, city: area.city, state: area.state } : null,
  }

  if (base.method === 'delivery') {
    if (mode === 'fixed') {
      if (!area) return { ...withPlace, pricing: 'fixed', reason: 'Choose your area.' }
      const areaFee = money(area.delivery_fee)
      if (areaFee === null) {
        return {
          ...withPlace,
          pricing: 'fixed',
          reason: `We don’t deliver to ${area.name} yet. Collect from our store instead.`,
        }
      }
      const perItem = settings.delivery_fee_mode === 'per_item'
      const priced = doorDeliveryFee({
        mode: settings.delivery_fee_mode,
        areaFee,
        lines: perItem ? await cartLines(supabase, lines) : [],
      })
      return {
        ...withPlace,
        ok: true,
        pricing: 'fixed',
        fee: priced.fee,
        freeOver: settings.free_shipping_threshold,
        town: area.city,
        feeMode: priced.mode,
        rate: priced.rate,
        units: priced.units,
        custom: priced.custom,
      }
    }

    // Quote: no fee now. The area is required where the state has a list,
    // otherwise the customer types their town.
    if (areas.length && !area) return { ...withPlace, pricing: 'quote', reason: 'Choose your area.' }
    const town = area?.city || clip(city, 80)
    if (!town) return { ...withPlace, pricing: 'quote', reason: 'Enter your city or town.' }
    return { ...withPlace, ok: true, pricing: 'quote', fee: 0, town }
  }

  // Pickup: any open store the customer chooses. Their area (optional) only
  // suggests one — its assigned store — which checkout preselects.
  const { data: stores, error: storesError } = await supabase
    .from('pickup_points')
    .select(STORE_COLUMNS)
    .eq('is_active', true)
  if (storesError) throw storesError
  const active = stores || []
  const suggested = active.find((s) => s.id === area?.pickup_point_id) || null
  const store =
    active.find((s) => s.id === pickupPointId) ||
    suggested ||
    (active.length === 1 ? active[0] : null)

  if (!store) {
    return {
      ...withPlace,
      suggestedStoreId: suggested?.id || null,
      reason: active.length ? 'Choose the store you’ll collect from.' : 'Store pickup isn’t available right now.',
    }
  }
  // A pickup fee is a handling charge, so no free-delivery threshold applies.
  return {
    ...withPlace,
    ok: true,
    fee: Number(store.fee) || 0,
    pickupPoint: store,
    suggestedStoreId: suggested?.id || null,
  }
}

// What checkout needs to draw its choices:
//   methods  which ways are on (door delivery: the switch; pickup: the
//            switch AND an open store)
//   states   every state with the mode checkout will use and its area count
//   areas    active areas in every state, with price and pickup store
//   stores   active stores
export async function loadDeliveryOptions() {
  const settings = await getSettings()
  const supabase = await createClient()

  const [modes, areasRes, storesRes] = await Promise.all([
    stateModes(supabase),
    supabase
      .from('delivery_areas')
      .select(AREA_COLUMNS)
      .eq('is_active', true)
      .order('name', { ascending: true }),
    supabase
      .from('pickup_points')
      .select(STORE_COLUMNS)
      .eq('is_active', true)
      .order('sort_order', { ascending: true })
      .order('name', { ascending: true }),
  ])
  if (areasRes.error) throw areasRes.error
  if (storesRes.error) throw storesRes.error

  const stores = storesRes.data || []
  const openIds = new Set(stores.map((s) => s.id))
  const rows = areasRes.data || []

  const states = NIGERIAN_STATES.map((state) => {
    const inState = rows.filter((a) => a.state === state)
    return { state, mode: effectiveMode(modes.get(state), inState), areaCount: inState.length }
  })

  return {
    methods: {
      delivery: settings.doorstep_delivery_enabled,
      pickup: settings.store_pickup_enabled && stores.length > 0,
    },
    states,
    areas: rows.map((a) => ({
      id: a.id,
      name: a.name,
      aliases: a.aliases || [],
      city: a.city,
      state: a.state,
      deliveryFee: money(a.delivery_fee),
      // Only a store that's open for pickup counts as the area's store.
      storeId: openIds.has(a.pickup_point_id) ? a.pickup_point_id : null,
    })),
    stores,
    freeOver: settings.free_shipping_threshold,
    supportPhone: settings.support_phone,
    // 036: whether an area's price is charged once or per item.
    feeMode: settings.delivery_fee_mode,
  }
}

// The browser's view of a quote: nothing it doesn't display.
export function publicQuote(q) {
  return {
    ok: q.ok,
    reason: q.reason,
    method: q.method,
    pricing: q.pricing,
    fee: q.fee,
    free_over: q.freeOver,
    state: q.state,
    town: q.town,
    area_name: q.area?.name || null,
    fee_mode: q.feeMode,
    rate: q.rate,
    units: q.units,
    custom: q.custom,
    suggested_store_id: q.suggestedStoreId,
    pickup_point: q.pickupPoint
      ? {
          id: q.pickupPoint.id,
          name: q.pickupPoint.name,
          address: q.pickupPoint.address,
          city: q.pickupPoint.city,
          hours: q.pickupPoint.hours,
        }
      : null,
  }
}
