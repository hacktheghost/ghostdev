'use strict';
// One prompt, several agents: a workspace per variant, compared side by side, one winner.
const { newId, clip, stateOf, refuser } = require('./common');

const MIN_VARIANTS = 2;
const MAX_VARIANTS = 8;
const MAX_GROUPS = 100;
const MAX_PROMPT = 64 * 1024;
const KEPT_PROMPT = 4000; // characters of the prompt kept with the group

function createFanout({ app, valid }) {
  const { HttpError } = app;
  const refuse = refuser(HttpError);
  const groups = new Map((app.store.get('fanout') || []).map((g) => [g.id, g]));
  const persist = () => app.store.set('fanout', [...groups.values()]);
  const view = (g) => structuredClone(g);
  const emit = (g) => app.events.emit('fanout', view(g));
  const building = new Set(); // groups whose workspaces are still being created

  function find(id) {
    const g = typeof id === 'string' ? groups.get(id) : null;
    if (!g) throw refuse(404, 'fanout.notFound', 'no such fan-out group');
    return g;
  }
  function remove(g) {
    if (!groups.delete(g.id)) return;
    persist();
    app.events.emit('fanout-removed', { id: g.id, project: g.project });
  }
  // Untag the members, then forget the group.
  function dissolve(g) {
    for (const m of g.members) if (app.workspaces.get(m.ws)) app.workspaces.setGroup(m.ws, null);
    remove(g);
  }
  function settled(g) {
    if (building.has(g.id)) throw refuse(409, 'fanout.creating', 'the group is still being created', { creating: true });
    return g;
  }

  function variantsOf(value) {
    if (!Array.isArray(value) || value.length < MIN_VARIANTS || value.length > MAX_VARIANTS) {
      throw refuse(400, 'fanout.variants', `variants must list ${MIN_VARIANTS} to ${MAX_VARIANTS} agents`, { field: 'variants' },
        { min: MIN_VARIANTS, max: MAX_VARIANTS });
    }
    return value.map((v) => {
      if (!v || typeof v !== 'object' || typeof v.agent !== 'string') {
        throw refuse(400, 'fanout.variantAgent', 'every variant needs an agent', { field: 'variants' });
      }
      return { agent: v.agent, model: v.model || null, permission: v.permission || null };
    });
  }

  async function create(body) {
    const project = app.projects.get(body.project);
    if (!project) throw refuse(404, 'project.notFound', 'no such project');
    const prompt = body.prompt;
    if (typeof prompt !== 'string' || !prompt.trim()) throw refuse(400, 'field.required', 'prompt is required', { field: 'prompt' }, { field: 'prompt' });
    if (Buffer.byteLength(prompt) > MAX_PROMPT || prompt.includes('\0')) {
      throw refuse(400, 'fanout.promptTooLong', 'prompt is too long (64 KB at most)', { field: 'prompt' }, { maxBytes: MAX_PROMPT });
    }
    const variants = variantsOf(body.variants).map((v) => Object.assign(v, { permission: v.permission || body.permission || null }));
    const name = valid.title(body.name || clip(prompt.trim().split('\n')[0], 40), 'name', 60);
    // Everything about the agents is checked before the first workspace exists.
    for (const v of variants) {
      try { await app.agents.check(v.agent, { prompt, model: v.model, permission: v.permission }); } catch (e) {
        if (e instanceof HttpError) e.extra = Object.assign({}, e.extra, { code: 'agent.invalid', params: { agent: v.agent, message: e.message } });
        throw e;
      }
    }

    // Room for all of them or for none (lib/guard).
    const room = app.machine.admit({ kind: 'workspace', agent: variants[0].agent, count: variants.length });
    if (!room.ok) throw refuse(409, room.code, room.message, { machine: { level: app.machine.level(), force: room.force } }, room.params);

    const g = { id: newId(), project: project.id, name, prompt: clip(prompt, KEPT_PROMPT), base: null, createdAt: Date.now(), winner: null, pickedAt: null, members: [] };
    groups.set(g.id, g);
    building.add(g.id);
    while (groups.size > MAX_GROUPS) dissolve(groups.values().next().value);
    let base = body.base || undefined;
    try {
      for (let i = 0; i < variants.length; i++) {
        const v = variants[i];
        const ws = await app.workspaces.create({
          projectId: project.id, kind: 'worktree', name: `${name} ${i + 1} ${v.agent}`, base,
          agent: v.agent, model: v.model || undefined, permission: v.permission || undefined, prompt
        }, { groupId: g.id });
        base = g.base = ws.base; // every variant starts from the same point
        g.members.push(Object.assign({ ws: ws.id }, v));
        persist();
      }
    } catch (e) {
      const created = g.members.map((m) => m.ws);
      remove(g);
      for (const id of created) {
        app.workspaces.setGroup(id, null);
        await app.workspaces.archive(id).catch((err) => console.error(`[orchestration] archive ${id}: ${err.message}`));
      }
      if (e instanceof HttpError && created.length) e.extra = Object.assign({}, e.extra, { created });
      throw e;
    } finally {
      building.delete(g.id);
    }
    emit(g);
    return view(g);
  }

  // The group with what each member is doing now, for a side-by-side comparison.
  async function detail(id) {
    const g = find(id);
    await app.workspaces.refreshStats(g.members.map((m) => m.ws));
    const sessions = await app.sessions.list();
    const out = view(g);
    for (const m of out.members) {
      const ws = app.workspaces.get(m.ws);
      const state = ws ? stateOf(sessions, m.ws) : null;
      const session = sessions.find((s) => s.workspaceId === m.ws && s.state === state);
      Object.assign(m, {
        workspace: ws, state, detail: (session && session.detail) || '',
        step: ws ? ws.step || null : null, git: ws ? ws.git : null, winner: g.winner === m.ws
      });
    }
    return out;
  }

  // Mark the winner; the others are archived, which keeps their folders and branches.
  async function pick(body) {
    const g = settled(find(body.id));
    if (!g.members.some((m) => m.ws === body.ws)) throw refuse(404, 'fanout.notMember', 'that workspace is not in this group', { member: false });
    if (g.winner) throw refuse(409, 'fanout.picked', 'a winner was already picked', { picked: true, winner: g.winner }, { winner: g.winner });
    const chosen = app.workspaces.get(body.ws);
    if (!chosen || chosen.status === 'archived') throw refuse(409, 'fanout.archived', 'the chosen workspace is archived', { archived: true });
    g.winner = body.ws;
    g.pickedAt = Date.now();
    persist();
    emit(g);
    const archived = [], failed = [];
    for (const m of g.members.filter((x) => x.ws !== body.ws)) {
      const ws = app.workspaces.get(m.ws);
      if (!ws || ws.status === 'archived') continue;
      try { await app.workspaces.archive(m.ws); archived.push(m.ws); }
      catch (e) { failed.push({ ws: m.ws, error: e.message }); }
    }
    return Object.assign(view(g), { archived, failed });
  }

  return {
    create, detail, pick,
    list: (project) => [...groups.values()].filter((g) => !project || g.project === project)
      .sort((a, b) => b.createdAt - a.createdAt).map(view),
    // Forget the grouping; the workspaces stay as they are.
    ungroup(body) {
      dissolve(settled(find(body.id)));
      return { ok: true };
    },
    memberRemoved(ws) {
      for (const g of [...groups.values()]) {
        const at = g.members.findIndex((m) => m.ws === ws);
        if (at < 0) continue;
        g.members.splice(at, 1);
        if (g.winner === ws) g.winner = g.pickedAt = null;
        if (!g.members.length && !building.has(g.id)) remove(g);
        else { persist(); emit(g); }
      }
    },
    memberIds: () => new Set([...groups.values()].flatMap((g) => g.members.map((m) => m.ws))),
    dropProject(project) {
      for (const g of [...groups.values()].filter((x) => x.project === project)) remove(g);
    }
  };
}

module.exports = { createFanout };
