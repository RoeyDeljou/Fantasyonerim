import type { Locale, NewsSource } from '@fant/shared';

/**
 * Every server-sent notification string, Hebrew (default) + English. The web app's i18n dictionaries
 * cover the UI; push text is rendered by the OS, so it is localized here per recipient (User.locale).
 */

export interface PushText {
  title: string;
  body: string;
}

/**
 * U+200F RIGHT-TO-LEFT MARK. Every Hebrew notification line starts with it so the OS (iOS / Android / desktop)
 * lays the whole line out right-to-left even when it opens with, or contains, English words, numbers or names
 * ("Alfie", "GW", "FPL", a player) — those English fragments then read left-to-right inside the RTL line.
 */
export const RLM = '\u200F';

const HEBREW = /\p{Script=Hebrew}/u;

/**
 * Prefixes RLM to every line that contains Hebrew (each line is its own bidi paragraph); never doubles it. Lines
 * with no Hebrew at all (an English comment or podcast title quoted in the body) keep their natural direction.
 */
export function rtl(text: string): string {
  return text
    .split('\n')
    .map((line) => (!HEBREW.test(line) || line.startsWith(RLM) ? line : `${RLM}${line}`))
    .join('\n');
}

/** The copy as sent: Hebrew lines RTL-marked, English untouched. */
export function directed(locale: Locale, text: PushText): PushText {
  return locale === 'he' ? { title: rtl(text.title), body: rtl(text.body) } : text;
}

/** Wraps a copy builder so its Hebrew output is RTL-marked. */
function rtlCopy<A extends unknown[]>(
  build: (locale: Locale, ...args: A) => PushText,
): (locale: Locale, ...args: A) => PushText {
  return (locale, ...args) => directed(locale, build(locale, ...args));
}

const BRAND: Record<Locale, string> = { he: 'פנטזיונרים', en: 'Fantasyonerim' };

