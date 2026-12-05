import { validRequestId } from '../../../lib/support';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ url }) => {
  const requestId = url.searchParams.get('requestId') ?? '';
  return { requestId: validRequestId(requestId) ? requestId : '' };
};
