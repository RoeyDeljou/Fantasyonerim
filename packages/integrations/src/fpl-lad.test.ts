import { describe, expect, it } from 'vitest';
import { fakeContext, json, on } from './__fixtures__/fake-fetch.js';
import type { RecordedRequest } from './__fixtures__/fake-fetch.js';
import {
  FPL_LAD_HAPPY_STREAM,
  FPL_LAD_NEW_TOKEN,
  FPL_LAD_SESSION_ID,
  FPL_LAD_TOKEN,
  fplLadGuestBody,
  guestCookie,
  splitEvery,
  sseResponse,
} from './__fixtures__/fpl-lad.js';
import {
  FplLadOutOfCreditsError,
  FplLadUpstreamError,
  SseParser,
  askFplLadCaptain,
  fplLadCaptainQuestion,
  parseCaptainAnswer,
} from './fpl-lad.js';
import type { SseEvent } from './fpl-lad.js';

const HOST = 'www.fpl-lad.com';

function guestRoute(token: string | null = FPL_LAD_NEW_TOKEN, balance = 30) {
  return on('POST', `${HOST}/api/guest`, () =>
    json(fplLadGuestBody(balance), 200, token === null ? {} : { 'set-cookie': guestCookie(token) }),
  );
}
const sessionRoute = on('POST', `${HOST}/api/sessions/create`, () => json({ sessionId: FPL_LAD_SESSION_ID }));
function chatRoute(stream: string, sizes = [1, 3, 7, 50, 2]) {
  return on('POST', `${HOST}/api/chat`, () => sseResponse(splitEvery(stream, sizes)));
}

function bodyOf(req: RecordedRequest): unknown {
  return JSON.parse(String(req.body)) as unknown;
}

function stream(...events: [string, string][]): string {
  return events.map(([event, data]) => `event: ${event}\ndata: ${data}\n\n`).join('');
}

describe('fplLadCaptainQuestion', () => {
  it('keeps the verified wording', () => {
    expect(fplLadCaptainQuestion(14)).toBe(
      'Out of ALL Premier League players in FPL (not limited to any team or squad), who is the single best ' +
        "captain for the coming gameweek (GW14)? Reply with ONLY the player's name and club, in exactly this " +
        'format: Name (Club). No other text. Use the FPL web name.',
    );
  });
  it('rejects impossible gameweeks', () => {
    expect(() => fplLadCaptainQuestion(0)).toThrow(RangeError);
    expect(() => fplLadCaptainQuestion(39)).toThrow(RangeError);
    expect(() => fplLadCaptainQuestion(1.5)).toThrow(RangeError);
  });
});

