import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { type ReactNode, useMemo, useState } from 'react';
import type { RecentItem } from '../recent';
import type { SavedStore } from '../saved';
import type { DeleteOutcome } from '../sessions';
import { useDeleteQuestion } from './deleteQuestion';
import type { Request } from './page';
import { renameLostText, useRenameKeeper } from './renames';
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
 * page's dialog. A failure shows on the app's error line, but a refused rename beside its field. Returns the menus'
 * actions for the Shell and the dialogs to draw beside the page.
 */
export function useRecentMenu({
  saved,
  request,
  onError,
}: {
  saved: Pick<SavedStore, 'rename' | 'pin' | 'remove' | 'view'>;
  request: Request;
  onError: (message: string | undefined) => void;
}): { menu: RecentMenu; dialogs: ReactNode } {
  const { asking, question, ask, close } = useDeleteQuestion<RecentItem>();
  const [deleting, setDeleting] = useState(false);
  const [previewing, setPreviewing] = useState<RecentItem>();
  const renames = useRenameKeeper((lost) => onError(renameLostText(lost, saved.view())));

  const menu = useMemo<RecentMenu>(
    () => ({
      rename: (id, title) => saved.rename(id, title),
      pin: (id, pinned) => void saved.pin(id, pinned).catch((e: Error) => onError(e.message)),
      remove: (item) => void ask([item]),
      preview: setPreviewing,
      deleting,
      renames,
    }),
    [saved, onError, deleting, ask, renames],
  );

  const remove = async (item: RecentItem) => {
    close();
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
          if (!isOpen) close();
        }}
        title={question?.title ?? ''}
        description={question?.description ?? ''}
        cancelLabel={question?.cancel}
        actionLabel="Delete"
        actionVariant="destructive"
        isActionLoading={deleting}
        onAction={() => {
          if (asking) void remove(asking[0]);
        }}
      />
      <SessionInspect request={request} session={previewing} onClose={() => setPreviewing(undefined)} />
    </>
  );
  return { menu, dialogs };
}
