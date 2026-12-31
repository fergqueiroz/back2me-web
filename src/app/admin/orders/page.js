import { createAdminClient } from '@/lib/supabase/server';
import { OrdersTableClient } from './OrderPreparationClient';
import Link from 'next/link';

export const dynamic = 'force-dynamic';

export default async function AdminOrdersPage() {
  const supabase = createAdminClient();

  // Query all orders ordered by created_at DESC
  let orders = [];
  try {
    const { data, error } = await supabase
      .from('orders')
      .select('*')
      .order('created_at', { ascending: false });

    if (!error && data) {
      orders = data;
    }
  } catch (err) {
    console.error('AdminOrdersPage fetch error:', err);
  }

  // Workload calculations
  const totalOrders = orders.length;
  const unfulfilledOrders = orders.filter(
    o => o.payment_status === 'paid' && o.fulfillment_status !== 'shipped' && o.fulfillment_status !== 'cancelled'
  );
  const shippedOrders = orders.filter(o => o.fulfillment_status === 'shipped');

  // Sum total pending unscanned hardware units across all unfulfilled orders (New Orders workload)
  let pendingNewOrdersUnits = 0;
  unfulfilledOrders.forEach(o => {
    (o.items || []).forEach(item => {
      const remaining = Math.max(0, (item.quantity || 0) - (item.scanned_quantity || 0));
      pendingNewOrdersUnits += remaining;
    });
  });

  const totalRevenue = orders
    .filter(o => o.payment_status !== 'refunded')
    .reduce((sum, o) => sum + Number(o.total_amount || 0), 0);

  return (
    <div className="admin-page">
      <header className="admin-page-header">
        <div>
          <h1 className="admin-page-title">🛍️ Customer Hardware Orders</h1>
          <p className="admin-page-subtitle">
            Fulfill physical hardware orders, scan real warehouse QR codes, and record carrier tracking.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '10px' }}>
          <Link href="/admin/inventory" className="btn btn-outline" style={{ fontSize: '13px' }}>
            🧮 Inventory & Scanning
          </Link>
        </div>
      </header>

      {/* Operational Workload Cards */}
      <div className="admin-stats-grid" style={{ marginBottom: '24px' }}>
        <div className="admin-stat-card" style={{ borderLeft: pendingNewOrdersUnits > 0 ? '4px solid #ea580c' : '1px solid #e2e8f0' }}>
          <div className="stat-label" style={{ color: pendingNewOrdersUnits > 0 ? '#c2410c' : '#64748b', fontWeight: '600' }}>
            New Orders Workload
          </div>
          <div className="stat-value" style={{ color: pendingNewOrdersUnits > 0 ? '#ea580c' : '#0f172a' }}>
            {pendingNewOrdersUnits} <span style={{ fontSize: '14px', fontWeight: 'normal', color: '#64748b' }}>pending unit(s)</span>
          </div>
        </div>

        <div className="admin-stat-card">
          <div className="stat-label">Orders Awaiting Fulfillment</div>
          <div className="stat-value">
            {unfulfilledOrders.length} <span style={{ fontSize: '14px', fontWeight: 'normal', color: '#64748b' }}>order(s)</span>
          </div>
        </div>

        <div className="admin-stat-card">
          <div className="stat-label">Shipped Orders (All-Time)</div>
          <div className="stat-value">
            {shippedOrders.length} <span style={{ fontSize: '14px', fontWeight: 'normal', color: '#64748b' }}>order(s)</span>
          </div>
        </div>

        <div className="admin-stat-card">
          <div className="stat-label">Total Order Volume</div>
          <div className="stat-value">
            ${totalRevenue.toFixed(2)}
          </div>
        </div>
      </div>

      {/* Orders Interactive Table */}
      <OrdersTableClient orders={orders} />
    </div>
  );
}