describe('askFplLadCaptain', () => {
  it('creates a guest, opens a session and reads the chunked answer', async () => {
    const { ctx, requests } = fakeContext([guestRoute(), sessionRoute, chatRoute(FPL_LAD_HAPPY_STREAM)]);
    const answer = await askFplLadCaptain({
      fetch: ctx.fetch,
      guestToken: null,
      teamId: 28060,
      event: 14,
      partner: 'Fantasyonerim',
    });
    expect(answer).toEqual({ text: 'Barnes (NEW)', guestToken: FPL_LAD_NEW_TOKEN, creditsBalance: 29 });

    expect(requests.map((r) => r.url.pathname)).toEqual(['/api/guest', '/api/sessions/create', '/api/chat']);
    const [guest, session, chat] = requests as [RecordedRequest, RecordedRequest, RecordedRequest];
    expect(guest.headers.get('cookie')).toBeNull();
    expect(guest.headers.get('x-fpl-guest-token')).toBeNull();
    expect(bodyOf(guest)).toEqual({ fpl_team_id: 28060 });
    for (const req of [session, chat]) {
      expect(req.headers.get('cookie')).toBe(`fpl_guest_token=${FPL_LAD_NEW_TOKEN}`);
      expect(req.headers.get('x-fpl-guest-token')).toBe(FPL_LAD_NEW_TOKEN);
    }
    for (const req of requests) expect(req.headers.get('x-fpl-partner')).toBe('fantasyonerim');
    // No team context: the pick is the best captain out of all players (teamId only creates the guest).
    expect(bodyOf(session)).toEqual({ fpl_team_id: null, manager_name: null });
    expect(bodyOf(chat)).toEqual({
      messages: [{ role: 'user', content: fplLadCaptainQuestion(14) }],
      squad: null,
      sessionId: FPL_LAD_SESSION_ID,
    });
  });

  it('re-uses a stored token (sent on the guest call too) and keeps it when no new one is issued', async () => {
    const { ctx, requests } = fakeContext([guestRoute(null), sessionRoute, chatRoute(FPL_LAD_HAPPY_STREAM)]);
    const answer = await askFplLadCaptain({
      fetch: ctx.fetch,
      guestToken: FPL_LAD_TOKEN,
      teamId: 28060,
      event: 14,
    });
    expect(answer.guestToken).toBe(FPL_LAD_TOKEN);
    expect(requests[0]?.headers.get('cookie')).toBe(`fpl_guest_token=${FPL_LAD_TOKEN}`);
    expect(requests[0]?.headers.get('x-fpl-partner')).toBeNull();
  });

  it('uses a custom base URL and the x-fpl-guest-token response header', async () => {
    const { ctx, requests } = fakeContext([
      on('POST', 'lad.test/api/guest', () =>
        json(fplLadGuestBody(), 200, { 'x-fpl-guest-token': FPL_LAD_NEW_TOKEN }),
      ),
      on('POST', 'lad.test/api/sessions/create', () => json({ sessionId: FPL_LAD_SESSION_ID })),
      on('POST', 'lad.test/api/chat', () => sseResponse([FPL_LAD_HAPPY_STREAM])),
    ]);
    const answer = await askFplLadCaptain({
      fetch: ctx.fetch,
      baseUrl: 'https://lad.test/',
      guestToken: null,
      teamId: 1,
      event: 3,
    });
    expect(answer.guestToken).toBe(FPL_LAD_NEW_TOKEN);
    expect(requests[1]?.url.href).toBe('https://lad.test/api/sessions/create');
  });

  it('parses CRLF, comments, multi-line data, missing blank lines and restart', async () => {
    const raw = [
      ':ok',
      'event: text',
      'data: {"chunk":"Let me check"}',
      'event: restart',
      'data: {}',
      '',
      'event: text',
      'data: {"chunk":',
      'data: "Salah "}',
      '',
      'retry: 1000',
      'event:text',
      'data:{"chunk":"(LIV)"}',
      '',
      'event: brand_new_event',
      'data: whatever',
      '',
      'event: done',
      'data: {}',
      'event: credits',
      'data: {"balance":7}',
    ].join('\r\n');
    const { ctx } = fakeContext([guestRoute(), sessionRoute, chatRoute(raw, [5, 1, 13])]);
    const answer = await askFplLadCaptain({ fetch: ctx.fetch, guestToken: null, teamId: 28060, event: 14 });
    expect(answer.text).toBe('Salah (LIV)');
    expect(answer.creditsBalance).toBe(7);
  });

  it('throws FplLadOutOfCreditsError on 402 with the balance', async () => {
    const { ctx } = fakeContext([
      guestRoute(),
      sessionRoute,
      on('POST', `${HOST}/api/chat`, () => json({ error: 'out_of_credits', balance: 0 }, 402)),
    ]);
    const err = await askFplLadCaptain({
      fetch: ctx.fetch,
      guestToken: null,
      teamId: 28060,
      event: 14,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FplLadOutOfCreditsError);
    expect((err as FplLadOutOfCreditsError).balance).toBe(0);
  });

  it('creates a new guest once when the stored token is rejected, and returns the new token', async () => {
    const { ctx, requests } = fakeContext([
      on('POST', `${HOST}/api/guest`, (req) =>
        req.headers.get('cookie') === null
          ? json(fplLadGuestBody(), 200, { 'set-cookie': guestCookie(FPL_LAD_NEW_TOKEN) })
          : json(fplLadGuestBody(), 200),
      ),
      on('POST', `${HOST}/api/sessions/create`, (req) =>
        req.headers.get('x-fpl-guest-token') === FPL_LAD_TOKEN
          ? json({ error: 'unauthorized' }, 401)
          : json({ sessionId: FPL_LAD_SESSION_ID }),
      ),
      chatRoute(FPL_LAD_HAPPY_STREAM),
    ]);
    const answer = await askFplLadCaptain({
      fetch: ctx.fetch,
      guestToken: FPL_LAD_TOKEN,
      teamId: 28060,
      event: 14,
    });
    expect(answer.guestToken).toBe(FPL_LAD_NEW_TOKEN);
    expect(answer.text).toBe('Barnes (NEW)');
    expect(requests.map((r) => r.url.pathname)).toEqual([
      '/api/guest',
      '/api/sessions/create',
      '/api/guest',
      '/api/sessions/create',
      '/api/chat',
    ]);
    expect(requests[2]?.headers.get('cookie')).toBeNull();
  });

  it('retries only once when the token is rejected', async () => {
    const { ctx, requests } = fakeContext([
      guestRoute(),
      on('POST', `${HOST}/api/sessions/create`, () => json({ error: 'forbidden' }, 403)),
    ]);
    const err = await askFplLadCaptain({
      fetch: ctx.fetch,
      guestToken: FPL_LAD_TOKEN,
      teamId: 28060,
      event: 14,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FplLadUpstreamError);
    expect((err as FplLadUpstreamError).status).toBe(403);
    expect(requests).toHaveLength(4);
  });

  it('ignores a malformed stored token and creates a guest', async () => {
    const { ctx, requests } = fakeContext([guestRoute(), sessionRoute, chatRoute(FPL_LAD_HAPPY_STREAM)]);
    const answer = await askFplLadCaptain({
      fetch: ctx.fetch,
      guestToken: 'bad; token\r\nx',
      teamId: 28060,
      event: 14,
    });
    expect(answer.guestToken).toBe(FPL_LAD_NEW_TOKEN);
    expect(requests[0]?.headers.get('cookie')).toBeNull();
  });

  it('fails with FplLadUpstreamError on a malformed text event', async () => {
    const raw = stream(['text', '{"chunk":"Barn'], ['text', 'es (NEW)"}'], ['done', '{}']);
    const { ctx } = fakeContext([guestRoute(), sessionRoute, chatRoute(raw)]);
    await expect(
      askFplLadCaptain({ fetch: ctx.fetch, guestToken: null, teamId: 28060, event: 14 }),
    ).rejects.toThrow(/malformed text event/);
  });

  it('fails when the stream ends before done', async () => {
    const raw = stream(['text', '{"chunk":"Barn"}']);
    const { ctx } = fakeContext([guestRoute(), sessionRoute, chatRoute(raw)]);
    await expect(
      askFplLadCaptain({ fetch: ctx.fetch, guestToken: null, teamId: 28060, event: 14 }),
    ).rejects.toThrow(/before the answer was complete/);
  });

  it('fails when the stream has no text, or only an error event', async () => {
    const empty = fakeContext([guestRoute(), sessionRoute, chatRoute(stream(['done', '{}']))]);
    await expect(
      askFplLadCaptain({ fetch: empty.ctx.fetch, guestToken: null, teamId: 28060, event: 14 }),
    ).rejects.toThrow(/no answer text/);

    const errored = fakeContext([
      guestRoute(),
      sessionRoute,
      chatRoute(stream(['error', '{"message":"Model overloaded"}'], ['done', '{}'])),
    ]);
    await expect(
      askFplLadCaptain({ fetch: errored.ctx.fetch, guestToken: null, teamId: 28060, event: 14 }),
    ).rejects.toThrow(/Model overloaded/);
  });

  it('fails when chat does not return an event stream', async () => {
    const { ctx } = fakeContext([
      guestRoute(),
      sessionRoute,
      on('POST', `${HOST}/api/chat`, () => json({ text: 'Barnes (NEW)' })),
    ]);
    await expect(
      askFplLadCaptain({ fetch: ctx.fetch, guestToken: null, teamId: 28060, event: 14 }),
    ).rejects.toBeInstanceOf(FplLadUpstreamError);
  });

  it('keeps the answer when the connection drops after done', async () => {
    const encoder = new TextEncoder();
    const pieces = [
      stream(['text', '{"chunk":"Palmer (CHE)"}'], ['done', '{}']),
      'event: trace\ndata: {"trace":',
    ];
    // Errors on the read after the queued pieces (erroring in `start` would discard the queue).
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const piece = pieces.shift();
        if (piece === undefined) controller.error(new TypeError('terminated'));
        else controller.enqueue(encoder.encode(piece));
      },
    });
    const { ctx } = fakeContext([
      guestRoute(),
      sessionRoute,
      on(
        'POST',
        `${HOST}/api/chat`,
        () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
      ),
    ]);
    const answer = await askFplLadCaptain({ fetch: ctx.fetch, guestToken: null, teamId: 28060, event: 14 });
    expect(answer).toMatchObject({ text: 'Palmer (CHE)', creditsBalance: null });
  });

  it('maps HTTP errors and malformed bodies to FplLadUpstreamError without leaking tokens', async () => {
    const down = fakeContext([
      on('POST', `${HOST}/api/guest`, () => json({ error: `boom ${FPL_LAD_TOKEN}` }, 500)),
    ]);
    const err = await askFplLadCaptain({
      fetch: down.ctx.fetch,
      guestToken: FPL_LAD_TOKEN,
      teamId: 28060,
      event: 14,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FplLadUpstreamError);
    expect((err as FplLadUpstreamError).status).toBe(500);
    expect((err as Error).message).not.toContain(FPL_LAD_TOKEN);

    const rateLimited = fakeContext([
      guestRoute(),
      on('POST', `${HOST}/api/sessions/create`, () => json({}, 429)),
    ]);
    await expect(
      askFplLadCaptain({ fetch: rateLimited.ctx.fetch, guestToken: null, teamId: 28060, event: 14 }),
    ).rejects.toMatchObject({ name: 'FplLadUpstreamError', status: 429 });

    const badSession = fakeContext([
      guestRoute(),
      on('POST', `${HOST}/api/sessions/create`, () => json({ id: 1 })),
    ]);
    await expect(
      askFplLadCaptain({ fetch: badSession.ctx.fetch, guestToken: null, teamId: 28060, event: 14 }),
    ).rejects.toThrow(/session response did not match/);

    const noToken = fakeContext([guestRoute(null)]);
    await expect(
      askFplLadCaptain({ fetch: noToken.ctx.fetch, guestToken: null, teamId: 28060, event: 14 }),
    ).rejects.toThrow(/did not return a guest token/);
  });

  it('maps network failures and aborts to FplLadUpstreamError', async () => {
    const offline = fakeContext([]);
    await expect(
      askFplLadCaptain({ fetch: offline.ctx.fetch, guestToken: null, teamId: 28060, event: 14 }),
    ).rejects.toBeInstanceOf(FplLadUpstreamError);

    const controller = new AbortController();
    controller.abort();
    const aborting: typeof fetch = (_input, init) =>
      Promise.reject(init?.signal?.reason instanceof Error ? init.signal.reason : new Error('aborted'));
    await expect(
      askFplLadCaptain({
        fetch: aborting,
        guestToken: null,
        teamId: 28060,
        event: 14,
        signal: controller.signal,
      }),
    ).rejects.toThrow(/aborted/);
  });
});

