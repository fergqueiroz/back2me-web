'use client';

import { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import Link from 'next/link';
import { calculateSubscriptionRecommendation, formatCents } from '@/lib/subscription-recommendation';
import { calculateShippingRate } from '@/lib/shipping-zones';
import StripeProvider from '@/app/components/StripeProvider';
import PaymentStage from '@/app/components/PaymentStage';

const HARDWARE_CATALOG = [
  {
    id: 'wristband_orange',
    name: 'Smart Wristband — Orange',
    type: 'wristband',
    color: 'orange',
    price: 5.00,
    priceCents: 500,
    image: '/products/back2meorangewristband.jpg',
    desc: 'Soft, hypoallergenic silicone wristband for kids and elderly.',
  },
  {
    id: 'wristband_navy',
    name: 'Smart Wristband — Navy Blue',
    type: 'wristband',
    color: 'navy',
    price: 5.00,
    priceCents: 500,
    image: '/products/back2mebluewristband.jpg',
    desc: 'Durable, waterproof silicone wristband for active everyday use.',
  },
  {
    id: 'pettag_orange',
    name: 'Smart Pet Tag — Orange',
    type: 'pet_tag',
    color: 'orange',
    price: 5.00,
    priceCents: 500,
    image: '/products/back2meorangepettag.jpg',
    desc: 'Silent, lightweight tag with stainless steel ring for pet collars.',
  },
  {
    id: 'pettag_navy',
    name: 'Smart Pet Tag — Navy Blue',
    type: 'pet_tag',
    color: 'navy',
    price: 5.00,
    priceCents: 500,
    image: '/products/back2mebluepettag.jpg',
    desc: 'Scratch-resistant, non-jingling waterproof collar tag.',
  },
  {
    id: 'luggagetag_orange',
    name: 'Smart Luggage Tag — Orange',
    type: 'luggage_tag',
    color: 'orange',
    price: 5.00,
    priceCents: 500,
    image: '/products/back2meorangetag.jpg',
    desc: 'High-visibility strap tag for luggage, backpacks, and gear.',
  },
  {
    id: 'luggagetag_navy',
    name: 'Smart Luggage Tag — Navy Blue',
    type: 'luggage_tag',
    color: 'navy',
    price: 5.00,
    priceCents: 500,
    image: '/products/back2mebluetag.jpg',
    desc: 'Subtle, ultra-durable tag for briefcases, instruments, and bags.',
  },
  {
    id: 'sticker_orange_small',
    name: 'Smart QR Sticker — Orange (1x1 in)',
    type: 'sticker',
    color: 'orange',
    size: '1x1',
    price: 3.00,
    priceCents: 300,
    image: '/products/back2meorangesticker.jpg',
    desc: 'Weatherproof vinyl sticker for phones, wallets, and keys.',
  },
  {
    id: 'sticker_orange_large',
    name: 'Smart QR Sticker — Orange (2x2 in)',
    type: 'sticker',
    color: 'orange',
    size: '2x2',
    price: 3.00,
    priceCents: 300,
    image: '/products/back2meorangesticker.jpg',
    desc: 'High-visibility decal for laptops, helmets, and sports gear.',
  },
  {
    id: 'sticker_navy_small',
    name: 'Smart QR Sticker — Navy Blue (1x1 in)',
    type: 'sticker',
    color: 'navy',
    size: '1x1',
    price: 3.00,
    priceCents: 300,
    image: '/products/back2mebluesticker.PNG',
    desc: 'Waterproof, discreet sticker for compact personal electronics.',
  },
  {
    id: 'sticker_navy_large',
    name: 'Smart QR Sticker — Navy Blue (2x2 in)',
    type: 'sticker',
    color: 'navy',
    size: '2x2',
    price: 3.00,
    priceCents: 300,
    image: '/products/back2mebluesticker.PNG',
    desc: 'Scratch-resistant heavy-duty decal for luggage and cases.',
  },
];

export default function OrderHardwarePage() {
  const router = useRouter();
  const supabase = createClient();

  const [loading, setLoading] = useState(true);
  const [profile, setProfile] = useState(null);
  const [subscriptionBillingCycle, setSubscriptionBillingCycle] = useState(null);
  const [subscriptionBillingError, setSubscriptionBillingError] = useState('');
  const [activeSlotsCount, setActiveSlotsCount] = useState(0);
  const [stock, setStock] = useState({});
  const [quantities, setQuantities] = useState({});

  // Recommendation & Option selection (no auto-selection!)
  const [selectedOptionKey, setSelectedOptionKey] = useState(null);

  // Shipping information
  const [shippingInfo, setShippingInfo] = useState({
    name: '',
    street: '',
    line2: '',
    city: '',
    state: '',
    zip: '',
    country: 'US',
    method: 'standard',
  });

  // Checkout & Payment State
  const [checkoutStep, setCheckoutStep] = useState('select'); // 'select' | 'payment' | 'success'
  const [isPreparingPayment, setIsPreparingPayment] = useState(false);
  const [isProcessingPayment, setIsProcessingPayment] = useState(false);
  const [clientSecret, setClientSecret] = useState('');
  const [paymentIntentId, setPaymentIntentId] = useState('');
  const [paidPaymentIntentId, setPaidPaymentIntentId] = useState('');
  const [confirmStatus, setConfirmStatus] = useState('idle'); // 'idle' | 'processing' | 'error'
  const [confirmStatusMessage, setConfirmStatusMessage] = useState('');
  const [recoveredAmountCents, setRecoveredAmountCents] = useState(null);
  const [orderBreakdown, setOrderBreakdown] = useState(null);
  const [errorMessage, setErrorMessage] = useState('');
  const [orderResult, setOrderResult] = useState(null);
  const isMountedRef = useRef(true);
  const activeConfirmLoopRef = useRef(null);

  const getPendingPiStorageKey = (userId) => `b2m_esub_pending_pi_${userId}`;

  const savePendingCheckout = (userId, data) => {
    if (typeof window === 'undefined' || !userId) return;
    try {
      window.sessionStorage.setItem(getPendingPiStorageKey(userId), JSON.stringify(data));
    } catch {}
  };

  const readPendingCheckout = (userId) => {
    if (typeof window === 'undefined' || !userId) return null;
    try {
      const raw = window.sessionStorage.getItem(getPendingPiStorageKey(userId));
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  };

  const clearPendingCheckout = (userId) => {
    if (typeof window === 'undefined' || !userId) return;
    try {
      window.sessionStorage.removeItem(getPendingPiStorageKey(userId));
    } catch {}
  };

  const clearStripeRedirectParams = () => {
    if (typeof window === 'undefined') return;
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has('payment_intent') || url.searchParams.has('redirect_status')) {
        url.searchParams.delete('payment_intent');
        url.searchParams.delete('payment_intent_client_secret');
        url.searchParams.delete('redirect_status');
        window.history.replaceState({}, '', url.pathname + (url.search || ''));
      }
    } catch {}
  };

  useEffect(() => {
    isMountedRef.current = true;
    loadData({ checkRecovery: true });
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  async function loadData({ checkRecovery = false } = {}) {
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        router.push('/login?next=/dashboard/order');
        return;
      }

      const [profileRes, tagsRes, ordersRes, stockRes, subDetailsRes] = await Promise.all([
        supabase.from('profiles').select('*').eq('id', user.id).single(),
        supabase.from('tags').select('id', { count: 'exact', head: true }).eq('user_id', user.id).neq('status', 'deactivated'),
        supabase.from('orders').select('items').eq('user_id', user.id).eq('payment_status', 'paid'),
        fetch('/api/inventory/stock').then(r => r.json()).catch(() => ({ stock: {} })),
        fetch('/api/checkout/existing-subscriber')
          .then(async (r) => ({ ok: r.ok, data: await r.json().catch(() => ({})) }))
          .catch(() => ({ ok: false, data: { error: 'Network error loading subscription billing details.' } }))
      ]);

      if (profileRes.data) {
        const mergedProfile = { ...profileRes.data };
        const hasActiveSub = profileRes.data.plan_status === 'active' && Boolean(profileRes.data.subscription_id);
        if (hasActiveSub) {
          if (subDetailsRes.ok && (subDetailsRes.data?.billingCycle === 'year' || subDetailsRes.data?.billingCycle === 'month')) {
            setSubscriptionBillingCycle(subDetailsRes.data.billingCycle);
            setSubscriptionBillingError('');
            if (subDetailsRes.data?.plan) mergedProfile.plan = subDetailsRes.data.plan;
            if (subDetailsRes.data?.tagLimit) mergedProfile.tag_limit = subDetailsRes.data.tagLimit;
          } else {
            setSubscriptionBillingCycle(null);
            setSubscriptionBillingError(
              subDetailsRes.data?.error || 'Unable to verify your current subscription billing cycle from Stripe. Please refresh and try again.'
            );
          }
        }
        setProfile(mergedProfile);
        setShippingInfo({
          name: profileRes.data.shipping_name || profileRes.data.name || '',
          street: profileRes.data.shipping_street || '',
          line2: '',
          city: profileRes.data.shipping_city || '',
          state: profileRes.data.shipping_state || '',
          zip: profileRes.data.shipping_zip || '',
          country: profileRes.data.shipping_country || 'US',
          method: 'standard',
        });
      }

      const activatedCount = tagsRes.count || 0;
      let totalPurchased = 0;
      (ordersRes.data || []).forEach(o => {
        (o.items || []).forEach(it => {
          totalPurchased += (it.quantity || 0);
        });
      });
      setActiveSlotsCount(Math.max(activatedCount, totalPurchased));

      if (stockRes?.stock) {
        setStock(stockRes.stock);
      }

      // Recover an existing successful or in-flight PaymentIntent after page refresh or payment redirect
      if (checkRecovery && typeof window !== 'undefined') {
        const urlParams = new URLSearchParams(window.location.search);
        const redirectPi = urlParams.get('payment_intent');
        const savedPending = readPendingCheckout(user.id);
        const candidatePi = redirectPi || savedPending?.paymentIntentId || null;

        if (candidatePi) {
          try {
            const statusRes = await fetch(
              `/api/checkout/existing-subscriber/confirm?paymentIntentId=${encodeURIComponent(candidatePi)}`
            );
            const statusData = await statusRes.json().catch(() => ({}));

            if (statusRes.ok && statusData.fulfillmentStatus === 'completed') {
              clearPendingCheckout(user.id);
              clearStripeRedirectParams();
              if (savedPending?.breakdown) setOrderBreakdown(savedPending.breakdown);
              if (statusData.amountPaidCents) setRecoveredAmountCents(statusData.amountPaidCents);
              setOrderResult(statusData.result || {});
              setPaidPaymentIntentId(candidatePi);
              setConfirmStatus('idle');
              setCheckoutStep('success');
            } else if (
              statusRes.ok &&
              (statusData.paymentStatus === 'succeeded' || statusData.paymentStatus === 'processing')
            ) {
              if (savedPending?.breakdown) setOrderBreakdown(savedPending.breakdown);
              if (statusData.amountPaidCents) setRecoveredAmountCents(statusData.amountPaidCents);
              setPaymentIntentId(candidatePi);
              setPaidPaymentIntentId(candidatePi);
              setCheckoutStep('payment');
              setConfirmStatus('processing');
              setConfirmStatusMessage(
                statusData.paymentStatus === 'processing'
                  ? 'Your payment is being processed by your bank. We will finalize your order automatically.'
                  : 'Payment received. Finalizing your order and subscription...'
              );
              confirmOrderWithPolling(candidatePi, user.id);
            } else if (statusRes.ok || statusRes.status === 400 || statusRes.status === 403 || statusRes.status === 404) {
              // Payment was never completed (e.g. refreshed before paying or canceled) — safe to clear
              clearPendingCheckout(user.id);
              if (redirectPi) clearStripeRedirectParams();
            }
          } catch (recoverErr) {
            console.warn('Unable to check pending payment status on load:', recoverErr);
          }
        }
      }
    } catch (err) {
      console.error('Error loading order data:', err);
    } finally {
      setLoading(false);
    }
  }

  // Update quantity for an item: resets explicit option selection so customer reviews updated options!
  const updateQuantity = (itemId, delta) => {
    setQuantities(prev => {
      const current = prev[itemId] || 0;
      const next = Math.max(0, current + delta);
      const maxStock = stock[itemId] ?? 20;
      if (next > maxStock) {
        alert(`Only ${maxStock} items available in stock for this product.`);
        return prev;
      }
      return { ...prev, [itemId]: next };
    });

    // Reset option selection on quantity change
    setSelectedOptionKey(null);
    setClientSecret('');
    setPaymentIntentId('');
    setOrderBreakdown(null);
  };

  // Selected hardware items
  const selectedItems = HARDWARE_CATALOG
    .filter(item => (quantities[item.id] || 0) > 0)
    .map(item => ({
      ...item,
      quantity: quantities[item.id],
    }));

  const totalHardwareCount = selectedItems.reduce((sum, item) => sum + item.quantity, 0);
  const hardwareSubtotalCents = selectedItems.reduce((sum, item) => sum + (item.priceCents * item.quantity), 0);

  // Compute available slots
  const tagLimit = profile?.tag_limit || 3;
  const availableUnusedSlots = Math.max(0, tagLimit - activeSlotsCount);

  // Run Recommendation Engine using verified Stripe billing interval (never silently default to monthly)
  const recommendation = subscriptionBillingCycle
    ? calculateSubscriptionRecommendation({
        currentPlan: profile?.plan || 'starter',
        billingCycle: subscriptionBillingCycle,
        activeSlotsCount,
        currentTagLimit: tagLimit,
        newHardwareCount: totalHardwareCount,
      })
    : {
        needsSubscriptionChange: false,
        currentPlan: profile?.plan || 'starter',
        currentPlanName: profile?.plan || 'starter',
        billingCycle: null,
        activeSlotsCount,
        currentTagLimit: tagLimit,
        newHardwareCount: totalHardwareCount,
        availableUnusedSlots,
        hardwareCoveredByExisting: 0,
        additionalSlotsRequired: Math.max(0, totalHardwareCount - availableUnusedSlots),
        totalTargetSlots: Math.max(tagLimit, activeSlotsCount + totalHardwareCount),
        currentRecurringCostCents: 0,
        currentRecurringFormatted: '—',
        options: [],
        recommendedOptionKey: 'none',
        recommendedOption: null,
        savingsCents: 0,
        savingsFormatted: '$0',
        explanation: '',
      };

  // Authoritative shipping calculation using shared shipping-zones.js rules
  const shippingQuote = calculateShippingRate({
    country: shippingInfo.country || 'US',
    method: shippingInfo.method || 'standard',
    hardwareSubtotalCents,
  });
  const isFreeShipping = shippingQuote.isFree;
  const estimatedShippingCents = shippingQuote.shippingCents;

  // Gates for Proceed to Payment
  const isActiveSubscriber = profile?.plan_status === 'active' && !!profile?.subscription_id;
  const isBillingCycleVerified = Boolean(subscriptionBillingCycle) && !subscriptionBillingError;
  const isHardwareSelected = totalHardwareCount > 0;
  const isSubscriptionOptionSatisfied = !recommendation.needsSubscriptionChange || Boolean(selectedOptionKey);
  const isShippingComplete = Boolean(
    shippingInfo.name?.trim() &&
    shippingInfo.street?.trim() &&
    shippingInfo.city?.trim() &&
    shippingInfo.state?.trim() &&
    shippingInfo.zip?.trim()
  );
  const canProceedToPayment = isBillingCycleVerified && isHardwareSelected && isSubscriptionOptionSatisfied && isShippingComplete;

  // Handle Proceed to Payment
  const handleProceedToPayment = async () => {
    if (!isHardwareSelected) {
      alert('Please select at least one physical product to order.');
      return;
    }

    if (recommendation.needsSubscriptionChange && !selectedOptionKey) {
      alert('Please review and select a subscription option in Step 2 before proceeding.');
      return;
    }

    if (!isShippingComplete) {
      alert('Please fill in complete shipping address information.');
      return;
    }

    setIsPreparingPayment(true);
    setErrorMessage('');

    try {
      const payload = {
        items: selectedItems.map(item => ({
          name: item.name,
          price: item.price,
          quantity: item.quantity,
          sku: item.id,
          size: item.size || null,
        })),
        shippingInfo: {
          customerName: shippingInfo.name,
          address: {
            line1: shippingInfo.street,
            line2: shippingInfo.line2 || '',
            city: shippingInfo.city,
            state: shippingInfo.state,
            postal_code: shippingInfo.zip,
            country: shippingInfo.country,
          },
          methodName: shippingInfo.method === 'standard' ? 'Standard Economy' : 'Priority Express',
          price: (estimatedShippingCents / 100).toFixed(2),
        },
        selectedOptionKey: recommendation.needsSubscriptionChange ? selectedOptionKey : 'none',
      };

      const res = await fetch('/api/checkout/existing-subscriber', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to initialize payment.');
      }

      setClientSecret(data.clientSecret);
      setPaymentIntentId(data.paymentIntentId);
      setPaidPaymentIntentId('');
      setConfirmStatus('idle');
      setConfirmStatusMessage('');
      setOrderBreakdown(data.breakdown);
      if (profile?.id && data.paymentIntentId) {
        savePendingCheckout(profile.id, {
          paymentIntentId: data.paymentIntentId,
          breakdown: data.breakdown,
          totalHardwareCount,
          paid: false,
          createdAt: Date.now(),
        });
      }
      setCheckoutStep('payment');
    } catch (err) {
      console.error('Error preparing checkout:', err);
      setErrorMessage(err.message || 'Failed to prepare payment.');
    } finally {
      setIsPreparingPayment(false);
    }
  };

  // Bounded polling helper for confirming an already-succeeded PaymentIntent without double charging
  const confirmOrderWithPolling = async (targetPiId, explicitUserId = null) => {
    const resolvedUserId = explicitUserId || profile?.id || null;
    const loopToken = Symbol('confirmLoop');
    activeConfirmLoopRef.current = loopToken;

    setIsProcessingPayment(true);
    setConfirmStatus('processing');
    setErrorMessage('');
    setConfirmStatusMessage('Payment received. Finalizing your order and subscription...');

    const maxAttempts = 18;
    const pollDelayMs = 1500;

    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (!isMountedRef.current || activeConfirmLoopRef.current !== loopToken) return;

        const confirmRes = await fetch('/api/checkout/existing-subscriber/confirm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paymentIntentId: targetPiId }),
        });

        const confirmData = await confirmRes.json().catch(() => ({}));

        if (confirmRes.status === 202 || confirmData.status === 'processing') {
          setConfirmStatus('processing');
          setConfirmStatusMessage(
            confirmData.message || 'Payment received. Finalizing your order and subscription...'
          );
          if (attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, pollDelayMs));
            continue;
          }
          setConfirmStatus('error');
          setErrorMessage(
            'Your payment succeeded and your order is still finalizing. Do not pay again — click "Check Order Status" below in a moment.'
          );
          return;
        }

        if (!confirmRes.ok) {
          throw new Error(confirmData.error || 'Failed to confirm order.');
        }

        // Fulfillment confirmed!
        if (resolvedUserId) clearPendingCheckout(resolvedUserId);
        clearStripeRedirectParams();
        setOrderResult(confirmData.result || {});
        setConfirmStatus('idle');
        setConfirmStatusMessage('');
        setCheckoutStep('success');
        // Refresh account profile & slot usage in the background so header reflects updated plan & capacity
        loadData({ checkRecovery: false });
        return;
      }
    } catch (err) {
      console.error('Error confirming payment:', err);
      if (!isMountedRef.current || activeConfirmLoopRef.current !== loopToken) return;
      setConfirmStatus('error');
      setErrorMessage(
        err.message ||
          'Your payment succeeded, but confirming your order encountered a temporary delay. Please click "Check Order Status" — do not submit another payment.'
      );
    } finally {
      if (isMountedRef.current && activeConfirmLoopRef.current === loopToken) {
        setIsProcessingPayment(false);
      }
    }
  };

  // Handle Payment Succeeded
  const handlePaymentSuccess = async (succeededPaymentIntentId) => {
    const targetPiId = succeededPaymentIntentId || paymentIntentId;
    setPaidPaymentIntentId(targetPiId);
    if (profile?.id && targetPiId) {
      savePendingCheckout(profile.id, {
        paymentIntentId: targetPiId,
        breakdown: orderBreakdown,
        totalHardwareCount,
        paid: true,
        createdAt: Date.now(),
      });
    }
    await confirmOrderWithPolling(targetPiId, profile?.id);
  };

  if (loading) {
    return (
      <div className="dash-loading">
        <div className="dash-spinner" />
        <p>Loading catalog and account limits...</p>
      </div>
    );
  }

  // ── ONBOARDING STATE FOR USERS WITHOUT ACTIVE SUBSCRIPTION ──
  if (!isActiveSubscriber) {
    return (
      <div className="dash-page">
        <div style={{
          maxWidth: '680px',
          margin: '40px auto',
          background: '#fff',
          borderRadius: '16px',
          padding: '44px 32px',
          border: '1px solid #e8ecf1',
          textAlign: 'center',
          boxShadow: '0 4px 20px rgba(0,0,0,0.04)'
        }}>
          <div style={{
            width: '64px',
            height: '64px',
            borderRadius: '16px',
            background: 'linear-gradient(135deg, #fff7ed, #ffedd5)',
            border: '1.5px solid #fdba74',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: '2rem',
            margin: '0 auto 20px'
          }}>
            🛡️
          </div>
          <h2 style={{ fontSize: '1.5rem', color: '#1a2744', margin: '0 0 12px', fontWeight: '800' }}>
            Active Protection Plan Required
          </h2>
          <p style={{ color: '#555', fontSize: '0.98rem', lineHeight: 1.6, margin: '0 auto 28px', maxWidth: '520px' }}>
            The hardware catalog and capacity management are exclusively available to customers with an active protection plan. To get started, please select a plan and choose your included physical kit items.
          </p>
          <div style={{ display: 'flex', justifyContent: 'center', gap: '16px', flexWrap: 'wrap' }}>
            <Link
              href="/#pricing"
              className="btn btn-orange"
              id="order-choose-plan-btn"
              style={{ padding: '14px 32px', fontSize: '1rem', fontWeight: '700' }}
            >
              Choose Your Plan →
            </Link>
            <Link
              href="/dashboard"
              className="btn btn-outline"
              style={{ padding: '14px 24px', fontSize: '1rem' }}
            >
              ← Return to Dashboard
            </Link>
          </div>
        </div>
      </div>
    );
  }

  // ── ACTIVE SUBSCRIBER HARDWARE ORDERING ──
  return (
    <div className="dash-page">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px' }}>
        <div>
          <h1 className="dash-page-title" style={{ margin: 0 }}>Order Hardware</h1>
          <p style={{ color: '#666', fontSize: '0.92rem', margin: '4px 0 0' }}>
            Add smart tags, wristbands, and stickers to your active account with smart capacity management.
          </p>
        </div>
      </div>

      {/* ── Active Subscriber Header ── */}
      <div style={{
        background: '#fff',
        borderRadius: '14px',
        border: '1px solid #e8ecf1',
        padding: '16px 20px',
        marginBottom: '28px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: '16px',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
          <div style={{
            width: '48px',
            height: '48px',
            borderRadius: '12px',
            background: 'linear-gradient(135deg, #1a2744, #2a3d66)',
            color: '#fff',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: '1.4rem'
          }}>
            🛡️
          </div>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '4px' }}>
              <span style={{ fontWeight: '700', fontSize: '1.05rem', color: '#1a2744', textTransform: 'capitalize' }}>
                {profile?.plan || 'Starter'} Plan
              </span>
              <span className="dash-stat-status active" style={{ position: 'static' }}>
                Active Subscriber
              </span>
            </div>
            <p style={{ color: '#666', fontSize: '0.88rem', margin: 0 }}>
              <strong>{activeSlotsCount}</strong> of <strong>{tagLimit}</strong> protection slots currently in use.
            </p>
          </div>
        </div>

        <div style={{
          background: availableUnusedSlots > 0 ? '#ecfdf5' : '#fef3c7',
          border: `1px solid ${availableUnusedSlots > 0 ? '#a7f3d0' : '#fde68a'}`,
          borderRadius: '10px',
          padding: '8px 16px',
          textAlign: 'right'
        }}>
          <span style={{ fontSize: '0.75rem', fontWeight: '600', textTransform: 'uppercase', letterSpacing: '0.5px', color: availableUnusedSlots > 0 ? '#047857' : '#92400e', display: 'block' }}>
            Available Included Slots
          </span>
          <span style={{ fontSize: '1.25rem', fontWeight: '800', color: availableUnusedSlots > 0 ? '#065f46' : '#b45309' }}>
            {availableUnusedSlots} slot{availableUnusedSlots !== 1 ? 's' : ''} available
          </span>
        </div>
      </div>

      {checkoutStep === 'payment' && (clientSecret || paidPaymentIntentId) ? (
        /* ── Step 2: Payment Stage ── */
        <div style={{ maxWidth: '640px', margin: '0 auto', background: '#fff', borderRadius: '16px', padding: '32px', border: '1px solid #e8ecf1' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '24px', borderBottom: '1px solid #e8ecf1', paddingBottom: '16px' }}>
            <div>
              <h2 style={{ fontSize: '1.3rem', color: '#1a2744', margin: '0 0 4px' }}>
                {paidPaymentIntentId ? 'Finalizing Your Order' : 'Complete Your Order'}
              </h2>
              <p style={{ color: '#888', fontSize: '0.85rem', margin: 0 }}>
                {paidPaymentIntentId ? 'Payment received — confirming your subscription and order' : 'Safe & encrypted checkout via Stripe'}
              </p>
            </div>
            {!paidPaymentIntentId && (
              <button
                onClick={() => {
                  if (profile?.id) clearPendingCheckout(profile.id);
                  setCheckoutStep('select');
                }}
                className="btn btn-outline"
                style={{ padding: '6px 14px', fontSize: '0.85rem' }}
                disabled={isProcessingPayment}
              >
                ← Back to Order
              </button>
            )}
          </div>

          {/* Breakdown Header */}
          {(!paidPaymentIntentId || orderBreakdown) && (
          <div style={{ background: '#f8f9fb', borderRadius: '12px', padding: '16px 20px', marginBottom: '20px', border: '1px solid #e8ecf1' }}>
            <div style={{ fontSize: '0.72rem', fontWeight: '700', textTransform: 'uppercase', letterSpacing: '0.6px', color: '#64748b', marginBottom: '10px' }}>
              One-Time Charges Due Today
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px' }}>
              <span style={{ color: '#666', fontSize: '0.9rem' }}>Hardware Subtotal ({totalHardwareCount} item{totalHardwareCount !== 1 ? 's' : ''}):</span>
              <span style={{ fontWeight: '600', color: '#1a2744' }}>
                {orderBreakdown ? formatCents(orderBreakdown.hardwareSubtotal) : `$${(hardwareSubtotalCents/100).toFixed(2)}`}
              </span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px' }}>
              <span style={{ color: '#666', fontSize: '0.9rem' }}>
                Shipping ({orderBreakdown?.shippingMethod || shippingQuote.methodName}):
              </span>
              <span style={{ fontWeight: '600', color: orderBreakdown?.shipping === 0 ? '#059669' : '#1a2744' }}>
                {orderBreakdown?.shipping === 0 ? 'FREE' : formatCents(orderBreakdown?.shipping || 0)}
              </span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px' }}>
              <span style={{ color: '#666', fontSize: '0.9rem' }}>Sales Tax (Stripe Tax):</span>
              <span style={{ fontWeight: '600', color: '#1a2744' }}>
                {formatCents(orderBreakdown?.tax || 0)}
              </span>
            </div>
            {orderBreakdown?.proration > 0 && (
              <div style={{ borderTop: '1px dashed #cbd5e1', paddingTop: '10px', marginTop: '10px', marginBottom: '8px' }}>
                <div style={{ fontSize: '0.72rem', fontWeight: '700', textTransform: 'uppercase', letterSpacing: '0.6px', color: 'var(--orange)', marginBottom: '6px' }}>
                  Prorated Subscription Adjustment Due Today
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span style={{ color: '#666', fontSize: '0.9rem' }}>
                    {orderBreakdown.futurePlanName} proration (remainder of current {orderBreakdown.futureBillingCycle === 'year' ? 'annual' : 'monthly'} cycle):
                  </span>
                  <span style={{ fontWeight: '600', color: 'var(--orange)' }}>
                    +{formatCents(orderBreakdown.proration)}
                  </span>
                </div>
              </div>
            )}
            <div style={{ borderTop: '1px solid #e2e8f0', paddingTop: '10px', marginTop: '10px', display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ fontWeight: '700', fontSize: '1.05rem', color: '#1a2744' }}>Total Due Today:</span>
              <span style={{ fontWeight: '800', fontSize: '1.25rem', color: 'var(--orange)' }}>
                {orderBreakdown ? formatCents(orderBreakdown.totalDueToday) : `$${(hardwareSubtotalCents/100).toFixed(2)}`}
              </span>
            </div>
          </div>
          )}

          {/* Future Recurring Subscription Notice */}
          {orderBreakdown && (
            <div style={{ background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: '10px', padding: '14px 16px', marginBottom: '24px', fontSize: '0.85rem', color: '#166534', lineHeight: 1.55 }}>
              <strong>🔄 Future Recurring Subscription ({orderBreakdown.futureBillingCycle === 'year' ? 'Annual' : 'Monthly'}):</strong>{' '}
              {orderBreakdown.subscriptionChanged ? (
                <>
                  <strong>{orderBreakdown.futureRecurringFormatted}</strong> ({orderBreakdown.futurePlanName}) starting on your next billing date
                  {orderBreakdown.renewalDateIso ? ` (${new Date(orderBreakdown.renewalDateIso).toLocaleDateString()})` : ''}.
                  Your existing subscription and renewal cycle are preserved with no duplicate subscription.
                </>
              ) : (
                <>
                  Remains <strong>{orderBreakdown.futureRecurringFormatted}</strong> ({orderBreakdown.futurePlanName}). No additional recurring subscription fee.
                </>
              )}
            </div>
          )}

          {paidPaymentIntentId ? (
            <div style={{
              background: confirmStatus === 'error' ? '#fffbeb' : '#f0fdf4',
              border: `1px solid ${confirmStatus === 'error' ? '#fde68a' : '#bbf7d0'}`,
              borderRadius: '12px',
              padding: '24px',
              textAlign: 'center',
            }}>
              {confirmStatus === 'processing' ? (
                <>
                  <div className="dash-spinner" style={{ margin: '0 auto 14px' }} />
                  <h3 style={{ fontSize: '1.08rem', color: '#166534', margin: '0 0 8px' }}>
                    Payment Received — Finalizing Your Order
                  </h3>
                  <p style={{ color: '#166534', fontSize: '0.9rem', margin: 0, lineHeight: 1.5 }}>
                    {confirmStatusMessage || 'Your payment succeeded. We are updating your subscription and creating your hardware order...'}
                  </p>
                </>
              ) : (
                <>
                  <h3 style={{ fontSize: '1.08rem', color: '#92400e', margin: '0 0 8px' }}>
                    Payment Received — Confirmation Delayed
                  </h3>
                  <p style={{ color: '#92400e', fontSize: '0.9rem', margin: '0 0 16px', lineHeight: 1.5 }}>
                    {errorMessage || 'Your payment succeeded and we are still syncing your order. Please do not submit another payment.'}
                  </p>
                  <button
                    type="button"
                    onClick={() => confirmOrderWithPolling(paidPaymentIntentId, profile?.id)}
                    className="btn btn-orange"
                    style={{ padding: '10px 24px', fontSize: '0.95rem' }}
                    disabled={isProcessingPayment}
                  >
                    {isProcessingPayment ? 'Checking Status...' : 'Check Order Status'}
                  </button>
                </>
              )}
            </div>
          ) : (
            <>
              {errorMessage && (
                <div style={{ background: '#fef2f2', border: '1px solid #fecaca', color: '#991b1b', padding: '12px', borderRadius: '8px', marginBottom: '20px', fontSize: '0.9rem' }}>
                  ⚠️ {errorMessage}
                </div>
              )}

              <StripeProvider clientSecret={clientSecret}>
                <PaymentStage
                  onPaymentSuccess={handlePaymentSuccess}
                  processing={isProcessingPayment}
                  setProcessing={setIsProcessingPayment}
                  defaultBillingEmail={profile?.email || null}
                  returnUrl={typeof window !== 'undefined' ? `${window.location.origin}/dashboard/order` : null}
                />
              </StripeProvider>
            </>
          )}
        </div>
      ) : checkoutStep === 'success' ? (
        /* ── Step 3: Success Confirmation ── */
        <div style={{ maxWidth: '600px', margin: '40px auto', background: '#fff', borderRadius: '16px', padding: '40px 32px', border: '1px solid #e8ecf1', textAlign: 'center' }}>
          <div style={{ fontSize: '3.5rem', marginBottom: '16px' }}>🎉</div>
          <h2 style={{ fontSize: '1.6rem', color: '#1a2744', margin: '0 0 8px' }}>Order Confirmed!</h2>
          <p style={{ color: '#666', fontSize: '0.95rem', margin: '0 0 24px' }}>
            Thank you for ordering additional Back2Me hardware! Your tags are being prepared for dispatch.
          </p>

          <div style={{ background: '#f8f9fb', borderRadius: '12px', padding: '20px', textAlign: 'left', marginBottom: '28px', border: '1px solid #e8ecf1' }}>
            {orderResult?.orderNumber && (
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '10px' }}>
                <span style={{ color: '#666', fontSize: '0.9rem' }}>Order Number:</span>
                <span style={{ fontWeight: '700', color: '#1a2744', fontFamily: 'monospace' }}>{orderResult.orderNumber}</span>
              </div>
            )}
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '10px' }}>
              <span style={{ color: '#666', fontSize: '0.9rem' }}>Hardware Ordered:</span>
              <span style={{ fontWeight: '700', color: '#1a2744' }}>{orderResult?.itemsOrdered || orderResult?.tagsCount || totalHardwareCount} items</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '10px' }}>
              <span style={{ color: '#666', fontSize: '0.9rem' }}>Updated Tag Limit:</span>
              <span style={{ fontWeight: '700', color: '#1a2744' }}>{orderResult?.tagLimit || orderResult?.newTagLimit || tagLimit} total slots</span>
            </div>
            {orderResult?.shipmentId && (
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '10px' }}>
                <span style={{ color: '#666', fontSize: '0.9rem' }}>Shipping Reference:</span>
                <span style={{ fontWeight: '700', color: '#1a2744', fontFamily: 'monospace' }}>{orderResult.shipmentId.slice(0, 8)}</span>
              </div>
            )}
            <div style={{ display: 'flex', justifyContent: 'space-between', borderTop: '1px solid #e8ecf1', paddingTop: '10px', marginTop: '10px' }}>
              <span style={{ color: '#666', fontSize: '0.9rem' }}>Amount Paid Today:</span>
              <span style={{ fontWeight: '800', color: 'var(--orange)' }}>
                {orderBreakdown
                  ? formatCents(orderBreakdown.totalDueToday)
                  : recoveredAmountCents
                  ? formatCents(recoveredAmountCents)
                  : `$${(hardwareSubtotalCents/100).toFixed(2)}`}
              </span>
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'center', gap: '16px' }}>
            <Link href="/dashboard/tags?shipping_ordered=true" className="btn btn-orange" style={{ padding: '12px 28px', fontSize: '0.95rem' }}>
              Go to My Tags →
            </Link>
            <button
              onClick={() => {
                if (profile?.id) clearPendingCheckout(profile.id);
                setCheckoutStep('select');
                setQuantities({});
                setSelectedOptionKey(null);
                setClientSecret('');
                setPaymentIntentId('');
                setPaidPaymentIntentId('');
                setConfirmStatus('idle');
                setConfirmStatusMessage('');
                setRecoveredAmountCents(null);
                setOrderBreakdown(null);
                setOrderResult(null);
                setErrorMessage('');
                loadData({ checkRecovery: false });
              }}
              className="btn btn-outline"
              style={{ padding: '12px 20px', fontSize: '0.95rem' }}
            >
              Order More
            </button>
          </div>
        </div>
      ) : (
        /* ── Step 1: Sequential Order Interface ── */
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 350px', gap: '32px', alignItems: 'start' }}>
          
          {/* Left Column: Clear Sequential Order Process */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '32px' }}>
            
            {/* ═══ SEQUENCE 1: SELECT ADDITIONAL HARDWARE ═══ */}
            <div style={{ background: '#fff', borderRadius: '16px', padding: '28px', border: '1px solid #e8ecf1' }}>
              <div style={{ marginBottom: '20px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '4px' }}>
                  <span style={{ background: 'var(--navy)', color: '#fff', borderRadius: '50%', width: '24px', height: '24px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.8rem', fontWeight: '800' }}>
                    1
                  </span>
                  <h2 style={{ fontSize: '1.25rem', color: '#1a2744', margin: 0, fontWeight: '800' }}>
                    Select Additional Hardware
                  </h2>
                </div>
                <p style={{ color: '#666', fontSize: '0.88rem', margin: '4px 0 0 34px' }}>
                  Select the physical items you want to order. Each physical tag or sticker occupies one protection slot when activated.
                </p>
              </div>

              <div style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
                gap: '16px',
              }}>
                {HARDWARE_CATALOG.map(product => {
                  const qty = quantities[product.id] || 0;
                  const maxStock = stock[product.id] ?? 20;
                  const isOutOfStock = maxStock <= 0;

                  return (
                    <div key={product.id} style={{
                      background: '#fff',
                      borderRadius: '14px',
                      border: qty > 0 ? '2px solid var(--orange)' : '1px solid #e8ecf1',
                      overflow: 'hidden',
                      display: 'flex',
                      flexDirection: 'column',
                      transition: 'all 0.2s ease',
                      boxShadow: qty > 0 ? '0 4px 12px rgba(232, 100, 44, 0.12)' : 'none',
                    }}>
                      <div style={{ height: '160px', background: '#f8f9fb', position: 'relative', overflow: 'hidden' }}>
                        <img
                          src={product.image}
                          alt={product.name}
                          style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                        />
                        <span style={{
                          position: 'absolute',
                          top: '10px',
                          right: '10px',
                          background: 'rgba(26, 39, 68, 0.85)',
                          color: '#fff',
                          fontWeight: '700',
                          fontSize: '0.85rem',
                          padding: '4px 10px',
                          borderRadius: '20px',
                          backdropFilter: 'blur(4px)',
                        }}>
                          ${product.price.toFixed(2)}
                        </span>
                      </div>

                      <div style={{ padding: '16px', display: 'flex', flexDirection: 'column', flex: 1, justifyContent: 'space-between' }}>
                        <div>
                          <h3 style={{ fontSize: '0.95rem', fontWeight: '700', color: '#1a2744', margin: '0 0 4px' }}>
                            {product.name}
                          </h3>
                          <p style={{ fontSize: '0.8rem', color: '#666', margin: '0 0 14px', lineHeight: 1.4 }}>
                            {product.desc}
                          </p>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderTop: '1px solid #f0f2f5', paddingTop: '12px' }}>
                          <span style={{ fontSize: '0.78rem', color: isOutOfStock ? '#dc2626' : '#16a34a', fontWeight: '600' }}>
                            {isOutOfStock ? 'Sold Out' : 'In Stock'}
                          </span>

                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                            <button
                              type="button"
                              onClick={() => updateQuantity(product.id, -1)}
                              disabled={qty <= 0}
                              style={{
                                width: '32px',
                                height: '32px',
                                borderRadius: '8px',
                                border: '1px solid #d0d5dd',
                                background: qty <= 0 ? '#f3f4f6' : '#fff',
                                color: qty <= 0 ? '#9ca3af' : '#1a2744',
                                fontWeight: '700',
                                fontSize: '1rem',
                                cursor: qty <= 0 ? 'not-allowed' : 'pointer',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                              }}
                            >
                              –
                            </button>
                            <span style={{ minWidth: '24px', textAlign: 'center', fontWeight: '700', fontSize: '0.95rem', color: '#1a2744' }}>
                              {qty}
                            </span>
                            <button
                              type="button"
                              onClick={() => updateQuantity(product.id, 1)}
                              disabled={isOutOfStock || qty >= maxStock}
                              style={{
                                width: '32px',
                                height: '32px',
                                borderRadius: '8px',
                                border: '1px solid var(--orange)',
                                background: 'var(--orange)',
                                color: '#fff',
                                fontWeight: '700',
                                fontSize: '1rem',
                                cursor: isOutOfStock || qty >= maxStock ? 'not-allowed' : 'pointer',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                              }}
                            >
                              +
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* ═══ SEQUENCE 2: SUBSCRIPTION CAPACITY & OPTIONS ═══ */}
            <div style={{ background: '#fff', borderRadius: '16px', padding: '28px', border: '1px solid #e8ecf1' }}>
              <div style={{ marginBottom: '20px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '4px' }}>
                  <span style={{ background: 'var(--navy)', color: '#fff', borderRadius: '50%', width: '24px', height: '24px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.8rem', fontWeight: '800' }}>
                    2
                  </span>
                  <h2 style={{ fontSize: '1.25rem', color: '#1a2744', margin: 0, fontWeight: '800' }}>
                    Subscription Capacity &amp; Options
                  </h2>
                </div>
                <p style={{ color: '#666', fontSize: '0.88rem', margin: '4px 0 0 34px' }}>
                  Review how your order relates to your subscription slots. No option can be bypassed if additional capacity is required.
                </p>
              </div>

              {subscriptionBillingError ? (
                <div style={{ background: '#fef2f2', borderRadius: '12px', padding: '18px 20px', color: '#991b1b', border: '1px solid #fecaca', fontSize: '0.9rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                  <span>⚠️ {subscriptionBillingError}</span>
                  <button
                    type="button"
                    onClick={() => { setLoading(true); loadData(); }}
                    className="btn btn-outline"
                    style={{ padding: '6px 14px', fontSize: '0.82rem', borderColor: '#fca5a5', color: '#991b1b' }}
                  >
                    Retry
                  </button>
                </div>
              ) : totalHardwareCount === 0 ? (
                <div style={{ background: '#f8f9fb', borderRadius: '12px', padding: '20px', textAlign: 'center', color: '#888', border: '1px dashed #d0d5dd', fontSize: '0.9rem' }}>
                  Please select one or more physical items in Step 1 to review your subscription capacity and recommendations.
                </div>
              ) : !recommendation.needsSubscriptionChange ? (
                /* Fully covered by available unused slots: Skip option requirement */
                <div style={{
                  background: '#ecfdf5',
                  border: '1.5px solid #6ee7b7',
                  borderRadius: '12px',
                  padding: '20px 24px',
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '16px',
                }}>
                  <span style={{ fontSize: '1.8rem', lineHeight: 1 }}>✅</span>
                  <div>
                    <h4 style={{ margin: '0 0 4px', color: '#065f46', fontSize: '1.05rem', fontWeight: '700' }}>
                      Fully Covered by Your Existing Plan
                    </h4>
                    <p style={{ margin: 0, color: '#047857', fontSize: '0.9rem', lineHeight: 1.5 }}>
                      Your order of <strong>{totalHardwareCount} item(s)</strong> uses <strong>{recommendation.hardwareCoveredByExisting}</strong> of your <strong>{availableUnusedSlots} available unused slots</strong>.
                    </p>
                    <p style={{ margin: '8px 0 0', color: '#065f46', fontSize: '0.85rem', fontWeight: '600' }}>
                      ✓ No subscription upgrade or additional recurring charges required. Only one-time hardware, shipping, and sales tax apply.
                    </p>
                  </div>
                </div>
              ) : (
                /* Additional capacity required: Explicit selection mandatory! */
                <div>
                  <div style={{
                    background: '#fffbeb',
                    border: '1.5px solid #fde68a',
                    borderRadius: '12px',
                    padding: '18px 22px',
                    marginBottom: '20px',
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: '14px',
                  }}>
                    <span style={{ fontSize: '1.6rem', lineHeight: 1 }}>⚠️</span>
                    <div>
                      <h4 style={{ margin: '0 0 4px', color: '#92400e', fontSize: '1rem', fontWeight: '700' }}>
                        Additional Capacity Required ({recommendation.additionalSlotsRequired} slot{recommendation.additionalSlotsRequired !== 1 ? 's' : ''})
                      </h4>
                      <p style={{ margin: 0, fontSize: '0.88rem', color: '#b45309', lineHeight: 1.5 }}>
                        {recommendation.explanation}
                      </p>
                    </div>
                  </div>

                  <p style={{ fontSize: '0.9rem', color: '#333', fontWeight: '600', marginBottom: '16px' }}>
                    Please explicitly select and confirm your preferred subscription option:
                  </p>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                    {recommendation.options.map(option => {
                      const isSelected = selectedOptionKey === option.key;

                      return (
                        <div
                          key={option.key}
                          onClick={() => setSelectedOptionKey(option.key)}
                          style={{
                            border: isSelected ? '2px solid var(--orange)' : '1px solid #e8ecf1',
                            borderRadius: '12px',
                            padding: '18px 20px',
                            background: isSelected ? 'rgba(232, 100, 44, 0.03)' : '#fff',
                            cursor: 'pointer',
                            position: 'relative',
                            transition: 'all 0.2s ease',
                            boxShadow: isSelected ? '0 4px 14px rgba(232, 100, 44, 0.1)' : 'none',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '16px' }}>
                            <div style={{ display: 'flex', alignItems: 'flex-start', gap: '14px', flex: 1 }}>
                              <input
                                type="radio"
                                id={option.key}
                                name="subscriptionOption"
                                checked={isSelected}
                                onChange={() => setSelectedOptionKey(option.key)}
                                style={{ marginTop: '5px', accentColor: 'var(--orange)', cursor: 'pointer', width: '18px', height: '18px' }}
                              />
                              <div style={{ flex: 1 }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '6px', flexWrap: 'wrap' }}>
                                  <label htmlFor={option.key} style={{ fontWeight: '700', fontSize: '1.02rem', color: '#1a2744', cursor: 'pointer' }}>
                                    {option.title}
                                  </label>

                                  {option.isRecommended && (
                                    <span style={{
                                      background: '#ecfdf5',
                                      color: '#059669',
                                      fontSize: '0.72rem',
                                      fontWeight: '800',
                                      padding: '2px 8px',
                                      borderRadius: '12px',
                                      border: '1px solid #a7f3d0',
                                      textTransform: 'uppercase',
                                      letterSpacing: '0.5px',
                                    }}>
                                      ⭐ Recommended
                                    </span>
                                  )}

                                  {option.bonusCapacityComparisonText ? (
                                    <span style={{
                                      background: '#eff6ff',
                                      color: '#1d4ed8',
                                      fontSize: '0.72rem',
                                      fontWeight: '700',
                                      padding: '2px 8px',
                                      borderRadius: '12px',
                                      border: '1px solid #bfdbfe',
                                    }}>
                                      🎁 {option.bonusCapacityComparisonText}
                                    </span>
                                  ) : option.savingsVsCurrentPlanCents > 0 ? (
                                    <span style={{
                                      background: '#fef3c7',
                                      color: '#b45309',
                                      fontSize: '0.72rem',
                                      fontWeight: '700',
                                      padding: '2px 8px',
                                      borderRadius: '12px',
                                      border: '1px solid #fde68a',
                                    }}>
                                      Save ${(option.savingsVsCurrentPlanCents/100).toFixed(2)}/{recommendation.billingCycle} vs Current Plan
                                    </span>
                                  ) : null}
                                </div>

                                {/* Detailed comparison bullet points */}
                                <ul style={{ margin: '8px 0 0', paddingLeft: '18px', color: '#555', fontSize: '0.85rem', lineHeight: 1.5 }}>
                                  <li><strong>Capacity:</strong> {option.capacityBreakdown}</li>
                                  <li><strong>Total Coverage:</strong> {option.totalSlotsLabel}</li>
                                  {option.savingsComparisonText && (
                                    <li style={{ color: '#047857', fontWeight: '600' }}>
                                      {option.savingsComparisonText}
                                    </li>
                                  )}
                                  {option.bonusCapacityComparisonText && (
                                    <li style={{ color: '#1d4ed8', fontWeight: '600' }}>
                                      {option.bonusCapacityComparisonText}
                                    </li>
                                  )}
                                </ul>

                                {isSelected && (
                                  <div style={{ marginTop: '10px', display: 'flex', alignItems: 'center', gap: '6px', color: '#059669', fontSize: '0.82rem', fontWeight: '700' }}>
                                    <span>✓ Option Confirmed</span>
                                  </div>
                                )}
                              </div>
                            </div>

                            <div style={{ textAlign: 'right', flexShrink: 0 }}>
                              <span style={{ fontSize: '1.2rem', fontWeight: '800', color: isSelected ? 'var(--orange)' : '#1a2744', display: 'block' }}>
                                {option.recurringCostFormatted}
                              </span>
                              <span style={{ fontSize: '0.75rem', color: '#888' }}>
                                Total Recurring
                              </span>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* ═══ SEQUENCE 3: SHIPPING ADDRESS ═══ */}
            <div style={{ background: '#fff', borderRadius: '16px', padding: '28px', border: '1px solid #e8ecf1' }}>
              <div style={{ marginBottom: '20px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '4px' }}>
                  <span style={{ background: 'var(--navy)', color: '#fff', borderRadius: '50%', width: '24px', height: '24px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.8rem', fontWeight: '800' }}>
                    3
                  </span>
                  <h2 style={{ fontSize: '1.25rem', color: '#1a2744', margin: 0, fontWeight: '800' }}>
                    Shipping Address
                  </h2>
                </div>
                <p style={{ color: '#666', fontSize: '0.88rem', margin: '4px 0 0 34px' }}>
                  Enter the destination address where your physical hardware tags will be delivered.
                </p>
              </div>
              
              <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: '16px' }}>
                <div>
                  <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: '600', color: '#1a2744', marginBottom: '6px' }}>
                    Full Name *
                  </label>
                  <input
                    type="text"
                    value={shippingInfo.name}
                    onChange={(e) => setShippingInfo({ ...shippingInfo, name: e.target.value })}
                    placeholder="Recipient Name"
                    style={{ width: '100%', padding: '10px 14px', borderRadius: '8px', border: '1px solid #d0d5dd', fontSize: '0.9rem' }}
                  />
                </div>

                <div>
                  <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: '600', color: '#1a2744', marginBottom: '6px' }}>
                    Street Address *
                  </label>
                  <input
                    type="text"
                    value={shippingInfo.street}
                    onChange={(e) => setShippingInfo({ ...shippingInfo, street: e.target.value })}
                    placeholder="123 Main Street"
                    style={{ width: '100%', padding: '10px 14px', borderRadius: '8px', border: '1px solid #d0d5dd', fontSize: '0.9rem' }}
                  />
                </div>

                <div>
                  <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: '600', color: '#1a2744', marginBottom: '6px' }}>
                    Apartment, Suite, Unit (Optional)
                  </label>
                  <input
                    type="text"
                    value={shippingInfo.line2}
                    onChange={(e) => setShippingInfo({ ...shippingInfo, line2: e.target.value })}
                    placeholder="Apt 4B, Suite 200, Unit 12"
                    style={{ width: '100%', padding: '10px 14px', borderRadius: '8px', border: '1px solid #d0d5dd', fontSize: '0.9rem' }}
                  />
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '12px' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: '600', color: '#1a2744', marginBottom: '6px' }}>
                      City *
                    </label>
                    <input
                      type="text"
                      value={shippingInfo.city}
                      onChange={(e) => setShippingInfo({ ...shippingInfo, city: e.target.value })}
                      placeholder="City"
                      style={{ width: '100%', padding: '10px 14px', borderRadius: '8px', border: '1px solid #d0d5dd', fontSize: '0.9rem' }}
                    />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: '600', color: '#1a2744', marginBottom: '6px' }}>
                      State *
                    </label>
                    <input
                      type="text"
                      value={shippingInfo.state}
                      onChange={(e) => setShippingInfo({ ...shippingInfo, state: e.target.value })}
                      placeholder="e.g. VA"
                      style={{ width: '100%', padding: '10px 14px', borderRadius: '8px', border: '1px solid #d0d5dd', fontSize: '0.9rem' }}
                    />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: '600', color: '#1a2744', marginBottom: '6px' }}>
                      ZIP Code *
                    </label>
                    <input
                      type="text"
                      value={shippingInfo.zip}
                      onChange={(e) => setShippingInfo({ ...shippingInfo, zip: e.target.value })}
                      placeholder="ZIP"
                      style={{ width: '100%', padding: '10px 14px', borderRadius: '8px', border: '1px solid #d0d5dd', fontSize: '0.9rem' }}
                    />
                  </div>
                </div>
              </div>
            </div>

            {/* ═══ SEQUENCE 4: REVIEW & PROCEED TO PAYMENT ═══ */}
            <div style={{ background: '#fff', borderRadius: '16px', padding: '28px', border: '1px solid #e8ecf1' }}>
              <div style={{ marginBottom: '20px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '4px' }}>
                  <span style={{ background: 'var(--navy)', color: '#fff', borderRadius: '50%', width: '24px', height: '24px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.8rem', fontWeight: '800' }}>
                    4
                  </span>
                  <h2 style={{ fontSize: '1.25rem', color: '#1a2744', margin: 0, fontWeight: '800' }}>
                    Review &amp; Proceed to Payment
                  </h2>
                </div>
                <p style={{ color: '#666', fontSize: '0.88rem', margin: '4px 0 0 34px' }}>
                  Confirm your order details before proceeding to safe and encrypted payment.
                </p>
              </div>

              {!isHardwareSelected ? (
                <div style={{ background: '#f8f9fb', borderRadius: '10px', padding: '14px 18px', color: '#666', fontSize: '0.88rem', marginBottom: '16px' }}>
                  ℹ️ Please select hardware in Step 1 to begin.
                </div>
              ) : !isSubscriptionOptionSatisfied ? (
                <div style={{ background: '#fffbeb', border: '1px solid #fde68a', borderRadius: '10px', padding: '14px 18px', color: '#92400e', fontSize: '0.88rem', marginBottom: '16px' }}>
                  ⚠️ Action Required: Please review and select a subscription option in Step 2 above to continue.
                </div>
              ) : !isShippingComplete ? (
                <div style={{ background: '#f8f9fb', borderRadius: '10px', padding: '14px 18px', color: '#666', fontSize: '0.88rem', marginBottom: '16px' }}>
                  ℹ️ Please fill in all required shipping address fields in Step 3 above.
                </div>
              ) : (
                <div style={{ background: '#ecfdf5', border: '1px solid #a7f3d0', borderRadius: '10px', padding: '14px 18px', color: '#065f46', fontSize: '0.88rem', marginBottom: '16px' }}>
                  ✅ All selections and shipping information are complete. Ready for secure payment!
                </div>
              )}

              {errorMessage && (
                <div style={{ background: '#fef2f2', border: '1px solid #fecaca', color: '#991b1b', padding: '10px 14px', borderRadius: '8px', marginBottom: '16px', fontSize: '0.85rem' }}>
                  ⚠️ {errorMessage}
                </div>
              )}

              <button
                type="button"
                onClick={handleProceedToPayment}
                disabled={!canProceedToPayment || isPreparingPayment}
                className="btn btn-orange"
                style={{
                  padding: '14px 32px',
                  fontSize: '1.02rem',
                  fontWeight: '700',
                  opacity: canProceedToPayment ? 1 : 0.6,
                  cursor: canProceedToPayment ? 'pointer' : 'not-allowed',
                }}
              >
                {isPreparingPayment ? 'Calculating & Preparing...' : 'Proceed to Payment →'}
              </button>
            </div>

          </div>

          {/* Right Column: Order Summary & Financial Separation */}
          <div style={{ position: 'sticky', top: '24px' }}>
            
            {/* ── Due Today Box ── */}
            <div style={{ background: '#fff', borderRadius: '16px', padding: '24px', border: '1px solid #e8ecf1', marginBottom: '20px', boxShadow: '0 2px 10px rgba(0,0,0,0.03)' }}>
              <h3 style={{ fontSize: '1.1rem', color: '#1a2744', margin: '0 0 16px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span>Due Today</span>
                <span style={{ fontSize: '0.75rem', fontWeight: '600', color: '#888', background: '#f0f2f5', padding: '3px 8px', borderRadius: '6px' }}>
                  One-Time Charge
                </span>
              </h3>

              {totalHardwareCount === 0 ? (
                <p style={{ color: '#888', fontSize: '0.88rem', margin: '16px 0' }}>
                  No items selected yet. Select items from the catalog to see pricing.
                </p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', fontSize: '0.9rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', color: '#666' }}>
                    <span>Hardware ({totalHardwareCount} items):</span>
                    <span style={{ fontWeight: '600', color: '#1a2744' }}>${(hardwareSubtotalCents / 100).toFixed(2)}</span>
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'space-between', color: '#666' }}>
                    <span>Shipping:</span>
                    <span style={{ fontWeight: '600', color: isFreeShipping ? '#059669' : '#1a2744' }}>
                      {isFreeShipping ? 'FREE' : `$${(estimatedShippingCents / 100).toFixed(2)}`}
                    </span>
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'space-between', color: '#666' }}>
                    <span>Sales Tax:</span>
                    <span style={{ fontWeight: '600', color: '#1a2744' }}>Calculated at checkout</span>
                  </div>

                  {recommendation.needsSubscriptionChange && (
                    <div style={{ display: 'flex', justifyContent: 'space-between', color: '#666' }}>
                      <span>Subscription Proration:</span>
                      <span style={{ fontWeight: '600', color: 'var(--orange)' }}>Calculated at checkout</span>
                    </div>
                  )}

                  <div style={{ borderTop: '1px solid #e8ecf1', paddingTop: '12px', marginTop: '6px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div>
                      <span style={{ fontWeight: '700', fontSize: '1.05rem', color: '#1a2744', display: 'block' }}>Total Due Today</span>
                      <span style={{ fontSize: '0.75rem', color: '#888' }}>Hardware + Shipping + Tax</span>
                    </div>
                    <span style={{ fontWeight: '800', fontSize: '1.3rem', color: 'var(--orange)' }}>
                      ${((hardwareSubtotalCents + estimatedShippingCents) / 100).toFixed(2)}*
                    </span>
                  </div>
                </div>
              )}

              <button
                type="button"
                onClick={handleProceedToPayment}
                disabled={!canProceedToPayment || isPreparingPayment}
                className="btn btn-orange"
                style={{
                  width: '100%',
                  marginTop: '20px',
                  padding: '14px',
                  fontSize: '1rem',
                  fontWeight: '700',
                  opacity: canProceedToPayment ? 1 : 0.6,
                  cursor: canProceedToPayment ? 'pointer' : 'not-allowed',
                }}
              >
                {isPreparingPayment
                  ? 'Calculating & Preparing...'
                  : !isHardwareSelected
                  ? 'Select Items (Step 1)'
                  : !isSubscriptionOptionSatisfied
                  ? 'Select Plan Option (Step 2)'
                  : !isShippingComplete
                  ? 'Complete Shipping (Step 3)'
                  : 'Proceed to Payment →'}
              </button>
            </div>

            {/* ── Future Recurring Charges Box ── */}
            <div style={{ background: '#f8f9fb', borderRadius: '16px', padding: '20px', border: '1px solid #e8ecf1' }}>
              <h4 style={{ fontSize: '0.95rem', color: '#1a2744', margin: '0 0 12px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span>🔄</span> Future Recurring Charges
              </h4>
              
              {!recommendation.needsSubscriptionChange ? (
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '6px' }}>
                    <span style={{ fontSize: '0.88rem', color: '#555' }}>Current Plan:</span>
                    <span style={{ fontWeight: '800', fontSize: '1.1rem', color: '#1a2744' }}>
                      {recommendation.currentRecurringFormatted}
                    </span>
                  </div>
                  <p style={{ margin: 0, fontSize: '0.8rem', color: '#059669', fontWeight: '600' }}>
                    ✓ No additional recurring charges.
                  </p>
                </div>
              ) : selectedOptionKey ? (
                (() => {
                  const chosenOption = recommendation.options.find(o => o.key === selectedOptionKey);
                  return (
                    <div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '6px' }}>
                        <span style={{ fontSize: '0.88rem', color: '#555' }}>Updated Plan:</span>
                        <span style={{ fontWeight: '800', fontSize: '1.15rem', color: 'var(--orange)' }}>
                          {chosenOption?.recurringCostFormatted}
                        </span>
                      </div>
                      <p style={{ margin: 0, fontSize: '0.82rem', color: '#666', lineHeight: 1.4 }}>
                        {chosenOption?.title} ({chosenOption?.totalCapacity} slots)
                      </p>
                      {chosenOption?.bonusCapacityComparisonText ? (
                        <p style={{ margin: '6px 0 0', fontSize: '0.8rem', color: '#1d4ed8', fontWeight: '600' }}>
                          🎁 {chosenOption.bonusCapacityComparisonText}
                        </p>
                      ) : chosenOption?.savingsVsCurrentPlanCents > 0 ? (
                        <p style={{ margin: '6px 0 0', fontSize: '0.8rem', color: '#059669', fontWeight: '600' }}>
                          ✓ Saves ${(chosenOption.savingsVsCurrentPlanCents/100).toFixed(2)}/{recommendation.billingCycle} vs Current Plan
                        </p>
                      ) : null}
                    </div>
                  );
                })()
              ) : (
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '6px' }}>
                    <span style={{ fontSize: '0.88rem', color: '#555' }}>Current Base:</span>
                    <span style={{ fontWeight: '700', fontSize: '1rem', color: '#666' }}>
                      {recommendation.currentRecurringFormatted}
                    </span>
                  </div>
                  <p style={{ margin: 0, fontSize: '0.82rem', color: '#b45309', fontWeight: '600' }}>
                    Select an option in Step 2 to see your updated recurring cost.
                  </p>
                </div>
              )}
            </div>

          </div>

        </div>
      )}
    </div>
  );
}
