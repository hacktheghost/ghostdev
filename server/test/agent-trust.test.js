'use strict';
// Folder trust for Gemini CLI and Antigravity CLI (lib/agent-trust.js): unit checks for path
// confinement and argv building, plus end-to-end runs with fake `agy` and `gemini` executables
// in a temporary HOME.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const agentTrust = require('../lib/agent-trust');
const { BUILTINS } = require('../lib/agents');
const { createTraits } = require('../lib/agent-traits');
const { createAgentTrust, isTrustEnabled } = agentTrust;
// As agents.js asks: the option is a trait of the CLI, also when a custom agent runs it.
const traits = createTraits(BUILTINS);
const trustArgs = (def, dir) => agentTrust.trustArgs(def, dir, traits.trait(def, 'trust'));
const { buildCommand, checkOptions } = require('../lib/agents');
const { createHarness } = require('./helpers/server-harness');
const { nodeProgram, needsAnyArgument } = require('./helpers/programs');

const GEMINI = { id: 'gemini', name: 'Gemini CLI', command: 'gemini', path: '/bin/gemini', args: [], promptArg: 'flag:--prompt-interactive', permissionModes: { auto: ['--approval-mode', 'auto_edit'] }, modelArg: 'flag:--model' };
const AGY = { id: 'antigravity', name: 'Antigravity CLI', command: 'agy', path: '/bin/agy', args: [], promptArg: 'flag:--prompt-interactive', permissionModes: { auto: ['--mode', 'accept-edits'] }, modelArg: 'flag:--model' };

