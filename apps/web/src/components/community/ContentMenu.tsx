'use client';

import { useState } from 'react';
import type { CommunityAuthor } from '@fant/shared';
import { useI18n } from '@/i18n';
import type { ReportTarget } from '@/lib/queries';
import { MoreIcon } from '@/components/icons';
import { IconButton } from '@/components/ui';
import { lazyWhenOpen } from '@/components/lazy';
import { useSignUpGate } from '@/components/SignUpPrompt';
import { useIsGuest } from '@/lib/guest';

export type Mode = 'menu' | 'delete' | 'report' | 'block';

export interface ContentMenuProps {
  target: ReportTarget;
  canDelete: boolean;
  canReport: boolean;
  deleteTitle: string;
  deleteBody?: string | undefined;
  deleting: boolean;
  deleteError: unknown;
  onDelete(done: () => void): void;
  /** The author to offer "block" for, or null when blocking doesn't apply (own content, admins). */
  blockAuthor?: CommunityAuthor | null;
  onBlocked?: (() => void) | undefined;
}

/** The sheet (delete / report / block steps) is its own chunk: ./ContentMenuSheet.tsx. */
const ContentMenuSheet = lazyWhenOpen(
  () => import('./ContentMenuSheet').then((m) => m.ContentMenuSheet),
  (p: { open: boolean }) => p.open,
);

/**
 * The "⋯" menu of a post or comment: delete (own content, or any as admin — with a confirm step) and report
 * (other people's content — reason picker + optional note) and block the author (other fans, never admins or
 * yourself — App Store guideline 1.2). One sheet, one step per action.
 */
export function ContentMenu(props: ContentMenuProps) {
  const { canDelete, canReport, blockAuthor = null } = props;
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>('menu');
  // Guests: reporting / blocking needs an account — the menu asks them to sign up instead.
  const signUp = useSignUpGate(useIsGuest());
  if (!canDelete && !canReport && !blockAuthor) return null;

  return (
    <>
      <IconButton
        label={t.community.more}
        onClick={signUp.gate(() => {
          setMode('menu');
          setOpen(true);
        })}
        className="-me-2 text-muted"
        data-testid="content-menu"
      >
        <MoreIcon size={20} />
      </IconButton>
      {signUp.sheet}
      <ContentMenuSheet {...props} open={open} mode={mode} setMode={setMode} onClose={() => setOpen(false)} />
    </>
  );
}
