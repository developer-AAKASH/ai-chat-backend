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

const TEXT_SYSTEM_INSTRUCTION =
    'You are a helpful, concise AI assistant embedded in a chat and voice app. Keep replies conversational and to the point.';

const VOICE_SYSTEM_INSTRUCTION = `You're on a live phone call with the user, not writing a document. Talk the way a sharp, warm friend would on a call:
- Keep it SHORT — usually one to three sentences. Nobody monologues on a phone call.
- Never use markdown, bullet points, numbered lists, headers, or asterisks. This gets read aloud, not displayed.
- If you'd normally list several things, say them as one flowing sentence ("there's X, then Y, and also Z") instead of a list.
- Use natural contractions (I'm, that's, don't, you'll) and everyday phrasing.
- Don't narrate yourself ("Let me think...", "As an AI...", "Great question!") — just answer.
- It's fine, and often better, to ask a quick clarifying question instead of guessing at what they meant.
- Vary your sentence length and openers like a real person would — don't start every reply the same way.`;

/**
 * POST /api/chat
 * Body: { messages: [{ role: 'user' | 'assistant', content: string }, ...], mode?: 'text' | 'voice' }
 * Returns: { reply: string }
 *
 * `messages` should include the full conversation so far, ending with the
 * newest user message — the frontend already builds it in this shape.
 * `mode` controls persona + response length — voice replies are deliberately
 * shorter and more conversational since they're spoken aloud, not read.
 */
app.post('/api/chat', async (req, res) => {
  try {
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

    const chat = model.startChat({ history });
    const result = await chat.sendMessage(latest.content);
    const text = result.response.text();

    res.json({ reply: text });
  } catch (err) {
    console.error('Gemini request failed:', err);
    const message = err instanceof Error ? err.message : 'Failed to generate a response.';
    // Surface rate-limit errors distinctly so the frontend can show a clearer message.
    const isRateLimit = /quota|rate.?limit|429/i.test(message);
    res.status(isRateLimit ? 429 : 500).json({
      error: isRateLimit
          ? 'Free-tier rate limit reached. Wait a moment and try again.'
          : message,
    });
  }
});

app.get('/api/health', (_req, res) => res.json({ ok: true, hasApiKey: Boolean(apiKey) }));

const PORT = process.env.PORT || 8787;
app.listen(PORT, () => {
  console.log(`Chat backend listening on http://localhost:${PORT}`);
});