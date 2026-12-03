/**
 * Back2Me Global — Tag Edit, Optional Photo & International Phone Regression Suite
 *
 * Strictly offline (zero network calls, zero live DB mutations).
 * Verifies:
 *   1. Editing/saving an active tag WITHOUT a photo omits `photo_url` and passes
 *      the `trg_protect_tag_lifecycle_fields` database trigger rules.
 *   2. Editing/saving an active tag WITH an existing photo preserves it safely.
 *   3. Adding, replacing, and intentionally removing a photo (`photo_url: null`).
 *   4. Updating all permitted fields without emitting any protected lifecycle,
 *      ownership, inventory, or billing columns.
 *   5. Worldwide E.164 phone normalization (spaces, hyphens, parens, dots) aligned
 *      with server-side masked voice validation (`twilio-guard.js`).
 *   6. Clearing tag-specific override phone saves `null` and preserves fallback
 *      to `profiles.phone`.
 *   7. Failed and zero-row database updates never produce false success.
 *   8. Cross-account photo injection & non-active tag edits remain blocked.
 *   9. Tag activation without a photo remains supported & synthetic examples only.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function test(category, name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ [${category}] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ❌ [${category}] ${name}\n     -> ${err.message}`);
  }
}

/**
 * Exact behavioral mirror of PostgreSQL `public.protect_tag_lifecycle_fields()`
 * trigger + column-level `GRANT UPDATE` for role `authenticated`.
 */
function simulateAuthenticatedTagUpdate(oldRow, updatePayload) {
  const PERMITTED_COLS = new Set([
    'assigned_to',
    'category',
    'owner_message',
    'medical_info',
    'photo_url',
    'phone',
  ]);

  for (const col of Object.keys(updatePayload)) {
    if (!PERMITTED_COLS.has(col)) {
      throw new Error(`42501: permission denied for column "${col}" on table tags`);
    }
  }

  if (oldRow.status !== 'active') {
    throw new Error('Permission denied: only active tags can be updated directly by owners.');
  }

  const newRow = { ...oldRow, ...updatePayload };

  // Mirror: IF NEW.photo_url IS DISTINCT FROM OLD.photo_url AND NEW.photo_url IS NOT NULL THEN ...
  const photoChanged = newRow.photo_url !== oldRow.photo_url;
  if (photoChanged && newRow.photo_url !== null && newRow.photo_url !== undefined) {
    const validProxyPrefix = `/api/media/tag-photo?tagId=${oldRow.id}&p=${oldRow.user_id}%2F`;
    const validPathPrefix = `${oldRow.user_id}/`;
    if (
      typeof newRow.photo_url !== 'string' ||
      (!newRow.photo_url.startsWith(validProxyPrefix) && !newRow.photo_url.startsWith(validPathPrefix))
    ) {
      throw new Error('Permission denied: tag photo_url must reference a photo owned by the tag owner.');
    }
  }

  return newRow;
}

