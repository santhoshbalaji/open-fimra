import { translate } from './language';

const roleNames: Record<string, string> = {
  state_admin: 'State administrator', division_officer: 'Division officer', range_officer: 'Range officer',
  field_staff: 'Field staff', district_liaison: 'District liaison', community_caller: 'Community caller'
};

/** A role in plain words. */
export const roleName = (slug: string) => translate(roleNames[slug] ?? slug.replaceAll('_', ' '));
