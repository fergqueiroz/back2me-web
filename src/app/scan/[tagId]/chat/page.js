'use client';

import { useState, useEffect } from 'react';
import { useParams } from 'next/navigation';
import ChatWindow from '@/app/components/chat/ChatWindow';

export default function FinderChatPage() {
  const params = useParams();
  const [tag, setTag] = useState(null);
  const [sessionReady, setSessionReady] = useState(false);
  const [loadError, setLoadError] = useState('');

  useEffect(() => {
    let active = true;

    async function init() {
      try {
        const res = await fetch('/api/scan/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ identifier: params.tagId, recordScan: false }),
        });
        const data = await res.json().catch(() => ({}));
        if (!active) return;

        if (res.status === 403 && data?.status) {
          setTag({ id: params.tagId, status: data.status, owner_first_name: 'The Owner' });
          return;
        }

        if (!res.ok || !data?.tagId) {
          setLoadError(data.error || 'Tag not found.');
          return;
        }

        setTag({
          id: data.tagId,
          status: data.status || 'active',
          owner_first_name: data.ownerFirstName || 'The Owner',
        });
        setSessionReady(true);
      } catch {
        if (active) setLoadError('Could not initialize secure chat session.');
      }
    }

    init();
    return () => { active = false; };
  }, [params.tagId]);

  if (loadError) {
    return (
      <div className="scan-public-page">
        <div className="scan-container text-center">
          <h2>{loadError}</h2>
        </div>
      </div>
    );
  }

  if (!tag) return <div className="scan-public-page"><div className="dash-spinner" style={{ margin: 'auto' }} /></div>;
  if (tag.status === 'deactivated') return <div className="scan-public-page"><div className="scan-container text-center"><h2>This tag has been permanently deactivated.</h2><p>Communication with the owner is permanently disabled.</p></div></div>;
  if (tag.status !== 'active') return <div className="scan-public-page">Tag inactive.</div>;
  if (!sessionReady) return <div className="scan-public-page"><div className="dash-spinner" style={{ margin: 'auto' }} /></div>;

  const ownerName = tag.owner_first_name || 'The Owner';

  return (
    <div className="scan-public-page" style={{ padding: '0', height: '100vh' }}>
      <div className="scan-container" style={{ height: '100%', maxWidth: '600px', display: 'flex', flexDirection: 'column' }}>
        <ChatWindow
          tagId={tag.id}
          scanId={null}
          userRole="finder"
          finderSessionId={null}
          ownerName={ownerName}
        />
      </div>
    </div>
  );
}
