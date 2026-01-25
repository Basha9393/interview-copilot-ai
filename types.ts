
export interface CopilotContext {
  resume: string;
  jobDescription: string;
  domain: string;
  role: string;
  responseLength: number; // 0 (Concise) to 100 (Comprehensive)
  additionalContext: string;
}

export interface TranscriptEntry {
  id: string;
  speaker: 'Interviewer' | 'Candidate' | 'System';
  text: string;
  timestamp: number;
}

export interface CopilotSuggestion {
  id: string;
  question: string;
  answer: string;
  tips: string[];
  timestamp: number;
}

export interface UsageStats {
  inputTokens: number;
  outputTokens: number;
  audioSeconds: number;
  totalCost: number;
  requestCount: number;
}

export interface UsageLogEntry {
  id: string;
  timestamp: number;
  provider: 'gemini' | 'openai';
  type: string; // e.g., "Completion", "Transcription"
  model: string;
  details: string; // e.g. "150 tokens" or "10s audio"
  cost: number;
}

export interface SessionUsage {
  gemini: UsageStats;
  openai: UsageStats;
  logs: UsageLogEntry[];
}

// Session Management Types
export interface Session {
  id: string;
  startTime: number;
  endTime: number | null;
  duration: number; // milliseconds (active time, excluding pauses)
  status: 'active' | 'paused' | 'ended';
  context: {
    role: string;
    domain: string;
    resumeSummary: string; // First 200 chars only
    jdSummary: string; // First 200 chars only
  };
  stats: {
    totalCost: number;
    messageCount: number;
    regenerationCount: number;
  };
  pauseEvents: PauseEvent[];
  createdAt: number;
  updatedAt: number;
}

export interface PauseEvent {
  id: string;
  pausedAt: number;
  resumedAt: number | null;
  duration: number; // milliseconds
}

export interface RegeneratedAnswer {
  id: string;
  originalMessageId: string;
  regeneratedAt: number;
  newAnswer: string;
}
