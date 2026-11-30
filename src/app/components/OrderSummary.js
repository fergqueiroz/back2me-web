'use client';

export default function OrderSummary({ 
  planDetails, 
  items, 
  billingCycle, 
  shippingInfo, 
  onProceed, 
  processing, 
  currentStep,
  taxAmount = null,
  taxBreakdown = null,
  amountDue = null,
}) {
  const hardwareTotal = items.reduce((sum, item) => sum + (item.price * item.quantity), 0);
  const totalItemsCount = items.reduce((sum, item) => sum + item.quantity, 0);
  
  const extraItemsCount = Math.max(0, totalItemsCount - planDetails.limit);
  const extraFeePerUnit = billingCycle === 'monthly' ? 1.0 : 10.0;
  const totalExtraFee = extraItemsCount * extraFeePerUnit;
  
  const baseSubscription = billingCycle === 'monthly' ? planDetails.monthlyPrice : planDetails.yearlyPrice;
  const recurringTotal = parseFloat(baseSubscription) + totalExtraFee;
  
  const shippingCost = shippingInfo ? shippingInfo.price : 0;
  const oneTimePaymentTotal = hardwareTotal + shippingCost;
  const subtotalBeforeTax = hardwareTotal + shippingCost + recurringTotal;

  // Determine button text and visibility
  // Step 3: Payment button is inside PaymentStage, so hide the sidebar button
  const showButton = currentStep !== 3;
  let buttonLabel = 'Complete Information';
  if (onProceed) {
    if (processing) {
      buttonLabel = 'Setting up payment...';
    } else if (currentStep === 2 && (!shippingInfo || !shippingInfo.isValid)) {
      buttonLabel = 'Complete Delivery Address';
    } else {
      buttonLabel = 'Proceed to Secure Payment →';
    }
  }

  // Exact Stripe invoice amount due is displayed on Step 3 once calculated.
  // In earlier steps, or if tax was invalidated, display the pre-tax total (never display fake/estimated tax).
  const finalTotalToday = (currentStep === 3 && amountDue != null) 
    ? amountDue 
    : subtotalBeforeTax;

  return (
    <div className="order-summary-sidebar">
      <div className="summary-card">
        <h3>Order Summary</h3>
        
        <div className="summary-section">
          <div className="summary-row">
            <span>Selected Plan:</span>
            <strong>{planDetails.name}</strong>
          </div>
          <div className="summary-row">
            <span>Billing Cycle:</span>
            <span className="capitalize">{billingCycle}</span>
          </div>
          <div className="summary-row">
            <span>Coverage:</span>
            <span id="order-summary-coverage-included">
              {planDetails.limit} included {planDetails.limit === 1 ? 'item' : 'items'}
            </span>
          </div>
          {extraItemsCount > 0 && (
            <div className="summary-row sub extra" id="order-summary-coverage-extra-row">
              <span>+ {extraItemsCount} extra {extraItemsCount === 1 ? 'item' : 'items'}</span>
              <span></span>
            </div>
          )}
          <div className="summary-row" style={{ fontWeight: '600', color: 'var(--navy)' }}>
            <span>Total Coverage:</span>
            <span id="order-summary-coverage-total">
              {Math.max(planDetails.limit, totalItemsCount)} {Math.max(planDetails.limit, totalItemsCount) === 1 ? 'item covered' : 'items covered'}
            </span>
          </div>
        </div>

        {/* Hardware Costs */}
        <div className="summary-section">
          <div className="summary-row highlight">
            <span>One-time Payment (Hardware)</span>
          </div>
          {items.map((item, i) => item.quantity > 0 && (
            <div key={i} className="summary-row sub">
              <span>{item.quantity}x {item.name} {item.size ? `(${item.size})` : ''}</span>
              <span>${(item.price * item.quantity).toFixed(2)}</span>
            </div>
          ))}
          <div className="summary-row sub" style={{ fontWeight: '600', color: 'var(--navy)', borderTop: '1px dotted var(--border-gray)', paddingTop: '6px', marginTop: '6px' }}>
            <span>Hardware Subtotal:</span>
            <span id="order-summary-hardware-subtotal">${hardwareTotal.toFixed(2)}</span>
          </div>
          <div className="summary-row sub">
            <span>Shipping</span>
            <span>
              {!shippingInfo ? (
                <em style={{fontSize: '0.8rem'}}>Calculated at next step</em>
              ) : (
                shippingInfo.price === 0 ? <strong className="free">FREE</strong> : `$${shippingInfo.price.toFixed(2)}`
              )}
            </span>
          </div>
          {shippingInfo && (
            <div className="summary-row sub-detail">
              <span>{shippingInfo.zoneName} - {shippingInfo.methodName}</span>
              <span>{shippingInfo.days}</span>
            </div>
          )}
          <div className="summary-row total hardware-summary-row" style={{ marginTop: '10px', paddingTop: '10px', borderTop: '1px solid var(--border-gray)', fontSize: '0.98rem' }}>
            <span>One-Time Payment Total:</span>
            <strong id="order-summary-one-time-total" style={{ fontSize: '1.15rem', color: 'var(--navy)' }}>
              ${oneTimePaymentTotal.toFixed(2)}
            </strong>
          </div>
        </div>

        {/* Subscription Costs */}
        <div className="summary-section">
          <div className="summary-row highlight">
            <span>Subscription (1st {billingCycle === 'monthly' ? 'month' : 'year'})</span>
          </div>
          <div className="summary-row sub">
            <span>{planDetails.name} Base</span>
            <span>${parseFloat(baseSubscription).toFixed(2)}</span>
          </div>
          {extraItemsCount > 0 && (
            <div className="summary-row sub extra">
              <span>{extraItemsCount}x Extra Items Fee</span>
              <span>${totalExtraFee.toFixed(2)}</span>
            </div>
          )}
          <div className="summary-row total recurring-summary-row">
            <span>Recurring Total:</span>
            <strong>${recurringTotal.toFixed(2)}/{billingCycle === 'monthly' ? 'mo' : 'yr'}</strong>
          </div>
        </div>

        {/* Sales Tax Line */}
        <div className="summary-section">
          <div className="summary-row sub">
            <span>Sales Tax</span>
            <span id="order-summary-tax-value">
              {currentStep === 3 && taxAmount != null ? (
                taxAmount === 0 ? '$0.00' : `$${taxAmount.toFixed(2)}`
              ) : (
                <em style={{fontSize: '0.8rem', color: '#64748b'}}>Calculated at payment step</em>
              )}
            </span>
          </div>

        </div>

        {/* Final Total Today */}
        <div className="summary-section final-total-section">
          <div className="summary-row total">
            <span>Total to pay today:</span>
            <strong id="order-summary-total-value">${finalTotalToday.toFixed(2)}</strong>
          </div>
        </div>

        {showButton && (
          <button 
            className={`btn btn-orange w-full ${processing ? 'loading' : ''}`} 
            style={{ marginTop: '24px' }}
            onClick={onProceed}
            disabled={!onProceed || !shippingInfo || !shippingInfo.isValid || processing}
            id="order-summary-proceed-btn"
          >
            {processing ? (
              <span className="btn-loading-content">
                <span className="spinner"></span>
                Setting up payment...
              </span>
            ) : buttonLabel}
          </button>
        )}

        <p className="summary-disclaimer">
          {currentStep === 3 
            ? 'Your payment is processed securely by Stripe. We never store your card details.'
            : 'Secure encrypted payment via Stripe. Cancel or change plans anytime in your dashboard.'
          }
        </p>
      </div>
    </div>
  );
}
