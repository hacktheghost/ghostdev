// What the buttons under a failed git command do. Callers override the ones they do better.

import { copyText } from './dom.js';
import { commandFor } from './failures.js';

export function recoveryHandlers(store, extra = {}) {
  const t = (key) => store.ctx.t(key);
  const copy = async (text) => {
    const ok = await copyText(text);
    store.ctx.ui.toast(t(ok ? 'git_copied' : 'git_copyFailed'), ok ? 'info' : 'error');
  };
  const handlers = {
    retry: (failure) => failure.retry?.(),
    publish: () => store.actions.push({ publish: true }),
    pullRebase: () => store.actions.pull({ rebase: true }),
    pullMerge: () => store.actions.pull({ rebase: false }),
    showChanges: () => store.emit('show', 'changes'),
    showConflicts: () => store.emit('show', 'conflicts'),
    abort: async () => {
      if (await store.ctx.ui.confirm({ title: t('git_abortTitle'), body: t('git_abortBody'), okLabel: t('git_abort'), danger: true })) store.actions.abort();
    },
    copyIdentity: () => copy(commandFor('copyIdentity')),
    copyAddRemote: () => copy(commandFor('copyAddRemote')),
    copyGhAuth: () => copy(commandFor('copyGhAuth')),
    copyRemote: (failure) => copy(commandFor('copyRemote', failure.action)),
    ...extra,
  };
  // Only shells that can bring the terminal forward get that button.
  if (typeof store.ctx.showTerminal === 'function') handlers.terminal = () => store.ctx.showTerminal();
  return handlers;
}
