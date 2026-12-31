import { createAdminClient } from '@/lib/supabase/server';
import { InventoryManagerGrid } from './AdminInventoryClient';
import { syncInventoryStockFromTags } from '../actions';
import Link from 'next/link';

export const dynamic = 'force-dynamic';

export default async function AdminInventoryPage() {
  const supabase = createAdminClient();

  // Auto-sync inventory stock levels from physical tags in_stock
  await syncInventoryStockFromTags();

  // 1. Fetch SKUs
  const { data: skus, error: skuErr } = await supabase
    .from('inventory_skus')
    .select('*')
    .order('type', { ascending: true })
    .order('name', { ascending: true });

  // 2. Fetch Ledger Log
  const { data: ledger, error: ledgerErr } = await supabase
    .from('inventory_ledger')
    .select(`
      id,
      action_type,
      qty_change,
      previous_stock,
      new_stock,
      notes,
      created_at,
      profiles:admin_id (name),
      inventory_skus:sku_id (name)
    `)
    .order('created_at', { ascending: false })
    .limit(30);

  if (skuErr) return <div>Error loading inventory: {skuErr.message}</div>;

  // 3. Approved Indicators Counting Logic
  const [
    { count: generatedCount },
    { count: manufacturedCount },
    { count: inStockCount },
    { count: soldOnlyCount },
    { count: shippedCount },
    { count: activeCount }
  ] = await Promise.all([
    supabase.from('tags').select('id', { count: 'exact', head: true }).in('status', ['generated', 'unregistered']),
    supabase.from('tags').select('id', { count: 'exact', head: true }).eq('status', 'manufactured'),
    supabase.from('tags').select('id', { count: 'exact', head: true }).eq('status', 'in_stock'),
    supabase.from('tags').select('id', { count: 'exact', head: true }).eq('status', 'sold'),
    supabase.from('tags').select('id', { count: 'exact', head: true }).in('status', ['shipped', 'active', 'deactivated']),
    supabase.from('tags').select('id', { count: 'exact', head: true }).eq('status', 'active')
  ]);

  // Cumulative Sold = Awaiting Shipment ('sold') + Shipped ('shipped' or 'active')
  const awaitingShipment = soldOnlyCount || 0;
  const cumulativeShipped = shippedCount || 0;
  const cumulativeSold = awaitingShipment + cumulativeShipped;

  // 4. New Orders Workload (sum of remaining unscanned units across all unfulfilled orders)
  let newOrdersTotalUnits = 0;
  const newOrdersBySku = {};
  try {
    const { data: unfulfilledOrders } = await supabase
      .from('orders')
      .select('items')
      .eq('payment_status', 'paid')
      .neq('fulfillment_status', 'shipped')
      .neq('fulfillment_status', 'cancelled');

    (unfulfilledOrders || []).forEach(o => {
      (o.items || []).forEach(item => {
        const unscanned = Math.max(0, (item.quantity || 0) - (item.scanned_quantity || 0));
        if (unscanned > 0) {
          newOrdersTotalUnits += unscanned;
          const label = `${item.name}${item.size ? ` (${item.size})` : ''}`;
          newOrdersBySku[label] = (newOrdersBySku[label] || 0) + unscanned;
        }
      });
    });
  } catch (ordersErr) {
    // If orders table not yet created, defaults to 0 safely
  }

  return (
    <div className="admin-page">
      <header className="admin-page-header">
        <div>
          <h1 className="admin-page-title">🧮 Merchandise Inventory & Scanner</h1>
          <p className="admin-page-subtitle">
            Track physical printed tags (SKUs), monitor real-time fulfillment workload, and audit stock movements.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '10px' }}>
          <Link href="/admin/orders" className="btn" style={{ backgroundColor: '#ea580c', color: '#fff', fontSize: '13px', fontWeight: '600' }}>
            🛍️ Orders ({newOrdersTotalUnits} pending)
          </Link>
        </div>
      </header>

      {/* Approved Main Indicators + Subdivision */}
      <div className="admin-stats-grid" style={{ 
        display: 'grid', 
        gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', 
        gap: '12px', 
        marginBottom: '24px' 
      }}>
        {/* 1. Generated */}
        <div className="admin-stat-card">
          <div className="stat-label">Generated</div>
          <div className="stat-value">{generatedCount || 0}</div>
          <div style={{ fontSize: '11px', color: '#64748b', marginTop: '4px' }}>Unregistered QR codes</div>
        </div>

        {/* 2. Manufactured */}
        <div className="admin-stat-card">
          <div className="stat-label">Manufactured</div>
          <div className="stat-value">{manufacturedCount || 0}</div>
          <div style={{ fontSize: '11px', color: '#64748b', marginTop: '4px' }}>Factory produced</div>
        </div>

        {/* 3. In Stock */}
        <div className="admin-stat-card">
          <div className="stat-label">In Stock</div>
          <div className="stat-value" style={{ color: '#0284c7' }}>{inStockCount || 0}</div>
          <div style={{ fontSize: '11px', color: '#64748b', marginTop: '4px' }}>Available on shelf</div>
        </div>

        {/* 4. New Orders */}
        <div className="admin-stat-card" style={{ 
          borderLeft: newOrdersTotalUnits > 0 ? '4px solid #ea580c' : '1px solid #e2e8f0',
          backgroundColor: newOrdersTotalUnits > 0 ? '#fff7ed' : '#fff' 
        }}>
          <div className="stat-label" style={{ color: newOrdersTotalUnits > 0 ? '#c2410c' : '#64748b', fontWeight: '700' }}>
            New Orders
          </div>
          <div className="stat-value" style={{ color: newOrdersTotalUnits > 0 ? '#ea580c' : '#0f172a' }}>
            {newOrdersTotalUnits}
          </div>
          <div style={{ fontSize: '11px', color: newOrdersTotalUnits > 0 ? '#9a3412' : '#64748b', marginTop: '4px', fontWeight: newOrdersTotalUnits > 0 ? '600' : 'normal' }}>
            {newOrdersTotalUnits > 0 ? `${newOrdersTotalUnits} unit(s) to prepare` : 'Preparation clean'}
          </div>
        </div>

        {/* 5. Sold (with Awaiting Shipment subdivision) */}
        <div className="admin-stat-card">
          <div className="stat-label">Sold</div>
          <div className="stat-value" style={{ color: '#059669' }}>{cumulativeSold}</div>
          <div style={{ 
            fontSize: '11px', 
            marginTop: '6px', 
            padding: '3px 6px', 
            backgroundColor: awaitingShipment > 0 ? '#fef3c7' : '#f1f5f9', 
            color: awaitingShipment > 0 ? '#92400e' : '#475569', 
            borderRadius: '4px',
            fontWeight: '600',
            display: 'inline-block'
          }}>
            ↳ Awaiting Shipment: {awaitingShipment}
          </div>
        </div>

        {/* 6. Shipped (Separate main indicator!) */}
        <div className="admin-stat-card">
          <div className="stat-label">Shipped</div>
          <div className="stat-value" style={{ color: '#2563eb' }}>{cumulativeShipped}</div>
          <div style={{ fontSize: '11px', color: '#64748b', marginTop: '4px' }}>Dispatched orders</div>
        </div>

        {/* 7. Active */}
        <div className="admin-stat-card">
          <div className="stat-label">Active</div>
          <div className="stat-value" style={{ color: '#16a34a' }}>{activeCount || 0}</div>
          <div style={{ fontSize: '11px', color: '#64748b', marginTop: '4px' }}>Customer activated</div>
        </div>
      </div>

      {/* New Orders SKU Breakdown (Shown when New Orders > 0) */}
      {newOrdersTotalUnits > 0 && (
        <div className="admin-card" style={{ backgroundColor: '#fff7ed', border: '1px solid #fed7aa', marginBottom: '24px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div>
              <h3 style={{ margin: '0 0 4px', fontSize: '14px', color: '#9a3412', fontWeight: '700' }}>
                ⚡ Daily Preparation Workload: {newOrdersTotalUnits} Units to Pick & Scan
              </h3>
              <p style={{ margin: 0, fontSize: '12px', color: '#7c2d12' }}>
                The following product quantities have been paid by customers and require warehouse picking:
              </p>
            </div>
            <Link href="/admin/orders" className="btn" style={{ backgroundColor: '#ea580c', color: '#fff', fontSize: '12px', padding: '6px 14px' }}>
              Open Orders Preparation →
            </Link>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginTop: '12px' }}>
            {Object.entries(newOrdersBySku).map(([skuLabel, qty]) => (
              <div key={skuLabel} style={{ backgroundColor: '#fff', padding: '6px 12px', borderRadius: '6px', border: '1px solid #fdba74', fontSize: '12px' }}>
                <strong>{qty}x</strong> {skuLabel}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Main Grid: Left = SKUs, Right = Ledger Log */}
      <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: '24px', alignItems: 'start' }}>
        
        {/* Left Side: SKU interactive grid */}
        <div>
          <InventoryManagerGrid skus={skus || []} />
        </div>

        {/* Right Side: Ledger (Audit Trail) */}
        <div className="admin-card" style={{ backgroundColor: '#f8fafc' }}>
          <h3 style={{ marginTop: 0, fontSize: '15px', borderBottom: '1px solid #e2e8f0', paddingBottom: '12px' }}>
            📜 Recent Ledger History
          </h3>
          <div style={{ maxHeight: '600px', overflowY: 'auto' }}>
            {ledger?.length === 0 ? (
              <p style={{ fontSize: '13px', color: '#64748b' }}>No inventory movements yet.</p>
            ) : (
              <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: '12px' }}>
                {ledger?.map(entry => (
                  <li key={entry.id} style={{ fontSize: '12px', padding: '12px', backgroundColor: '#fff', border: '1px solid #e2e8f0', borderRadius: '8px' }}>
                    <div style={{ fontWeight: '600', marginBottom: '4px', display: 'flex', justifyContent: 'space-between' }}>
                      <span style={{ color: entry.qty_change > 0 ? '#16a34a' : '#dc2626' }}>
                        {entry.qty_change > 0 ? '➕ ' : '➖ '}{Math.abs(entry.qty_change)} {entry.inventory_skus?.name}
                      </span>
                    </div>
                    <div style={{ color: '#475569', marginBottom: '4px' }}>
                      Type: <strong>{entry.action_type.replace('_', ' ')}</strong>
                    </div>
                    <div style={{ color: '#64748b', fontStyle: 'italic', marginBottom: '8px' }}>
                      "{entry.notes}"
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', color: '#94a3b8', fontSize: '11px', borderTop: '1px dashed #e2e8f0', paddingTop: '8px' }}>
                      <span>By {entry.profiles?.name || 'Admin'}</span>
                      <span>{new Date(entry.created_at).toLocaleDateString()}</span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
