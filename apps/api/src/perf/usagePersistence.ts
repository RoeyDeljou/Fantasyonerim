import type { AppContext } from '../context.js';
import { PUSH_ICON } from '../news/pushNews.js';
import { dbUsageCopy } from '../push/copy.js';
import { notify } from '../push/notify.js';
import { USAGE_ALERT_PERCENT } from './usageMeter.js';

/** The JobLease row whose `state` keeps the usage meter (no new table: survives a lost boot snapshot). */
export const USAGE_ROW = 'db_usage';
export const USAGE_PERSIST_EVERY_MS = 60 * 60 * 1000;
export const USAGE_ALERT_URL = '/admin/?card=db-usage';

/**
 * Rider (perf/riders.ts): only while the database is awake anyway. The first time, adopts the persisted meter if
 * it is newer than what the boot snapshot had; then at most hourly writes the month-to-date totals back, and checks
 * the projection against the alert threshold (admins pushed once a month, NotificationLog dedupe).
 */
export class UsagePersistence {
  private adopted = false;
  private lastPersistAt = -Infinity;
  /** The month an alert was already sent for (by this process). */
  private alertedMonth: string | null = null;

  constructor(private readonly ctx: AppContext) {}

  async maybePersist(now: number, awake: boolean): Promise<void> {
    if (!awake || this.ctx.dbCircuit.isRefusing) return;
    const { prisma } = this.ctx;
    if (!this.adopted) {
      const row = await prisma.jobLease.findUnique({ where: { name: USAGE_ROW }, select: { state: true } });
      const state = row?.state;
      if (typeof state === 'object' && state !== null && 'meter' in state)
        this.ctx.db.meter.adopt(state.meter);
      this.adopted = true;
    }
    if (now - this.lastPersistAt < USAGE_PERSIST_EVERY_MS) return;
    this.lastPersistAt = now;
    const state = { meter: this.ctx.db.meter.state() };
    await prisma.jobLease.upsert({
      where: { name: USAGE_ROW },
      create: { name: USAGE_ROW, state },
      update: { state },
    });
    await this.maybeAlert();
  }

  /** Pushes admins once per month when the projection exceeds USAGE_ALERT_PERCENT of the cap. */
  async maybeAlert(): Promise<boolean> {
    const report = this.ctx.db.meter.report();
    if (report.projectedPercent <= USAGE_ALERT_PERCENT || this.alertedMonth === report.month) return false;
    const admins = await this.ctx.prisma.user.findMany({ where: { role: 'ADMIN' }, select: { id: true } });
    if (admins.length === 0) return false;
    await notify(this.ctx, {
      kind: 'admin',
      to: admins.map((a) => a.id),
      pref: null,
      dedupeKeys: [`db_usage:${report.month}:${USAGE_ALERT_PERCENT}`],
      build: ({ locale }) => ({
        ...dbUsageCopy(locale, report.projectedPercent),
        url: USAGE_ALERT_URL,
        tag: `db-usage-${report.month}`,
        icon: PUSH_ICON,
        image: null,
      }),
    });
    this.alertedMonth = report.month;
    return true;
  }
}
