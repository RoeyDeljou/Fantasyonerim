import { z } from 'zod';
import { USER_AGENT, describeError } from './http.js';

/**
 * FPL Lad ("Alfie") captain pick, under the owner's agreement with fpl-lad.com.
 *
 * Flow (verified against the live site, Dec 2026), always with the app's OWN guest account:
 *   1. `POST /api/guest {fpl_team_id}` → guest (re)used; token in `set-cookie: fpl_guest_token=…`
 *      (their web client also reads/sends it as the `x-fpl-guest-token` header).
 *   2. `POST /api/sessions/create {fpl_team_id: null, manager_name: null}` → `{sessionId}`. No team context
 *      on purpose (owner, Dec 2026): the pick is Alfie's best captain out of ALL players, not tied to any
 *      squad. With a null team the chat answers from FPL Lad's global predictions (verified live).
 *   3. `POST /api/chat {messages, squad: null, sessionId}` → `text/event-stream` with events
 *      `tool_start`, `text` (`{chunk}`), `restart` (discard text so far), `error` (`{message}`),
 *      `done`, `trace` (huge, ignored without buffering), `credits` (`{balance}`). 402 = out of credits.
 *
 * Tokens are never logged and never put in error messages.
 */

export const FPL_LAD_BASE_URL = 'https://www.fpl-lad.com';
export const FPL_LAD_TIMEOUT_MS = 90_000;
const GUEST_COOKIE = 'fpl_guest_token';
/** Their partner header accepts `^[a-z0-9_-]{1,40}$` (from their web bundle). */
const PARTNER_PATTERN = /^[a-z0-9_-]{1,40}$/;
/** A token we are willing to put in a Cookie header (their tokens are UUIDs). */
const SAFE_TOKEN = /^[A-Za-z0-9._~+/=-]{8,512}$/;

export interface FplLadCaptainAsk {
  fetch: typeof fetch;
  /** Default https://www.fpl-lad.com */
  baseUrl?: string;
  /** The app account's guest token; null = create one. */
  guestToken: string | null;
  /**
   * FPL team id used ONLY to create/re-use the guest account (`POST /api/guest` rejects a null/missing id).
   * It does NOT influence the answer: the chat session is created with no team, and the chat sends
   * `squad: null`, so the pick is the best captain out of all players.
   */
  teamId: number;
  /** Gameweek number for the question. */
  event: number;
  /** Sent as `x-fpl-partner` (lowercased; ignored if it doesn't match their format). */
  partner?: string;
  /** Caller's overall timeout; a 90 s timeout is always enforced as well. */
  signal?: AbortSignal;
}

export interface FplLadCaptainAnswer {
  /** Concatenated `text` chunks (after any `restart`), trimmed. */
  text: string;
  /** Token used (new or existing) — the caller persists it encrypted. */
  guestToken: string;
  /** From the `credits` event, when present. */
  creditsBalance: number | null;
}

export class FplLadOutOfCreditsError extends Error {
  constructor(
    message: string,
    readonly balance: number | null = null,
  ) {
    super(message);
    this.name = 'FplLadOutOfCreditsError';
  }
}

export class FplLadUpstreamError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'FplLadUpstreamError';
    if (status !== undefined) this.status = status;
  }
}

/** Internal: the guest token was refused (401/403) — create a new guest once and retry. */
class TokenRejected extends Error {
  constructor(readonly status: number) {
    super(`FPL Lad rejected the guest token (HTTP ${status})`);
  }
}

/** The exact prompt (verified live, Dec 2026): best captain out of ALL players, not tied to any team. */
export function fplLadCaptainQuestion(event: number): string {
  if (!Number.isInteger(event) || event < 1 || event > 38) {
    throw new RangeError(`Gameweek must be an integer 1–38, got ${String(event)}`);
  }
  return (
    `Out of ALL Premier League players in FPL (not limited to any team or squad), ` +
    `who is the single best captain for the coming gameweek (GW${event})? ` +
    `Reply with ONLY the player's name and club, in exactly this format: Name (Club). No other text. ` +
    `Use the FPL web name.`
  );
}

