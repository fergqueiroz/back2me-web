'use client';

import {
  createContext,
  useContext,
  useState,
  useEffect,
  useRef,
  useCallback,
  useMemo,
} from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import {
  computeUnreadChatSummary,
  canAdvanceWatermark,
  shouldAdvanceDisplayedWatermark,
  formatGenericTagType,
} from '@/lib/owner-notifications';
import { shouldNotifyLocationReceived } from '@/lib/scan-location-consent';

const SOUND_MUTE_STORAGE_KEY = 'b2m_notif_sound_muted';
const BROADCAST_CHANNEL_NAME = 'b2m_owner_notifications';
const TAB_EVENT_LOCK_PREFIX = 'b2m_notif_seen_';
const TOAST_AUTO_DISMISS_MS = 9000;
const MAX_VISIBLE_TOASTS = 4;

const DashboardNotificationsContext = createContext({
  unreadChatCount: 0,
  unreadBySession: {},
  unreadScanCount: 0,
  soundMuted: false,
  toggleSoundMuted: () => {},
  toasts: [],
  dismissToast: () => {},
  reconcileNotifications: async () => {},
  markSessionDisplayedRead: async () => {},
  notifyScansMarkedRead: () => {},
  registerActiveThread: () => {},
  pendingChatSessionId: null,
  clearPendingChatSessionId: () => {},
  openChatSessionFromNotification: () => {},
  lastScanInsertAt: 0,
  lastScanUpdateAt: 0,
  lastLocationReceivedScanId: null,
});

export function useDashboardNotifications() {
  return useContext(DashboardNotificationsContext);
}

function readStoredMutePreference() {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(SOUND_MUTE_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

/**
 * Coordinates multi-tab audio/toast deduplication via a lightweight localStorage
 * claim so two open Dashboard tabs both reconcile unread counts without playing
 * overlapping double chimes for the exact same event.
 */
function claimMultiTabAlertLock(eventKey, tabId, lockWindowMs = 10000) {
  if (typeof window === 'undefined' || !eventKey) return true;
  try {
    const storageKey = `${TAB_EVENT_LOCK_PREFIX}${eventKey}`;
    const existing = window.localStorage.getItem(storageKey);
    const now = Date.now();

    if (existing) {
      const parsed = JSON.parse(existing);
      const effectiveTtl = parsed?.ttl || lockWindowMs;
      if (parsed && parsed.tabId !== tabId && now - parsed.ts < effectiveTtl) {
        return false;
      }
    }

    window.localStorage.setItem(
      storageKey,
      JSON.stringify({ tabId, ts: now, ttl: lockWindowMs })
    );
    // Prune stale event lock keys lazily
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(TAB_EVENT_LOCK_PREFIX) && k !== storageKey) {
        try {
          const val = JSON.parse(window.localStorage.getItem(k) || '{}');
          const pruneAfter = Math.max(60000, Number(val.ttl) || 60000);
          if (!val.ts || now - val.ts > pruneAfter) {
            window.localStorage.removeItem(k);
          }
        } catch {
          window.localStorage.removeItem(k);
        }
      }
    }
    return true;
  } catch {
    return true;
  }
}