describe('SseParser', () => {
  it('drops a huge ignored trace line without buffering it', () => {
    const events: SseEvent[] = [];
    const parser = new SseParser((e) => events.push(e));
    parser.push('event: trace\ndata: {"trace":');
    const big = 'x'.repeat(64 * 1024);
    for (let i = 0; i < 64; i++) parser.push(big); // 4 MB, far over the per-line cap
    parser.push('}\n\nevent: credits\ndata: {"balance":3}\n\n');
    parser.end();
    expect(events).toEqual([{ event: 'credits', data: '{"balance":3}' }]);
  });

  it('rejects an oversized line of an event it reads', () => {
    const parser = new SseParser(() => undefined);
    parser.push('event: text\n');
    expect(() => parser.push(`data: ${'x'.repeat(300 * 1024)}`)).toThrow(FplLadUpstreamError);
  });

  it('handles a CR split from its LF across reads, and lone CR line ends', () => {
    const events: SseEvent[] = [];
    const parser = new SseParser((e) => events.push(e));
    parser.push('event: text\r');
    parser.push('\ndata: a\r');
    parser.push('\r');
    parser.push('event: text\rdata: b\r\r');
    parser.end();
    expect(events).toEqual([
      { event: 'text', data: 'a' },
      { event: 'text', data: 'b' },
    ]);
  });
});

