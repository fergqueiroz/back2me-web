import { createAdminClient } from '@/lib/supabase/server';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import ScanClientHandler from '@/app/components/scan/ScanClientHandler';
import TwilioVoiceButton from '@/app/components/scan/TwilioVoiceButton';
import MailItBackWrapper from '@/app/components/scan/MailItBackWrapper';
import Link from 'next/link';
import { signTagPhotoToken } from '@/lib/finder-session';
import {
  getClientIp,
  checkSharedQrScanAllowed,
  recordSharedQrScanMiss,
  DEFAULT_SCAN_PAGE_LIMIT,
  DEFAULT_SCAN_WINDOW_SECONDS,
  DEFAULT_QR_MISS_LIMIT,
  DEFAULT_QR_MISS_WINDOW_SECONDS,
} from '@/lib/rate-limit';
import './scan.css';

export default async function ScanPage({ params }) {
  const { tagId } = await params;
  const reqHeaders = await headers();
  const clientIp = getClientIp(reqHeaders);
  const adminSupabase = createAdminClient();

  const scanGate = await checkSharedQrScanAllowed(clientIp, {
    supabase: adminSupabase,
    bucket: 'qr-scan-page',
    limit: DEFAULT_SCAN_PAGE_LIMIT,
    windowSeconds: DEFAULT_SCAN_WINDOW_SECONDS,
    missLimit: DEFAULT_QR_MISS_LIMIT,
  });

  if (!scanGate.allowed) {
    const isUnavailable = scanGate.reason === 'rate_limit_service_unavailable';
    return (
      <div className="scan-public-page">
        <div className="scan-container text-center">
          <h2>{isUnavailable ? 'Temporarily unavailable' : 'Too many scan requests'}</h2>
          <p>
            {isUnavailable
              ? 'We are experiencing a temporary issue verifying this scan. Please try again in a moment.'
              : 'Please wait a moment before scanning again.'}
          </p>
        </div>
      </div>
    );
  }

  // 1. Server-side-only single-tag RPC lookup (never exposes raw phone, user_id, order_id, or non-active personal data)
  let tag = null;
  let lookupError = null;
  try {
    const res = await adminSupabase
      .rpc('get_public_tag_scan', { p_identifier: tagId })
      .maybeSingle();
    tag = res?.data ?? null;
    lookupError = res?.error ?? null;
  } catch (err) {
    lookupError = err;
  }

  if (lookupError) {
    console.error('[scan/page] Tag lookup error:', lookupError?.message || lookupError);
    return (
      <div className="scan-public-page">
        <div className="scan-container text-center">
          <h2>Temporarily unavailable</h2>
          <p>We could not verify this tag right now. Please wait a moment and scan again.</p>
        </div>
      </div>
    );
  }

  if (!tag) {
    await recordSharedQrScanMiss(clientIp, tagId, {
      supabase: adminSupabase,
      missLimit: DEFAULT_QR_MISS_LIMIT,
      missWindowSeconds: DEFAULT_QR_MISS_WINDOW_SECONDS,
    });
    notFound();
  }

  const isUnactivated = ['unregistered', 'generated', 'manufactured', 'in_stock', 'sold', 'shipped'].includes(tag.status);
  if (isUnactivated) {
    return (
      <div className="scan-public-page">
        <div className="scan-container text-center">
          <h2>This tag has not been activated.</h2>
          <p>If you own this tag, please log in to your dashboard to activate it.</p>
          <Link href={`/login?next=${encodeURIComponent(`/dashboard/tags/activate?code=${tag.qr_code}`)}`} className="btn btn-navy">Log In to Activate</Link>
        </div>
      </div>
    );
  }

  if (tag.status === 'deactivated') {
    return (
      <div className="scan-public-page">
        <div className="scan-container text-center">
          <h2>This tag has been permanently deactivated.</h2>
          <p>This tag is no longer active and cannot be used to contact the owner.</p>
        </div>
      </div>
    );
  }

  if (tag.status === 'inactive') {
    return (
      <div className="scan-public-page">
        <div className="scan-container text-center">
          <h2>This tag is currently inactive.</h2>
          <p>The owner has temporarily disabled this tag. No information can be shown.</p>
        </div>
      </div>
    );
  }

  const ownerName = tag.owner_first_name || 'The Owner';
  let tagPhotoSrc = null;
  if (tag.has_photo) {
    try {
      const shortToken = signTagPhotoToken(tag.id);
      tagPhotoSrc = `/api/media/tag-photo?tagId=${encodeURIComponent(tag.id)}&st=${encodeURIComponent(shortToken)}`;
    } catch {
      tagPhotoSrc = `/api/media/tag-photo?tagId=${encodeURIComponent(tag.id)}`;
    }
  }

  return (
    <div className="scan-public-page" style={{ position: 'relative', overflow: 'hidden', minHeight: '100vh' }}>
      
      {/* Radar Sweep Animation */}
      <style>{`
        @keyframes radar-sweep {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }
        .radar-bg {
          position: fixed;
          top: 0; left: 0; right: 0; bottom: 0;
          overflow: hidden;
          z-index: 0;
          pointer-events: none;
          display: flex;
          align-items: center;
          justify-content: center;
          background: #f8f9fb;
        }
        .radar-sweep-light {
          position: absolute;
          width: 250vmax;
          height: 250vmax;
          background: conic-gradient(from 0deg, transparent 70%, rgba(255, 96, 0, 0.08) 100%);
          border-radius: 50%;
          animation: radar-sweep 6s linear infinite;
        }
        /* Faint concentric tracking circles to ground the sweep */
        .radar-ring-static {
          position: absolute;
          border-radius: 50%;
          border: 1px solid rgba(26, 39, 68, 0.03);
        }
        .scan-container {
          position: relative;
          z-index: 10;
        }
      `}</style>

      {/* Radar Background */}
      <div className="radar-bg">
        <div className="radar-ring-static" style={{ width: '40vh', height: '40vh' }}></div>
        <div className="radar-ring-static" style={{ width: '80vh', height: '80vh' }}></div>
        <div className="radar-ring-static" style={{ width: '120vh', height: '120vh' }}></div>
        <div className="radar-sweep-light"></div>
      </div>

      <div className="scan-container">
        
        <div className="scan-header">
          <div className="scan-logo">
            <span style={{ color: 'var(--orange)', fontWeight: '800' }}>Back2Me</span>
            <span style={{ color: 'var(--navy)', fontWeight: '800', marginLeft: '6px' }}>GLOBAL</span>
          </div>
          <p className="scan-hero-text">Someone is looking for this.</p>
        </div>

        {/* Identity Card */}
        <div className="scan-card scan-identity-card" style={{ border: '2px solid rgba(255, 96, 0, 0.2)', boxShadow: '0 12px 32px rgba(26, 39, 68, 0.08)', background: 'linear-gradient(180deg, #fff 0%, #fafbfc 100%)' }}>
          <div className="scan-photo">
            {tagPhotoSrc ? (
              <img src={tagPhotoSrc} alt={tag.assigned_to} />
            ) : (
              <div className="scan-photo-placeholder">📷</div>
            )}
          </div>
          <div className="scan-identity-info">
            <h1 className="scan-title" style={{ fontSize: '1.6rem', color: 'var(--navy)', marginTop: '2px' }}>
              {tag.assigned_to || 'Unknown Item'}
            </h1>
            <p className="scan-subtitle">{tag.type.replace('_', ' ')}</p>
          </div>
        </div>

        {/* Message from Owner */}
        {tag.owner_message && (
          <div className="scan-card scan-message-card">
            <h3>Message from {ownerName}:</h3>
            <p className="scan-message-text">"{tag.owner_message}"</p>
          </div>
        )}

        {/* Medical Info */}
        {tag.medical_info && (
          <div className="scan-card scan-medical-card">
            <div className="scan-card-header">
              <span className="scan-icon warning">⚠️</span>
              <h3>Medical / Vital Info</h3>
            </div>
            <p>{tag.medical_info}</p>
          </div>
        )}

        {/* Immediate Scan Alert + Explicit Optional Location Consent */}
        <ScanClientHandler tagId={tag.id} />

        {/* Actions */}
        <div className="scan-actions">
          <Link href={`/scan/${tag.id}/chat`} className="btn btn-navy scan-btn-main">
            <span style={{ fontSize: '1.4rem' }}>💬</span>
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', marginLeft: '8px' }}>
              <span style={{ fontWeight: 'bold' }}>Chat with {ownerName}</span>
              <span style={{ fontSize: '0.75rem', opacity: 0.8, fontWeight: 'normal' }}>100% anonymous. No apps needed.</span>
            </div>
          </Link>

          <TwilioVoiceButton tagId={tag.id} ownerName={ownerName} />

          <MailItBackWrapper tagId={tag.id} />
        </div>

        <div className="scan-footer text-center">
          <p>⏰ {ownerName} was just notified that this tag was scanned.</p>
          <div style={{ marginTop: '24px', opacity: 0.5 }}>
            <span style={{ fontSize: '0.7rem' }}>ID: {tag.qr_code}</span>
          </div>
        </div>
      </div>
    </div>
  );
}