export function DashboardNotificationsProvider({ user, children }) {
  const supabase = useMemo(() => createClient(), []);
  const pathname = usePathname();
  const router = useRouter();

  const [unreadChatCount, setUnreadChatCount] = useState(0);
  const [unreadBySession, setUnreadBySession] = useState({});
  const [unreadScanCount, setUnreadScanCount] = useState(0);
  const [soundMuted, setSoundMuted] = useState(false);
  const [toasts, setToasts] = useState([]);
  const [pendingChatSessionId, setPendingChatSessionId] = useState(null);
  const [lastScanInsertAt, setLastScanInsertAt] = useState(0);
  const [lastScanUpdateAt, setLastScanUpdateAt] = useState(0);
  const [lastLocationReceivedScanId, setLastLocationReceivedScanId] = useState(null);

  const tabIdRef = useRef(`tab_${Math.random().toString(36).slice(2, 10)}`);
  const pathnameRef = useRef(pathname);
  const soundMutedRef = useRef(false);
  const audioCtxRef = useRef(null);
  const broadcastRef = useRef(null);
  const ownedTagsRef = useRef(new Map());
  const sessionWatermarksRef = useRef(new Map());
  const sessionKeyToIdRef = useRef(new Map());
  const scanConsentStatusRef = useRef(new Map());
  const activeThreadRef = useRef(null); // { id, tag_id, finder_session_id }
  const inFlightReadsRef = useRef(new Set());
  const seenEventIdsRef = useRef(new Set());
  const reconcileTimerRef = useRef(null);

  useEffect(() => {
    pathnameRef.current = pathname;
  }, [pathname]);

  useEffect(() => {
    const initialMuted = readStoredMutePreference();
    setSoundMuted(initialMuted);
    soundMutedRef.current = initialMuted;
  }, []);

  // Unlock shared Web Audio context on first user gesture (respects autoplay policy)
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    const unlockAudio = () => {
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        if (!audioCtxRef.current) {
          audioCtxRef.current = new AudioCtx();
        }
        if (audioCtxRef.current.state === 'suspended') {
          audioCtxRef.current.resume().catch(() => {});
        }
      } catch {
        // Ignore if browser restricts audio context
      }
    };

    window.addEventListener('pointerdown', unlockAudio, { passive: true });
    window.addEventListener('keydown', unlockAudio, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', unlockAudio);
      window.removeEventListener('keydown', unlockAudio);
    };
  }, []);

  const playNotificationSound = useCallback((kind) => {
    if (soundMutedRef.current || typeof window === 'undefined') return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;

      if (!audioCtxRef.current) {
        audioCtxRef.current = new AudioCtx();
      }
      const ctx = audioCtxRef.current;
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      if (ctx.state !== 'running') return;

      const now = ctx.currentTime;
      const playTone = (freq, startOffset, duration, type = 'sine', peakGain = 0.12) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = type;
        osc.frequency.setValueAtTime(freq, now + startOffset);
        gain.gain.setValueAtTime(0.0001, now + startOffset);
        gain.gain.exponentialRampToValueAtTime(peakGain, now + startOffset + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + duration);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + startOffset);
        osc.stop(now + startOffset + duration + 0.02);
      };

      if (kind === 'scan') {
        // Distinct crisp scan alert chime (A5 -> C#6 -> A5)
        playTone(880, 0, 0.14, 'triangle', 0.11);
        playTone(1108.73, 0.15, 0.14, 'triangle', 0.11);
        playTone(880, 0.31, 0.18, 'triangle', 0.1);
      } else if (kind === 'location') {
        // Distinct bright ascending location-received chime (G5 -> B5 -> D6)
        playTone(783.99, 0, 0.13, 'sine', 0.12);
        playTone(987.77, 0.12, 0.13, 'sine', 0.12);
        playTone(1174.66, 0.24, 0.22, 'sine', 0.13);
      } else {
        // Distinct warm two-tone chat chime (C6 -> E6)
        playTone(587.33, 0, 0.16, 'sine', 0.13);
        playTone(880, 0.13, 0.24, 'sine', 0.13);
      }
    } catch {
      // Respect browser audio restrictions silently
    }
  }, []);

  const dismissToast = useCallback((toastId) => {
    setToasts((prev) => prev.filter((t) => t.id !== toastId));
  }, []);

  const pushToast = useCallback((toast) => {
    const id = toast.id || `toast_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => {
      if (prev.some((t) => t.id === id)) return prev;
      return [{ ...toast, id }, ...prev].slice(0, MAX_VISIBLE_TOASTS);
    });
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, TOAST_AUTO_DISMISS_MS);
  }, []);

  const postCrossTab = useCallback((payload) => {
    try {
      if (broadcastRef.current) {
        broadcastRef.current.postMessage({ ...payload, senderTabId: tabIdRef.current });
      }
    } catch {
      // Ignore BroadcastChannel errors
    }
  }, []);

  const toggleSoundMuted = useCallback(() => {
    setSoundMuted((prev) => {
      const next = !prev;
      soundMutedRef.current = next;
      try {
        window.localStorage.setItem(SOUND_MUTE_STORAGE_KEY, String(next));
      } catch {
        // Ignore storage quota errors
      }
      postCrossTab({ type: 'mute', muted: next });
      return next;
    });
  }, [postCrossTab]);

  const reconcileNotifications = useCallback(async () => {
    if (!user?.id) return;

    try {
      // 1. Owned tags (owner-only RLS)
      const { data: tagsData, error: tagsErr } = await supabase
        .from('tags')
        .select('id, assigned_to, type')
        .eq('user_id', user.id);

      if (tagsErr) return;

      const tagList = tagsData || [];
      const nextTagMap = new Map();
      const tagIds = [];
      for (const t of tagList) {
        nextTagMap.set(t.id, t);
        tagIds.push(t.id);
      }
      ownedTagsRef.current = nextTagMap;

      if (tagIds.length === 0) {
        setUnreadChatCount(0);
        setUnreadBySession({});
        setUnreadScanCount(0);
        sessionWatermarksRef.current = new Map();
        sessionKeyToIdRef.current = new Map();
        scanConsentStatusRef.current = new Map();
        return;
      }

      // 2. Fetch sessions (including persistent owner_last_read_at), Finder messages, and scan alerts
      const [sessionsRes, messagesRes, scanAlertsRes] = await Promise.all([
        supabase
          .from('chat_sessions')
          .select('id, tag_id, finder_session_id, status, owner_last_read_at, updated_at')
          .in('tag_id', tagIds),
        supabase
          .from('messages')
          .select('id, tag_id, finder_session_id, sender_type, created_at')
          .in('tag_id', tagIds)
          .eq('sender_type', 'finder'),
        supabase
          .from('owner_scan_alerts')
          .select('id, is_read, location_consent_status')
          .in('tag_id', tagIds),
      ]);

      // Fallback gracefully if the additive DB migration has not been applied yet
      let sessionsList = sessionsRes.data || [];
      if (sessionsRes.error && /owner_last_read_at/i.test(sessionsRes.error.message || '')) {
        const fallback = await supabase
          .from('chat_sessions')
          .select('id, tag_id, finder_session_id, status, updated_at')
          .in('tag_id', tagIds);
        sessionsList = (fallback.data || []).map((s) => ({ ...s, owner_last_read_at: null }));
      }

      const nextWatermarks = new Map();
      const nextKeyToId = new Map();
      for (const s of sessionsList) {
        nextWatermarks.set(s.id, s.owner_last_read_at || null);
        nextKeyToId.set(`${s.tag_id}::${s.finder_session_id}`, s.id);
      }
      sessionWatermarksRef.current = nextWatermarks;
      sessionKeyToIdRef.current = nextKeyToId;

      if (!messagesRes.error) {
        const { totalUnread, unreadBySession: bySession } = computeUnreadChatSummary(
          sessionsList,
          messagesRes.data || []
        );
        setUnreadChatCount(totalUnread);
        setUnreadBySession(bySession);
      }

      if (!scanAlertsRes.error && Array.isArray(scanAlertsRes.data)) {
        const nextScanStatuses = new Map();
        let unreadScans = 0;
        for (const row of scanAlertsRes.data) {
          nextScanStatuses.set(row.id, row.location_consent_status || 'pending');
          if (!row.is_read) unreadScans += 1;
        }
        scanConsentStatusRef.current = nextScanStatuses;
        setUnreadScanCount(unreadScans);
      }
    } catch (err) {
      console.error('[DashboardNotifications] Reconcile error:', err);
    }
  }, [supabase, user?.id]);

  const scheduleReconcile = useCallback(() => {
    if (reconcileTimerRef.current) {
      clearTimeout(reconcileTimerRef.current);
    }
    reconcileTimerRef.current = setTimeout(() => {
      reconcileNotifications();
    }, 150);
  }, [reconcileNotifications]);

  // Cross-tab synchronization (BroadcastChannel + storage event fallback)
  useEffect(() => {
    if (typeof window === 'undefined' || !user?.id) return undefined;

    let channel = null;
    if (typeof window.BroadcastChannel !== 'undefined') {
      channel = new window.BroadcastChannel(BROADCAST_CHANNEL_NAME);
      broadcastRef.current = channel;
      channel.onmessage = (event) => {
        const data = event?.data;
        if (!data || data.senderTabId === tabIdRef.current) return;
        if (data.type === 'reconcile') {
          scheduleReconcile();
        } else if (data.type === 'mute' && typeof data.muted === 'boolean') {
          setSoundMuted(data.muted);
          soundMutedRef.current = data.muted;
        }
      };
    }

    const handleStorage = (e) => {
      if (e.key === SOUND_MUTE_STORAGE_KEY) {
        const nextMuted = e.newValue === 'true';
        setSoundMuted(nextMuted);
        soundMutedRef.current = nextMuted;
      }
    };
    window.addEventListener('storage', handleStorage);

    return () => {
      window.removeEventListener('storage', handleStorage);
      if (channel) {
        channel.close();
        broadcastRef.current = null;
      }
    };
  }, [user?.id, scheduleReconcile]);

  // Global Dashboard Realtime subscription + reconnect/online/visibility reconciliation
  useEffect(() => {
    if (!user?.id) {
      setUnreadChatCount(0);
      setUnreadBySession({});
      setUnreadScanCount(0);
      return undefined;
    }

    reconcileNotifications();

    const channel = supabase
      .channel(`owner_dash_notifications_${user.id}`)
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'messages' },
        (payload) => {
          const msg = payload?.new;
          if (!msg || msg.sender_type !== 'finder') return;
          if (seenEventIdsRef.current.has(`msg:${msg.id}`)) return;
          seenEventIdsRef.current.add(`msg:${msg.id}`);

          // Reconcile accurate counts from DB (covers brand-new sessions & concurrent messages)
          scheduleReconcile();

          const sessionKey = `${msg.tag_id}::${msg.finder_session_id}`;
          const active = activeThreadRef.current;
          const isViewingThisThreadVisibly =
            typeof document !== 'undefined' &&
            document.visibilityState === 'visible' &&
            pathnameRef.current?.startsWith('/dashboard/chat') &&
            active &&
            active.tag_id === msg.tag_id &&
            active.finder_session_id === msg.finder_session_id;

          if (isViewingThisThreadVisibly) {
            return;
          }

          const tag = ownedTagsRef.current.get(msg.tag_id);
          const tagLabel = tag?.assigned_to || formatGenericTagType(tag?.type);
          const sessionId = sessionKeyToIdRef.current.get(sessionKey) || null;
          const activityText =
            msg.type === 'photo'
              ? 'shared a photo'
              : msg.type === 'location'
                ? 'shared a location'
                : 'sent a new message';

          const wonAudioLock = claimMultiTabAlertLock(`msg_${msg.id}`, tabIdRef.current);
          if (wonAudioLock) {
            playNotificationSound('chat');
          }

          pushToast({
            id: `msg_${msg.id}`,
            kind: 'chat',
            title: 'New Finder Message',
            body: `Someone ${activityText} regarding ${tagLabel}.`,
            actionLabel: 'Open Chat',
            sessionId,
          });
        }
      )
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'owner_scan_alerts' },
        (payload) => {
          const scan = payload?.new;
          if (!scan) return;
          scanConsentStatusRef.current.set(scan.id, scan.location_consent_status || 'pending');
          if (seenEventIdsRef.current.has(`scan:${scan.id}`)) return;
          seenEventIdsRef.current.add(`scan:${scan.id}`);

          setLastScanInsertAt(Date.now());
          scheduleReconcile();

          const tag = ownedTagsRef.current.get(scan.tag_id);
          const tagLabel = tag?.assigned_to || formatGenericTagType(tag?.type);

          const wonAudioLock = claimMultiTabAlertLock(`scan_${scan.id}`, tabIdRef.current);
          if (wonAudioLock) {
            playNotificationSound('scan');
          }

          pushToast({
            id: `scan_${scan.id}`,
            kind: 'scan',
            title: 'QR Tag Scanned',
            body: `${tagLabel} was just scanned.`,
            actionLabel: 'View Scan Alerts',
          });
        }
      )
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'owner_scan_alerts' },
        (payload) => {
          const scan = payload?.new;
          const previousStatus = scan?.id
            ? scanConsentStatusRef.current.get(scan.id) || null
            : null;
          if (scan?.id && scan?.location_consent_status) {
            scanConsentStatusRef.current.set(scan.id, scan.location_consent_status);
          }

          // Always refresh Scan Alerts in-place and reconcile persisted unread counts.
          setLastScanUpdateAt(Date.now());
          scheduleReconcile();

          // Only notify on a genuine transition from `pending` -> `granted` with valid
          // coordinates (never on declined/dismissed/unavailable or mark-as-read updates).
          const alreadyNotified = Boolean(
            scan?.id && seenEventIdsRef.current.has(`scan_loc:${scan.id}`)
          );
          const shouldNotify = shouldNotifyLocationReceived({
            previousStatus,
            previousPayloadStatus: payload?.old?.location_consent_status || null,
            nextScan: scan,
            alreadyNotified,
          });

          if (shouldNotify) {
            seenEventIdsRef.current.add(`scan_loc:${scan.id}`);
            setLastLocationReceivedScanId(scan.id);

            const wonLocationLock = claimMultiTabAlertLock(
              `scan_loc_${scan.id}`,
              tabIdRef.current,
              24 * 60 * 60 * 1000
            );
            if (wonLocationLock) {
              const tag = ownedTagsRef.current.get(scan.tag_id);
              const tagLabel = tag?.assigned_to || formatGenericTagType(tag?.type);
              playNotificationSound('location');
              pushToast({
                id: `scan_loc_${scan.id}`,
                kind: 'location',
                title: 'Location received!',
                body: `Location shared for ${tagLabel}.`,
                actionLabel: 'View Scan Alerts',
              });
            }
          }
        }
      )
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'chat_sessions' },
        () => {
          scheduleReconcile();
        }
      )
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          reconcileNotifications();
        }
      });

    const handleVisibilityOrOnline = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        reconcileNotifications();
      }
    };

    window.addEventListener('online', handleVisibilityOrOnline);
    document.addEventListener('visibilitychange', handleVisibilityOrOnline);

    return () => {
      if (reconcileTimerRef.current) clearTimeout(reconcileTimerRef.current);
      window.removeEventListener('online', handleVisibilityOrOnline);
      document.removeEventListener('visibilitychange', handleVisibilityOrOnline);
      supabase.removeChannel(channel);
    };
  }, [supabase, user?.id, reconcileNotifications, scheduleReconcile, playNotificationSound, pushToast]);

  const registerActiveThread = useCallback((session) => {
    activeThreadRef.current = session
      ? {
          id: session.id,
          tag_id: session.tag_id,
          finder_session_id: session.finder_session_id,
        }
      : null;
  }, []);

  /**
   * Advances a conversation's persistent read watermark ONLY to a Finder message
   * that has actually been rendered in the selected conversation while the
   * document is visible. Never uses current wall-clock time; never moves backward.
   */
  const markSessionDisplayedRead = useCallback(
    async ({ sessionId, messageId, messageCreatedAt }) => {
      if (!sessionId || !messageId || !messageCreatedAt) return;

      const currentWatermark = sessionWatermarksRef.current.get(sessionId) || null;
      const visibility = typeof document !== 'undefined' ? document.visibilityState : 'hidden';

      const allowed = shouldAdvanceDisplayedWatermark({
        documentVisibility: visibility,
        isOnChatPage: Boolean(pathnameRef.current?.startsWith('/dashboard/chat')),
        isThreadSelected: activeThreadRef.current?.id === sessionId,
        latestDisplayedFinderMessage: { id: messageId, created_at: messageCreatedAt },
        currentWatermark,
      });

      if (!allowed) return;

      const flightKey = `${sessionId}:${messageId}`;
      if (inFlightReadsRef.current.has(flightKey)) return;
      inFlightReadsRef.current.add(flightKey);

      try {
        const res = await fetch('/api/chat/owner/read', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({
            sessionId,
            lastDisplayedMessageId: messageId,
          }),
        });

        const data = await res.json().catch(() => ({}));
        if (res.ok && data?.ownerLastReadAt) {
          const existing = sessionWatermarksRef.current.get(sessionId) || null;
          if (canAdvanceWatermark(existing, data.ownerLastReadAt)) {
            sessionWatermarksRef.current.set(sessionId, data.ownerLastReadAt);
          }
          // Reconcile against DB so any concurrent incoming message newer than
          // `lastDisplayedMessageId` remains accurately counted as unread.
          await reconcileNotifications();
          postCrossTab({ type: 'reconcile' });
        }
      } catch (err) {
        console.error('[DashboardNotifications] Failed to mark displayed message read:', err);
      } finally {
        inFlightReadsRef.current.delete(flightKey);
      }
    },
    [reconcileNotifications, postCrossTab]
  );

  const notifyScansMarkedRead = useCallback((markedCount) => {
    if (typeof markedCount === 'number' && markedCount > 0) {
      setUnreadScanCount((prev) => Math.max(0, prev - markedCount));
    } else {
      setUnreadScanCount(0);
    }
    scheduleReconcile();
    postCrossTab({ type: 'reconcile' });
  }, [scheduleReconcile, postCrossTab]);

  const openChatSessionFromNotification = useCallback(
    (sessionId) => {
      if (sessionId) {
        setPendingChatSessionId(sessionId);
        router.push(`/dashboard/chat?session=${encodeURIComponent(sessionId)}`);
      } else {
        router.push('/dashboard/chat');
      }
    },
    [router]
  );

  const clearPendingChatSessionId = useCallback(() => {
    setPendingChatSessionId(null);
  }, []);

  const contextValue = useMemo(
    () => ({
      unreadChatCount,
      unreadBySession,
      unreadScanCount,
      soundMuted,
      toggleSoundMuted,
      toasts,
      dismissToast,
      reconcileNotifications,
      markSessionDisplayedRead,
      notifyScansMarkedRead,
      registerActiveThread,
      pendingChatSessionId,
      clearPendingChatSessionId,
      openChatSessionFromNotification,
      lastScanInsertAt,
      lastScanUpdateAt,
      lastLocationReceivedScanId,
    }),
    [
      unreadChatCount,
      unreadBySession,
      unreadScanCount,
      soundMuted,
      toggleSoundMuted,
      toasts,
      dismissToast,
      reconcileNotifications,
      markSessionDisplayedRead,
      notifyScansMarkedRead,
      registerActiveThread,
      pendingChatSessionId,
      clearPendingChatSessionId,
      openChatSessionFromNotification,
      lastScanInsertAt,
      lastScanUpdateAt,
      lastLocationReceivedScanId,
    ]
  );

  return (
    <DashboardNotificationsContext.Provider value={contextValue}>
      {children}
      {toasts.length > 0 && (
        <div
          className="dash-toast-stack"
          role="region"
          aria-label="Dashboard notifications"
          aria-live="polite"
        >
          {toasts.map((toast) => (
            <div
              key={toast.id}
              className={`dash-toast ${
                toast.kind === 'location'
                  ? 'dash-toast-location'
                  : toast.kind === 'scan'
                    ? 'dash-toast-scan'
                    : 'dash-toast-chat'
              }`}
              role="status"
            >
              <div className="dash-toast-icon" aria-hidden="true">
                {toast.kind === 'location' ? (
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#16a34a" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" />
                    <circle cx="12" cy="10" r="3" />
                  </svg>
                ) : toast.kind === 'scan' ? '📡' : '💬'}
              </div>
              <div className="dash-toast-content">
                <div className="dash-toast-title">{toast.title}</div>
                <div className="dash-toast-body">{toast.body}</div>
                <div className="dash-toast-actions">
                  <button
                    type="button"
                    className="dash-toast-cta"
                    onClick={() => {
                      dismissToast(toast.id);
                      if (toast.kind === 'scan' || toast.kind === 'location') {
                        router.push('/dashboard/alerts');
                      } else {
                        openChatSessionFromNotification(toast.sessionId);
                      }
                    }}
                  >
                    {toast.actionLabel}
                  </button>
                  <button
                    type="button"
                    className="dash-toast-dismiss"
                    onClick={() => dismissToast(toast.id)}
                  >
                    Dismiss
                  </button>
                </div>
              </div>
              <button
                type="button"
                className="dash-toast-close"
                aria-label="Dismiss notification"
                onClick={() => dismissToast(toast.id)}
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}
    </DashboardNotificationsContext.Provider>
  );
}
