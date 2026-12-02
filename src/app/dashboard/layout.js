'use client';

import { useState, useEffect, useMemo } from 'react';
import { createClient } from '@/lib/supabase/client';
import { useRouter, usePathname } from 'next/navigation';
import Link from 'next/link';
import {
  DashboardNotificationsProvider,
  useDashboardNotifications,
} from './DashboardNotifications';
import './dashboard.css';

function DashboardShell({ profile, onLogout, children }) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const pathname = usePathname();
  const {
    unreadChatCount,
    unreadScanCount,
    soundMuted,
    toggleSoundMuted,
  } = useDashboardNotifications();

  const isActiveSubscriber = profile?.plan_status === 'active' && !!profile?.subscription_id;
  const totalUnread = unreadChatCount + unreadScanCount;

  const navItems = [
    { href: '/dashboard', label: 'Dashboard', icon: '🏠', badge: 0 },
    { href: '/dashboard/tags', label: 'My Tags', icon: '🏷️', badge: 0 },
    { href: isActiveSubscriber ? '/dashboard/order' : '/#pricing', label: 'Order Hardware', icon: '🛒', badge: 0 },
    { href: '/dashboard/alerts', label: 'Scan Alerts', icon: '🔔', badge: unreadScanCount, badgeKind: 'scan' },
    { href: '/dashboard/chat', label: 'Inbox (Chats)', icon: '💬', badge: unreadChatCount, badgeKind: 'chat' },
    { href: '/dashboard/subscription', label: 'My Plan', icon: '💳', badge: 0 },
    { href: '/dashboard/profile', label: 'Profile', icon: '👤', badge: 0 },
  ];

  const isActive = (href) => {
    if (href === '/dashboard') return pathname === '/dashboard';
    return pathname.startsWith(href);
  };

  return (
    <div className="dash-layout">
      {/* Mobile overlay */}
      {sidebarOpen && (
        <div className="dash-overlay" onClick={() => setSidebarOpen(false)} />
      )}

      {/* Sidebar */}
      <aside className={`dash-sidebar ${sidebarOpen ? 'open' : ''}`}>
        <div className="dash-sidebar-header">
          <Link href="/" className="dash-logo">
            <span className="dash-logo-orange">Back2Me</span>
            <span className="dash-logo-navy">GLOBAL</span>
          </Link>
          <button className="dash-sidebar-close" onClick={() => setSidebarOpen(false)}>
            ✕
          </button>
        </div>

        <nav className="dash-nav">
          <Link href="/" className="dash-nav-item" style={{ marginBottom: '16px', background: '#f8f9fb', border: '1px solid #e8ecf1' }}>
            <span className="dash-nav-icon">←</span>
            <span className="dash-nav-label">Back to Main Site</span>
          </Link>
          {navItems.map(item => (
            <Link
              key={item.href}
              href={item.href}
              className={`dash-nav-item ${isActive(item.href) ? 'active' : ''}`}
              onClick={() => setSidebarOpen(false)}
            >
              <span className="dash-nav-icon">{item.icon}</span>
              <span className="dash-nav-label">{item.label}</span>
              {item.badge > 0 && (
                <span
                  className={`dash-nav-badge ${item.badgeKind === 'scan' ? 'dash-nav-badge-scan' : 'dash-nav-badge-chat'}`}
                  aria-label={`${item.badge} unread ${item.label}`}
                >
                  {item.badge > 99 ? '99+' : item.badge}
                </span>
              )}
            </Link>
          ))}
          {profile && ['admin', 'support'].includes(profile.role) && (
            <Link
              href="/admin"
              className="dash-nav-item"
              style={{ marginTop: '16px', background: '#fff1f2', color: '#be123c', border: '1px solid #fecdd3', fontWeight: 'bold' }}
              onClick={() => setSidebarOpen(false)}
            >
              <span className="dash-nav-icon">🛡️</span>
              <span className="dash-nav-label">Admin Panel</span>
            </Link>
          )}
        </nav>

        <div className="dash-sidebar-footer">
          <div className="dash-user-card">
            <div className="dash-user-avatar">
              {profile?.name?.charAt(0)?.toUpperCase() || '?'}
            </div>
            <div className="dash-user-info">
              <span className="dash-user-name">{profile?.name || 'Loading...'}</span>
              <span className="dash-user-plan">{profile?.plan || 'starter'} plan</span>
            </div>
          </div>
          <button className="dash-logout-btn" onClick={onLogout}>
            Sign Out
          </button>
        </div>
      </aside>

      {/* Main content */}
      <main className="dash-main">
        <header className="dash-topbar">
          <button
            className="dash-menu-btn"
            onClick={() => setSidebarOpen(true)}
            aria-label={totalUnread > 0 ? `Open menu (${totalUnread} unread alerts)` : 'Open menu'}
          >
            ☰
            {totalUnread > 0 && (
              <span className="dash-menu-badge" aria-hidden="true">
                {totalUnread > 99 ? '99+' : totalUnread}
              </span>
            )}
          </button>
          <div className="dash-topbar-right">
            <button
              type="button"
              className={`dash-sound-btn ${soundMuted ? 'muted' : ''}`}
              onClick={toggleSoundMuted}
              title={soundMuted ? 'Notification sounds muted — click to unmute' : 'Notification sounds enabled — click to mute'}
              aria-pressed={soundMuted}
            >
              <span aria-hidden="true">{soundMuted ? '🔕' : '🔔'}</span>
              <span className="dash-sound-label">{soundMuted ? 'Muted' : 'Sound On'}</span>
            </button>
            <span className="dash-greeting">
              {profile?.name ? `Welcome, ${profile.name.split(' ')[0]}` : ''}
            </span>
          </div>
        </header>
        <div className={`dash-content${pathname.startsWith('/dashboard/chat') ? ' dash-content-inbox' : ''}`}>
          {children}
        </div>
      </main>
    </div>
  );
}

export default function DashboardLayout({ children }) {
  const [user, setUser] = useState(null);
  const [profile, setProfile] = useState(null);
  const router = useRouter();
  const supabase = useMemo(() => createClient(), []);

  useEffect(() => {
    const getUser = async () => {
      const { data: { user: authUser } } = await supabase.auth.getUser();
      if (authUser) {
        setUser(authUser);
        const { data } = await supabase
          .from('profiles')
          .select('*')
          .eq('id', authUser.id)
          .single();
        if (data) setProfile(data);
      }
    };
    getUser();
  }, [supabase]);

  const handleLogout = async () => {
    await supabase.auth.signOut();
    router.push('/');
  };

  return (
    <DashboardNotificationsProvider user={user}>
      <DashboardShell profile={profile} onLogout={handleLogout}>
        {children}
      </DashboardShell>
    </DashboardNotificationsProvider>
  );
}
