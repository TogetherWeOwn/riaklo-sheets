import { withinRateLimit } from 'suite-web-shell/edge-security';
import { redirect, type RequestEvent } from '@sveltejs/kit';
import { beginSignIn, finishSignIn, signOut } from '#lib/server/account.ts';
import { failRequest, preview } from '#lib/server/platform.ts';
import type { RequestHandler } from './$types';

async function checkSignInRate(event: RequestEvent, step: 'start' | 'callback') {
  const allowed = await withinRateLimit(event.locals.env.SIGNIN_RATE_LIMIT, event.request, step).catch(() => {
    failRequest(event, 503, 'Sign-in is temporarily unavailable.');
  });
  if (!allowed) {
    event.setHeaders({ 'retry-after': '60' });
    failRequest(event, 429, 'Too many sign-in requests. Try again in a minute.');
  }
}

export const POST: RequestHandler = async (event) => {
  if (!preview(event)) failRequest(event, 404, 'Page unavailable.');
  if (event.params.step === 'start') {
    await checkSignInRate(event, 'start');
    const url = await beginSignIn(event);
    redirect(303, url, { external: [event.locals.env.CORE_ISSUER ?? ''] });
  }
  if (event.params.step !== 'signout') failRequest(event, 404, 'Page unavailable.');
  signOut(event);
  redirect(303, '/');
};

export const GET: RequestHandler = async (event) => {
  if (!preview(event) || event.params.step !== 'callback') failRequest(event, 404, 'Page unavailable.');
  await checkSignInRate(event, 'callback');
  let destination = '/';
  try {
    await finishSignIn(event);
  } catch {
    destination = '/?signin=failed';
  }
  redirect(303, destination);
};
