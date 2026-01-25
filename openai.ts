
// --- WAV ENCODING UTILITIES ---

function writeString(view: DataView, offset: number, string: string) {
  for (let i = 0; i < string.length; i++) {
    view.setUint8(offset + i, string.charCodeAt(i));
  }
}

function floatTo16BitPCM(output: DataView, offset: number, input: Float32Array) {
  for (let i = 0; i < input.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, input[i]));
    output.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
  }
}

export function encodeWAV(samples: Float32Array, sampleRate: number = 16000): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);

  // RIFF identifier
  writeString(view, 0, 'RIFF');
  // RIFF chunk length
  view.setUint32(4, 36 + samples.length * 2, true);
  // RIFF type
  writeString(view, 8, 'WAVE');
  // format chunk identifier
  writeString(view, 12, 'fmt ');
  // format chunk length
  view.setUint32(16, 16, true);
  // sample format (raw)
  view.setUint16(20, 1, true);
  // channel count
  view.setUint16(22, 1, true);
  // sample rate
  view.setUint32(24, sampleRate, true);
  // byte rate (sampleRate * blockAlign)
  view.setUint32(28, sampleRate * 2, true);
  // block align (channel count * bytes per sample)
  view.setUint16(32, 2, true);
  // bits per sample
  view.setUint16(34, 16, true);
  // data chunk identifier
  writeString(view, 36, 'data');
  // data chunk length
  view.setUint32(40, samples.length * 2, true);

  floatTo16BitPCM(view, 44, samples);

  return new Blob([view], { type: 'audio/wav' });
}

// --- OPENAI SERVICE ---

const HALLUCINATIONS = [
  "thank you for watching",
  "thank you for listening",
  "thanks for watching",
  "thanks for listening",
  "subtitles by",
  "subs by",
  "captioned by",
  "copyright",
  "all rights reserved",
  "beadaholique",
  "amara.org",
  "mbc.net",
  "al jazeera",
  "zeoranger",
  "unsubscribe",
  "subscribe",
  "like and subscribe",
  "comment below",
  "job interview transcription", 
  "focus on technical terms",
  "visit www.",
  "www.",
  ".com",
  ".co.uk",
  ".org",
  ".net",
  "new thinking allowed foundation",
  "noaa fisheries",
  "fema.gov",
  "kenhub",
  "businessprofessor",
  "globalonenessproject",
  "plastics-car",
  "peace. peace. peace."
];

function isHallucination(text: string): boolean {
  const lower = text.toLowerCase().trim();
  
  // 1. Check for empty or extremely short inputs
  if (lower.length < 2) return true;

  // 2. Check for known hallucination phrases
  if (HALLUCINATIONS.some(phrase => lower.includes(phrase))) return true;

  // 3. Check for specific subtitle patterns (Regex)
  if (/^(subs?|captioned|synced|translated|ripped) by/i.test(lower)) return true;

  // 4. Check for URL-like patterns
  if (/(http|https):\/\//.test(lower)) return true;
  if (/^[a-z0-9.-]+\.[a-z]{2,}$/.test(lower)) return true; // generic domain check

  // 5. Check for the specific prompt repetition
  if (lower.includes("transcription") && lower.includes("interview")) return true;

  // 6. Check for repetitions (Whisper sometimes outputs "Thank you. Thank you.")
  const parts = lower.split(/[.!?]/).filter(p => p.trim().length > 0);
  if (parts.length >= 2) {
      const first = parts[0].trim();
      // Check if all parts are the same
      const allSame = parts.every(p => p.trim() === first);
      
      if (allSame) {
          // If it's a "thank you" loop or very short, 2 repetitions is enough to kill it
          if (first.includes("thank you") || first.length < 10) return true;
          // For longer sentences, require 3 repetitions
          if (parts.length >= 3) return true;
      }
  }

  return false;
}

// Helper to prevent "String contains non ISO-8859-1 code point" error in Headers
function cleanApiKey(key: string): string {
  if (!key) return "";
  // Remove invisible unicode characters, whitespace, and non-printable characters
  // Keep standard ASCII range 0x21-0x7E
  return key.replace(/[^\x21-\x7E]/g, '').trim();
}

export async function transcribeAudioOpenAI(audioBlob: Blob, apiKey: string): Promise<string> {
  const sanitizedKey = cleanApiKey(apiKey);
  
  const formData = new FormData();
  formData.append('file', audioBlob, 'recording.wav');
  formData.append('model', 'whisper-1');
  formData.append('language', 'en');
  // "Silence" prompt hack: Giving it a prompt that implies silence or specific context can sometimes help, 
  // but "Q&A" is generally good.
  formData.append('prompt', "Q & A."); 

  const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${sanitizedKey}`
    },
    body: formData
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(errorData.error?.message || `OpenAI API Error: ${response.status}`);
  }

  const data = await response.json();
  let rawText = data.text || "";

  // Post-processing cleaning
  rawText = rawText.replace(/^Interviewer:\s*/i, "").replace(/^Candidate:\s*/i, "").trim();

  if (isHallucination(rawText)) {
      console.warn("Filtered hallucination:", rawText);
      return "";
  }

  return rawText;
}

export async function generateChatCompletionOpenAI(
  messages: any[], 
  systemPrompt: string, 
  apiKey: string,
  imageData?: string
): Promise<AsyncIterable<any>> {
  const sanitizedKey = cleanApiKey(apiKey);

  // Build user message with image if provided
  let finalMessages: any[] = [];
  if (imageData) {
    const userMessage = messages[0] || { role: 'user', content: '' };
    const textContent = typeof userMessage.content === 'string' ? userMessage.content : 'Analyze this image and answer the question shown.';
    
    finalMessages = [
      { role: 'system', content: systemPrompt },
      {
        role: 'user',
        content: [
          { type: 'text', text: textContent },
          {
            type: 'image_url',
            image_url: {
              url: imageData // OpenAI accepts data URLs directly
            }
          }
        ]
      }
    ];
  } else {
    finalMessages = [
      { role: 'system', content: systemPrompt },
      ...messages
    ];
  }

  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${sanitizedKey}`
    },
    body: JSON.stringify({
      model: 'gpt-4o-mini', // gpt-4o-mini supports vision
      messages: finalMessages,
      stream: true,
      max_tokens: imageData ? 1000 : 300, // More tokens for image analysis
      temperature: 0.7, // Balanced creativity
      stream_options: { include_usage: true }
    })
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(errorData.error?.message || `OpenAI API Error: ${response.status}`);
  }

  if (!response.body) throw new Error("No response body");

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");

  async function* streamGenerator() {
    let buffer = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith("data: ")) {
          const data = trimmed.slice(6);
          if (data === "[DONE]") return;
          try {
            yield JSON.parse(data);
          } catch (e) {
            // Ignore incomplete JSON chunks
          }
        }
      }
    }
  }

  return streamGenerator();
}
