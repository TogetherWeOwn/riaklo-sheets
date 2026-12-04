import { fail, redirect } from '@sveltejs/kit';
import { parseSheet } from '#lib/sheet.ts';
import { readEditorForm } from '#lib/server/form.ts';
import { signedInSubject } from '#lib/server/account.ts';
import { sheetRequest, readSheet } from '#lib/server/sheet.ts';
import { failRequest, preview } from '#lib/server/platform.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
  const requestId = event.locals.requestId;
  if (!preview(event)) return { enabled: false, requestId };
  if (event.url.searchParams.get('signin') === 'failed') {
    failRequest(event, 400, 'Sign-in could not be completed. Return to the editor and try again.');
  }
  const subject = await signedInSubject(event);
  return { enabled: true, requestId, signedIn: !!subject, saved: subject ? await readSheet(event, subject) : null };
};

export const actions: Actions = {
  save: async (event) => {
    if (!preview(event)) failRequest(event, 404, 'Page unavailable.');
    const subject = await signedInSubject(event);
    const form = await readEditorForm(event);
    const revision = form.get('revision') ?? '';
    const sheet = parseSheet(form.get('body') ?? '');
    const draft = { sheet, revision, requestId: event.locals.requestId };
    if (!subject) return fail(401, { ...draft, message: 'Sign in again before saving. Keep this tab open to retain your draft.' });
    if (!sheet) return fail(400, { ...draft, message: 'A sheet can contain up to 10,000 rows, 26 columns, 4,096 characters per cell, and 128 KiB in total.' });
    if (revision && !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(revision)) {
      return fail(400, { ...draft, message: 'Reopen the saved sheet before editing.' });
    }
    let response: Response;
    try {
      response = await sheetRequest(event, subject, { body: JSON.stringify(sheet), revision });
    } catch {
      return fail(503, { ...draft, message: 'Save could not be confirmed. Try again or reopen the saved sheet.' });
    }
    if (response.status === 409) {
      return fail(409, { ...draft, message: 'A newer revision exists. Copy your draft before reopening the saved sheet.' });
    }
    if (!response.ok) return fail(503, { ...draft, message: 'Save could not be confirmed. Try again.' });
    redirect(303, '/');
  }
};
