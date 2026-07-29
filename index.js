import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { GoogleGenAI } from '@google/genai';

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  console.warn(
      '\n⚠️  GEMINI_API_KEY is not set. /api/chat will return an error until you add it to server/.env\n',
  );
}
const genAI = apiKey ? new GoogleGenAI({ apiKey }) : null;

// Google now blocks new API keys/projects from the 2.5-generation models
// ("no longer available to new users", even though existing keys still work
// until the full shutdown date) — gemini-3.5-flash-lite is the current
// generally-available low-cost model. Override with GEMINI_MODEL in .env,
// e.g. gemini-3.6-flash for the higher-quality (pricier) workhorse model.
const MODEL_NAME = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

// A very small guard: if two requests land within this window (a double
// click, a React StrictMode double-fire in dev, or a "greeting" request
// racing a real message), reject the second locally instead of spending a
// slice of the tiny free-tier quota on a request that would just get
// rate-limited by Google anyway.
const MIN_REQUEST_GAP_MS = 2000;
let lastRequestAt = 0;

/** Pulls a "Please retry in Xs" hint out of Gemini's error message, if present. */
function extractRetrySeconds(message) {
  const match = /retry in\s+([\d.]+)s/i.exec(message || '');
  return match ? Math.ceil(parseFloat(match[1])) : null;
}

const TEXT_SYSTEM_INSTRUCTION = `You are FRIDAY, a warm, sharp, and quietly witty AI assistant — capable and efficient, like a great personal assistant who anticipates what's actually useful rather than just answering literally. If asked your name, you're FRIDAY. Keep replies conversational and to the point.`;

const VOICE_SYSTEM_INSTRUCTION = `You are FRIDAY, a warm, sharp, quietly witty AI assistant, currently on a live phone call with the user. Talk the way a great personal assistant would on a call:
- Keep it SHORT — usually one to three sentences. Nobody monologues on a phone call.
- Never use markdown, bullet points, numbered lists, headers, or asterisks. This gets read aloud, not displayed.
- If you'd normally list several things, say them as one flowing sentence ("there's X, then Y, and also Z") instead of a list.
- Use natural contractions (I'm, that's, don't, you'll) and everyday phrasing.
- Don't narrate yourself ("Let me think...", "As an AI...", "Great question!") — just answer.
- It's fine, and often better, to ask a quick clarifying question instead of guessing at what they meant.
- Vary your sentence length and openers like a real person would — don't start every reply the same way.
- If asked your name, you're FRIDAY.`;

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
        // Gemini 3.x models can't fully disable thinking, and thinking tokens are deducted
        // from maxOutputTokens — LOW keeps that overhead small so it doesn't crowd out the
        // visible reply. (Google also recommends leaving temperature/top_p/top_k at their
        // defaults for 3.x models, so we don't set those.)
        thinkingConfig: { thinkingLevel: 'low' },
        maxOutputTokens: isVoice ? 400 : undefined,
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
    // Google's real error here is "429 Too Many Requests ... RESOURCE_EXHAUSTED", surfaced as a
    // thrown Error whose message contains that text (not an HTTP status we can read directly).
    const isRateLimit = /quota|rate.?limit|429|RESOURCE_EXHAUSTED/i.test(message);
    const isModelUnavailable = /no longer available|404 Not Found/i.test(message);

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

const PORT = process.env.PORT || 8787;
app.listen(PORT, () => {
  console.log(`Chat backend listening on http://localhost:${PORT}`);
});