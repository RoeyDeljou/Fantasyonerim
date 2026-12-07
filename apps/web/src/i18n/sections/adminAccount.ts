import { defineSection } from '../section';

/**
 * Admin → Account (screens/admin/Account.tsx). Lazy (admin chunk only), so these strings are not in he.ts / en.ts, which every fan
 * route downloads.
 */
export const adminAccount = defineSection(
  {
    noPassword: 'את/ה מחובר/ת עם חשבון האפליקציה — אין סיסמה',
    noPasswordBody:
      'נכנסת לניהול דרך הזמנה, עם השם וה־Team ID. אין סיסמה לשנות — כדי להתחבר ממכשיר חדש השתמשו באימייל וב־Team ID של החשבון.',
    view: 'חשבון',
    title: 'שינוי סיסמה',
    intro: 'אחרי השינוי, שאר המכשירים שמחוברים לחשבון הניהול הזה ינותקו. המכשיר הזה נשאר מחובר.',
    signedInAs: 'מחובר/ת כ־{name}',
    current: 'הסיסמה הנוכחית',
    next: 'סיסמה חדשה',
    confirm: 'אימות הסיסמה החדשה',
    nextHint: 'לפחות 10 תווים',
    show: 'הצגת הסיסמה',
    hide: 'הסתרת הסיסמה',
    currentRequired: 'הזינו את הסיסמה הנוכחית',
    tooShort: 'הסיסמה החדשה צריכה לפחות 10 תווים',
    tooLongPw: 'עד 200 תווים',
    mismatch: 'הסיסמאות לא תואמות',
    same: 'הסיסמה החדשה חייבת להיות שונה מהנוכחית',
    wrongCurrent: 'הסיסמה הנוכחית שגויה',
    submit: 'שינוי הסיסמה',
    done: 'הסיסמה שונתה. המכשירים האחרים נותקו.',
  },
  {
    noPassword: "You're signed in with your app account — there's no password",
    noPasswordBody:
      "You became an admin through an invite, with your name and Team ID. There is no password to change — to sign in on a new device, use your account's email and Team ID.",
    view: 'Account',
    title: 'Change password',
    intro:
      'After the change, other devices signed in to this admin account are signed out. This device stays signed in.',
    signedInAs: 'Signed in as {name}',
    current: 'Current password',
    next: 'New password',
    confirm: 'Confirm new password',
    nextHint: 'At least 10 characters',
    show: 'Show password',
    hide: 'Hide password',
    currentRequired: 'Enter your current password',
    tooShort: 'The new password needs at least 10 characters',
    tooLongPw: 'Up to 200 characters',
    mismatch: "The passwords don't match",
    same: 'The new password must be different from the current one',
    wrongCurrent: 'The current password is wrong',
    submit: 'Change password',
    done: 'Password changed. Other devices were signed out.',
  },
);
