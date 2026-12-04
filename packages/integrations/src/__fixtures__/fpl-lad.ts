/**
 * FPL Lad payloads, shaped after the live responses recorded Dec 2026 (tokens/ids replaced with fakes).
 * The session is created with `{fpl_team_id: null, manager_name: null}` (captain pick out of ALL players);
 * the recorded answer "Barnes (NEW)" came from such a team-less session.
 */

export const FPL_LAD_TOKEN = '11111111-2222-4333-8444-555555555555';
export const FPL_LAD_NEW_TOKEN = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
export const FPL_LAD_SESSION_ID = '9b0f3c1e-6a2d-4f5b-9c8e-1d2e3f4a5b6c';

export function fplLadGuestBody(balance = 30) {
  return {
    ok: true,
    fpl_team_id: 28060,
    credits: {
      enabled: true,
      balance,
      onboarding: 30,
      per_gw: 20,
      message_cost: 1,
      gw: 14,
      gw_deadline: '2026-12-05T11:00:00Z',
    },
  };
}

export function guestCookie(token: string): string {
  return `fpl_guest_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`;
}

/** A large `trace` payload (the real one is tens of KB of tool-call JSON). */
export const FPL_LAD_TRACE = JSON.stringify({
  trace: {
    turns: Array.from({ length: 400 }, (_, i) => ({
      tool_calls: [{ tool_name: `tool_${i}`, output_preview: 'x'.repeat(200) }],
    })),
  },
});

/** The recorded happy-path stream: tool_start, text chunks, done, trace, credits. */
export const FPL_LAD_HAPPY_STREAM = [
  ': keep-alive',
  '',
  'event: tool_start',
  'data: {"toolName":"get_fixtures","label":"Checking fixtures"}',
  '',
  'event: text',
  'data: {"chunk":"Barnes ("}',
  '',
  'event: text',
  'data: {"chunk":"NEW)"}',
  '',
  'event: done',
  'data: {"usage":{"input_tokens":5123,"output_tokens":6}}',
  '',
  'event: trace',
  `data: ${FPL_LAD_TRACE}`,
  '',
  'event: credits',
  'data: {"balance":29}',
  '',
  '',
].join('\n');

/** Splits a string into pieces of the given sizes (cycled) to simulate chunked network reads. */
export function splitEvery(text: string, sizes: number[]): string[] {
  const out: string[] = [];
  let i = 0;
  let k = 0;
  while (i < text.length) {
    const n = sizes[k % sizes.length] ?? 7;
    out.push(text.slice(i, i + n));
    i += n;
    k++;
  }
  return out;
}

export function sseResponse(pieces: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(encoder.encode(piece));
      controller.close();
    },
  });
  return new Response(stream, { status, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
}
