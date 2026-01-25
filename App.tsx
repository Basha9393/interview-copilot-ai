import React, { useState, useEffect, useRef, useCallback } from 'react';
import { flushSync } from 'react-dom';
import { 
  Mic, 
  Settings, 
  FileText, 
  Briefcase, 
  Zap, 
  MessageSquare, 
  History, 
  Trash2,
  AlertCircle,
  Play,
  Square,
  Monitor,
  User,
  Sparkles,
  RefreshCw,
  Bot,
  X,
  Volume2,
  Cpu,
  Key,
  Target,
  Layers,
  Globe,
  Upload,
  Loader2,
  PieChart,
  DollarSign,
  BarChart3,
  Send,
  Keyboard,
  RotateCcw,
  Minimize,
  Minimize2,
  Maximize2,
  Eye,
  MousePointer,
  Image as ImageIcon,
  X as XIcon,
  Camera
} from 'lucide-react';
import { GoogleGenAI, LiveServerMessage, Modality, GenerateContentResponse } from '@google/genai';
import { encodeWAV, transcribeAudioOpenAI, generateChatCompletionOpenAI } from './openai';
import { CopilotContext, SessionUsage, UsageStats, UsageLogEntry, Session, PauseEvent, RegeneratedAnswer } from './types';
import { extractTextFromFile } from './fileParser';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { StealthMode } from './StealthMode';
import { useFirestore } from './hooks/useFirestore';
import { SessionTimer } from './components/SessionTimer';
import { DashboardTab } from './components/DashboardTab';

interface ChatMessage {
  id: string;
  role: 'interviewer' | 'copilot';
  text: string;
  timestamp: number;
  isGenerating?: boolean;
  image?: string; // Base64 image data URL
}

const TARGET_SAMPLE_RATE = 16000;

// --- VAD & Audio Engine Constants (match reference "flawless" flow) ---
const NOISE_FLOOR_THRESHOLD = 25;           // out of 255; below = silence
const SPEECH_ACTIVATION_THRESHOLD = 40;     // out of 255; above = active speech (avoids door slam / clicks)
const SILENCE_TIMER_MS_OPENAI = 800;        // OpenAI/Whisper: wait before commit (magic number for human speech)
const SILENCE_TIMER_MS_PUNCTUATION_END = 250;   // Gemini: ?.! → quick commit
const SILENCE_TIMER_MS_COMMA = 1200;        // Gemini: "," → user pausing, wait longer
const SILENCE_TIMER_MS_DEFAULT = 600;       // Gemini: no strong punctuation
const MIN_SPEECH_SAMPLES = 3200;            // ~0.2s at 16kHz; avoids processing clicks/pops

// Pricing Constants (Estimated)
const COSTS = {
  GEMINI_INPUT_PER_1M: 0.075,
  GEMINI_OUTPUT_PER_1M: 0.30,
  GPT4O_INPUT_PER_1M: 0.150, // GPT-4o-mini pricing (much cheaper!)
  GPT4O_OUTPUT_PER_1M: 0.600, // GPT-4o-mini pricing
  WHISPER_PER_MIN: 0.006
};

function containsNonLatin(text: string): boolean {
  // Expanded to include Cyrillic, Hebrew, Arabic, Thai, in addition to CJK and Indian scripts
  return /[\u0400-\u04FF\u0590-\u05FF\u0600-\u06FF\u0900-\u0DFF\u0E00-\u0E7F\u3000-\u9FFF\uAC00-\uD7AF]/.test(text);
}

/** Punctuation-aware timeout (ms) for Live-driven commit. Reference "flawless" flow. */
function getPunctuationTimeoutMs(trimmed: string): number {
  if (!trimmed || trimmed.length < 2) return SILENCE_TIMER_MS_DEFAULT;
  const last = trimmed.slice(-1);
  if (['?', '.', '!'].includes(last)) return SILENCE_TIMER_MS_PUNCTUATION_END;
  if (last === ',') return SILENCE_TIMER_MS_COMMA;
  return SILENCE_TIMER_MS_DEFAULT;
}

