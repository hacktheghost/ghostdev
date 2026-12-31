// Typing text into an agent from the UI (review notes, inserted paths). It only types into a
// session that is actually running an agent and not waiting on a permission question.
import * as store from '../core/store.js';
import { post } from '../core/api.js';
import { t } from '../i18n/index.js';
import { toast } from '../ui/toast.js';
import * as wb from '../workbench/index.js';
import { sessionLabel } from './labels.js';

export const CHUNK = 4000;

// Cut on line breaks where possible, never inside a surrogate pair.
export function chunks(text, limit = CHUNK) {
  const out = [];
  let rest = String(text);
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit - 1) + 1;
    if (cut <= limit / 3) {
      cut = limit;
      const code = rest.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    }
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out;
}

const isAgent = (s) => !!s && (s.workspaceId ? !!s.agent && s.agent !== 'shell' : true);

// Why a session cannot take text right now, or null when it can.
export function refusal(info) {
  if (!info) return 'sendNoAgent';
  if (info.state === 'perms') return 'sendPerms';
  if (info.state === 'shell' || info.state === 'done' || (info.state === 'error' && info.source !== 'hooks')) return 'sendStopped';
  return null;
}

// The agent terminal the user is working with: focused, last focused, else the first one.
export function agentSession(workspaceId) {
  const active = wb.activeSession();
  if (!workspaceId) return active && !store.session(active)?.workspaceId ? store.session(active) || { name: active, state: 'unknown' } : null;
  const list = store.sessionsOf(workspaceId).filter(isAgent);
  return list.find((s) => s.name === active) || list.find((s) => s.name === wb.lastAgent(workspaceId)) || list[0] || null;
}

async function deliver(workspaceId, text, { enter = false } = {}) {
  const target = agentSession(workspaceId);
  const why = refusal(target);
  if (why) throw new Error(t(why, { name: target ? sessionLabel(target.name) : '' }));
  const parts = chunks(text);
  for (let i = 0; i < parts.length; i++) {
    await post('sessions/send', { s: target.name, text: parts[i], enter: enter && i === parts.length - 1 });
  }
  if (!parts.length && enter) await post('sessions/send', { s: target.name, keys: ['Enter'] });
  return target.name;
}

// Resolves to the session name, rejects with a readable message. A caller that ignores the
// result still gets the message as a toast.
export function sendToAgent(workspaceId, text, options) {
  const sending = deliver(workspaceId, text, options);
  let handled = false;
  sending.catch((error) => setTimeout(() => { if (!handled) toast(error.message, 'error'); }, 0));
  return {
    then(resolve, reject) { handled = true; return sending.then(resolve, reject); },
    catch(reject) { handled = true; return sending.catch(reject); },
    finally(fn) { handled = true; return sending.finally(fn); },
  };
}
