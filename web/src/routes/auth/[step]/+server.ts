import { redirect } from '@sveltejs/kit';
import { beginSignIn, finishSignIn, signOut } from '#lib/server/account.ts';
import { failRequest, preview } from '#lib/server/platform.ts';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async (event) => {
  if (!preview(event)) failRequest(event, 404, 'Page unavailable.');
  if (event.params.step === 'start') redirect(303, await beginSignIn(event));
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
