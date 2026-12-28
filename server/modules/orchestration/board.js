'use strict';
// The task board of each project. Every change is synchronous, so a claim cannot be won twice.
const { newId, clip, refuser } = require('./common');

const STATUSES = ['todo', 'doing', 'blocked', 'review', 'done'];
const GATES = ['none', 'human'];
const MAX_TITLE = 200;
const MAX_TEXT = 8000;
const MAX_DEPS = 20;
const MAX_PER_PROJECT = 500;

// ctx: { app, valid, member(wsId, projectId) -> workspace, name(id), tell(from, to, text, code, params),
//        changed(task, previousStatus, actor), removed(task), beforeComplete(task, wsId),
//        delegated(task) -> an agent, not the user, is told when it is blocked }
// A task of a crew mission carries the mission's id: agents then only act on it when it is theirs.
function createBoard(ctx) {
  const { app, valid } = ctx;
  const refuse = refuser(app.HttpError);
  const tasks = new Map((app.store.get('tasks') || []).map((t) => [t.id, t]));
  const persist = () => app.store.set('tasks', [...tasks.values()]);

  const unfinished = (t) => t.dependsOn.filter((id) => tasks.has(id) && tasks.get(id).status !== 'done');
  const view = (t) => Object.assign({}, t, { dependsOn: t.dependsOn.slice(), blockedBy: unfinished(t) });
  const emit = (t) => app.events.emit('task', view(t));
  const dependents = (id) => [...tasks.values()].filter((t) => t.dependsOn.includes(id));

  // `project`: when given (agents), tasks of other projects do not exist.
  function find(id, project) {
    const t = typeof id === 'string' ? tasks.get(id) : null;
    if (!t || (project !== undefined && t.project !== project)) throw refuse(404, 'task.notFound', 'no such task');
    return t;
  }
  function checkVersion(t, version) {
    if (version === undefined || version === null || version === t.version) return;
    throw refuse(409, 'task.conflict', 'the task changed in the meantime; read it again', { conflict: true, task: view(t) });
  }
  function needDependencies(t) {
    const waiting = unfinished(t);
    if (waiting.length) throw refuse(409, 'task.dependencies', `waiting for ${waiting.join(', ')}`, { dependencies: waiting }, { ids: waiting });
  }
  // Would `id` depending on `deps` close a loop?
  function cycle(id, deps) {
    const seen = new Set();
    const queue = deps.slice();
    while (queue.length) {
      const next = queue.pop();
      if (next === id) return true;
      if (seen.has(next) || !tasks.has(next)) continue;
      seen.add(next);
      queue.push(...tasks.get(next).dependsOn);
    }
    return false;
  }
  function dependencyList(value, project, id) {
    const deps = valid.ids(value, 'dependsOn', MAX_DEPS);
    for (const dep of deps) {
      if (dep === id) throw refuse(400, 'task.selfDependency', 'a task cannot depend on itself', { cycle: true });
      if (!tasks.has(dep) || tasks.get(dep).project !== project) {
        throw refuse(400, 'task.unknownDependency', `no task ${dep} in this project`, { field: 'dependsOn' }, { id: dep });
      }
    }
    if (id && cycle(id, deps)) throw refuse(400, 'task.cycle', 'these dependencies form a cycle', { cycle: true });
    return deps;
  }
  function gateOf(value) {
    if (value === undefined || value === null) return 'none';
    if (!GATES.includes(value)) throw refuse(400, 'task.gate', 'gate must be none or human', { field: 'gate' }, { values: GATES });
    return value;
  }

  // Save a change and tell everyone it concerns. `actor`: 'human' or a workspace id.
  function commit(t, actor, fields) {
    const before = t.status;
    const wasDone = before === 'done';
    Object.assign(t, fields, { updatedAt: Date.now(), version: t.version + 1 });
    persist();
    emit(t);
    ctx.changed(view(t), before, actor);
    if (wasDone === (t.status === 'done')) return view(t);
    for (const d of dependents(t.id)) {
      emit(d);
      if (t.status === 'done' && d.assignee && d.status === 'todo' && !unfinished(d).length) {
        ctx.tell(actor, d.assignee, `Task ${d.id} "${clip(d.title, 80)}" is ready now. Claim it: ghostdev task claim ${d.id}`,
          'task.ready', { task: d.id, title: d.title });
      }
    }
    return view(t);
  }

  function announceAssignment(t, actor) {
    if (t.assignee && t.assignee !== actor && t.status === 'todo') {
      ctx.tell(actor, t.assignee, `You were assigned task ${t.id} "${clip(t.title, 80)}". Read it with: ghostdev task show ${t.id}`,
        'task.assigned', { task: t.id, title: t.title });
    }
  }

  // Keep the board bounded: the oldest finished task nothing depends on makes room.
  function makeRoom(project) {
    const own = [...tasks.values()].filter((t) => t.project === project);
    if (own.length < MAX_PER_PROJECT) return;
    const old = own.filter((t) => t.status === 'done' && !dependents(t.id).length).sort((a, b) => a.updatedAt - b.updatedAt)[0];
    if (!old) throw refuse(409, 'task.boardFull', `the board is full (${MAX_PER_PROJECT} tasks); delete some`, { limit: true }, { max: MAX_PER_PROJECT });
    tasks.delete(old.id);
    app.events.emit('task-removed', { id: old.id, project });
  }

  // Common to release, complete and block: the task must still be open.
  function needOpen(t) {
    if (t.status === 'done' || t.status === 'review') {
      throw refuse(409, 'task.closed', `the task is already in ${t.status}`, { taskStatus: t.status }, { status: t.status });
    }
  }
  const onMission = (t) => refuse(409, 'task.mission', 'that task belongs to a crew mission: only whoever it was given to works on it', { mission: t.mission }, { task: t.id });

  // Whether `by` (a workspace, or null for the user) may finish this task now.
  function completable(by, body, project) {
    const t = find(body.id, project);
    checkVersion(t, body.version);
    if (by && t.assignee && t.assignee !== by) throw refuse(403, 'task.otherWorkspace', 'the task belongs to another workspace', { notAssignee: true });
    needOpen(t);
    if (by && (t.assignee !== by || t.status === 'todo')) {
      throw refuse(409, 'task.notClaimed', `claim it first: ghostdev task claim ${t.id}`, { notClaimed: true }, { task: t.id });
    }
    needDependencies(t);
    if (by) ctx.beforeComplete(view(t), by);
    return t;
  }

  return {
    view,
    find,
    list(project) {
      return [...tasks.values()].filter((t) => !project || t.project === project)
        .sort((a, b) => a.createdAt - b.createdAt).map(view);
    },

    completable: (by, body, project) => view(completable(by, body, project)),

    // actor: 'human' or a workspace id. `extra` is the server's: { mission }.
    create(actor, project, body, extra = {}) {
      const title = valid.title(body.title, 'title', MAX_TITLE);
      const text = valid.text(body.body, 'body', { max: MAX_TEXT });
      const gate = gateOf(body.gate);
      const dependsOn = dependencyList(body.dependsOn, project, null);
      const assignee = body.assignee ? ctx.member(body.assignee, project).id : null;
      makeRoom(project);
      const now = Date.now();
      const t = {
        id: newId(), project, title, body: text, status: 'todo', assignee, dependsOn, gate,
        createdBy: actor, createdAt: now, updatedAt: now, result: '', version: 1, approvedAt: null, mission: extra.mission || null
      };
      tasks.set(t.id, t);
      persist();
      emit(t);
      ctx.changed(view(t), null, actor);
      announceAssignment(t, actor);
      return view(t);
    },

    // The user's edits (board UI). Status changes obey dependencies and the gate.
    update(body) {
      const t = find(body.id);
      checkVersion(t, body.version);
      const next = {};
      if (body.title !== undefined) next.title = valid.title(body.title, 'title', MAX_TITLE);
      if (body.body !== undefined) next.body = valid.text(body.body, 'body', { max: MAX_TEXT });
      if (body.result !== undefined) next.result = valid.text(body.result, 'result', { max: MAX_TEXT });
      if (body.gate !== undefined) next.gate = gateOf(body.gate);
      if (body.dependsOn !== undefined) next.dependsOn = dependencyList(body.dependsOn, t.project, t.id);
      if (body.assignee !== undefined) next.assignee = body.assignee ? ctx.member(body.assignee, t.project).id : null;
      if (body.status !== undefined && !STATUSES.includes(body.status)) {
        throw refuse(400, 'task.status', `status must be one of ${STATUSES.join(', ')}`, { field: 'status' }, { values: STATUSES });
      }
      const status = body.status === undefined ? t.status : body.status;
      const after = Object.assign({}, t, next, { status });
      if (['doing', 'review', 'done'].includes(status) && (status !== t.status || next.dependsOn)) needDependencies(after);
      if (status === 'done' && after.gate === 'human' && t.status !== 'done') {
        throw refuse(409, 'task.needsApproval', 'this task needs your approval: send it to review and approve it', { gate: true });
      }
      next.status = status;
      if (status !== 'done') next.approvedAt = null;
      const assigned = next.assignee && next.assignee !== t.assignee;
      const out = commit(t, 'human', next);
      if (assigned) announceAssignment(t, 'human');
      return out;
    },

    claim(actor, body, project) {
      const t = find(body.id, project);
      checkVersion(t, body.version);
      // `project` is given by agents only; the user may put anybody on anything.
      if (project !== undefined && t.mission && t.assignee !== actor) throw onMission(t);
      if (t.assignee && t.assignee !== actor) {
        throw refuse(409, 'task.claimed', `already claimed by ${ctx.name(t.assignee)} (${t.assignee})`,
          { claimed: true, assignee: t.assignee }, { assignee: t.assignee, name: ctx.name(t.assignee) });
      }
      needOpen(t);
      needDependencies(t);
      if (t.status === 'doing' && t.assignee === actor) return view(t);
      return commit(t, actor, { assignee: actor, status: 'doing' });
    },

    // `by`: the workspace releasing its own task, or null for the user.
    release(by, body, project) {
      const t = find(body.id, project);
      checkVersion(t, body.version);
      if (by && t.mission) throw onMission(t);
      if (by && t.assignee !== by) throw refuse(403, 'task.notAssignee', 'only its assignee can release a task', { notAssignee: true });
      needOpen(t);
      return commit(t, by || 'human', { assignee: null, status: 'todo' });
    },

    complete(by, body, project) {
      const t = completable(by, body, project);
      const result = valid.text(body.result, 'result', { max: MAX_TEXT }) || t.result;
      const status = t.gate === 'human' ? 'review' : 'done';
      const out = commit(t, by || 'human', { status, result });
      if (status === 'review') {
        app.notify({
          level: 'attention', workspaceId: t.assignee, title: `Review: ${clip(t.title, 100)}`, body: clip(result || 'A task is waiting for your approval.', 200),
          code: 'task.review', params: { task: t.id, title: t.title, result: clip(result, 200) }
        });
      }
      return out;
    },

    block(by, body, project) {
      const t = find(body.id, project);
      checkVersion(t, body.version);
      if (t.assignee !== by) throw refuse(403, 'task.notAssignee', 'claim the task before blocking it', { notAssignee: true });
      needOpen(t);
      const reason = valid.text(body.reason, 'reason', { max: MAX_TEXT, required: true });
      const was = t.status;
      const out = commit(t, by, { status: 'blocked', result: reason });
      if (was !== 'blocked') {
        app.notify({
          level: ctx.delegated(out) ? 'info' : 'attention', workspaceId: by, title: `Blocked: ${clip(t.title, 100)}`, body: clip(reason, 200),
          code: 'task.blocked', params: { task: t.id, title: t.title, reason: clip(reason, 200) }
        });
      }
      return out;
    },

    // The user's verdict on a task in review.
    approve(body) {
      const t = find(body.id);
      checkVersion(t, body.version);
      if (t.status !== 'review') throw refuse(409, 'task.notReview', 'only a task in review can be approved or rejected', { notReview: true });
      const note = valid.text(body.note, 'note', { max: 2000 });
      const reject = body.reject === true;
      if (!reject) needDependencies(t);
      const out = commit(t, 'human', reject ? { status: t.assignee ? 'doing' : 'todo' } : { status: 'done', approvedAt: Date.now() });
      if (t.assignee) {
        ctx.tell('human', t.assignee, `Task ${t.id} "${clip(t.title, 80)}" was ${reject ? 'sent back' : 'approved'}${note ? `: ${note}` : '.'}`,
          reject ? 'task.rejected' : 'task.approved', { task: t.id, title: t.title, note });
      }
      return out;
    },

    remove(body) {
      const t = find(body.id);
      checkVersion(t, body.version);
      const waiting = dependents(t.id);
      tasks.delete(t.id);
      for (const d of waiting) {
        d.dependsOn = d.dependsOn.filter((id) => id !== t.id);
        d.version++;
        d.updatedAt = Date.now();
        emit(d);
      }
      persist();
      app.events.emit('task-removed', { id: t.id, project: t.project });
      ctx.removed(view(t));
      return { ok: true };
    },

    // ---- the server's own changes (crew missions) ----

    // Hand a task to a workspace. `actor` is who caused it; nobody is told here.
    assign(id, ws, status, actor) {
      const t = tasks.get(id);
      return t ? commit(t, actor, { assignee: ctx.member(ws, t.project).id, status }) : null;
    },
    set(id, fields, actor) {
      const t = tasks.get(id);
      return t ? commit(t, actor, fields) : null;
    },
    // Take away a task that was never started; no one is asked.
    drop(id) {
      const t = tasks.get(id);
      if (!t) return;
      tasks.delete(id);
      for (const d of dependents(id)) {
        d.dependsOn = d.dependsOn.filter((x) => x !== id);
        d.version++;
        emit(d);
      }
      persist();
      app.events.emit('task-removed', { id, project: t.project });
    },

    // A workspace was archived or deleted: its open tasks are free again.
    abandon(ws) {
      for (const t of tasks.values()) {
        if (t.assignee === ws && ['todo', 'doing', 'blocked'].includes(t.status)) commit(t, 'human', { assignee: null, status: 'todo' });
      }
    },
    assignees: () => new Set([...tasks.values()].map((t) => t.assignee).filter(Boolean)),
    dropProject(project) {
      let dropped = false;
      for (const t of [...tasks.values()].filter((x) => x.project === project)) {
        tasks.delete(t.id);
        dropped = true;
        app.events.emit('task-removed', { id: t.id, project });
      }
      if (dropped) persist();
    }
  };
}

module.exports = { createBoard, STATUSES };