async function main() {
  console.log('\n══════════════════════════════════════════════════════════════');
  console.log(' Back2Me Global — Tag Edit, Optional Photo & Phone Suite');
  console.log(' (Unit + Trigger Simulation + UI/Route Contracts — Offline)');
  console.log('══════════════════════════════════════════════════════════════\n');

  const tagEditUtils = await import(pathToFileURL(path.join(ROOT, 'src/lib/tag-edit-utils.js')).href);
  const twilioGuard = await import(pathToFileURL(path.join(ROOT, 'src/lib/twilio-guard.js')).href);

  const OWNER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const OTHER_OWNER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const TAG_ID = '11111111-1111-4111-8111-111111111111';

  const activeTagNoPhoto = {
    id: TAG_ID,
    user_id: OWNER_ID,
    qr_code: 'B2M-DEV-0001',
    type: 'wristband',
    color: 'navy',
    status: 'active',
    assigned_to: 'Alex',
    category: 'child',
    owner_message: 'Please call me.',
    medical_info: null,
    photo_url: null,
    phone: '+15550001111',
  };

  const activeTagWithPhoto = {
    ...activeTagNoPhoto,
    photo_url: `/api/media/tag-photo?tagId=${TAG_ID}&p=${OWNER_ID}%2Fexisting.jpg`,
  };

  // ── 1. Optional Photo Lifecycle & Trigger Compatibility ──────────────────
  console.log('── 1. Optional Photo Lifecycle & Trigger Compatibility ──');

  await test('PHOTO-OPTIONAL-EDIT', 'Editing an active tag WITHOUT a photo omits photo_url and passes protect_tag_lifecycle_fields()', () => {
    const phoneRes = tagEditUtils.normalizeOptionalTagPhone('+1 (555) 234-5678');
    assert.equal(phoneRes.valid, true);
    assert.equal(phoneRes.phone, '+15552345678');

    const payload = tagEditUtils.buildTagUpdatePayload({
      assignedTo: 'Alex Jr.',
      category: 'pet',
      ownerMessage: 'Reward offered',
      medicalInfo: 'Peanut allergy',
      normalizedPhone: phoneRes.phone,
      uploadedPhotoUrl: null,
      removePhoto: false,
    });

    assert.equal(Object.prototype.hasOwnProperty.call(payload, 'photo_url'), false, 'photo_url must be omitted when unchanged');
    const saved = simulateAuthenticatedTagUpdate(activeTagNoPhoto, payload);
    assert.equal(saved.photo_url, null);
    assert.equal(saved.phone, '+15552345678');
    assert.equal(saved.assigned_to, 'Alex Jr.');
    assert.equal(saved.category, 'pet');
    assert.equal(saved.owner_message, 'Reward offered');
    assert.equal(saved.medical_info, 'Peanut allergy');
  });

  await test('PHOTO-EXISTING-PRESERVED', 'Editing an active tag WITH an existing photo preserves photo_url cleanly', () => {
    const payload = tagEditUtils.buildTagUpdatePayload({
      assignedTo: 'Alex',
      category: 'luggage',
      ownerMessage: 'Call anytime',
      medicalInfo: '',
      normalizedPhone: '+442079460958',
      uploadedPhotoUrl: null,
      removePhoto: false,
    });

    assert.equal(Object.prototype.hasOwnProperty.call(payload, 'photo_url'), false);
    const saved = simulateAuthenticatedTagUpdate(activeTagWithPhoto, payload);
    assert.equal(saved.photo_url, activeTagWithPhoto.photo_url);
    assert.equal(saved.phone, '+442079460958');
    assert.equal(saved.medical_info, null);
  });

  await test('PHOTO-ADD-REPLACE-REMOVE', 'Supports adding, replacing, and intentionally removing a photo (saves null) while preserving ownership trigger', () => {
    // 1. Add photo to tag without photo
    const addedUrl = `/api/media/tag-photo?tagId=${TAG_ID}&p=${OWNER_ID}%2Fnew1.png`;
    const addPayload = tagEditUtils.buildTagUpdatePayload({
      assignedTo: 'Alex',
      category: 'child',
      ownerMessage: 'Hi',
      medicalInfo: '',
      normalizedPhone: '+15552345678',
      uploadedPhotoUrl: addedUrl,
      removePhoto: false,
    });
    assert.equal(addPayload.photo_url, addedUrl);
    const afterAdd = simulateAuthenticatedTagUpdate(activeTagNoPhoto, addPayload);
    assert.equal(afterAdd.photo_url, addedUrl);

    // 2. Replace existing photo
    const replacedUrl = `/api/media/tag-photo?tagId=${TAG_ID}&p=${OWNER_ID}%2Fnew2.webp`;
    const replacePayload = tagEditUtils.buildTagUpdatePayload({
      assignedTo: 'Alex',
      category: 'child',
      ownerMessage: 'Hi',
      medicalInfo: '',
      normalizedPhone: '+15552345678',
      uploadedPhotoUrl: replacedUrl,
      removePhoto: false,
    });
    const afterReplace = simulateAuthenticatedTagUpdate(afterAdd, replacePayload);
    assert.equal(afterReplace.photo_url, replacedUrl);

    // 3. Remove photo -> explicitly sets photo_url = null (NOT empty string!)
    const removePayload = tagEditUtils.buildTagUpdatePayload({
      assignedTo: 'Alex',
      category: 'child',
      ownerMessage: 'Hi',
      medicalInfo: '',
      normalizedPhone: '+15552345678',
      uploadedPhotoUrl: null,
      removePhoto: true,
    });
    assert.equal(removePayload.photo_url, null);
    const afterRemove = simulateAuthenticatedTagUpdate(afterReplace, removePayload);
    assert.equal(afterRemove.photo_url, null);
  });

  // ── 2. Worldwide International Phone Normalization & Fallback ────────────
  console.log('── 2. Worldwide E.164 Phone Normalization & Profile Fallback ──');

  await test('PHONE-WORLDWIDE-E164', 'Normalizes worldwide formatted phone numbers and stays aligned with server-side voice E.164 validation', () => {
    const cases = [
      ['+1 (555) 234-5678', '+15552345678'],
      ['+1 555.234.5678', '+15552345678'],
      ['+44 20 7946 0958', '+442079460958'],
      ['+55 (11) 98765-4321', '+5511987654321'],
      ['+33 1 42 68 53 00', '+33142685300'],
      ['+49 30 901820', '+4930901820'],
      ['+81 3-5555-0199', '+81355550199'],
      ['+61 2 9374 4000', '+61293744000'],
      ['+91 98765 43210', '+919876543210'],
      ['+351 912 345 678', '+351912345678'],
      ['+52 55 1234 5678', '+525512345678'],
    ];

    for (const [input, expected] of cases) {
      const optRes = tagEditUtils.normalizeOptionalTagPhone(input);
      assert.equal(optRes.valid, true, `Optional phone should accept ${input}`);
      assert.equal(optRes.phone, expected);
      assert.equal(twilioGuard.normalizeE164Phone(optRes.phone), expected, 'Must match server-side voice E.164 validation');

      const reqRes = tagEditUtils.normalizeRequiredTagPhone(input);
      assert.equal(reqRes.valid, true, `Required phone should accept ${input}`);
      assert.equal(reqRes.phone, expected);
    }

    // Invalid formats rejected identically
    for (const bad of ['5551234567', '+12345', '+0123456789', '+15551234567ext9', 'sip:test@example.com']) {
      assert.equal(tagEditUtils.normalizeOptionalTagPhone(bad).valid, false, `Should reject ${bad}`);
      assert.equal(twilioGuard.normalizeE164Phone(bad), null, `Server should also reject ${bad}`);
    }
  });

  await test('PHONE-CLEAR-FALLBACK', 'Clearing tag-specific phone saves null so masked voice falls back cleanly to profiles.phone', () => {
    const cleared = tagEditUtils.normalizeOptionalTagPhone('   ');
    assert.equal(cleared.valid, true);
    assert.equal(cleared.phone, null);

    const payload = tagEditUtils.buildTagUpdatePayload({
      assignedTo: 'Alex',
      category: 'child',
      ownerMessage: 'Hi',
      medicalInfo: '',
      normalizedPhone: cleared.phone,
    });
    assert.equal(payload.phone, null);
    const saved = simulateAuthenticatedTagUpdate(activeTagNoPhoto, payload);
    assert.equal(saved.phone, null);

    // Mirror masked voice destination resolution (tags.phone || profiles.phone)
    const ownerProfilePhone = '+351912345678';
    const resolvedDestination = twilioGuard.normalizeE164Phone(saved.phone || ownerProfilePhone);
    assert.equal(resolvedDestination, ownerProfilePhone);
  });

  // ── 3. Error Verification & Security Preservation ────────────────────────
  console.log('── 3. Save Verification, Security Preservation & Activation ──');

  await test('SAVE-VERIFY-NO-FALSE-SUCCESS', 'assertSingleTagUpdated rejects DB errors and zero-row updates and returns saved row on success', () => {
    assert.throws(
      () => tagEditUtils.assertSingleTagUpdated({ data: null, error: { message: 'Permission denied' } }),
      /Permission denied/
    );
    assert.throws(
      () => tagEditUtils.assertSingleTagUpdated({ data: [], error: null }),
      /could not be updated/i
    );
    assert.throws(
      () => tagEditUtils.assertSingleTagUpdated({ data: null, error: null }),
      /could not be updated/i
    );

    const ok = tagEditUtils.assertSingleTagUpdated({
      data: [{ id: TAG_ID, phone: '+15552345678', photo_url: null }],
      error: null,
    });
    assert.equal(ok.id, TAG_ID);
    assert.equal(ok.phone, '+15552345678');
  });

  await test('SECURITY-PROTECTIONS-INTACT', 'Cross-account photo injection, empty-string photo injection, non-active edits, and protected columns remain blocked', () => {
    // 1. Empty string photo_url still blocked by trigger
    assert.throws(
      () => simulateAuthenticatedTagUpdate(activeTagNoPhoto, { photo_url: '' }),
      /photo owned by the tag owner/
    );

    // 2. Cross-account photo_url still blocked by trigger
    const stolenPhotoUrl = `/api/media/tag-photo?tagId=${TAG_ID}&p=${OTHER_OWNER_ID}%2Fstolen.jpg`;
    assert.throws(
      () => simulateAuthenticatedTagUpdate(activeTagNoPhoto, { photo_url: stolenPhotoUrl }),
      /photo owned by the tag owner/
    );

    // 3. Deactivated/inactive tag updates still blocked by trigger
    assert.throws(
      () => simulateAuthenticatedTagUpdate({ ...activeTagNoPhoto, status: 'deactivated' }, { phone: '+15552345678' }),
      /only active tags/
    );

    // 4. Protected lifecycle/ownership/inventory fields blocked by column grants
    for (const forbidden of ['status', 'user_id', 'qr_code', 'order_id', 'activated_at', 'deactivated_at']) {
      assert.throws(
        () => simulateAuthenticatedTagUpdate(activeTagNoPhoto, { [forbidden]: 'tampered' }),
        /42501/
      );
    }

    // 5. buildTagUpdatePayload never emits any protected columns
    const payload = tagEditUtils.buildTagUpdatePayload({
      assignedTo: 'Alex',
      category: 'child',
      ownerMessage: 'Msg',
      medicalInfo: 'Info',
      normalizedPhone: '+15552345678',
    });
    for (const forbidden of ['id', 'user_id', 'qr_code', 'type', 'color', 'size', 'status', 'order_id', 'created_at', 'activated_at', 'deactivated_at']) {
      assert.equal(Object.prototype.hasOwnProperty.call(payload, forbidden), false);
    }
  });

  await test('UI-AND-ACTIVATION-CONTRACTS', 'Tag edit UI verifies returned row, renders inline feedback near Save Changes, supports Remove Photo, preserves photo-optional activation, and uses synthetic examples', () => {
    const editPage = fs.readFileSync(path.join(ROOT, 'src/app/dashboard/tags/[tagId]/page.js'), 'utf8');
    const activatePage = fs.readFileSync(path.join(ROOT, 'src/app/dashboard/tags/activate/page.js'), 'utf8');
    const activateApi = fs.readFileSync(path.join(ROOT, 'src/app/api/tags/activate/route.js'), 'utf8');

    assert.ok(editPage.includes('buildTagUpdatePayload'), 'Tag edit page must use buildTagUpdatePayload');
    assert.ok(editPage.includes('assertSingleTagUpdated'), 'Tag edit page must verify affected row count');
    assert.ok(editPage.includes('.select('), 'Tag edit page must select updated row after update');
    assert.ok(editPage.includes('Remove Photo'), 'Tag edit page must allow intentional photo removal');
    assert.ok(editPage.includes('Tag Photo (Optional)'), 'Tag edit page must clarify photo is optional');
    assert.ok(editPage.includes('role="alert"') && editPage.includes('role="status"'), 'Feedback must be displayed near Save Changes');
    assert.ok(editPage.includes('SYNTHETIC_E164_PHONE_EXAMPLE'), 'Tag edit page must use synthetic phone example');
    assert.ok(activatePage.includes('SYNTHETIC_E164_PHONE_EXAMPLE'), 'Activate page must use synthetic phone example');
    assert.ok(!/placeholder="e\.g\.\s*\+(?!1555)/.test(editPage), 'Tag edit page must not contain hardcoded non-synthetic phone placeholder');
    assert.ok(!/placeholder="e\.g\.\s*\+(?!1555)/.test(activatePage), 'Activate page must not contain hardcoded non-synthetic phone placeholder');
    assert.ok(activatePage.includes('normalizeRequiredTagPhone'), 'Activate page must align E.164 phone normalization');
    assert.ok(activatePage.includes('let uploadedPhotoUrl = null'), 'Activate page must preserve photo-optional activation');
    assert.ok(activateApi.includes('let safePhotoUrl = null'), 'Activate API must preserve photo-optional activation');
  });

  console.log('\n══════════════════════════════════════════════════════════════');
  console.log(` Results: ${passed} passed, ${failed} failed`);
  console.log('══════════════════════════════════════════════════════════════\n');

  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
