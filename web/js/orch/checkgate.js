// A required check stops "done": say which one and why, and let the user finish anyway.
import { t, has } from '../i18n/index.js';
import { askDialog } from '../ui/dialog.js';
import { changeTask } from './data.js';
import { listText } from './ui.js';

export const isCheckRefusal = (error) => error?.code === 'check.blocking';

/** The outcome of the forced change, or null when the user leaves the task as it was. */
export async function completeAnyway(error, task, fields) {
  const why = (c) => (has('or_ckw_' + c.why) ? t('or_ckw_' + c.why, { name: c.name, code: c.exitCode ?? '?' }) : c.name);
  const list = Array.isArray(error.checks) && error.checks.length ? listText(error.checks.map(why)) : listText(error.params?.checks || []);
  const ok = await askDialog({
    title: t('or_ckTitle', { title: task.title }),
    body: t('or_ckBody', { checks: list }),
    okLabel: t('or_ckAnyway'),
    danger: true,
  });
  return ok ? changeTask('tasks/update', task.id, { ...fields, force: true }) : null;
}
