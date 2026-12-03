/**
 * Shared client/server utilities for customer tag editing and activation.
 *
 * Guarantees:
 *   - Worldwide ITU-T E.164 phone normalization & validation (7–15 digits,
 *     leading '+', zero country-code restrictions), aligned with server-side
 *     Twilio masked voice validation (`src/lib/twilio-guard.js`).
 *   - Optional photo semantics: `photo_url` is omitted from UPDATE payloads
 *     when unchanged (preventing NULL -> "" regressions against
 *     `trg_protect_tag_lifecycle_fields`), explicitly set to `null` when
 *     intentionally removed, and set to the owner-scoped proxy URL only when
 *     a new photo is uploaded.
 *   - Never emits protected lifecycle, ownership, inventory, or billing fields.
 */

export const SYNTHETIC_E164_PHONE_EXAMPLE = '+15551234567';
export const SYNTHETIC_INTL_E164_PHONE_EXAMPLE = '+442079460958';

// Exact match with server-side voice E.164 regex in `src/lib/twilio-guard.js`
export const E164_PHONE_REGEX = /^\+[1-9]\d{6,14}$/;

/**
 * Strips whitespace and common formatting punctuation (spaces, hyphens,
 * parentheses, dots) while preserving '+' and digits.
 */
export function cleanPhoneFormatting(rawPhone) {
  if (typeof rawPhone !== 'string') return '';
  return rawPhone.trim().replace(/[\s\-().]/g, '');
}

/**
 * Validates and normalizes an OPTIONAL tag-specific override phone number.
 * Returns `{ valid: true, phone: null }` when cleared so the masked voice
 * system cleanly falls back to `profiles.phone`.
 */
export function normalizeOptionalTagPhone(rawPhone) {
  const trimmed = typeof rawPhone === 'string' ? rawPhone.trim() : '';
  if (!trimmed) {
    return { valid: true, phone: null, error: null };
  }

  const cleaned = cleanPhoneFormatting(trimmed);
  if (!cleaned.startsWith('+')) {
    return {
      valid: false,
      phone: null,
      error: `Please include your country code starting with + (e.g., ${SYNTHETIC_E164_PHONE_EXAMPLE} or ${SYNTHETIC_INTL_E164_PHONE_EXAMPLE}).`,
    };
  }

  if (!E164_PHONE_REGEX.test(cleaned)) {
    return {
      valid: false,
      phone: null,
      error: `Phone number must be in valid E.164 international format (e.g., ${SYNTHETIC_E164_PHONE_EXAMPLE} or ${SYNTHETIC_INTL_E164_PHONE_EXAMPLE}).`,
    };
  }

  return { valid: true, phone: cleaned, error: null };
}

/**
 * Validates and normalizes a REQUIRED owner phone number (used during tag activation).
 */
export function normalizeRequiredTagPhone(rawPhone) {
  const trimmed = typeof rawPhone === 'string' ? rawPhone.trim() : '';
  if (!trimmed) {
    return {
      valid: false,
      phone: null,
      error: `Owner phone number is required in E.164 international format (e.g., ${SYNTHETIC_E164_PHONE_EXAMPLE} or ${SYNTHETIC_INTL_E164_PHONE_EXAMPLE}).`,
    };
  }

  return normalizeOptionalTagPhone(trimmed);
}

/**
 * Builds a least-privilege UPDATE payload for `public.tags` containing ONLY
 * customer-editable columns permitted by column-level GRANT UPDATE and
 * `trg_protect_tag_lifecycle_fields`.
 *
 * Photo behavior:
 *   - New photo uploaded (`uploadedPhotoUrl` truthy): includes `photo_url: uploadedPhotoUrl`.
 *   - Photo intentionally removed (`removePhoto: true`): includes `photo_url: null`.
 *   - Photo unchanged: OMITS `photo_url` completely so NULL and existing values
 *     remain untouched without triggering empty-string rejections.
 */
export function buildTagUpdatePayload({
  assignedTo,
  category,
  ownerMessage,
  medicalInfo,
  normalizedPhone,
  uploadedPhotoUrl = null,
  removePhoto = false,
}) {
  const payload = {
    assigned_to: typeof assignedTo === 'string' ? assignedTo.trim() : '',
    category: category || 'other',
    owner_message:
      typeof ownerMessage === 'string' && ownerMessage.trim() ? ownerMessage : null,
    medical_info:
      typeof medicalInfo === 'string' && medicalInfo.trim() ? medicalInfo : null,
    phone: normalizedPhone ?? null,
  };

  if (uploadedPhotoUrl) {
    payload.photo_url = uploadedPhotoUrl;
  } else if (removePhoto) {
    payload.photo_url = null;
  }

  return payload;
}

/**
 * Verifies a Supabase `.update(...).select(...)` result actually updated
 * exactly one tag row, preventing silent zero-row updates from showing success.
 */
export function assertSingleTagUpdated({ data, error }) {
  if (error) {
    throw new Error(error.message || 'Failed to save tag changes.');
  }

  const rows = Array.isArray(data) ? data : data ? [data] : [];
  if (rows.length !== 1 || !rows[0]?.id) {
    throw new Error(
      'Unable to save changes. This tag could not be updated — please refresh the page and try again.'
    );
  }

  return rows[0];
}
