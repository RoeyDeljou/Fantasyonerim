import { describe, expect, it } from 'vitest';
import {
  RLM,
  broadcastCopy,
  captainReturnCopy,
  commentCopy,
  communityCaptainNoVotesCopy,
  communityCaptainTieCopy,
  dbUsageCopy,
  deadlineCopy,
  fplLadCaptainFailedCopy,
  fplLadCaptainPickedCopy,
  gameweekLeagueCopy,
  gameweekSummaryCopy,
  liveFirstPlaceCopy,
  liveJumpCopy,
  newsCopy,
  rtl,
  testPushCopy,
  type PushText,
} from './copy.js';
import type { Locale, NewsSource } from '@fant/shared';

const SOURCES: NewsSource[] = [
  'podcast',
  'instagram_post',
  'instagram_story',
  'x_post',
  'admin_update',
  'youtube_short',
  'youtube_video',
];

function everyCopy(locale: Locale): PushText[] {
  // Content in Hebrew with English inside, as the creators write it.
  const item = { title: 'פרק 12 - Salah או Haaland?', text: 'מי הקפטן של GW14? Salah או Haaland' };
  return [
    ...SOURCES.flatMap((s) => [newsCopy(locale, s, [item]), newsCopy(locale, s, [item, item])]),
    broadcastCopy(locale, 'גול!', 'Haaland כבש 1-0'),
    broadcastCopy(locale, null, 'Haaland כבש 1-0'),
    testPushCopy(locale),
    deadlineCopy(locale, 14, 120),
    gameweekSummaryCopy(locale, 14, 67, 123456),
    commentCopy(locale, 'Dana', 'קבוצה יפה'),
    gameweekLeagueCopy(
      locale,
      [{ kind: 'top_scorer', points: 90 }, { kind: 'top3' }],
      gameweekSummaryCopy(locale, 14, 90, null),
    ),
    gameweekLeagueCopy(locale, [], null),
    captainReturnCopy(locale, 'goal', 'Haaland', 14, 12),
    captainReturnCopy(locale, 'assist', 'B.Fernandes', 14, 6),
    liveFirstPlaceCopy(locale, 14, 55),
    liveJumpCopy(locale, 5, 3, 14, 55),
    communityCaptainTieCopy(locale, 14, ['Haaland', 'Salah']),
    communityCaptainNoVotesCopy(locale, 14),
    fplLadCaptainPickedCopy(locale, 14),
    fplLadCaptainFailedCopy(locale, 14),
    dbUsageCopy(locale, 72.4),
  ];
}

describe('push copy direction', () => {
  it('every Hebrew title and body line starts with exactly one RLM (U+200F)', () => {
    for (const text of everyCopy('he')) {
      for (const field of [text.title, text.body]) {
        for (const line of field.split('\n').filter((l) => l !== '')) {
          expect(line.startsWith(RLM), JSON.stringify(line)).toBe(true);
          expect(line.startsWith(RLM + RLM), JSON.stringify(line)).toBe(false);
        }
      }
    }
  });

  it('English copy carries no RLM; content lines with no Hebrew keep their own direction', () => {
    expect(commentCopy('he', 'Dana', 'Nice team').body).toBe('Nice team');
    expect(newsCopy('he', 'podcast', [{ title: 'Episode 12', text: 'Salah or Haaland?' }])).toEqual({
      title: `${RLM}🎙️ פרק חדש: Episode 12`,
      body: 'Salah or Haaland?',
    });
    for (const text of everyCopy('en')) expect(`${text.title}${text.body}`).not.toContain(RLM);
  });

  it('the Alfie-picked copy is exact', () => {
    expect(fplLadCaptainPickedCopy('he', 14).title).toBe(`${RLM}אלפי בחר את הקפטן למחזור 14 !`);
    expect(fplLadCaptainPickedCopy('en', 14).title).toBe('Alfie picked his GW14 captain!');
  });

  it('rtl never doubles the mark and marks only lines with Hebrew (admin push text)', () => {
    expect(rtl(rtl('שלום'))).toBe(`${RLM}שלום`);
    expect(rtl('')).toBe('');
    expect(rtl('Goal!')).toBe('Goal!');
    expect(rtl('Haaland כבש\n2-0\nשוב')).toBe(`${RLM}Haaland כבש\n2-0\n${RLM}שוב`);
  });
});
