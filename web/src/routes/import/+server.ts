import { convertCsv, csvSubject } from '#lib/server/csv.ts';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async (event) => {
  const subject = await csvSubject(event, 'import');
  return convertCsv(event, subject, 'import', event.request.body);
};
