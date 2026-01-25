import { useState, useEffect, useCallback, useRef } from 'react';
import { FirestoreService } from '../services/firestore-service';
import { Session, ChatMessage, UsageLogEntry, RegeneratedAnswer, TranscriptEntry } from '../types';

export function useFirestore() {
  const [service] = useState(() => new FirestoreService());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isAvailable, setIsAvailable] = useState(false);

  useEffect(() => {
    setIsAvailable(service.isReady());
  }, [service]);

  const createSession = useCallback(async (sessionData: Partial<Session>): Promise<string> => {
    setLoading(true);
    setError(null);
    try {
      const sessionId = await service.createSession(sessionData);
      return sessionId;
    } catch (err: any) {
      setError(err.message);
      throw err;
    } finally {
      setLoading(false);
    }
  }, [service]);

  const updateSession = useCallback(async (sessionId: string, updates: Partial<Session>): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      await service.updateSession(sessionId, updates);
    } catch (err: any) {
      setError(err.message);
      throw err;
    } finally {
      setLoading(false);
    }
  }, [service]);

  const getSession = useCallback(async (sessionId: string): Promise<Session | null> => {
    setLoading(true);
    setError(null);
    try {
      return await service.getSession(sessionId);
    } catch (err: any) {
      setError(err.message);
      return null;
    } finally {
      setLoading(false);
    }
  }, [service]);

  const getAllSessions = useCallback(async (filters?: { status?: string; limit?: number }): Promise<Session[]> => {
    setLoading(true);
    setError(null);
    try {
      return await service.getAllSessions(filters);
    } catch (err: any) {
      setError(err.message);
      return [];
    } finally {
      setLoading(false);
    }
  }, [service]);

  const addMessage = useCallback(async (sessionId: string, message: Omit<ChatMessage, 'id'>): Promise<string> => {
    try {
      return await service.addMessage(sessionId, message);
    } catch (err: any) {
      setError(err.message);
      throw err;
    }
  }, [service]);

  const getMessages = useCallback(async (sessionId: string): Promise<ChatMessage[]> => {
    setLoading(true);
    try {
      return await service.getMessages(sessionId);
    } catch (err: any) {
      setError(err.message);
      return [];
    } finally {
      setLoading(false);
    }
  }, [service]);

  const batchAddMessages = useCallback(async (sessionId: string, messages: Omit<ChatMessage, 'id'>[]): Promise<void> => {
    try {
      await service.batchAddMessages(sessionId, messages);
    } catch (err: any) {
      setError(err.message);
      throw err;
    }
  }, [service]);

  const addUsageLog = useCallback(async (sessionId: string, log: UsageLogEntry): Promise<string> => {
    try {
      return await service.addUsageLog(sessionId, log);
    } catch (err: any) {
      setError(err.message);
      throw err;
    }
  }, [service]);

  const getUsageLogs = useCallback(async (sessionId: string): Promise<UsageLogEntry[]> => {
    try {
      return await service.getUsageLogs(sessionId);
    } catch (err: any) {
      setError(err.message);
      return [];
    }
  }, [service]);

  const uploadImage = useCallback(async (sessionId: string, file: File | Blob, filename: string): Promise<string> => {
    setLoading(true);
    try {
      return await service.uploadImage(sessionId, file, filename);
    } catch (err: any) {
      setError(err.message);
      throw err;
    } finally {
      setLoading(false);
    }
  }, [service]);

  const addRegeneratedAnswer = useCallback(async (sessionId: string, answer: RegeneratedAnswer): Promise<string> => {
    try {
      return await service.addRegeneratedAnswer(sessionId, answer);
    } catch (err: any) {
      setError(err.message);
      throw err;
    }
  }, [service]);

  const deleteSession = useCallback(async (sessionId: string): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      await service.deleteSession(sessionId);
    } catch (err: any) {
      setError(err.message);
      throw err;
    } finally {
      setLoading(false);
    }
  }, [service]);

  const subscribeToSession = useCallback((sessionId: string, callback: (session: Session | null) => void): (() => void) => {
    return service.subscribeToSession(sessionId, callback);
  }, [service]);

  const addTranscriptEntry = useCallback(async (sessionId: string, entry: TranscriptEntry): Promise<string> => {
    try {
      return await service.addTranscriptEntry(sessionId, entry);
    } catch (err: any) {
      setError(err.message);
      throw err;
    }
  }, [service]);

  const getTranscriptEntries = useCallback(async (sessionId: string): Promise<TranscriptEntry[]> => {
    try {
      return await service.getTranscriptEntries(sessionId);
    } catch (err: any) {
      setError(err.message);
      return [];
    }
  }, [service]);

  return {
    createSession,
    updateSession,
    getSession,
    getAllSessions,
    addMessage,
    getMessages,
    batchAddMessages,
    addUsageLog,
    getUsageLogs,
    uploadImage,
    addRegeneratedAnswer,
    deleteSession,
    subscribeToSession,
    addTranscriptEntry,
    getTranscriptEntries,
    loading,
    error,
    isAvailable
  };
}
