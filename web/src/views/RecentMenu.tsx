import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { type ReactNode, useMemo, useRef, useState } from 'react';
import type { RecentItem } from '../recent';
import type { SavedStore } from '../saved';
import { confirmText, type DeleteOutcome } from '../sessions';
import type { Request } from './page';
import { SessionInspect } from './Sessions';
import type { RecentMenu } from './Shell';

/**
 * What a refused delete says on the page's error line: the engine's own sentence, which names the reason (an open
 * conversation cannot be deleted). Nothing when it went.
 */
export function recentDeleteError(outcome: DeleteOutcome): string | undefined {
  return outcome.failed[0]?.reason;
}

/**
 * The sidebar's Recent menus, carried out: rename and pin through the saved-conversations store, which the
 * Conversations page shares, so a change shows in both; Delete asks first, with the page's own question; Preview is the
 * page's dialog. A failure shows on the app's error line. Returns the menus' actions for the Shell and the dialogs
 * to draw beside the page.
 */
export function useRecentMenu({
  saved,
  request,
  onError,
}: {
  saved: Pick<SavedStore, 'rename' | 'pin' | 'remove'>;
  request: Request;
  onError: (message: string | undefined) => void;
}): { menu: RecentMenu; dialogs: ReactNode } {
  const [asking, setAsking] = useState<RecentItem>();
  const [deleting, setDeleting] = useState(false);
  const [previewing, setPreviewing] = useState<RecentItem>();
  // The question stays worded while its dialog closes, after `asking` is cleared.
  const asked = useRef<ReturnType<typeof confirmText>>(undefined);
  if (asking) asked.current = confirmText([asking]);
  const confirm = asked.current;

  const menu = useMemo<RecentMenu>(() => {
    const report = (e: Error) => {
      onError(e.message);
      throw e;
    };
    return {
      rename: (id, title) => saved.rename(id, title).catch(report),
      pin: (id, pinned) => void saved.pin(id, pinned).catch((e: Error) => onError(e.message)),
      remove: setAsking,
      preview: setPreviewing,
      deleting,
    };
  }, [saved, onError, deleting]);

  const remove = async (item: RecentItem) => {
    setAsking(undefined);
    setDeleting(true);
    onError(undefined);
    try {
      const refused = recentDeleteError(await saved.remove([item.id]));
      if (refused) onError(refused);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setDeleting(false);
    }
  };

  const dialogs = (
    <>
      <AlertDialog
        isOpen={asking !== undefined}
        onOpenChange={(isOpen) => {
          if (!isOpen) setAsking(undefined);
        }}
        title={confirm?.title ?? ''}
        description={confirm?.description ?? ''}
        cancelLabel={confirm?.cancel}
        actionLabel="Delete"
        actionVariant="destructive"
        isActionLoading={deleting}
        onAction={() => {
          if (asking) void remove(asking);
        }}
      />
      <SessionInspect request={request} session={previewing} onClose={() => setPreviewing(undefined)} />
    </>
  );
  return { menu, dialogs };
}
