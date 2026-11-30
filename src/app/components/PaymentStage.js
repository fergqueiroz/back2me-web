'use client';

import { PaymentElement, useStripe, useElements } from '@stripe/react-stripe-js';
import { useState, useRef } from 'react';

export default function PaymentStage({
  onPaymentSuccess,
  processing,
  setProcessing,
  defaultBillingEmail = null,
  returnUrl = null,
}) {
  const stripe = useStripe();
  const elements = useElements();
  const [errorMessage, setErrorMessage] = useState('');
  const [isReady, setIsReady] = useState(false);
  const [paymentLocked, setPaymentLocked] = useState(false);
  const submittingRef = useRef(false);
  const paymentLockedRef = useRef(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!stripe || !elements || submittingRef.current || paymentLockedRef.current || processing) {
      return;
    }

    submittingRef.current = true;
    setProcessing(true);
    setErrorMessage('');

    try {
      const { error, paymentIntent } = await stripe.confirmPayment({
        elements,
        confirmParams: {
          return_url: returnUrl || `${window.location.origin}/checkout/success`,
        },
        redirect: 'if_required',
      });

      if (error) {
        // Recoverable card decline / validation error — unlock so customer can fix details and retry
        setErrorMessage(error.message);
        submittingRef.current = false;
        setProcessing(false);
      } else if (
        paymentIntent &&
        (paymentIntent.status === 'succeeded' || paymentIntent.status === 'processing')
      ) {
        // Payment accepted by Stripe — permanently lock this form to prevent accidental double submission
        paymentLockedRef.current = true;
        setPaymentLocked(true);
        onPaymentSuccess(paymentIntent.id, paymentIntent.status);
      } else {
        // Requires additional action or redirect happened
        submittingRef.current = false;
        setProcessing(false);
      }
    } catch (unexpectedErr) {
      setErrorMessage(unexpectedErr?.message || 'Unable to submit payment. Please try again.');
      submittingRef.current = false;
      setProcessing(false);
    }
  };

  const isDisabled = !stripe || !elements || !isReady || processing || paymentLocked;

  return (
    <div className="payment-stage-container">
      <form onSubmit={handleSubmit} id="stripe-payment-form">
        <div className="stripe-element-wrapper">
          <PaymentElement
            onReady={() => setIsReady(true)}
            options={{
              layout: {
                type: 'tabs',
                defaultCollapsed: false,
              },
              business: {
                name: 'Back2Me Global',
              },
              ...(defaultBillingEmail ? { defaultValues: { billingDetails: { email: defaultBillingEmail } } } : {}),
            }}
          />
        </div>

        {errorMessage && (
          <div className="payment-error">
            <span className="error-icon">⚠️</span>
            {errorMessage}
          </div>
        )}

        <div className="security-badges">
          <div className="badge">
            <span className="lock-icon">🔒</span>
            Encrypted SSL Connection
          </div>
          <div className="badge">
            <span className="pci-icon">🛡️</span>
            PCI-DSS Compliant via Stripe
          </div>
        </div>

        <button
          type="submit"
          className={`btn btn-orange w-full stripe-pay-btn ${processing || paymentLocked ? 'loading' : ''}`}
          disabled={isDisabled}
        >
          {paymentLocked ? (
            <span className="btn-loading-content">
              <span className="spinner"></span>
              Payment Received — Finalizing Order...
            </span>
          ) : processing ? (
            <span className="btn-loading-content">
              <span className="spinner"></span>
              Processing Payment...
            </span>
          ) : (
            'Complete Secure Payment'
          )}
        </button>
      </form>
    </div>
  );
}
