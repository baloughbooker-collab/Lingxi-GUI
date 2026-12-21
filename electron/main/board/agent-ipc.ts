import type { IpcMain } from 'electron';
import type { TrelloStore } from './trello-store';

export function registerBoardAgentIpc(ipcMain: Pick<IpcMain, 'handle'>, getStore: () => TrelloStore | null | undefined) {
  ipcMain.handle('lingxi:board-show', (_event, input: { id: string }) =>
    getStore()?.boardBrief().cards.find(card => card.id === input?.id) ?? null);
  ipcMain.handle('lingxi:board-brief', () => getStore()?.boardBrief() ?? null);
  ipcMain.handle(
    'lingxi:board-claim',
    (_event, input: { id?: string; owner?: string; expectedRevision: number }) => {
      const trelloStore = getStore();
      if (!trelloStore) return { ok: false, reason: 'board_unavailable' };
      if (!Number.isSafeInteger(input?.expectedRevision)) {
        return { ok: false, reason: 'expected_revision_required' };
      }
      return trelloStore.claimCardById(String(input?.id ?? ''), String(input?.owner ?? ''), {
        expectedRevision: input.expectedRevision,
      });
    },
  );
  ipcMain.handle(
    'lingxi:board-unclaim',
    (_event, input: { id?: string; owner?: string; expectedRevision: number }) => {
      const trelloStore = getStore();
      if (!trelloStore) return { ok: false, reason: 'board_unavailable' };
      if (!Number.isSafeInteger(input?.expectedRevision)) {
        return { ok: false, reason: 'expected_revision_required' };
      }
      return trelloStore.unclaimCardById(String(input?.id ?? ''), String(input?.owner ?? ''), {
        expectedRevision: input.expectedRevision,
      });
    },
  );
  ipcMain.handle(
    'lingxi:board-transition',
    (_event, input: { id?: string; columnId?: string; expectedRevision: number; owner?: string }) => {
      const trelloStore = getStore();
      if (!trelloStore) return { ok: false, reason: 'board_unavailable' };
      if (!Number.isSafeInteger(input?.expectedRevision)) {
        return { ok: false, reason: 'expected_revision_required' };
      }
      return trelloStore.transitionCardById(
        String(input?.id ?? ''),
        String(input?.columnId ?? ''),
        input.expectedRevision,
        typeof input?.owner === 'string' ? input.owner : undefined,
      );
    },
  );
}