function makeTree(t, env = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdtrust-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const filesRoot = P.join(tmp, 'root');
  const worktreesDir = P.join(filesRoot, 'worktrees');
  const makeWorktree = (project, name) => {
    const dir = P.join(worktreesDir, project, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(P.join(dir, '.git'), 'gitdir: /somewhere/.git/worktrees/x\n');
    return dir;
  };
  const checkout = P.join(filesRoot, 'project');
  fs.mkdirSync(P.join(checkout, '.git'), { recursive: true });
  const cfg = { filesRoot, worktreesDir, env };
  return { tmp, filesRoot, worktreesDir, makeWorktree, checkout, cfg, trust: createAgentTrust({ cfg }) };
}

test('resolveWorktree accepts only a linked git worktree inside worktreesDir', async (t) => {
  const f = makeTree(t);
  const wt = f.makeWorktree('demo', 'fix-bug');
  assert.strictEqual(await f.trust.resolveWorktree(wt), wt);

  fs.mkdirSync(P.join(wt, 'sub'));
  const submodule = f.makeWorktree('demo', 'fix-bug/inner');
  const plainInWorktrees = P.join(f.worktreesDir, 'demo', 'plain');
  fs.mkdirSync(plainInWorktrees);
  const cloneInWorktrees = P.join(f.worktreesDir, 'demo', 'clone');
  fs.mkdirSync(P.join(cloneInWorktrees, '.git'), { recursive: true });

  const outside = P.join(f.tmp, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(P.join(outside, '.git'), 'gitdir: x\n');
  const escapedLink = P.join(f.worktreesDir, 'demo', 'escaped');
  fs.symlinkSync(outside, escapedLink);

  const symlinkGit = P.join(f.worktreesDir, 'demo', 'symgit');
  fs.mkdirSync(symlinkGit);
  fs.symlinkSync(P.join(outside, '.git'), P.join(symlinkGit, '.git'));

  for (const bad of [
    f.checkout,
    outside,
    escapedLink,
    symlinkGit,
    plainInWorktrees,
    cloneInWorktrees,
    P.join(wt, 'sub'),
    submodule,
    f.worktreesDir,
    P.join(f.worktreesDir, 'demo'),
    P.join(f.worktreesDir, 'demo', 'missing'),
    'demo/fix-bug',
    ''
  ]) {
    assert.strictEqual(await f.trust.resolveWorktree(bad), null, String(bad));
  }
});

test('trustArgs and buildCommand pass session-only trust flags only to gemini and agy', () => {
  const dir = '/srv/worktrees/demo/task-1';
  assert.deepStrictEqual(trustArgs(GEMINI, dir), ['--skip-trust']);
  assert.deepStrictEqual(trustArgs(AGY, dir), ['--settings', JSON.stringify({ trustedWorkspaces: [dir] })]);
  assert.deepStrictEqual(trustArgs({ id: 'custom-g', command: '/opt/bin/gemini', args: [] }, dir), ['--skip-trust']);
  assert.deepStrictEqual(trustArgs({ id: 'custom-g', command: 'C:\\tools\\gemini.cmd', args: ['--skip-trust'] }, dir), []);
  assert.deepStrictEqual(trustArgs({ id: 'custom-a', command: '/usr/local/bin/agy', args: [] }, dir),
    ['--settings', JSON.stringify({ trustedWorkspaces: [dir] })]);
  assert.deepStrictEqual(trustArgs({ id: 'custom-a', command: 'agy', args: ['--settings', '{}'] }, dir), []);
  assert.deepStrictEqual(trustArgs({ id: 'claude', command: 'claude', args: [] }, dir), []);
  assert.deepStrictEqual(trustArgs(GEMINI, null), []);

  const gCmd = buildCommand(GEMINI, checkOptions(GEMINI, { prompt: 'hi', permission: 'auto' }), null, { trustedDir: dir });
  assert.deepStrictEqual(gCmd.argv, ['/bin/gemini', '--approval-mode', 'auto_edit', '--skip-trust', '--prompt-interactive', 'hi']);

  const aCmd = buildCommand(AGY, checkOptions(AGY, { prompt: 'hi', permission: 'auto' }), null, { trustedDir: dir });
  assert.deepStrictEqual(aCmd.argv, [
    '/bin/agy', '--mode', 'accept-edits', '--settings', JSON.stringify({ trustedWorkspaces: [dir] }), '--prompt-interactive', 'hi'
  ]);

  const untrusted = buildCommand(AGY, checkOptions(AGY, { prompt: 'hi' }), null, { trustedDir: null });
  assert.deepStrictEqual(untrusted.argv, ['/bin/agy', '--prompt-interactive', 'hi']);
});

test('GHOSTDEV_TRUST_WORKTREES=off or false disables worktree trust', async (t) => {
  for (const val of ['off', 'OFF', 'false', '0']) {
    const f = makeTree(t, { GHOSTDEV_TRUST_WORKTREES: val });
    const wt = f.makeWorktree('demo', 'fix');
    assert.strictEqual(isTrustEnabled(f.cfg), false, val);
    assert.strictEqual(await f.trust.resolveWorktree(wt), null, val);
  }
  const on = makeTree(t, {});
  assert.strictEqual(isTrustEnabled(on.cfg), true);
});

// ---- end-to-end with fake `agy` and `gemini` executables and a temporary HOME ----

function installFakeCli(binDir, name) {
  nodeProgram(binDir, name, [
    `'use strict';`,
    `const fs = require('fs');`,
    `const P = require('path');`,
    `const dir = process.env.GHOSTDEV_FAKE_LOG_DIR;`,
    `const session = process.env.GHOSTDEV_SESSION;`,
    `if (dir && session) {`,
    `  const file = P.join(dir, session + '.json');`,
    `  const data = { bin: ${JSON.stringify(name)}, cwd: process.cwd(), argv: process.argv.slice(2), home: process.env.HOME };`,
    `  fs.writeFileSync(file + '.tmp', JSON.stringify(data));`,
    `  fs.renameSync(file + '.tmp', file);`,
    `}`,
    `setInterval(() => {}, 60000);`
  ].join('\n') + '\n');
}

// --settings carries JSON, which a batch file cannot be given.
test('end-to-end: fake agy and gemini get session trust only in ghostdev worktrees, leaving HOME trust files untouched', { skip: needsAnyArgument() }, async (t) => {
  const box = createHarness('gdtruste2e-');
  t.after(box.cleanup);

  const binDir = P.join(box.tmp, 'bin');
  installFakeCli(binDir, 'agy');
  installFakeCli(binDir, 'gemini');
  const testPath = `${binDir}${P.delimiter}${box.env.PATH}`;

  // Existing user trust records in the temporary HOME that must never be altered.
  const agySettingsFile = P.join(box.home, '.gemini', 'antigravity-cli', 'settings.json');
  const geminiTrustedFile = P.join(box.home, '.gemini', 'trustedFolders.json');
  fs.mkdirSync(P.dirname(agySettingsFile), { recursive: true });
  const initialAgy = JSON.stringify({
    colorScheme: 'solarized dark',
    trustedWorkspaces: ['/home/someone/existing-agy']
  }, null, 2) + '\n';
  const initialGemini = JSON.stringify({
    '/home/someone/existing-gemini': 'TRUST_FOLDER'
  }, null, 2) + '\n';
  fs.writeFileSync(agySettingsFile, initialAgy, { mode: 0o600 });
  fs.writeFileSync(geminiTrustedFile, initialGemini, { mode: 0o600 });

  const assertHomeUntouched = () => {
    assert.strictEqual(fs.readFileSync(agySettingsFile, 'utf8'), initialAgy);
    assert.strictEqual(fs.readFileSync(geminiTrustedFile, 'utf8'), initialGemini);
  };

  const app = await box.boot({ PATH: testPath });
  box.repo('demo', { 'README.md': '# demo\n' });
  const added = await app.post('/projects/add', { path: 'demo' });
  assert.strictEqual(added.status, 200, added.text);
  const project = added.json;
  const plainDir = P.join(box.root, 'plain-dir');
  fs.mkdirSync(plainDir);

  const startAndRead = async (body) => {
    const r = await app.post('/workspaces/create', body);
    assert.strictEqual(r.status, 200, r.text);
    const ws = await app.status(r.json.id, 'ready');
    const session = (await app.workspace(ws.id)).sessions.at(-1);
    const report = await box.fakeReport(session);
    return { ws, session, report };
  };

  // 1. New worktrees created by ghostdev get the session-only trust flags.
  const agyWt = await startAndRead({ projectId: project.id, name: 'agy task', agent: 'antigravity', prompt: 'check repo', permission: 'auto' });
  assert.strictEqual(agyWt.report.bin, 'agy');
  assert.strictEqual(agyWt.report.cwd, agyWt.ws.path);
  assert.strictEqual(agyWt.report.home, box.home);
  const idx = agyWt.report.argv.indexOf('--settings');
  assert.ok(idx >= 0, `expected --settings in ${JSON.stringify(agyWt.report.argv)}`);
  assert.deepStrictEqual(JSON.parse(agyWt.report.argv[idx + 1]), { trustedWorkspaces: [agyWt.ws.path] });

  // Additional terminal opened in the same worktree also gets the flag.
  const extraTerm = await app.post('/workspaces/terminal', { id: agyWt.ws.id, agent: 'gemini', prompt: 'second' });
  assert.strictEqual(extraTerm.status, 200, extraTerm.text);
  const extraReport = await box.fakeReport(extraTerm.json.session);
  assert.strictEqual(extraReport.bin, 'gemini');
  assert.ok(extraReport.argv.includes('--skip-trust'), JSON.stringify(extraReport.argv));

  const gemWt = await startAndRead({ projectId: project.id, name: 'gemini task', agent: 'gemini', prompt: 'check repo', permission: 'auto' });
  assert.strictEqual(gemWt.report.bin, 'gemini');
  assert.strictEqual(gemWt.report.cwd, gemWt.ws.path);
  assert.ok(gemWt.report.argv.includes('--skip-trust'), `expected --skip-trust in ${JSON.stringify(gemWt.report.argv)}`);
  assertHomeUntouched();

  // 2. Project checkouts (kind: 'main') and folders opened directly (kind: 'dir') are NOT trusted,
  // even when a 'dir' workspace points straight at an existing worktree folder.
  const mainAgy = await startAndRead({ projectId: project.id, kind: 'main', agent: 'antigravity' });
  assert.ok(!mainAgy.report.argv.includes('--settings'), JSON.stringify(mainAgy.report.argv));
  await app.post('/workspaces/delete', { id: mainAgy.ws.id });

  const mainGem = await startAndRead({ projectId: project.id, kind: 'main', agent: 'gemini' });
  assert.ok(!mainGem.report.argv.includes('--skip-trust'), JSON.stringify(mainGem.report.argv));
  await app.post('/workspaces/delete', { id: mainGem.ws.id });

  const dirAgy = await startAndRead({ kind: 'dir', path: 'plain-dir', agent: 'antigravity' });
  assert.ok(!dirAgy.report.argv.includes('--settings'), JSON.stringify(dirAgy.report.argv));
  await app.post('/workspaces/delete', { id: dirAgy.ws.id });

  const dirOnWt = await startAndRead({ kind: 'dir', path: P.relative(box.root, agyWt.ws.path), agent: 'gemini' });
  assert.ok(!dirOnWt.report.argv.includes('--skip-trust'), JSON.stringify(dirOnWt.report.argv));
  await app.post('/workspaces/delete', { id: dirOnWt.ws.id });

  // 3. After deleting the worktrees, the folders are gone and HOME trust files remain untouched.
  for (const id of [agyWt.ws.id, gemWt.ws.id]) {
    const del = await app.post('/workspaces/delete', { id, deleteBranch: true });
    assert.strictEqual(del.status, 200, del.text);
  }
  assert.ok(!fs.existsSync(agyWt.ws.path));
  assert.ok(!fs.existsSync(gemWt.ws.path));
  assertHomeUntouched();
  await app.close();

  // 4. With GHOSTDEV_TRUST_WORKTREES=off, worktrees do not receive the trust flags either.
  const appOff = await box.boot({ PATH: testPath, GHOSTDEV_TRUST_WORKTREES: 'off' });
  const projectsOff = await appOff.get('/projects');
  const projOff = projectsOff[0];

  const offAgyRes = await appOff.post('/workspaces/create', { projectId: projOff.id, name: 'off agy', agent: 'antigravity' });
  assert.strictEqual(offAgyRes.status, 200, offAgyRes.text);
  const offAgyWs = await appOff.status(offAgyRes.json.id, 'ready');
  const offAgyReport = await box.fakeReport((await appOff.workspace(offAgyWs.id)).sessions.at(-1));
  assert.ok(!offAgyReport.argv.includes('--settings'), JSON.stringify(offAgyReport.argv));

  const offGemRes = await appOff.post('/workspaces/create', { projectId: projOff.id, name: 'off gem', agent: 'gemini' });
  assert.strictEqual(offGemRes.status, 200, offGemRes.text);
  const offGemWs = await appOff.status(offGemRes.json.id, 'ready');
  const offGemReport = await box.fakeReport((await appOff.workspace(offGemWs.id)).sessions.at(-1));
  assert.ok(!offGemReport.argv.includes('--skip-trust'), JSON.stringify(offGemReport.argv));

  assertHomeUntouched();
  await appOff.close();
});
