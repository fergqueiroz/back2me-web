'use client';

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createClient } from '@/lib/supabase/client';
import { getScanLocationPresentation } from '@/lib/scan-location-consent';
import { useDashboardNotifications } from '../DashboardNotifications';

function PendingClockIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="#d97706"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <circle cx="12" cy="12" r="10" />
      <polyline points="12 6 12 12 16 14" />
    </svg>
  );
}

function SharedLocationIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="#16a34a"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" />
      <circle cx="12" cy="10" r="3" />
    </svg>
  );
}

function MutedLocationIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="#9ca3af"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" />
      <circle cx="12" cy="10" r="3" />
    </svg>
  );
}

export default function AlertsPage() {
  const [scans, setScans] = useState([]);
  const [loading, setLoading] = useState(true);
  const supabase = useMemo(() => createClient(), []);
  const {
    notifyScansMarkedRead,
    lastScanInsertAt,
    lastScanUpdateAt,
    lastLocationReceivedScanId,
  } = useDashboardNotifications();

  // Tracks live location-received scan IDs that arrived while the Owner was
  // already viewing this page so read-on-view does not immediately swallow them.
  const heldLocationUnreadIdsRef = useRef(new Set());
  const prevLocationScanIdRef = useRef(lastLocationReceivedScanId);
  const initialMountRef = useRef(true);

  const loadAlerts = useCallback(async ({ markRead = true } = {}) => {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return;

    // Query strictly from the consent-safe owner_scan_alerts projection table
    // (RLS-filtered to the owner's tags; unconsented coordinates are NULL at the DB layer).
    const { data } = await supabase
      .from('owner_scan_alerts')
      .select('id, tag_id, latitude, longitude, is_read, location_consent_status, location_consent_at, created_at, tags(id, assigned_to, type, qr_code)')
      .order('created_at', { ascending: false });

    if (data) {
      setScans(data);
      // Mark unread scans as read only on view while this tab is visible, skipping
      // any live location-received alert currently held so it is not swallowed.
      if (markRead && (typeof document === 'undefined' || document.visibilityState === 'visible')) {
        const unreadIds = data
          .filter((s) => !s.is_read && !heldLocationUnreadIdsRef.current.has(s.id))
          .map((s) => s.id);
        if (unreadIds.length > 0) {
          const { error: rpcErr } = await supabase.rpc('mark_owner_scans_read', {
            p_scan_ids: unreadIds,
          });
          if (!rpcErr) {
            notifyScansMarkedRead(unreadIds.length);
          }
        }
      }
    }
    setLoading(false);
  }, [supabase, notifyScansMarkedRead]);

  const markSingleAlertRead = useCallback(async (scanId) => {
    if (!scanId) return;
    heldLocationUnreadIdsRef.current.delete(scanId);
    setScans((prev) =>
      prev.map((s) => (s.id === scanId ? { ...s, is_read: true } : s))
    );
    const { error: rpcErr } = await supabase.rpc('mark_owner_scans_read', {
      p_scan_ids: [scanId],
    });
    if (!rpcErr) {
      notifyScansMarkedRead(1);
    }
  }, [supabase, notifyScansMarkedRead]);

  // Hold newly arrived live location notifications while already viewing Scan Alerts
  useEffect(() => {
    if (
      lastLocationReceivedScanId &&
      lastLocationReceivedScanId !== prevLocationScanIdRef.current
    ) {
      heldLocationUnreadIdsRef.current.add(lastLocationReceivedScanId);
    }
    prevLocationScanIdRef.current = lastLocationReceivedScanId;
  }, [lastLocationReceivedScanId]);

  // Initial load + new scan INSERT: preserve existing read-on-view behavior
  useEffect(() => {
    loadAlerts({ markRead: true });
    initialMountRef.current = false;
  }, [loadAlerts, lastScanInsertAt]);

  // Live in-place scan UPDATE (e.g., pending -> granted / declined / unavailable):
  // refresh list WITHOUT automatically swallowing the newly unread location state.
  useEffect(() => {
    if (initialMountRef.current || !lastScanUpdateAt) return;
    loadAlerts({ markRead: false });
  }, [loadAlerts, lastScanUpdateAt]);

  useEffect(() => {
    const handleVisible = () => {
      if (document.visibilityState === 'visible') {
        loadAlerts({ markRead: true });
      }
    };
    document.addEventListener('visibilitychange', handleVisible);
    return () => document.removeEventListener('visibilitychange', handleVisible);
  }, [loadAlerts]);

  if (loading) {
    return (
      <div className="dash-loading">
        <div className="dash-spinner" />
      </div>
    );
  }

  const typeIcons = {
    wristband: '⌚',
    pet_tag: '🐾',
    luggage_tag: '🧳',
    sticker: '📎',
  };

  return (
    <div className="dash-page">
      <h1 className="dash-page-title">Scan Alerts</h1>

      {scans.length === 0 ? (
        <div className="dash-empty-state">
          <span className="dash-empty-icon">🔔</span>
          <h3>No Scans Yet</h3>
          <p>When someone scans one of your tags, it will automatically appear here with the scan time and location if shared.</p>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {scans.map((scan) => {
            const loc = getScanLocationPresentation(scan);
            return (
              <div
                key={scan.id}
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  background: scan.is_read ? '#fff' : '#fff8f5',
                  border: '1px solid',
                  borderColor: scan.is_read ? '#e8ecf1' : '#fcdabe',
                  borderRadius: '16px',
                  padding: '24px',
                  gap: '20px',
                }}
              >
                <div
                  style={{
                    fontSize: '2rem',
                    width: '60px',
                    height: '60px',
                    background: scan.is_read ? '#f8f9fb' : '#fff1e6',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    borderRadius: '12px',
                    flexShrink: 0,
                  }}
                >
                  📡
                </div>

                <div style={{ flex: '1 1 260px', minWidth: 0 }}>
                  <h3 style={{ margin: '0 0 8px', fontSize: '1.2rem', color: '#1a2744' }}>
                    {scan.tags?.assigned_to} was scanned
                  </h3>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '0.9rem', color: '#555' }}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span style={{ color: '#aaa' }}>{typeIcons[scan.tags?.type]}</span> {scan.tags?.type.replace('_', ' ')} · {scan.tags?.qr_code}
                    </span>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                      <span style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        {loc.variant === 'pending' && <PendingClockIcon />}
                        {loc.variant === 'granted' && <SharedLocationIcon />}
                        {(loc.variant === 'declined' || loc.variant === 'unavailable') && <MutedLocationIcon />}

                        <span
                          style={{
                            fontWeight: loc.variant === 'granted' || loc.variant === 'pending' ? 600 : 400,
                            color:
                              loc.variant === 'granted'
                                ? '#15803d'
                                : loc.variant === 'pending'
                                  ? '#b45309'
                                  : '#6b7280',
                          }}
                        >
                          {loc.label}
                        </span>

                        {loc.showMapButton && (
                          <span style={{ fontSize: '0.75rem', color: '#9ca3af' }}>
                            [{parseFloat(scan.latitude).toFixed(4)}, {parseFloat(scan.longitude).toFixed(4)}]
                          </span>
                        )}
                      </span>

                      {loc.supportingText && (
                        <span style={{ fontSize: '0.82rem', color: '#6b7280', paddingLeft: '24px' }}>
                          {loc.supportingText}
                        </span>
                      )}
                    </div>

                    <span style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span>⏰</span> {new Date(scan.created_at).toLocaleString()}
                    </span>
                  </div>
                </div>

                {loc.showMapButton && (
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '10px',
                      minWidth: '160px',
                    }}
                  >
                    <a
                      href={`https://maps.google.com/?q=${scan.latitude},${scan.longitude}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn btn-outline"
                      onClick={() => {
                        if (!scan.is_read) {
                          markSingleAlertRead(scan.id);
                        }
                      }}
                      style={{ textAlign: 'center', padding: '10px', fontSize: '0.8rem' }}
                    >
                      View on Map
                    </a>
                    {!scan.is_read && (
                      <button
                        type="button"
                        onClick={() => markSingleAlertRead(scan.id)}
                        style={{
                          background: 'none',
                          border: 'none',
                          color: '#6b7280',
                          fontSize: '0.76rem',
                          fontWeight: 600,
                          cursor: 'pointer',
                          padding: '2px 4px',
                        }}
                      >
                        Mark as read
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
