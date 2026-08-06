import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { GoogleGenAI } from '@google/genai';
import {
  DEFAULT_ELEVENLABS_MODEL_ID,
  DEFAULT_MODEL_NAME,
  DEFAULT_PORT,
  JSON_BODY_LIMIT,
  MIN_REQUEST_GAP_MS,
  MODEL_UNAVAILABLE_ERROR_PATTERN,
  RATE_LIMIT_ERROR_PATTERN,
  RETRY_SECONDS_PATTERN,
  THINKING_LEVEL,
  VOICE_MAX_OUTPUT_TOKENS,
} from './constants/config.js';
import { TEXT_SYSTEM_INSTRUCTION, VOICE_SYSTEM_INSTRUCTION } from './constants/prompts.js';

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json({ limit: JSON_BODY_LIMIT }));

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  console.warn(
      '\n⚠️  GEMINI_API_KEY is not set. /api/chat will return an error until you add it to server/.env\n',
  );
}
const genAI = apiKey ? new GoogleGenAI({ apiKey }) : null;

const MODEL_NAME = process.env.GEMINI_MODEL || DEFAULT_MODEL_NAME;

const elevenLabsApiKey = process.env.ELEVENLABS_API_KEY;
if (!elevenLabsApiKey) {
  console.warn(
      '\n⚠️  ELEVENLABS_API_KEY is not set. /api/tts will return an error until you add it to backend/.env\n',
  );
}
// ElevenLabs' free tier can only use voices from the account's own "My Voices", not
// voices called directly from the shared Voice Library — so there's no safe universal
// default here. See .env.example for how to get a voice id that will actually work.
const ELEVENLABS_VOICE_ID = process.env.ELEVENLABS_VOICE_ID;
if (elevenLabsApiKey && !ELEVENLABS_VOICE_ID) {
  console.warn(
      '\n⚠️  ELEVENLABS_VOICE_ID is not set. /api/tts will return an error until you add it to backend/.env\n',
  );
}
const ELEVENLABS_MODEL_ID = process.env.ELEVENLABS_MODEL_ID || DEFAULT_ELEVENLABS_MODEL_ID;

let lastRequestAt = 0;

/** Pulls a "Please retry in Xs" hint out of Gemini's error message, if present. */
function extractRetrySeconds(message) {
  const match = RETRY_SECONDS_PATTERN.exec(message || '');
  return match ? Math.ceil(parseFloat(match[1])) : null;
}

/**
 * POST /api/chat
 * Body: { messages: [{ role: 'user' | 'assistant', content: string }, ...], mode?: 'text' | 'voice' }
 * Returns: { reply: string }
 *
 * `messages` should include the full conversation so far, ending with the newest user
 * message. `mode` controls persona + response length — voice replies are deliberately
 * shorter since they're spoken aloud, not read.
 */
app.post('/api/chat', async (req, res) => {
  if (!genAI) {
    return res.status(500).json({
      error: 'Server is missing GEMINI_API_KEY. Add it to server/.env and restart the server.',
    });
  }

  const { messages, mode } = req.body;
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'Request body must include a non-empty "messages" array.' });
  }

  const now = Date.now();
  if (now - lastRequestAt < MIN_REQUEST_GAP_MS) {
    return res.status(429).json({
      error: 'Sending a bit fast — please wait a second before the next message.',
    });
  }
  lastRequestAt = now;

  const isVoice = mode === 'voice';

  const latest = messages[messages.length - 1];
  // Gemini's chat API wants prior turns as "history" and the newest message sent separately.
  let history = messages.slice(0, -1).map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }));
  // Gemini requires history to start with a 'user' turn. A session's first stored message is
  // often FRIDAY's own greeting (the prompt that produced it was a hidden one-off, never itself
  // stored), which would otherwise leave a 'model' turn sitting first — drop leading model turns
  // rather than let the request fail.
  const firstUserIndex = history.findIndex((turn) => turn.role === 'user');
  history = firstUserIndex === -1 ? [] : history.slice(firstUserIndex);

  try {
    const chat = genAI.chats.create({
      model: MODEL_NAME,
      history,
      config: {
        systemInstruction: isVoice ? VOICE_SYSTEM_INSTRUCTION : TEXT_SYSTEM_INSTRUCTION,
        thinkingConfig: { thinkingLevel: THINKING_LEVEL },
        maxOutputTokens: isVoice ? VOICE_MAX_OUTPUT_TOKENS : undefined,
      },
    });

    const result = await chat.sendMessage({ message: latest.content });
    const text = result.text;

    if (!text) {
      return res.status(502).json({ error: 'The model returned an empty response. Please try again.' });
    }

    res.json({ reply: text });
  } catch (err) {
    console.error('Gemini request failed:', err);
    const message = err instanceof Error ? err.message : 'Failed to generate a response.';
    const isRateLimit = RATE_LIMIT_ERROR_PATTERN.test(message);
    const isModelUnavailable = MODEL_UNAVAILABLE_ERROR_PATTERN.test(message);

    if (isRateLimit) {
      const retrySeconds = extractRetrySeconds(message);
      return res.status(429).json({
        error: retrySeconds
            ? `Free-tier rate limit reached. Try again in about ${retrySeconds}s.`
            : 'Free-tier rate limit reached. Wait a moment and try again.',
        retryAfterSeconds: retrySeconds ?? undefined,
      });
    }
    if (isModelUnavailable) {
      return res.status(502).json({
        error: `The model "${MODEL_NAME}" isn't available for this API key. Set GEMINI_MODEL in backend/.env to a current model (e.g. gemini-3.5-flash-lite or gemini-3.6-flash) and restart the server.`,
      });
    }
    res.status(500).json({ error: message });
  }
});

