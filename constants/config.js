/**
 * Server + Gemini configuration defaults.
 *
 * Everything here can be overridden via environment variables (see .env.example) —
 * these are just the fallback values used when the corresponding env var is unset.
 */

/** Assistant persona name, referenced from the system prompts. */
export const ASSISTANT_NAME = 'FRIDAY';

/** Port the Express server listens on when PORT is not set in the environment. */
export const DEFAULT_PORT = 8787;

// Google now blocks new API keys/projects from the 2.5-generation models
// ("no longer available to new users", even though existing keys still work
// until the full shutdown date) — gemini-3.5-flash-lite is the current
// generally-available low-cost model. Override with GEMINI_MODEL in .env,
// e.g. gemini-3.6-flash for the higher-quality (pricier) workhorse model.
export const DEFAULT_MODEL_NAME = 'gemini-3.5-flash-lite';

/** Max size of a single incoming JSON request body. */
export const JSON_BODY_LIMIT = '1mb';

// A very small guard: if two requests land within this window (a double
// click, a React StrictMode double-fire in dev, or a "greeting" request
// racing a real message), reject the second locally instead of spending a
// slice of the tiny free-tier quota on a request that would just get
// rate-limited by Google anyway.
export const MIN_REQUEST_GAP_MS = 2000;

// Gemini 3.x models can't fully disable thinking, and thinking tokens are deducted
// from maxOutputTokens — LOW keeps that overhead small so it doesn't crowd out the
// visible reply. (Google also recommends leaving temperature/top_p/top_k at their
// defaults for 3.x models, so we don't set those.)
export const THINKING_LEVEL = 'low';

/** Caps voice replies to a short, spoken-friendly length (text replies are left unbounded). */
export const VOICE_MAX_OUTPUT_TOKENS = 400;

// ElevenLabs' Voice Library isn't usable via the API on the free plan — only voices
// actually saved to the account's "My Voices" work. There's no ID that's guaranteed
// to work for every account, so there's deliberately no default here: ELEVENLABS_VOICE_ID
// must be set in .env to the id of a voice already in *your* My Voices (see .env.example
// for how to get one).

// eleven_turbo_v2_5 is ElevenLabs' low-latency model — the right tradeoff for a live call,
// where every extra second before the assistant starts speaking is felt directly.
export const DEFAULT_ELEVENLABS_MODEL_ID = 'eleven_turbo_v2_5';

/** Matches a "Please retry in Xs" hint inside Gemini's error message, if present. */
export const RETRY_SECONDS_PATTERN = /retry in\s+([\d.]+)s/i;

// Google's real error here is "429 Too Many Requests ... RESOURCE_EXHAUSTED", surfaced as a
// thrown Error whose message contains that text (not an HTTP status we can read directly).
export const RATE_LIMIT_ERROR_PATTERN = /quota|rate.?limit|429|RESOURCE_EXHAUSTED/i;

export const MODEL_UNAVAILABLE_ERROR_PATTERN = /no longer available|404 Not Found/i;