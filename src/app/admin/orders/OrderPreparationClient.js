'use client';

import { useState, useTransition } from 'react';
import { scanProductForOrder, fulfillOrder } from '../actions';

export function OrderPreparationModal({ order, onClose, onOrderUpdated }) {
  const [currentOrder, setCurrentOrder] = useState(order);
  const [scannedCode, setScannedCode] = useState('');
  const [carrier, setCarrier] = useState(order.carrier || 'USPS');
  const [trackingNumber, setTrackingNumber] = useState(order.tracking_number || '');
  const [message, setMessage] = useState(null);
  const [isError, setIsError] = useState(false);
  const [isPending, startTransition] = useTransition();

  const totalRequired = (currentOrder.items || []).reduce((sum, i) => sum + (i.quantity || 0), 0);
  const totalScanned = (currentOrder.items || []).reduce((sum, i) => sum + (i.scanned_quantity || 0), 0);
  const allScanned = totalScanned >= totalRequired;
  const isShipped = currentOrder.fulfillment_status === 'shipped';
  const isRefunded = currentOrder.payment_status === 'refunded';
  const isCancelled = currentOrder.fulfillment_status === 'cancelled';
  const isPreparationBlocked = isShipped || isRefunded || isCancelled || currentOrder.payment_status !== 'paid';

  const handleScanSubmit = async (e) => {
    e.preventDefault();
    if (!scannedCode.trim()) return;

    setMessage(null);
    setIsError(false);

    startTransition(async () => {
      const res = await scanProductForOrder(currentOrder.id, scannedCode.trim());
      if (res.error) {
        setIsError(true);
        setMessage(res.error);
      } else {
        setIsError(false);
        setMessage(`✅ Tag ${res.tag?.qr_code} successfully scanned and allocated!`);
        setCurrentOrder(res.order);
        setScannedCode('');
        if (onOrderUpdated) onOrderUpdated(res.order);
      }
    });
  };

  const handleFulfillSubmit = async (e) => {
    e.preventDefault();
    if (!allScanned) {
      alert(`Please scan all items before confirming shipment (${totalScanned} of ${totalRequired} scanned).`);
      return;
    }

    startTransition(async () => {
      const res = await fulfillOrder(currentOrder.id, carrier, trackingNumber);
      if (res.error) {
        setIsError(true);
        setMessage(res.error);
      } else {
        setIsError(false);
        setMessage('🎉 Order successfully marked as SHIPPED!');
        setCurrentOrder(res.order);
        if (onOrderUpdated) onOrderUpdated(res.order);
        setTimeout(() => onClose(), 1200);
      }
    });
  };

  const address = currentOrder.shipping_address || {};

  return (
    <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.6)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: '16px' }}>
      <div className="admin-card" style={{ width: '100%', maxWidth: '820px', backgroundColor: '#fff', boxShadow: '0 25px 50px -12px rgba(0,0,0,0.25)', maxHeight: '92vh', display: 'flex', flexDirection: 'column', padding: '24px' }}>
        
        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', borderBottom: '1px solid #e2e8f0', paddingBottom: '16px', marginBottom: '16px' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <h2 style={{ margin: 0, fontSize: '1.25rem', color: '#0f172a' }}>
                Order Preparation: {currentOrder.order_number}
              </h2>
              <span style={{ 
                fontSize: '12px', 
                fontWeight: '700', 
                padding: '3px 8px', 
                borderRadius: '12px',
                backgroundColor: isRefunded
                  ? '#fee2e2'
                  : isCancelled
                    ? '#f1f5f9'
                    : isShipped
                      ? '#d1fae5'
                      : allScanned
                        ? '#dbeafe'
                        : '#fef3c7',
                color: isRefunded
                  ? '#991b1b'
                  : isCancelled
                    ? '#475569'
                    : isShipped
                      ? '#065f46'
                      : allScanned
                        ? '#1e40af'
                        : '#92400e',
                textTransform: 'uppercase'
              }}>
                {isRefunded && isShipped
                  ? 'Shipped · Refunded'
                  : isRefunded
                    ? 'Refunded · Cancelled'
                    : isCancelled
                      ? 'Cancelled'
                      : isShipped
                        ? 'Shipped'
                        : allScanned
                          ? 'Ready to Ship'
                          : 'Awaiting Preparation'}
              </span>
            </div>
            <p style={{ margin: '4px 0 0', fontSize: '13px', color: '#64748b' }}>
              Placed by <strong>{currentOrder.customer_name}</strong> ({currentOrder.customer_email}) on {new Date(currentOrder.created_at).toLocaleDateString()}
            </p>
          </div>
          <button onClick={onClose} style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: '20px', color: '#64748b' }}>✕</button>
        </div>

        {/* Content Body */}
        <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '20px', paddingRight: '4px' }}>
          
          {/* Shipping Address & Info */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px', background: '#f8fafc', padding: '14px', borderRadius: '8px', border: '1px solid #e2e8f0', fontSize: '13px' }}>
            <div>
              <div style={{ fontWeight: '600', color: '#475569', marginBottom: '4px' }}>📍 Shipping Address</div>
              <div style={{ color: '#0f172a', fontWeight: '600' }}>{address.name || currentOrder.customer_name}</div>
              {(address.line1 || address.street) ? (
                <>
                  <div style={{ color: '#334155' }}>{address.line1 || address.street}</div>
                  {address.line2 && <div style={{ color: '#334155' }}>{address.line2}</div>}
                  <div style={{ color: '#334155' }}>
                    {[address.city, [address.state, address.postal_code || address.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ')}
                  </div>
                  <div style={{ color: '#64748b' }}>{address.country || 'US'}</div>
                </>
              ) : (
                <div style={{ color: '#b45309', fontSize: '12px', fontStyle: 'italic' }}>
                  Address missing in order snapshot
                </div>
              )}
              <div style={{ marginTop: '6px', fontSize: '12px', color: '#475569' }}>
                Method: <strong style={{ color: '#0f172a' }}>{currentOrder.shipping_method || 'Standard Economy'}</strong>
              </div>
            </div>
            <div>
              <div style={{ fontWeight: '600', color: '#475569', marginBottom: '4px' }}>💳 Order Financials</div>
              <div style={{ color: '#334155' }}>Hardware Subtotal: <strong>${Number(currentOrder.hardware_subtotal || 0).toFixed(2)}</strong></div>
              <div style={{ color: '#334155' }}>Shipping ({currentOrder.shipping_method || 'Standard'}): <strong>${Number(currentOrder.shipping_cost || 0).toFixed(2)}</strong></div>
              <div style={{ color: '#334155' }}>Sales Tax: <strong>${Number(currentOrder.tax_amount || 0).toFixed(2)}</strong></div>
              <div style={{ color: '#0f172a', fontWeight: '700', marginTop: '4px', borderTop: '1px dashed #cbd5e1', paddingTop: '4px' }}>
                Total Paid: ${Number(currentOrder.total_amount || 0).toFixed(2)}
              </div>
            </div>
          </div>

          {/* Feedback banner */}
          {message && (
            <div style={{ 
              padding: '10px 14px', 
              borderRadius: '6px', 
              fontSize: '13px', 
              fontWeight: '500',
              backgroundColor: isError ? '#fef2f2' : '#f0fdf4',
              color: isError ? '#991b1b' : '#166534',
              border: `1px solid ${isError ? '#fecaca' : '#bbf7d0'}`
            }}>
              {message}
            </div>
          )}

          {/* Items Checklist Table */}
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
              <h3 style={{ margin: 0, fontSize: '14px', color: '#0f172a', fontWeight: '600' }}>
                📦 Products to Pick & Scan ({totalScanned} of {totalRequired} Scanned)
              </h3>
              <span style={{ fontSize: '12px', color: allScanned ? '#16a34a' : '#ea580c', fontWeight: '600' }}>
                {allScanned ? '✅ All items scanned!' : `⚠️ ${totalRequired - totalScanned} item(s) pending scan`}
              </span>
            </div>

            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px', border: '1px solid #e2e8f0', borderRadius: '6px', overflow: 'hidden' }}>
              <thead>
                <tr style={{ background: '#f1f5f9', color: '#475569', textAlign: 'left' }}>
                  <th style={{ padding: '8px 12px' }}>Product</th>
                  <th style={{ padding: '8px 12px' }}>Type</th>
                  <th style={{ padding: '8px 12px' }}>Color</th>
                  <th style={{ padding: '8px 12px', textAlign: 'center' }}>Required</th>
                  <th style={{ padding: '8px 12px', textAlign: 'center' }}>Scanned</th>
                  <th style={{ padding: '8px 12px', textAlign: 'right' }}>Status</th>
                </tr>
              </thead>
              <tbody>
                {(currentOrder.items || []).map((item, idx) => {
                  const req = item.quantity || 1;
                  const scn = item.scanned_quantity || 0;
                  const itemComplete = scn >= req;
                  return (
                    <tr key={idx} style={{ borderBottom: '1px solid #f1f5f9', background: itemComplete ? '#f0fdf4' : '#fff' }}>
                      <td style={{ padding: '10px 12px', fontWeight: '600', color: '#0f172a' }}>
                        {item.name} {item.size ? `(${item.size})` : ''}
                      </td>
                      <td style={{ padding: '10px 12px', textTransform: 'capitalize', color: '#475569' }}>
                        {(item.type || '').replace('_', ' ')}
                      </td>
                      <td style={{ padding: '10px 12px', textTransform: 'capitalize', color: '#475569' }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                          <span style={{ 
                            width: '10px', 
                            height: '10px', 
                            borderRadius: '50%', 
                            backgroundColor: (item.color || '').toLowerCase() === 'orange' ? '#ea580c' : '#1e3a8a' 
                          }} />
                          {item.color}
                        </span>
                      </td>
                      <td style={{ padding: '10px 12px', textAlign: 'center', fontWeight: '700' }}>{req}</td>
                      <td style={{ padding: '10px 12px', textAlign: 'center', fontWeight: '700', color: scn > 0 ? '#16a34a' : '#64748b' }}>
                        {scn}
                      </td>
                      <td style={{ padding: '10px 12px', textAlign: 'right' }}>
                        <span style={{ 
                          fontSize: '11px', 
                          padding: '2px 8px', 
                          borderRadius: '10px',
                          fontWeight: '600',
                          backgroundColor: itemComplete ? '#dcfce7' : '#ffedd5',
                          color: itemComplete ? '#15803d' : '#c2410c'
                        }}>
                          {itemComplete ? 'COMPLETED' : `PENDING (${req - scn})`}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Refunded / Cancelled Read-Only Notice */}
          {(isRefunded || isCancelled) && (
            <div style={{
              padding: '12px 16px',
              borderRadius: '8px',
              backgroundColor: isRefunded ? '#fef2f2' : '#f8fafc',
              border: `1px solid ${isRefunded ? '#fecaca' : '#cbd5e1'}`,
              color: isRefunded ? '#991b1b' : '#475569',
              fontSize: '13px',
              fontWeight: '500',
            }}>
              {isRefunded && isShipped
                ? 'This shipped order was refunded in Stripe. Order history and physical stock records are preserved; shipped merchandise is not automatically restocked.'
                : isRefunded
                  ? 'This order was fully refunded in Stripe and cancelled. Further preparation, QR allocation, and shipment are blocked.'
                  : 'This order is cancelled. Further preparation, QR allocation, and shipment are blocked.'}
            </div>
          )}

          {/* Barcode Scanner Input (Visible when unfulfilled / scanning in progress) */}
          {!isPreparationBlocked && !allScanned && (
            <div style={{ background: '#fff7ed', padding: '16px', borderRadius: '8px', border: '1px solid #fed7aa' }}>
              <div style={{ fontWeight: '600', color: '#9a3412', marginBottom: '4px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span>📷 Manual QR Code Scanner</span>
                <span style={{ fontSize: '11px', fontWeight: 'normal', color: '#c2410c' }}>
                  (Scan physical product from shelf)
                </span>
              </div>
              <p style={{ margin: '0 0 10px', fontSize: '12px', color: '#7c2d12' }}>
                Grab any matching physical product from warehouse inventory and scan or type its printed QR code:
              </p>
              <form onSubmit={handleScanSubmit} style={{ display: 'flex', gap: '8px' }}>
                <input
                  type="text"
                  required
                  placeholder="e.g., B2M-WR-9M2L or scan code..."
                  value={scannedCode}
                  onChange={(e) => setScannedCode(e.target.value)}
                  disabled={isPending}
                  style={{ 
                    flex: 1, 
                    padding: '8px 12px', 
                    borderRadius: '6px', 
                    border: '1px solid #f97316', 
                    fontSize: '14px',
                    fontFamily: 'monospace'
                  }}
                  autoFocus
                />
                <button
                  type="submit"
                  disabled={isPending || !scannedCode.trim()}
                  className="btn"
                  style={{ backgroundColor: '#ea580c', color: '#fff', padding: '8px 16px', fontWeight: '600', fontSize: '13px' }}
                >
                  {isPending ? 'Verifying...' : '⚡ Allocate & Mark Sold'}
                </button>
              </form>
            </div>
          )}

          {/* Scanned Physical Codes Log */}
          {(currentOrder.scanned_tags || []).length > 0 && (
            <div>
              <div style={{ fontSize: '12px', fontWeight: '600', color: '#475569', marginBottom: '6px' }}>
                🏷️ Scanned Physical Products Allocated to this Order ({currentOrder.scanned_tags.length}):
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                {currentOrder.scanned_tags.map((st, i) => (
                  <div key={i} style={{ padding: '4px 10px', background: '#f1f5f9', border: '1px solid #cbd5e1', borderRadius: '4px', fontSize: '12px', fontFamily: 'monospace' }}>
                    <span style={{ fontWeight: '700', color: '#0f172a' }}>{st.qr_code}</span>
                    <span style={{ color: '#64748b', marginLeft: '6px', fontSize: '11px' }}>({st.type} - {st.color})</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Shipping Confirmation Section */}
          {!isPreparationBlocked && (
            <div style={{ background: allScanned ? '#f0fdf4' : '#f8fafc', padding: '16px', borderRadius: '8px', border: `1px solid ${allScanned ? '#bbf7d0' : '#e2e8f0'}` }}>
              <div style={{ fontWeight: '600', color: allScanned ? '#166534' : '#475569', marginBottom: '8px' }}>
                🚚 Shipping Confirmation
              </div>
              <form onSubmit={handleFulfillSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: '12px' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: '12px', fontWeight: '500', color: '#475569', marginBottom: '4px' }}>Carrier</label>
                    <select
                      value={carrier}
                      onChange={(e) => setCarrier(e.target.value)}
                      disabled={isPending || !allScanned}
                      style={{ width: '100%', padding: '8px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '13px' }}
                    >
                      <option value="USPS">USPS</option>
                      <option value="FedEx">FedEx</option>
                      <option value="UPS">UPS</option>
                      <option value="DHL">DHL</option>
                      <option value="Other">Other</option>
                    </select>
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '12px', fontWeight: '500', color: '#475569', marginBottom: '4px' }}>Tracking Number</label>
                    <input
                      type="text"
                      required
                      placeholder="e.g. 9400 1000 0000 0000 0000 00"
                      value={trackingNumber}
                      onChange={(e) => setTrackingNumber(e.target.value)}
                      disabled={isPending || !allScanned}
                      style={{ width: '100%', padding: '8px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '13px', fontFamily: 'monospace' }}
                    />
                  </div>
                </div>

                <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '4px' }}>
                  <button
                    type="submit"
                    disabled={isPending || !allScanned || !trackingNumber.trim()}
                    className="btn"
                    style={{ 
                      backgroundColor: allScanned && trackingNumber.trim() ? '#16a34a' : '#94a3b8', 
                      color: '#fff', 
                      padding: '10px 20px', 
                      fontWeight: '700', 
                      fontSize: '13px',
                      cursor: allScanned && trackingNumber.trim() ? 'pointer' : 'not-allowed'
                    }}
                  >
                    {isPending ? 'Confirming...' : '📦 Confirm Shipment & Mark Shipped'}
                  </button>
                </div>
              </form>
            </div>
          )}

          {/* Shipped Info Summary */}
          {isShipped && (
            <div style={{ background: '#ecfdf5', padding: '16px', borderRadius: '8px', border: '1px solid #a7f3d0' }}>
              <div style={{ color: '#065f46', fontWeight: '700', marginBottom: '4px' }}>
                ✅ Order Shipped on {new Date(currentOrder.shipped_at || currentOrder.updated_at).toLocaleDateString()}
              </div>
              <div style={{ fontSize: '13px', color: '#047857' }}>
                Carrier: <strong>{currentOrder.carrier || 'USPS'}</strong> • Tracking: <strong style={{ fontFamily: 'monospace' }}>{currentOrder.tracking_number}</strong>
              </div>
            </div>
          )}

        </div>

        {/* Footer */}
        <div style={{ marginTop: '16px', display: 'flex', justifyContent: 'flex-end', borderTop: '1px solid #e2e8f0', paddingTop: '12px' }}>
          <button
            onClick={onClose}
            className="btn btn-outline"
            style={{ padding: '8px 20px', fontSize: '13px' }}
          >
            Close
          </button>
        </div>

      </div>
    </div>
  );
}

export function OrdersTableClient({ orders: initialOrders }) {
  const [orders, setOrders] = useState(initialOrders || []);
  const [selectedOrder, setSelectedOrder] = useState(null);
  const [filter, setFilter] = useState('all');

  const isAwaitingFulfillment = (o) =>
    o.payment_status === 'paid' &&
    o.fulfillment_status !== 'shipped' &&
    o.fulfillment_status !== 'cancelled';

  const isRefundedOrCancelled = (o) =>
    o.payment_status === 'refunded' || o.fulfillment_status === 'cancelled';

  const filteredOrders = orders.filter(o => {
    if (filter === 'unfulfilled') return isAwaitingFulfillment(o);
    if (filter === 'shipped') return o.fulfillment_status === 'shipped';
    if (filter === 'refunded') return isRefundedOrCancelled(o);
    if (filter === 'ready') return o.payment_status === 'paid' && o.fulfillment_status === 'ready_to_ship';
    return true;
  });

  const handleOrderUpdated = (updatedOrder) => {
    setOrders(prev => prev.map(o => o.id === updatedOrder.id ? updatedOrder : o));
    setSelectedOrder(updatedOrder);
  };

  const getStatusBadge = (fulfillmentStatus, paymentStatus) => {
    if (paymentStatus === 'refunded' && fulfillmentStatus === 'shipped') {
      return { label: 'SHIPPED · REFUNDED', bg: '#fee2e2', text: '#991b1b' };
    }
    if (paymentStatus === 'refunded') {
      return { label: 'REFUNDED', bg: '#fee2e2', text: '#991b1b' };
    }
    if (fulfillmentStatus === 'cancelled') {
      return { label: 'CANCELLED', bg: '#f1f5f9', text: '#475569' };
    }
    switch (fulfillmentStatus) {
      case 'shipped':
        return { label: 'SHIPPED', bg: '#d1fae5', text: '#065f46' };
      case 'ready_to_ship':
        return { label: 'READY TO SHIP', bg: '#dbeafe', text: '#1e40af' };
      case 'partially_scanned':
        return { label: 'PARTIALLY SCANNED', bg: '#ffedd5', text: '#c2410c' };
      default:
        return { label: 'AWAITING PREP', bg: '#fef3c7', text: '#92400e' };
    }
  };

  return (
    <div>
      {/* Filter Tabs */}
      <div style={{ display: 'flex', gap: '8px', marginBottom: '16px', flexWrap: 'wrap' }}>
        {[
          { key: 'all', label: `All Orders (${orders.length})` },
          { key: 'unfulfilled', label: `Awaiting Fulfillment (${orders.filter(isAwaitingFulfillment).length})` },
          { key: 'shipped', label: `Shipped (${orders.filter(o => o.fulfillment_status === 'shipped').length})` },
          { key: 'refunded', label: `Refunded / Cancelled (${orders.filter(isRefundedOrCancelled).length})` },
        ].map(tab => (
          <button
            key={tab.key}
            onClick={() => setFilter(tab.key)}
            style={{
              padding: '6px 14px',
              borderRadius: '6px',
              fontSize: '13px',
              fontWeight: filter === tab.key ? '700' : '500',
              border: filter === tab.key ? '1px solid #0f172a' : '1px solid #cbd5e1',
              backgroundColor: filter === tab.key ? '#0f172a' : '#fff',
              color: filter === tab.key ? '#fff' : '#475569',
              cursor: 'pointer'
            }}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Orders Table */}
      <div className="admin-card" style={{ padding: 0, overflow: 'hidden' }}>
        {filteredOrders.length === 0 ? (
          <div style={{ padding: '40px', textAlign: 'center', color: '#64748b' }}>
            No orders found matching the filter.
          </div>
        ) : (
          <table className="admin-table">
            <thead>
              <tr>
                <th>Order #</th>
                <th>Date</th>
                <th>Customer</th>
                <th>Purchased Products</th>
                <th>Total Paid</th>
                <th>Fulfillment Progress</th>
                <th>Status</th>
                <th style={{ textAlign: 'right' }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {filteredOrders.map(order => {
                const totalReq = (order.items || []).reduce((sum, i) => sum + (i.quantity || 0), 0);
                const totalScn = (order.items || []).reduce((sum, i) => sum + (i.scanned_quantity || 0), 0);
                const badge = getStatusBadge(order.fulfillment_status, order.payment_status);

                return (
                  <tr key={order.id}>
                    <td>
                      <div style={{ fontWeight: '700', fontFamily: 'monospace', color: '#0f172a' }}>
                        {order.order_number}
                      </div>
                      <div style={{ fontSize: '11px', color: '#64748b' }}>
                        {order.order_type === 'existing_subscriber_hardware' ? 'Hardware Upgrade' : 'Initial Checkout'}
                      </div>
                    </td>
                    <td style={{ fontSize: '12px', color: '#475569', whiteSpace: 'nowrap' }}>
                      {new Date(order.created_at).toLocaleDateString()}
                    </td>
                    <td>
                      <div style={{ fontWeight: '600', color: '#0f172a' }}>{order.customer_name}</div>
                      <div style={{ fontSize: '12px', color: '#64748b' }}>{order.customer_email}</div>
                    </td>
                    <td>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                        {(order.items || []).map((item, idx) => (
                          <div key={idx} style={{ fontSize: '12px', color: '#334155' }}>
                            <strong>{item.quantity}x</strong> {item.name} {item.size ? `(${item.size})` : ''}
                          </div>
                        ))}
                      </div>
                    </td>
                    <td style={{ fontWeight: '700', color: '#0f172a' }}>
                      ${Number(order.total_amount || 0).toFixed(2)}
                    </td>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <div style={{ 
                          width: '80px', 
                          height: '8px', 
                          backgroundColor: '#e2e8f0', 
                          borderRadius: '4px', 
                          overflow: 'hidden' 
                        }}>
                          <div style={{ 
                            width: `${totalReq > 0 ? (totalScn / totalReq) * 100 : 0}%`, 
                            height: '100%', 
                            backgroundColor: totalScn >= totalReq ? '#16a34a' : '#ea580c' 
                          }} />
                        </div>
                        <span style={{ fontSize: '12px', fontWeight: '600', color: totalScn >= totalReq ? '#16a34a' : '#475569' }}>
                          {totalScn}/{totalReq}
                        </span>
                      </div>
                    </td>
                    <td>
                      <span style={{ 
                        fontSize: '11px', 
                        padding: '3px 8px', 
                        borderRadius: '12px', 
                        fontWeight: '700',
                        backgroundColor: badge.bg, 
                        color: badge.text 
                      }}>
                        {badge.label}
                      </span>
                      {order.tracking_number && (
                        <div style={{ fontSize: '11px', fontFamily: 'monospace', color: '#475569', marginTop: '4px' }}>
                          {order.carrier || 'Track'}: {order.tracking_number}
                        </div>
                      )}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <button
                        onClick={() => setSelectedOrder(order)}
                        className="btn btn-outline"
                        style={{ padding: '5px 12px', fontSize: '12px', fontWeight: '600' }}
                      >
                        {order.fulfillment_status === 'shipped' || order.fulfillment_status === 'cancelled' || order.payment_status === 'refunded'
                          ? 'View Details'
                          : 'Prepare & Fulfill'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {selectedOrder && (
        <OrderPreparationModal
          order={selectedOrder}
          onClose={() => setSelectedOrder(null)}
          onOrderUpdated={handleOrderUpdated}
        />
      )}
    </div>
  );
}
