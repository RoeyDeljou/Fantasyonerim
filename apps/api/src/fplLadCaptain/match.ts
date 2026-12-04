import type { Bootstrap, Player, PlTeam } from '@fant/shared';

/**
 * Matches FPL Lad's answer (`{ name, club }` from parseCaptainAnswer) to exactly one bootstrap player.
 *
 * Names are compared normalised (lowercase, accents / diacritics stripped, punctuation → spaces). The club, when
 * given and recognised (team short name, name or a common alias), restricts the candidates; an unrecognised club is
 * ignored rather than failing the match. Stages are tried in order and the first stage with any candidate decides:
 * one candidate = matched, several = ambiguous (never guessed).
 *  1. FPL web name ("Barnes", "B.Fernandes")
 *  2. first + second name ("Harvey Barnes")
 *  3. second name ("Barnes")
 *  4. the web name without its initial / the last word of the second name ("Fernandes")
 *  5. first name + (last word of the second name | web name with or without its initial): "Bruno Fernandes"
 *     (second name "Borges Fernandes", web "B.Fernandes"), "Gabriel Martinelli" (web "Martinelli")
 *  6. first name + a word of the second name equal to the answer's last word: "Matheus Carneiro"
 * Stages 5–6 need the answer to start with the player's first name (or its first word: "Pape Sarr").
 */

/** Letters NFD doesn't decompose. */
const FOLD: Record<string, string> = {
  ø: 'o',
  æ: 'ae',
  œ: 'oe',
  ß: 'ss',
  ł: 'l',
  đ: 'd',
  ð: 'd',
  þ: 'th',
  ı: 'i',
};

export function normalizeName(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/[øæœßłđðþı]/g, (c) => FOLD[c] ?? c)
    .replace(/['’‘`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Common ways to name a club that are neither its FPL short name nor its FPL name (normalised → short name). */
const CLUB_ALIASES: Record<string, string> = {
  spurs: 'TOT',
  tottenham: 'TOT',
  'tottenham hotspur': 'TOT',
  'man city': 'MCI',
  'manchester city': 'MCI',
  city: 'MCI',
  'man united': 'MUN',
  'man utd': 'MUN',
  'manchester united': 'MUN',
  united: 'MUN',
  forest: 'NFO',
  'nottingham forest': 'NFO',
  'notts forest': 'NFO',
  'nottm forest': 'NFO',
  nottingham: 'NFO',
  wolves: 'WOL',
  wolverhampton: 'WOL',
  'west ham': 'WHU',
  newcastle: 'NEW',
  'newcastle united': 'NEW',
  villa: 'AVL',
  'aston villa': 'AVL',
  palace: 'CRY',
  'crystal palace': 'CRY',
  brighton: 'BHA',
  bournemouth: 'BOU',
  leeds: 'LEE',
  sunderland: 'SUN',
};

/** The team a club string names; null = not recognised (the club filter is then skipped). */
export function teamOfClub(teams: readonly PlTeam[], club: string): PlTeam | null {
  const key = normalizeName(club);
  if (key === '') return null;
  const byShort = teams.find((t) => normalizeName(t.shortName) === key);
  if (byShort) return byShort;
  const byName = teams.find((t) => normalizeName(t.name) === key);
  if (byName) return byName;
  const alias = CLUB_ALIASES[key];
  return alias === undefined ? null : (teams.find((t) => t.shortName.toUpperCase() === alias) ?? null);
}

export type MatchResult =
  { ok: true; player: Player } | { ok: false; reason: 'no_match' | 'ambiguous'; candidates: Player[] };

export function matchCaptain(
  bootstrap: Pick<Bootstrap, 'players' | 'teams'>,
  answer: { name: string; club: string | null },
): MatchResult {
  const name = normalizeName(answer.name);
  if (name === '') return { ok: false, reason: 'no_match', candidates: [] };
  const team = answer.club === null ? null : teamOfClub(bootstrap.teams, answer.club);
  const pool = team === null ? bootstrap.players : bootstrap.players.filter((p) => p.teamId === team.id);
  const lastWord = (s: string) => s.split(' ').pop() ?? '';
  const stages: ((p: Player) => boolean)[] = [
    (p) => normalizeName(p.webName) === name,
    (p) => normalizeName(`${p.firstName} ${p.secondName}`) === name,
    (p) => normalizeName(p.secondName) === name,
    (p) => {
      // "B.Fernandes" → "b fernandes" → "fernandes"; "Borges Fernandes" → "fernandes".
      const web = normalizeName(p.webName).replace(/^\p{L} /u, '');
      return web === name || lastWord(normalizeName(p.secondName)) === name;
    },
    (p) => {
      const rest = afterFirstName(p, name);
      if (rest === null) return false;
      const web = normalizeName(p.webName);
      return (
        rest === lastWord(normalizeName(p.secondName)) || rest === web || rest === web.replace(/^\p{L} /u, '')
      );
    },
    (p) => {
      const rest = afterFirstName(p, name);
      return rest !== null && normalizeName(p.secondName).split(' ').includes(lastWord(rest));
    },
  ];
  for (const stage of stages) {
    const candidates = pool.filter(stage);
    if (candidates.length === 1 && candidates[0] !== undefined) return { ok: true, player: candidates[0] };
    if (candidates.length > 1) return { ok: false, reason: 'ambiguous', candidates };
  }
  return { ok: false, reason: 'no_match', candidates: [] };
}

/** The answer with the player's first name (or its first word) removed from the front; null if it doesn't start so. */
function afterFirstName(p: Player, name: string): string | null {
  const first = normalizeName(p.firstName);
  if (first === '') return null;
  for (const prefix of new Set([first, first.split(' ')[0] ?? first])) {
    if (name.startsWith(`${prefix} `)) {
      const rest = name.slice(prefix.length + 1).trim();
      if (rest !== '') return rest;
    }
  }
  return null;
}
