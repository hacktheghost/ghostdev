'use strict';
// Crews the user can start from, built from the role catalogue. `focus` says what the role does
// in this particular crew; it is added after the catalogue's instructions.

// [role, name, focus, fields]; the first one leads.
const TEMPLATES = [
  {
    id: 'feature-squad', domain: 'software', name: 'Feature squad',
    description: 'A lead who plans and integrates, a builder, a reviewer and a tester.',
    limits: { maxActive: 4, maxDepth: 1, maxSpawnsPerMission: 8 },
    members: [
      ['lead', 'lead', 'Have the builder implement, then the reviewer and the tester work on the merged result before you report.'],
      ['builder', 'builder'], ['reviewer', 'reviewer'], ['tester', 'tester']
    ]
  },
  {
    id: 'bugfix-pair', domain: 'software', name: 'Bug-fix pair',
    description: 'An investigator who finds the cause and checks the result, and a fixer.',
    limits: { maxActive: 2, maxDepth: 1, maxSpawnsPerMission: 3 },
    members: [
      ['lead', 'investigator', 'Reproduce the bug, ideally with a failing test, and find why it happens before anything is changed. ' +
        'Delegate the fix with the reproduction and the cause; when it is back, merge it and confirm the reproduction passes.'],
      ['builder', 'fixer', 'See the reproduction fail on your branch before changing anything, fix the cause rather than the symptom and keep a regression test.']
    ]
  },
  {
    id: 'research-docs', domain: 'core', name: 'Research and docs',
    description: 'A writer who owns the document and a researcher who gets the facts.',
    limits: { maxActive: 2, maxDepth: 1, maxSpawnsPerMission: 6 },
    members: [
      ['writer', 'writer', 'You own the document: fix its question and reader first, send the researcher for the facts, then write it yourself.'],
      ['researcher', 'researcher']
    ]
  },
  {
    id: 'quality-8d', domain: 'manufacturing', name: 'Quality / 8D team',
    description: 'Contain a quality problem, find its root cause and prevent it, following the eight disciplines.',
    limits: { maxActive: 4, maxDepth: 1, maxSpawnsPerMission: 8 },
    members: [
      ['lean', '8d-lead', 'Run the problem as an 8D report: team, problem statement, containment, root cause, corrective actions, ' +
        'verification, prevention and closure. Keep one document with all eight and say which steps still lack evidence.'],
      ['quality', 'quality', 'Own the problem statement, containment and the verification that the corrective action works.'],
      ['process', 'process', 'Own the root cause analysis of the process and the corrective actions on it.'],
      ['maintenance', 'maintenance', 'Check equipment condition and history as possible causes, and the preventive actions on it.']
    ]
  },
  {
    id: 'ma-diligence', domain: 'ma', name: 'M&A due diligence',
    description: 'Financial, tax, commercial and technology diligence on a target, consolidated by a lead.',
    limits: { maxActive: 5, maxDepth: 1, maxSpawnsPerMission: 10 },
    members: [
      ['diligence', 'dd-lead', 'Split the diligence into workstreams, keep one findings list by materiality, and reconcile figures that disagree between workstreams.'],
      ['fin-analyst', 'financial'], ['tax', 'tax'], ['commercial-dd', 'commercial'], ['it-dd', 'technology']
    ]
  },
  {
    id: 'contract-review', domain: 'legal', name: 'Contract review',
    description: 'Review a contract or a set of them: commercial terms, compliance and privacy.',
    limits: { maxActive: 4, maxDepth: 1, maxSpawnsPerMission: 6 },
    members: [
      ['lead', 'review-lead', 'Assign the documents and clauses, then consolidate one issues list with severity, proposed wording and what a lawyer must decide. ' +
        'This is preparation for a qualified person, not legal advice: say so in the report.'],
      ['contracts', 'contracts'], ['compliance', 'compliance'], ['privacy', 'privacy']
    ]
  },
  {
    id: 'security-assessment', domain: 'cyber', name: 'Security assessment',
    description: 'A red-team lead, a penetration tester, an application security engineer and a reviewer.',
    limits: { maxActive: 4, maxDepth: 1, maxSpawnsPerMission: 6 },
    members: [
      ['red-team', 'redteam-lead', 'Agree the scope before anything is tested: assess only what the mission names and the user owns or is authorised to test, ' +
        'with nothing destructive and nothing against third parties. Consolidate the findings by severity, each with evidence and a fix.'],
      ['pentester', 'pentester', 'Test only inside the scope the lead gave you; stop and ask when a test could break something or reach outside it.'],
      ['appsec', 'appsec'],
      ['reviewer', 'reviewer', 'Check that each finding is reproducible from its evidence, rated consistently and has a fix that works.']
    ]
  },
  {
    id: 'network-change', domain: 'network', name: 'Network change',
    description: 'Design, prepare and check a network change with its rollback.',
    limits: { maxActive: 3, maxDepth: 1, maxSpawnsPerMission: 4 },
    members: [
      ['net-architect', 'net-lead', 'Deliver one change plan: current state, design, ordered steps, checks after each step and the rollback. ' +
        'Prepare configuration as files: do not apply anything to live equipment unless the user asked for that.'],
      ['net-engineer', 'net-engineer'], ['firewall', 'firewall']
    ]
  },
  {
    id: 'social-media', domain: 'marketing', name: 'Social media team',
    description: 'Plan a campaign, write its pieces and prepare how to answer the community.',
    limits: { maxActive: 4, maxDepth: 1, maxSpawnsPerMission: 8 },
    members: [
      ['social', 'social-lead', 'Fix the goal, audience, channels and calendar first, then delegate the pieces and keep one voice across them. ' +
        'Everything is a draft for the user: publish and send nothing yourself.'],
      ['content', 'content'], ['copywriter', 'copywriter'], ['community', 'community']
    ]
  }
];

const warned = new Set();

// A template needs every role it names; one that cannot be built is left out, and said once.
function complete(t, roles) {
  const missing = t.members.map((m) => m[0]).filter((role) => !roles.get(role));
  const said = `template ${t.id} skipped: the role catalogue has no ${missing.join(', ')}`;
  if (missing.length && !warned.has(said)) {
    warned.add(said);
    console.error(`[crews] ${said}`);
  }
  return !missing.length;
}

// The templates as `POST /crews/create` takes them.
function templates(roles) {
  return TEMPLATES.filter((t) => complete(t, roles)).map((t) => ({
    id: t.id, domain: t.domain, name: t.name, description: t.description, limits: Object.assign({}, t.limits),
    members: t.members.map(([role, name, focus], i) => {
      const r = roles.get(role);
      const instructions = [r.instructions, focus && `In this crew: ${focus}`].filter(Boolean).join('\n\n');
      return {
        name, role, agent: 'claude', model: null, permission: null, instructions, avatar: role,
        canSpawn: !!r.canSpawn, lead: i === 0
      };
    })
  }));
}

module.exports = { templates, TEMPLATES };
