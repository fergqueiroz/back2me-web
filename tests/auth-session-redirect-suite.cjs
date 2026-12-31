/**
 * Targeted Authentication Session, Cookie Preservation & Safe Redirect Suite
 * Strictly offline (mocked Supabase clients + real Next.js NextRequest/NextResponse).
 * Zero production side effects.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const swc = require('next/dist/build/swc');
const nextServer = require('next/server');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     ${err.stack || err.message}`);
  }
}

async function loadEsm(relPath, customRequire, envOverrides = {}) {
  const fullPath = path.join(ROOT, relPath);
  const src = fs.readFileSync(fullPath, 'utf8');
  const transformed = await swc.transform(src, {
    filename: fullPath,
    module: { type: 'commonjs' },
    jsc: { parser: { syntax: 'ecmascript', jsx: true }, target: 'es2022' },
  });

  const savedEnv = {};
  for (const [k, v] of Object.entries(envOverrides)) {
    savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  const mod = { exports: {} };
  const fn = new vm.Script(
    `(function(require, module, exports, __filename, __dirname) {\n${transformed.code}\n})`,
    { filename: fullPath }
  ).runInThisContext();

  try {
    fn(customRequire, mod, mod.exports, fullPath, path.dirname(fullPath));
    return mod.exports;
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function getSetCookieHeaders(response) {
  if (typeof response.headers.getSetCookie === 'function') {
    return response.headers.getSetCookie();
  }
  const single = response.headers.get('set-cookie');
  return single ? [single] : [];
}

async function main() {
  console.log('\n🔐 Targeted Authentication Session & Redirect Suite\n');
  await swc.loadBindings();

  const authRedirectMod = await loadEsm('src/lib/auth-redirect.js', (id) => require(id));

  // Helper to load middleware with controlled @supabase/ssr behavior
  async function loadMiddleware({ user = null, profileRole = null, refreshedCookies = [] }) {
    let queriedProfiles = false;
    const supabaseSsrMock = {
      createServerClient(_url, _key, { cookies }) {
        return {
          auth: {
            async getUser() {
              if (refreshedCookies.length > 0) {
                cookies.setAll(refreshedCookies);
              }
              return { data: { user }, error: null };
            },
          },
          from(table) {
            assert.strictEqual(table, 'profiles', 'Middleware must only query profiles');
            queriedProfiles = true;
            return {
              select() {
                return {
                  eq() {
                    return {
                      async maybeSingle() {
                        return {
                          data: profileRole ? { role: profileRole } : null,
                          error: null,
                        };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      },
    };

    const mod = await loadEsm(
      'src/middleware.js',
      (id) => {
        if (id === '@supabase/ssr') return supabaseSsrMock;
        if (id === 'next/server') return nextServer;
        if (id === '@/lib/auth-redirect') return authRedirectMod;
        return require(id);
      },
      {
        NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
        NEXT_PUBLIC_SUPABASE_ANON_KEY: 'synthetic-anon-key',
      }
    );

    return { middleware: mod.middleware, wasProfilesQueried: () => queriedProfiles };
  }

  // Helper to load /auth/callback route with controlled mocks
  async function loadAuthCallback({
    requestCookies = {},
    cookieStoreSetThrows = false,
    exchangeResult = { data: { user: null }, error: new Error('Invalid code') },
    verifyOtpResult = { data: { user: null }, error: new Error('Invalid otp') },
    sessionCookiesToSet = [],
    adminUpdateThrows = false,
  }) {
    const calls = {
      exchangeCode: null,
      verifyOtp: null,
      userScopedFrom: [],
      adminUpdates: [],
    };

    const cookieEntries = Object.entries(requestCookies).map(([name, value]) => ({ name, value }));
    const cookieStoreMock = {
      getAll: () => cookieEntries,
      get: (name) => {
        const found = cookieEntries.find((c) => c.name === name);
        return found ? { name: found.name, value: found.value } : undefined;
      },
      set: () => {
        if (cookieStoreSetThrows) {
          throw new Error('Read-only cookieStore in route handler');
        }
      },
    };

    const supabaseSsrMock = {
      createServerClient(_url, _key, { cookies }) {
        return {
          auth: {
            async exchangeCodeForSession(code) {
              calls.exchangeCode = code;
              if (!exchangeResult.error && sessionCookiesToSet.length > 0) {
                cookies.setAll(sessionCookiesToSet);
              }
              return exchangeResult;
            },
            async verifyOtp(params) {
              calls.verifyOtp = params;
              if (!verifyOtpResult.error && sessionCookiesToSet.length > 0) {
                cookies.setAll(sessionCookiesToSet);
              }
              return verifyOtpResult;
            },
          },
          from(table) {
            calls.userScopedFrom.push(table);
            throw new Error(`Unexpected user-scoped DB access to ${table}`);
          },
        };
      },
    };

    const supabaseServerMock = {
      createAdminClient() {
        return {
          from(table) {
            return {
              update(payload) {
                return {
                  eq(col, val) {
                    return {
                      async is(isCol, isVal) {
                        if (adminUpdateThrows) {
                          throw new Error('Simulated admin DB error');
                        }
                        calls.adminUpdates.push({ table, payload, col, val, isCol, isVal });
                        return { data: null, error: null };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      },
    };

    const mod = await loadEsm(
      'src/app/auth/callback/route.js',
      (id) => {
        if (id === '@supabase/ssr') return supabaseSsrMock;
        if (id === '@/lib/supabase/server') return supabaseServerMock;
        if (id === 'next/server') return nextServer;
        if (id === 'next/headers') return { cookies: async () => cookieStoreMock };
        if (id === '@/lib/auth-redirect') return authRedirectMod;
        return require(id);
      },
      {
        NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
        NEXT_PUBLIC_SUPABASE_ANON_KEY: 'synthetic-anon-key',
      }
    );

    return { GET: mod.GET, calls };
  }

  // =========================================================================
  // 1. Middleware Cookie Preservation & Redirect Behavior
  // =========================================================================
  console.log('1) Middleware Cookie Preservation & Redirects (Real NextResponse)');

  const rotatedCookies = [
    {
      name: 'sb-test-auth-token.0',
      value: 'rotated-access-token-chunk-0',
      options: {
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        maxAge: 3600,
      },
    },
    {
      name: 'sb-test-auth-token.1',
      value: 'rotated-refresh-token-chunk-1',
      options: {
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        maxAge: 3600,
      },
    },
  ];

  await runTest('Unauthenticated /dashboard request redirects to /login with safe redirect param and preserves cleared cookies', async () => {
    const clearedCookies = [
      {
        name: 'sb-test-auth-token',
        value: '',
        options: { path: '/', maxAge: 0, httpOnly: true, secure: true, sameSite: 'lax' },
      },
    ];
    const { middleware } = await loadMiddleware({ user: null, refreshedCookies: clearedCookies });
    const req = new nextServer.NextRequest('https://www.back2meglobal.com/dashboard/alerts?tab=unread');
    const res = await middleware(req);

    assert.strictEqual(res.status, 307);
    assert.strictEqual(
      res.headers.get('location'),
      'https://www.back2meglobal.com/login?redirect=%2Fdashboard%2Falerts%3Ftab%3Dunread'
    );
    const setCookies = getSetCookieHeaders(res);
    assert.strictEqual(setCookies.length, 1);
    assert(setCookies[0].includes('sb-test-auth-token='), 'Must preserve cleared cookie header');
    assert(setCookies[0].includes('Max-Age=0'), 'Must preserve Max-Age=0 attribute');
    assert(setCookies[0].includes('HttpOnly'), 'Must preserve HttpOnly attribute');
  });

  await runTest('Authenticated user hitting /login?redirect=/dashboard/tags redirects AND preserves rotated auth cookies', async () => {
    const { middleware } = await loadMiddleware({
      user: { id: 'user-customer-1' },
      refreshedCookies: rotatedCookies,
    });
    const req = new nextServer.NextRequest('https://www.back2meglobal.com/login?redirect=%2Fdashboard%2Ftags');
    const res = await middleware(req);

    assert.strictEqual(res.status, 307);
    assert.strictEqual(res.headers.get('location'), 'https://www.back2meglobal.com/dashboard/tags');
    const setCookies = getSetCookieHeaders(res);
    assert.strictEqual(setCookies.length, 2, 'Both rotated auth cookies must survive redirect');
    assert(setCookies[0].includes('sb-test-auth-token.0=rotated-access-token-chunk-0'));
    assert(setCookies[0].includes('HttpOnly'));
    assert(setCookies[0].includes('Secure'));
    assert(setCookies[0].includes('SameSite=lax'));
    assert(setCookies[0].includes('Max-Age=3600'));
    assert(setCookies[1].includes('sb-test-auth-token.1=rotated-refresh-token-chunk-1'));
  });

  await runTest('Authenticated non-admin hitting /admin/orders redirects to /dashboard AND preserves rotated cookies', async () => {
    const { middleware, wasProfilesQueried } = await loadMiddleware({
      user: { id: 'user-customer-2' },
      profileRole: 'customer',
      refreshedCookies: rotatedCookies,
    });
    const req = new nextServer.NextRequest('https://www.back2meglobal.com/admin/orders');
    const res = await middleware(req);

    assert.strictEqual(wasProfilesQueried(), true);
    assert.strictEqual(res.status, 307);
    assert.strictEqual(res.headers.get('location'), 'https://www.back2meglobal.com/dashboard');
    const setCookies = getSetCookieHeaders(res);
    assert.strictEqual(setCookies.length, 2);
    assert(setCookies[0].includes('rotated-access-token-chunk-0'));
    assert(setCookies[1].includes('rotated-refresh-token-chunk-1'));
  });

  await runTest('Authenticated admin hitting /admin/orders passes through AND preserves rotated cookies', async () => {
    const { middleware, wasProfilesQueried } = await loadMiddleware({
      user: { id: 'user-admin-1' },
      profileRole: 'admin',
      refreshedCookies: rotatedCookies,
    });
    const req = new nextServer.NextRequest('https://www.back2meglobal.com/admin/orders');
    const res = await middleware(req);

    assert.strictEqual(wasProfilesQueried(), true);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get('location'), null);
    const setCookies = getSetCookieHeaders(res);
    assert.strictEqual(setCookies.length, 2);
    assert(setCookies[0].includes('rotated-access-token-chunk-0'));
  });

  await runTest('Authenticated support user hitting /admin/orders passes through', async () => {
    const { middleware } = await loadMiddleware({
      user: { id: 'user-support-1' },
      profileRole: 'support',
      refreshedCookies: rotatedCookies,
    });
    const req = new nextServer.NextRequest('https://www.back2meglobal.com/admin/orders');
    const res = await middleware(req);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get('location'), null);
  });

  await runTest('Open-redirect attempts on /login while authenticated fall back to /dashboard with cookies intact', async () => {
    const badTargets = [
      'https://evil.example/steal',
      '//evil.example/steal',
      '/login',
      '/auth/callback',
      'javascript:alert(1)',
    ];

    for (const target of badTargets) {
      const { middleware } = await loadMiddleware({
        user: { id: 'user-customer-3' },
        refreshedCookies: rotatedCookies,
      });
      const req = new nextServer.NextRequest(
        `https://www.back2meglobal.com/login?next=${encodeURIComponent(target)}`
      );
      const res = await middleware(req);
      assert.strictEqual(res.status, 307, `Expected redirect for target=${target}`);
      assert.strictEqual(
        res.headers.get('location'),
        'https://www.back2meglobal.com/dashboard',
        `Malicious target ${target} must sanitize to /dashboard`
      );
      assert.strictEqual(getSetCookieHeaders(res).length, 2);
    }
  });

  // =========================================================================
  // 2. Auth Callback Route (PKCE, Magic Link OTP, Cookie Binding, Server-Side Marketing)
  // =========================================================================
  console.log('\n2) Auth Callback Route (/auth/callback)');

  const validSessionUuid = '11111111-2222-4333-8444-555555555555';

  await runTest('Valid PKCE code attaches session Set-Cookie headers directly onto redirect response even if cookieStore.set throws', async () => {
    const { GET, calls } = await loadAuthCallback({
      requestCookies: { b2m_session: validSessionUuid },
      cookieStoreSetThrows: true,
      exchangeResult: { data: { user: { id: 'auth-user-1' } }, error: null },
      sessionCookiesToSet: rotatedCookies,
    });

    const req = new nextServer.NextRequest(
      'https://www.back2meglobal.com/auth/callback?code=pkce_code_abc&redirect=%2Fdashboard%2Fchat%3Fsession%3D42'
    );
    const res = await GET(req);

    assert.strictEqual(calls.exchangeCode, 'pkce_code_abc');
    assert.strictEqual(res.status, 307);
    assert.strictEqual(
      res.headers.get('location'),
      'https://www.back2meglobal.com/dashboard/chat?session=42'
    );

    const setCookies = getSetCookieHeaders(res);
    assert.strictEqual(setCookies.length, 2, 'Session cookies must be bound directly to redirectResponse');
    assert(setCookies[0].includes('rotated-access-token-chunk-0'));
    assert(setCookies[0].includes('HttpOnly'));

    // Marketing conversion uses server-side admin client ONLY, never user-scoped client
    assert.strictEqual(calls.userScopedFrom.length, 0, 'Must never update marketing_sessions via user-scoped client');
    assert.strictEqual(calls.adminUpdates.length, 1);
    assert.deepStrictEqual(calls.adminUpdates[0], {
      table: 'marketing_sessions',
      payload: { converted_user_id: 'auth-user-1' },
      col: 'session_token',
      val: validSessionUuid,
      isCol: 'converted_user_id',
      isVal: null,
    });
  });

  await runTest('Valid Magic Link / Recovery token_hash+type verifies OTP and attaches session cookies to redirect', async () => {
    const { GET, calls } = await loadAuthCallback({
      verifyOtpResult: { data: { user: { id: 'auth-user-2' } }, error: null },
      sessionCookiesToSet: rotatedCookies,
    });

    const req = new nextServer.NextRequest(
      'https://www.back2meglobal.com/auth/callback?token_hash=hash_xyz&type=recovery&redirect=%2Fupdate-password'
    );
    const res = await GET(req);

    assert.deepStrictEqual(calls.verifyOtp, { token_hash: 'hash_xyz', type: 'recovery' });
    assert.strictEqual(res.status, 307);
    assert.strictEqual(res.headers.get('location'), 'https://www.back2meglobal.com/update-password');
    assert.strictEqual(getSetCookieHeaders(res).length, 2);
  });

  await runTest('Unsupported OTP type is rejected without calling verifyOtp', async () => {
    const { GET, calls } = await loadAuthCallback({
      verifyOtpResult: { data: { user: { id: 'should-not-happen' } }, error: null },
      sessionCookiesToSet: rotatedCookies,
    });

    const req = new nextServer.NextRequest(
      'https://www.back2meglobal.com/auth/callback?token_hash=hash_xyz&type=phone_change'
    );
    const res = await GET(req);

    assert.strictEqual(calls.verifyOtp, null);
    assert.strictEqual(res.status, 307);
    assert.strictEqual(res.headers.get('location'), 'https://www.back2meglobal.com/login?error=auth_failed');
  });

  await runTest('Malformed b2m_session cookie is ignored without calling admin DB update', async () => {
    const { GET, calls } = await loadAuthCallback({
      requestCookies: { b2m_session: 'not-a-valid-uuid' },
      exchangeResult: { data: { user: { id: 'auth-user-3' } }, error: null },
      sessionCookiesToSet: rotatedCookies,
    });

    const req = new nextServer.NextRequest(
      'https://www.back2meglobal.com/auth/callback?code=pkce_code_valid'
    );
    const res = await GET(req);

    assert.strictEqual(res.status, 307);
    assert.strictEqual(res.headers.get('location'), 'https://www.back2meglobal.com/dashboard');
    assert.strictEqual(calls.adminUpdates.length, 0, 'Malformed session token must not query DB');
  });

  await runTest('Marketing conversion failure is non-blocking and never breaks sign-in redirect', async () => {
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      const { GET } = await loadAuthCallback({
        requestCookies: { b2m_session: validSessionUuid },
        exchangeResult: { data: { user: { id: 'auth-user-4' } }, error: null },
        sessionCookiesToSet: rotatedCookies,
        adminUpdateThrows: true,
      });

      const req = new nextServer.NextRequest(
        'https://www.back2meglobal.com/auth/callback?code=pkce_code_ok&next=%2Fdashboard%2Ftags'
      );
      const res = await GET(req);

      assert.strictEqual(res.status, 307);
      assert.strictEqual(res.headers.get('location'), 'https://www.back2meglobal.com/dashboard/tags');
      assert.strictEqual(getSetCookieHeaders(res).length, 2);
    } finally {
      console.warn = origWarn;
    }
  });

  await runTest('Malicious redirect parameter in /auth/callback is sanitized to /dashboard with cookies intact', async () => {
    const { GET } = await loadAuthCallback({
      exchangeResult: { data: { user: { id: 'auth-user-5' } }, error: null },
      sessionCookiesToSet: rotatedCookies,
    });

    const req = new nextServer.NextRequest(
      'https://www.back2meglobal.com/auth/callback?code=pkce_code_ok&redirect=https%3A%2F%2Fevil.example%2Fphish'
    );
    const res = await GET(req);

    assert.strictEqual(res.status, 307);
    assert.strictEqual(res.headers.get('location'), 'https://www.back2meglobal.com/dashboard');
    assert.strictEqual(getSetCookieHeaders(res).length, 2);
  });

  await runTest('Failed or missing code in /auth/callback redirects safely to /login?error=auth_failed', async () => {
    const { GET, calls } = await loadAuthCallback({
      requestCookies: { b2m_session: validSessionUuid },
      exchangeResult: { data: { user: null }, error: new Error('Expired code') },
    });

    const req = new nextServer.NextRequest('https://www.back2meglobal.com/auth/callback?code=expired');
    const res = await GET(req);

    assert.strictEqual(res.status, 307);
    assert.strictEqual(res.headers.get('location'), 'https://www.back2meglobal.com/login?error=auth_failed');
    assert.strictEqual(calls.adminUpdates.length, 0);
  });

  // =========================================================================
  // 3. Client Auth Navigation & Security Contracts
  // =========================================================================
  console.log('\n3) Client Auth Navigation & Database Security Contracts');

  await runTest('src/app/login/page.js removes unauthorized marketing_sessions update and uses full navigation after password sign-in', async () => {
    const loginSrc = fs.readFileSync(path.join(ROOT, 'src/app/login/page.js'), 'utf8');
    assert(!loginSrc.includes('marketing_sessions'), 'Client login must not touch marketing_sessions');
    assert(!loginSrc.includes('router.push'), 'Login must not rely on stale soft router.push');
    assert(loginSrc.includes('useMemo(() => createClient(), [])'), 'Supabase browser client must be memoized');
    assert(loginSrc.includes('!data?.session || !data?.user'), 'Must verify established session before navigating');
    assert(loginSrc.includes('window.location.assign(safeDestination)'), 'Must perform full browser navigation on sign-in');
    assert(loginSrc.includes('signInWithPassword'), 'Password login must remain intact');
    assert(loginSrc.includes('signInWithOtp'), 'Magic Link login must remain intact');
    assert(loginSrc.includes('signUp'), 'Account sign-up must remain intact');
    assert(loginSrc.includes("authErrorParam === 'auth_failed'"), 'Must display auth_failed feedback cleanly');
  });

  await runTest('src/app/dashboard/layout.js and src/app/update-password/page.js use full navigation for session transitions', async () => {
    const dashSrc = fs.readFileSync(path.join(ROOT, 'src/app/dashboard/layout.js'), 'utf8');
    const updatePwSrc = fs.readFileSync(path.join(ROOT, 'src/app/update-password/page.js'), 'utf8');

    assert(dashSrc.includes('await supabase.auth.signOut()'), 'Dashboard logout must call signOut()');
    assert(dashSrc.includes("window.location.assign('/')"), 'Dashboard logout must use full navigation');
    assert(!dashSrc.includes('useRouter'), 'Dashboard layout must not keep unused useRouter');

    assert(updatePwSrc.includes('useMemo(() => createClient(), [])'), 'Update password must memoize client');
    assert(updatePwSrc.includes("window.location.assign('/dashboard')"), 'Update password must use full navigation');
    assert(!updatePwSrc.includes('router.push'), 'Update password must not use soft router.push');
  });

  console.log(`\n📊 Summary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal suite error:', err);
  process.exit(1);
});