describe('parseCaptainAnswer', () => {
  it.each([
    ['Barnes (NEW)', 'Barnes', 'NEW'],
    ['**Salah (LIV)**', 'Salah', 'LIV'],
    ['Haaland (MCI) 🔥', 'Haaland', 'MCI'],
    ["I'd captain Palmer (CHE)", 'Palmer', 'CHE'],
    ['I’d captain Palmer (CHE).', 'Palmer', 'CHE'],
    ['Salah (LIV) or Haaland (MCI)', 'Salah', 'LIV'],
    ['barnes (new)', 'barnes', 'NEW'],
    ['Barnes - Newcastle', 'Barnes', 'Newcastle'],
    ['Barnes – NEW', 'Barnes', 'NEW'],
    ['Captain: Bruno G. (MUN)', 'Bruno G.', 'MUN'],
    ['van Dijk (LIV)', 'van Dijk', 'LIV'],
    ['Alexander-Arnold (RMA)', 'Alexander-Arnold', 'RMA'],
    ['The best captain for GW14 is Haaland (Man City)', 'Haaland', 'Man City'],
    ['## My pick\n- Mbeumo (MUN) ✅', 'Mbeumo', 'MUN'],
    ['סלאח (ליברפול)', 'סלאח', 'ליברפול'],
    ['הקפטן שלי: הולאנד (מנצ׳סטר סיטי)', 'הולאנד', 'מנצ׳סטר סיטי'],
    ['<pills>a|b</pills>Saka (ARS)', 'Saka', 'ARS'],
    ['For (GW14) go with Isak (LIV)', 'Isak', 'LIV'],
  ])('%s', (input, name, club) => {
    expect(parseCaptainAnswer(input)).toEqual({ name, club });
  });

  it('accepts a bare name without a club', () => {
    expect(parseCaptainAnswer('Haaland')).toEqual({ name: 'Haaland', club: null });
    expect(parseCaptainAnswer('**Erling Haaland**.')).toEqual({ name: 'Erling Haaland', club: null });
  });

  it.each([
    [''],
    ['   '],
    ["Sorry, I can't help with that right now."],
    ['Salah or Haaland'],
    ['🔥🔥🔥'],
    ['(LIV)'],
    ['I would need more information about your squad before answering that question.'],
  ])('returns null for %j', (input) => {
    expect(parseCaptainAnswer(input)).toBeNull();
  });
});
