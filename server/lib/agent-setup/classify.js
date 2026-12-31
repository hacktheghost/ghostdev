'use strict';
// Why an installation or a start failed, read from what the terminal shows. Pure.
//
// Order matters: the first cause that matches is the one shown. An npm run on an old Node prints
// EBADENGINE as a warning and goes on, so whatever really stopped it is looked for before.
const CAUSES = [
  ['noSpace', /\bENOSPC\b|no space left on device|not enough space on the disk|disk quota exceeded|at least 2 GiB available/i],
  ['checksum', /checksum (?:verification failed|validation failed|mismatch|does not match)|does not match the manifest|\bEINTEGRITY\b|SHA-?(?:256|512) mismatch/i],
  ['policy', /running scripts is disabled on this system|PSSecurityException|UnauthorizedAccess\b.*\.ps1|blocked by (?:group policy|your administrator)|ConstrainedLanguage/i],
  ['exists', /\bEEXIST\b/],
  ['busy', /\bEBUSY\b|\bETXTBSY\b|text file busy|being used by another process|\bENOTEMPTY\b/i],
  // On Windows EPERM usually is a file held open, but nothing tells it from a missing right.
  ['permission', /\bEACCES\b|\bEPERM\b|permission denied|access is denied|access to the path .* is denied|requires elevation|run as (?:an )?administrator/i],
  ['proxy', /\b407\b.*proxy|proxy authentication required|tunneling socket could not be established|could not resolve proxy|\bERR_PROXY/i],
  ['certificate', /SELF_SIGNED_CERT|UNABLE_TO_(?:GET_ISSUER_CERT|VERIFY_LEAF)|unable to get local issuer certificate|certificate verify failed|curl: \((?:35|60|77)\)|SSL\/TLS secure channel|CERT_HAS_EXPIRED/i],
  ['network', /\bENOTFOUND\b|\bEAI_AGAIN\b|\bETIMEDOUT\b|\bECONNREFUSED\b|\bECONNRESET\b|\bENETUNREACH\b|\bEHOSTUNREACH\b|curl: \((?:5|6|7|18|28|52|56)\)|could not resolve host|unable to resolve host address|remote name could not be resolved|could not connect to (?:the )?(?:release )?server|network or dns issue|network is unreachable|npm ERR! network/i],
  ['forbidden', /\bE40[13]\b|curl: \(22\)[^\n]*\b40[13]\b|\b403 Forbidden\b|syntax error near unexpected token `?<'?/i],
  ['notFound', /\bE404\b|\bETARGET\b|\bENOVERSIONS\b|curl: \(22\)[^\n]*\b404\b/],
  ['scriptsSkipped', /skipped the install script|native binary not installed|\bEALLOWSCRIPTS\b/i],
  ['missingTool', /command not found: ([A-Za-z0-9._+-]+)|(?:^|\s)([A-Za-z0-9._+-]+): (?:command )?not found\b(?!:)|'([A-Za-z0-9._+-]+)' is not recognized|The term '([A-Za-z0-9._+-]+)' is not recognized|Missing required dependencies: ([A-Za-z0-9 ._+-]+)|'?([a-z]+)'? is required but not installed|env: [‘'"]?(node)[’'"]?: No such file/im],
  ['libc', /GLIBC(?:XX)?_[\d.]+['’]? not found|requires a glibc-based|Error loading shared library|Error relocating/i],
  ['wrongBinary', /Exec format error|cannot execute binary file|Illegal instruction|unsupported (?:architecture|os\/arch|cpu)|this cpu is not supported|not a valid Win32 application|Bad CPU type|\bEBADPLATFORM\b/i],
  ['killed', /^(?:.*: line \d+: *\d* *)?Killed\b|installation was killed|heap out of memory|\bENOMEM\b/im],
  ['engine', /\bEBADENGINE\b|Unsupported engine|requires? Node(?:\.js)?(?: version)?\s*(?:>=|v?\d)|Node(?:\.js)? (?:version )?v?\d[\d.]* (?:or (?:newer|later|higher) )?is required|minimum Node(?:\.js)? version|not support(?:ed)? .{0,30}Node(?:\.js)? v?\d|ERR_REQUIRE_ESM|ERR_UNKNOWN_BUILTIN_MODULE|SyntaxError: (?:Unexpected|Invalid|missing|The requested module)/i]
];

// A terminal breaks long lines, sometimes inside a word: each cause is also looked for in the
// text with the lines joined. A line npm begins with its own name is never the rest of another.
const joined = (text) => text.replace(/\r/g, '').replace(/([^\n]{60,})\n(?=\S)(?!npm (?:ERR!|WARN|error|warn)\s)/g, '$1');

const redact = (text) => String(text || '').replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1***@');

function paramsOf(cause, text, m) {
  if (cause === 'permission') {
    const path = /\bpath:? ['"]?((?:\/|[A-Za-z]:\\)[^\n'",]+)/.exec(text) || /(?:mkdir|open|rename|access|unlink|symlink|scandir) '([^']+)'/.exec(text);
    return path ? { path: path[1].trim() } : {};
  }
  if (cause === 'engine') {
    const need = /required: \{\s*node: '([^']+)'/.exec(text) || /requires? Node(?:\.js)?(?: version)?\s*((?:>=\s*)?v?\d[\d.]*)/i.exec(text) || /Node(?:\.js)? (?:version )?(v?\d[\d.]*) (?:or (?:newer|later|higher) )?is required/i.exec(text);
    const have = /current: \{\s*node: 'v?([^']+)'/.exec(text) || /^Node\.js v(\d[\d.]*)/m.exec(text) || /(?:Found|current(?:ly)?|using|running)[^\n\d]{0,20}v?(\d+\.\d+\.\d+)/i.exec(text);
    return Object.assign({}, need ? { need: need[1].trim() } : {}, have ? { have: have[1] } : {});
  }
  if (cause === 'missingTool') return { tool: (m.slice(1).find(Boolean) || '').trim() };
  return {};
}

/** { cause, params, also } for a failed run; cause 'unknown' when nothing is recognized. */
function classify(output) {
  const text = String(output || '');
  const long = joined(text);
  const found = [];
  for (const [cause, re] of CAUSES) {
    const m = re.exec(long) || re.exec(text);
    if (m) found.push({ cause, params: paramsOf(cause, long, m) });
  }
  if (!found.length) return { cause: 'unknown', params: {}, also: [] };
  return { cause: found[0].cause, params: found[0].params, also: found.slice(1).map(({ cause, params }) => ({ cause, params })) };
}

// Why a command that is installed does not print its version. Null when that proves nothing.
function startProblem({ code, stdout = '', stderr = '', error = null }) {
  if (error) {
    if (['ENOEXEC', 'EACCES', 'ENOENT', 'UNKNOWN'].includes(error.code)) return { code: 'wrongBinary', params: {}, detail: redact(error.message) };
    return null; // too slow, or too much output: it did start
  }
  const text = `${stderr}\n${stdout}`;
  const { cause, params } = classify(text);
  // With status 0 only a plain statement about Node counts.
  if (code === 0) return cause === 'engine' ? { code: 'engine', params, detail: tail(text, 6) } : null;
  if (cause === 'missingTool' || cause === 'engine' || cause === 'libc' || cause === 'wrongBinary' || cause === 'permission' || cause === 'scriptsSkipped') {
    return { code: cause, params, detail: tail(text, 6) };
  }
  return { code: 'exits', params: { status: code }, detail: tail(text, 6) };
}

function tail(text, lines = 40) {
  const all = redact(text).replace(/\r/g, '').split('\n').map((l) => l.trimEnd()).filter((l) => l.trim());
  return all.slice(-lines).join('\n').slice(-6000);
}

module.exports = { classify, startProblem, tail, redact };
