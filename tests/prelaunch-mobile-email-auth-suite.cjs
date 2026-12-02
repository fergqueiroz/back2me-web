/**
 * Back2Me Global — Offline Pre-Launch Regression Suite
 *
 * Covers the four approved pre-launch corrections (strictly offline, zero network / zero DB):
 *   1. Safe post-authentication redirect preservation & open-redirect protection.
 *   2. Owner notification email templates (removal of misleading UTC date lines; preservation of commercial emails).
 *   3. Mobile Owner Inbox responsive architecture, Back navigation, and one-shot URL session handling.
 *   4. Minimal mobile compatibility across global viewport, dashboard layout, Scan Alerts, ChatWindow, and Login.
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

function readSource(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

async function main() {
  console.log('\n══════════════════════════════════════════════════════════════');
  console.log(' Back2Me Global — Pre-Launch Mobile, Email & Auth Redirects');
  console.log(' (Unit + Static Contract — Zero Network / Zero DB)');
  console.log('══════════════════════════════════════════════════════════════\n');

  const authRedirect = await import(pathToFileURL(path.join(ROOT, 'src/lib/auth-redirect.js')).href);
  const emailTemplates = await import(pathToFileURL(path.join(ROOT, 'src/lib/email-templates.js')).href);

  // ── 1. Safe Authentication Redirects ──────────────────────────────────────
  console.log('── 1. Safe Authentication Redirects ──');

  await test('AUTH-REDIRECT-VALID', 'sanitizeAuthRedirect preserves valid internal paths and query parameters', () => {
    const validTargets = [
      '/dashboard',
      '/dashboard/alerts',
      '/dashboard/chat',
      '/dashboard/chat?session=282fe967-6763-4d66-8445-82b37e4e3bb1',
      '/checkout?plan=plus&billing=annual',
      '/dashboard/tags/activate?code=B2M-DEV-0001',
      '/admin/inquiries?status=open',
      '/update-password',
      '/dashboard/alerts#latest',
    ];

    for (const target of validTargets) {
      assert.equal(
        authRedirect.sanitizeAuthRedirect(target, '/dashboard'),
        target,
        `Expected valid internal path to be preserved: ${target}`
      );
    }
  });

  await test('AUTH-REDIRECT-REJECT', 'sanitizeAuthRedirect blocks external URLs, protocol-relative, backslash, encoded bypasses, control chars, and auth loops', () => {
    const maliciousOrLoopTargets = [
      null,
      undefined,
      '',
      '   ',
      'https://evil.com/dashboard',
      'http://evil.com/phish',
      '//evil.com/dashboard',
      '///evil.com',
      '/\\evil.com',
      '\\\\evil.com',
      '/%2fevil.com',
      '/%2Fevil.com',
      '/%5cevil.com',
      '/dashboard/%5c..%5cevil.com',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      '/dashboard\r\nSet-Cookie: a=1',
      '/dashboard\nLocation: https://evil.com',
      'dashboard/alerts',
      'http:evil.com',
      '/login',
      '/login/',
      '/login?redirect=/dashboard/alerts',
      '/auth/callback',
      '/auth/callback?code=abc123',
      '/' + 'a'.repeat(2100),
    ];

    for (const bad of maliciousOrLoopTargets) {
      assert.equal(
        authRedirect.sanitizeAuthRedirect(bad, '/dashboard'),
        '/dashboard',
        `Expected unsafe/loop target to fall back to /dashboard: ${JSON.stringify(bad)}`
      );
    }
  });

  await test('AUTH-REDIRECT-ORIGIN', 'buildSafeRedirectUrl enforces exact same-origin URL resolution', () => {
    const reqUrl = 'https://back2me-web-staging.vercel.app/auth/callback?code=test';

    const ok = authRedirect.buildSafeRedirectUrl(
      '/dashboard/chat?session=282fe967-6763-4d66-8445-82b37e4e3bb1',
      reqUrl
    );
    assert.equal(
      ok.toString(),
      'https://back2me-web-staging.vercel.app/dashboard/chat?session=282fe967-6763-4d66-8445-82b37e4e3bb1'
    );

    const blocked = authRedirect.buildSafeRedirectUrl('https://evil.example/steal', reqUrl);
    assert.equal(blocked.toString(), 'https://back2me-web-staging.vercel.app/dashboard');
    assert.equal(blocked.origin, 'https://back2me-web-staging.vercel.app');
  });

  await test('AUTH-REDIRECT-WIRING', 'Middleware, Login page, and Auth Callback preserve full path+query and share sanitizeAuthRedirect/buildSafeRedirectUrl', () => {
    const middlewareSrc = readSource('src/middleware.js');
    const loginSrc = readSource('src/app/login/page.js');
    const callbackSrc = readSource('src/app/auth/callback/route.js');

    // Middleware
    assert.ok(middlewareSrc.includes("from '@/lib/auth-redirect'"), 'middleware must import shared auth-redirect helper');
    assert.ok(
      middlewareSrc.includes('request.nextUrl.pathname') && middlewareSrc.includes('request.nextUrl.search'),
      'middleware must preserve pathname + search when redirecting unauthenticated users'
    );
    assert.ok(
      middlewareSrc.includes("searchParams.get('next')") &&
        middlewareSrc.includes("searchParams.get('redirect')") &&
        middlewareSrc.includes("searchParams.get('redirectTo')"),
      'middleware must support next, redirect, and redirectTo when already logged in on /login'
    );
    assert.ok(middlewareSrc.includes('buildSafeRedirectUrl'), 'middleware must use buildSafeRedirectUrl');
    assert.ok(middlewareSrc.includes("pathname.startsWith('/admin')"), 'middleware must preserve admin role protection');

    // Login page
    assert.ok(loginSrc.includes("from '@/lib/auth-redirect'"), 'login page must import sanitizeAuthRedirect');
    assert.ok(
      loginSrc.includes("searchParams.get('next')") &&
        loginSrc.includes("searchParams.get('redirect')") &&
        loginSrc.includes("searchParams.get('redirectTo')"),
      'login page must support next, redirect, and redirectTo'
    );
    assert.ok(
      loginSrc.includes('/auth/callback?redirect=${encodeURIComponent(nextUrl)}') &&
        loginSrc.includes('emailRedirectTo: callbackUrl'),
      'login page must forward redirect destination to /auth/callback for magic link and signup'
    );

    // Auth callback
    assert.ok(callbackSrc.includes("from '@/lib/auth-redirect'"), 'auth callback must import buildSafeRedirectUrl');
    assert.ok(
      callbackSrc.includes("searchParams.get('redirect')") &&
        callbackSrc.includes("searchParams.get('next')") &&
        callbackSrc.includes("searchParams.get('redirectTo')"),
      'auth callback must support redirect, next, and redirectTo'
    );
    assert.ok(
      callbackSrc.includes("buildSafeRedirectUrl(rawRedirect, request.url, '/dashboard')"),
      'auth callback must validate final same-origin URL via buildSafeRedirectUrl'
    );
  });

  // ── 2. Owner Notification Email Dates ─────────────────────────────────────
  console.log('\n── 2. Owner Notification Email Templates ──');

  await test('OWNER-EMAIL-NO-UTC-DATE', 'Owner scan and new-message alert emails omit misleading UTC Detected/Received date lines', () => {
    // Dec 1, 2026 9:25 PM EST = Dec 2, 2026 02:25:00 UTC (the exact scenario that showed the wrong day)
    const lateEveningEstInUtc = '2026-12-02T02:25:00.000Z';
    const sessionId = '282fe967-6763-4d66-8445-82b37e4e3bb1';

    const scanEmail = emailTemplates.buildOwnerScanAlertEmail(
      { tagType: 'wristband', scannedAt: lateEveningEstInUtc },
      { appUrl: 'https://back2me-web-staging.vercel.app' }
    );
    assert.equal(scanEmail.subject, 'Your Back2Me tag has been scanned!');
    assert.ok(scanEmail.html.includes('https://back2me-web-staging.vercel.app/dashboard/alerts'));
    assert.ok(scanEmail.text.includes('https://back2me-web-staging.vercel.app/dashboard/alerts'));
    for (const forbidden of ['Detected:', 'December 2, 2026', 'Dec 2', 'UTC']) {
      assert.ok(!scanEmail.html.includes(forbidden), `Scan alert HTML must not contain "${forbidden}"`);
      assert.ok(!scanEmail.text.includes(forbidden), `Scan alert text must not contain "${forbidden}"`);
    }

    const msgEmail = emailTemplates.buildOwnerNewMessageAlertEmail(
      { tagType: 'wristband', sessionId, messageType: 'text', sentAt: lateEveningEstInUtc },
      { appUrl: 'https://back2me-web-staging.vercel.app' }
    );
    assert.equal(msgEmail.subject, 'Someone is trying to reach you!');
    assert.ok(msgEmail.html.includes(`https://back2me-web-staging.vercel.app/dashboard/chat?session=${sessionId}`));
    assert.ok(msgEmail.text.includes(`https://back2me-web-staging.vercel.app/dashboard/chat?session=${sessionId}`));
    for (const forbidden of ['Received:', 'December 2, 2026', 'Dec 2', 'UTC']) {
      assert.ok(!msgEmail.html.includes(forbidden), `Message alert HTML must not contain "${forbidden}"`);
      assert.ok(!msgEmail.text.includes(forbidden), `Message alert text must not contain "${forbidden}"`);
    }
  });

  await test('COMMERCIAL-EMAILS-PRESERVED', 'Commercial email templates remain untouched and continue formatting order dates cleanly', () => {
    const orderEmail = emailTemplates.buildCustomerOrderConfirmationEmail(
      {
        id: 'order_12345678',
        customer_name: 'Jane Doe',
        customer_email: 'jane@example.com',
        amount_total: 2999,
        currency: 'usd',
        created_at: '2026-12-01T15:00:00.000Z',
        plan_type: 'plus',
        items: [{ name: 'Back2Me Wristband', quantity: 1 }],
      },
      { appUrl: 'https://www.back2meglobal.com' }
    );
    assert.ok(orderEmail.subject && orderEmail.html.includes('December 1, 2026'), 'Commercial order confirmation email should remain unchanged');
  });

  // ── 3. Mobile Owner Inbox & Thread Switching Fix ──────────────────────────
  console.log('\n── 3. Mobile Owner Inbox & Unintended Thread Switching Fix ──');

  await test('INBOX-RESPONSIVE-CONTRACT', 'Owner Inbox uses single-pane mobile layout, Back button, one-shot ?session= handling, and preserves desktop 2-column split', () => {
    const chatPageSrc = readSource('src/app/dashboard/chat/page.js');
    const dashLayoutSrc = readSource('src/app/dashboard/layout.js');
    const dashCss = readSource('src/app/dashboard/dashboard.css');

    // One-shot URL session handling + cleanup on Back/switch
    assert.ok(chatPageSrc.includes('appliedUrlSessionRef'), 'Inbox must track one-shot URL session application');
    assert.ok(chatPageSrc.includes('clearSessionQueryParam'), 'Inbox must clear ?session= when switching or navigating back');
    assert.ok(chatPageSrc.includes('handleBackToList'), 'Inbox must provide a Back-to-list handler');
    assert.ok(chatPageSrc.includes('registerActiveThread(null)'), 'Returning to list must unregister active thread for unread tracking');
    assert.ok(chatPageSrc.includes('has-active-thread'), 'Inbox split container must toggle has-active-thread class');
    assert.ok(chatPageSrc.includes('onBack={handleBackToList}'), 'Inbox must pass onBack to ChatWindow');

    // Dashboard layout modifier for Inbox route
    assert.ok(dashLayoutSrc.includes('dash-content-inbox'), 'Dashboard layout must apply dash-content-inbox on /dashboard/chat');

    // CSS desktop two-column preservation + mobile single-pane switch
    assert.ok(dashCss.includes('.dash-inbox-list') && dashCss.includes('width: 350px'), 'Desktop 350px conversation list width must be preserved');
    assert.ok(dashCss.includes('.dash-inbox-split.has-active-thread .dash-inbox-list'), 'Mobile must hide conversation list when a thread is active');
    assert.ok(dashCss.includes('.dash-inbox-split.has-active-thread .dash-inbox-thread'), 'Mobile must display active thread at full width');
    assert.ok(dashCss.includes('100dvh'), 'Mobile Inbox should use 100dvh for iOS Safari viewport compatibility');
  });

  await test('CHATWINDOW-MOBILE-CONTRACT', 'ChatWindow provides mobile Back arrow, 16px input, safe-area inset, overflow-wrap, and preserves photo/camera/location controls', () => {
    const chatWinSrc = readSource('src/app/components/chat/ChatWindow.js');
    const chatWinCss = readSource('src/app/components/chat/ChatWindow.css');

    assert.ok(chatWinSrc.includes("import './ChatWindow.css'"), 'ChatWindow must import its shared responsive stylesheet');
    assert.ok(chatWinSrc.includes('onBack') && chatWinSrc.includes('b2m-chat-back-btn'), 'ChatWindow must render conditional mobile Back button');
    assert.ok(chatWinSrc.includes('aria-label="Back to conversations"'), 'Mobile Back button must have accessible aria-label');
    assert.ok(chatWinSrc.includes('window.visualViewport'), 'ChatWindow must listen to visualViewport resize for iOS keyboard handling');
    assert.ok(chatWinSrc.includes('handlePhotoUpload') && chatWinSrc.includes('handleSendLocation'), 'Photo and manual location controls must remain intact');
    assert.ok(chatWinSrc.includes('onFinderMessagesRendered'), 'Read watermark reporting callback must remain intact');

    assert.ok(chatWinCss.includes('font-size: 16px'), 'Chat composer input must be >= 16px to prevent iOS Safari zoom');
    assert.ok(chatWinCss.includes('env(safe-area-inset-bottom'), 'Chat composer must respect iOS home-indicator safe area');
    assert.ok(chatWinCss.includes('overflow-wrap: anywhere'), 'Message bubbles must wrap long unbroken strings without horizontal overflow');
    assert.ok(chatWinCss.includes('.b2m-chat-back-btn') && chatWinCss.includes('display: none'), 'Back button must stay hidden on desktop');
    assert.ok(chatWinCss.includes('@media (max-width: 768px)') && chatWinCss.includes('@media (max-width: 360px)'), 'ChatWindow CSS must include mobile and 320px compact breakpoints');
  });

  // ── 4. Minimal Mobile Compatibility Corrections ───────────────────────────
  console.log('\n── 4. Minimal Mobile Compatibility Corrections ──');

  await test('VIEWPORT-A11Y', 'Root layout exports Next.js viewport with viewportFit cover without disabling zoom', () => {
    const rootLayoutSrc = readSource('src/app/layout.js');
    assert.ok(rootLayoutSrc.includes('export const viewport'), 'Root layout must export viewport');
    assert.ok(rootLayoutSrc.includes('width: "device-width"'), 'viewport must set device-width');
    assert.ok(rootLayoutSrc.includes('viewportFit: "cover"'), 'viewport must enable viewportFit cover for safe areas');
    assert.ok(!rootLayoutSrc.includes('maximumScale') && !rootLayoutSrc.includes('userScalable'), 'viewport must NOT disable pinch-to-zoom accessibility');
  });

  await test('MOBILE-DASHBOARD-ALERTS-LOGIN', 'Dashboard shell, Scan Alerts, and Login include mobile overflow, scroll, and 16px input safeguards', () => {
    const dashCss = readSource('src/app/dashboard/dashboard.css');
    const alertsSrc = readSource('src/app/dashboard/alerts/page.js');
    const loginSrc = readSource('src/app/login/page.js');

    assert.ok(dashCss.includes('.dash-main') && dashCss.includes('min-width: 0'), '.dash-main must guard against flex horizontal overflow');
    assert.ok(dashCss.includes('.dash-nav') && dashCss.includes('overflow-y: auto'), '.dash-nav must scroll vertically on short mobile viewports');
    assert.ok(dashCss.includes('.dash-alert-card') && dashCss.includes('.dash-alert-actions'), 'Scan Alerts cards must use responsive CSS classes');

    assert.ok(alertsSrc.includes('dash-alert-card') && alertsSrc.includes('dash-alert-actions'), 'alerts/page.js must apply responsive alert classes');
    assert.ok(alertsSrc.includes('getScanLocationPresentation') && alertsSrc.includes('View on Map'), 'Scan Alerts consent status helper and View on Map must be preserved');

    assert.ok(loginSrc.includes("fontSize: '16px'"), 'Login inputs must use 16px font size to avoid iOS Safari auto-zoom');
    assert.ok(loginSrc.includes("minHeight: '100dvh'"), 'Login page should use 100dvh for mobile Safari');
    assert.ok(loginSrc.includes('clamp('), 'Login card padding should adapt smoothly on narrow mobile screens');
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
