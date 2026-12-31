import { createServerClient } from '@supabase/ssr';
import { createAdminClient } from '@/lib/supabase/server';
import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { buildSafeRedirectUrl } from '@/lib/auth-redirect';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_OTP_TYPES = new Set([
  'magiclink',
  'signup',
  'recovery',
  'email',
  'invite',
  'email_change',
]);

async function linkMarketingConversionServerSide(sessionToken, userId) {
  if (!sessionToken || !UUID_REGEX.test(sessionToken) || !userId) return;
  try {
    const adminSupabase = createAdminClient();
    await adminSupabase
      .from('marketing_sessions')
      .update({ converted_user_id: userId })
      .eq('session_token', sessionToken)
      .is('converted_user_id', null);
  } catch (err) {
    // Non-blocking: marketing attribution must never disrupt authentication
    console.warn('[Auth Callback] Marketing session conversion skipped:', err?.message);
  }
}

export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const code = searchParams.get('code');
  const tokenHash = searchParams.get('token_hash');
  const otpType = searchParams.get('type');
  const rawRedirect =
    searchParams.get('redirect') ||
    searchParams.get('next') ||
    searchParams.get('redirectTo');
  const safeRedirectUrl = buildSafeRedirectUrl(rawRedirect, request.url, '/dashboard');

  const cookieStore = await cookies();
  const redirectResponse = NextResponse.redirect(safeRedirectUrl);

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value, options }) => {
            try {
              cookieStore.set(name, value, options);
            } catch {
              // Ignore if cookieStore is read-only in this context
            }
            redirectResponse.cookies.set(name, value, options);
          });
        },
      },
    }
  );

  let verifiedUser = null;

  if (code) {
    const { data, error } = await supabase.auth.exchangeCodeForSession(code);
    if (!error && data?.user) {
      verifiedUser = data.user;
    }
  } else if (tokenHash && otpType && ALLOWED_OTP_TYPES.has(otpType)) {
    const { data, error } = await supabase.auth.verifyOtp({
      token_hash: tokenHash,
      type: otpType,
    });
    if (!error && data?.user) {
      verifiedUser = data.user;
    }
  }

  if (verifiedUser) {
    const sessionCookie = cookieStore.get('b2m_session')?.value;
    if (sessionCookie) {
      await linkMarketingConversionServerSide(sessionCookie, verifiedUser.id);
    }
    return redirectResponse;
  }

  // If no valid code/token_hash or auth exchange failed, redirect safely to login
  return NextResponse.redirect(new URL('/login?error=auth_failed', request.url));
}
