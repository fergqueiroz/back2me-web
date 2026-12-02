#!/usr/bin/env node
/**
 * Back2Me Global — Offline Finder Location Privacy & Consent Regression Suite
 *
 * Tests (zero network, zero live DB):
 *   1. Strict `canDisplayScanLocation(scan)` & coordinate/payload/navigation helpers
 *      (historical unconsented coords NEVER pass; equator (0,0) with granted passes)
 *   2. Immediate Scan Alert without auto-GPS + Reload-safe scan session reuse
 *      (server-side ownership validation, zero duplicate scans/emails on reload,
 *      tampered/foreign `reuseScanId` rejected, fresh QR scan creates new scan)
 *   3. Atomic conditional UPDATE & true concurrent consent race (Promise.all TOCTOU
 *      barrier), historical scan coordinate immutability, accept/refuse/dismiss/fail,
 *      cross-Finder 403, and owner_scan_alerts projection parity
 *   4. Client consent prompt, reload detection, and manual chat GPS preservation
 *   5. Owner Dashboard / Alerts / Realtime strict `owner_scan_alerts` isolation &
 *      zero duplicate toast/sound/email
 *   6. Privacy Policy approved updates + SQL migration & read-only verify structural checks
 */

'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function test(group, name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ [${group}] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ❌ [${group}] ${name}`);
    console.error(`     ${err && err.stack ? err.stack.split('\n').slice(0, 5).join('\n     ') : err}`);
  }
}

function createInMemorySupabase(seed = {}) {
  const tags = new Map((seed.tags || []).map((t) => [t.id, { ...t }]));
  const scans = new Map((seed.scans || []).map((s) => [s.id, { ...s }]));
  const ownerScanAlerts = new Map();
  let selectBarrier = null;
  let selectArrivals = 0;
  let releaseBarrier = null;

  // Simulates PostgreSQL trigger `trg_sync_owner_scan_alert` (scan_events -> owner_scan_alerts)
  function syncProjection(row) {
    const hasGrantedCoords =
      row.location_consent_status === 'granted' &&
      row.latitude !== null &&
      row.latitude !== undefined &&
      row.longitude !== null &&
      row.longitude !== undefined &&
      row.latitude >= -90 &&
      row.latitude <= 90 &&
      row.longitude >= -180 &&
      row.longitude <= 180;

    ownerScanAlerts.set(row.id, {
      id: row.id,
      tag_id: row.tag_id,
      latitude: hasGrantedCoords ? row.latitude : null,
      longitude: hasGrantedCoords ? row.longitude : null,
      is_read: Boolean(row.is_read),
      location_consent_status: row.location_consent_status,
      location_consent_at: row.location_consent_at ?? null,
      created_at: row.created_at,
    });
  }

  for (const row of scans.values()) {
    syncProjection(row);
  }

  function armConcurrentSelectBarrier(expectedCount) {
    selectArrivals = 0;
    selectBarrier = new Promise((resolve) => {
      releaseBarrier = resolve;
    });
    selectBarrier.expectedCount = expectedCount;
  }

  function clearConcurrentSelectBarrier() {
    selectBarrier = null;
    selectArrivals = 0;
    releaseBarrier = null;
  }

  function matchesFilters(row, filters) {
    return filters.every((f) => {
      if (f.op === 'eq') return row[f.col] === f.val;
      if (f.op === 'is') return (row[f.col] ?? null) === f.val;
      return false;
    });
  }

  function makeQuery(table) {
    const state = {
      op: 'select',
      filters: [],
      insertPayload: null,
      updatePayload: null,
      wantSelect: false,
      wantSingle: false,
      wantMaybeSingle: false,
    };

    const q = {
      select() {
        state.wantSelect = true;
        return q;
      },
      insert(payload) {
        state.op = 'insert';
        state.insertPayload = payload;
        return q;
      },
      update(payload) {
        state.op = 'update';
        state.updatePayload = payload;
        return q;
      },
      eq(col, val) {
        state.filters.push({ op: 'eq', col, val });
        return q;
      },
      is(col, val) {
        state.filters.push({ op: 'is', col, val });
        return q;
      },
      single() {
        state.wantSingle = true;
        return execute();
      },
      maybeSingle() {
        state.wantMaybeSingle = true;
        return execute();
      },
      then(resolve, reject) {
        return execute().then(resolve, reject);
      },
    };

    async function execute() {
      if (table === 'tags') {
        const list = [...tags.values()].filter((row) => matchesFilters(row, state.filters));
        const row = list[0] || null;
        return { data: state.wantSingle || state.wantMaybeSingle ? row : list, error: null };
      }

      if (table === 'scan_events') {
        if (state.op === 'insert') {
          const id = crypto.randomUUID();
          const row = {
            id,
            tag_id: state.insertPayload.tag_id,
            finder_session_id: state.insertPayload.finder_session_id,
            latitude: state.insertPayload.latitude ?? null,
            longitude: state.insertPayload.longitude ?? null,
            city: state.insertPayload.city ?? null,
            country: state.insertPayload.country ?? null,
            is_read: false,
            location_consent_status: state.insertPayload.location_consent_status ?? 'pending',
            location_consent_at: state.insertPayload.location_consent_at ?? null,
            created_at: new Date().toISOString(),
          };
          scans.set(id, row);
          syncProjection(row);
          return { data: { ...row }, error: null };
        }

        if (state.op === 'update') {
          // Simulates PostgreSQL row-level atomic conditional UPDATE ... WHERE ... RETURNING ...
          const updated = [];
          for (const [id, row] of scans.entries()) {
            if (matchesFilters(row, state.filters)) {
              const next = { ...row, ...state.updatePayload };
              scans.set(id, next);
              syncProjection(next);
              updated.push({ ...next });
            }
          }
          return { data: state.wantSelect ? updated : null, error: null };
        }

        // SELECT
        const list = [...scans.values()]
          .filter((row) => matchesFilters(row, state.filters))
          .map((r) => ({ ...r }));

        // Optional TOCTOU barrier to force two concurrent handlers to observe 'pending' simultaneously
        if (selectBarrier && state.wantMaybeSingle) {
          selectArrivals++;
          const barrier = selectBarrier;
          if (selectArrivals >= barrier.expectedCount) {
            releaseBarrier();
          }
          await barrier;
        }

        const row = list[0] || null;
        return { data: state.wantSingle || state.wantMaybeSingle ? row : list, error: null };
      }

      throw new Error(`Unexpected table in mock: ${table}`);
    }

    return q;
  }

  return {
    tags,
    scans,
    ownerScanAlerts,
    armConcurrentSelectBarrier,
    clearConcurrentSelectBarrier,
    client: {
      from: (table) => makeQuery(table),
      rpc: (fn, args) => {
        if (fn === 'get_public_tag_scan') {
          const ident = String(args?.p_identifier || '').trim();
          const match = [...tags.values()].find((t) => t.id === ident || t.qr_code === ident) || null;
          return {
            maybeSingle: async () => ({
              data: match
                ? {
                    id: match.id,
                    qr_code: match.qr_code,
                    type: match.type,
                    status: match.status,
                    owner_first_name: 'Owner',
                  }
                : null,
              error: null,
            }),
          };
        }
        throw new Error(`Unexpected RPC in mock: ${fn}`);
      },
    },
  };
}

