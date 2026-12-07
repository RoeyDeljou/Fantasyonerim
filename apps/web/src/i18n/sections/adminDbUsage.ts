import { defineSection } from '../section';

/**
 * Admin: the database usage meter card (`/admin/?card=db-usage`). Lazy (its own admin chunk), so nothing here is in
 * he.ts / en.ts. Hebrew format rule (owner): right-to-left sentences with English words left-to-right inside them,
 * separated by spaces ("זה ה sentence הנכון"), never glued to a Hebrew prefix with a hyphen.
 */
export const adminDbUsage = defineSection(
  {
    title: 'שימוש במסד הנתונים',
    summary: '{pct} מהמכסה',
    month: 'החודש: {month}',
    used: '{used} מתוך {cap} CU-hours',
    usedLabel: 'צריכת compute החודש',
    projection: 'צפי לסוף החודש: {cu} CU-hours ({pct})',
    projectionHigh: 'הצפי עובר את 70% מהמכסה. כדאי לבדוק מה מעיר את ה database.',
    awake: 'דקות ער',
    queries: 'queries',
    wakes: 'התעוררויות',
    daysTitle: 'דקות ער לפי יום',
    dayRow: '{day}: {min} דקות',
    noDays: 'עוד אין נתונים החודש.',
    causesTitle: 'מה העיר את ה database',
    causeMinutes: '{min} דק׳',
    noCauses: 'אין התעוררויות החודש.',
    lastWakesTitle: 'התעוררויות אחרונות',
    note: 'הערכה לפי השעון של האפליקציה, מכוילת ל Neon במקדם ×{factor}.',
    noteUncounted: 'שאילתות שלא עוברות דרך ה API (למשל psql או ה console של Neon) לא נספרות.',
  },
  {
    title: 'Database usage',
    summary: '{pct} of the cap',
    month: 'This month: {month}',
    used: '{used} of {cap} CU-hours',
    usedLabel: 'Compute this month',
    projection: 'Month-end projection: {cu} CU-hours ({pct})',
    projectionHigh: 'The projection is above 70% of the cap. Check what is waking the database.',
    awake: 'awake minutes',
    queries: 'queries',
    wakes: 'wakes',
    daysTitle: 'Awake minutes per day',
    dayRow: '{day}: {min} minutes',
    noDays: 'No data yet this month.',
    causesTitle: 'What woke the database',
    causeMinutes: '{min} min',
    noCauses: 'No wakes this month.',
    lastWakesTitle: 'Last wakes',
    note: 'An estimate from the app’s own clock, calibrated to Neon (×{factor}).',
    noteUncounted: 'Queries that don’t go through the API (psql, the Neon console) are not counted.',
  },
);
