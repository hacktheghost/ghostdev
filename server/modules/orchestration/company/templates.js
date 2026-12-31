'use strict';
// Companies to start from: the crews of each department and the objectives, all of it editable
// before anything is saved (POST /companies/setup). The crews are small on purpose: two agents
// at work and four started per mission.

const LIMITS = { maxActive: 2, maxDepth: 1, maxSpawnsPerMission: 4 };
const CHIEF = {
  key: 'direction', name: 'Direction', description: 'Decides what each department does next.', chief: true,
  members: [['strategy', 'chief', 'You are the chief of a small company of agents. Choose the few missions that move the objectives most, say no to the rest, and judge by evidence.']]
};

// departments: [key, crew name, remit, members: [role, name, focus]]; objectives: [title, measured by, priority, department]
const TEMPLATES = [
  {
    id: 'software-product', name: 'Software product company', purpose: 'Keep the product moving: small improvements that work, few bugs, and documentation that is true.',
    departments: [
      ['product', 'Product', 'Decides what is worth building, and writes it down so that it can be built.', [
        ['product', 'product-lead', 'Turn an objective into a short specification with acceptance criteria. Write documents, not code.'], ['designer', 'designer']]],
      ['engineering', 'Engineering', 'Builds and fixes, in small changes that come with tests.', [
        ['lead', 'eng-lead', 'Keep every change small enough to review in one sitting.'], ['builder', 'builder'], ['reviewer', 'reviewer']]],
      ['quality', 'Quality', 'Finds what is broken before users do, and proves it with a test.', [
        ['tester', 'qa-lead', 'Reproduce problems with failing tests. Report defects; fix only what a mission asks you to.'], ['qa-automation', 'automation']]],
      ['docs', 'Docs and release', 'Keeps the documentation true and the next release ready to ship.', [
        ['writer', 'docs-lead', 'Check each statement against the code. Prepare release notes and versions; the user is who releases.'], ['release', 'release']]]
    ],
    objectives: [
      ['The tests pass on the main branch, and take less time', 'The whole test suite passes in a clean checkout; its time is written down each cycle', 'high', 'quality'],
      ['Close the most painful known defects', 'Each known defect has a failing test, then a fix on a branch that makes it pass', 'high', 'engineering'],
      ['A short list of what to build next', 'One document with at most five candidates, each with who needs it and how to tell that it worked', 'normal', 'product'],
      ['The documentation says what the product does', 'Every command and setting in the docs was checked against the code in the last month', 'low', 'docs']
    ]
  },
  {
    id: 'content-studio', name: 'Content studio', purpose: 'Publishable drafts on a steady rhythm, with one voice and facts that were checked.',
    departments: [
      ['editorial', 'Editorial', 'Chooses the subjects and keeps the calendar and the voice.', [
        ['content', 'editor', 'Own the calendar and the style guide. Every piece needs a reader and a reason.'], ['seo', 'seo']]],
      ['writing', 'Writing', 'Writes the drafts, from researched facts.', [
        ['writer', 'writer', 'You own the draft: send the researcher for the facts first, and cite them.'], ['researcher', 'researcher'], ['copywriter', 'copywriter']]],
      ['distribution', 'Distribution', 'Prepares how each piece is announced. Publishes nothing.', [
        ['social', 'social-lead', 'Everything is a draft for the user: publish and send nothing yourself.'], ['community', 'community']]]
    ],
    objectives: [
      ['A calendar for the next four weeks', 'A calendar file with a subject, a reader and a date for each piece', 'high', 'editorial'],
      ['One finished draft every week', 'A draft in the drafts folder, with its sources, that the editor has reviewed', 'high', 'writing'],
      ['Each piece has its announcements ready', 'For every finished draft, announcement texts for the channels in the calendar', 'normal', 'distribution']
    ]
  },
  {
    id: 'homelab-operations', name: 'Homelab operations', purpose: 'A homelab that is documented, backed up and secure. Changes are prepared as files; the user applies them.',
    departments: [
      ['operations', 'Operations', 'Keeps the configuration in the repository in order, and prepares updates.', [
        ['ops', 'ops-lead', 'Work on files in the repository. Apply nothing to a live machine: prepare the change, its check and its rollback.'], ['reviewer', 'reviewer']]],
      ['network', 'Network and security', 'Reviews what is exposed, and prepares fixes.', [
        ['security', 'security-lead', 'Read configuration, scan nothing. Findings by severity, each with evidence and a fix prepared as a file.'], ['net-engineer', 'network']]],
      ['runbooks', 'Runbooks', 'Writes down how things are done, so that they can be done at 3 in the morning.', [
        ['writer', 'runbook-lead', 'A runbook is steps, checks and a way back. Mark what you could not verify.']]]
    ],
    objectives: [
      ['Every service has a backup with a restore that is written down', 'A table with each service, where its backup is, and the steps to restore it', 'high', 'operations'],
      ['Nothing is exposed by accident', 'A list of every exposed port and host name, with the reason for each', 'high', 'network'],
      ['A runbook for each thing that has failed before', 'One runbook per incident in the repository, with steps, checks and rollback', 'normal', 'runbooks']
    ]
  }
];

// As POST /companies/setup takes them; one whose roles are not all in the catalogue is left out.
function templates(roles) {
  const member = ([role, name, focus], i) => {
    const r = roles.get(role);
    return {
      name, role, agent: 'claude', model: null, permission: null, avatar: role, canSpawn: false, lead: i === 0,
      instructions: [r.instructions, focus && `In this company: ${focus}`].filter(Boolean).join('\n\n')
    };
  };
  const crew = (key, name, description, members) => ({ key, name, description, limits: Object.assign({}, LIMITS), members: members.map(member) });
  return TEMPLATES.filter((t) => t.departments.every((d) => d[3].every(([role]) => roles.get(role))) && roles.get(CHIEF.members[0][0])).map((t) => ({
    id: t.id, name: t.name, purpose: t.purpose, chief: CHIEF.key,
    crews: [crew(CHIEF.key, CHIEF.name, CHIEF.description, CHIEF.members), ...t.departments.map(([key, name, remit, members]) => crew(key, name, remit, members))],
    departments: t.departments.map(([key, name, remit]) => ({ crew: key, name, remit })),
    objectives: t.objectives.map(([title, result, priority, department]) => ({ title, result, priority, department }))
  }));
}

module.exports = { templates, TEMPLATES };
