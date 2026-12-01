'use client';

import { useEffect, useRef, useState } from 'react';
import {
  isFinalizedLocationConsent,
  isReloadNavigation,
  shouldShowLocationConsentPrompt,
  mapGeolocationErrorToDecision,
} from '@/lib/scan-location-consent';

const ACTIVE_SCAN_STORAGE_PREFIX = 'b2m_scan_active_';

function getBrowserNavigationType() {
  if (typeof window === 'undefined' || typeof performance === 'undefined') return 'navigate';
  try {
    const entries = performance.getEntriesByType?.('navigation');
    if (entries && entries.length > 0 && entries[0]?.type) {
      return entries[0].type;
    }
    // Legacy fallback for older Safari versions
    if (performance.navigation?.type === 1) return 'reload';
    if (performance.navigation?.type === 2) return 'back_forward';
  } catch {
    // Default to fresh navigation
  }
  return 'navigate';
}

function readStoredActiveScan(tagId) {
  if (typeof window === 'undefined' || !tagId) return null;
  try {
    const raw = window.sessionStorage.getItem(`${ACTIVE_SCAN_STORAGE_PREFIX}${tagId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.scanId === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

function saveStoredActiveScan(tagId, scanId, decision = null) {
  if (typeof window === 'undefined' || !tagId || !scanId) return;
  try {
    window.sessionStorage.setItem(
      `${ACTIVE_SCAN_STORAGE_PREFIX}${tagId}`,
      JSON.stringify({ scanId, decision })
    );
  } catch {
    // Ignore sessionStorage restrictions
  }
}

/**
 * Establishes the Finder scan session immediately (without ever calling geolocation
 * automatically) and presents a clean, non-blocking per-scan consent prompt.
 *
 * Privacy & reload guarantees:
 *   - NEVER calls navigator.geolocation automatically on load, even if browser
 *     permission was previously granted.
 *   - On a browser reload / history return in the same tab, sends the stored scanId
 *     as `reuseScanId` to POST /api/scan/session; the server strictly validates ownership
 *     against the HMAC HttpOnly cookie and returns the authoritative consent status
 *     without creating a duplicate scan event, notification, or email.
 *   - On a genuinely new QR scan (`navigationType === 'navigate'`), never reuses an
 *     old scanId — creates a fresh scan event and requires fresh explicit consent.
 *   - Never trusts sessionStorage alone as proof of ownership or consent.
 *   - Never restricts access to the public scan page, native chat, or masked voice calls.
 */
export default function ScanClientHandler({ tagId }) {
  const initializedRef = useRef(false);
  const [scanId, setScanId] = useState(null);
  const [decision, setDecision] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [statusMessage, setStatusMessage] = useState(null);

  useEffect(() => {
    if (initializedRef.current || !tagId) return;
    initializedRef.current = true;

    async function establishScanSessionImmediately() {
      try {
        const navType = getBrowserNavigationType();
        const stored = isReloadNavigation(navType) ? readStoredActiveScan(tagId) : null;
        const payload = {
          identifier: tagId,
          recordScan: true,
          ...(stored?.scanId ? { reuseScanId: stored.scanId } : {}),
        };

        const res = await fetch('/api/scan/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data?.scanId) {
          const authoritativeStatus = isFinalizedLocationConsent(data.locationConsentStatus)
            ? data.locationConsentStatus
            : null;
          setScanId(data.scanId);
          setDecision(authoritativeStatus);
          saveStoredActiveScan(tagId, data.scanId, authoritativeStatus);
        }
      } catch (error) {
        console.error('Failed to establish scan session:', error);
      }
    }

    establishScanSessionImmediately();
  }, [tagId]);

  async function recordConsentOutcome(nextDecision, coords = null) {
    if (!scanId) return { ok: false, decision: nextDecision };

    try {
      const res = await fetch('/api/scan/location', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          scanId,
          tagId,
          decision: nextDecision,
          ...(nextDecision === 'granted' && coords
            ? { latitude: coords.latitude, longitude: coords.longitude }
            : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (res.ok) {
        const confirmed = isFinalizedLocationConsent(data.decision) ? data.decision : nextDecision;
        setDecision(confirmed);
        saveStoredActiveScan(tagId, scanId, confirmed);
        return { ok: true, decision: confirmed };
      }

      if (res.status === 409 && isFinalizedLocationConsent(data.decision)) {
        // Server already finalized a decision for this scan (e.g., concurrent request)
        setDecision(data.decision);
        saveStoredActiveScan(tagId, scanId, data.decision);
        return { ok: false, conflict: true, decision: data.decision };
      }

      return { ok: false, decision: nextDecision };
    } catch (error) {
      console.error('Failed to record scan location consent:', error);
      return { ok: false, decision: nextDecision };
    }
  }

  const handleShareLocation = () => {
    if (submitting || !scanId) return;
    setSubmitting(true);

    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      recordConsentOutcome('unavailable').finally(() => {
        setSubmitting(false);
        setStatusMessage('Location sharing is unavailable on this browser. You can still message the owner below.');
      });
      return;
    }

    navigator.geolocation.getCurrentPosition(
      (position) => {
        recordConsentOutcome('granted', {
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
        }).then((result) => {
          setSubmitting(false);
          if (result.decision === 'granted') {
            setStatusMessage('Thank you. Your location has been shared with the owner.');
          } else {
            setStatusMessage('Your location preference has already been recorded. You can still contact the owner below.');
          }
        });
      },
      (geoError) => {
        const outcome = mapGeolocationErrorToDecision(geoError);
        recordConsentOutcome(outcome).then(() => {
          setSubmitting(false);
          setStatusMessage(
            outcome === 'declined'
              ? 'Location was not shared. You can still contact the owner below.'
              : 'Unable to determine your location right now. You can still contact the owner below.'
          );
        });
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
    );
  };

  const handleContinueWithoutSharing = async () => {
    if (submitting || !scanId) return;
    setSubmitting(true);
    await recordConsentOutcome('declined');
    setSubmitting(false);
  };

  const handleDismiss = async () => {
    if (submitting || !scanId) return;
    setSubmitting(true);
    await recordConsentOutcome('dismissed');
    setSubmitting(false);
  };

  if (statusMessage) {
    return (
      <div className="scan-consent-feedback" role="status" aria-live="polite">
        <span>{decision === 'granted' ? '📍' : 'ℹ️'}</span>
        <span>{statusMessage}</span>
      </div>
    );
  }

  if (!shouldShowLocationConsentPrompt({ scanId, recordedDecision: decision })) {
    return null;
  }

  return (
    <section
      className="scan-card scan-consent-card"
      aria-labelledby="scan-location-consent-title"
      aria-describedby="scan-location-consent-desc"
    >
      <div className="scan-consent-header">
        <div className="scan-consent-title-wrap">
          <span className="scan-consent-icon" aria-hidden="true">📍</span>
          <h2 id="scan-location-consent-title" className="scan-consent-title">
            Share your location?
          </h2>
        </div>
        <button
          type="button"
          className="scan-consent-dismiss"
          aria-label="Dismiss location prompt"
          onClick={handleDismiss}
          disabled={submitting}
        >
          ✕
        </button>
      </div>

      <p id="scan-location-consent-desc" className="scan-consent-desc">
        Sharing your current location can help the owner locate their loved one or belongings. Your location will be shared with the owner only if you choose to allow it.
      </p>

      <div className="scan-consent-actions">
        <button
          type="button"
          className="scan-consent-btn-share"
          onClick={handleShareLocation}
          disabled={submitting}
        >
          {submitting ? 'Requesting location...' : 'Share My Location'}
        </button>
        <button
          type="button"
          className="scan-consent-btn-skip"
          onClick={handleContinueWithoutSharing}
          disabled={submitting}
        >
          Continue Without Sharing
        </button>
      </div>
    </section>
  );
}
