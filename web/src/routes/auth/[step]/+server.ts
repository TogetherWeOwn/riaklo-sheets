import { redirect } from '@sveltejs/kit';
import { beginSignIn, finishSignIn, signOut } from '#lib/server/account.ts';
import { failRequest, preview } from '#lib/server/platform.ts';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async (event) => {
  if (!preview(event)) failRequest(event, 404, 'Page unavailable.');
  if (event.params.step === 'start') {
    const url = await beginSignIn(event);
    redirect(303, url, { external: [event.locals.env.CORE_ISSUER ?? ''] });
  }
  if (event.params.step !== 'signout') failRequest(event, 404, 'Page unavailable.');
  signOut(event);
  redirect(303, '/');
};

export const GET: RequestHandler = async (event) => {
  if (!preview(event) || event.params.step !== 'callback') failRequest(event, 404, 'Page unavailable.');
  let destination = '/';
  try {
    await finishSignIn(event);
  } catch {
    destination = '/?signin=failed';
  }
  redirect(303, destination);
};
