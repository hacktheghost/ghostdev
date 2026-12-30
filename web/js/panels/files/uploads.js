// Uploads into a folder, one at a time, with progress and cancel. The list element outlives the
// panel, so an upload keeps going while the panel is closed or remounted.
import { h, iconButton } from '../../core/dom.js';
import { createEmitter } from '../../core/emitter.js';
import { bytes } from '../../core/format.js';
import { t } from '../../i18n/index.js';
import { toast } from '../../ui/toast.js';
import { during, limits, nameOf, sayError } from '../../drop/index.js';
import { problem } from '../../drop/files.js';
import { Cancelled, createUpload } from '../../drop/transport.js';

export const uploadList = h('ul', { class: 'uploads', id: 'uploads', 'aria-live': 'polite' });
const events = createEmitter();
export const onUploaded = (fn) => events.on('done', fn);

const queue = [];
let uploading = false;

/** items: [{ file, path }], folders keep their shape. */
export function enqueue(items, dir) {
  const name = nameOf(items);
  const wrong = problem(items, { file: limits.folderFile, files: limits.folderFiles }, bytes);
  if (wrong) { toast(t(wrong.key, wrong.vars), 'error'); return; }
  const status = h('span', { class: 'upload-status', text: t('queued') });
  const bar = h('progress', { max: '100', value: '0', 'aria-label': name });
  const job = { name, dir, status, bar, cancelled: false };
  job.upload = createUpload({ dir }, items, ({ sent, total, waiting }) => {
    const pct = total ? Math.floor((sent / total) * 100) : 100;
    bar.value = pct;
    status.textContent = waiting ? t('drop_waitingNet') : pct + '%';
  });
  job.el = h('li', { class: 'upload' }, h('span', { class: 'upload-name', text: name, title: name }), status, iconButton('x', t('uploadCancel'), () => cancel(job)), bar);
  uploadList.append(job.el);
  queue.push(job);
  pump();
}

function cancel(job) {
  job.cancelled = true;
  job.upload.cancel();
  job.el.remove();
}

async function pump() {
  if (uploading) return;
  uploading = true;
  while (queue.length) {
    const job = queue.shift();
    if (job.cancelled) continue;
    try {
      await during(async () => { await job.upload.run(); await job.upload.finish(); });
      job.bar.value = 100;
      job.status.textContent = t('uploaded');
      setTimeout(() => job.el.remove(), 2500);
      events.emit('done', job.dir);
    } catch (e) {
      if (job.cancelled || e instanceof Cancelled) continue;
      job.upload.cancel();
      job.el.classList.add('failed');
      job.status.textContent = sayError(e);
      job.status.title = sayError(e);
      toast(job.name + ': ' + sayError(e), 'error');
    }
  }
  uploading = false;
}
