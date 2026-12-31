import { createServerClient } from '@supabase/ssr';
import { NextResponse } from 'next/server';
import { sanitizeAuthRedirect, buildSafeRedirectUrl } from '@/lib/auth-redirect';

/**
 * Creates a redirect response while copying all refreshed Supabase auth cookies
 * (preserving attributes like httpOnly, secure, sameSite, path, and maxAge)
 * from `sourceResponse` so token rotations are never dropped on redirects.
 */
function redirectWithCookies(targetUrl, sourceResponse) {
  const redirectResponse = NextResponse.redirect(targetUrl);
  const cookiesToCopy = sourceResponse?.cookies?.getAll?.() || [];
  for (const cookie of cookiesToCopy) {
    redirectResponse.cookies.set(cookie);
  }
  return redirectResponse;
}

export async function middleware(request) {
  let supabaseResponse = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          );
          supabaseResponse = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          );
        },
      },
    }
  );

  // Refresh session — IMPORTANT: do not remove
  const { data: { user } } = await supabase.auth.getUser();

  // Protected routes: redirect to login if not authenticated
  const isDashboard = request.nextUrl.pathname.startsWith('/dashboard');
  const isAdmin = request.nextUrl.pathname.startsWith('/admin');

  if ((isDashboard || isAdmin) && !user) {
    const loginUrl = new URL('/login', request.url);
    const requestedDestination = sanitizeAuthRedirect(
      `${request.nextUrl.pathname}${request.nextUrl.search}`,
      '/dashboard'
    );
    loginUrl.searchParams.set('redirect', requestedDestination);
    return redirectWithCookies(loginUrl, supabaseResponse);
  }

  // Admin access validation
  if (isAdmin && user) {
    const { data: profile } = await supabase
      .from('profiles')
      .select('role')
      .eq('id', user.id)
      .maybeSingle();

    if (!profile || !['admin', 'support'].includes(profile.role)) {
      // Redirect unauthorized users to the regular dashboard while preserving refreshed cookies
      return redirectWithCookies(new URL('/dashboard', request.url), supabaseResponse);
    }
  }

  // Redirect logged-in users away from login page (preserving validated destination & refreshed cookies)
  if (request.nextUrl.pathname === '/login' && user) {
    const rawTarget =
      request.nextUrl.searchParams.get('next') ||
      request.nextUrl.searchParams.get('redirect') ||
      request.nextUrl.searchParams.get('redirectTo');
    return redirectWithCookies(
      buildSafeRedirectUrl(rawTarget, request.url, '/dashboard'),
      supabaseResponse
    );
  }

  return supabaseResponse;
}

export const config = {
  matcher: ['/dashboard/:path*', '/admin/:path*', '/login'],
};
