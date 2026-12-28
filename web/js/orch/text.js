// codes.js with the app's language, lists and date formats.
import { has, t } from '../i18n/index.js';
import { span } from '../core/format.js';
import { toast } from '../ui/toast.js';
import { listText, whenFull } from './ui.js';
import * as codes from './codes.js';

const tools = { t, has, list: listText, date: whenFull, span };

export const errorText = (e) => codes.errorText(e, tools);
export const knownText = (e) => codes.knownText(e, tools);
export const reasonText = (run) => codes.reasonText(run, tools);
export const noticeText = (notice) => codes.noticeText(notice, tools);
export const messageText = (message) => codes.messageText(message, tools);
/** A failure toast, translated when the server said which failure it is. */
export const failText = (e) => toast(errorText(e), 'error');