export function snippet(text: string | null, max = 140): string {
  if (text === null) return '';
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

export interface NewsCopyItem {
  title: string | null;
  text: string | null;
}

/** One notification for one or several new items from the same source. */
function newsCopyText(locale: Locale, source: NewsSource, items: readonly NewsCopyItem[]): PushText {
  const first = items[0] ?? { title: null, text: null };
  const n = items.length;
  const he = locale === 'he';
  if (n > 1) {
    const title = he
      ? {
          podcast: `🎙️ ${n} פרקים חדשים`,
          instagram_post: `📸 ${n} פוסטים חדשים באינסטגרם`,
          instagram_story: `${n} סטוריז חדשים מ${BRAND.he}`,
          x_post: `${n} פוסטים חדשים ב-X`,
          admin_update: `${n} עדכונים חדשים מ${BRAND.he}`,
          youtube_short: `▶️ ${n} שורטס חדשים ביוטיוב`,
          youtube_video: `▶️ ${n} סרטונים חדשים ביוטיוב`,
        }[source]
      : {
          podcast: `🎙️ ${n} new episodes`,
          instagram_post: `📸 ${n} new Instagram posts`,
          instagram_story: `${n} new stories from ${BRAND.en}`,
          x_post: `${n} new posts on X`,
          admin_update: `${n} new updates from ${BRAND.en}`,
          youtube_short: `▶️ ${n} new Shorts on YouTube`,
          youtube_video: `▶️ ${n} new videos on YouTube`,
        }[source];
    const body = snippet(first.title ?? first.text) || (he ? 'פתחו את הפיד' : 'Open the feed');
    return { title, body };
  }
  switch (source) {
    case 'podcast':
      return {
        title: he ? `🎙️ פרק חדש: ${first.title ?? ''}`.trim() : `🎙️ New episode: ${first.title ?? ''}`.trim(),
        body: snippet(first.text) || (he ? 'האזינו עכשיו' : 'Listen now'),
      };
    case 'instagram_post':
      return {
        title: he ? '📸 פוסט חדש באינסטגרם' : '📸 New Instagram post',
        body: snippet(first.text) || BRAND[locale],
      };
    case 'instagram_story':
      return {
        title: he ? 'סטורי חדש' : 'New story',
        body: he ? `${BRAND.he} העלו סטורי חדש` : `${BRAND.en} posted a new story`,
      };
    case 'x_post':
      return { title: he ? 'פוסט חדש ב-X' : 'New post on X', body: snippet(first.text) || BRAND[locale] };
    case 'youtube_short':
      return {
        title: he ? '▶️ שורט חדש ביוטיוב' : '▶️ New Short on YouTube',
        body: snippet(first.title ?? first.text) || BRAND[locale],
      };
    case 'youtube_video':
      return {
        title: he ? '▶️ סרטון חדש ביוטיוב' : '▶️ New on YouTube',
        body: snippet(first.title ?? first.text) || BRAND[locale],
      };
    case 'admin_update':
      return {
        title: first.title ?? (he ? `עדכון מ${BRAND.he}` : `Update from ${BRAND.en}`),
        body: snippet(first.text),
      };
  }
}
export const newsCopy = rtlCopy(newsCopyText);

/** Max characters of a live broadcast shown in the notification body. */
export const BROADCAST_SNIPPET_CHARS = 180;

/** Admin live update (e.g. a goal alert): the headline (or the brand) + the start of the message. */
function broadcastCopyText(locale: Locale, title: string | null, text: string): PushText {
  return { title: title ?? BRAND[locale], body: snippet(text, BROADCAST_SNIPPET_CHARS) };
}
export const broadcastCopy = rtlCopy(broadcastCopyText);

/** POST /v1/push/test: the "it works" notification. */
function testPushCopyText(locale: Locale): PushText {
  return locale === 'he'
    ? { title: '🔔 התראת בדיקה', body: 'אם אתם רואים את זה — ההתראות עובדות 🎉' }
    : { title: '🔔 Test notification', body: 'If you can see this, notifications work 🎉' };
}
export const testPushCopy = rtlCopy(testPushCopyText);

/** "שעתיים" / "2 hours", "יום" / "1 day", "30 דקות" / "30 minutes". */
export function formatOffset(locale: Locale, minutes: number): string {
  if (locale === 'he') {
    if (minutes % 1440 === 0) {
      const d = minutes / 1440;
      return d === 1 ? 'יום' : d === 2 ? 'יומיים' : `${d} ימים`;
    }
    if (minutes % 60 === 0) {
      const h = minutes / 60;
      return h === 1 ? 'שעה' : h === 2 ? 'שעתיים' : `${h} שעות`;
    }
    return minutes === 1 ? 'דקה' : `${minutes} דקות`;
  }
  const unit = (value: number, word: string) => `${value} ${word}${value === 1 ? '' : 's'}`;
  if (minutes % 1440 === 0) return unit(minutes / 1440, 'day');
  if (minutes % 60 === 0) return unit(minutes / 60, 'hour');
  return unit(minutes, 'minute');
}

function deadlineCopyText(locale: Locale, gameweek: number, offsetMinutes: number): PushText {
  const left = formatOffset(locale, offsetMinutes);
  return locale === 'he'
    ? { title: `⏰ הדדליין של מחזור ${gameweek} בעוד ${left}!`, body: 'זה הזמן לחילופים ולבחירת קפטן.' }
    : {
        title: `⏰ Gameweek ${gameweek} deadline in ${left}!`,
        body: 'Time to make your transfers and pick a captain.',
      };
}
export const deadlineCopy = rtlCopy(deadlineCopyText);

const fmt = (n: number) => n.toLocaleString('en-US');

function gameweekSummaryCopyText(
  locale: Locale,
  gameweek: number,
  points: number,
  overallRank: number | null,
): PushText {
  if (locale === 'he') {
    const rank = overallRank === null ? '' : ` · דירוג ${fmt(overallRank)}`;
    return { title: `מחזור ${gameweek} הסתיים: ${points} נק'${rank}`, body: 'לחצו לפרטי הקבוצה שלכם' };
  }
  const rank = overallRank === null ? '' : ` · rank ${fmt(overallRank)}`;
  return { title: `Gameweek ${gameweek} is over: ${points} pts${rank}`, body: 'Tap to see your team' };
}
export const gameweekSummaryCopy = rtlCopy(gameweekSummaryCopyText);

/** Max characters of the comment shown in the notification body. */
export const COMMENT_SNIPPET_CHARS = 60;

/** "💬 <name> commented on your post" + the start of the comment. */
function commentCopyText(locale: Locale, commenterName: string, text: string): PushText {
  return {
    title:
      locale === 'he' ? `💬 ${commenterName} הגיב/ה לפוסט שלך` : `💬 ${commenterName} commented on your post`,
    body: snippet(text, COMMENT_SNIPPET_CHARS),
  };
}
export const commentCopy = rtlCopy(commentCopyText);

// ---------- league moments (after a GW) ----------

/** What a manager achieved in the podcast's league this GW, in priority order (never anything negative). */
export type LeagueHighlight =
  | { kind: 'top_scorer'; points: number }
  | { kind: 'first'; still: boolean }
  | { kind: 'climbed'; places: number; rank: number }
  | { kind: 'top3' }
  | { kind: 'top10' };

export function leagueHighlightText(locale: Locale, h: LeagueHighlight): string {
  const he = locale === 'he';
  switch (h.kind) {
    case 'top_scorer':
      return he
        ? `👑 מלך המחזור בליגה! ${h.points} נק׳`
        : `👑 Top scorer in the league this GW! ${h.points} pts`;
    case 'first':
      if (h.still) return he ? '🥇 עדיין במקום הראשון בליגה' : '🥇 Still top of the league';
      return he ? '🥇 עלית למקום הראשון בליגה!' : "🥇 You're top of the league!";
    case 'climbed':
      return he
        ? `🔥 עלית ${h.places} מקומות בליגה — עכשיו במקום ${fmt(h.rank)}`
        : `🔥 Up ${h.places} places in the league — now ${fmt(h.rank)}`;
    case 'top3':
      return he ? '🏅 נכנסת לשלושת הראשונים בליגה!' : "🏅 You're into the league's top 3!";
    case 'top10':
      return he ? '📈 נכנסת לעשירייה הראשונה בליגה!' : "📈 You're into the league's top 10!";
  }
}

/**
 * The end-of-GW push with league highlights: the top highlight is the title; the body has the second
 * highlight and (when the user wants FPL summaries) the GW points / overall rank line.
 */
function gameweekLeagueCopyText(
  locale: Locale,
  highlights: readonly LeagueHighlight[],
  summary: PushText | null,
): PushText {
  const [first, second] = highlights;
  if (first === undefined) return summary ?? { title: BRAND[locale], body: '' };
  const lines = [
    ...(second === undefined ? [] : [leagueHighlightText(locale, second)]),
    ...(summary === null ? [] : [summary.title]),
  ];
  if (lines.length === 0) lines.push(locale === 'he' ? 'לחצו לטבלת הליגה' : 'Tap to see the league table');
  return { title: leagueHighlightText(locale, first), body: lines.join('\n') };
}
export const gameweekLeagueCopy = rtlCopy(gameweekLeagueCopyText);

// ---------- live big moments (during a GW) ----------

function captainReturnCopyText(
  locale: Locale,
  event: 'goal' | 'assist',
  player: string,
  gameweek: number,
  captainPoints: number,
): PushText {
  if (locale === 'he') {
    return {
      title: event === 'goal' ? `⚽ הקפטן שלך ${player} כבש!` : `🅰️ הקפטן שלך ${player} בישל!`,
      body: `מחזור ${gameweek} · ${captainPoints} נק׳ לקפטן עד עכשיו`,
    };
  }
  return {
    title:
      event === 'goal' ? `⚽ Your captain ${player} scored!` : `🅰️ Your captain ${player} got an assist!`,
    body: `Gameweek ${gameweek} · ${captainPoints} captain pts so far`,
  };
}
export const captainReturnCopy = rtlCopy(captainReturnCopyText);

function liveFirstPlaceCopyText(locale: Locale, gameweek: number, livePoints: number): PushText {
  return locale === 'he'
    ? { title: '🥇 עלית למקום הראשון בטבלה החיה!', body: `מחזור ${gameweek} · ${livePoints} נק׳ עד עכשיו` }
    : { title: "🥇 You're top of the live table!", body: `Gameweek ${gameweek} · ${livePoints} pts so far` };
}
export const liveFirstPlaceCopy = rtlCopy(liveFirstPlaceCopyText);

function liveJumpCopyText(
  locale: Locale,
  places: number,
  rank: number,
  gameweek: number,
  livePoints: number,
): PushText {
  return locale === 'he'
    ? {
        title: `🚀 קפצת ${places} מקומות בטבלה החיה — עכשיו במקום ${fmt(rank)}`,
        body: `מחזור ${gameweek} · ${livePoints} נק׳ עד עכשיו`,
      }
    : {
        title: `🚀 Up ${places} places in the live table — now ${fmt(rank)}`,
        body: `Gameweek ${gameweek} · ${livePoints} pts so far`,
      };
}
export const liveJumpCopy = rtlCopy(liveJumpCopyText);

// ---------- community captain vote (admins) ----------

/** Max tied players named in the admin notification. */
export const TIED_NAMES_SHOWN = 4;

/** Admins: the vote for GW `gameweek` ended in a tie — pick the tie-breaker. */
function communityCaptainTieCopyText(locale: Locale, gameweek: number, names: readonly string[]): PushText {
  const shown = names.slice(0, TIED_NAMES_SHOWN);
  const more = names.length - shown.length;
  const list = shown.join(', ') + (more > 0 ? (locale === 'he' ? ` ועוד ${more}` : ` +${more} more`) : '');
  return locale === 'he'
    ? { title: `🗳️ תיקו בהצבעה על קפטן הקהילה (מחזור ${gameweek})`, body: `${list}. בחרו מי הקפטן.` }
    : { title: `🗳️ Community Captain vote tied (GW${gameweek})`, body: `${list}. Pick the tie-breaker.` };
}
export const communityCaptainTieCopy = rtlCopy(communityCaptainTieCopyText);

/** Admins: nobody voted for GW `gameweek` — pick the community captain by hand. */
function communityCaptainNoVotesCopyText(locale: Locale, gameweek: number): PushText {
  return locale === 'he'
    ? { title: `🗳️ אף אחד לא הצביע על קפטן הקהילה (מחזור ${gameweek})`, body: 'בחרו את קפטן הקהילה ידנית.' }
    : {
        title: `🗳️ Nobody voted for the Community Captain (GW${gameweek})`,
        body: 'Pick the community captain by hand.',
      };
}
export const communityCaptainNoVotesCopy = rtlCopy(communityCaptainNoVotesCopyText);

// ---------- FPL Lad auto captain ----------

/** Everyone: FPL Lad's Alfie picked the FPL Lad captain of the captain battle for GW `gameweek`. */
function fplLadCaptainPickedCopyText(locale: Locale, gameweek: number): PushText {
  return locale === 'he'
    ? {
        title: `אלפי בחר את הקפטן למחזור ${gameweek} !`,
        body: 'לחצו כדי לראות את הבחירה שלו בקרב הקפטנים החי',
      }
    : {
        title: `Alfie picked his GW${gameweek} captain!`,
        body: 'Tap to see his pick in the Live Captain Battle',
      };
}
export const fplLadCaptainPickedCopy = rtlCopy(fplLadCaptainPickedCopyText);

/** Admins: no usable answer from Alfie by 10 minutes before the deadline — they can ask again ("ask now"). */
function fplLadCaptainFailedCopyText(locale: Locale, gameweek: number): PushText {
  return locale === 'he'
    ? {
        title: `⚠️ הקפטן של FPL Lad לא נבחר (מחזור ${gameweek})`,
        body: 'לא הצלחנו לקבל קפטן מאלפי. אפשר לשאול אותו שוב מכרטיס הקפטן של FPL Lad בניהול.',
      }
    : {
        title: `⚠️ FPL Lad captain not picked (GW${gameweek})`,
        body: "Couldn't get a captain from Alfie. You can ask him again from the FPL Lad captain card in Admin.",
      };
}
export const fplLadCaptainFailedCopy = rtlCopy(fplLadCaptainFailedCopyText);

// ---------- database usage (admins) ----------

/** Admins: the month's projected Neon compute is heading for `percent` % of the free plan's monthly allowance. */
function dbUsageCopyText(locale: Locale, percent: number): PushText {
  const p = Math.round(percent);
  return locale === 'he'
    ? {
        title: `צריכת מסד הנתונים בדרך ל-${p}% מהמכסה החודשית`,
        body: 'פרטים במסוף הניהול (שימוש במסד הנתונים).',
      }
    : {
        title: `Database usage is heading for ${p}% of the monthly allowance`,
        body: 'Details in the admin console (database usage).',
      };
}
export const dbUsageCopy = rtlCopy(dbUsageCopyText);
