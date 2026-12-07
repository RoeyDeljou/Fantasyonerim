'use client';

import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client';
import { useIsRestoring, useQueryClient } from '@tanstack/react-query';
import { I18nProvider, useT } from '@/i18n';
import { ThemeProvider } from '@/lib/theme';
import { SessionProvider, useSession } from '@/lib/session';
import { resyncPush, shareWithWorker } from '@/lib/push';
import { onResume } from '@/lib/resume';
import { makeQueryClient, qk, useMe, useVersions } from '@/lib/queries';
import { feedOf, wireVersions } from '@/lib/versions';
import { usePathname } from 'next/navigation';
import { lazyWhenOpen } from '@/components/lazy';
import { scheduleMeRevalidation } from '@/lib/meRevalidate';
import { isPersistedKey, persistOptions, seedLastGood, wireLastGood, wirePersistFlush } from '@/lib/persist';
import { isDbDown } from '@/lib/api';
import { errorMessage } from '@/components/ui';
import { wireWarmUp } from '@/lib/warmup';
import { registerServiceWorker, wireInstallPrompt } from '@/lib/pwa';
import { onHidden, wireQueryFocus } from '@/lib/resume';
import { startUpdateWatcher, wireChunkErrorRecovery } from '@/lib/updates';
import { clearFlash, flash, useFlashMessage } from '@/lib/flash';
import { Toast } from '@/components/ui';
import { UpdateToast } from '@/components/UpdateToast';
import { SyncStatus } from '@/components/SyncStatus';
import { releaseBootSplash } from './splashTiming';

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(makeQueryClient);

  useEffect(() => {
    const offWarmUp = wireWarmUp(); // start waking a sleeping API now (and on every resume)
    wireQueryFocus(); // resume → refetch stale data (also in the native shell)
    wireChunkErrorRecovery(); // web only, like the two below
    wireInstallPrompt();
    registerServiceWorker();
    startUpdateWatcher();
    const offFlush = wirePersistFlush(queryClient, onHidden); // the device copy is current when the app goes away
    const offLastGood = wireLastGood(queryClient);
    const offVersions = wireVersions(queryClient); // download a feed only when its version moved
    return () => {
      offVersions();
      offWarmUp();
      offFlush();
      offLastGood();
    };
  }, [queryClient]);

  return (
    // The last good copy of the read screens comes back from the device instantly (lib/persist.ts), then
    // revalidates in the background.
    <PersistQueryClientProvider
      client={queryClient}
      persistOptions={persistOptions}
      // Restored data is shown at once but never trusted as fresh: everything that came from the device is
      // revalidated (on mount for inactive queries), whatever its staleTime says. Except the version-gated feeds
      // (lib/versions.ts): GET /v1/versions decides which of them changed, so an unchanged app downloads nothing.
      onSuccess={() => {
        seedLastGood(queryClient); // a deploy emptied the cache: the last good `me` / config (DB outage safety)
        // `me` is the exception: revalidated off the critical path (lib/meRevalidate.ts).
        void queryClient.invalidateQueries({
          predicate: (q) =>
            isPersistedKey(q.queryKey) &&
            feedOf(q.queryKey) === null &&
            q.queryKey[0] !== 'feed-seen' &&
            !(q.queryKey.length === 1 && q.queryKey[0] === 'me'),
        });
        if (queryClient.getQueryData(qk.me) !== undefined) scheduleMeRevalidation(queryClient);
      }}
    >
      <I18nProvider>
        <ThemeProvider>
          <SessionProvider>
            <VersionsCheck />
            <PushSync />
            <EmailPromptGate />
            {children}
            <FlashToast />
            <OutageWrites />
            <UpdateToast />
            <SyncStatus />
            <BootSplashRelease />
          </SessionProvider>
        </ThemeProvider>
      </I18nProvider>
    </PersistQueryClientProvider>
  );
}

/**
 * The launch splash (app/bootSplash.ts; timing: app/splashTiming.ts) goes once the app is hydrated, the first
 * screen's data has settled and it has been up SPLASH_MIN_MS — or at SPLASH_MAX_MS. Mounted after the screen so
 * its effects run last; it never delays rendering or fetching, it only decides when `data-booted` is set. Once set (any later remount, a back/forward
 * cache restore of a booted page), nothing happens again; a restore during the splash hides it at once.
 */
function BootSplashRelease() {
  const qc = useQueryClient();
  const restoring = useIsRestoring();
  const busy = useRef(restoring);
  busy.current = restoring;
  const update = useRef<() => void>(undefined);

  useEffect(() => {
    const root = document.documentElement;
    if (update.current || root.hasAttribute('data-booted')) return;
    const u = releaseBootSplash({
      now: () => performance.now(),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      isBusy: () => busy.current || qc.isFetching() > 0,
      onRestore: (fn) => addEventListener('pageshow', (e) => e.persisted && fn()),
      hide: () => {
        root.dataset.booted = '';
      },
    });
    update.current = u;
    qc.getQueryCache().subscribe(u); // the root never unmounts; `u` is a no-op once the splash is gone
  }, [qc]);

  useEffect(() => update.current?.(), [restoring]);
  return null;
}

/** One GET /v1/versions on app open and every resume (lib/versions.ts); the feed screens add their poll cadence. */
function VersionsCheck() {
  useVersions();
  return null;
}

/**
 * Keeps this device's push subscription alive (see `ensurePushSubscription`): on start and on every resume while
 * signed in. Signing out tells the service worker to forget the token.
 */
function PushSync() {
  const { status } = useSession();
  useEffect(() => {
    if (status === 'signedOut' || status === 'guest') void shareWithWorker();
    if (status !== 'signedIn') return;
    void resyncPush();
    return onResume(() => void resyncPush());
  }, [status]);
  return null;
}

/** Page load: a `me` restored from the device is older than this, so it doesn't count until revalidated. */
const BOOT_AT = Date.now();

const EmailPrompt = lazyWhenOpen(
  () => import('@/components/EmailPrompt').then((m) => m.EmailPrompt),
  (p: { open: boolean }) => p.open,
);

/**
 * Accounts made before email was required are asked for it once, on app load (blocking pop-up). Only a signed-in
 * fan (has a Team ID — admin-only accounts sign in with a password) and only on a `me` the API answered during this
 * page load — a stale copy restored from the device must not flash the pop-up at someone who already added one.
 * It reads the shared `me` query (never fetches it ahead of the boot path) and stays out of onboarding.
 */
function EmailPromptGate() {
  const { status } = useSession();
  const me = useMe(status === 'signedIn');
  const pathname = usePathname();
  const user = me.data;
  const open =
    status === 'signedIn' &&
    !pathname.startsWith('/onboarding') &&
    user !== undefined &&
    me.dataUpdatedAt >= BOOT_AT &&
    user.entryId !== null &&
    user.email === null;
  return <EmailPrompt open={open} />;
}

/** App-wide one-shot toast (`flash()` in lib/flash.ts). */
function FlashToast() {
  const f = useFlashMessage();
  return (
    <Toast
      key={f?.key}
      message={f?.message ?? null}
      tone={f?.tone ?? 'success'}
      ms={6000}
      onDone={clearFlash}
    />
  );
}

/** A write (post, comment, like, vote, photo, admin save…) while the database is down: one clear toast. */
function OutageWrites() {
  const t = useT();
  const qc = useQueryClient();
  useEffect(
    () =>
      qc.getMutationCache().subscribe((e) => {
        if (e.type === 'updated' && e.action.type === 'error' && isDbDown(e.action.error))
          flash(errorMessage(t, e.action.error), 'error');
      }),
    [qc, t],
  );
  return null;
}
