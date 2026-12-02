import { createServerClient } from '@supabase/ssr';
import { NextResponse } from 'next/server';
import { sanitizeAuthRedirect, buildSafeRedirectUrl } from '@/lib/auth-redirect';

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
          cookiesToSet.forEach(({ name, value, options }) =>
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
    return NextResponse.redirect(loginUrl);
  }

  // Admin access validation
  if (isAdmin && user) {
    const { data: profile } = await supabase
      .from('profiles')
      .select('role')
      .eq('id', user.id)
      .single();

    if (!profile || !['admin', 'support'].includes(profile.role)) {
      // Redirect unauthorized users to the regular dashboard
      return NextResponse.redirect(new URL('/dashboard', request.url));
    }
  }

  // Redirect logged-in users away from login page (preserving validated destination)
  if (request.nextUrl.pathname === '/login' && user) {
    const rawTarget =
      request.nextUrl.searchParams.get('next') ||
      request.nextUrl.searchParams.get('redirect') ||
      request.nextUrl.searchParams.get('redirectTo');
    return NextResponse.redirect(buildSafeRedirectUrl(rawTarget, request.url, '/dashboard'));
  }

  return supabaseResponse;
}

export const config = {
  matcher: ['/dashboard/:path*', '/admin/:path*', '/login'],
};
