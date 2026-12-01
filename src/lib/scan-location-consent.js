/**
 * Pure, testable helpers for explicit Finder location consent, coordinate
 * validation, cross-finder authorization checks, reload-safe session handling,
 * and Owner display gating.
 */

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const VALID_LOCATION_CONSENT_DECISIONS = new Set([
  'granted',
  'declined',
  'dismissed',
  'unavailable',
]);

export function isUuid(value) {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

/**
 * Returns true if the consent status represents a finalized decision (not pending).
 */
export function isFinalizedLocationConsent(status) {
  return typeof status === 'string' && VALID_LOCATION_CONSENT_DECISIONS.has(status.trim().toLowerCase());
}

/**
 * Strictly validates geographic coordinates (including 0 on the equator/prime meridian).
 */
export function hasValidScanCoordinates(record) {
  if (!record) return false;
  if (record.latitude === null || record.latitude === undefined || record.latitude === '') return false;
  if (record.longitude === null || record.longitude === undefined || record.longitude === '') return false;

  const lat = Number(record.latitude);
  const lng = Number(record.longitude);
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

/**
 * Strict Owner display gate: requires BOTH explicit `granted` consent AND
 * valid finite coordinates. Historical scans without recorded `granted`
 * consent (e.g. `pending` or missing status) always return false.
 */
export function canDisplayScanLocation(scan) {
  if (!scan || typeof scan !== 'object') return false;
  if (scan.location_consent_status !== 'granted') return false;
  return hasValidScanCoordinates(scan);
}

/**
 * Validates and normalizes the POST /api/scan/location request payload.
 * Guarantees coordinates are ONLY accepted when decision === 'granted'.
 */
export function validateScanLocationPayload(body = {}) {
  const scanId = typeof body.scanId === 'string' ? body.scanId.trim() : '';
  const tagId = typeof body.tagId === 'string' ? body.tagId.trim() : '';
  const decision = typeof body.decision === 'string' ? body.decision.trim().toLowerCase() : '';

  if (!isUuid(scanId) || !isUuid(tagId)) {
    return { valid: false, error: 'Valid scanId and tagId are required.' };
  }

  if (!VALID_LOCATION_CONSENT_DECISIONS.has(decision)) {
    return { valid: false, error: 'Invalid location consent decision.' };
  }

  if (decision === 'granted') {
    if (typeof body.latitude !== 'number' || typeof body.longitude !== 'number') {
      return { valid: false, error: 'Valid numeric coordinates are required when consent is granted.' };
    }
    if (!hasValidScanCoordinates({ latitude: body.latitude, longitude: body.longitude })) {
      return { valid: false, error: 'Geographic coordinates are out of valid range.' };
    }
    return {
      valid: true,
      scanId,
      tagId,
      decision: 'granted',
      latitude: body.latitude,
      longitude: body.longitude,
    };
  }

  // Strictly strip any coordinates whenever consent was not explicitly granted
  return {
    valid: true,
    scanId,
    tagId,
    decision,
    latitude: null,
    longitude: null,
  };
}

/**
 * Verifies that a persisted scan_events row belongs to the exact authenticated
 * Finder session and tag — preventing one Finder from modifying another Finder's scan.
 */
export function isScanOwnedByFinder(scanRow, { tagId, finderSessionId } = {}) {
  if (!scanRow || !tagId || !finderSessionId) return false;
  return scanRow.tag_id === tagId && scanRow.finder_session_id === finderSessionId;
}

/**
 * Determines whether the consent prompt should be displayed for the active scanId.
 * Returns true only when a scanId has been created and no finalized decision has
 * been recorded yet for that scan session.
 */
export function shouldShowLocationConsentPrompt({ scanId, recordedDecision }) {
  if (!scanId) return false;
  if (!recordedDecision || recordedDecision === 'pending') return true;
  return !isFinalizedLocationConsent(recordedDecision);
}

/**
 * Returns true only when the browser navigation type represents refreshing the
 * same page or returning via browser history (never a fresh QR scan navigation).
 */
export function isReloadNavigation(navigationType) {
  return navigationType === 'reload' || navigationType === 'back_forward';
}

/**
 * Maps GeolocationPositionError codes into explicit privacy consent outcomes.
 * Code 1 = PERMISSION_DENIED -> 'declined'
 * Code 2/3 or unknown failure -> 'unavailable'
 */
export function mapGeolocationErrorToDecision(geoError) {
  if (geoError && Number(geoError.code) === 1) {
    return 'declined';
  }
  return 'unavailable';
}

/**
 * Returns the exact Owner Scan Alert presentation metadata for a persisted
 * scan alert's location consent status.
 */
export function getScanLocationPresentation(scan) {
  if (canDisplayScanLocation(scan)) {
    return {
      variant: 'granted',
      label: 'Location shared',
      supportingText: null,
      showMapButton: true,
    };
  }

  const status = typeof scan?.location_consent_status === 'string'
    ? scan.location_consent_status.trim().toLowerCase()
    : '';

  if (status === 'pending') {
    return {
      variant: 'pending',
      label: 'Location sharing pending',
      supportingText: 'Waiting for the finder to share their location.',
      showMapButton: false,
    };
  }

  if (status === 'unavailable' || status === 'granted') {
    return {
      variant: 'unavailable',
      label: 'Location unavailable.',
      supportingText: null,
      showMapButton: false,
    };
  }

  return {
    variant: 'declined',
    label: 'Location not shared.',
    supportingText: null,
    showMapButton: false,
  };
}

/**
 * Pure transition guard for the real-time "Location received!" notification.
 * Triggers ONLY on a genuine transition from `pending` to `granted` with valid
 * finite coordinates and `is_read !== true` (never on mark-as-read updates,
 * declined/dismissed/unavailable updates, reconnect replays, or already-notified scans).
 */
export function shouldNotifyLocationReceived({
  previousStatus = null,
  previousPayloadStatus = null,
  nextScan = null,
  alreadyNotified = false,
} = {}) {
  if (alreadyNotified) return false;
  if (!nextScan || !nextScan.id) return false;
  if (!canDisplayScanLocation(nextScan)) return false;
  if (nextScan.is_read === true) return false;

  const prior = previousStatus || previousPayloadStatus || null;
  return prior === 'pending';
}
