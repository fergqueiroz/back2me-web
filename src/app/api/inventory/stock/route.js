import { createAdminClient } from '@/lib/supabase/server';
import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

function getSkuKey(type, color, size) {
  const t = (type || '').toLowerCase();
  const c = (color || '').toLowerCase();
  const s = (size || '').toLowerCase();

  if (t === 'wristband' && c === 'orange') return 'wristband_orange';
  if (t === 'wristband' && (c === 'navy' || c === 'blue')) return 'wristband_navy';
  if (t === 'pet_tag' && c === 'orange') return 'pettag_orange';
  if (t === 'pet_tag' && (c === 'navy' || c === 'blue')) return 'pettag_navy';
  if (t === 'luggage_tag' && c === 'orange') return 'luggagetag_orange';
  if (t === 'luggage_tag' && (c === 'navy' || c === 'blue')) return 'luggagetag_navy';
  if (t === 'sticker' && c === 'orange' && s === '1x1') return 'sticker_orange_small';
  if (t === 'sticker' && c === 'orange' && s === '2x2') return 'sticker_orange_large';
  if (t === 'sticker' && (c === 'navy' || c === 'blue') && s === '1x1') return 'sticker_navy_small';
  if (t === 'sticker' && (c === 'navy' || c === 'blue') && s === '2x2') return 'sticker_navy_large';
  return null;
}

export async function GET() {
  try {
    const supabase = createAdminClient();

    // 1. Query physical inventory SKUs from warehouse
    const { data: skus, error: skuError } = await supabase
      .from('inventory_skus')
      .select('*');

    if (skuError) {
      return NextResponse.json({ error: skuError.message }, { status: 500 });
    }

    // 2. Query unfulfilled orders to determine reserved/unscanned New Orders workload
    const reservedMap = {};
    try {
      const { data: unfulfilledOrders } = await supabase
        .from('orders')
        .select('items')
        .eq('payment_status', 'paid')
        .neq('fulfillment_status', 'shipped')
        .neq('fulfillment_status', 'cancelled');

      (unfulfilledOrders || []).forEach(order => {
        (order.items || []).forEach(item => {
          const unscanned = Math.max(0, (item.quantity || 0) - (item.scanned_quantity || 0));
          if (unscanned > 0) {
            const key = getSkuKey(item.type, item.color, item.size);
            if (key) {
              reservedMap[key] = (reservedMap[key] || 0) + unscanned;
            }
          }
        });
      });
    } catch {
      // Safe fallback if orders table is being initialized
    }

    const stockMap = {
      wristband_orange: 0,
      wristband_navy: 0,
      pettag_orange: 0,
      pettag_navy: 0,
      luggagetag_orange: 0,
      luggagetag_navy: 0,
      sticker_orange_small: 0,
      sticker_orange_large: 0,
      sticker_navy_small: 0,
      sticker_navy_large: 0
    };

    // 3. Available-to-Sell = Physical in_stock minus outstanding New Orders (strictly quantity-based)
    skus?.forEach(sku => {
      const key = getSkuKey(sku.type, sku.color, sku.size);
      if (key) {
        const physicalStock = Math.max(0, sku.stock_level || 0);
        const outstandingNewOrders = reservedMap[key] || 0;
        stockMap[key] = Math.max(0, physicalStock - outstandingNewOrders);
      }
    });

    return NextResponse.json({ 
      stock: stockMap, 
      skus: skus || [],
      reservedWorkload: reservedMap 
    });
  } catch (err) {
    console.error('Inventory stock API error:', err);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
