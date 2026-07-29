import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { GoogleGenAI } from '@google/genai';
import {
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

const PORT = process.env.PORT || DEFAULT_PORT;
app.listen(PORT, () => {
  console.log(`Chat backend listening on http://localhost:${PORT}`);
});