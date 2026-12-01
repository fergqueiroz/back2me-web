'use client';

import { useEffect, useRef } from 'react';

export default function ScanClientHandler({ tagId }) {
  const recorded = useRef(false);

  useEffect(() => {
    if (recorded.current || !tagId) return;
    recorded.current = true;

    async function establishSession(lat, lng) {
      try {
        await fetch('/api/scan/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({
            identifier: tagId,
            latitude: lat,
            longitude: lng,
            recordScan: true,
          }),
        });
      } catch (error) {
        console.error('Failed to establish scan session:', error);
      }
    }

    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (position) => {
          establishSession(position.coords.latitude, position.coords.longitude);
        },
        () => {
          establishSession(null, null);
        },
        { timeout: 5000, maximumAge: 60000 }
      );
    } else {
      establishSession(null, null);
    }
  }, [tagId]);

  return null;
}
