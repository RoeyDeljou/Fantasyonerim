'use client';

import { lazyWhenOpen } from '@/components/lazy';

/** The share picture + sheet (canvas, QR code): a chunk of its own, fetched when an admin card opens the sheet. */
export const ShareCaptainsSheet = lazyWhenOpen(
  () => import('./ShareCaptains').then((m) => m.ShareCaptainsSheet),
  (p) => p.open,
);

/** "Who picked this captain" (admin vote card): its own chunk, fetched on the first tally-row tap. */
export const CaptainVotersSheet = lazyWhenOpen(
  () => import('./CaptainVotersSheet').then((m) => m.CaptainVotersSheet),
  (p) => p.open,
);
