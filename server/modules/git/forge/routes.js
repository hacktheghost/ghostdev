'use strict';
// The pull request and issue routes. They validate input, cache reads for a moment and call the
// repository's provider (index.js); nothing here is specific to GitHub.
const { openRepo } = require('../repo');
const { forgeOf, requireForge } = require('./index');
const { checksPrompt, commentsPrompt } = require('./prompts');
const { issueSeed, pullRequestSeed } = require('./seed');

const SMALL_BODY = 64 * 1024;
const PROMPT_BODY = 512 * 1024; // a 64 KB prompt, however escaped
const PR_MS = 15 * 1000;
const LIST_MS = 30 * 1000;
const LOG_MS = 5 * 60 * 1000; // the log of a finished job does not change
const CACHE_ENTRIES = 300;
const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;
const MAX_SEARCH = 256;
const MAX_LOGS = 5;

// Results kept for a while, per repository. Requests for the same thing share one run.
function createCache() {
  const entries = new Map(); // key -> { at, value: Promise }
  return {
    get(repo, key, ttl, compute) {
      const id = JSON.stringify([repo.commonDir, ...key]);
      const hit = entries.get(id);
      if (hit && !repo.since && Date.now() - hit.at < ttl) return hit.value;
      const entry = { at: Date.now(), value: compute() };
      entries.delete(id);
      entries.set(id, entry);
      entry.value.catch(() => { if (entries.get(id) === entry) entries.delete(id); }); // failures are not kept
      if (entries.size > CACHE_ENTRIES) entries.delete(entries.keys().next().value);
      return entry.value;
    },
    drop(repo) {
      const prefix = JSON.stringify([repo.commonDir]).slice(0, -1);
      for (const id of entries.keys()) if (id.startsWith(prefix)) entries.delete(id);
    }
  };
}

// ---- input -----------------------------------------------------------------------------------

const bad = (repo, message, code, params = {}) => repo.fail(400, message, { code, params });

// A pull request number from a query string or a JSON body; null when absent.
function numberOf(repo, value, required) {
  if (value === undefined || value === null || value === '') {
    if (required) throw bad(repo, 'number is required', 'pr.badNumber');
    return null;
  }
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !/^[1-9]\d{0,9}$/.test(text)) throw bad(repo, 'number must be a positive integer', 'pr.badNumber');
  return Number(text);
}

function listOptions(repo, query, states) {
  const state = query.get('state') || 'open';
  if (!states.includes(state)) throw bad(repo, `state must be one of: ${states.join(', ')}`, 'forge.badState', { values: states });
  const limitText = query.get('limit');
  if (limitText !== null && !/^\d{1,3}$/.test(limitText)) throw bad(repo, 'limit must be a number', 'forge.badLimit', { max: MAX_LIMIT });
  const limit = limitText === null ? DEFAULT_LIMIT : Number(limitText);
  if (limit < 1 || limit > MAX_LIMIT) throw bad(repo, `limit must be between 1 and ${MAX_LIMIT}`, 'forge.badLimit', { max: MAX_LIMIT });
  const search = (query.get('q') || '').trim();
  if (search.length > MAX_SEARCH || /[\0-\x1f\x7f]/.test(search)) throw bad(repo, `q must be one line of at most ${MAX_SEARCH} characters`, 'forge.badSearch', { max: MAX_SEARCH });
  return { state, limit, search };
}

// ---- routes ----------------------------------------------------------------------------------

