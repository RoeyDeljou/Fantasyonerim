import { defineSection } from '../section';

/** The database-outage banner (components/OutageBanner.tsx). Lazy: only that chunk imports it. */
export const outage = defineSection(
  {
    text: 'חלק מהתכונות לא זמינות זמנית. הקבוצה, הטבלה והלייב ממשיכים לעבוד.',
    dismiss: 'סגירת ההודעה',
  },
  {
    text: 'Some features are temporarily unavailable. My Team, the table and live scores keep working.',
    dismiss: 'Dismiss',
  },
);
