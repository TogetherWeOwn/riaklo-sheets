import { supportIntakeHref } from 'suite-web-shell/support-navigation';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => ({
  intakeHref: supportIntakeHref(locals.env.SUPPORT_INTAKE_ENABLED, locals.env.SUPPORT_REPORT_ORIGIN)
});
