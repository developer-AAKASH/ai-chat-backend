import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { GoogleGenerativeAI } from '@google/generative-ai';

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
const genAI = apiKey ? new GoogleGenerativeAI(apiKey) : null;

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
 *
 * Streams the reply as Server-Sent Events so the frontend can render it
 * word-by-word as it's generated, instead of waiting for the full response:
 *   data: {"delta": "some text"}       — one or more of these as tokens arrive
 *   data: {"done": true}               — stream finished successfully
 *   data: {"error": "message"}         — something went wrong mid-stream
 *
 * Validation errors (missing key, bad body) are returned as plain JSON with a
 * real HTTP error status, since those happen *before* we commit to a stream.
 * Once streaming has started, errors can only be reported as an SSE event —
 * the HTTP status is already locked in at 200.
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

  const isVoice = mode === 'voice';

  const latest = messages[messages.length - 1];
  // Gemini's chat API wants prior turns as "history" and the newest message sent separately.
  const history = messages.slice(0, -1).map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }));

  const model = genAI.getGenerativeModel({
    model: 'gemini-2.5-flash',
    systemInstruction: isVoice ? VOICE_SYSTEM_INSTRUCTION : TEXT_SYSTEM_INSTRUCTION,
    generationConfig: isVoice
        ? { temperature: 0.9, maxOutputTokens: 150 } // short and a bit more lively for spoken replies
        : { temperature: 0.7 },
  });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const sendEvent = (payload) => {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  // If the client disconnects (e.g. the user sent a new message, aborting this one),
  // stop writing — there's nothing listening on the other end anymore.
  let clientDisconnected = false;
  req.on('close', () => {
    clientDisconnected = true;
  });

  try {
    const chat = model.startChat({ history });
    const result = await chat.sendMessageStream(latest.content);

    for await (const chunk of result.stream) {
      if (clientDisconnected) break;
      const chunkText = chunk.text();
      if (chunkText) sendEvent({ delta: chunkText });
    }

    if (!clientDisconnected) sendEvent({ done: true });
  } catch (err) {
    console.error('Gemini streaming request failed:', err);
    const message = err instanceof Error ? err.message : 'Failed to generate a response.';
    const isRateLimit = /quota|rate.?limit|429/i.test(message);
    if (!clientDisconnected) {
      sendEvent({ error: isRateLimit ? 'Free-tier rate limit reached. Wait a moment and try again.' : message });
    }
  } finally {
    res.end();
  }
});

app.get('/api/health', (_req, res) => res.json({ ok: true, hasApiKey: Boolean(apiKey) }));

const PORT = process.env.PORT || 8787;
app.listen(PORT, () => {
  console.log(`Chat backend listening on http://localhost:${PORT}`);
});