function loadRouteModuleWithMocks(relRoutePath, mockMap) {
  const fullPath = path.join(ROOT, relRoutePath);
  const src = fs.readFileSync(fullPath, 'utf8');

  const transformed = src
    .replace(/import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"];?/g, (_, names, spec) => {
      const cleaned = names.replace(/\s+as\s+/g, ': ');
      return `const {${cleaned}} = require('${spec}');`;
    })
    .replace(/import\s+(\w+)\s+from\s+['"]([^'"]+)['"];?/g, (_, name, spec) => {
      return `const ${name} = require('${spec}').default || require('${spec}');`;
    })
    .replace(/export\s+async\s+function\s+(\w+)/g, 'async function $1')
    .concat('\nmodule.exports = { POST };\n');

  const mod = new Module(fullPath, module);
  mod.filename = fullPath;
  const origResolve = Module._resolveFilename;
  const origLoad = Module._load;

  Module._load = function patchedLoad(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mockMap, request)) {
      return mockMap[request];
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    mod._compile(transformed, fullPath);
    return mod.exports;
  } finally {
    Module._load = origLoad;
    Module._resolveFilename = origResolve;
  }
}

async function main() {
  console.log('\n══════════════════════════════════════════════════════════════');
  console.log(' Back2Me Global — Offline Finder Location Privacy Suite');
  console.log(' (Strict Consent + Reload Safety + Atomic Concurrency + SQL)');
  console.log('══════════════════════════════════════════════════════════════');

  const consentLib = await import(
    pathToFileURL(path.join(ROOT, 'src/lib/scan-location-consent.js')).href
  );
  const finderSession = await import(
    pathToFileURL(path.join(ROOT, 'src/lib/finder-session.js')).href
  );

  // ── 1. Pure Helpers & Strict Owner Display Gate ──
  console.log('\n── 1. Strict Owner Display Gate, Historical Privacy & Helpers ──');

  await test('CAN-DISPLAY-GATE', 'canDisplayScanLocation requires BOTH granted consent AND valid finite coordinates', () => {
    // Valid granted scans (including equator / prime meridian 0,0)
    assert.equal(
      consentLib.canDisplayScanLocation({ location_consent_status: 'granted', latitude: 40.7128, longitude: -74.006 }),
      true
    );
    assert.equal(
      consentLib.canDisplayScanLocation({ location_consent_status: 'granted', latitude: 0, longitude: 0 }),
      true
    );

    // Historical scan with coordinates but NO recorded explicit consent ('pending' or missing) -> MUST BE FALSE
    assert.equal(
      consentLib.canDisplayScanLocation({ location_consent_status: 'pending', latitude: 40.7128, longitude: -74.006 }),
      false
    );
    assert.equal(
      consentLib.canDisplayScanLocation({ latitude: 40.7128, longitude: -74.006 }),
      false
    );
    assert.equal(
      consentLib.canDisplayScanLocation({ location_consent_status: null, latitude: 40.7128, longitude: -74.006 }),
      false
    );
    for (const nonGranted of ['declined', 'dismissed', 'unavailable']) {
      assert.equal(
        consentLib.canDisplayScanLocation({ location_consent_status: nonGranted, latitude: 40.7128, longitude: -74.006 }),
        false
      );
    }

    // Granted consent with missing or out-of-range coordinates -> FALSE
    assert.equal(
      consentLib.canDisplayScanLocation({ location_consent_status: 'granted', latitude: null, longitude: null }),
      false
    );
    assert.equal(
      consentLib.canDisplayScanLocation({ location_consent_status: 'granted', latitude: 95, longitude: 0 }),
      false
    );
  });

  await test('CONSENT-HELPERS', 'Validates payloads, strips coords on non-granted, and distinguishes reload vs fresh QR scan', () => {
    const scanId = '11111111-1111-4111-8111-111111111111';
    const tagId = '22222222-2222-4222-8222-222222222222';

    const okGrant = consentLib.validateScanLocationPayload({
      scanId,
      tagId,
      decision: 'granted',
      latitude: 0,
      longitude: 0,
    });
    assert.equal(okGrant.valid, true);
    assert.equal(okGrant.latitude, 0);
    assert.equal(okGrant.longitude, 0);

    const declinedWithCoords = consentLib.validateScanLocationPayload({
      scanId,
      tagId,
      decision: 'declined',
      latitude: 37.7749,
      longitude: -122.4194,
    });
    assert.equal(declinedWithCoords.valid, true);
    assert.equal(declinedWithCoords.latitude, null);
    assert.equal(declinedWithCoords.longitude, null);

    // Reload vs fresh QR scan navigation helper
    assert.equal(consentLib.isReloadNavigation('reload'), true);
    assert.equal(consentLib.isReloadNavigation('back_forward'), true);
    assert.equal(consentLib.isReloadNavigation('navigate'), false);
    assert.equal(consentLib.isReloadNavigation(undefined), false);

    // Prompt visibility helper
    assert.equal(consentLib.shouldShowLocationConsentPrompt({ scanId, recordedDecision: null }), true);
    assert.equal(consentLib.shouldShowLocationConsentPrompt({ scanId, recordedDecision: 'pending' }), true);
    assert.equal(consentLib.shouldShowLocationConsentPrompt({ scanId, recordedDecision: 'granted' }), false);
    assert.equal(consentLib.shouldShowLocationConsentPrompt({ scanId, recordedDecision: 'declined' }), false);
    assert.equal(consentLib.shouldShowLocationConsentPrompt({ scanId, recordedDecision: 'dismissed' }), false);
  });

  // ── 2. Mocked Route Tests (Session, Reload Reuse, Atomic Location & Concurrency) ──
  console.log('\n── 2. Reload-Safe Session Reuse, Ownership Validation & Atomic Concurrency ──');

  const TAG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const OWNER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const HISTORICAL_SCAN_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const TEST_SECRET = 'test-only-finder-signing-secret-32chars';

  const db = createInMemorySupabase({
    tags: [{ id: TAG_ID, qr_code: 'B2M-DEV-0001', status: 'active', user_id: OWNER_ID, type: 'wristband' }],
    scans: [
      {
        // Pre-migration historical scan WITH coordinates and NO recorded explicit consent
        id: HISTORICAL_SCAN_ID,
        tag_id: TAG_ID,
        finder_session_id: 'finder_00000000000000000000000000000001',
        latitude: 34.0522,
        longitude: -118.2437,
        city: 'Los Angeles',
        country: 'US',
        is_read: false,
        location_consent_status: 'pending',
        location_consent_at: null,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
  });

  const sentEmails = [];
  const afterCallbacks = [];
  let activeCookieToken = null;

  const mockNextServer = {
    NextResponse: {
      json(body, init = {}) {
        const cookieMap = new Map();
        return {
          status: init.status || 200,
          body,
          cookies: {
            set(name, val, opts) {
              cookieMap.set(name, { val, opts });
            },
            get(name) {
              return cookieMap.get(name);
            },
          },
        };
      },
    },
    after(fn) {
      afterCallbacks.push(fn);
    },
  };

  const mockNextHeaders = {
    async cookies() {
      return {
        get(name) {
          if (name === finderSession.FINDER_COOKIE_NAME && activeCookieToken) {
            return { value: activeCookieToken };
          }
          return undefined;
        },
      };
    },
  };

  const mockRateLimit = {
    getClientIp: () => '127.0.0.1',
    checkQrScanAllowed: () => ({ allowed: true }),
    recordQrScanMiss: () => {},
    checkSharedQrScanAllowed: async () => ({ allowed: true, statusCode: 200, retryAfterSeconds: 1 }),
    recordSharedQrScanMiss: async () => ({ ok: true, blocked: false, retryAfterSeconds: 1 }),
    checkRateLimit: () => ({ allowed: true }),
    DEFAULT_SCAN_SESSION_LIMIT: 60,
    DEFAULT_SCAN_WINDOW_SECONDS: 300,
    DEFAULT_QR_MISS_LIMIT: 10,
    DEFAULT_QR_MISS_WINDOW_SECONDS: 600,
  };

  const mockFinderSession = {
    ...finderSession,
    signFinderSession: (payload) => finderSession.signFinderSession(payload, TEST_SECRET),
    verifyFinderSession: (token) => finderSession.verifyFinderSession(token, { secret: TEST_SECRET }),
  };

  const sessionRoute = loadRouteModuleWithMocks('src/app/api/scan/session/route.js', {
    'next/server': mockNextServer,
    'next/headers': mockNextHeaders,
    '@/lib/supabase/server': { createAdminClient: () => db.client },
    '@/lib/email-service': {
      sendOwnerScanAlertEmail: async (args) => {
        sentEmails.push(args);
        return { sent: true };
      },
    },
    '@/lib/finder-session': mockFinderSession,
    '@/lib/rate-limit': mockRateLimit,
  });

  const locationRoute = loadRouteModuleWithMocks('src/app/api/scan/location/route.js', {
    'next/server': mockNextServer,
    'next/headers': mockNextHeaders,
    '@/lib/supabase/server': { createAdminClient: () => db.client },
    '@/lib/finder-session': mockFinderSession,
    '@/lib/rate-limit': mockRateLimit,
    '@/lib/scan-location-consent': consentLib,
  });

  function makeReq(payload) {
    return {
      headers: new Map(),
      async json() {
        return payload;
      },
    };
  }

  await test('HISTORICAL-PRIVACY', 'Historical scan with unconsented coords stays preserved in scan_events but is NULL in owner_scan_alerts', () => {
    const rawHistorical = db.scans.get(HISTORICAL_SCAN_ID);
    const ownerProjection = db.ownerScanAlerts.get(HISTORICAL_SCAN_ID);

    // Historical DB record preserved (NOT deleted, NOT retroactively marked granted)
    assert.equal(rawHistorical.latitude, 34.0522);
    assert.equal(rawHistorical.longitude, -118.2437);
    assert.equal(rawHistorical.location_consent_status, 'pending');
    assert.equal(rawHistorical.location_consent_at, null);

    // Owner projection strips coordinates completely (zero DB / API / Realtime exposure)
    assert.equal(ownerProjection.latitude, null);
    assert.equal(ownerProjection.longitude, null);
    assert.equal('city' in ownerProjection, false);
    assert.equal('country' in ownerProjection, false);
    assert.equal('finder_session_id' in ownerProjection, false);
    assert.equal(consentLib.canDisplayScanLocation(ownerProjection), false);
  });

  let finderAToken = null;
  let scanAId = null;

  await test('RELOAD-SAFE-SESSION', 'Browser reload reuses server-verified scanId & consent without duplicate scan/email; tampered/foreign reuseScanId is rejected', async () => {
    // 1. Fresh QR scan (even with tampered coords in body -> server strips coords!)
    activeCookieToken = null;
    const freshRes = await sessionRoute.POST(
      makeReq({ identifier: TAG_ID, recordScan: true, latitude: 40.71, longitude: -74.0 })
    );
    assert.equal(freshRes.status, 200);
    assert.equal(freshRes.body.reused, false);
    assert.equal(freshRes.body.locationConsentStatus, 'pending');
    scanAId = freshRes.body.scanId;
    finderAToken = freshRes.cookies.get(finderSession.FINDER_COOKIE_NAME).val;
    assert.equal(db.scans.get(scanAId).latitude, null);
    assert.equal(db.scans.get(scanAId).longitude, null);

    while (afterCallbacks.length) await afterCallbacks.shift()();
    assert.equal(sentEmails.length, 1, 'Fresh QR scan must send 1 Owner scan alert email');
    const countAfterFresh = db.scans.size;

    // 2. Browser reload while still pending -> reuses SAME scanId, 0 new scan rows, 0 new emails
    activeCookieToken = finderAToken;
    const reloadPendingRes = await sessionRoute.POST(
      makeReq({ identifier: TAG_ID, recordScan: true, reuseScanId: scanAId })
    );
    assert.equal(reloadPendingRes.status, 200);
    assert.equal(reloadPendingRes.body.reused, true);
    assert.equal(reloadPendingRes.body.scanId, scanAId);
    assert.equal(reloadPendingRes.body.locationConsentStatus, 'pending');
    assert.equal(db.scans.size, countAfterFresh, 'Reload must NOT insert a duplicate scan_events row');
    assert.equal(afterCallbacks.length, 0, 'Reload must NOT schedule a duplicate scan alert email');

    // 3. Finder A clicks "Continue Without Sharing" (declined)
    const decRes = await locationRoute.POST(
      makeReq({ scanId: scanAId, tagId: TAG_ID, decision: 'declined' })
    );
    assert.equal(decRes.status, 200);
    assert.equal(decRes.body.decision, 'declined');

    // 4. Browser reload AFTER declining -> preserves exact scanId AND authoritative 'declined' status!
    const reloadDeclinedRes = await sessionRoute.POST(
      makeReq({ identifier: TAG_ID, recordScan: true, reuseScanId: scanAId })
    );
    assert.equal(reloadDeclinedRes.status, 200);
    assert.equal(reloadDeclinedRes.body.reused, true);
    assert.equal(reloadDeclinedRes.body.scanId, scanAId);
    assert.equal(reloadDeclinedRes.body.locationConsentStatus, 'declined');
    assert.equal(db.scans.size, countAfterFresh, 'Post-decision reload must NOT create a duplicate scan');
    assert.equal(afterCallbacks.length, 0, 'Post-decision reload must NOT send a duplicate email');

    // 5. Foreign Finder B attempts to spoof Finder A's scanId in sessionStorage -> REJECTED!
    activeCookieToken = null;
    const spoofRes = await sessionRoute.POST(
      makeReq({ identifier: TAG_ID, recordScan: true, reuseScanId: scanAId })
    );
    assert.equal(spoofRes.status, 200);
    assert.equal(spoofRes.body.reused, false, 'Unauthenticated/foreign reuseScanId MUST NOT be reused');
    assert.notEqual(spoofRes.body.scanId, scanAId);
    assert.equal(spoofRes.body.locationConsentStatus, 'pending');
    assert.equal(db.scans.size, countAfterFresh + 1);
    while (afterCallbacks.length) await afterCallbacks.shift()();

    // 6. Genuinely new QR scan by Finder A (no reuseScanId) -> creates fresh scan requiring fresh consent!
    activeCookieToken = finderAToken;
    const secondQrRes = await sessionRoute.POST(makeReq({ identifier: TAG_ID, recordScan: true }));
    assert.equal(secondQrRes.status, 200);
    assert.equal(secondQrRes.body.reused, false);
    assert.notEqual(secondQrRes.body.scanId, scanAId);
    assert.equal(secondQrRes.body.locationConsentStatus, 'pending');
    while (afterCallbacks.length) await afterCallbacks.shift()();
  });

  await test('ATOMIC-CONCURRENT-CONSENT', 'Simultaneous consent requests cannot overwrite each other; atomic UPDATE yields one 200 and one 409 Conflict', async () => {
    // Create a fresh pending scan for Finder A
    activeCookieToken = finderAToken;
    const sRes = await sessionRoute.POST(makeReq({ identifier: TAG_ID, recordScan: true }));
    const raceScanId = sRes.body.scanId;
    while (afterCallbacks.length) await afterCallbacks.shift()();
    const emailCountBefore = sentEmails.length;
    const scanCountBefore = db.scans.size;

    // Force BOTH concurrent requests to pass the initial SELECT while status === 'pending'
    db.armConcurrentSelectBarrier(2);
    const [res1, res2] = await Promise.all([
      locationRoute.POST(
        makeReq({
          scanId: raceScanId,
          tagId: TAG_ID,
          decision: 'granted',
          latitude: 25.7617,
          longitude: -80.1918,
        })
      ),
      locationRoute.POST(
        makeReq({
          scanId: raceScanId,
          tagId: TAG_ID,
          decision: 'declined',
        })
      ),
    ]);
    db.clearConcurrentSelectBarrier();

    const statuses = [res1.status, res2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409], `Expected strictly [200, 409], got ${JSON.stringify(statuses)}`);

    const winner = res1.status === 200 ? res1 : res2;
    const loser = res1.status === 409 ? res1 : res2;

    assert.equal(winner.body.ok, true);
    assert.equal(loser.body.ok, false);
    assert.equal(loser.body.alreadyRecorded, true);
    assert.equal(loser.body.decision, winner.body.decision, 'Conflict response must report the winning finalized decision');

    const stored = db.scans.get(raceScanId);
    const projected = db.ownerScanAlerts.get(raceScanId);
    assert.equal(stored.location_consent_status, winner.body.decision);
    assert.equal(projected.location_consent_status, winner.body.decision);
    if (winner.body.decision === 'granted') {
      assert.equal(projected.latitude, 25.7617);
      assert.equal(projected.longitude, -80.1918);
      assert.equal(consentLib.canDisplayScanLocation(projected), true);
    } else {
      assert.equal(projected.latitude, null);
      assert.equal(projected.longitude, null);
      assert.equal(consentLib.canDisplayScanLocation(projected), false);
    }

    assert.equal(db.scans.size, scanCountBefore, 'Location consent update must NEVER insert a duplicate scan row');
    assert.equal(sentEmails.length, emailCountBefore, 'Location consent update must NEVER send a duplicate email');
  });

  await test('HISTORICAL-AND-CROSS-FINDER-PROTECTION', 'Blocks overwriting historical scans with coords (409) and blocks cross-Finder updates (403)', async () => {
    // Even if someone held a cookie matching the historical finder_session_id, existing non-null coords block overwrite!
    const histSession = {
      v: 1,
      sid: 'finder_00000000000000000000000000000001',
      tags: [TAG_ID],
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    };
    activeCookieToken = finderSession.signFinderSession(histSession, TEST_SECRET);

    const histUpdateRes = await locationRoute.POST(
      makeReq({
        scanId: HISTORICAL_SCAN_ID,
        tagId: TAG_ID,
        decision: 'granted',
        latitude: 10.0,
        longitude: 20.0,
      })
    );
    assert.equal(histUpdateRes.status, 409, 'Historical scan with existing coordinates must NOT be overwritten');
    assert.equal(db.scans.get(HISTORICAL_SCAN_ID).latitude, 34.0522, 'Historical latitude must remain untouched');
    assert.equal(db.scans.get(HISTORICAL_SCAN_ID).location_consent_status, 'pending', 'Historical status must remain pending');
    assert.equal(db.ownerScanAlerts.get(HISTORICAL_SCAN_ID).latitude, null, 'Historical owner projection must stay NULL');

    // Cross-Finder attack: Finder B tries to mutate Finder A's scan -> 403 Forbidden
    const finderBPayload = finderSession.createFinderSessionPayload(null, TAG_ID);
    activeCookieToken = finderSession.signFinderSession(finderBPayload, TEST_SECRET);
    const crossRes = await locationRoute.POST(
      makeReq({ scanId: scanAId, tagId: TAG_ID, decision: 'dismissed' })
    );
    assert.equal(crossRes.status, 403);
  });

  await test('CONSENT-PRESENTATION-AND-TRANSITION-GUARD', 'getScanLocationPresentation maps all 4 consent statuses and shouldNotifyLocationReceived fires ONLY on genuine pending->granted transitions', () => {
    // 1. Presentation mapping across all persisted statuses
    assert.deepEqual(
      consentLib.getScanLocationPresentation({ location_consent_status: 'pending', latitude: null, longitude: null }),
      {
        variant: 'pending',
        label: 'Location sharing pending',
        supportingText: 'Waiting for the finder to share their location.',
        showMapButton: false,
      }
    );
    // Historical pending row with coordinates MUST still hide map button
    assert.equal(
      consentLib.getScanLocationPresentation({ location_consent_status: 'pending', latitude: 40.71, longitude: -74.0 }).showMapButton,
      false
    );
    assert.deepEqual(
      consentLib.getScanLocationPresentation({ location_consent_status: 'granted', latitude: 0, longitude: 0 }),
      {
        variant: 'granted',
        label: 'Location shared',
        supportingText: null,
        showMapButton: true,
      }
    );
    assert.deepEqual(
      consentLib.getScanLocationPresentation({ location_consent_status: 'declined', latitude: null, longitude: null }),
      {
        variant: 'declined',
        label: 'Location not shared.',
        supportingText: null,
        showMapButton: false,
      }
    );
    assert.deepEqual(
      consentLib.getScanLocationPresentation({ location_consent_status: 'dismissed', latitude: null, longitude: null }),
      {
        variant: 'declined',
        label: 'Location not shared.',
        supportingText: null,
        showMapButton: false,
      }
    );
    assert.deepEqual(
      consentLib.getScanLocationPresentation({ location_consent_status: 'unavailable', latitude: null, longitude: null }),
      {
        variant: 'unavailable',
        label: 'Location unavailable.',
        supportingText: null,
        showMapButton: false,
      }
    );
    // Granted without valid coordinates -> unavailable, never View on Map
    assert.equal(
      consentLib.getScanLocationPresentation({ location_consent_status: 'granted', latitude: null, longitude: null }).label,
      'Location unavailable.'
    );

    // 2. Real-time "Location received!" transition guard
    const validGrantedScan = {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      location_consent_status: 'granted',
      latitude: 40.7128,
      longitude: -74.006,
      is_read: false,
    };

    // Genuine pending -> granted with valid coords & is_read=false -> TRUE
    assert.equal(
      consentLib.shouldNotifyLocationReceived({
        previousStatus: 'pending',
        nextScan: validGrantedScan,
        alreadyNotified: false,
      }),
      true
    );

    // Duplicate / already notified across reconnects -> FALSE
    assert.equal(
      consentLib.shouldNotifyLocationReceived({
        previousStatus: 'pending',
        nextScan: validGrantedScan,
        alreadyNotified: true,
      }),
      false
    );

    // Marking an already-granted scan as read (is_read: true) -> FALSE
    assert.equal(
      consentLib.shouldNotifyLocationReceived({
        previousStatus: 'granted',
        nextScan: { ...validGrantedScan, is_read: true },
        alreadyNotified: false,
      }),
      false
    );
    assert.equal(
      consentLib.shouldNotifyLocationReceived({
        previousStatus: 'pending',
        nextScan: { ...validGrantedScan, is_read: true },
        alreadyNotified: false,
      }),
      false
    );

    // Unknown prior status (e.g., refresh/reconnect before state known) -> FALSE
    assert.equal(
      consentLib.shouldNotifyLocationReceived({
        previousStatus: null,
        previousPayloadStatus: null,
        nextScan: validGrantedScan,
        alreadyNotified: false,
      }),
      false
    );

    // Non-granted transitions (declined / dismissed / unavailable) -> FALSE
    for (const status of ['declined', 'dismissed', 'unavailable']) {
      assert.equal(
        consentLib.shouldNotifyLocationReceived({
          previousStatus: 'pending',
          nextScan: { ...validGrantedScan, location_consent_status: status, latitude: null, longitude: null },
          alreadyNotified: false,
        }),
        false
      );
    }

    // Granted with invalid/missing coordinates -> FALSE
    assert.equal(
      consentLib.shouldNotifyLocationReceived({
        previousStatus: 'pending',
        nextScan: { ...validGrantedScan, latitude: null, longitude: null },
        alreadyNotified: false,
      }),
      false
    );
  });

  await test('LOCATION-RECEIVED-UNREAD-REALERT', 'Granting location marks an already-read scan unread again without double-counting unread alerts or creating duplicate scans/emails; decline/dismiss/unavailable preserve is_read', async () => {
    activeCookieToken = finderAToken;

    // 1. Scan Alert already read by Owner -> Finder grants location -> re-marked unread in DB & owner_scan_alerts
    const s1 = await sessionRoute.POST(makeReq({ identifier: TAG_ID, recordScan: true }));
    const readScanId = s1.body.scanId;
    while (afterCallbacks.length) await afterCallbacks.shift()();
    // Simulate Owner having already read the scan alert
    db.scans.get(readScanId).is_read = true;
    db.ownerScanAlerts.get(readScanId).is_read = true;

    const emailCountBefore = sentEmails.length;
    const scanCountBefore = db.scans.size;

    const grantReadRes = await locationRoute.POST(
      makeReq({
        scanId: readScanId,
        tagId: TAG_ID,
        decision: 'granted',
        latitude: 37.7749,
        longitude: -122.4194,
      })
    );
    assert.equal(grantReadRes.status, 200);
    assert.equal(db.scans.get(readScanId).is_read, false, 'Already-read scan must be marked unread when location is granted');
    assert.equal(db.ownerScanAlerts.get(readScanId).is_read, false, 'owner_scan_alerts projection must sync is_read=false');
    assert.equal(db.scans.size, scanCountBefore, 'Must NOT create a second scan event');
    assert.equal(sentEmails.length, emailCountBefore, 'Must NOT send an additional email');

    // 2. Scan Alert already unread -> Finder grants location -> stays single unread row (never double-incremented)
    const s2 = await sessionRoute.POST(makeReq({ identifier: TAG_ID, recordScan: true }));
    const unreadScanId = s2.body.scanId;
    while (afterCallbacks.length) await afterCallbacks.shift()();
    const unreadCountBeforeGrant = [...db.ownerScanAlerts.values()].filter((r) => !r.is_read).length;

    const grantUnreadRes = await locationRoute.POST(
      makeReq({
        scanId: unreadScanId,
        tagId: TAG_ID,
        decision: 'granted',
        latitude: 51.5074,
        longitude: -0.1278,
      })
    );
    assert.equal(grantUnreadRes.status, 200);
    const unreadCountAfterGrant = [...db.ownerScanAlerts.values()].filter((r) => !r.is_read).length;
    assert.equal(unreadCountAfterGrant, unreadCountBeforeGrant, 'Already-unread scan must NOT increment unread badge twice');

    // 3. Already-read scan -> Finder declines / dismisses / unavailable -> stays read (NOT re-marked unread)
    for (const nonGrant of ['declined', 'dismissed', 'unavailable']) {
      const sn = await sessionRoute.POST(makeReq({ identifier: TAG_ID, recordScan: true }));
      const nonGrantId = sn.body.scanId;
      while (afterCallbacks.length) await afterCallbacks.shift()();
      db.scans.get(nonGrantId).is_read = true;
      db.ownerScanAlerts.get(nonGrantId).is_read = true;

      const res = await locationRoute.POST(
        makeReq({ scanId: nonGrantId, tagId: TAG_ID, decision: nonGrant })
      );
      assert.equal(res.status, 200);
      assert.equal(db.scans.get(nonGrantId).is_read, true, `${nonGrant} must NOT re-unread an already-read scan`);
      assert.equal(db.ownerScanAlerts.get(nonGrantId).is_read, true);
    }
  });

  // ── 3. Static Contracts: Client, Owner UI, Realtime, Privacy Policy & SQL ──
  console.log('\n── 3. Client, Owner UI, Realtime, Privacy Policy & SQL Contracts ──');

  await test('CLIENT-RELOAD-AND-CONSENT-CONTRACT', 'ScanClientHandler detects reloads, validates via server, never auto-geolocates, and preserves chat GPS', () => {
    const handler = fs.readFileSync(path.join(ROOT, 'src/app/components/scan/ScanClientHandler.js'), 'utf8');
    const chatWindow = fs.readFileSync(path.join(ROOT, 'src/app/components/chat/ChatWindow.js'), 'utf8');

    assert.ok(handler.includes('Share your location?'));
    assert.ok(handler.includes('Sharing your current location can help the owner locate their loved one or belongings. Your location will be shared with the owner only if you choose to allow it.'));
    assert.ok(handler.includes('Share My Location'));
    assert.ok(handler.includes('Continue Without Sharing'));
    assert.ok(handler.includes('isReloadNavigation'));
    assert.ok(handler.includes('reuseScanId'));
    assert.ok(handler.includes('data.locationConsentStatus'));

    // navigator.geolocation must ONLY appear inside handleShareLocation, never inside useEffect
    const useEffectBlock = handler.match(/useEffect\([\s\S]*?\}, \[tagId\]\);/);
    assert.ok(useEffectBlock);
    assert.ok(!useEffectBlock[0].includes('geolocation'), 'useEffect must NEVER call geolocation automatically');
    assert.ok(handler.includes('handleShareLocation'));
    assert.ok(chatWindow.includes('handleSendLocation'), 'Manual chat location sharing must remain intact');
  });

  await test('OWNER-ISOLATION-AND-PRIVACY-POLICY', 'Owner UI & Realtime strictly use owner_scan_alerts, guarded Location received! alerts, consent status UI, and mark_owner_scans_read; Privacy Policy updated', () => {
    const dashNotif = fs.readFileSync(path.join(ROOT, 'src/app/dashboard/DashboardNotifications.js'), 'utf8');
    const alertsPage = fs.readFileSync(path.join(ROOT, 'src/app/dashboard/alerts/page.js'), 'utf8');
    const dashPage = fs.readFileSync(path.join(ROOT, 'src/app/dashboard/page.js'), 'utf8');
    const privacyPage = fs.readFileSync(path.join(ROOT, 'src/app/privacy/page.js'), 'utf8');

    // Zero raw scan_events access in Owner-facing code
    assert.ok(!dashNotif.includes("'scan_events'"), 'DashboardNotifications must NOT read/subscribe raw scan_events');
    assert.ok(!alertsPage.includes("'scan_events'"), 'AlertsPage must NOT read/update raw scan_events');
    assert.ok(!dashPage.includes("'scan_events'"), 'DashboardPage must NOT read raw scan_events');

    // Owner code reads & subscribes to consent-safe owner_scan_alerts
    assert.ok(dashNotif.includes("table: 'owner_scan_alerts'"));
    const updateBlock = dashNotif.match(/event:\s*'UPDATE',\s*schema:\s*'public',\s*table:\s*'owner_scan_alerts'[\s\S]*?\}\s*\)\s*\n\s*\.on\(/);
    assert.ok(updateBlock);
    assert.ok(updateBlock[0].includes('shouldNotifyLocationReceived'), 'Location received alert must be strictly guarded by shouldNotifyLocationReceived');
    assert.ok(updateBlock[0].includes('claimMultiTabAlertLock'), 'Location received alert must deduplicate across tabs/reconnects/refreshes');
    assert.ok(updateBlock[0].includes("title: 'Location received!'"), 'Toast title must be Location received!');
    assert.ok(updateBlock[0].includes("playNotificationSound('location')"), 'Must play location chime respecting mute preference');
    assert.ok(updateBlock[0].includes('tagLabel'), 'Must include tag display name in notification');
    assert.ok(updateBlock[0].includes('setLastScanUpdateAt'));

    assert.ok(alertsPage.includes('getScanLocationPresentation'));
    assert.ok(alertsPage.includes("rpc('mark_owner_scans_read'"));
    assert.ok(alertsPage.includes('PendingClockIcon') && alertsPage.includes('#d97706'), 'Pending status must render amber clock icon');
    assert.ok(alertsPage.includes('SharedLocationIcon') && alertsPage.includes('#16a34a'), 'Granted status must render green location icon');
    assert.ok(alertsPage.includes('loadAlerts({ markRead: false })'), 'Live scan UPDATE must not immediately swallow newly unread location');
    assert.ok(alertsPage.includes('heldLocationUnreadIdsRef'), 'Must hold live location unread state until viewed/clicked');
    assert.ok(!alertsPage.includes('scan.city'), 'AlertsPage must not display unconsented city');
    assert.ok(!dashPage.includes('scan.city'), 'DashboardPage must not display unconsented city');

    // Approved Privacy Policy corrections preserved
    assert.ok(
      privacyPage.includes(
        'The scan event itself (timestamp and tag ID); geographic location is collected and shared with the owner only if you explicitly choose to share your location during that scan (or voluntarily share it in chat)'
      )
    );
    assert.ok(privacyPage.includes('Cookies — see Section 5 below'));
    assert.ok(!privacyPage.includes('Cookies — see Section 7 below'));
  });

  await test('SQL-MIGRATION-AND-VERIFY-STRUCTURAL', 'Migration preserves historical records, locks down scan_events, creates owner_scan_alerts; verify SQL is SELECT-only with 6 columns & ACL grantee=0', () => {
    const migSql = fs.readFileSync(path.join(ROOT, 'supabase/migration_scan_location_consent.sql'), 'utf8');
    const verifySql = fs.readFileSync(path.join(ROOT, 'supabase/verify_scan_location_consent_readonly.sql'), 'utf8');

    // Migration checks
    assert.ok(!migSql.includes('```'));
    assert.ok(migSql.includes('CREATE TABLE IF NOT EXISTS public.owner_scan_alerts'));
    assert.ok(migSql.includes('owner_scan_alerts_consented_coords_check'));
    assert.ok(migSql.includes('CREATE OR REPLACE FUNCTION public.sync_owner_scan_alert()'));
    assert.ok(migSql.includes('CREATE OR REPLACE FUNCTION public.mark_owner_scans_read(p_scan_ids uuid[])'));
    assert.ok(migSql.includes('REVOKE ALL (is_read) ON TABLE public.scan_events FROM PUBLIC, anon, authenticated;'));
    assert.ok(migSql.includes('REVOKE ALL ON TABLE public.scan_events FROM PUBLIC, anon, authenticated;'));
    assert.ok(migSql.includes('ALTER PUBLICATION supabase_realtime DROP TABLE public.scan_events;'));
    assert.ok(migSql.includes('ALTER PUBLICATION supabase_realtime ADD TABLE public.owner_scan_alerts;'));
    // Must NEVER delete from or bulk-update historical coordinates in scan_events
    assert.ok(!/\bDELETE\s+FROM\s+public\.scan_events\b/i.test(migSql));
    assert.ok(!/\bUPDATE\s+public\.scan_events\s+SET\s+(?:latitude|longitude|location_consent_status)\b/i.test(migSql));

    // Read-only verify checks
    assert.ok(!verifySql.includes('```'));
    const stripped = verifySql.replace(/--[^\n]*/g, '').replace(/'[^']*'/g, '');
    assert.equal(
      stripped.match(/\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|GRANT|REVOKE|TRUNCATE|COPY)\b/i),
      null,
      'Verification script must be strictly SELECT-only'
    );
    assert.ok(!/has_(?:table|column|function)_privilege\(\s*'public'/i.test(verifySql), 'Never pass public to has_*_privilege()');
    assert.ok(!verifySql.includes("'{}'::aclitem[]"), 'Must never pass 0-dimensional empty aclitem[] literal to aclexplode()');
    assert.ok(verifySql.includes("aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner)))"));
    assert.ok(verifySql.includes('aclexplode(a.attacl)'));
    assert.ok(verifySql.includes("aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner)))"));
    assert.ok(verifySql.includes('a.attacl IS NOT NULL AND cardinality(a.attacl) > 0'));
    assert.ok(verifySql.includes("cardinality(COALESCE(c.relacl, acldefault('r', c.relowner))) > 0"));
    assert.ok(verifySql.includes("cardinality(COALESCE(p.proacl, acldefault('f', p.proowner))) > 0"));
    assert.ok(verifySql.includes("has_column_privilege('authenticated', 'public.scan_events', a.attname, 'UPDATE')"));
    assert.ok(verifySql.includes('grantee = 0::oid'));

    // Verify all 14 UNION ALL branches inside WITH checks AS (...) have exactly 6 top-level expressions
    const cteMatch = verifySql.match(/WITH checks AS \(([\s\S]*?)\)\s*SELECT\s+check_group/i);
    assert.ok(cteMatch);
    const branches = cteMatch[1].split(/\bUNION\s+ALL\b/i);
    assert.equal(branches.length, 14, `Expected 14 UNION ALL branches, got ${branches.length}`);
    for (let i = 0; i < branches.length; i++) {
      const cleanedBranch = branches[i].replace(/--[^\n]*/g, '').trim();
      const selectIdx = cleanedBranch.search(/\bSELECT\b/i);
      assert.ok(selectIdx >= 0, `Branch ${i + 1} missing SELECT`);
      const exprText = cleanedBranch.slice(selectIdx + 6);
      let depth = 0;
      let inStr = false;
      let commas = 0;
      for (let j = 0; j < exprText.length; j++) {
        const ch = exprText[j];
        if (ch === "'" && exprText[j - 1] !== '\\') inStr = !inStr;
        else if (!inStr) {
          if (ch === '(') depth++;
          else if (ch === ')') depth--;
          else if (ch === ',' && depth === 0) commas++;
        }
      }
      assert.equal(commas + 1, 6, `Branch ${i + 1} expected 6 columns, found ${commas + 1}`);
    }
  });

  console.log('\n══════════════════════════════════════════════════════════════');
  console.log(` Results: ${passed} passed, ${failed} failed`);
  console.log('══════════════════════════════════════════════════════════════\n');

  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal suite error:', err);
  process.exit(1);
});
