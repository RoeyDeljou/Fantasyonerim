import type { IntegrationId } from '@fant/shared';
import { cleanupJob, deadlineRemindersJob, gameweekSummaryJob } from './fpl.js';
import { dbBackupJob } from './backup.js';
import { communityCaptainJob } from './communityCaptain.js';
import { fplLadCaptainJob } from './fplLadCaptain.js';
import { liveAlertsJob } from './liveAlerts.js';
import { podcastJob } from './podcast.js';
import { gameweekRoundupJob } from './roundup.js';
import { instagramPostsJob, instagramStoriesJob, xJob } from './social.js';
import type { Job, JobName } from './types.js';
import { imageVariantsJob } from './imageVariants.js';
import { youtubeJob } from './youtube.js';

/** The job registry (run in this order by a tick). */
export const JOBS: readonly Job[] = [
  podcastJob,
  // Right after podcast: episodes (and their YouTube links) are fresh when uploads are matched against them.
  youtubeJob,
  instagramStoriesJob,
  instagramPostsJob,
  xJob,
  deadlineRemindersJob,
  gameweekSummaryJob,
  // After the summary push: builds (and back-fills) the stored Gameweek Roundups, a bounded batch per run.
  gameweekRoundupJob,
  // Tallies the Community Captain vote once a deadline has passed (and pushes the admins on a tie).
  communityCaptainJob,
  // FPL Lad's captain 2 h before each deadline (asks Alfie, sets the battle's FPL Lad row, pushes everyone).
  fplLadCaptainJob,
  liveAlertsJob,
  cleanupJob,
  // Last: smaller image copies for existing media, a few per run, outside matches and quiet hours.
  imageVariantsJob,
  // Very last: the daily encrypted backup rides on the database bursts of the jobs above (jobs/backup.ts).
  dbBackupJob,
];

/** Which jobs "sync now" runs for an integration. */
export const SYNC_JOBS: Readonly<Record<IntegrationId, readonly JobName[]>> = {
  podcast_rss: ['podcast'],
  apple: ['podcast'],
  spotify: ['podcast'],
  instagram: ['instagram_posts', 'instagram_stories'],
  x: ['x'],
  // The YouTube link on episodes comes from the podcast job's resolver.
  youtube: ['podcast', 'youtube'],
};
