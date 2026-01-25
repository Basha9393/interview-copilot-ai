import { 
  collection, 
  doc, 
  addDoc, 
  updateDoc, 
  getDoc, 
  getDocs, 
  query, 
  where, 
  orderBy, 
  limit,
  Timestamp,
  deleteDoc,
  onSnapshot,
  writeBatch,
  serverTimestamp
} from 'firebase/firestore';
import { ref, uploadBytes, getDownloadURL, deleteObject } from 'firebase/storage';
import { db, storage } from '../firebase-config';
import { Session, PauseEvent, RegeneratedAnswer, ChatMessage, UsageLogEntry, TranscriptEntry } from '../types';

export class FirestoreService {
  private userId: string;
  private isAvailable: boolean;

  constructor(userId?: string) {
    this.isAvailable = !!db;
    this.userId = userId || this.getOrCreateUserId();
  }

  private getOrCreateUserId(): string {
    let userId = localStorage.getItem('firebase-user-id');
    if (!userId) {
      userId = `user-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
      localStorage.setItem('firebase-user-id', userId);
    }
    return userId;
  }

  // Check if Firestore is available
  isReady(): boolean {
    return this.isAvailable;
  }

  // Session Management
  async createSession(sessionData: Partial<Session>): Promise<string> {
    if (!this.isAvailable) {
      // Return a local session ID when Firestore is not available
      // This allows the app to work without Firebase configuration
      const localSessionId = `local-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
      console.log('📦 Creating local session (Firestore not configured):', localSessionId);
      return localSessionId;
    }

    const sessionRef = collection(db, 'users', this.userId, 'sessions');
    const docRef = await addDoc(sessionRef, {
      ...sessionData,
      userId: this.userId,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
      pauseEvents: sessionData.pauseEvents || []
    });
    return docRef.id;
  }

  async updateSession(sessionId: string, updates: Partial<Session>): Promise<void> {
    if (!this.isAvailable) {
      // Silently ignore updates for local sessions
      return;
    }

    const sessionRef = doc(db, 'users', this.userId, 'sessions', sessionId);
    const updateData: any = {
      ...updates,
      updatedAt: Timestamp.now()
    };
    
    // Convert number timestamps to Firestore Timestamps if needed
    if (updates.startTime && typeof updates.startTime === 'number') {
      updateData.startTime = Timestamp.fromMillis(updates.startTime);
    }
    if (updates.endTime !== undefined) {
      updateData.endTime = updates.endTime ? Timestamp.fromMillis(updates.endTime) : null;
    }
    if (updates.createdAt && typeof updates.createdAt === 'number') {
      updateData.createdAt = Timestamp.fromMillis(updates.createdAt);
    }
    
    await updateDoc(sessionRef, updateData);
  }

  async getSession(sessionId: string): Promise<Session | null> {
    if (!this.isAvailable) return null;

    const sessionRef = doc(db, 'users', this.userId, 'sessions', sessionId);
    const snapshot = await getDoc(sessionRef);
    
    if (!snapshot.exists()) return null;
    
    const data = snapshot.data();
    return this.convertFirestoreSession(data, snapshot.id);
  }

  async getAllSessions(filters?: {
    status?: string;
    limit?: number;
  }): Promise<Session[]> {
    if (!this.isAvailable) return [];

    const sessionsRef = collection(db, 'users', this.userId, 'sessions');
    let q = query(sessionsRef, orderBy('startTime', 'desc'));
    
    if (filters?.status) {
      q = query(q, where('status', '==', filters.status));
    }
    
    if (filters?.limit) {
      q = query(q, limit(filters.limit));
    }
    
    const snapshot = await getDocs(q);
    return snapshot.docs.map(doc => this.convertFirestoreSession(doc.data(), doc.id));
  }

  private convertFirestoreSession(data: any, id: string): Session {
    return {
      id,
      startTime: data.startTime?.toMillis?.() || data.startTime || Date.now(),
      endTime: data.endTime?.toMillis?.() || data.endTime || null,
      duration: data.duration || 0,
      status: data.status || 'ended',
      context: data.context || { role: '', domain: '', resumeSummary: '', jdSummary: '' },
      stats: data.stats || { totalCost: 0, messageCount: 0, regenerationCount: 0 },
      pauseEvents: data.pauseEvents || [],
      createdAt: data.createdAt?.toMillis?.() || data.createdAt || Date.now(),
      updatedAt: data.updatedAt?.toMillis?.() || data.updatedAt || Date.now()
    };
  }

  // Real-time session updates
  subscribeToSession(sessionId: string, callback: (session: Session | null) => void): () => void {
    if (!this.isAvailable) {
      return () => {};
    }

    const sessionRef = doc(db, 'users', this.userId, 'sessions', sessionId);
    return onSnapshot(sessionRef, (snapshot) => {
      if (snapshot.exists()) {
        callback(this.convertFirestoreSession(snapshot.data(), snapshot.id));
      } else {
        callback(null);
      }
    });
  }

