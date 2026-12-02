import { NextResponse } from 'next/server'

import { isUuid } from '@/lib/delivery'
import { publicQuote, quoteDelivery } from '@/lib/delivery-server'

// POST /api/shop/delivery-quote
// Body: { method: 'delivery' | 'pickup', state, areaId, city, pickupPointId,
//         lines: [{ id, quantity }] }
//
// A QUOTE, not a commitment: create-order works the fee out again with the
// same quoteDelivery(), so they agree. The fee depends on the state and area
// (door delivery) or the store (pickup); when the shop charges per item (036)
// it also counts the cart `lines`, read from the catalogue by id. The
// free-delivery threshold is applied to the cart in the browser and again by
// create-order. In a quote state the answer is "ok, fee to be agreed".
export async function POST(request) {
  try {
    const body = await request.json().catch(() => null)
    const quote = await quoteDelivery({
      method: body?.method === 'pickup' ? 'pickup' : 'delivery',
      state: typeof body?.state === 'string' ? body.state : null,
      areaId: isUuid(body?.areaId) ? body.areaId : null,
      city: typeof body?.city === 'string' ? body.city : null,
      pickupPointId: isUuid(body?.pickupPointId) ? body.pickupPointId : null,
      lines: Array.isArray(body?.lines) ? body.lines : [],
    })
    return NextResponse.json({ data: publicQuote(quote) })
  } catch (error) {
    console.error('Delivery quote API error:', error)
    return NextResponse.json({ error: 'Could not work out delivery' }, { status: 500 })
  }
}