function register(app, ctx) {
  const cache = createCache();
  ctx.forgeCache = cache; // dropped by whatever else changes a pull request (github.js)

  // A project stands in for a workspace where there is none yet (starting one from an issue).
  async function openProject(id, since) {
    const project = typeof id === 'string' && id ? await app.projects.get(id) : null;
    if (!project) throw ctx.fail(404, 'no such project', { code: 'forge.noProject', params: {} });
    const ws = { id: `project:${project.id}`, projectId: project.id, name: project.name, kind: 'main', path: project.path,
      branch: null, base: project.defaultBase || null, status: 'ready' };
    const scoped = Object.create(ctx);
    scoped.app = Object.create(app);
    scoped.app.workspaces = { get: () => ws, path: () => project.path };
    return openRepo(scoped, ws.id, since);
  }
  function open(ws, project, since) {
    if (ws && project) throw ctx.fail(400, 'give ws or project, not both', { code: 'forge.badTarget', params: {} });
    return project ? openProject(project, since) : ctx.open(ws, since);
  }

  const get = (path, handler) => app.route('GET', path, async (req, res, query) => {
    const since = query.get('fresh') === '1' ? ctx.reads.now() : 0;
    return handler(await open(query.get('ws'), query.get('project'), since), query);
  });
  const post = (path, handler) => app.route('POST', path, async (req) => {
    const body = await app.readJson(req, SMALL_BODY);
    const repo = await open(body.ws, body.project);
    // Queued with pushes and fetches of the repository; the UI is told to refresh afterwards.
    return ctx.network(repo, () => handler(repo, body));
  });

  // Not queued: creating a workspace is the core's business and has its own locks.
  const create = (path, handler) => app.route('POST', path, async (req) => {
    const body = await app.readJson(req, PROMPT_BODY);
    return handler(await open(body.ws, body.project), body);
  });

  // Creates the workspace a seed describes. The caller chooses the agent and may replace the
  // name and the prompt; everything about the branch comes from the seed.
  async function createFrom(repo, seed, body) {
    if (!repo.ws.projectId) throw repo.fail(409, 'this workspace does not belong to a project', { code: 'forge.noProject', params: {} });
    const request = { projectId: repo.ws.projectId };
    for (const [key, value] of Object.entries(seed.create)) if (value !== null && value !== undefined) request[key] = value;
    for (const key of ['name', 'prompt', 'agent', 'permission', 'model', 'parentId']) if (body[key] !== undefined && body[key] !== null) request[key] = body[key];
    const workspace = await app.workspaces.create(request);
    return { provider: seed.provider, source: seed.source, workspace };
  }

  // The pull request `number`, or the one of the checked out branch; null when there is none.
  async function loadPr(repo, provider, number) {
    const branch = number ? null : await repo.branch();
    if (!number && !branch) return null;
    return cache.get(repo, ['pr', number || `branch:${branch}`], PR_MS, () => provider.pullRequest(repo, number));
  }
  async function needPr(repo, provider, number) {
    const pr = await loadPr(repo, provider, number);
    if (!pr) throw repo.fail(404, 'this branch has no pull request', { code: 'pr.none', params: {} });
    return pr;
  }
  const loadThreads = (repo, provider, pr) => cache.get(repo, ['threads', pr.number], PR_MS, () => provider.reviewThreads(repo, pr));

  // GET /git/forge: which provider serves the repository and whether it can be used.
  get('/git/forge', async (repo, query) => {
    const { provider, remotes } = await forgeOf(repo);
    if (!provider) return { provider: null, name: null, cli: null, available: false, capabilities: [] };
    const installed = !provider.cli || !!provider.cliPath(repo);
    const info = { provider: provider.id, name: provider.name, cli: provider.cli, available: installed, capabilities: provider.capabilities,
      mergeMethods: provider.mergeMethods, issueStates: provider.issueStates, pullRequestStates: provider.pullRequestStates };
    if (query.get('session') === '1') info.signedIn = installed ? await provider.signedIn(repo, remotes) : null;
    return info;
  });

  // GET /git/pr/status: the pull request with its checks, reviews and review threads.
  get('/git/pr/status', async (repo, query) => {
    const number = numberOf(repo, query.get('number'));
    if (!(await forgeOf(repo)).provider) return { provider: null, pr: null, threads: null, partial: [] };
    const { provider } = await requireForge(repo, 'pullRequests');
    const pr = await loadPr(repo, provider, number);
    if (!pr) return { provider: provider.id, pr: null, threads: null, partial: [] };
    // The threads come from a second request: without them the rest is still worth showing.
    let threads = null;
    const partial = [];
    if (provider.capabilities.includes('reviewThreads')) {
      try { threads = await loadThreads(repo, provider, pr); }
      catch (e) {
        if (!e.status) throw e;
        partial.push({ part: 'threads', error: e.message, code: (e.extra && e.extra.code) || null });
      }
    }
    return { provider: provider.id, pr, threads, partial };
  });

  get('/git/prs', async (repo, query) => {
    const { provider } = await requireForge(repo, 'pullRequests');
    const options = listOptions(repo, query, provider.pullRequestStates);
    const list = await cache.get(repo, ['prs', options], LIST_MS, () => provider.pullRequests(repo, options));
    return { provider: provider.id, ...list };
  });

  // GET /git/pr/prompt/checks: the failing checks as a prompt, with the end of each job's log.
  get('/git/pr/prompt/checks', async (repo, query) => {
    const number = numberOf(repo, query.get('number'));
    const { provider } = await requireForge(repo, 'checks');
    const pr = await needPr(repo, provider, number);
    const failing = pr.checks.items.filter((check) => check.state === 'failing');
    const wantLogs = query.get('logs') !== '0' && provider.capabilities.includes('checkLogs');
    let budget = MAX_LOGS;
    const logs = await Promise.all(failing.map((check) => {
      if (!wantLogs || !check.job || budget-- <= 0) return null;
      // A log that cannot be read (expired, no permission) leaves the check without one.
      return cache.get(repo, ['log', check.job.id], LOG_MS, () => provider.checkLog(repo, pr, check)).catch(() => null);
    }));
    const prompt = checksPrompt(provider, pr, failing, logs);
    return {
      provider: provider.id, pr: { number: pr.number, title: pr.title, url: pr.url, head: pr.head, headSha: pr.headSha },
      count: failing.length, pending: pr.checks.pending, text: prompt.text, truncated: prompt.truncated,
      checks: failing.map((check, i) => ({ name: check.name, workflow: check.workflow, conclusion: check.conclusion, url: check.url, log: !!logs[i] }))
    };
  });

  // GET /git/pr/prompt/comments: the unresolved review comments as a prompt.
  get('/git/pr/prompt/comments', async (repo, query) => {
    const number = numberOf(repo, query.get('number'));
    const { provider } = await requireForge(repo, 'reviewThreads');
    const pr = await needPr(repo, provider, number);
    const threads = await loadThreads(repo, provider, pr);
    const prompt = commentsPrompt(provider, pr, threads.items, pr.reviews);
    return {
      provider: provider.id, pr: { number: pr.number, title: pr.title, url: pr.url, head: pr.head, headSha: pr.headSha },
      count: prompt.count, text: prompt.text, truncated: prompt.truncated || threads.truncated
    };
  });

  get('/git/pr/workspace', async (repo, query) => {
    const number = numberOf(repo, query.get('number'), true);
    const { provider, remotes } = await requireForge(repo, 'pullRequests');
    return pullRequestSeed(repo, provider, remotes, await needPr(repo, provider, number));
  });

  // POST /git/pr/workspace { number, agent?, permission?, model?, name?, prompt?, parentId? }
  create('/git/pr/workspace', async (repo, body) => {
    const number = numberOf(repo, body.number, true);
    const { provider, remotes } = await requireForge(repo, 'pullRequests');
    const pr = await provider.pullRequest(repo, number); // not from the cache: the head may have moved
    const seed = await pullRequestSeed(repo, provider, remotes, pr);
    if (seed.blocked) throw repo.fail(409, seed.blocked.message, { code: seed.blocked.code, params: seed.blocked.params });
    return createFrom(repo, seed, body);
  });

  // POST /git/pr/merge { method, auto?, sha?, number? }
  post('/git/pr/merge', async (repo, body) => {
    const number = numberOf(repo, body.number);
    const { provider } = await requireForge(repo, 'merge');
    if (typeof body.method !== 'string' || !provider.mergeMethods.includes(body.method)) {
      throw bad(repo, `method must be one of: ${provider.mergeMethods.join(', ')}`, 'pr.badMethod', { values: provider.mergeMethods });
    }
    if (body.auto !== undefined && typeof body.auto !== 'boolean') throw bad(repo, 'auto must be true or false', 'pr.badAuto');
    if (body.sha !== undefined && (typeof body.sha !== 'string' || !/^[0-9a-f]{7,64}$/i.test(body.sha))) throw bad(repo, 'sha must be a commit id', 'pr.badSha');
    const auto = body.auto === true;
    if (auto && !provider.capabilities.includes('autoMerge')) {
      throw repo.fail(501, `${provider.name} has no auto-merge`, { code: 'forge.unsupported', params: { provider: provider.id, capability: 'autoMerge' } });
    }

    // Read now, not from the cache: the decision below is about the present state.
    const pr = await provider.pullRequest(repo, number);
    if (!pr) throw repo.fail(404, 'this branch has no pull request', { code: 'pr.none', params: {} });
    const params = { number: pr.number };
    const answer = (after, extra) => ({ provider: provider.id, merged: after.state === 'merged', auto: after.state === 'open' && !!after.autoMerge,
      queued: false, already: false, method: body.method, pr: after, ...extra });
    // Merging is not repeatable, so a retry of a request that went through reports success.
    if (pr.state === 'merged') return answer(pr, { already: true });
    if (pr.state !== 'open') throw repo.fail(409, 'the pull request is closed', { code: 'pr.closed', params });
    if (body.sha && !(pr.headSha || '').startsWith(body.sha.toLowerCase())) {
      throw repo.fail(409, 'the pull request has new commits: look at them, then merge again', { code: 'pr.headChanged', params: { ...params, head: pr.headSha } });
    }
    if (pr.draft) throw repo.fail(409, 'the pull request is a draft: mark it as ready first', { code: 'pr.draft', params });
    if (pr.conflicts && !auto) throw repo.fail(409, 'the pull request has conflicts with its base branch', { conflicts: true, code: 'pr.conflicts', params });

    let done;
    try { done = await provider.merge(repo, pr, { method: body.method, auto }); }
    finally { cache.drop(repo); ctx.prCache.delete(repo.id); }
    // What happened is read back; if that fails the merge still went through.
    const after = await provider.pullRequest(repo, pr.number).catch(() => null);
    if (after) return answer(after, { queued: after.state === 'open' && done.queued });
    return answer(Object.assign({}, pr, auto || done.queued ? {} : { state: 'merged' }), { auto: auto && !done.queued, queued: done.queued });
  });

  // POST /git/pr/auto-merge/disable { number? }
  post('/git/pr/auto-merge/disable', async (repo, body) => {
    const number = numberOf(repo, body.number);
    const { provider } = await requireForge(repo, 'autoMerge');
    const pr = await provider.pullRequest(repo, number);
    if (!pr) throw repo.fail(404, 'this branch has no pull request', { code: 'pr.none', params: {} });
    if (pr.state === 'open' && pr.autoMerge) {
      try { await provider.disableAutoMerge(repo, pr); }
      finally { cache.drop(repo); ctx.prCache.delete(repo.id); }
    }
    const after = pr.autoMerge ? await provider.pullRequest(repo, pr.number).catch(() => null) : pr;
    return { provider: provider.id, auto: false, pr: after || Object.assign({}, pr, { autoMerge: null }) };
  });

  // ---- issues ----

  const issueOf = async (repo, query) => {
    const { provider } = await requireForge(repo, 'issues');
    const id = provider.issueId(query.get('id'));
    if (!id) throw bad(repo, 'id is not an issue of this repository', 'issue.badId');
    return { provider, issue: await cache.get(repo, ['issue', id], LIST_MS, () => provider.issue(repo, id)) };
  };

  get('/git/issues', async (repo, query) => {
    const { provider } = await requireForge(repo, 'issues');
    const options = listOptions(repo, query, provider.issueStates);
    if (options.search && !provider.capabilities.includes('issueSearch')) {
      throw repo.fail(501, `${provider.name} cannot search issues here`, { code: 'forge.unsupported', params: { provider: provider.id, capability: 'issueSearch' } });
    }
    const list = await cache.get(repo, ['issues', options], LIST_MS, () => provider.issues(repo, options));
    return { provider: provider.id, ...list };
  });

  get('/git/issue', async (repo, query) => {
    const { provider, issue } = await issueOf(repo, query);
    return { provider: provider.id, issue };
  });

  get('/git/issue/workspace', async (repo, query) => {
    const { provider, issue } = await issueOf(repo, query);
    return issueSeed(repo, provider, issue);
  });

  // POST /git/issue/workspace { id, agent?, permission?, model?, name?, prompt?, parentId? }
  create('/git/issue/workspace', async (repo, body) => {
    const { provider } = await requireForge(repo, 'issues');
    const id = provider.issueId(body.id);
    if (!id) throw bad(repo, 'id is not an issue of this repository', 'issue.badId');
    return createFrom(repo, await issueSeed(repo, provider, await provider.issue(repo, id)), body);
  });
}

module.exports = { register };
