import { useState, useEffect, useCallback } from 'react';
import { useMessageBus } from '../../../app/providers/MessageBusContext.tsx';
import type { Session } from '../../../domain/session/Session.ts';

interface Settings {
  mode: 'VISIBLE' | 'REGION';
}

export const useSession = () => {
  const messageBus = useMessageBus();
  const [session, setSession] = useState<Session | null>(null);
  const [settings, setSettings] = useState<Settings>({ mode: 'VISIBLE' });
  const [isActivatedGlobally, setIsActivatedGlobally] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  // `loading` starts true and only covers the first fetch; refreshes update in place.
  const fetchSession = useCallback(async () => {
    try {
      const res = await messageBus.request<{ success: boolean; data: { session: Session | null; settings: Settings; isActivatedGlobally: boolean } }>({
        type: 'GET_SESSION',
      });
      setSession(res.data.session);
      setSettings(res.data.settings);
      setIsActivatedGlobally(res.data.isActivatedGlobally ?? false);
      setError(null);
    } catch (err) {
      setError((err instanceof Error ? err.message : String(err)));
    } finally {
      setLoading(false);
    }
  }, [messageBus]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async fetch: state is set after the await, not synchronously
    fetchSession();

    const unsubUpdate = messageBus.listen('SESSION_UPDATED', () => {
      fetchSession();
    });
    const unsubRestore = messageBus.listen('SESSION_RESTORED', () => {
      fetchSession();
    });

    return () => {
      unsubUpdate();
      unsubRestore();
    };
  }, [messageBus, fetchSession]);

  const startSession = async (name: string): Promise<boolean> => {
    try {
      setError(null);
      const response = await messageBus.request<{ data: { session: Session } }>({
        type: 'START_SESSION',
        name,
      });
      setSession(response.data.session);
      return true;
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err));
      if (msg.includes('SESSION_ACTIVE') || msg.toLowerCase().includes('already active')) {
        return false;
      }
      setError(msg);
      throw err;
    }
  };

  const confirmOverwrite = async (name: string): Promise<void> => {
    try {
      setError(null);
      const response = await messageBus.request<{ data: { session: Session } }>({
        type: 'CONFIRM_OVERWRITE',
        name,
      });
      setSession(response.data.session);
    } catch (err) {
      setError((err instanceof Error ? err.message : String(err)));
      throw err;
    }
  };

  const endSession = async (): Promise<void> => {
    try {
      setError(null);
      await messageBus.request<void>({
        type: 'END_SESSION',
      });
      setSession(null);
    } catch (err) {
      setError((err instanceof Error ? err.message : String(err)));
    }
  };

  const setCaptureMode = async (mode: 'VISIBLE' | 'REGION'): Promise<void> => {
    try {
      setError(null);
      const response = await messageBus.request<{ data: { mode: Settings['mode'] } }>({
        type: 'SET_CAPTURE_MODE',
        mode,
      });
      setSettings({ mode: response.data.mode });
    } catch (err) {
      setError((err instanceof Error ? err.message : String(err)));
    }
  };

  return {
    session,
    settings,
    isActivatedGlobally,
    loading,
    error,
    startSession,
    confirmOverwrite,
    endSession,
    setCaptureMode,
    refreshSession: fetchSession,
  };
};