  // Messages
  async addMessage(sessionId: string, message: Omit<ChatMessage, 'id'>): Promise<string> {
    if (!this.isAvailable) {
      // Fallback: generate local ID
      return `local-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    }

    const messagesRef = collection(db, 'users', this.userId, 'sessions', sessionId, 'messages');
    const docRef = await addDoc(messagesRef, {
      ...message,
      sessionId,
      timestamp: Timestamp.fromMillis(message.timestamp || Date.now())
    });
    return docRef.id;
  }

  async getMessages(sessionId: string): Promise<ChatMessage[]> {
    if (!this.isAvailable) return [];

    const messagesRef = collection(db, 'users', this.userId, 'sessions', sessionId, 'messages');
    const q = query(messagesRef, orderBy('timestamp', 'asc'));
    const snapshot = await getDocs(q);
    
    return snapshot.docs.map(doc => {
      const data = doc.data();
      return {
        id: doc.id,
        role: data.role,
        text: data.text,
        image: data.image || data.imageData,
        timestamp: data.timestamp?.toMillis?.() || data.timestamp || Date.now(),
        isGenerating: data.isGenerating || false
      } as ChatMessage;
    });
  }

  // Batch add messages (for efficiency)
  async batchAddMessages(sessionId: string, messages: Omit<ChatMessage, 'id'>[]): Promise<void> {
    if (!this.isAvailable || messages.length === 0) {
      // Silently ignore for local sessions
      return;
    }

    const batch = writeBatch(db);
    const messagesRef = collection(db, 'users', this.userId, 'sessions', sessionId, 'messages');
    
    messages.forEach(message => {
      const docRef = doc(messagesRef);
      batch.set(docRef, {
        ...message,
        sessionId,
        timestamp: Timestamp.fromMillis(message.timestamp || Date.now())
      });
    });
    
    await batch.commit();
  }

  // Usage Logs
  async addUsageLog(sessionId: string, log: UsageLogEntry): Promise<string> {
    if (!this.isAvailable) {
      return `local-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    }

    const logsRef = collection(db, 'users', this.userId, 'sessions', sessionId, 'usage_logs');
    const docRef = await addDoc(logsRef, {
      ...log,
      sessionId,
      timestamp: Timestamp.fromMillis(log.timestamp)
    });
    return docRef.id;
  }

  async getUsageLogs(sessionId: string): Promise<UsageLogEntry[]> {
    if (!this.isAvailable) return [];

    const logsRef = collection(db, 'users', this.userId, 'sessions', sessionId, 'usage_logs');
    const q = query(logsRef, orderBy('timestamp', 'desc'));
    const snapshot = await getDocs(q);
    
    return snapshot.docs.map(doc => {
      const data = doc.data();
      return {
        id: doc.id,
        timestamp: data.timestamp?.toMillis?.() || data.timestamp || Date.now(),
        provider: data.provider,
        type: data.type,
        model: data.model,
        details: data.details,
        cost: data.cost
      } as UsageLogEntry;
    });
  }

  // Cloud Storage for images/large files
  async uploadImage(sessionId: string, file: File | Blob, filename: string): Promise<string> {
    if (!this.isAvailable || !storage) {
      throw new Error('Cloud Storage not available');
    }

    const storageRef = ref(storage, `users/${this.userId}/sessions/${sessionId}/images/${filename}`);
    await uploadBytes(storageRef, file);
    return await getDownloadURL(storageRef);
  }

  async deleteImage(imageUrl: string): Promise<void> {
    if (!this.isAvailable || !storage) return;

    try {
      const imageRef = ref(storage, imageUrl);
      await deleteObject(imageRef);
    } catch (error) {
      console.warn('Failed to delete image:', error);
    }
  }

  // Regenerated Answers
  async addRegeneratedAnswer(sessionId: string, answer: RegeneratedAnswer): Promise<string> {
    if (!this.isAvailable) {
      return `local-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    }

    const answersRef = collection(db, 'users', this.userId, 'sessions', sessionId, 'regenerated_answers');
    const docRef = await addDoc(answersRef, {
      ...answer,
      sessionId,
      regeneratedAt: Timestamp.fromMillis(answer.regeneratedAt)
    });
    return docRef.id;
  }

  // Transcription Logs
  async addTranscriptEntry(sessionId: string, entry: TranscriptEntry): Promise<string> {
    if (!this.isAvailable) {
      return `local-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    }

    const transcriptsRef = collection(db, 'users', this.userId, 'sessions', sessionId, 'transcripts');
    const docRef = await addDoc(transcriptsRef, {
      ...entry,
      sessionId,
      timestamp: Timestamp.fromMillis(entry.timestamp)
    });
    return docRef.id;
  }

  async getTranscriptEntries(sessionId: string): Promise<TranscriptEntry[]> {
    if (!this.isAvailable) return [];

    const transcriptsRef = collection(db, 'users', this.userId, 'sessions', sessionId, 'transcripts');
    const q = query(transcriptsRef, orderBy('timestamp', 'asc'));
    const snapshot = await getDocs(q);
    
    return snapshot.docs.map(doc => {
      const data = doc.data();
      return {
        id: doc.id,
        speaker: data.speaker,
        text: data.text,
        timestamp: data.timestamp?.toMillis?.() || data.timestamp || Date.now()
      } as TranscriptEntry;
    });
  }

  // Delete session
  async deleteSession(sessionId: string): Promise<void> {
    if (!this.isAvailable) return;

    const sessionRef = doc(db, 'users', this.userId, 'sessions', sessionId);
    await deleteDoc(sessionRef);
    // Note: Firestore security rules should handle cascade delete of subcollections
  }
}