app.get('/api/health', (_req, res) => res.json({ ok: true, hasApiKey: Boolean(apiKey) }));

/**
 * POST /api/tts
 * Body: { text: string }
 * Returns: raw audio/mpeg bytes — `text` spoken aloud by ElevenLabs.
 *
 * Same proxy pattern as /api/chat: the ElevenLabs API key lives only on the server,
 * never in the browser. Used by the voice call's "assistant speaking" turns —
 * text chat doesn't touch this route.
 */
app.post('/api/tts', async (req, res) => {
  if (!elevenLabsApiKey) {
    return res.status(500).json({
      error: 'Server is missing ELEVENLABS_API_KEY. Add it to backend/.env and restart the server.',
    });
  }
  if (!ELEVENLABS_VOICE_ID) {
    return res.status(500).json({
      error:
          'Server is missing ELEVENLABS_VOICE_ID. Add a voice to "My Voices" in the ElevenLabs ' +
          'dashboard (Voice Library → the + button on any voice — free, no subscription needed), ' +
          'copy its voice id, set ELEVENLABS_VOICE_ID to it in backend/.env, and restart the server.',
    });
  }

  const { text } = req.body;
  if (typeof text !== 'string' || !text.trim()) {
    return res.status(400).json({ error: 'Request body must include non-empty "text".' });
  }

  try {
    const elevenRes = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${ELEVENLABS_VOICE_ID}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
        'xi-api-key': elevenLabsApiKey,
      },
      body: JSON.stringify({
        text,
        model_id: ELEVENLABS_MODEL_ID,
        voice_settings: { stability: 0.5, similarity_boost: 0.75 },
      }),
    });

    if (!elevenRes.ok) {
      const body = await elevenRes.json().catch(() => null);
      const detail = body?.detail;
      console.error('ElevenLabs request failed:', elevenRes.status, detail ?? body);

      let error = 'Failed to generate speech audio. Please try again.';
      if (elevenRes.status === 401) {
        error = 'ElevenLabs rejected the API key. Check ELEVENLABS_API_KEY in backend/.env.';
      } else if (detail?.code === 'paid_plan_required') {
        // Free tier can only use voices saved to the account's "My Voices", not ones
        // called directly from the shared Voice Library — ELEVENLABS_VOICE_ID is
        // pointing at a library voice that was never added to the account.
        error =
            'This voice isn\'t usable on the free plan via the API. In the ElevenLabs dashboard, ' +
            'open the Voice Library, click the + on a voice to add it to "My Voices", then set ' +
            'ELEVENLABS_VOICE_ID to that voice\'s id (found on its My Voices page) and restart the server.';
      } else if (elevenRes.status === 429) {
        error = 'ElevenLabs rate limit reached. Please wait a moment and try again.';
      } else if (typeof detail?.message === 'string') {
        error = detail.message;
      }

      return res.status(elevenRes.status === 401 ? 500 : 502).json({ error });
    }

    const audioBuffer = Buffer.from(await elevenRes.arrayBuffer());
    res.set('Content-Type', 'audio/mpeg');
    res.send(audioBuffer);
  } catch (err) {
    console.error('ElevenLabs request failed:', err);
    res.status(500).json({ error: 'Failed to generate speech audio.' });
  }
});

const PORT = process.env.PORT || DEFAULT_PORT;
app.listen(PORT, () => {
  console.log(`Chat backend listening on http://localhost:${PORT}`);
});