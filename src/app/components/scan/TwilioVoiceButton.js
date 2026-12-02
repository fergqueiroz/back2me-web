'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { Device } from '@twilio/voice-sdk';

export default function TwilioVoiceButton({ tagId, ownerName }) {
  const [callStatus, setCallStatus] = useState('idle'); // idle | connecting | ringing | in-progress | disconnected
  const [callDuration, setCallDuration] = useState(0);
  const [errorMessage, setErrorMessage] = useState('');

  const deviceRef = useRef(null);
  const callRef = useRef(null);
  const timerRef = useRef(null);
  const resetTimeoutRef = useRef(null);
  const isStartingRef = useRef(false);
  const isCleaningUpRef = useRef(false);
  const mountedRef = useRef(true);

  const stopDurationTimer = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const clearResetTimer = useCallback(() => {
    if (resetTimeoutRef.current) {
      clearTimeout(resetTimeoutRef.current);
      resetTimeoutRef.current = null;
    }
  }, []);

  const teardownTwilioResources = useCallback(() => {
    stopDurationTimer();

    const activeCall = callRef.current;
    callRef.current = null;
    if (activeCall) {
      try {
        activeCall.disconnect();
      } catch {
        // Ignore teardown errors if call is already closed
      }
    }

    const activeDevice = deviceRef.current;
    deviceRef.current = null;
    if (activeDevice) {
      try {
        activeDevice.destroy();
      } catch {
        // Ignore teardown errors if device is already destroyed
      }
    }
  }, [stopDurationTimer]);

  const cleanupCall = useCallback(
    ({ resetImmediately = false } = {}) => {
      if (isCleaningUpRef.current) return;
      isCleaningUpRef.current = true;
      isStartingRef.current = false;

      clearResetTimer();
      teardownTwilioResources();

      if (mountedRef.current) {
        if (resetImmediately) {
          setCallStatus('idle');
          setCallDuration(0);
        } else {
          setCallStatus('disconnected');
          resetTimeoutRef.current = setTimeout(() => {
            resetTimeoutRef.current = null;
            if (mountedRef.current) {
              setCallStatus('idle');
              setCallDuration(0);
            }
          }, 3000);
        }
      }

      isCleaningUpRef.current = false;
    },
    [clearResetTimer, teardownTwilioResources]
  );

  // Clean up timers, active call, and Twilio Device if component unmounts
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearResetTimer();
      teardownTwilioResources();
    };
  }, [clearResetTimer, teardownTwilioResources]);

  const handleStartCall = async () => {
    if (isStartingRef.current || callStatus !== 'idle') return;
    isStartingRef.current = true;
    clearResetTimer();
    setErrorMessage('');
    setCallDuration(0);
    setCallStatus('connecting');

    try {
      // 1. Request short-lived Twilio Voice JWT + bound call authorization token
      const res = await fetch('/api/voice/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ tagId }),
      });
      const data = await res.json().catch(() => ({}));

      if (!mountedRef.current) {
        isStartingRef.current = false;
        return;
      }

      if (!res.ok || !data?.token || !data?.callAuth) {
        throw new Error(
          data?.error || 'Unable to start the call right now. Please try the website chat.'
        );
      }

      // 2. Initialize Twilio Voice Device using ref to avoid stale closures
      const twilioDevice = new Device(data.token, {
        codecPreferences: ['opus', 'pcmu'],
        fakeLocalDTMF: true,
        enableRingingState: true,
      });
      deviceRef.current = twilioDevice;

      twilioDevice.on('error', () => {
        if (mountedRef.current) {
          setErrorMessage('The voice connection was interrupted. Please try again or use the website chat.');
        }
        cleanupCall({ resetImmediately: true });
      });

      // 3. Place masked outbound call with cryptographically bound callAuth token
      const activeCall = await twilioDevice.connect({
        params: {
          tagId,
          callAuth: data.callAuth,
        },
      });

      if (!mountedRef.current) {
        try {
          activeCall.disconnect();
        } catch {
          // Ignore unmount disconnect error
        }
        teardownTwilioResources();
        return;
      }

      callRef.current = activeCall;
      isStartingRef.current = false;

      activeCall.on('ringing', () => {
        if (mountedRef.current) {
          setCallStatus('ringing');
        }
      });

      activeCall.on('accept', () => {
        if (!mountedRef.current) return;
        setCallStatus('in-progress');
        stopDurationTimer();
        timerRef.current = setInterval(() => {
          if (mountedRef.current) {
            setCallDuration((prev) => prev + 1);
          }
        }, 1000);
      });

      activeCall.on('disconnect', () => {
        cleanupCall();
      });

      activeCall.on('cancel', () => {
        cleanupCall();
      });

      activeCall.on('reject', () => {
        if (mountedRef.current) {
          setErrorMessage('The call was not answered. You can try again or send a message in chat.');
        }
        cleanupCall();
      });

      activeCall.on('error', () => {
        if (mountedRef.current) {
          setErrorMessage('Unable to complete the call. Please check microphone permissions or use chat.');
        }
        cleanupCall({ resetImmediately: true });
      });
    } catch (err) {
      if (mountedRef.current) {
        setErrorMessage(
          err?.message ||
            'Unable to start the call. Please make sure microphone permissions are enabled.'
        );
      }
      cleanupCall({ resetImmediately: true });
    }
  };

  const handleEndCall = () => {
    cleanupCall();
  };

  const formatTime = (seconds) => {
    const m = Math.floor(seconds / 60).toString().padStart(2, '0');
    const s = (seconds % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
  };

  const errorBanner = errorMessage ? (
    <div
      role="alert"
      style={{
        marginTop: '8px',
        padding: '10px 14px',
        borderRadius: '10px',
        background: '#fef2f2',
        border: '1px solid #fecaca',
        color: '#991b1b',
        fontSize: '0.85rem',
        lineHeight: 1.4,
        textAlign: 'left',
      }}
    >
      {errorMessage}
    </div>
  ) : null;

  if (callStatus === 'idle') {
    return (
      <div>
        <button
          type="button"
          onClick={handleStartCall}
          className="btn scan-btn-main"
          style={{ marginTop: '12px', background: '#16a34a', color: '#fff', width: '100%' }}
        >
          <span style={{ fontSize: '1.4rem' }}>📞</span>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', marginLeft: '8px' }}>
            <span style={{ fontWeight: 'bold' }}>Call {ownerName} (Masked)</span>
            <span style={{ fontSize: '0.75rem', opacity: 0.9, fontWeight: 'normal' }}>
              Free Internet Call. 100% Secure.
            </span>
          </div>
        </button>
        {errorBanner}
      </div>
    );
  }

  if (callStatus === 'connecting') {
    return (
      <div>
        <div
          className="btn scan-btn-main"
          style={{
            marginTop: '12px',
            background: '#1e293b',
            color: '#fff',
            cursor: 'default',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            paddingRight: '16px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center' }}>
            <span style={{ fontSize: '1.4rem' }}>⏳</span>
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', marginLeft: '8px' }}>
              <span style={{ fontWeight: 'bold' }}>Connecting call...</span>
              <span style={{ fontSize: '0.75rem', opacity: 0.9, fontWeight: 'normal' }}>
                Setting up your private call
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={handleEndCall}
            style={{
              background: '#ef4444',
              color: 'white',
              border: 'none',
              padding: '8px 16px',
              borderRadius: '12px',
              fontWeight: 'bold',
              cursor: 'pointer',
            }}
          >
            Cancel
          </button>
        </div>
        {errorBanner}
      </div>
    );
  }

  if (callStatus === 'ringing') {
    return (
      <div>
        <div
          className="btn scan-btn-main"
          style={{
            marginTop: '12px',
            background: '#1a2744',
            color: '#fff',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            paddingRight: '16px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center' }}>
            <span style={{ fontSize: '1.4rem' }}>📞</span>
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', marginLeft: '12px' }}>
              <span style={{ fontWeight: 'bold', color: '#fbbf24' }}>Ringing...</span>
              <span style={{ fontSize: '0.8rem', opacity: 0.9, fontWeight: 'normal' }}>
                Waiting for {ownerName} to answer
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={handleEndCall}
            style={{
              background: '#ef4444',
              color: 'white',
              border: 'none',
              padding: '8px 16px',
              borderRadius: '12px',
              fontWeight: 'bold',
              cursor: 'pointer',
            }}
          >
            End
          </button>
        </div>
        {errorBanner}
      </div>
    );
  }

  return (
    <div>
      <div
        className="btn scan-btn-main"
        style={{
          marginTop: '12px',
          background: '#1a2744',
          color: '#fff',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          paddingRight: '16px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center' }}>
          <span style={{ fontSize: '1.4rem', animation: 'radar-ping 2s infinite' }}>🎧</span>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', marginLeft: '12px' }}>
            <span style={{ fontWeight: 'bold', color: '#4ade80' }}>
              {callStatus === 'in-progress' ? 'Connected' : 'Call Ended'}
            </span>
            <span style={{ fontSize: '0.85rem', opacity: 0.9, fontWeight: 'normal' }}>
              {callStatus === 'in-progress' ? `Duration: ${formatTime(callDuration)}` : 'Call finished'}
            </span>
          </div>
        </div>

        {callStatus === 'in-progress' && (
          <button
            type="button"
            onClick={handleEndCall}
            style={{
              background: '#ef4444',
              color: 'white',
              border: 'none',
              padding: '8px 16px',
              borderRadius: '12px',
              fontWeight: 'bold',
              cursor: 'pointer',
            }}
          >
            End
          </button>
        )}
      </div>
      {errorBanner}
    </div>
  );
}
