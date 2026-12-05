import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = ({ locals }) => ({
  appName: locals.env.APP_NAME ?? ''
});
