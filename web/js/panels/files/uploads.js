// Uploads, one at a time, with progress and cancel. The list element outlives the panel,
// so an upload keeps going while the panel is closed or remounted.
import { h, iconButton } from '../../core/dom.js';
import { createEmitter } from '../../core/emitter.js';
import { apiUrl } from '../../core/api.js';
import { t } from '../../i18n/index.js';
import { toast } from '../../ui/toast.js';

export const uploadList = h('ul', { class: 'uploads', id: 'uploads', 'aria-live': 'polite' });
const events = createEmitter();
export const onUploaded = (fn) => events.on('done', fn);

const queue = [];
let uploading = false;

export function enqueue(files, dir) {
  for (const file of files) {
    const status = h('span', { class: 'upload-status', text: t('queued') });
    const bar = h('progress', { max: '100', value: '0', 'aria-label': file.name });
    const job = { file, dir, status, bar, xhr: null, cancelled: false };
    job.el = h('li', { class: 'upload' },
      h('span', { class: 'upload-name', text: file.name, title: file.name }), status,
      iconButton('x', t('uploadCancel'), () => cancel(job)), bar);
    uploadList.append(job.el);
    queue.push(job);
  }
  pump();
}

function cancel(job) {
  job.cancelled = true;
  job.xhr?.abort();
  job.el.remove();
}

function send(job) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    job.xhr = xhr;
    xhr.open('PUT', apiUrl('fs/upload', { path: job.dir, name: job.file.name }));
    xhr.setRequestHeader('X-Ghostdev', '1');
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      const pct = Math.round((e.loaded / e.total) * 100);
      job.bar.value = pct;
      job.status.textContent = pct + '%';
    };
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch (e) { /* proxy error pages are not JSON */ }
      if (xhr.status < 300 && data?.ok) resolve(data);
      else reject(new Error(data?.error || 'HTTP ' + xhr.status));
    };
    xhr.onerror = () => reject(new Error(t('networkError')));
    xhr.onabort = () => reject(new Error('aborted'));
    xhr.send(job.file);
  });
}

async function pump() {
  if (uploading) return;
  uploading = true;
  while (queue.length) {
    const job = queue.shift();
    if (job.cancelled) continue;
    try {
      await send(job);
      job.bar.value = 100;
      job.status.textContent = t('uploaded');
      setTimeout(() => job.el.remove(), 2500);
      events.emit('done', job.dir);
    } catch (e) {
      if (job.cancelled) continue;
      job.el.classList.add('failed');
      job.status.textContent = e.message;
      toast(job.file.name + ': ' + e.message, 'error');
    }
  }
  uploading = false;
}