const GuestSchema = z.looseObject({
  ok: z.literal(true),
  credits: z.looseObject({ balance: z.number().nullish(), message_cost: z.number().nullish() }).nullish(),
});
const SessionSchema = z.looseObject({ sessionId: z.string().min(1).max(200) });
const TextData = z.looseObject({ chunk: z.string() });
const CreditsData = z.looseObject({ balance: z.number() });
const ErrorData = z.looseObject({ message: z.string().nullish() });
const BalanceBody = z.looseObject({ balance: z.number() });

export async function askFplLadCaptain(input: FplLadCaptainAsk): Promise<FplLadCaptainAnswer> {
  const question = fplLadCaptainQuestion(input.event);
  if (!Number.isInteger(input.teamId) || input.teamId <= 0) {
    throw new RangeError('teamId must be a positive integer');
  }
  const timeout = AbortSignal.timeout(FPL_LAD_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  const base = (input.baseUrl ?? FPL_LAD_BASE_URL).replace(/\/+$/, '');
  const partner = input.partner?.trim().toLowerCase();
  const client: Client = {
    fetch: input.fetch,
    base,
    signal,
    partner: partner !== undefined && PARTNER_PATTERN.test(partner) ? partner : null,
  };

  const stored = input.guestToken !== null && SAFE_TOKEN.test(input.guestToken) ? input.guestToken : null;
  try {
    return await attempt(client, stored, input.teamId, question);
  } catch (err) {
    if (err instanceof TokenRejected && stored !== null) {
      // The stored guest is gone/invalid: create a fresh one, once.
      try {
        return await attempt(client, null, input.teamId, question);
      } catch (retryErr) {
        throw toPublicError(retryErr);
      }
    }
    throw toPublicError(err);
  }
}

interface Client {
  fetch: typeof fetch;
  base: string;
  signal: AbortSignal;
  partner: string | null;
}

function toPublicError(err: unknown): Error {
  if (err instanceof TokenRejected) return new FplLadUpstreamError(err.message, err.status);
  if (err instanceof FplLadOutOfCreditsError || err instanceof FplLadUpstreamError) return err;
  if (err instanceof RangeError) return err;
  return new FplLadUpstreamError(`FPL Lad request failed: ${describeError(err)}`);
}

async function attempt(
  client: Client,
  token: string | null,
  teamId: number,
  question: string,
): Promise<FplLadCaptainAnswer> {
  // 1. Guest: create (no token) or re-use (token) — the server may hand back a different token.
  const guestRes = await post(client, '/api/guest', token, { fpl_team_id: teamId });
  await failOnStatus(guestRes, '/api/guest', token !== null);
  parseJson(GuestSchema, await readJsonBody(guestRes), 'guest', guestRes.status);
  const activeToken = tokenFrom(guestRes) ?? token;
  if (activeToken === null) {
    throw new FplLadUpstreamError('FPL Lad did not return a guest token', guestRes.status);
  }

  // 2. Chat session — deliberately WITHOUT team context (the guest's teamId above is account plumbing only).
  const sessionRes = await post(client, '/api/sessions/create', activeToken, {
    fpl_team_id: null,
    manager_name: null,
  });
  await failOnStatus(sessionRes, '/api/sessions/create', true);
  const { sessionId } = parseJson(
    SessionSchema,
    await readJsonBody(sessionRes),
    'session',
    sessionRes.status,
  );

  // 3. Ask (no squad either).
  const chatRes = await post(client, '/api/chat', activeToken, {
    messages: [{ role: 'user', content: question }],
    squad: null,
    sessionId,
  });
  await failOnStatus(chatRes, '/api/chat', true);
  const streamed = await readChatStream(chatRes, client.signal);
  return {
    text: streamed.text,
    guestToken: tokenFrom(chatRes) ?? activeToken,
    creditsBalance: streamed.balance,
  };
}

async function post(client: Client, path: string, token: string | null, body: unknown): Promise<Response> {
  const headers = new Headers({
    'content-type': 'application/json',
    accept: path === '/api/chat' ? 'text/event-stream' : 'application/json',
    'user-agent': USER_AGENT,
  });
  if (token !== null) {
    headers.set('cookie', `${GUEST_COOKIE}=${token}`);
    headers.set('x-fpl-guest-token', token);
  }
  if (client.partner !== null) headers.set('x-fpl-partner', client.partner);
  try {
    return await client.fetch(`${client.base}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: client.signal,
    });
  } catch (err) {
    throw new FplLadUpstreamError(`FPL Lad ${path} failed: ${abortAwareMessage(err, client.signal)}`);
  }
}

function abortAwareMessage(err: unknown, signal: AbortSignal): string {
  if (signal.aborted) {
    const reason: unknown = signal.reason;
    return reason instanceof Error && reason.name === 'TimeoutError' ? 'timed out' : 'aborted';
  }
  return describeError(err);
}

async function failOnStatus(res: Response, path: string, tokenSent: boolean): Promise<void> {
  if (res.ok) return;
  if (res.status === 402) {
    const body = BalanceBody.safeParse(await readJsonBody(res));
    const balance = body.success ? body.data.balance : null;
    throw new FplLadOutOfCreditsError(
      `FPL Lad: out of credits${balance === null ? '' : ` (balance ${balance})`}`,
      balance,
    );
  }
  if ((res.status === 401 || res.status === 403) && tokenSent) {
    await res.body?.cancel().catch(() => undefined);
    throw new TokenRejected(res.status);
  }
  const snippet = redact((await res.text().catch(() => '')).slice(0, 200));
  throw new FplLadUpstreamError(
    `FPL Lad ${path} returned HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`,
    res.status,
  );
}

/** Strips anything token-like (UUIDs, long opaque strings) from text that may end up in logs. */
function redact(text: string): string {
  return text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '[redacted]')
    .replace(/[A-Za-z0-9._~+/=-]{32,}/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
}

async function readJsonBody(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => '');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function parseJson<S extends z.ZodType>(schema: S, body: unknown, what: string, status: number): z.infer<S> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new FplLadUpstreamError(`FPL Lad ${what} response did not match the expected shape`, status);
  }
  return parsed.data;
}

/** Guest token from `set-cookie: fpl_guest_token=…` or the `x-fpl-guest-token` response header. */
function tokenFrom(res: Response): string | null {
  const cookies =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [res.headers.get('set-cookie') ?? ''];
  for (const cookie of cookies) {
    const match = /(?:^|[;,]\s*)fpl_guest_token=([^;,\s]*)/.exec(cookie);
    const value = match?.[1] ? safeDecode(match[1]) : null;
    if (value !== null && SAFE_TOKEN.test(value)) return value;
  }
  const header = res.headers.get('x-fpl-guest-token')?.trim();
  return header && SAFE_TOKEN.test(header) ? header : null;
}

function safeDecode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------
// SSE

export interface SseEvent {
  event: string;
  data: string;
}

/** Events whose payloads we never need — their data lines are dropped while streaming, not buffered. */
const IGNORED_EVENTS = new Set(['trace']);
/** Longest line kept for an event we do read; anything longer is a malformed stream. */
const MAX_LINE = 256 * 1024;

/**
 * Incremental `text/event-stream` parser (WHATWG rules: LF / CRLF / CR line ends, `:` comments, multi-line
 * `data`, optional space after the colon). An event is dispatched on a blank line, and also when a new
 * `event:` line arrives while data is pending (tolerates servers that omit the blank line). Data lines of
 * `IGNORED_EVENTS` are skipped as they stream in, so a multi-MB `trace` line is never held in memory.
 */
export class SseParser {
  private line = '';
  private discarding = false;
  private pendingCr = false;
  private eventName = '';
  private data: string[] = [];
  private ignored = false;

  constructor(private readonly onEvent: (event: SseEvent) => void) {}

  push(chunk: string): void {
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk.charCodeAt(i);
      if (this.pendingCr) {
        this.pendingCr = false;
        if (ch === 10) {
          start = i + 1;
          continue;
        }
      }
      if (ch === 10 || ch === 13) {
        this.appendPartial(chunk.slice(start, i));
        this.endLine();
        if (ch === 13) this.pendingCr = true;
        start = i + 1;
      }
    }
    this.appendPartial(chunk.slice(start));
  }

  /** Flushes a final event not followed by a blank line. */
  end(): void {
    if (this.line !== '' || this.discarding) this.endLine();
    this.dispatch();
  }

  private appendPartial(text: string): void {
    if (text === '' || this.discarding) return;
    this.line += text;
    // A data (or other non-`event:`) line of an ignored event: drop it as it streams.
    if (this.ignored && this.line.length >= 6 && !this.line.startsWith('event:')) {
      this.line = '';
      this.discarding = true;
      return;
    }
    if (this.line.length > MAX_LINE) {
      throw new FplLadUpstreamError('FPL Lad stream had an oversized line');
    }
  }

  private endLine(): void {
    const line = this.line;
    const wasDiscarding = this.discarding;
    this.line = '';
    this.discarding = false;
    if (wasDiscarding) return;
    if (line === '') {
      this.dispatch();
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') {
      if (this.data.length > 0) this.dispatch();
      this.eventName = value;
      this.ignored = IGNORED_EVENTS.has(value);
    } else if (field === 'data') {
      if (!this.ignored) this.data.push(value);
    }
    // `id`, `retry` and unknown fields are irrelevant here.
  }

  private dispatch(): void {
    const name = this.eventName === '' ? 'message' : this.eventName;
    const data = this.data;
    const ignored = this.ignored;
    this.eventName = '';
    this.data = [];
    this.ignored = false;
    if (ignored || data.length === 0) return;
    this.onEvent({ event: name, data: data.join('\n') });
  }
}

interface StreamResult {
  text: string;
  balance: number | null;
}

async function readChatStream(res: Response, signal: AbortSignal): Promise<StreamResult> {
  const contentType = res.headers.get('content-type') ?? '';
  if (!/text\/event-stream/i.test(contentType)) {
    await res.body?.cancel().catch(() => undefined);
    throw new FplLadUpstreamError(
      `FPL Lad chat did not return an event stream (${contentType || 'no type'})`,
    );
  }
  if (res.body === null) throw new FplLadUpstreamError('FPL Lad chat returned an empty body', res.status);

  let text = '';
  let done = false;
  let balance: number | null = null;
  let upstreamError: string | null = null;
  const parser = new SseParser(({ event, data }) => {
    switch (event) {
      case 'text': {
        const parsed = TextData.safeParse(tryJson(data));
        if (!parsed.success) throw new FplLadUpstreamError('FPL Lad stream had a malformed text event');
        text += parsed.data.chunk;
        return;
      }
      case 'restart':
        text = '';
        return;
      case 'credits': {
        const parsed = CreditsData.safeParse(tryJson(data));
        if (parsed.success) balance = parsed.data.balance;
        return;
      }
      case 'error': {
        const parsed = ErrorData.safeParse(tryJson(data));
        upstreamError = (parsed.success ? parsed.data.message : null) ?? 'stream error';
        return;
      }
      case 'done':
        done = true;
        return;
      default:
        return; // tool_start and anything new
    }
  });

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done: ended, value } = await reader.read();
      if (ended) break;
      parser.push(decoder.decode(value, { stream: true }));
    }
    parser.push(decoder.decode());
    parser.end();
  } catch (err) {
    await reader.cancel().catch(() => undefined);
    if (err instanceof FplLadUpstreamError) throw err;
    // The answer is complete once `done` arrived; a drop while `trace`/`credits` stream in is harmless.
    if (!(done && text.trim() !== '')) {
      throw new FplLadUpstreamError(`FPL Lad stream failed: ${abortAwareMessage(err, signal)}`);
    }
  }

  const answer = text.trim();
  if (upstreamError !== null && answer === '') {
    throw new FplLadUpstreamError(`FPL Lad stream error: ${redact(String(upstreamError)).slice(0, 200)}`);
  }
  if (!done) throw new FplLadUpstreamError('FPL Lad stream ended before the answer was complete');
  if (answer === '') throw new FplLadUpstreamError('FPL Lad stream contained no answer text');
  return { text: answer, balance };
}

function tryJson(data: string): unknown {
  try {
    return JSON.parse(data) as unknown;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------------------
// Answer parsing

/** Words that are never part of a player's name (compared lowercased, quotes normalized). */
const NAME_STOPWORDS = new Set([
  'i',
  "i'd",
  "i'll",
  'im',
  "i'm",
  'id',
  'my',
  'the',
  'a',
  'an',
  'is',
  'it',
  "it's",
  'go',
  'with',
  'captain',
  'captaincy',
  'cap',
  'pick',
  'choice',
  'answer',
  'best',
  'single',
  'top',
  'for',
  'this',
  'week',
  'gameweek',
  'gw',
  'and',
  'or',
  'vs',
  'v',
  'would',
  'should',
  'be',
  'name',
  'club',
  'player',
  'sorry',
  'yes',
  'no',
  'not',
  'none',
  'unknown',
  'recommend',
  'recommended',
  'definitely',
  'probably',
  'maybe',
  'on',
  'to',
  'of',
  'in',
  // Hebrew
  'אני',
  'ממליץ',
  'ממליצה',
  'על',
  'את',
  'הוא',
  'היא',
  'קפטן',
  'הקפטן',
  'הבחירה',
  'בחירה',
  'שלי',
  'לבחור',
  'או',
  'עם',
  'השבוע',
  'מחזור',
  'במחזור',
]);
/** Lowercase name particles ("van Dijk", "De Bruyne" is capitalized anyway). */
const PARTICLES = new Set([
  'van',
  'von',
  'de',
  'der',
  'den',
  'di',
  'da',
  'dos',
  'das',
  'do',
  'del',
  'le',
  'la',
  'el',
  'ter',
  'ten',
  'al',
  'bin',
]);
const CLUB_STOPWORDS = new Set([
  'c',
  'vc',
  'captain',
  'vice',
  'h',
  'a',
  'home',
  'away',
  'injured',
  'doubt',
  'tc',
]);

const NAME_TOKEN = /^[\p{L}][\p{L}\p{M}'.\u05F3\u05F4-]*$/u;
const HEBREW = /\p{Script=Hebrew}/u;
const PAIR = /\(\s*([^()]{2,24}?)\s*\)/gu;

/**
 * Extracts `{ name, club }` from Alfie's reply. Tolerates markdown, emoji, render tags, lead-in words
 * ("I'd captain Palmer (CHE)"), lowercase, Hebrew, and "Name - Club". With several candidates the FIRST
 * "Name (Club)" pair wins. A bare 1–3 word name gives `club: null`. Returns null when nothing plausible.
 * Short (≤ 4 letter) club codes are uppercased; names are returned as written.
 */
export function parseCaptainAnswer(text: string): { name: string; club: string | null } | null {
  const clean = cleanAnswer(text);
  if (clean === '') return null;

  // 1. First "Name (Club)" pair.
  for (const match of clean.matchAll(PAIR)) {
    const club = normalizeClub(match[1] ?? '');
    if (club === null) continue;
    const name = nameBefore(clean.slice(0, match.index));
    if (name !== null) return { name, club };
  }

  // 2. "Name - Club" / "Name – Club" / "Name | Club", per line.
  for (const line of clean.split('\n')) {
    const m = /^(.*\S)\s+[-–—|]\s+([^-–—|]+)$/u.exec(line.trim());
    if (m) {
      const club = normalizeClub(m[2] ?? '');
      const name = club === null ? null : nameBefore(m[1] ?? '');
      if (club !== null && name !== null) return { name, club };
    }
  }

  // 3. Just a name.
  const bare = clean.replace(/[.!]+$/u, '').trim();
  const tokens = bare.split(/\s+/u);
  if (
    tokens.length >= 1 &&
    tokens.length <= 3 &&
    tokens.every((t) => NAME_TOKEN.test(t) && !NAME_STOPWORDS.has(normalizeWord(t)))
  ) {
    return { name: tokens.join(' '), club: null };
  }
  return null;
}

function cleanAnswer(text: string): string {
  return (
    text
      // Complete render blocks their UI turns into cards (<render>…</render>, <pills>…</pills>, …).
      .replace(/<([a-z][a-z-]*)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]*>/g, ' ')
      // [label](url) → label
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[*_`~]+/g, '')
      .replace(/^\s*(?:#{1,6}\s+|>\s*|[-•]\s+|\d+[.)]\s+)/gmu, '')
      .replace(/\p{Extended_Pictographic}|\u{FE0F}|\u{200D}|\u{20E3}|[\u{1F3FB}-\u{1F3FF}]/gu, ' ')
      .replace(/[‎‏‪-‮⁦-⁩]/gu, '') // bidi marks (Hebrew replies)
      .replace(/[’‘`]/g, "'")
      .replace(/[“”]/g, '"')
      .replace(/"/g, '')
      .replace(/[ \t]+/g, ' ')
      .trim()
  );
}

function normalizeWord(word: string): string {
  return word.toLowerCase().replace(/[.,!?;:]+$/u, '');
}

/** The player name that ends right before a "(Club)" / "- Club": the trailing name-like words of the clause. */
function nameBefore(prefix: string): string | null {
  const clause = (prefix.split(/[\n,:;!?]|\.\s+(?=\S)|\s[-–—]\s/u).pop() ?? '').trim();
  const tokens = clause.split(/\s+/u).filter((t) => t !== '');
  const picked: string[] = [];
  const allLower = !/\p{Lu}/u.test(clause);
  for (let i = tokens.length - 1; i >= 0 && picked.length < 3; i--) {
    const token = tokens[i] ?? '';
    if (!NAME_TOKEN.test(token)) break;
    const word = normalizeWord(token);
    if (NAME_STOPWORDS.has(word)) break;
    if (picked.length > 0 && PARTICLES.has(word)) {
      picked.unshift(token);
      continue;
    }
    const capitalized = /^\p{Lu}/u.test(token);
    const hebrew = HEBREW.test(token);
    // All-lowercase replies: only the word right before the club is trusted.
    const lowercaseFallback = allLower && !hebrew && picked.length === 0;
    if (!(capitalized || hebrew || lowercaseFallback)) break;
    if (hebrew && picked.length >= 2) break;
    picked.unshift(token);
  }
  const name = picked
    .join(' ')
    .replace(/[,;:]+$/u, '')
    .trim();
  if (name === '' || !/\p{L}{2}/u.test(name)) return null;
  return name;
}

function normalizeClub(raw: string): string | null {
  const club = raw.replace(/[.!,;:]+$/u, '').trim();
  if (club.length < 2 || club.length > 24) return null;
  if (!/^[\p{L}\p{M}][\p{L}\p{M}\p{N} .&'\u05F3\u05F4-]*$/u.test(club)) return null;
  if ((club.match(/\p{L}/gu) ?? []).length < 2) return null;
  if (/^gw\s*\d+$/iu.test(club) || CLUB_STOPWORDS.has(club.toLowerCase())) return null;
  if (club.split(/\s+/u).length > 3) return null;
  return /^\p{L}{2,4}$/u.test(club) && !HEBREW.test(club) ? club.toUpperCase() : club;
}