function encode(bytes: Uint8Array) {
  let binary = '';
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

// Helper to check if transcript is just the user reading the previous answer
function isSelfReflection(transcript: string, lastAnswer: string): boolean {
  if (!lastAnswer || !transcript) return false;
  
  const cleanTranscript = transcript.toLowerCase().replace(/[^\w\s]/g, '').trim();
  const cleanAnswer = lastAnswer.toLowerCase().replace(/[^\w\s]/g, '').trim();

  // If transcript is very short, don't filter (e.g. "Okay", "Yes")
  if (cleanTranscript.split(/\s+/).length < 4) return false;

  // Check for significant overlap
  if (cleanAnswer.includes(cleanTranscript)) return true;

  const tWords = cleanTranscript.split(/\s+/);
  const aWords = new Set(cleanAnswer.split(/\s+/));
  
  let matchCount = 0;
  for (const w of tWords) {
    if (aWords.has(w)) matchCount++;
  }

  return (matchCount / tWords.length) > 0.7;
}

// Helper to detect if a question seems complete
function isCompleteQuestion(text: string): boolean {
  const trimmed = text.trim();
  
  // Check for ending punctuation (strong signal)
  if (/[.?!]$/.test(trimmed)) return true;
  
  // Check for common question patterns
  const questionWords = ['what', 'why', 'how', 'when', 'where', 'who', 'which', 'can', 'could', 'would', 'should', 'is', 'are', 'do', 'does', 'did', 'tell', 'explain', 'describe'];
  const lowerText = trimmed.toLowerCase();
  const words = lowerText.split(/\s+/);
  
  // If it starts with a question word and has at least 5 words, likely complete
  if (questionWords.some(qw => words[0] === qw) && words.length >= 5) return true;
  
  // If it has a subject + verb structure and 6+ words, likely complete
  if (words.length >= 6) return true;
  
  // Otherwise, might be incomplete
  return false;
}

const resampleTo16k = (audioData: Float32Array, origSampleRate: number): Int16Array => {
  if (origSampleRate === TARGET_SAMPLE_RATE) {
    const res = new Int16Array(audioData.length);
    for (let i = 0; i < audioData.length; i++) {
       const s = Math.max(-1, Math.min(1, audioData[i]));
       res[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
    }
    return res;
  }

  const ratio = origSampleRate / TARGET_SAMPLE_RATE;
  const newLength = Math.round(audioData.length / ratio);
  const res = new Int16Array(newLength);
  
  for (let i = 0; i < newLength; i++) {
    const origIndex = i * ratio;
    const index1 = Math.floor(origIndex);
    const index2 = Math.min(index1 + 1, audioData.length - 1);
    const t = origIndex - index1;
    
    const val = audioData[index1] * (1 - t) + audioData[index2] * t;
    const s = Math.max(-1, Math.min(1, val));
    res[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
  }
  return res;
};

// Reusable File Upload Component
const FileUploadButton: React.FC<{ 
  onTextExtracted: (text: string) => void;
  onError: (msg: string) => void;
}> = ({ onTextExtracted, onError }) => {
  const [isParsing, setIsParsing] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setIsParsing(true);
    try {
      const text = await extractTextFromFile(file);
      onTextExtracted(text);
    } catch (err: any) {
      console.error(err);
      onError(err.message || 'Failed to parse file');
    } finally {
      setIsParsing(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  return (
    <>
      <input 
        type="file" 
        ref={fileInputRef}
        className="hidden" 
        accept=".pdf,.docx,.txt"
        onChange={handleFileChange}
      />
      <button 
        onClick={() => fileInputRef.current?.click()}
        disabled={isParsing}
        className="flex items-center gap-2 px-3 py-1.5 bg-[#222] hover:bg-[#2a2a2a] border border-[#333] rounded-lg text-xs font-medium text-slate-300 transition-all disabled:opacity-50"
      >
        {isParsing ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />}
        {isParsing ? 'Parsing...' : 'Upload File'}
      </button>
    </>
  );
};

const App: React.FC = () => {
  const [isCapturing, setIsCapturing] = useState(false);
  const [activeTab, setActiveTab] = useState<'setup' | 'copilot' | 'history' | 'usage'>('copilot');
  const [manualInput, setManualInput] = useState('');
  const [selectedImage, setSelectedImage] = useState<string | null>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editedText, setEditedText] = useState<string>('');
  const [isMiniMode, setIsMiniMode] = useState(false);
  const [isNanoMode, setIsNanoMode] = useState(false);
  const [sidebarHovered, setSidebarHovered] = useState(false);
  const [backgroundOpacity, setBackgroundOpacity] = useState(100);
  const [stealthCursorActive, setStealthCursorActive] = useState(false);
  const [stealthCursorMouseInside, setStealthCursorMouseInside] = useState(false);
  const [stealthCursorPos, setStealthCursorPos] = useState({ x: 0, y: 0 });
  const [screenInvisible, setScreenInvisible] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const stealthCursorPosRef = useRef({ x: 0, y: 0 });
  useEffect(() => { stealthCursorPosRef.current = stealthCursorPos; }, [stealthCursorPos]);
  
  // Load context from localStorage on mount
  const loadContextFromStorage = (): CopilotContext => {
    try {
      const stored = localStorage.getItem('copilot-context');
      if (stored) {
        const parsed = JSON.parse(stored);
        return {
          resume: parsed.resume || '',
          jobDescription: parsed.jobDescription || '',
          domain: parsed.domain || '',
          role: parsed.role || '',
          responseLength: parsed.responseLength ?? 30,
          additionalContext: parsed.additionalContext || ''
        };
      }
    } catch (e) {
      console.warn('Failed to load context from localStorage:', e);
    }
    return {
      resume: '', 
      jobDescription: '',
      domain: '',
      role: '',
      responseLength: 30,
      additionalContext: ''
    };
  };

  // Updated Context State - load from localStorage
  const [context, setContext] = useState<CopilotContext>(loadContextFromStorage());

  // Save context to localStorage whenever it changes
  useEffect(() => {
    try {
      localStorage.setItem('copilot-context', JSON.stringify(context));
    } catch (e) {
      console.warn('Failed to save context to localStorage:', e);
    }
  }, [context]);

  const [chatHistory, setChatHistory] = useState<ChatMessage[]>([]);
  const [interimTranscript, setInterimTranscript] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);

  // Session Management - Declare BEFORE useEffects that use them
  const firestore = useFirestore();
  const [currentSession, setCurrentSession] = useState<Session | null>(null);
  const [sessionStartTime, setSessionStartTime] = useState<number | null>(null);
  const [isSessionPaused, setIsSessionPaused] = useState(false);
  const [totalPausedDuration, setTotalPausedDuration] = useState(0);
  const [pauseStartTime, setPauseStartTime] = useState<number | null>(null);
  const sessionUpdateIntervalRef = useRef<NodeJS.Timeout | null>(null);
  
  // Save messages to Firestore when chatHistory changes
  useEffect(() => {
    if (currentSession && currentSession.status === 'active' && chatHistory.length > 0) {
      // Debounce: save messages every 2 seconds
      const timeoutId = setTimeout(async () => {
        try {
          // Get messages that haven't been saved yet (check by timestamp)
          const recentMessages = chatHistory.filter(msg => {
            // Only save messages from the last 5 seconds to avoid duplicates
            return Date.now() - msg.timestamp < 5000;
          });
          
          if (recentMessages.length > 0) {
            await firestore.batchAddMessages(currentSession.id, recentMessages);
          }
        } catch (err) {
          console.error('Failed to save messages to Firestore:', err);
        }
      }, 2000);
      
      return () => clearTimeout(timeoutId);
    }
  }, [chatHistory, currentSession, firestore]);

  // Settings
  const [micEnabled, setMicEnabled] = useState(true);
  const [systemEnabled, setSystemEnabled] = useState(true);
  const [audioInputMode, setAudioInputMode] = useState<'mic' | 'blackhole' | 'screenshare'>('blackhole');
  const [availableAudioDevices, setAvailableAudioDevices] = useState<MediaDeviceInfo[]>([]);
  const [hasBlackHole, setHasBlackHole] = useState(false);
  
  const [micSensitivity, setMicSensitivity] = useState(1.5);
  const [provider, setProvider] = useState<'gemini' | 'openai'>('gemini');
  const [transcriptionMode, setTranscriptionMode] = useState<'gemini-live' | 'whisper' | 'ai'>('gemini-live');
  const transcriptionModeRef = useRef<'gemini-live' | 'whisper' | 'ai'>(transcriptionMode);
  useEffect(() => { transcriptionModeRef.current = transcriptionMode; }, [transcriptionMode]);
  const [isProcessingOpenAI, setIsProcessingOpenAI] = useState(false);
  const [isAIReady, setIsAIReady] = useState(false);
  
  // Fragment buffering: stores incomplete questions
  const pendingFragmentsRef = useRef<string[]>([]);
  const lastFragmentTimeRef = useRef<number>(0);
  const fragmentTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  // Usage Stats
  const [sessionUsage, setSessionUsage] = useState<SessionUsage>({
    gemini: { inputTokens: 0, outputTokens: 0, audioSeconds: 0, totalCost: 0, requestCount: 0 },
    openai: { inputTokens: 0, outputTokens: 0, audioSeconds: 0, totalCost: 0, requestCount: 0 },
    logs: []
  });


  const openAIKey = (() => {
    try {
        return process.env.OPENAI_API_KEY ? process.env.OPENAI_API_KEY.replace(/['"]/g, '').trim() : '';
    } catch {
        return '';
    }
  })();

  const audioContextRef = useRef<AudioContext | null>(null);
  const inputGainRef = useRef<GainNode | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const sysStreamRef = useRef<MediaStream | null>(null);
  const sessionRef = useRef<any>(null);
  const transcriptionBufferRef = useRef<string>('');
  
  // OpenAI Audio Accumulator
  const openAIAudioBufferRef = useRef<Float32Array[]>([]);
  const openAISampleCountRef = useRef<number>(0);
  const hasSpeechRef = useRef<boolean>(false);
  
  // Web Speech API Ref (for OpenAI visual transcript)
  const recognitionRef = useRef<any>(null);
  
  const chatHistoryRef = useRef<ChatMessage[]>([]);
  const lastCopilotResponseRef = useRef<string>('');
  const abortControllerRef = useRef<AbortController | null>(null);
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const visualizerCanvasRef = useRef<HTMLCanvasElement>(null);
  const isCapturingRef = useRef<boolean>(false);
  const userHasScrolledRef = useRef<boolean>(false); // Track if user manually scrolled
  const isAIReadyRef = useRef<boolean>(false); // Sync ref for audio processing
  const didLogWaitingRef = useRef<boolean>(false); // For logging
  const isProcessingOpenAIRef = useRef<boolean>(false); // AI mode: skip Live UI updates while Whisper in flight
  const lastSentTranscriptRef = useRef<string>('');
  const lastSentAtRef = useRef<number>(0);

  useEffect(() => {
    chatHistoryRef.current = chatHistory;
  }, [chatHistory]);

  // Update isAIReady ref when state changes
  useEffect(() => {
    isAIReadyRef.current = isAIReady;
    if (isAIReady) {
      didLogWaitingRef.current = false; // Reset log flag when ready
    }
  }, [isAIReady]);

  // Detect available audio devices and BlackHole on mount
  useEffect(() => {
    const detectAudioDevices = async () => {
      try {
        // Request microphone permission first to get device labels
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          stream.getTracks().forEach(track => track.stop()); // Immediately stop, we just needed permission
        } catch (permErr) {
          console.warn('Microphone permission needed to detect audio devices:', permErr);
        }
        
        const devices = await navigator.mediaDevices.enumerateDevices();
        const audioInputs = devices.filter(d => d.kind === 'audioinput');
        setAvailableAudioDevices(audioInputs);
        
        console.log('📋 Available audio inputs:', audioInputs.map(d => d.label || d.deviceId));
        
        // Check for BlackHole - check both label and deviceId
        const blackHoleDevice = audioInputs.find(d => {
          const label = (d.label || '').toLowerCase();
          const deviceId = (d.deviceId || '').toLowerCase();
          return label.includes('blackhole') || 
                 label.includes('black hole') ||
                 deviceId.includes('blackhole');
        });
        
        setHasBlackHole(!!blackHoleDevice);
        
        if (blackHoleDevice) {
          console.log('✅ BlackHole detected:', blackHoleDevice.label || blackHoleDevice.deviceId);
        } else {
          console.log('⚠️ BlackHole not found. Available devices:', audioInputs.length);
          console.log('💡 If you just installed BlackHole, you may need to restart your Mac.');
        }
      } catch (e) {
        console.error('Failed to enumerate devices:', e);
      }
    };
    
    detectAudioDevices();
    
    // Re-detect when devices change
    navigator.mediaDevices.addEventListener('devicechange', detectAudioDevices);
    return () => {
      navigator.mediaDevices.removeEventListener('devicechange', detectAudioDevices);
    };
  }, []);

  // Smart auto-scroll: only scroll to bottom if user hasn't manually scrolled up
  useEffect(() => {
    if (scrollRef.current && !userHasScrolledRef.current) {
      const behavior = interimTranscript ? 'auto' : 'smooth';
      scrollRef.current.scrollTo({ top: scrollRef.current.scrollHeight, behavior });
    }
  }, [chatHistory, interimTranscript]);

  useEffect(() => {
    if (inputGainRef.current) {
      inputGainRef.current.gain.setTargetAtTime(micSensitivity, audioContextRef.current?.currentTime || 0, 0.1);
    }
  }, [micSensitivity]);

  // Dynamic audio source switching during active session
  useEffect(() => {
    if (!isCapturing) return; // Only apply during active session

    const handleAudioSourceChange = async () => {
      const ctx = audioContextRef.current;
      const inputGain = inputGainRef.current;
      if (!ctx || !inputGain) return;

      // Handle microphone
      if (micEnabled && !micStreamRef.current) {
        // Add microphone stream
        try {
          const micStream = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
              channelCount: 1,
              sampleRate: TARGET_SAMPLE_RATE
            }
          });
          micStreamRef.current = micStream;
          ctx.createMediaStreamSource(micStream).connect(inputGain);
          console.log('🎤 Microphone added to session');
        } catch (e) {
          console.warn('Failed to add microphone:', e);
          setMicEnabled(false);
        }
      } else if (!micEnabled && micStreamRef.current) {
        // Remove microphone stream
        micStreamRef.current.getTracks().forEach(t => t.stop());
        micStreamRef.current = null;
        console.log('🎤 Microphone removed from session');
      }

      // Handle system audio
      if (systemEnabled && !sysStreamRef.current) {
        // Add system audio stream
        try {
          let sysStream: MediaStream | null = null;

          if (hasBlackHole && audioInputMode === 'blackhole') {
            const blackHoleDevice = availableAudioDevices.find(d =>
              d.label.toLowerCase().includes('blackhole') ||
              d.label.toLowerCase().includes('black hole')
            );

            if (blackHoleDevice) {
              sysStream = await navigator.mediaDevices.getUserMedia({
                audio: {
                  deviceId: { exact: blackHoleDevice.deviceId },
                  echoCancellation: false,
                  noiseSuppression: false,
                  autoGainControl: false,
                  channelCount: 2,
                  sampleRate: TARGET_SAMPLE_RATE
                }
              });
              console.log('🖥️ BlackHole system audio added to session');
            }
          } else {
            sysStream = await (navigator.mediaDevices as any).getDisplayMedia({
              video: { width: 1, height: 1, displaySurface: 'monitor' },
              audio: {
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true
              },
              selfBrowserSurface: 'exclude'
            });
            console.log('🖥️ Screen sharing system audio added to session');
          }

          if (sysStream) {
            sysStreamRef.current = sysStream;
            ctx.createMediaStreamSource(sysStream).connect(inputGain);
          }
        } catch (e: any) {
          console.warn('Failed to add system audio:', e);
          setSystemEnabled(false);
          setWarning('System audio blocked/cancelled.');
          setTimeout(() => setWarning(null), 5000);
        }
      } else if (!systemEnabled && sysStreamRef.current) {
        // Remove system audio stream
        sysStreamRef.current.getTracks().forEach(t => t.stop());
        sysStreamRef.current = null;
        console.log('🖥️ System audio removed from session');
      }
    };

    handleAudioSourceChange();
  }, [micEnabled, systemEnabled, isCapturing, hasBlackHole, audioInputMode, availableAudioDevices]);

  // Use functional updates to ensure we always add to the latest state
  const addUsage = useCallback((type: 'gemini' | 'openai', delta: Partial<UsageStats>, logDetail?: { model: string, type: string, detailStr: string }) => {
    setSessionUsage(prev => {
      const current = prev[type];
      const next = { 
          ...current, 
          inputTokens: current.inputTokens + (delta.inputTokens || 0),
          outputTokens: current.outputTokens + (delta.outputTokens || 0),
          audioSeconds: current.audioSeconds + (delta.audioSeconds || 0),
          requestCount: current.requestCount + (delta.requestCount || 0)
      };
      
      // Recalculate totalCost for this provider
      let cost = 0;
      let eventCost = 0;
      
      if (type === 'gemini') {
         // Calculate total
         cost += (next.inputTokens / 1_000_000) * COSTS.GEMINI_INPUT_PER_1M;
         cost += (next.outputTokens / 1_000_000) * COSTS.GEMINI_OUTPUT_PER_1M;
         // Calculate delta cost for log
         eventCost += ((delta.inputTokens || 0) / 1_000_000) * COSTS.GEMINI_INPUT_PER_1M;
         eventCost += ((delta.outputTokens || 0) / 1_000_000) * COSTS.GEMINI_OUTPUT_PER_1M;
      } else {
         cost += (next.inputTokens / 1_000_000) * COSTS.GPT4O_INPUT_PER_1M;
         cost += (next.outputTokens / 1_000_000) * COSTS.GPT4O_OUTPUT_PER_1M;
         cost += (next.audioSeconds / 60) * COSTS.WHISPER_PER_MIN;
         
         eventCost += ((delta.inputTokens || 0) / 1_000_000) * COSTS.GPT4O_INPUT_PER_1M;
         eventCost += ((delta.outputTokens || 0) / 1_000_000) * COSTS.GPT4O_OUTPUT_PER_1M;
         eventCost += ((delta.audioSeconds || 0) / 60) * COSTS.WHISPER_PER_MIN;
      }
      next.totalCost = cost;
      
      const newLogs = [...prev.logs];
      if (logDetail) {
        newLogs.unshift({
          id: Date.now().toString() + Math.random(),
          timestamp: Date.now(),
          provider: type,
          type: logDetail.type,
          model: logDetail.model,
          details: logDetail.detailStr,
          cost: eventCost
        });
      }

      return { ...prev, [type]: next, logs: newLogs };
    });
  }, []);

  // Hot-swap transcription mode during active session
  const handleTranscriptionModeSwitch = useCallback(async (newMode: 'gemini-live' | 'whisper' | 'ai') => {
    if (!isCapturing) {
      setTranscriptionMode(newMode);
      return;
    }

    console.log(`🔄 Hot-swapping transcription: ${transcriptionMode} → ${newMode}`);
    
    if (transcriptionMode === newMode) return; // Already in this mode
    
    setWarning(null);
    setError(null);

    const connectLiveForAI = async () => {
      setIsAIReady(false);
      const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });
      const session = await ai.live.connect({
        model: 'gemini-2.0-flash-exp',
        callbacks: {
          onopen: () => { setIsAIReady(true); isAIReadyRef.current = true; },
          onmessage: async (m: any) => {
            if (m.serverContent?.inputTranscription?.text) {
              const t = m.serverContent.inputTranscription.text;
              if (!containsNonLatin(t)) {
                hasSpeechRef.current = true;
                transcriptionBufferRef.current += t;
                if (!isProcessingOpenAIRef.current) {
                  flushSync(() => setInterimTranscript(transcriptionBufferRef.current));
                }
                if (newMode === 'gemini-live') {
                  if (silenceTimerRef.current) { clearTimeout(silenceTimerRef.current); silenceTimerRef.current = null; }
                  const trimmed = transcriptionBufferRef.current.trim();
                  if (trimmed.length > 1) {
                    const timeoutMs = getPunctuationTimeoutMs(trimmed);
                    silenceTimerRef.current = setTimeout(() => handleTurnCommitRef.current(), timeoutMs);
                  }
                }
              }
            }
            if (m.serverContent?.modelTurn && (provider === 'openai' || newMode === 'ai')) return;
            if (m.serverContent?.turnComplete && newMode === 'gemini-live' && transcriptionBufferRef.current.trim().length > 0)
              handleTurnCommitRef.current();
          },
          onerror: (e: any) => { console.error("❌ Gemini Live Error:", e); setError("Live Error: " + (e.message || "")); },
          onclose: () => { sessionRef.current = null; setIsAIReady(false); isAIReadyRef.current = false; }
        },
        config: {
          responseModalities: (newMode === 'ai' || provider === 'openai') ? [Modality.TEXT] : [Modality.AUDIO],
          speechConfig: (newMode === 'ai' || provider === 'gemini') ? { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Zephyr' } }, languageCode: 'en-US' } : undefined,
          inputAudioTranscription: {},
          systemInstruction: (newMode === 'ai' || provider === 'openai')
            ? "You are a transcription service. ONLY transcribe the audio to English text. Do NOT respond or provide answers. Transcribe everything accurately in English (en-US). Ignore non-English audio."
            : "You are an attentive listener in a job interview. You ONLY speak and transcribe English (en-US). If you detect non-English audio, completely ignore it and wait for English input. Never respond to or acknowledge non-English content. Transcribe all audio input as English."
        }
      });
      sessionRef.current = session;
    };

    // Live → Whisper: disconnect Live, init buffer, Web Speech starts on next render (we're in whisper)
    if (transcriptionMode === 'gemini-live' && newMode === 'whisper') {
      if (sessionRef.current) { try { sessionRef.current.close(); sessionRef.current = null; } catch (e) {} }
      transcriptionBufferRef.current = '';
      setInterimTranscript('');
      openAIAudioBufferRef.current = [];
      openAISampleCountRef.current = 0;
      hasSpeechRef.current = false;
      transcriptionModeRef.current = 'whisper';
      setTranscriptionMode('whisper');
      setIsAIReady(true);
      console.log('✅ Switched to Whisper mode');
    }

    // Live → AI: keep Live, start buffering (Live = UI; Whisper = actual on commit)
    if (transcriptionMode === 'gemini-live' && newMode === 'ai') {
      transcriptionBufferRef.current = '';
      setInterimTranscript('');
      openAIAudioBufferRef.current = [];
      openAISampleCountRef.current = 0;
      hasSpeechRef.current = false;
      transcriptionModeRef.current = 'ai';
      setTranscriptionMode('ai');
      console.log('✅ Switched to AI mode (Live UI + Whisper actual)');
    }

    // AI → Live: stop buffering, use turnComplete for commit. Live already connected.
    if (transcriptionMode === 'ai' && newMode === 'gemini-live') {
      if (openAISampleCountRef.current > MIN_SPEECH_SAMPLES && hasSpeechRef.current) {
        await handleTurnCommitRef.current();
        await new Promise(r => setTimeout(r, 500));
      }
      openAIAudioBufferRef.current = [];
      openAISampleCountRef.current = 0;
      hasSpeechRef.current = false;
      transcriptionModeRef.current = 'gemini-live';
      setTranscriptionMode('gemini-live');
      console.log('✅ Switched to Live mode');
    }

    // Whisper → Live: process pending, connect Live
    if (transcriptionMode === 'whisper' && newMode === 'gemini-live') {
      if (openAISampleCountRef.current > MIN_SPEECH_SAMPLES && hasSpeechRef.current) {
        await handleTurnCommitRef.current();
        await new Promise(r => setTimeout(r, 500));
      }
      if (recognitionRef.current) { try { recognitionRef.current.stop(); recognitionRef.current = null; } catch (e) {} }
      openAIAudioBufferRef.current = [];
      openAISampleCountRef.current = 0;
      hasSpeechRef.current = false;
      transcriptionModeRef.current = 'gemini-live';
      setIsAIReady(false);
      try {
        await connectLiveForAI();
        setTranscriptionMode('gemini-live');
        console.log('✅ Switched to Live mode');
      } catch (err: any) {
        setError('Failed to switch to Live: ' + err.message);
      }
    }

    // Whisper → AI: connect Live, stop Web Speech, init buffer
    if (transcriptionMode === 'whisper' && newMode === 'ai') {
      if (recognitionRef.current) { try { recognitionRef.current.stop(); recognitionRef.current = null; } catch (e) {} }
      openAIAudioBufferRef.current = [];
      openAISampleCountRef.current = 0;
      hasSpeechRef.current = false;
      transcriptionBufferRef.current = '';
      setInterimTranscript('');
      transcriptionModeRef.current = 'ai';
      setIsAIReady(false);
      try {
        await connectLiveForAI();
        setTranscriptionMode('ai');
        console.log('✅ Switched to AI mode (Live UI + Whisper actual)');
      } catch (err: any) {
        setError('Failed to switch to AI: ' + err.message);
      }
    }

    // AI → Whisper: disconnect Live, start Web Speech, init buffer
    if (transcriptionMode === 'ai' && newMode === 'whisper') {
      if (sessionRef.current) { try { sessionRef.current.close(); sessionRef.current = null; } catch (e) {} }
      transcriptionBufferRef.current = '';
      setInterimTranscript('');
      openAIAudioBufferRef.current = [];
      openAISampleCountRef.current = 0;
      hasSpeechRef.current = false;
      transcriptionModeRef.current = 'whisper';
      setTranscriptionMode('whisper');
      setIsAIReady(true);
      const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
      if (SpeechRecognition) {
        const r = new SpeechRecognition();
        r.continuous = true;
        r.interimResults = true;
        r.lang = 'en-US';
        r.onresult = (ev: any) => {
          const transcript = Array.from(ev.results).map((x: any) => x[0].transcript).join('');
          flushSync(() => setInterimTranscript(transcript));
        };
        r.onend = () => { if (isCapturingRef.current) try { r.start(); } catch (_) {} };
        r.start();
        recognitionRef.current = r;
      }
      console.log('✅ Switched to Whisper mode');
    }
  }, [isCapturing, transcriptionMode, provider]);

  // Hot-swap AI provider during active session
  const handleAIProviderSwitch = useCallback(async (newProvider: 'gemini' | 'openai') => {
    console.log(`🔄 Hot-swapping AI: ${provider} → ${newProvider}`);
    
    if (provider === newProvider) return; // Already using this provider
    
    // Clear any previous warnings/errors
    setWarning(null);
    setError(null);
    
    setProvider(newProvider);
    
    // If using Gemini Live, reconnect with new config
    if (isCapturing && transcriptionMode === 'gemini-live' && sessionRef.current) {
      console.log('🔄 Reconnecting Gemini Live with new AI provider config...');
      
      // Close existing session
      try {
        sessionRef.current.close();
      } catch (e) {
        console.warn('Error closing session:', e);
      }
      
      setIsAIReady(false);
      
      // Reconnect with new config
      const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });
      try {
        const session = await ai.live.connect({
          model: 'gemini-2.0-flash-exp',
          callbacks: {
            onopen: () => {
              console.log(`✅ Gemini Live reconnected for ${newProvider} AI`);
              setIsAIReady(true);
              isAIReadyRef.current = true;
            },
            onmessage: async (message: any) => {
              if (message.serverContent?.inputTranscription?.text) {
                const transcribedText = message.serverContent.inputTranscription.text;
                if (containsNonLatin(transcribedText)) return;
                transcriptionBufferRef.current += transcribedText;
                setInterimTranscript(transcriptionBufferRef.current);
              }
              if (message.serverContent?.modelTurn && newProvider === 'openai') return;
              if (message.serverContent?.turnComplete && transcriptionBufferRef.current.trim().length > 0) {
                handleTurnCommitRef.current();
              }
            },
            onerror: (e: any) => {
              console.error("❌ Gemini Live Error:", e);
            },
            onclose: () => {
              console.warn("⚠️ Gemini Live session closed");
            }
          },
          config: {
            responseModalities: newProvider === 'openai' ? [Modality.TEXT] : [Modality.AUDIO],
            speechConfig: newProvider === 'gemini' ? {
              voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Zephyr' } },
              languageCode: 'en-US'
            } : undefined,
            inputAudioTranscription: {},
            systemInstruction: newProvider === 'openai'
              ? "You are a transcription service. ONLY transcribe the audio to English text. Do NOT respond or provide answers. Transcribe everything accurately in English (en-US). Ignore non-English audio."
              : "You are an attentive listener in a job interview. You ONLY speak and transcribe English (en-US). If you detect non-English audio, completely ignore it and wait for English input. Never respond to or acknowledge non-English content. Transcribe all audio input as English."
          }
        });
        sessionRef.current = session;
        console.log(`✅ AI provider switched to ${newProvider}`);
      } catch (err: any) {
        console.error('❌ Failed to reconnect Gemini Live:', err);
        setError('Failed to switch AI provider: ' + err.message);
      }
    } else {
      console.log(`✅ AI provider switched to ${newProvider}`);
    }
  }, [provider, isCapturing, transcriptionMode]);

  // Session Management Handlers
  const handleSessionPause = useCallback(async () => {
    if (!currentSession || isSessionPaused) return;
    
    const pauseTime = Date.now();
    setPauseStartTime(pauseTime);
    setIsSessionPaused(true);
    
    const pauseEvent: PauseEvent = {
      id: `pause-${pauseTime}`,
      pausedAt: pauseTime,
      resumedAt: null,
      duration: 0
    };
    
    const updatedPauseEvents = [...(currentSession.pauseEvents || []), pauseEvent];
    
    await firestore.updateSession(currentSession.id, {
      status: 'paused',
      pauseEvents: updatedPauseEvents
    });
    
    setCurrentSession(prev => prev ? { ...prev, status: 'paused', pauseEvents: updatedPauseEvents } : null);
  }, [currentSession, isSessionPaused, firestore]);

  const handleSessionResume = useCallback(async () => {
    if (!currentSession || !isSessionPaused || !pauseStartTime) return;
    
    const resumeTime = Date.now();
    const pauseDuration = resumeTime - pauseStartTime;
    const newTotalPaused = totalPausedDuration + pauseDuration;
    setTotalPausedDuration(newTotalPaused);
    setIsSessionPaused(false);
    setPauseStartTime(null);
    
    // Update the last pause event
    const updatedPauseEvents = [...(currentSession.pauseEvents || [])];
    if (updatedPauseEvents.length > 0) {
      const lastPause = updatedPauseEvents[updatedPauseEvents.length - 1];
      if (lastPause.resumedAt === null) {
        lastPause.resumedAt = resumeTime;
        lastPause.duration = pauseDuration;
      }
    }
    
    await firestore.updateSession(currentSession.id, {
      status: 'active',
      pauseEvents: updatedPauseEvents
    });
    
    setCurrentSession(prev => prev ? { ...prev, status: 'active', pauseEvents: updatedPauseEvents } : null);
  }, [currentSession, isSessionPaused, pauseStartTime, totalPausedDuration, firestore]);

  const handleSessionEnd = useCallback(async () => {
    if (!currentSession) return;
    
    const endTime = Date.now();
    const finalDuration = sessionStartTime 
      ? endTime - sessionStartTime - totalPausedDuration 
      : 0;
    
    // Clear update interval
    if (sessionUpdateIntervalRef.current) {
      clearInterval(sessionUpdateIntervalRef.current);
      sessionUpdateIntervalRef.current = null;
    }
    
    const finalStats = {
      ...currentSession.stats,
      totalCost: sessionUsage.gemini.totalCost + sessionUsage.openai.totalCost,
      messageCount: chatHistory.length
    };
    
    // Save final session state
    await firestore.updateSession(currentSession.id, {
      endTime,
      duration: finalDuration,
      status: 'ended',
      stats: finalStats
    });
    
    // Save all messages to Firestore
    if (chatHistory.length > 0) {
      try {
        await firestore.batchAddMessages(currentSession.id, chatHistory);
      } catch (err) {
        console.error('Failed to save messages:', err);
      }
    }
    
    // Save usage logs
    if (sessionUsage.logs.length > 0) {
      for (const log of sessionUsage.logs) {
        try {
          await firestore.addUsageLog(currentSession.id, log);
        } catch (err) {
          console.error('Failed to save usage log:', err);
        }
      }
    }
    
    setCurrentSession(null);
    setSessionStartTime(null);
    setIsSessionPaused(false);
    setTotalPausedDuration(0);
    setPauseStartTime(null);
    
    // Stop capturing (but don't call handleSessionEnd again)
    setIsAIReady(false);
    isCapturingRef.current = false;
    setIsCapturing(false);
    setIsProcessingOpenAI(false);
    isProcessingOpenAIRef.current = false;
    lastSentTranscriptRef.current = '';
    lastSentAtRef.current = 0;
    if (silenceTimerRef.current) {
      clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    
    // Clear fragment buffer and timeout
    if (fragmentTimeoutRef.current) {
      clearTimeout(fragmentTimeoutRef.current);
      fragmentTimeoutRef.current = null;
    }
    pendingFragmentsRef.current = [];
    lastFragmentTimeRef.current = 0;

    [micStreamRef, sysStreamRef].forEach(ref => {
      if (ref.current) {
        ref.current.getTracks().forEach(t => t.stop());
        ref.current = null;
      }
    });
    if (sessionRef.current) {
      try { sessionRef.current.close(); } catch (e) {}
      sessionRef.current = null;
    }
    if (audioContextRef.current) {
      try { audioContextRef.current.close(); } catch (e) {}
      audioContextRef.current = null;
    }
    if (recognitionRef.current) {
      try { recognitionRef.current.stop(); } catch (e) {}
      recognitionRef.current = null;
    }
  }, [currentSession, sessionStartTime, totalPausedDuration, sessionUsage, chatHistory, firestore]);

  const stopCapturing = useCallback(() => {
    setIsAIReady(false);
    isCapturingRef.current = false;
    setIsCapturing(false);
    setIsProcessingOpenAI(false);
    isProcessingOpenAIRef.current = false;
    lastSentTranscriptRef.current = '';
    lastSentAtRef.current = 0;
    if (silenceTimerRef.current) {
      clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    
    // Clear fragment buffer and timeout
    if (fragmentTimeoutRef.current) {
      clearTimeout(fragmentTimeoutRef.current);
      fragmentTimeoutRef.current = null;
    }
    pendingFragmentsRef.current = [];
    lastFragmentTimeRef.current = 0;

    [micStreamRef, sysStreamRef].forEach(ref => {
      if (ref.current) {
        ref.current.getTracks().forEach(t => t.stop());
        ref.current = null;
      }
    });
    if (sessionRef.current) {
      try { sessionRef.current.close(); } catch (e) {}
      sessionRef.current = null;
    }

    // End session if active (but don't call handleSessionEnd here to avoid recursion)
    if (currentSession && currentSession.status !== 'ended') {
      const endTime = Date.now();
      const finalDuration = sessionStartTime 
        ? endTime - sessionStartTime - totalPausedDuration 
        : 0;
      
      if (sessionUpdateIntervalRef.current) {
        clearInterval(sessionUpdateIntervalRef.current);
        sessionUpdateIntervalRef.current = null;
      }
      
      firestore.updateSession(currentSession.id, {
        endTime,
        duration: finalDuration,
        status: 'ended',
        stats: {
          ...currentSession.stats,
          totalCost: sessionUsage.gemini.totalCost + sessionUsage.openai.totalCost,
          messageCount: chatHistory.length
        }
      }).catch(err => console.error('Failed to end session:', err));
      
      setCurrentSession(null);
      setSessionStartTime(null);
      setIsSessionPaused(false);
      setTotalPausedDuration(0);
      setPauseStartTime(null);
    }
    if (audioContextRef.current) {
      try { audioContextRef.current.close(); } catch (e) {}
      audioContextRef.current = null;
    }
    
    if (recognitionRef.current) {
      recognitionRef.current.onend = null;
      recognitionRef.current.stop();
      recognitionRef.current = null;
    }

    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    
    openAIAudioBufferRef.current = [];
    openAISampleCountRef.current = 0;
    hasSpeechRef.current = false;
    lastCopilotResponseRef.current = '';
    
    setInterimTranscript('');
    inputGainRef.current = null;
  }, []);

  const generateAnswer = useCallback(async (inputText: string, targetProvider: 'gemini' | 'openai', imageData?: string) => {
    if ((!inputText || inputText.trim().length < 2) && !imageData) return;
    
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const copilotMsgId = Date.now().toString();
    
    setChatHistory(prev => {
      const newHistory = [...prev];
      for (let i = newHistory.length - 1; i >= 0; i--) {
        if (newHistory[i].isGenerating) {
           if (newHistory[i].text.trim().length === 0) {
             newHistory.splice(i, 1);
           } else {
             newHistory[i] = {
               ...newHistory[i],
               isGenerating: false,
               text: newHistory[i].text.trim() + "..."
             };
           }
        }
      }
      newHistory.push({
        id: copilotMsgId,
        role: 'copilot',
        text: '✨ Thinking...', // Immediate visual feedback
        timestamp: Date.now(),
        isGenerating: true
      });
      return newHistory;
    });

    const hasResume = context.resume.trim().length > 0;
    const hasJD = context.jobDescription.trim().length > 0;

    const conversationHistory = chatHistoryRef.current
      .slice(-10) 
      .filter(msg => !msg.isGenerating && msg.text.trim())
      .map(msg => `${msg.role === 'interviewer' ? 'INTERVIEWER' : 'CANDIDATE'}: "${msg.text}"`)
      .join('\n');

    // Dynamic Length Instruction
    let lengthInstruction = "Keep it concise (approx 2 sentences).";
    if (context.responseLength > 30) lengthInstruction = "Provide a moderate length answer (3-5 sentences).";
    if (context.responseLength > 60) lengthInstruction = "Provide a detailed answer with examples (1-2 paragraphs).";
    if (context.responseLength > 85) lengthInstruction = "Provide a comprehensive, in-depth explanation covering all aspects.";

    const systemPrompt = `
      You are an expert interview coach acting as the candidate.
      
      --- INTERVIEW CONFIGURATION ---
      TARGET ROLE: ${context.role || 'General Candidate'}
      DOMAIN: ${context.domain || 'General'}
      LENGTH GUIDELINE: ${lengthInstruction}
      ADDITIONAL INSTRUCTIONS: ${context.additionalContext || 'None'}
      -------------------------------
      
      LANGUAGE POLICY: STRICTLY ENGLISH ONLY. 
      - The interview must be conducted entirely in English.
      - If the input contains non-English text, ignore the non-English part or politely ask for clarification in English.
      - DO NOT generate responses in any other language.

      RESUME: ${hasResume ? context.resume.slice(0, 3000) : 'N/A'}
      JOB DESCRIPTION: ${hasJD ? context.jobDescription.slice(0, 1500) : 'N/A'}
      RECENT HISTORY: ${conversationHistory}
      
      TASK: Generate a spoken response to the interviewer.
      
      ${imageData ? 'IMAGE ANALYSIS: The user has provided an image (screenshot/question). Analyze the image carefully and answer any questions shown. This may be a multiple choice question, coding problem, or written question. Provide a clear, accurate answer based on the image content.' : ''}
      
      CRITICAL INSTRUCTION: You must DYNAMICALLY adapt your formatting style based on the user's question:
      - If they ask for a list (e.g., "What are the pros and cons?"), use Bullet Points.
      - If they ask for code or technical syntax, use Markdown Code Blocks with language specifiers.
      - If they ask for a concept or story, use natural Paragraphs.
      - If they ask a simple fact, keep it Plain Text.
      - For multiple choice questions, clearly indicate the correct answer and explain why.
      - For coding problems, provide working code with explanations.
      
      Adhere strictly to the LENGTH GUIDELINE (${context.responseLength}% verbosity).
    `;
    
    const userPrompt = imageData ? (inputText || 'Analyze this image and answer the question shown.') : `INTERVIEWER SAID: "${inputText}"`;

    try {
      if (targetProvider === 'openai') {
        const stream = await generateChatCompletionOpenAI(
          [{ role: 'user', content: userPrompt }],
          systemPrompt,
          openAIKey,
          imageData
        );

        let fullText = '';
        let usage: any = null;
        let updateQueue: string[] = [];
        let rafScheduled = false;

        const flushUpdates = () => {
          if (updateQueue.length === 0) return;
          const latestText = updateQueue[updateQueue.length - 1];
          updateQueue = [];
          rafScheduled = false;
          flushSync(() => {
            setChatHistory(prev => prev.map(msg => 
              msg.id === copilotMsgId ? { ...msg, text: latestText } : msg
            ));
          });
        };

        for await (const chunk of stream) {
          if (controller.signal.aborted) break;
          const textChunk = chunk.choices[0]?.delta?.content || '';
          if (textChunk) {
            fullText += textChunk;
            updateQueue.push(fullText);
            if (!rafScheduled) {
              rafScheduled = true;
              requestAnimationFrame(flushUpdates);
            }
          }
          if (chunk.usage) {
             usage = chunk.usage;
          }
        }
        if (updateQueue.length > 0) flushUpdates();
        
        if (usage) {
            addUsage('openai', {
                inputTokens: usage.prompt_tokens,
                outputTokens: usage.completion_tokens,
                requestCount: 1
            }, {
                model: 'gpt-4o-mini',
                type: 'Completion',
                detailStr: `${usage.prompt_tokens} in / ${usage.completion_tokens} out`
            });
        } else {
             // Fallback estimation if usage not returned
             const estInput = (systemPrompt.length + userPrompt.length) / 4;
             const estOutput = fullText.length / 4;
             addUsage('openai', {
                inputTokens: estInput,
                outputTokens: estOutput,
                requestCount: 1
            }, {
                model: 'gpt-4o-mini',
                type: 'Completion',
                detailStr: `~${Math.round(estInput + estOutput)} chars`
            });
        }

        if (!controller.signal.aborted) lastCopilotResponseRef.current = fullText;
      } else {
        // Gemini Generation
        const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });
        
        // Build contents array for multimodal input (text + optional image)
        const contents: any[] = [{ text: systemPrompt + "\n" + userPrompt }];
        
        if (imageData) {
          // Extract base64 data and mime type
          const base64Match = imageData.match(/^data:([^;]+);base64,(.+)$/);
          if (base64Match) {
            const mimeType = base64Match[1];
            const base64Data = base64Match[2];
            contents.push({
              inlineData: {
                mimeType: mimeType,
                data: base64Data
              }
            });
          }
        }
        
        const responseStream = await ai.models.generateContentStream({
          model: 'gemini-2.0-flash-exp', // Latest and fastest Gemini model
          contents: contents,
        });

        let fullText = '';
        let finalUsageMetadata: any = null;
        let updateQueue: string[] = [];
        let rafScheduled = false;

        const flushUpdates = () => {
          if (updateQueue.length === 0) return;
          const latestText = updateQueue[updateQueue.length - 1];
          updateQueue = [];
          rafScheduled = false;
          flushSync(() => {
            setChatHistory(prev => prev.map(msg => 
              msg.id === copilotMsgId ? { ...msg, text: latestText } : msg
            ));
          });
        };

        for await (const chunk of responseStream) {
          if (controller.signal.aborted) break;
          const textChunk = (chunk as GenerateContentResponse).text;
          if (textChunk) {
            fullText += textChunk;
            updateQueue.push(fullText);
            if (!rafScheduled) {
              rafScheduled = true;
              requestAnimationFrame(flushUpdates);
            }
          }
          if (chunk.usageMetadata) {
            finalUsageMetadata = chunk.usageMetadata;
          }
        }
        if (updateQueue.length > 0) flushUpdates();
        
        if (finalUsageMetadata) {
            addUsage('gemini', {
                inputTokens: (finalUsageMetadata.promptTokenCount || 0),
                outputTokens: (finalUsageMetadata.candidatesTokenCount || 0),
                requestCount: 1
            }, {
                model: 'gemini-3-flash',
                type: 'Completion',
                detailStr: `${finalUsageMetadata.promptTokenCount} in / ${finalUsageMetadata.candidatesTokenCount} out`
            });
        } else {
             // Fallback
             const estInput = (systemPrompt.length + userPrompt.length) / 4;
             const estOutput = fullText.length / 4;
              addUsage('gemini', {
                inputTokens: estInput,
                outputTokens: estOutput,
                requestCount: 1
            }, {
                model: 'gemini-3-flash',
                type: 'Completion',
                detailStr: `~${Math.round(estInput + estOutput)} chars`
            });
        }

        if (!controller.signal.aborted) lastCopilotResponseRef.current = fullText;
      }

      if (!controller.signal.aborted) {
        setChatHistory(prev => prev.map(msg => 
          msg.id === copilotMsgId ? { ...msg, isGenerating: false } : msg
        ));
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        console.error("Generation Error:", err);
        setChatHistory(prev => prev.map(msg => 
          msg.id === copilotMsgId ? {
            ...msg,
            text: "...",
            isGenerating: false
          } : msg
        ));
      }
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
    }
  }, [context, openAIKey, addUsage]);

  const handleTurnCommit = useCallback(async () => {
      // For Gemini Live transcription (works with both AI providers)
      if (transcriptionMode === 'gemini-live') {
          const finalText = transcriptionBufferRef.current.trim();
          if (finalText.length > 1) {
            transcriptionBufferRef.current = '';
            setInterimTranscript('');
            if (silenceTimerRef.current) { clearTimeout(silenceTimerRef.current); silenceTimerRef.current = null; }

            // Strict language check (drops non-English transcription)
            if (containsNonLatin(finalText)) return;

            if (isSelfReflection(finalText, lastCopilotResponseRef.current)) return;

            // 🆕 FRAGMENT BUFFERING LOGIC
            const now = Date.now();
            const timeSinceLastFragment = now - lastFragmentTimeRef.current;
            
            // If this seems incomplete OR it's within 3 seconds of the last fragment, buffer it
            if (!isCompleteQuestion(finalText) || (timeSinceLastFragment < 3000 && pendingFragmentsRef.current.length > 0)) {
              console.log('🧩 Buffering incomplete fragment:', finalText);
              pendingFragmentsRef.current.push(finalText);
              lastFragmentTimeRef.current = now;
              
              // Show buffered fragments in UI (optional feedback)
              setInterimTranscript(`[Buffering: ${pendingFragmentsRef.current.join(' → ')}]`);
              
              // Clear any existing timeout
              if (fragmentTimeoutRef.current) {
                clearTimeout(fragmentTimeoutRef.current);
              }
              
              // Auto-process buffered fragments after 5 seconds of no new speech
              fragmentTimeoutRef.current = setTimeout(() => {
                if (pendingFragmentsRef.current.length > 0) {
                  console.log('⏰ Auto-processing buffered fragments after timeout:', pendingFragmentsRef.current);
                  const combinedText = pendingFragmentsRef.current.join(' ');
                  pendingFragmentsRef.current = [];
                  setInterimTranscript('');

            const interviewerMsg = { 
              id: Math.random().toString(), 
              role: 'interviewer' as const, 
              text: combinedText, 
              timestamp: Date.now() 
            };
            setChatHistory(prev => [...prev, interviewerMsg]);
            
            // Save transcription log to Firestore
            if (currentSession) {
              firestore.addTranscriptEntry(currentSession.id, {
                id: interviewerMsg.id,
                speaker: 'Interviewer',
                text: combinedText,
                timestamp: interviewerMsg.timestamp
              }).catch(err => console.error('Failed to save transcript:', err));
            }
            
            generateAnswer(combinedText, provider);
                }
              }, 5000); // 5 seconds timeout
              
              return; // Don't process yet
            }
            
            // Clear fragment timeout if we're processing now
            if (fragmentTimeoutRef.current) {
              clearTimeout(fragmentTimeoutRef.current);
              fragmentTimeoutRef.current = null;
            }
            
            // If we have buffered fragments, combine them with this complete question
            let fullQuestion = finalText;
            if (pendingFragmentsRef.current.length > 0) {
              console.log('🔗 Combining fragments:', pendingFragmentsRef.current, '→', finalText);
              fullQuestion = [...pendingFragmentsRef.current, finalText].join(' ');
              pendingFragmentsRef.current = []; // Clear buffer
            }
            
            lastFragmentTimeRef.current = now;

            const interviewerMsg = { 
              id: Math.random().toString(), 
              role: 'interviewer' as const, 
              text: fullQuestion, 
              timestamp: Date.now() 
            };
            setChatHistory(prev => [...prev, interviewerMsg]);
            
            // Save transcription log to Firestore
            if (currentSession) {
              firestore.addTranscriptEntry(currentSession.id, {
                id: interviewerMsg.id,
                speaker: 'Interviewer',
                text: fullQuestion,
                timestamp: interviewerMsg.timestamp
              }).catch(err => console.error('Failed to save transcript:', err));
            }
            
            // ⭐ KEY CHANGE: Route to the selected AI provider, not transcription method
            generateAnswer(fullQuestion, provider);
          }
      } else if (transcriptionMode === 'whisper') {
          if (openAISampleCountRef.current > MIN_SPEECH_SAMPLES && hasSpeechRef.current) { 
             if (silenceTimerRef.current) { clearTimeout(silenceTimerRef.current); silenceTimerRef.current = null; }
             
             setIsProcessingOpenAI(true);
             if (recognitionRef.current) recognitionRef.current.abort();
             
             const totalLen = openAISampleCountRef.current;
             const audioSeconds = totalLen / TARGET_SAMPLE_RATE;
             const fullBuffer = new Float32Array(totalLen);
             let offset = 0;
             for (const chunk of openAIAudioBufferRef.current) {
                 fullBuffer.set(chunk, offset);
                 offset += chunk.length;
             }
             
             openAIAudioBufferRef.current = [];
             openAISampleCountRef.current = 0;
             hasSpeechRef.current = false;
             
             addUsage('openai', { audioSeconds: audioSeconds }, {
                 model: 'whisper-1',
                 type: 'Transcription',
                 detailStr: `${audioSeconds.toFixed(1)}s audio`
             });

             const wavBlob = encodeWAV(fullBuffer, TARGET_SAMPLE_RATE); 
             
             try {
                 let text = await transcribeAudioOpenAI(wavBlob, openAIKey);
                 text = text.replace(/^Interviewer:\s*/i, '').replace(/^Candidate:\s*/i, '').trim();
                 setIsProcessingOpenAI(false);
                 setInterimTranscript(''); 
                 
                 if (text.length > 1 && !containsNonLatin(text)) {
                      const lower = text.toLowerCase();
                      const fillerWords = ['thank', 'you', 'thanks', 'okay', 'ok', 'right', 'all', 'bye', 'goodbye', 'now', 'so'];
                      const words = lower.replace(/[^\w\s]/g, '').split(/\s+/);
                      const fillerCount = words.filter(w => fillerWords.includes(w)).length;
                      const ratio = fillerCount / words.length;

                      if (ratio > 0.6 && text.length < 60) return;
                      if (text.length < 25 && ['thank you', 'thanks', 'okay', 'ok'].some(k => lower.includes(k))) return;
                      if (lower.includes('www.') || lower.includes('.com') || lower.includes('subs by')) return;
                      if (isSelfReflection(text, lastCopilotResponseRef.current)) return;

                      const interviewerMsg = { 
                          id: Math.random().toString(), 
                          role: 'interviewer' as const, 
                          text: text, 
                          timestamp: Date.now() 
                      };
                      setChatHistory(prev => [...prev, interviewerMsg]);
                      
                      // Save transcription log to Firestore
                      if (currentSession) {
                        firestore.addTranscriptEntry(currentSession.id, {
                          id: interviewerMsg.id,
                          speaker: 'Interviewer',
                          text: text,
                          timestamp: interviewerMsg.timestamp
                        }).catch(err => console.error('Failed to save transcript:', err));
                      }
                      
                      generateAnswer(text, provider);
                 }
             } catch (e: any) {
                 console.error("OpenAI Transcribe Error", e);
                 setIsProcessingOpenAI(false);
                 setInterimTranscript('');
                 setError("Transcription Failed: " + e.message);
                 if (e.message.includes("Incorrect API key") || e.message.includes("401")) {
                    stopCapturing();
                    setActiveTab('setup');
                 }
             }
          } else {
             openAIAudioBufferRef.current = [];
             openAISampleCountRef.current = 0;
             hasSpeechRef.current = false;
          }
      } else if (transcriptionMode === 'ai') {
          // AI = Live (UI) + Whisper (actual). Swift replace: add Whisper first, then clear Live; only one transcription → model.
          if (isProcessingOpenAIRef.current) return;
          if (openAISampleCountRef.current > MIN_SPEECH_SAMPLES && hasSpeechRef.current) { 
             if (silenceTimerRef.current) { clearTimeout(silenceTimerRef.current); silenceTimerRef.current = null; }
             
             setIsProcessingOpenAI(true);
             isProcessingOpenAIRef.current = true;
             transcriptionBufferRef.current = '';
             
             const totalLen = openAISampleCountRef.current;
             const audioSeconds = totalLen / TARGET_SAMPLE_RATE;
             const fullBuffer = new Float32Array(totalLen);
             let offset = 0;
             for (const chunk of openAIAudioBufferRef.current) {
                 fullBuffer.set(chunk, offset);
                 offset += chunk.length;
             }
             
             openAIAudioBufferRef.current = [];
             openAISampleCountRef.current = 0;
             hasSpeechRef.current = false;
             
             addUsage('openai', { audioSeconds }, {
                 model: 'whisper-1',
                 type: 'Transcription (AI)',
                 detailStr: `${audioSeconds.toFixed(1)}s audio`
             });

             const wavBlob = encodeWAV(fullBuffer, TARGET_SAMPLE_RATE);
             
             try {
                 let text = await transcribeAudioOpenAI(wavBlob, openAIKey);
                 text = text.replace(/^Interviewer:\s*/i, '').replace(/^Candidate:\s*/i, '').trim();
                 
                 if (text.length > 1 && !containsNonLatin(text)) {
                      const lower = text.toLowerCase();
                      const fillerWords = ['thank', 'you', 'thanks', 'okay', 'ok', 'right', 'all', 'bye', 'goodbye', 'now', 'so'];
                      const words = lower.replace(/[^\w\s]/g, '').split(/\s+/);
                      const fillerCount = words.filter(w => fillerWords.includes(w)).length;
                      const ratio = fillerCount / words.length;

                      if (ratio > 0.6 && text.length < 60) { setIsProcessingOpenAI(false); isProcessingOpenAIRef.current = false; setInterimTranscript(''); return; }
                      if (text.length < 25 && ['thank you', 'thanks', 'okay', 'ok'].some(k => lower.includes(k))) { setIsProcessingOpenAI(false); isProcessingOpenAIRef.current = false; setInterimTranscript(''); return; }
                      if (lower.includes('www.') || lower.includes('.com') || lower.includes('subs by')) { setIsProcessingOpenAI(false); isProcessingOpenAIRef.current = false; setInterimTranscript(''); return; }
                      if (isSelfReflection(text, lastCopilotResponseRef.current)) { setIsProcessingOpenAI(false); isProcessingOpenAIRef.current = false; setInterimTranscript(''); return; }

                      if (lastSentTranscriptRef.current === text && Date.now() - lastSentAtRef.current < 2000) {
                        setIsProcessingOpenAI(false); isProcessingOpenAIRef.current = false; setInterimTranscript(''); return;
                      }
                      lastSentTranscriptRef.current = text;
                      lastSentAtRef.current = Date.now();

                      const interviewerMsg = { id: Math.random().toString(), role: 'interviewer' as const, text, timestamp: Date.now() };
                      flushSync(() => setChatHistory(prev => [...prev, interviewerMsg]));
                      
                      // Save transcription log to Firestore
                      if (currentSession) {
                        firestore.addTranscriptEntry(currentSession.id, {
                          id: interviewerMsg.id,
                          speaker: 'Interviewer',
                          text: text,
                          timestamp: interviewerMsg.timestamp
                        }).catch(err => console.error('Failed to save transcript:', err));
                      }
                      
                      setInterimTranscript('');
                      setIsProcessingOpenAI(false);
                      isProcessingOpenAIRef.current = false;
                      generateAnswer(text, provider);
                 } else {
                      setIsProcessingOpenAI(false);
                      isProcessingOpenAIRef.current = false;
                      setInterimTranscript('');
                 }
             } catch (e: any) {
                 console.error("AI (Whisper) Transcribe Error", e);
                 setIsProcessingOpenAI(false);
                 isProcessingOpenAIRef.current = false;
                 setInterimTranscript('');
                 setError("AI Transcription Failed: " + (e?.message ?? String(e)));
                 if (e?.message?.includes("Incorrect API key") || e?.message?.includes("401")) {
                    stopCapturing();
                    setActiveTab('setup');
                 }
             }
          } else {
             openAIAudioBufferRef.current = [];
             openAISampleCountRef.current = 0;
             hasSpeechRef.current = false;
          }
      }
  }, [generateAnswer, provider, transcriptionMode, openAIKey, stopCapturing, addUsage]);

  // CRITICAL: Use a ref to hold the latest handleTurnCommit function.
  // This ensures that asynchronous callbacks from the audio/AI session (which are defined once at start)
  // can always call the most up-to-date version of handleTurnCommit (which closes over the latest context/settings).
  const handleTurnCommitRef = useRef(handleTurnCommit);
  useEffect(() => { handleTurnCommitRef.current = handleTurnCommit; }, [handleTurnCommit]);

  const handleImageSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    
    if (!file.type.startsWith('image/')) {
      setError('Please select an image file');
      return;
    }
    
    const reader = new FileReader();
    reader.onload = (event) => {
      const result = event.target?.result as string;
      setSelectedImage(result);
    };
    reader.onerror = () => {
      setError('Failed to read image file');
    };
    reader.readAsDataURL(file);
  };

  const handleRemoveImage = () => {
    setSelectedImage(null);
    if (imageInputRef.current) imageInputRef.current.value = '';
  };

  const handleScreenCapture = () => {
    try {
      const { ipcRenderer } = (window as any).require('electron');
      ipcRenderer.send('start-screen-capture');
    } catch (err) {
      console.error('Failed to start screen capture:', err);
      setError('Screen capture is only available in Electron app');
    }
  };

  // Listen for screen capture results
  useEffect(() => {
    try {
      const { ipcRenderer } = (window as any).require('electron');
      
      const handleCaptureResult = (_event: any, dataURL: string) => {
        setSelectedImage(dataURL);
        setError(null);
      };
      
      const handleCaptureError = (_event: any, error: string) => {
        setError(`Screen capture failed: ${error}`);
      };
      
      ipcRenderer.on('screen-capture-result', handleCaptureResult);
      ipcRenderer.on('screen-capture-error', handleCaptureError);
      
      return () => {
        ipcRenderer.removeListener('screen-capture-result', handleCaptureResult);
        ipcRenderer.removeListener('screen-capture-error', handleCaptureError);
      };
    } catch (err) {
      // Not in Electron environment, ignore
    }
  }, []);

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const text = manualInput.trim();
    if (text || selectedImage) {
      const questionText = text || (selectedImage ? 'Analyze this image and answer the question shown.' : '');
      const imageData = selectedImage || undefined;
      setManualInput('');
      setSelectedImage(null);
      if (imageInputRef.current) imageInputRef.current.value = '';
      
      const interviewerMsg = { 
        id: Math.random().toString(), 
        role: 'interviewer' as const, 
        text: questionText, 
        timestamp: Date.now(),
        image: imageData
      };
      setChatHistory(prev => [...prev, interviewerMsg]);
      
      // Save transcription log to Firestore
      if (currentSession) {
        firestore.addTranscriptEntry(currentSession.id, {
          id: interviewerMsg.id,
          speaker: 'Interviewer',
          text: questionText,
          timestamp: interviewerMsg.timestamp
        }).catch(err => console.error('Failed to save transcript:', err));
      }
      
      generateAnswer(questionText, provider, imageData);
    }
  };

  const handleRegenerate = useCallback(() => {
    if (chatHistory.some(m => m.isGenerating)) return;
    const lastInterviewerMsg = [...chatHistory].reverse().find(m => m.role === 'interviewer');
    if (lastInterviewerMsg) {
      generateAnswer(lastInterviewerMsg.text, provider, lastInterviewerMsg.image);
    }
  }, [chatHistory, generateAnswer, provider]);

  // Edit and regenerate handlers for individual messages
  const handleEditMessage = useCallback((msgId: string, currentText: string) => {
    setEditingMessageId(msgId);
    setEditedText(currentText);
  }, []);

  const handleCancelEdit = useCallback(() => {
    setEditingMessageId(null);
    setEditedText('');
  }, []);

  const handleSaveEdit = useCallback((msgId: string, originalImage?: string) => {
    const textToUse = editedText.trim();
    if (!textToUse && !originalImage) {
      setEditingMessageId(null);
      setEditedText('');
      return;
    }
    
    // Update the interviewer message text in history (immediately visible)
    setChatHistory(prev => {
      const updated = prev.map(msg => 
        msg.id === msgId 
          ? { ...msg, text: textToUse || msg.text }
          : msg
      );
      
      // Remove any existing copilot response that follows this interviewer message
      // This ensures we replace the old answer with a new one
      const interviewerIndex = updated.findIndex(msg => msg.id === msgId);
      if (interviewerIndex >= 0) {
        // Remove any copilot messages immediately after this interviewer message
        const toRemove: string[] = [];
        for (let i = interviewerIndex + 1; i < updated.length; i++) {
          if (updated[i].role === 'copilot') {
            toRemove.push(updated[i].id);
          } else {
            break; // Stop at next interviewer message
          }
        }
        return updated.filter(msg => !toRemove.includes(msg.id));
      }
      return updated;
    });
    
    // Regenerate answer with edited text (preserve image)
    // This will add a new copilot response, completing the Q&A pair
    generateAnswer(textToUse || (originalImage ? 'Analyze this image and answer the question shown.' : ''), provider, originalImage);
    
    // Clear edit state
    setEditingMessageId(null);
    setEditedText('');
  }, [editedText, generateAnswer, provider]);

  const handleRegenerateMessage = useCallback((msgId: string) => {
    if (chatHistory.some(m => m.isGenerating)) return;
    const msg = chatHistory.find(m => m.id === msgId);
    if (!msg || msg.role !== 'interviewer') return;
    
    // Remove any existing copilot response that follows this interviewer message
    setChatHistory(prev => {
      const interviewerIndex = prev.findIndex(m => m.id === msgId);
      if (interviewerIndex >= 0) {
        const toRemove: string[] = [];
        for (let i = interviewerIndex + 1; i < prev.length; i++) {
          if (prev[i].role === 'copilot') {
            toRemove.push(prev[i].id);
          } else {
            break; // Stop at next interviewer message
          }
        }
        return prev.filter(m => !toRemove.includes(m.id));
      }
      return prev;
    });
    
    // Regenerate with same text and image (will add new copilot response)
    generateAnswer(msg.text, provider, msg.image);
  }, [chatHistory, generateAnswer, provider]);

  const handleStopGeneration = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setChatHistory(prev => prev.map(msg => 
      msg.isGenerating ? { ...msg, isGenerating: false } : msg
    ));
  }, []);

  const startCapturing = async () => {
    // Check API Key Validity
    if (provider === 'openai' && (!openAIKey || openAIKey.length < 5)) {
        setError("OpenAI Key missing. Please add it in Settings.");
        setActiveTab('setup');
        return;
      }
    
    if ((transcriptionMode === 'gemini-live' || transcriptionMode === 'ai') && !process.env.API_KEY) {
      setError("Gemini API Key missing. Please add it to .env file.");
      setActiveTab('setup');
      return;
    }
    if (transcriptionMode === 'ai' && (!openAIKey || openAIKey.length < 5)) {
      setError("AI mode needs OpenAI key (Whisper). Add it in Settings.");
      setActiveTab('setup');
      return;
    }

    try {
      setError(null);
      setWarning(null);
      
      // Audio engine: 16kHz (speech models), interactive latency, FFT 256 → 128 bins (~60 checks/sec)
      const ctx = new (window.AudioContext || (window as any).webkitAudioContext)({ latencyHint: 'interactive', sampleRate: TARGET_SAMPLE_RATE });
      await ctx.resume();
      audioContextRef.current = ctx;

      let micStream: MediaStream | null = null;
      let sysStream: MediaStream | null = null;

      if (micEnabled) {
        try { 
          micStream = await navigator.mediaDevices.getUserMedia({ 
            audio: { 
              echoCancellation: true, 
              noiseSuppression: true, 
              autoGainControl: true, 
              channelCount: 1, 
              sampleRate: TARGET_SAMPLE_RATE 
            } 
          }); 
          micStreamRef.current = micStream; 
        } catch (e) { 
          console.warn("Mic failed", e); 
        }
      }

      if (systemEnabled) {
        // Try BlackHole first if available
        if (hasBlackHole && audioInputMode === 'blackhole') {
          try {
            const blackHoleDevice = availableAudioDevices.find(d => 
              d.label.toLowerCase().includes('blackhole') || 
              d.label.toLowerCase().includes('black hole')
            );
            
            if (blackHoleDevice) {
              sysStream = await navigator.mediaDevices.getUserMedia({
                audio: {
                  deviceId: { exact: blackHoleDevice.deviceId },
                  echoCancellation: false, // Don't modify system audio
                  noiseSuppression: false,
                  autoGainControl: false,
                  channelCount: 2,
                  sampleRate: TARGET_SAMPLE_RATE
                }
              });
              sysStreamRef.current = sysStream;
              console.log('✅ Using BlackHole for system audio');
            }
          } catch (e: any) {
            console.warn("BlackHole capture failed:", e);
            setWarning("BlackHole capture failed. Check Audio MIDI Setup configuration.");
            setSystemEnabled(false);
            setTimeout(() => setWarning(null), 5000);
          }
        } else {
          // Fallback to screen sharing for system audio
          try { 
            sysStream = await (navigator.mediaDevices as any).getDisplayMedia({ 
              video: { width: 1, height: 1, displaySurface: 'monitor' }, 
              audio: { 
                echoCancellation: true, 
                noiseSuppression: true, 
                autoGainControl: true 
              }, 
              selfBrowserSurface: 'exclude' 
            }); 
            sysStreamRef.current = sysStream;
            console.log('✅ Using screen sharing for system audio');
          } catch (e: any) { 
            console.warn("System audio failed", e);
            if (micStream) { 
              setWarning("System audio blocked/cancelled. Using Mic only."); 
              setSystemEnabled(false); 
              setTimeout(() => setWarning(null), 5000); 
            }
          }
        }
      }

      if (!micStream && !sysStream) throw new Error("No audio sources. Please check permissions.");

      const inputGain = ctx.createGain();
      inputGain.gain.value = micSensitivity; 
      inputGainRef.current = inputGain;

      if (micStream) ctx.createMediaStreamSource(micStream).connect(inputGain);
      if (sysStream) ctx.createMediaStreamSource(sysStream).connect(inputGain);

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;  // 128 frequency bins; low-res but fast for ~60 volume checks/sec
      analyser.smoothingTimeConstant = 0.5;
      inputGain.connect(analyser);

      const silentNode = ctx.createGain();
      silentNode.gain.value = 0;
      const processor = ctx.createScriptProcessor(512, 1, 1);
      analyser.connect(processor);
      processor.connect(silentNode);
      silentNode.connect(ctx.destination);

      isCapturingRef.current = true;
      setIsCapturing(true); 
      setIsAIReady(true); // Mark AI as ready
      setActiveTab('copilot');

      // Create new session
      const startNewSession = async () => {
        try {
          const startTime = Date.now();
          setSessionStartTime(startTime);
          setIsSessionPaused(false);
          setTotalPausedDuration(0);
          
          const sessionData: Partial<Session> = {
            startTime,
            endTime: null,
            duration: 0,
            status: 'active',
            context: {
              role: context.role || '',
              domain: context.domain || '',
              resumeSummary: context.resume.substring(0, 200),
              jdSummary: context.jobDescription.substring(0, 200)
            },
            stats: {
              totalCost: 0,
              messageCount: 0,
              regenerationCount: 0
            },
            pauseEvents: []
          };

          const sessionId = await firestore.createSession(sessionData);
          const newSession: Session = {
            id: sessionId,
            startTime,
            endTime: null,
            duration: 0,
            status: 'active',
            context: sessionData.context!,
            stats: sessionData.stats!,
            pauseEvents: [],
            createdAt: startTime,
            updatedAt: startTime
          };
          setCurrentSession(newSession);

          // Auto-save session every 5 seconds
          sessionUpdateIntervalRef.current = setInterval(() => {
            setCurrentSession(prev => {
              if (prev && prev.id === sessionId && !isSessionPaused) {
                const now = Date.now();
                const activeDuration = now - startTime - totalPausedDuration;
                firestore.updateSession(sessionId, {
                  duration: activeDuration,
                  stats: {
                    ...prev.stats,
                    totalCost: sessionUsage.gemini.totalCost + sessionUsage.openai.totalCost,
                    messageCount: chatHistory.length
                  }
                }).catch(err => console.error('Failed to update session:', err));
              }
              return prev;
            });
          }, 5000);
        } catch (err: any) {
          console.error('Failed to create session:', err);
          // Don't show error - local sessions work fine without Firebase
          // Just create a local session ID
          const startTime = Date.now();
          setSessionStartTime(startTime);
          setIsSessionPaused(false);
          setTotalPausedDuration(0);
          
          const localSessionId = `local-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
          const newSession: Session = {
            id: localSessionId,
            startTime,
            endTime: null,
            duration: 0,
            status: 'active',
            context: {
              role: context.role || '',
              domain: context.domain || '',
              resumeSummary: context.resume.substring(0, 200),
              jdSummary: context.jobDescription.substring(0, 200)
            },
            stats: {
              totalCost: 0,
              messageCount: 0,
              regenerationCount: 0
            },
            pauseEvents: [],
            createdAt: startTime,
            updatedAt: startTime
          };
          setCurrentSession(newSession);
          console.log('📦 Created local session (Firestore not configured)');
        }
      };
      startNewSession();

      const updateLevel = () => {
        if (!isCapturingRef.current) return;
        const dataArray = new Uint8Array(analyser.frequencyBinCount);
        analyser.getByteFrequencyData(dataArray);

        if (visualizerCanvasRef.current) {
          const canvas = visualizerCanvasRef.current;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            const width = canvas.width;
            const height = canvas.height;
            ctx.clearRect(0, 0, width, height);
            const barCount = 20; 
            const step = Math.floor(dataArray.length / barCount);
            const barWidth = (width / barCount) - 2;
            for(let i = 0; i < barCount; i++) {
              const value = dataArray[i * step];
              const percent = value / 255;
              const barHeight = Math.max(2, (percent * percent) * height * 1.5); 
              const x = i * (barWidth + 2);
              const y = (height - barHeight) / 2;
              ctx.fillStyle = value > NOISE_FLOOR_THRESHOLD ? '#4ade80' : '#22c55e40';
              ctx.beginPath();
              ctx.roundRect(x, y, barWidth, barHeight, 2);
              ctx.fill();
            }
          }
        }

        let sum = 0;
        for (let i = 0; i < dataArray.length; i++) sum += dataArray[i];
        
        // Audio energy-based silence detection for Whisper, AI, and Live modes
        // Whisper & AI: Energy-based VAD (800ms silence). Waits for natural pause → one coherent transcript per turn.
        // Live: punctuation + turnComplete only (no energy VAD).
        const mode = transcriptionModeRef.current;
        if (mode === 'whisper' || mode === 'ai') {
           const avgEnergy = sum / dataArray.length;
           if (avgEnergy > NOISE_FLOOR_THRESHOLD) {
               if (silenceTimerRef.current) { clearTimeout(silenceTimerRef.current); silenceTimerRef.current = null; }
               if (avgEnergy > SPEECH_ACTIVATION_THRESHOLD) hasSpeechRef.current = true;
           } else {
               if (!silenceTimerRef.current && hasSpeechRef.current && openAISampleCountRef.current > 0) {
                   silenceTimerRef.current = setTimeout(() => handleTurnCommitRef.current(), SILENCE_TIMER_MS_OPENAI);
               }
           }
        }
        requestAnimationFrame(updateLevel);
      };
      updateLevel();

      // Web Speech API for visual display (Whisper only). AI mode uses Live for UI.
      if (transcriptionMode === 'whisper') {
         const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
         if (SpeechRecognition) {
            const recognition = new SpeechRecognition();
            recognition.continuous = true;
            recognition.interimResults = true;
            recognition.lang = 'en-US';
            recognition.onresult = (event: any) => {
              const transcript = Array.from(event.results).map((r: any) => r[0].transcript).join('');
              flushSync(() => setInterimTranscript(transcript));
            };
            recognition.onend = () => { if (isCapturingRef.current && transcriptionMode === 'whisper') try { recognition.start(); } catch(e) {} };
            recognition.start();
            recognitionRef.current = recognition;
         }
      }

      // Gemini Live: (1) Live mode = transcript + optional model. (2) AI mode = Live UI only; Whisper does actual + LLM.
      if (transcriptionMode === 'gemini-live' || transcriptionMode === 'ai') {
          const initializeGeminiLive = async () => {
            const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });
            return ai.live.connect({
              model: 'gemini-2.0-flash-exp',
              callbacks: {
                onopen: () => {
                  console.log("✅ Gemini Live Connected - Transcription Active");
                  setIsAIReady(true);
                  isAIReadyRef.current = true;
                },
                onmessage: async (message: LiveServerMessage) => {
                  if (message.serverContent?.inputTranscription?.text) {
                    const transcribedText = message.serverContent.inputTranscription.text;
                    if (containsNonLatin(transcribedText)) return;
                    hasSpeechRef.current = true;
                    transcriptionBufferRef.current += transcribedText;
                    if (!isProcessingOpenAIRef.current) {
                      flushSync(() => setInterimTranscript(transcriptionBufferRef.current));
                    }
                    // AI mode: commit via energy-based VAD (800ms silence) only. Live UI only; no punctuation timer.
                    // Live mode: punctuation-aware timer (?.! → 250ms, "," → 1200ms, else 600ms) + turnComplete.
                    if (transcriptionMode === 'gemini-live') {
                      if (silenceTimerRef.current) { clearTimeout(silenceTimerRef.current); silenceTimerRef.current = null; }
                      const trimmed = transcriptionBufferRef.current.trim();
                      if (trimmed.length > 1) {
                        const timeoutMs = getPunctuationTimeoutMs(trimmed);
                        silenceTimerRef.current = setTimeout(() => handleTurnCommitRef.current(), timeoutMs);
                      }
                    }
                  }
                  if (message.serverContent?.modelTurn && (provider === 'openai' || transcriptionMode === 'ai')) {
                    if (provider === 'openai') console.log("🔇 Ignoring Gemini response (using OpenAI for answers)");
                    if (transcriptionMode === 'ai') return;
                    return;
                  }
                  if (message.serverContent?.turnComplete && transcriptionMode === 'gemini-live' && transcriptionBufferRef.current.trim().length > 0) {
                    handleTurnCommitRef.current();
                  }
                },
                onerror: (e: any) => {
                  console.error("❌ Gemini Live Error:", e);
                  setError("Live Session Error: " + (e.message || "Connection terminated"));
                },
                onclose: () => {
                  console.warn("⚠️ Gemini Live session closed");
                  sessionRef.current = null;
                  setIsAIReady(false);
                  isAIReadyRef.current = false;
                  if (isCapturingRef.current && (transcriptionMode === 'gemini-live' || transcriptionMode === 'ai')) {
                    setWarning("Transcription session closed. Reconnecting...");
                    setTimeout(async () => {
                      if (isCapturingRef.current && (transcriptionMode === 'gemini-live' || transcriptionMode === 'ai')) {
                        try {
                          sessionRef.current = await initializeGeminiLive();
                          setWarning(null);
                          console.log("✅ Gemini Live reconnected");
                        } catch (err) {
                          console.error("❌ Failed to reconnect:", err);
                          setError("Failed to reconnect. Please restart the session.");
                        }
                      }
                    }, 2000);
                  }
                }
              },
              config: {
                responseModalities: (transcriptionMode === 'ai' || provider === 'openai') ? [Modality.TEXT] : [Modality.AUDIO],
                speechConfig: (transcriptionMode === 'ai' || provider === 'gemini') ? { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Zephyr' } }, languageCode: 'en-US' } : undefined,
                inputAudioTranscription: {},
                systemInstruction: (transcriptionMode === 'ai' || provider === 'openai')
                  ? "You are a transcription service. ONLY transcribe the audio to English text. Do NOT respond or provide answers. Transcribe everything accurately in English (en-US). Ignore non-English audio."
                  : "You are an attentive listener in a job interview. You ONLY speak and transcribe English (en-US). If you detect non-English audio, completely ignore it and wait for English input. Never respond to or acknowledge non-English content. Transcribe all audio input as English."
              }
            });
          };
          initializeGeminiLive().then(sess => {
            sessionRef.current = sess;
            console.log("✅ Gemini Live session stored in ref");
          }).catch(err => {
            console.error("❌ Gemini Live connection failed:", err);
            setError("Connection failed: " + err.message);
            stopCapturing();
          });
      }

      processor.onaudioprocess = (e) => {
        const inputData = e.inputBuffer.getChannelData(0);
        if (isCapturingRef.current) {
           const pcm16 = resampleTo16k(inputData, ctx.sampleRate);
           const mode = transcriptionModeRef.current;
           if (mode === 'gemini-live' || mode === 'ai') {
              if (sessionRef.current && isAIReadyRef.current) {
                try { 
                  sessionRef.current.sendRealtimeInput({ media: { data: encode(new Uint8Array(pcm16.buffer)), mimeType: `audio/pcm;rate=${TARGET_SAMPLE_RATE}` as const } }); 
                } catch(err) {
                  console.error("❌ Error sending audio to Gemini:", err);
                }
              } else if (!isAIReadyRef.current && !didLogWaitingRef.current) {
                console.log("⏳ Waiting for Gemini Live connection...");
                didLogWaitingRef.current = true;
              }
           }
           if (mode === 'whisper' || mode === 'ai') {
              const floatChunk = new Float32Array(pcm16.length);
              for (let i = 0; i < pcm16.length; i++) floatChunk[i] = pcm16[i] / 32768.0;
              openAIAudioBufferRef.current.push(floatChunk);
              openAISampleCountRef.current += floatChunk.length;
           }
        }
      };
    } catch (err) { setError((err as Error).message); stopCapturing(); }
  };

  const clearHistory = () => { setChatHistory([]); transcriptionBufferRef.current = ''; setInterimTranscript(''); };

  useEffect(() => {
    try {
      const ipc = (window as any).require?.('electron')?.ipcRenderer;
      if (!ipc) return;
      const onNano = (_: any, nano: boolean) => setIsNanoMode(nano);
      const onInvisible = (_: any, enabled: boolean) => setScreenInvisible(enabled);
      ipc.on('nano-mode-changed', onNano);
      ipc.on('screen-invisible-status', onInvisible);
      return () => {
        ipc.removeListener('nano-mode-changed', onNano);
        ipc.removeListener('screen-invisible-status', onInvisible);
      };
    } catch { /* not Electron */ }
  }, []);

  useEffect(() => {
    if (!isNanoMode) return;
    const restore = (e?: Event) => {
      console.log('🖱️ Nano restore triggered', e?.type);
      try { 
        (window as any).require('electron').ipcRenderer.send('nano-restore');
        console.log('✅ nano-restore IPC sent');
      } catch (err) { 
        console.error('❌ nano-restore IPC failed:', err);
      }
    };
    // Try multiple event types
    document.addEventListener('mousedown', restore, true);
    document.addEventListener('mouseup', restore, true);
    document.addEventListener('click', restore, true);
    document.addEventListener('pointerdown', restore, true);
    document.addEventListener('pointerup', restore, true);
    return () => {
      document.removeEventListener('mousedown', restore, true);
      document.removeEventListener('mouseup', restore, true);
      document.removeEventListener('click', restore, true);
      document.removeEventListener('pointerdown', restore, true);
      document.removeEventListener('pointerup', restore, true);
    };
  }, [isNanoMode]);

  const handleNanoMinimize = () => {
    try {
      (window as any).require('electron').ipcRenderer.send('nano-minimize');
    } catch {}
  };

  const handleNanoRestore = () => {
    console.log('🖱️ handleNanoRestore called');
    try {
      (window as any).require('electron').ipcRenderer.send('nano-restore');
      console.log('✅ handleNanoRestore IPC sent');
    } catch (err) {
      console.error('❌ handleNanoRestore IPC failed:', err);
    }
  };

  // Stealth cursor: instant hide when invisibility enabled (they clicked in-app), clear when disabled
  useEffect(() => {
    if (stealthCursorActive) setStealthCursorMouseInside(true);
    else {
      setStealthCursorMouseInside(false);
      document.body.style.removeProperty('cursor');
    }
  }, [stealthCursorActive]);

  // Re-verify cursor inside on window resize or mini ⇄ normal toggle. Prevents stale "inside" state.
  const verifyStealthCursorInside = useCallback(() => {
    if (!stealthCursorActive || !stealthCursorMouseInside || !rootRef.current) return;
    const { x, y } = stealthCursorPosRef.current;
    const el = document.elementFromPoint(x, y);
    if (!el || !rootRef.current.contains(el)) setStealthCursorMouseInside(false);
  }, [stealthCursorActive, stealthCursorMouseInside]);

  useEffect(() => {
    window.addEventListener('resize', verifyStealthCursorInside);
    return () => window.removeEventListener('resize', verifyStealthCursorInside);
  }, [verifyStealthCursorInside]);

  useEffect(() => {
    const t = setTimeout(verifyStealthCursorInside, 50);
    return () => clearTimeout(t);
  }, [isMiniMode, verifyStealthCursorInside]);

  // Stealth cursor: custom cursor + cursor:none only when mouse INSIDE app (invisibility ON + click-through OFF).
  // Outside the window: normal system cursor so user can click other apps (Zoom, etc.).
  const handleStealthMouseEnter = () => {
    if (stealthCursorActive) setStealthCursorMouseInside(true);
  };
  const handleStealthMouseMove = (e: React.MouseEvent) => {
    if (stealthCursorActive) setStealthCursorPos({ x: e.clientX, y: e.clientY });
  };
  const handleStealthMouseLeave = () => {
    if (stealthCursorActive) {
      setStealthCursorMouseInside(false);
      document.body.style.removeProperty('cursor');
    }
  };
  // Reinforce cursor:none on mousedown/pointerdown to prevent OS/browser click flash
  const handleStealthPointerDown = () => {
    if (stealthCursorHide) document.body.style.setProperty('cursor', 'none', 'important');
  };

  // Launch screen share test floating window
  const handleLaunchScreenShareTest = useCallback(() => {
    try {
      const { ipcRenderer } = window.require('electron');
      ipcRenderer.send('open-screen-share-test-window');
    } catch (e) {
      console.error('Failed to launch screen share test window:', e);
      setError('Failed to launch test window. Make sure you are running in Electron.');
    }
  }, []);

  // Toggle mini mode
  const toggleMiniMode = () => {
    const newMiniMode = !isMiniMode;
    console.log('Toggling mini mode to:', newMiniMode);
    setIsMiniMode(newMiniMode);
    if (!newMiniMode) setSidebarHovered(false);
    
    // Notify Electron to resize window
    try {
      const { ipcRenderer } = window.require('electron');
      console.log('Sending IPC message: set-mini-mode', newMiniMode);
      ipcRenderer.send('set-mini-mode', newMiniMode);
      console.log('IPC message sent successfully');
    } catch (e) {
      console.error('IPC Error:', e);
      console.log('Not in Electron environment or IPC not available');
    }
  };

  const stealthCursorHide = stealthCursorActive && stealthCursorMouseInside;

  const clampedCursorX = Math.max(0, Math.min(typeof window !== 'undefined' ? window.innerWidth - 24 : 9999, stealthCursorPos.x));
  const clampedCursorY = Math.max(0, Math.min(typeof window !== 'undefined' ? window.innerHeight - 24 : 9999, stealthCursorPos.y));

  return (
    <div 
      ref={rootRef}
      className={`relative flex flex-col h-screen ${isMiniMode ? 'max-w-[600px]' : 'max-w-full'} text-[#ececec] overflow-hidden font-sans selection:bg-blue-600/30 transition-all duration-300 ${stealthCursorHide ? 'stealth-cursor-active' : ''}`}
      style={{ 
        backgroundColor: `hsla(0, 0%, 5%, ${backgroundOpacity / 100})`,
        '--main-bg-opacity': `${backgroundOpacity / 100}`,
      } as React.CSSProperties}
      onMouseEnter={handleStealthMouseEnter}
      onMouseMove={handleStealthMouseMove}
      onMouseLeave={handleStealthMouseLeave}
      onMouseDown={handleStealthPointerDown}
      onPointerDown={handleStealthPointerDown}
    >
      {/* Force cursor:none everywhere when invisibility ON + mouse inside; no flash on click/focus/hover */}
      <style>{`
        body:has(.stealth-cursor-active) {
          cursor: none !important;
        }
        .stealth-cursor-active,
        .stealth-cursor-active *,
        .stealth-cursor-active *::before,
        .stealth-cursor-active *::after,
        .stealth-cursor-active *:hover,
        .stealth-cursor-active *:active,
        .stealth-cursor-active *:focus,
        .stealth-cursor-active *:focus-visible {
          cursor: none !important;
        }
        .stealth-cursor-active input,
        .stealth-cursor-active button,
        .stealth-cursor-active select,
        .stealth-cursor-active textarea,
        .stealth-cursor-active a,
        .stealth-cursor-active [role="button"],
        .stealth-cursor-active input:hover,
        .stealth-cursor-active input:active,
        .stealth-cursor-active input:focus,
        .stealth-cursor-active button:hover,
        .stealth-cursor-active button:active,
        .stealth-cursor-active button:focus {
          cursor: none !important;
        }
      `}</style>
      {/* Stealth cursor: custom cursor only when mouse INSIDE app; outside = normal system cursor for clicking other apps */}
      {stealthCursorHide && (
        <div
          className="pointer-events-none fixed z-[99998]"
          style={{
            left: clampedCursorX,
            top: clampedCursorY,
            transform: 'translate(2px, 2px)',
          }}
          aria-hidden
        >
          <MousePointer size={20} className="text-white drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]" strokeWidth={2} />
        </div>
      )}
      {isNanoMode && (
        <div
          role="button"
          tabIndex={0}
          onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); handleNanoRestore(); }}
          onMouseUp={(e) => { e.preventDefault(); e.stopPropagation(); handleNanoRestore(); }}
          onClick={(e) => { e.preventDefault(); e.stopPropagation(); handleNanoRestore(); }}
          onPointerDown={(e) => { e.preventDefault(); e.stopPropagation(); handleNanoRestore(); }}
          onPointerUp={(e) => { e.preventDefault(); e.stopPropagation(); handleNanoRestore(); }}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleNanoRestore(); } }}
          className="fixed inset-0 z-[99999] w-screen h-screen flex items-center justify-center bg-[#0d0d0d] border border-[#222] cursor-pointer focus:outline-none focus:ring-2 focus:ring-blue-500/50"
          style={{ 
            WebkitAppRegion: 'no-drag', 
            touchAction: 'manipulation', 
            pointerEvents: 'auto',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            width: '100vw',
            height: '100vh'
          } as React.CSSProperties}
        >
          <div className="flex flex-col items-center gap-1 text-slate-400 text-[10px] pointer-events-none">
            <Zap className="w-6 h-6 text-blue-500" />
            <span>Click to restore</span>
          </div>
        </div>
      )}
      <header 
        className={`flex ${isMiniMode ? 'flex-col gap-2 px-3 py-2' : 'flex-row items-center justify-between gap-6 pl-6 pr-10 py-4'} border-b border-[#222]`} 
        style={{ 
          backgroundColor: `hsla(0, 0%, 5%, ${Math.min(backgroundOpacity / 100 + 0.1, 1)})`,
          WebkitAppRegion: screenInvisible ? 'no-drag' : (isNanoMode ? 'no-drag' : 'drag')
        } as React.CSSProperties}
      >
        {/* Row 1: Logo, Title (draggable), and (mini only) Start + Audio + Expand (no-drag) */}
        <div className="flex items-center justify-between w-full">
          <div className="flex items-center gap-3 flex-1 min-w-0 ml-[52px]">
            <div className={`${isMiniMode ? 'w-7 h-7' : 'w-10 h-10'} bg-blue-600 rounded-lg flex items-center justify-center shadow-lg shadow-blue-600/20 flex-shrink-0`}>
              <Zap className={`text-white ${isMiniMode ? 'w-4 h-4' : 'w-6 h-6'}`} />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className={`${isMiniMode ? 'text-sm' : 'text-lg'} font-bold tracking-tight`}>
                  Interview Copilot
                </h1>
              </div>
              {!isMiniMode && (
                <p className={`text-[10px] font-black uppercase tracking-widest ${
                  isCapturing 
                    ? (isAIReady ? 'text-green-500' : 'text-yellow-500') 
                    : 'text-slate-500'
                }`}>
                  {isCapturing 
                    ? (isAIReady 
                        ? '✓ Listening' 
                        : '⏳ Connecting...'
                      ) 
                    : 'Ready'
                  }
                </p>
              )}
            </div>
          </div>
          {/* Mini mode: Start + Audio + Expand + Nano on top row - no-drag so buttons stay clickable */}
          {isMiniMode && (
            <div className="flex items-center gap-1 flex-shrink-0" style={{WebkitAppRegion: 'no-drag'} as React.CSSProperties}>
              <button 
                onClick={() => setMicEnabled(!micEnabled)} 
                className="p-1 rounded-lg transition-all text-[#1a1a1a] bg-[#2d2d2d] hover:bg-[#3d3d3d]"
                title={micEnabled ? "Microphone: ON" : "Microphone: OFF"}
              >
                <Mic size={14} className={micEnabled ? 'text-blue-400' : 'text-slate-500'} />
              </button>
              <button 
                onClick={() => setSystemEnabled(!systemEnabled)} 
                className="p-1 rounded-lg transition-all text-[#1a1a1a] bg-[#2d2d2d] hover:bg-[#3d3d3d]"
                title={systemEnabled ? "System Audio: ON" : "System Audio: OFF"}
              >
                <Monitor size={14} className={systemEnabled ? 'text-cyan-400' : 'text-slate-500'} />
              </button>
              <button 
                onClick={isCapturing ? stopCapturing : startCapturing} 
                className={`flex items-center gap-1 px-2 py-1 text-[10px] rounded-lg font-bold transition-all ${isCapturing ? 'bg-[#222] text-white' : 'bg-blue-600 hover:bg-blue-500 text-white'}`}
              >
                {isCapturing ? <Square size={10} fill="currentColor" /> : <Play size={10} fill="currentColor" />}
                {isCapturing ? 'Stop' : 'Start'}
              </button>
              <button 
                onClick={toggleMiniMode} 
                className="p-1.5 rounded-lg transition-colors text-orange-400 bg-[#1a1a1a] hover:bg-[#2d2d2d]"
                title="Exit Mini Mode"
              >
                <Maximize2 size={16} />
              </button>
              {/* Nano-minimize: shrink to 100x100; click window to restore - Mini mode only */}
              {!isNanoMode && typeof (window as any).require !== 'undefined' && (
                <button 
                  onClick={handleNanoMinimize}
                  className="p-1.5 rounded-lg transition-colors text-slate-600 hover:text-slate-300"
                  title="Nano (100×100) – click window to restore"
                >
                  <Minimize size={16} />
                </button>
              )}
            </div>
          )}
        </div>
        
        {/* Row 2: Controls - no-drag on each group so gaps/empty space stay draggable */}
        <div className={`flex items-center justify-center ${isMiniMode ? 'w-full justify-between gap-1' : 'gap-4 flex-shrink-0'}`}>
          {/* Transcription Mode Toggle - Hot-Swappable: Live | Whisper | AI */}
          <div className={`flex bg-[#1a1a1a] rounded-lg border border-[#2d2d2d] ${isMiniMode ? 'p-0.5' : 'p-1'}`} style={{WebkitAppRegion: 'no-drag'} as React.CSSProperties}>
            <button 
              onClick={() => handleTranscriptionModeSwitch('gemini-live')} 
              className={`${isMiniMode ? 'px-2 py-1 text-[10px]' : 'px-3 py-1.5 text-xs'} rounded-lg font-bold transition-all relative ${
                transcriptionMode === 'gemini-live' 
                  ? 'bg-[#2d2d2d] text-white shadow-sm' + (isCapturing ? ' animate-pulse' : '')
                  : 'text-slate-500 hover:text-slate-300'
              }`} 
              title={isCapturing 
                ? "Live mode active - Click to switch (hot-swap)"
                : "Real-time streaming transcription (word-by-word)"
              }
            >
              {isMiniMode ? '🎤' : '🎤 Live'}
              {transcriptionMode === 'gemini-live' && isCapturing && (
                <span className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 bg-green-500 rounded-full animate-pulse"></span>
              )}
            </button>
            <button 
              onClick={() => handleTranscriptionModeSwitch('whisper')} 
              className={`${isMiniMode ? 'px-2 py-1 text-[10px]' : 'px-3 py-1.5 text-xs'} rounded-lg font-bold transition-all relative ${
                transcriptionMode === 'whisper' 
                  ? 'bg-[#2d2d2d] text-white shadow-sm' + (isCapturing ? ' animate-pulse' : '')
                  : 'text-slate-500 hover:text-slate-300'
              }`} 
              title={isCapturing
                ? "Whisper mode active - Click to switch (hot-swap)"
                : "Batch transcription via OpenAI Whisper (after sentence)"
              }
            >
              {isMiniMode ? '🎙️' : '🎙️ Whisper'}
              {transcriptionMode === 'whisper' && isCapturing && (
                <span className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 bg-orange-500 rounded-full animate-pulse"></span>
              )}
            </button>
            <button 
              onClick={() => handleTranscriptionModeSwitch('ai')} 
              className={`${isMiniMode ? 'px-2 py-1 text-[10px]' : 'px-3 py-1.5 text-xs'} rounded-lg font-bold transition-all relative ${
                transcriptionMode === 'ai' 
                  ? 'bg-[#2d2d2d] text-white shadow-sm' + (isCapturing ? ' animate-pulse' : '')
                  : 'text-slate-500 hover:text-slate-300'
              }`} 
              title={isCapturing
                ? "AI mode active - Click to switch (hot-swap)"
                : "Live transcript in UI; Whisper replaces on commit, then send to model"
              }
            >
              {isMiniMode ? '🤖' : '🤖 AI'}
              {transcriptionMode === 'ai' && isCapturing && (
                <span className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 bg-purple-500 rounded-full animate-pulse"></span>
              )}
            </button>
          </div>
          
          {/* AI Provider Toggle - Hot-Swappable */}
          <div className={`flex bg-[#1a1a1a] rounded-lg border border-[#2d2d2d] ${isMiniMode ? 'p-0.5' : 'p-1'}`} style={{WebkitAppRegion: 'no-drag'} as React.CSSProperties}>
            <button 
              onClick={() => handleAIProviderSwitch('gemini')} 
              className={`${isMiniMode ? 'px-2 py-1 text-[10px]' : 'px-3 py-1.5 text-xs'} rounded-lg font-bold transition-all relative ${
                provider === 'gemini' 
                  ? 'bg-[#2d2d2d] text-white shadow-sm' + (isCapturing ? ' animate-pulse' : '')
                  : 'text-slate-500 hover:text-slate-300'
              }`}
              title={isCapturing
                ? "Gemini AI active - Click to switch to OpenAI (hot-swap)"
                : "Use Google Gemini 2.0 Flash for AI responses"
              }
            >
              Gemini
              {provider === 'gemini' && isCapturing && (
                <span className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 bg-blue-500 rounded-full animate-pulse"></span>
              )}
            </button>
            <button 
              onClick={() => handleAIProviderSwitch('openai')} 
              className={`${isMiniMode ? 'px-2 py-1 text-[10px]' : 'px-3 py-1.5 text-xs'} rounded-lg font-bold transition-all relative ${
                provider === 'openai' 
                  ? 'bg-[#2d2d2d] text-white shadow-sm' + (isCapturing ? ' animate-pulse' : '')
                  : 'text-slate-500 hover:text-slate-300'
              }`}
              title={isCapturing
                ? "OpenAI GPT-4o-mini active - Click to switch to Gemini (hot-swap)"
                : "Use OpenAI GPT-4o-mini for AI responses"
              }
            >
              OpenAI
              {provider === 'openai' && isCapturing && (
                <span className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 bg-purple-500 rounded-full animate-pulse"></span>
              )}
            </button>
          </div>
          
          {/* Stealth Mode Controls */}
          <div className={`flex items-center bg-[#1a1a1a] rounded-lg border border-[#2d2d2d] ${isMiniMode ? 'px-1.5 py-1 gap-1' : 'px-3 py-1.5 gap-3'}`} style={{WebkitAppRegion: 'no-drag'} as React.CSSProperties}>
            <StealthMode opacity={backgroundOpacity} onOpacityChange={setBackgroundOpacity} onStealthCursorActiveChange={setStealthCursorActive} />
          </div>
          
          {/* Nano-minimize: shrink to 100x100; click window to restore - Normal mode only (mini: in top row) */}
          {!isMiniMode && !isNanoMode && typeof (window as any).require !== 'undefined' && (
            <button 
              onClick={handleNanoMinimize}
              className="p-2 rounded-lg transition-colors text-slate-600 hover:text-slate-300"
              title="Nano (100×100) – click window to restore"
              style={{WebkitAppRegion: 'no-drag'} as React.CSSProperties}
            >
              <Minimize size={18} />
            </button>
          )}
          {/* Mini Mode Toggle - Normal mode only */}
          {!isMiniMode && (
            <button 
              onClick={toggleMiniMode} 
              className="p-2 rounded-lg transition-colors text-slate-600 hover:text-slate-300"
              title="Enter Mini Mode"
              style={{WebkitAppRegion: 'no-drag'} as React.CSSProperties}
            >
              <Minimize2 size={18} />
            </button>
          )}
          
          {/* Mic & System Audio - Normal mode only (mini: in top row) */}
          {!isMiniMode && (
            <div className="flex items-center bg-[#1a1a1a] rounded-lg border border-[#2d2d2d] px-3 py-1.5 gap-3" style={{WebkitAppRegion: 'no-drag'} as React.CSSProperties}>
              <button 
                onClick={() => setMicEnabled(!micEnabled)} 
                className={`p-1.5 rounded-lg transition-all relative ${
                  micEnabled 
                    ? 'text-blue-400' + (isCapturing ? ' animate-pulse' : '')
                    : 'text-slate-600 hover:text-slate-400'
                }`} 
                title={micEnabled ? "Microphone: ON (Click to disable)" : "Microphone: OFF (Click to enable)"}
              >
                <Mic size={18} />
                {micEnabled && isCapturing && (
                  <span className="absolute -top-0.5 -right-0.5 w-2 h-2 bg-blue-500 rounded-full animate-pulse"></span>
                )}
              </button>
              <button 
                onClick={() => setSystemEnabled(!systemEnabled)} 
                className={`p-1.5 rounded-lg transition-all relative ${
                  systemEnabled 
                    ? 'text-cyan-400' + (isCapturing ? ' animate-pulse' : '')
                    : 'text-slate-600 hover:text-slate-400'
                }`}
                title={systemEnabled 
                  ? `System Audio: ON - ${hasBlackHole && audioInputMode === 'blackhole' ? 'BlackHole' : 'Screen Sharing'} (Click to disable)`
                  : "System Audio: OFF (Click to enable)"
                }
              >
                <Monitor size={18} />
                {systemEnabled && isCapturing && (
                  <span className="absolute -top-0.5 -right-0.5 w-2 h-2 bg-cyan-500 rounded-full animate-pulse"></span>
                )}
                {systemEnabled && hasBlackHole && audioInputMode === 'blackhole' && !isCapturing && (
                  <span className="absolute -top-1 -right-1 w-2 h-2 bg-green-500 rounded-full border border-[#1a1a1a]"></span>
                )}
              </button>
            </div>
          )}
          
          {/* Start/Stop Button - Normal mode only (mini: in top row) */}
          {!isMiniMode && (
            <button onClick={isCapturing ? stopCapturing : startCapturing} className={`flex items-center gap-1.5 px-6 py-2.5 text-sm rounded-xl font-bold transition-all shadow-lg active:scale-95 whitespace-nowrap ${isCapturing ? 'bg-[#222] hover:bg-[#333] text-white' : 'bg-blue-600 hover:bg-blue-500 text-white'}`} style={{WebkitAppRegion: 'no-drag'} as React.CSSProperties}>
              {isCapturing ? <Square size={14} fill="currentColor" /> : <Play size={14} fill="currentColor" />}
              {isCapturing ? 'End Session' : 'Start Session'}
            </button>
          )}
        </div>
      </header>

      {/* Connection Status Banner */}
      {isCapturing && !isAIReady && (
        <div className="bg-gradient-to-r from-yellow-900/40 to-orange-900/40 border-b border-yellow-500/40 px-4 py-2.5 flex items-center gap-3 animate-pulse">
          <Loader2 className="w-4 h-4 text-yellow-300 animate-spin" />
          <p className="text-xs font-bold text-yellow-200">
            ⚠️ Connecting to {provider === 'gemini' ? 'Google Gemini 2.0 Flash' : 'OpenAI GPT-4o-mini'}... 
            <span className="text-yellow-300/70 ml-1">Your voice will be captured once ready.</span>
          </p>
        </div>
      )}

      <div className="flex flex-1 overflow-hidden relative">
        {isMiniMode ? (
          <aside 
            className={`absolute left-0 top-0 bottom-0 z-20 flex flex-col items-center border-r border-[#222] overflow-hidden transition-[width] duration-200 ease-out ${sidebarHovered ? 'w-12' : 'w-2'}`}
            style={{ backgroundColor: `hsla(0, 0%, 5%, ${backgroundOpacity / 100})` }}
            onMouseEnter={() => setSidebarHovered(true)}
            onMouseLeave={() => setSidebarHovered(false)}
          >
            <div className={`flex flex-col items-center py-3 gap-3 min-w-[48px] ${sidebarHovered ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}>
              <NavItem active={activeTab === 'setup'} onClick={() => setActiveTab('setup')} icon={<Settings size={16} />} iconSize={16} />
              <NavItem active={activeTab === 'copilot'} onClick={() => setActiveTab('copilot')} icon={<MessageSquare size={16} />} iconSize={16} />
              <NavItem active={activeTab === 'history'} onClick={() => setActiveTab('history')} icon={<History size={16} />} iconSize={16} />
              <NavItem active={activeTab === 'usage'} onClick={() => setActiveTab('usage')} icon={<PieChart size={16} />} iconSize={16} />
            </div>
            {!sidebarHovered && (
              <div className="absolute inset-y-0 left-0 w-2 flex items-center justify-center cursor-pointer" title="Show sidebar">
                <div className="w-0.5 h-8 bg-slate-600 rounded-full" />
              </div>
            )}
          </aside>
        ) : (
          <aside 
            className="w-[68px] flex flex-col items-center py-6 gap-6 border-r border-[#222]"
            style={{ backgroundColor: `hsla(0, 0%, 5%, ${backgroundOpacity / 100})` }}
          >
            <NavItem active={activeTab === 'setup'} onClick={() => setActiveTab('setup')} icon={<Settings size={24} />} />
            <NavItem active={activeTab === 'copilot'} onClick={() => setActiveTab('copilot')} icon={<MessageSquare size={24} />} />
            <NavItem active={activeTab === 'history'} onClick={() => setActiveTab('history')} icon={<History size={24} />} />
            <NavItem active={activeTab === 'usage'} onClick={() => setActiveTab('usage')} icon={<PieChart size={24} />} />
          </aside>
        )}

        <main 
          className="flex-1 flex flex-col relative min-w-0"
          style={{ backgroundColor: `hsla(0, 0%, 5%, ${backgroundOpacity / 100})` }}
        >
          {error && (
            <div className="absolute top-4 left-1/2 -translate-x-1/2 z-[100] bg-red-500/10 border border-red-500/20 px-5 py-2 rounded-full backdrop-blur-xl flex items-center gap-3 animate-in slide-in-from-top-4 duration-300 shadow-xl">
              <AlertCircle size={14} className="text-red-400" />
              <span className="text-xs font-bold text-red-200 uppercase tracking-tight">{error}</span>
              <button onClick={() => setError(null)} className="ml-2 hover:text-white"><X size={12} /></button>
            </div>
          )}
           {warning && (
            <div className="absolute top-16 left-1/2 -translate-x-1/2 z-[90] bg-yellow-500/10 border border-yellow-500/20 px-5 py-2 rounded-full backdrop-blur-xl flex items-center gap-3 animate-in slide-in-from-top-4 duration-300 shadow-xl">
              <AlertCircle size={14} className="text-yellow-400" />
              <span className="text-xs font-bold text-yellow-200 uppercase tracking-tight">{warning}</span>
               <button onClick={() => setWarning(null)} className="ml-2 hover:text-white"><X size={12} /></button>
            </div>
          )}

          {activeTab === 'setup' && (
            <div className="h-full overflow-y-auto custom-scrollbar p-10 animate-in fade-in duration-500">
              <div className="max-w-2xl mx-auto space-y-12">
                <header className="space-y-2">
                  <h2 className="text-3xl font-bold tracking-tight">Configuration</h2>
                  <p className="text-slate-500 text-sm">Customize your interview assistant.</p>
                </header>

                {/* Top: Context & Role, Resume, Job Description */}
                <div className="grid gap-8">
                  <div className="space-y-4">
                    <label className="text-xs font-black text-orange-400 uppercase tracking-widest flex items-center gap-2"><Target size={14} /> Context & Role</label>
                    <div className="grid grid-cols-2 gap-4">
                       <input className="w-full bg-[#151515] border border-[#2d2d2d] rounded-xl px-4 py-2.5 text-sm focus:border-orange-500/50 outline-none transition-all placeholder:text-slate-700" placeholder="Target Role (e.g. Frontend Engineer)" value={context.role} onChange={(e) => setContext(p => ({ ...p, role: e.target.value }))} />
                       <input className="w-full bg-[#151515] border border-[#2d2d2d] rounded-xl px-4 py-2.5 text-sm focus:border-orange-500/50 outline-none transition-all placeholder:text-slate-700" placeholder="Industry (e.g. Fintech)" value={context.domain} onChange={(e) => setContext(p => ({ ...p, domain: e.target.value }))} />
                    </div>
                  </div>

                  <div className="space-y-6">
                    <div className="space-y-2">
                        <div className="flex justify-between items-end"><label className="text-xs font-black text-blue-400 uppercase tracking-widest flex items-center gap-2"><FileText size={14} /> Resume</label><FileUploadButton onTextExtracted={(text) => setContext(p => ({ ...p, resume: text }))} onError={setError} /></div>
                        <textarea className="w-full h-32 bg-[#151515] border border-[#2d2d2d] rounded-2xl p-4 text-sm focus:border-blue-500/50 outline-none transition-all resize-none placeholder:text-slate-700 custom-scrollbar" placeholder="Paste resume..." value={context.resume} onChange={(e) => setContext(p => ({ ...p, resume: e.target.value }))} />
                    </div>
                    <div className="space-y-2">
                         <div className="flex justify-between items-end"><label className="text-xs font-black text-cyan-400 uppercase tracking-widest flex items-center gap-2"><Briefcase size={14} /> Job Description</label><FileUploadButton onTextExtracted={(text) => setContext(p => ({ ...p, jobDescription: text }))} onError={setError} /></div>
                         <textarea className="w-full h-32 bg-[#151515] border border-[#2d2d2d] rounded-2xl p-4 text-sm focus:border-cyan-500/50 outline-none transition-all resize-none placeholder:text-slate-700 custom-scrollbar" placeholder="Paste JD..." value={context.jobDescription} onChange={(e) => setContext(p => ({ ...p, jobDescription: e.target.value }))} />
                    </div>
                  </div>
                </div>

                {/* Bottom: Other settings */}
                <div className="space-y-12 mt-12">
                {/* Screen Share Test */}
                <div className="p-6 bg-[#1a1a1a] rounded-2xl border border-[#2d2d2d] space-y-4">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-xl bg-purple-500/20 flex items-center justify-center">
                        <Monitor size={20} className="text-purple-400" />
                      </div>
                      <div>
                        <label className="text-xs font-black text-purple-400 uppercase tracking-widest">Screen Share Test</label>
                        <p className="text-[10px] text-slate-500 mt-0.5">
                          Launches a floating window to preview what Zoom, Teams, Meet, etc. capture. Toggle Invisibility to verify visibility.
                        </p>
                      </div>
                    </div>
                    <button
                      onClick={handleLaunchScreenShareTest}
                      className="flex items-center gap-2 px-4 py-2 rounded-xl font-bold bg-purple-600 hover:bg-purple-500 text-white transition-all"
                    >
                      <Play size={14} fill="currentColor" />
                      Launch Preview Window
                    </button>
                  </div>
                </div>

                {/* System Audio Source Toggle - Simplified */}
                <div className="p-6 bg-[#1a1a1a] rounded-2xl border border-[#2d2d2d] space-y-4">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-xl bg-green-500/20 flex items-center justify-center">
                        <Monitor size={20} className="text-green-400" />
                      </div>
                      <div>
                        <label className="text-xs font-black text-green-400 uppercase tracking-widest">System Audio Source</label>
                        <p className="text-[10px] text-slate-500 mt-0.5">
                          {hasBlackHole 
                            ? audioInputMode === 'blackhole' ? '🎧 Using BlackHole (No conflicts)' : '🖥️ Using Screen Sharing'
                            : '⚠️ BlackHole not detected, using screen sharing'
                          }
                        </p>
                      </div>
                    </div>
                    {hasBlackHole && (
                      <button
                        onClick={() => setAudioInputMode(audioInputMode === 'blackhole' ? 'screenshare' : 'blackhole')}
                        className={`relative w-14 h-7 rounded-full transition-all ${
                          audioInputMode === 'blackhole' ? 'bg-green-500' : 'bg-slate-600'
                        }`}
                      >
                        <div className={`absolute top-1 left-1 w-5 h-5 bg-white rounded-full transition-transform ${
                          audioInputMode === 'blackhole' ? 'translate-x-7' : 'translate-x-0'
                        }`} />
                      </button>
                    )}
                  </div>
                </div>

                {/* Screen Invisibility Usage Guide */}
                <div className="p-6 bg-[#1a1a1a] rounded-2xl border border-[#2d2d2d] space-y-4">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-xl bg-red-500/20 flex items-center justify-center">
                      <Eye size={20} className="text-red-400" />
                    </div>
                    <div>
                      <label className="text-xs font-black text-red-400 uppercase tracking-widest">🔒 Screen Invisibility Feature</label>
                      <p className="text-[10px] text-slate-500 mt-0.5">
                        Hide this app from Zoom/Teams screen sharing
                      </p>
                    </div>
                  </div>

                  {/* How It Works */}
                  <div className="p-4 bg-blue-500/10 border border-blue-500/30 rounded-lg space-y-3">
                    <p className="text-xs text-blue-300 font-bold">
                      💡 How to Use During Interviews:
                    </p>
                    <ol className="text-xs text-slate-400 space-y-2 list-decimal list-inside pl-2">
                      <li><strong className="text-white">Before joining:</strong> Click the <strong className="text-red-300">red eye icon (🔒)</strong> in the top-right corner until it turns <strong className="text-red-300">red and pulses</strong></li>
                      <li><strong className="text-white">Join meeting:</strong> Start your Zoom/Teams/Meet interview</li>
                      <li><strong className="text-white">Share screen:</strong> When you share your screen, this app will be <strong className="text-green-300">completely invisible</strong> to the interviewer</li>
                      <li><strong className="text-white">You can still see it:</strong> The app remains visible on YOUR screen for your use</li>
                      <li><strong className="text-white">After interview:</strong> Click the icon again to turn it <strong className="text-slate-300">gray</strong> (off)</li>
                    </ol>
                  </div>

                  {/* How to Test */}
                  <div className="p-4 bg-green-500/10 border border-green-500/30 rounded-lg space-y-3">
                    <p className="text-xs text-green-300 font-bold">
                      ✅ How to Test Before an Interview:
                    </p>
                    <ol className="text-xs text-slate-400 space-y-2 list-decimal list-inside pl-2">
                      <li><strong className="text-white">Enable invisibility:</strong> Click the red eye icon (🔒) in top-right until it's <strong className="text-red-300">red + pulsing</strong></li>
                      <li><strong className="text-white">Start a test meeting:</strong> Open Zoom/Teams and start a personal meeting (or use "Share Screen" feature)</li>
                      <li><strong className="text-white">Share your screen:</strong> Select "Entire Screen" or specific window</li>
                      <li><strong className="text-white">Check recording preview:</strong> This app should <strong className="text-green-300">NOT appear</strong> in Zoom's preview or recording</li>
                      <li><strong className="text-white">Done testing:</strong> End meeting and turn off invisibility (click icon to make it gray)</li>
                    </ol>
                  </div>

                  {/* Important Notes */}
                  <div className="p-4 bg-yellow-500/10 border border-yellow-500/30 rounded-lg">
                    <p className="text-xs text-yellow-300 font-bold mb-2">
                      ⚠️ Important Notes:
                    </p>
                    <ul className="text-xs text-slate-400 space-y-1 list-disc list-inside pl-2">
                      <li><strong className="text-white">Screenshots blocked:</strong> When ON, you also can't take screenshots of this app (security feature)</li>
                      <li><strong className="text-white">macOS compatibility:</strong> Works on macOS 10.15-14.x. On macOS 15+, results may vary</li>
                      <li><strong className="text-white">Default state:</strong> Invisibility is OFF by default, turn it ON only during interviews</li>
                    </ul>
                  </div>

                  {/* Quick Toggle Reminder */}
                  <div className="flex items-center justify-between p-3 bg-[#0d0d0d] rounded-lg border border-[#2d2d2d]">
                    <div className="flex items-center gap-2">
                      <div className="w-6 h-6 rounded bg-slate-600 flex items-center justify-center">
                        <Eye size={12} className="text-slate-400" />
                      </div>
                      <span className="text-xs text-slate-400">Gray icon = Visible (OFF)</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <div className="w-6 h-6 rounded bg-red-500/20 flex items-center justify-center animate-pulse">
                        <Eye size={12} className="text-red-400" />
                      </div>
                      <span className="text-xs text-red-300 font-bold">Red pulsing = Hidden (ON)</span>
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-4">
                   <div className="p-6 bg-[#1a1a1a] rounded-2xl border border-[#2d2d2d] space-y-4">
                      <div className="flex items-center justify-between">
                          <label className="text-xs font-black text-green-400 uppercase tracking-widest flex items-center gap-2"><Volume2 size={14} /> Mic Gain</label>
                          <span className="text-xs font-mono text-slate-400">{micSensitivity.toFixed(1)}x</span>
                      </div>
                      <input type="range" min="0.5" max="5.0" step="0.1" value={micSensitivity} onChange={(e) => setMicSensitivity(parseFloat(e.target.value))} className="w-full h-2 bg-[#2d2d2d] rounded-lg appearance-none cursor-pointer accent-green-500" />
                   </div>
                   <div className="p-6 bg-[#1a1a1a] rounded-2xl border border-[#2d2d2d] space-y-4">
                       <div className="flex items-center justify-between">
                          <label className="text-xs font-black text-orange-400 uppercase tracking-widest flex items-center gap-2"><BarChart3 size={14} /> Response Length</label>
                          <span className="text-xs font-mono text-slate-400">{context.responseLength}%</span>
                       </div>
                       <input type="range" min="10" max="100" step="10" value={context.responseLength} onChange={(e) => setContext(p => ({ ...p, responseLength: parseInt(e.target.value) }))} className="w-full h-2 bg-[#2d2d2d] rounded-lg appearance-none cursor-pointer accent-orange-500" />
                       <div className="flex justify-between text-[10px] text-slate-500 font-bold uppercase">
                           <span>Concise</span>
                           <span>Detailed</span>
                       </div>
                   </div>
                </div>
                </div>
              </div>
            </div>
          )}

          {activeTab === 'usage' && (
             <DashboardTab 
               currentSession={currentSession}
               sessionUsage={sessionUsage}
               firestore={firestore}
               onSessionSelect={(sessionId) => {
                 // Load session details
                 firestore.getSession(sessionId).then(session => {
                   if (session) {
                     // Load messages for this session
                     firestore.getMessages(sessionId).then(messages => {
                       setChatHistory(messages);
                       setActiveTab('copilot');
                     });
                   }
                 });
               }}
             />
          )}

          {activeTab === 'copilot' && (
            <div className="h-full flex flex-col max-w-4xl mx-auto w-full relative">
              <div 
                ref={scrollRef} 
                className="flex-1 overflow-y-auto p-6 space-y-4 custom-scrollbar pb-52"
                onScroll={(e) => {
                  const target = e.currentTarget;
                  const isAtBottom = target.scrollHeight - target.scrollTop <= target.clientHeight + 50;
                  userHasScrolledRef.current = !isAtBottom; // If not at bottom, user has scrolled
                }}
              >
                {/* Session Timer & Status - Shown at top when session is active */}
                {currentSession && currentSession.status !== 'ended' && (
                  <div className="mb-4 p-4 bg-[#1a1a1a] rounded-2xl border border-[#2d2d2d] animate-in fade-in slide-in-from-top-2 duration-200">
                    <div className="flex items-center justify-between mb-3">
                      <div>
                        <h3 className="text-sm font-bold text-white mb-1">Active Session</h3>
                        <p className="text-xs text-slate-400">
                          {currentSession.context.role ? `${currentSession.context.role} • ${currentSession.context.domain || 'General'}` : 'Interview Session'}
                        </p>
                      </div>
                      <SessionTimer
                        startTime={sessionStartTime || currentSession.startTime}
                        isPaused={isSessionPaused}
                        totalPausedDuration={totalPausedDuration}
                        onPause={handleSessionPause}
                        onResume={handleSessionResume}
                        onEnd={handleSessionEnd}
                      />
                    </div>
                    <div className="flex items-center gap-3">
                      <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-green-500/20 border border-green-500/50">
                        <span className="w-1.5 h-1.5 bg-green-500 rounded-full animate-pulse"></span>
                        <span className="text-[10px] font-bold text-green-400">
                          {provider === 'gemini' ? '🤖 GEMINI' : '🧠 OPENAI'}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-500/20 border border-blue-500/50">
                        <span className="text-[10px] font-bold text-blue-400">
                          {transcriptionMode === 'gemini-live' ? '🎤 Live' : transcriptionMode === 'ai' ? '🤖 AI' : '🎙️ Whisper'}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-purple-500/20 border border-purple-500/50">
                        <span className="text-[10px] font-bold text-purple-400">
                          💰 ${(sessionUsage.gemini.totalCost + sessionUsage.openai.totalCost).toFixed(4)}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-orange-500/20 border border-orange-500/50">
                        <span className="text-[10px] font-bold text-orange-400">
                          📝 {chatHistory.length} messages
                        </span>
                      </div>
                    </div>
                  </div>
                )}
                
                {/* Provider & Transcription Mode Status - Shown in chat body when no session */}
                {isCapturing && isAIReady && !currentSession && (
                  <div className="flex items-center gap-3 mb-4 animate-in fade-in slide-in-from-top-2 duration-200">
                    <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-green-500/20 border border-green-500/50">
                      <span className="w-1.5 h-1.5 bg-green-500 rounded-full animate-pulse"></span>
                      <span className="text-[10px] font-bold text-green-400">
                        {provider === 'gemini' ? '🤖 GEMINI' : '🧠 OPENAI'}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-500/20 border border-blue-500/50">
                      <span className="text-[10px] font-bold text-blue-400">
                        {transcriptionMode === 'gemini-live' ? '🎤 Live' : transcriptionMode === 'ai' ? '🤖 AI' : '🎙️ Whisper'}
                      </span>
                    </div>
                  </div>
                )}
                {chatHistory.length === 0 && !isCapturing && (
                  <div className="h-full flex flex-col items-center justify-center space-y-6 opacity-30 select-none scale-100 group">
                    <div className="w-16 h-16 bg-[#1a1a1a] rounded-[24px] border border-[#2d2d2d] flex items-center justify-center shadow-2xl transition-transform group-hover:scale-110">
                      <Bot size={36} className="text-slate-500" />
                    </div>
                    <div className="text-center space-y-1">
                      <p className="text-lg font-bold">Copilot Ready</p>
                      <p className="text-sm">Start session to begin...</p>
                    </div>
                  </div>
                )}
                {chatHistory.map((msg) => (
                  <div key={msg.id} className="flex gap-5 group animate-in fade-in slide-in-from-bottom-2 duration-150">
                    <div className={`w-10 h-10 rounded-2xl flex-shrink-0 flex items-center justify-center shadow-lg ${msg.role === 'interviewer' ? 'bg-[#1a1a1a] border border-[#2d2d2d]' : 'bg-blue-600/10 border border-blue-500/30'}`}>
                      {msg.role === 'interviewer' ? <User size={20} className="text-slate-400" /> : <Sparkles size={20} className="text-blue-400" />}
                    </div>
                    <div className="flex-1 space-y-3">
                      <div className="flex items-center gap-2 justify-between">
                        <span className={`text-[10px] font-black uppercase tracking-[0.2em] ${msg.role === 'interviewer' ? 'text-slate-500' : 'text-blue-500'}`}>{msg.role === 'interviewer' ? 'Interviewer' : 'Answer'}</span>
                        {msg.role === 'interviewer' && editingMessageId !== msg.id && !msg.isGenerating && (
                          <div className="flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                handleRegenerateMessage(msg.id);
                              }}
                              className="p-1.5 bg-[#2d2d2d] hover:bg-[#3d3d3d] rounded-lg text-slate-400 hover:text-white transition-all"
                              title="Regenerate answer"
                            >
                              <RefreshCw size={12} />
                            </button>
                          </div>
                        )}
                      </div>
                      <div className={`text-[15px] leading-relaxed p-6 rounded-[28px] ${msg.role === 'interviewer' ? 'text-slate-300 bg-transparent border-l-2 border-slate-800' : 'text-white font-medium bg-[#161616] border border-[#222] shadow-[0_20px_50px_rgba(0,0,0,0.3)]'}`}>
                        {msg.image && (
                          <div className="mb-4 rounded-lg overflow-hidden border border-[#333] bg-[#0a0a0a]">
                            <img 
                              src={msg.image} 
                              alt="Question image" 
                              className="max-w-full h-auto max-h-[400px] mx-auto block"
                            />
                          </div>
                        )}
                        {msg.role === 'interviewer' ? (
                          editingMessageId === msg.id ? (
                            // Edit mode - just textarea, Enter to save, Escape to cancel
                            <textarea
                              value={editedText}
                              onChange={(e) => setEditedText(e.target.value)}
                              className="w-full bg-[#0a0a0a] border border-blue-500/50 rounded-lg p-3 text-sm text-white focus:ring-1 focus:ring-blue-500/20 outline-none resize-none min-h-[60px] font-sans"
                              autoFocus
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' && !e.shiftKey) {
                                  e.preventDefault();
                                  handleSaveEdit(msg.id, msg.image);
                                } else if (e.key === 'Escape') {
                                  e.preventDefault();
                                  handleCancelEdit();
                                }
                              }}
                              placeholder="Edit your question... (Enter to save, Escape to cancel)"
                              onBlur={() => {
                                // Auto-save on blur if text changed
                                if (editedText.trim() !== msg.text) {
                                  handleSaveEdit(msg.id, msg.image);
                                } else {
                                  handleCancelEdit();
                                }
                              }}
                            />
                          ) : (
                            // Display mode - clickable to edit
                            <div
                              onClick={() => handleEditMessage(msg.id, msg.text)}
                              className="cursor-text hover:bg-[#0a0a0a]/30 rounded px-2 py-1 -mx-2 -my-1 transition-colors"
                              title="Click to edit, then press Enter to regenerate"
                            >
                              {msg.text}
                            </div>
                          )
                        ) : (
                          <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ p: ({children}) => <p className="mb-3 last:mb-0">{children}</p>, ul: ({children}) => <ul className="list-disc ml-4 mb-3 space-y-1 text-slate-200">{children}</ul>, ol: ({children}) => <ol className="list-decimal ml-4 mb-3 space-y-1 text-slate-200">{children}</ol>, li: ({children}) => <li className="pl-1">{children}</li>, strong: ({children}) => <strong className="text-blue-300 font-bold">{children}</strong>, h1: ({children}) => <h1 className="text-xl font-bold mb-3 text-blue-400 border-b border-blue-500/20 pb-2">{children}</h1>, h2: ({children}) => <h2 className="text-lg font-bold mb-2 text-blue-300">{children}</h2>, h3: ({children}) => <h3 className="text-md font-bold mb-2 text-blue-200">{children}</h3>, code: ({node, className, children, ...props}: any) => { const match = /language-(\w+)/.exec(className || ''); const isInline = !match && !String(children).includes('\n'); return isInline ? <code className="bg-[#2a2a2a] px-1.5 py-0.5 rounded text-yellow-300 font-mono text-sm border border-white/10" {...props}>{children}</code> : <div className="relative my-4 group"><div className="absolute top-0 right-0 px-3 py-1 text-[10px] text-slate-500 font-mono uppercase bg-[#1a1a1a] rounded-bl-lg border-b border-l border-[#333]">{match ? match[1] : 'code'}</div><code className={`block bg-[#0a0a0a] p-4 rounded-xl border border-[#333] font-mono text-sm overflow-x-auto text-slate-300 ${className}`} {...props}>{children}</code></div> }, blockquote: ({children}) => <blockquote className="border-l-4 border-blue-500/50 pl-4 italic text-slate-400 my-4 bg-blue-900/10 py-2 pr-2 rounded-r-lg">{children}</blockquote>, a: ({href, children}) => <a href={href} target="_blank" rel="noopener noreferrer" className="text-blue-400 hover:underline">{children}</a> }}>{msg.text}</ReactMarkdown>
                        )}
                        {(msg.isGenerating && !msg.text) && <div className="flex items-center gap-3 text-blue-400 animate-pulse mt-2"><RefreshCw className="animate-spin" size={16} /><span className="text-xs">Generating...</span></div>}
                      </div>
                    </div>
                  </div>
                ))}
                {isCapturing && interimTranscript && (
                  <div className="flex gap-5 group animate-in fade-in slide-in-from-bottom-2 duration-150">
                    <div className="w-10 h-10 rounded-2xl flex-shrink-0 flex items-center justify-center shadow-lg bg-[#1a1a1a] border border-[#2d2d2d]"><User size={20} className="text-green-500 animate-pulse" /></div>
                    <div className="flex-1 space-y-3">
                       <div className="flex items-center gap-2"><span className="text-[10px] font-black uppercase tracking-[0.2em] text-green-500 animate-pulse">Interviewer (Live)</span></div>
                       <div className="text-[15px] leading-relaxed p-6 rounded-[28px] text-white bg-green-900/10 border-l-2 border-green-500/50">{interimTranscript}<span className="inline-block w-2 h-4 ml-1 align-middle bg-green-500 animate-pulse"></span></div>
                    </div>
                  </div>
                )}
              </div>
              
              {/* Bottom Control Bar */}
              <div className={`absolute bottom-0 left-0 right-0 bg-gradient-to-t from-[#0d0d0d] via-[#0d0d0d] to-transparent z-20 ${isMiniMode ? 'p-3' : 'p-6'}`}>
                 <div className={`bg-[#151515] border border-[#2d2d2d] rounded-2xl shadow-2xl flex flex-col gap-4 animate-in slide-in-from-bottom-10 duration-500 ${isMiniMode ? 'p-3' : 'p-4'}`}>
                     {/* Image Preview */}
                     {selectedImage && (
                       <div className="relative rounded-lg overflow-hidden border border-[#333] bg-[#0a0a0a] p-2">
                         <img 
                           src={selectedImage} 
                           alt="Selected question" 
                           className="max-w-full h-auto max-h-[200px] mx-auto block rounded"
                         />
                         <button
                           onClick={handleRemoveImage}
                           className="absolute top-2 right-2 p-1 bg-red-600/80 hover:bg-red-600 rounded-full text-white transition-all"
                           title="Remove image"
                         >
                           <XIcon size={14} />
                         </button>
                       </div>
                     )}
                     {/* Manual Input Area & Regenerate */}
                     <div className="flex gap-2 items-stretch">
                         <form onSubmit={handleManualSubmit} className="flex gap-2 flex-1">
                             <div className="relative flex-1 flex gap-2">
                                 <input 
                                     type="file" 
                                     ref={imageInputRef}
                                     accept="image/*"
                                     onChange={handleImageSelect}
                                     className="hidden"
                                 />
                                 <button
                                     type="button"
                                     onClick={() => imageInputRef.current?.click()}
                                     className="px-3 py-3 bg-[#222] hover:bg-[#2a2a2a] border border-[#333] rounded-xl text-slate-300 hover:text-white transition-all flex items-center justify-center"
                                     title="Upload image/screenshot"
                                 >
                                     <ImageIcon size={16} />
                                 </button>
                                 <button
                                     type="button"
                                     onClick={handleScreenCapture}
                                     className="px-3 py-3 bg-[#222] hover:bg-[#2a2a2a] border border-[#333] rounded-xl text-slate-300 hover:text-white transition-all flex items-center justify-center"
                                     title="Capture screen region (snippet tool)"
                                 >
                                     <Camera size={16} />
                                 </button>
                                 <div className="relative flex-1">
                                     <div className="absolute inset-y-0 left-3 flex items-center pointer-events-none">
                                         <Keyboard size={14} className="text-slate-500" />
                                     </div>
                                     <input 
                                         type="text" 
                                         value={manualInput}
                                         onChange={(e) => setManualInput(e.target.value)}
                                         placeholder={selectedImage ? "Add optional text question..." : "Type a question or upload image..."}
                                         className="w-full bg-[#0a0a0a] border border-[#333] rounded-xl pl-9 pr-4 py-3 text-sm text-white placeholder:text-slate-600 focus:border-blue-500/50 focus:ring-1 focus:ring-blue-500/20 outline-none transition-all"
                                     />
                                 </div>
                             </div>
                             <button type="submit" disabled={!manualInput.trim() && !selectedImage} className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-xl px-4 flex items-center justify-center transition-all shadow-lg active:scale-95">
                                 <Send size={16} />
                             </button>
                         </form>
                         {chatHistory.some(m => m.isGenerating) ? (
                            <button 
                                onClick={handleStopGeneration}
                                className="bg-red-900/20 hover:bg-red-900/40 border border-red-500/30 text-red-400 rounded-xl px-4 flex items-center justify-center transition-all shadow-lg active:scale-95 animate-in fade-in duration-200"
                                title="Stop generating"
                            >
                                <Square size={16} fill="currentColor" className="opacity-90" />
                            </button>
                         ) : (
                             <button 
                                 onClick={handleRegenerate}
                                 disabled={!chatHistory.some(m => m.role === 'interviewer')}
                                 className="bg-[#2d2d2d] hover:bg-[#3d3d3d] border border-[#333] disabled:opacity-50 disabled:cursor-not-allowed text-slate-300 hover:text-white rounded-xl px-4 flex items-center justify-center transition-all shadow-lg active:scale-95 group"
                                 title="Regenerate answer for last question"
                             >
                                 <RotateCcw size={16} className={`group-hover:-rotate-180 transition-transform duration-500`} />
                             </button>
                         )}
                     </div>

                     <div className={`flex items-center border-t border-[#2d2d2d] pt-3 ${isMiniMode ? 'gap-2' : 'gap-4'}`}>
                             {/* Provider Status */}
                             <div className="flex items-center gap-2 flex-shrink-0">
                                 {isCapturing ? (
                                    <div className="flex items-center gap-2 text-green-500">
                                        <span className="relative flex h-2.5 w-2.5"><span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-green-400 opacity-75"></span><span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-green-500"></span></span>
                                        <span className={`text-[10px] font-black uppercase tracking-widest ${isMiniMode ? '' : 'hidden sm:block'}`}>{provider === 'gemini' ? 'Gemini Live' : 'OpenAI Voice'}</span>
                                    </div>
                                 ) : (
                                     <span className="text-[10px] font-bold text-slate-500 uppercase tracking-widest">Ready</span>
                                 )}
                             </div>

                             {/* Response Length Slider - equal flex */}
                             <div className={`flex items-center gap-2 group border-l border-[#2d2d2d] flex-1 min-w-0 ${isMiniMode ? 'pl-2' : 'pl-4'}`}>
                                 <BarChart3 size={isMiniMode ? 10 : 12} className="text-orange-400 flex-shrink-0" />
                                 <div className="flex flex-col flex-1 min-w-0">
                                     <span className="text-[8px] font-bold uppercase text-slate-500 mb-0.5 flex justify-between"><span>Short</span><span>Long</span></span>
                                     <input 
                                         type="range" 
                                         min="10" 
                                         max="100" 
                                         step="10" 
                                         value={context.responseLength} 
                                         onChange={(e) => setContext(p => ({ ...p, responseLength: parseInt(e.target.value) }))} 
                                         className="h-1 w-full bg-[#2d2d2d] rounded-lg appearance-none cursor-pointer accent-orange-500 min-w-0" 
                                     />
                                 </div>
                             </div>

                             {/* Mic Gain - equal flex, always show in mini else sm+ */}
                             <div className={`flex items-center gap-2 group border-l border-[#2d2d2d] flex-1 min-w-0 ${isMiniMode ? 'pl-2 flex' : 'pl-4 hidden sm:flex'}`}>
                                 <Volume2 size={isMiniMode ? 10 : 12} className="text-green-400 flex-shrink-0" />
                                 <div className="flex flex-col flex-1 min-w-0">
                                     <span className="text-[8px] font-bold uppercase text-slate-500 mb-0.5">Gain</span>
                                     <input type="range" min="0.5" max="5.0" step="0.1" value={micSensitivity} onChange={(e) => setMicSensitivity(parseFloat(e.target.value))} className="h-1 w-full bg-[#2d2d2d] rounded-lg appearance-none cursor-pointer accent-slate-500 hover:accent-green-500 transition-colors min-w-0" />
                                 </div>
                             </div>

                             {/* Audio Visualizer - equal flex */}
                             <div className={`flex items-center justify-center border-l border-[#2d2d2d] flex-1 min-w-0 ${isMiniMode ? 'pl-2' : 'pl-4'}`}>
                                 <canvas ref={visualizerCanvasRef} width={isMiniMode ? 80 : 120} height={20} className="opacity-40 max-w-full h-5 object-contain" />
                             </div>
                     </div>
                 </div>
              </div>
            </div>
          )}

          {activeTab === 'history' && (
            <div className="h-full overflow-y-auto custom-scrollbar p-10 animate-in fade-in duration-500">
              <div className="max-w-3xl mx-auto space-y-8">
                <header className="flex items-center justify-between">
                  <div><h2 className="text-2xl font-bold tracking-tight">Transcript Log</h2><p className="text-slate-500 text-sm">English records only.</p></div>
                  <button onClick={clearHistory} className="flex items-center gap-2 px-4 py-2 bg-red-500/10 text-red-400 border border-red-500/20 rounded-xl text-xs font-bold hover:bg-red-500/20 transition-all"><Trash2 size={14} /> Clear Logs</button>
                </header>
                <div className="space-y-4">
                  {chatHistory.length === 0 ? <div className="h-64 flex flex-col items-center justify-center opacity-20 bg-[#151515] border border-[#2d2d2d] rounded-[32px]"><History size={48} /><p className="font-bold mt-4 tracking-widest uppercase text-xs">No records</p></div> : chatHistory.map((m) => (
                      <div key={m.id} className="p-6 bg-[#151515] border border-[#2d2d2d] rounded-3xl transition-all hover:bg-[#1a1a1a] group">
                        <div className="flex justify-between items-center mb-4"><span className={`text-[10px] font-black uppercase tracking-[0.2em] ${m.role === 'interviewer' ? 'text-slate-500' : 'text-blue-500'}`}>{m.role}</span><span className="text-[10px] text-slate-600 font-mono">{new Date(m.timestamp).toLocaleTimeString()}</span></div>
                        <p className={`text-[14px] leading-relaxed ${m.role === 'interviewer' ? 'text-slate-400' : 'text-white font-medium'}`}>{m.text}</p>
                      </div>
                    ))}
                </div>
              </div>
            </div>
          )}
        </main>
      </div>

      <style>{`
        .custom-scrollbar::-webkit-scrollbar { width: 5px; }
        .custom-scrollbar::-webkit-scrollbar-track { background: transparent; }
        .custom-scrollbar::-webkit-scrollbar-thumb { background: #222; border-radius: 10px; }
        .custom-scrollbar::-webkit-scrollbar-thumb:hover { background: #333; }
        @keyframes fade-in { from { opacity: 0; } to { opacity: 1; } }
        .animate-in { animation: fade-in 0.3s ease-out; }
      `}</style>
    </div>
  );
};

const NavItem: React.FC<{ active: boolean; onClick: () => void; icon: React.ReactNode; iconSize?: number }> = ({ active, onClick, icon, iconSize = 24 }) => (
  <button onClick={onClick} className={`rounded-2xl transition-all duration-300 active:scale-90 shadow-sm ${iconSize <= 16 ? 'p-2' : 'p-3.5'} ${active ? 'bg-blue-600 text-white shadow-blue-600/30 shadow-xl' : 'text-slate-600 hover:bg-[#1a1a1a] hover:text-slate-300'}`}>{React.isValidElement(icon) ? React.cloneElement(icon as React.ReactElement<any>, { size: iconSize }) : icon}</button>
);

export default App;