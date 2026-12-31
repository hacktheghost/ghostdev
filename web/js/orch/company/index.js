// Companies in the shell: palette commands, the way from a notice to its company, and strings.
import { isOwner } from '../../core/role.js';
import * as store from '../../core/store.js';
import { addStrings, t } from '../../i18n/index.js';
import strings from '../../i18n/companies.js';
import { COMMANDS } from '../../app/commands.js';
import * as sidebar from '../../sidebar/index.js';
import * as tools from '../../sidebar/tools.js';
import { openers } from '../../workspaces/scope.js';
import { noticeOpeners } from '../../topbar/inbox.js';
import * as data from './data.js';
import { newCompany, openCompanies } from './home.js';

export const companyCommands = () => data.sorted().map((c) => ({ id: 'or:company:' + c.id, group: 'project', title: c.name, subtitle: t('or_coTitle'), icon: 'or-company', run: () => openCompanies(c.id) }));

export function initCompanies() {
  addStrings(strings);
  COMMANDS.push(
    // Somebody the server is shared with finds it only when there is one to see.
    { id: 'or.companies', title: () => t('or_coCmdOpen'), icon: 'or-company', run: () => openCompanies(), when: () => store.data.supported && (isOwner() || data.companies.size > 0) },
    { id: 'or.company.new', title: () => t('or_coNew'), icon: 'or-company', run: newCompany, when: () => store.data.supported },
  );
  noticeOpeners.push((n) => {
    if (!/^company\./.test(n.code || '') || !data.companies.has(n.params?.company)) return false;
    openCompanies(n.params.company);
    return true;
  });
  data.on('companies', () => tools.render());
  openers.company = openCompanies;
  Object.assign(sidebar.scopeCommands, { companies: () => openCompanies(), newCompany });
  data.start();
}
