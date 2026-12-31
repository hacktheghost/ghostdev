'use strict';
// Validation and small helpers shared by the orchestration parts.
const crypto = require('crypto');

// Control characters (C0, C1, DEL), line separators, zero-width and bidirectional marks.
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

const newId = () => crypto.randomInt(36 ** 8).toString(36).padStart(8, '0');

// Everything on one line, safe to type into a terminal or show in a list.
const oneLine = (text) => String(text).replace(HIDDEN, ' ').replace(/\s+/g, ' ').trim();

function clip(text, max) {
  const chars = Array.from(String(text));
  return chars.length <= max ? String(text) : chars.slice(0, max - 1).join('') + '…';
}

// Every refusal carries a stable `code` (and its `params`) next to the English text, so that
// the UI can translate it. `flags` are the other fields of the error body.
const refuser = (HttpError) => (status, code, message, flags = {}, params = {}) =>
  new HttpError(status, message, Object.assign({ code, params }, flags));

// Errors that reach a client from somewhere else (the core, a parser) get a code too.
function coded(HttpError, handler, fallback = 'request.failed') {
  return async (...args) => {
    try { return await handler(...args); } catch (e) {
      if (e instanceof HttpError && !(e.extra && e.extra.code)) {
        const code = e.status === 413 ? 'request.tooLarge' : e.message === 'invalid JSON' ? 'request.invalidJson' : fallback;
        e.extra = Object.assign({}, e.extra, { code, params: code === fallback ? { message: e.message } : {} });
      }
      throw e;
    }
  };
}

function createValidators(HttpError) {
  const bad = (message, field, code, params = {}) =>
    new HttpError(400, message, { field, code, params: Object.assign({ field }, params) });
  return {
    // A block of text: newlines and tabs stay, other control characters go.
    text(value, field, { max, required = false } = {}) {
      if (value === undefined || value === null) {
        if (required) throw bad(`${field} is required`, field, 'field.required');
        return '';
      }
      if (typeof value !== 'string') throw bad(`${field} must be text`, field, 'field.type');
      const out = value.replace(/\r\n?/g, '\n').replace(HIDDEN, '').trim();
      if (required && !out) throw bad(`${field} is required`, field, 'field.required');
      if (Array.from(out).length > max) throw bad(`${field} is too long (${max} characters at most)`, field, 'field.tooLong', { max });
      return out;
    },
    title(value, field, max) {
      if (typeof value !== 'string' || !oneLine(value)) throw bad(`${field} is required`, field, 'field.required');
      const out = oneLine(value);
      if (Array.from(out).length > max) throw bad(`${field} is too long (${max} characters at most)`, field, 'field.tooLong', { max });
      return out;
    },
    ids(value, field, max) {
      if (value === undefined || value === null) return [];
      if (!Array.isArray(value) || value.length > max || !value.every((v) => typeof v === 'string' && v.length <= 40)) {
        throw bad(`${field} must be a list of at most ${max} ids`, field, 'field.ids', { max });
      }
      return [...new Set(value)];
    }
  };
}

// Aggregated state of a workspace's sessions, most urgent first.
const STATES = ['perms', 'error', 'input', 'busy', 'done', 'shell'];
const stateOf = (sessions, ws) => STATES.find((state) => sessions.some((s) => s.workspaceId === ws && s.state === state)) || null;

module.exports = { newId, oneLine, clip, createValidators, refuser, coded, stateOf, HIDDEN };
