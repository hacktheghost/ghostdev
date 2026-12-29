// How a card answers a dialog of the agent: what is typed into its terminal through
// POST /sessions/send. The server has no route to answer a request (docs/chat.md), so this
// table is the one place that knows which key means what. It follows Claude Code's dialogs
// as documented; it has not been tried against a live dialog, which is why every card keeps
// an "Open terminal" button. Pure: runs under node (test/keys.test.js).

// Claude Code numbers the choices of a permission dialog: 1 yes, 2 yes for the session, 3 no.
const PERMISSION = { allow: '1', allow_session: '2', deny: '3' };

/**
 * The requests that answer a permission dialog, in order. Denying with guidance closes the
 * dialog and then says what to do instead as the next message.
 */
export function permissionSends(decision, text = '') {
  const guidance = String(text || '').trim();
  if (decision === 'deny' && guidance) return [{ keys: ['Escape'] }, { text: guidance, enter: true, settle: true }];
  const key = PERMISSION[decision];
  return key ? [{ text: key }] : [];
}

/**
 * The requests that answer the questions of an AskUserQuestion dialog. `answers` holds, per
 * question, { option: index } or { other: text }. Null when the dialog cannot be answered
 * from here (several choices in one question): the terminal can.
 */
export function questionSends(questions, answers) {
  const sends = [];
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    const a = answers[i];
    if (!a || q.multiSelect) return null;
    if (typeof a.other === 'string' && a.other.trim()) {
      // "Other" is the choice after the listed ones; its text is typed, then confirmed.
      sends.push({ text: String(q.options.length + 1) }, { text: a.other.trim(), enter: true });
    } else if (Number.isInteger(a.option) && a.option >= 0 && a.option < q.options.length && a.option < 9) {
      sends.push({ text: String(a.option + 1) });
    } else return null;
  }
  // Several questions end on a review page that is confirmed with Enter.
  if (questions.length > 1) sends.push({ keys: ['Enter'], settle: true });
  return sends;
}

export const dismissSends = () => [{ keys: ['Escape'] }];

/**
 * The requests that answer a plan. Approving keeps the permission mode in use: 1 is "yes,
 * and accept edits", 2 "yes, and ask for each edit", 3 "no, keep planning".
 */
export function planSends(approve, { mode = 'default', text = '' } = {}) {
  if (approve) return [{ text: mode === 'acceptEdits' ? '1' : '2' }];
  const guidance = String(text || '').trim();
  return guidance ? [{ text: '3' }, { text: guidance, enter: true, settle: true }] : [];
}

export const stopSends = () => [{ keys: ['Escape'] }];

/** A message for the agent: one line is typed, several are pasted, then Enter. */
export const messageSend = (text) => (text.includes('\n') ? { text, paste: true, enter: true } : { text, enter: true });
