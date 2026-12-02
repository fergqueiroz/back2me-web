'use client';

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createClient } from '@/lib/supabase/client';
import ChatWindow from '@/app/components/chat/ChatWindow';
import { useDashboardNotifications } from '../DashboardNotifications';

export default function GlobalInboxPage() {
  const [sessions, setSessions] = useState([]);
  const [activeSession, setActiveSession] = useState(null);
  const [loading, setLoading] = useState(true);
  const appliedUrlSessionRef = useRef(false);
  const supabase = useMemo(() => createClient(), []);
  const {
    unreadBySession,
    markSessionDisplayedRead,
    registerActiveThread,
    pendingChatSessionId,
    clearPendingChatSessionId,
  } = useDashboardNotifications();

  const loadSessions = useCallback(async () => {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return;

    // Fetch sessions intersecting with user's tags
    const { data, error } = await supabase
      .from('chat_sessions')
      .select(`
        id, tag_id, finder_session_id, status, updated_at,
        tags!inner(id, user_id, assigned_to, type)
      `)
      .eq('tags.user_id', user.id)
      .order('updated_at', { ascending: false });

    if (!error && data) {
      setSessions(data);
      setActiveSession((prev) => {
        if (!prev) return prev;
        return data.find((s) => s.id === prev.id) || prev;
      });
    }
    setLoading(false);
  }, [supabase]);

  useEffect(() => {
    loadSessions();

    const channel = supabase.channel('global_inbox')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'chat_sessions' }, () => {
        loadSessions(); // Reload list on any session change without switching active thread
      })
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          loadSessions();
        }
      });

    return () => {
      supabase.removeChannel(channel);
    };
  }, [supabase, loadSessions]);

  const clearSessionQueryParam = useCallback(() => {
    if (typeof window === 'undefined') return;
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has('session')) {
        url.searchParams.delete('session');
        const nextHref = `${url.pathname}${url.search}${url.hash}`;
        window.history.replaceState(window.history.state, '', nextHref);
      }
    } catch {
      // Ignore history API errors
    }
  }, []);

  // Open a conversation from a notification toast click (always explicit) OR
  // from an initial ?session=<id> deep link (strictly one-shot so incoming
  // messages updating `sessions` never snap the owner away from their current view).
  useEffect(() => {
    if (sessions.length === 0) return;

    if (pendingChatSessionId) {
      const match = sessions.find((s) => s.id === pendingChatSessionId);
      if (match) {
        appliedUrlSessionRef.current = true;
        setActiveSession(match);
        clearPendingChatSessionId();
      }
      return;
    }

    if (appliedUrlSessionRef.current) return;

    const urlSessionId =
      typeof window !== 'undefined'
        ? new URLSearchParams(window.location.search).get('session')
        : null;
    if (!urlSessionId) {
      appliedUrlSessionRef.current = true;
      return;
    }

    const match = sessions.find((s) => s.id === urlSessionId);
    appliedUrlSessionRef.current = true;
    if (match) {
      setActiveSession(match);
    }
  }, [sessions, pendingChatSessionId, clearPendingChatSessionId]);

  const handleSelectSession = useCallback(
    (session) => {
      appliedUrlSessionRef.current = true;
      setActiveSession(session);
      clearSessionQueryParam();
    },
    [clearSessionQueryParam]
  );

  const handleBackToList = useCallback(() => {
    appliedUrlSessionRef.current = true;
    setActiveSession(null);
    clearSessionQueryParam();
  }, [clearSessionQueryParam]);

  // Track which thread is currently selected in this tab
  useEffect(() => {
    registerActiveThread(activeSession);
    return () => registerActiveThread(null);
  }, [activeSession, registerActiveThread]);

  const handleFinderMessagesRendered = useCallback(
    (latestFinderMessage) => {
      if (!activeSession?.id || !latestFinderMessage?.id) return;
      markSessionDisplayedRead({
        sessionId: activeSession.id,
        messageId: latestFinderMessage.id,
        messageCreatedAt: latestFinderMessage.created_at,
      });
    },
    [activeSession?.id, markSessionDisplayedRead]
  );

  const typeIcons = {
    wristband: '⌚',
    pet_tag: '🐾',
    luggage_tag: '🧳',
    sticker: '📎',
  };

  if (loading) {
    return (
      <div className="dash-loading">
        <div className="dash-spinner" />
        <p>Loading your inbox...</p>
      </div>
    );
  }

  return (
    <div className={`dash-page dash-inbox-page${activeSession ? ' has-active-thread' : ''}`}>
      <div className="dash-section-header dash-inbox-header">
        <h1 className="dash-page-title" style={{ margin: 0 }}>Global Inbox</h1>
      </div>

      <div className={`dash-inbox-split${activeSession ? ' has-active-thread' : ''}`}>
        
        {/* Thread List Sidebar (Full-width on mobile when no conversation is selected) */}
        <div className="dash-inbox-list">
          {sessions.length === 0 ? (
            <div style={{ padding: '32px', textAlign: 'center', color: '#888' }}>
              <span style={{ fontSize: '2rem', display: 'block', marginBottom: '8px' }}>📭</span>
              <p>No active conversations across your tags.</p>
            </div>
          ) : (
            sessions.map(session => {
              const isSelected = activeSession?.id === session.id;
              const unreadCount = unreadBySession[session.id] || 0;
              const tag = session.tags;
              return (
                <button
                  type="button"
                  key={session.id}
                  onClick={() => handleSelectSession(session)}
                  className="dash-inbox-thread-item"
                  style={{ 
                    padding: '20px', 
                    borderBottom: '1px solid #e8ecf1', 
                    cursor: 'pointer',
                    background: isSelected ? '#f8f9fb' : (unreadCount > 0 ? '#fff8f5' : '#fff'),
                    borderLeft: isSelected ? '4px solid var(--orange)' : (unreadCount > 0 ? '4px solid #f59e4d' : '4px solid transparent'),
                    transition: 'all 0.2s',
                    width: '100%',
                    textAlign: 'left',
                    borderTop: 'none',
                    borderRight: 'none',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', gap: '8px' }}>
                    <span style={{ fontWeight: unreadCount > 0 ? '700' : '600', color: '#1a2744', display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {typeIcons[tag.type]} {tag.assigned_to || 'Unnamed Tag'}
                    </span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                      {unreadCount > 0 && (
                        <span
                          className="dash-thread-badge"
                          aria-label={`${unreadCount} unread messages`}
                        >
                          {unreadCount > 99 ? '99+' : unreadCount}
                        </span>
                      )}
                      <span style={{ fontSize: '0.75rem', color: '#aaa' }}>
                        {new Date(session.updated_at).toLocaleDateString()}
                      </span>
                    </div>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                    <span style={{ fontSize: '0.85rem', color: unreadCount > 0 ? '#1a2744' : '#555', fontWeight: unreadCount > 0 ? '600' : '400', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      Finder: {session.finder_session_id.substring(0, 12)}...
                    </span>
                    {session.status === 'closed' && (
                      <span style={{ fontSize: '0.7rem', padding: '2px 6px', background: '#e8ecf1', borderRadius: '4px', color: '#555', flexShrink: 0 }}>Closed</span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>

        {/* Active Chat Thread Area (Full-width on mobile when a conversation is selected) */}
        <div className="dash-inbox-thread">
          {activeSession ? (
            <div className="dash-inbox-thread-inner">
              <ChatWindow 
                key={activeSession.id} // Force re-mount on selection change
                tagId={activeSession.tag_id}
                scanId={null}
                userRole="owner"
                finderSessionId={activeSession.finder_session_id}
                ownerName="You"
                chatTitle={activeSession.tags?.assigned_to || 'Chat with Finder'}
                onBack={handleBackToList}
                onFinderMessagesRendered={handleFinderMessagesRendered}
              />
            </div>
          ) : (
            <div className="dash-inbox-empty-desktop">
              <span style={{ fontSize: '3rem', marginBottom: '16px', opacity: 0.5 }}>💬</span>
              <p>Select a conversation from the left to start chatting.</p>
            </div>
          )}
        </div>

      </div>
    </div>
  );
}
