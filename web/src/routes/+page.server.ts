import { error, fail, redirect } from '@sveltejs/kit';
import { parseSheet } from '#lib/sheet.ts';
import { readEditorForm } from '#lib/server/form.ts';
import { sheetMember } from '#lib/server/account.ts';
import { readSheet, sheetHeaders, sheetRequest, sheetUuid, unavailableSheet } from '#lib/server/sheet.ts';
import { failRequest, preview } from '#lib/server/platform.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
  const requestId = event.locals.requestId;
  if (!preview(event)) return { enabled: false, requestId };
  if (event.url.searchParams.get('signin') === 'failed') {
    failRequest(event, 400, 'Sign-in could not be completed. Return to the editor and try again.');
  }
  if (event.locals.deniedSave) {
    return { enabled: true, requestId, ...event.locals.deniedSave, canEdit: false, canExport: false, saved: null };
  }
  const member = await sheetMember(event);
  if (!member && event.url.searchParams.has('sheet')) {
    failRequest(event, 401, 'Sign in before opening a sheet.');
  }
  if (member && !member.canRead) {
    error(403, {
      message: unavailableSheet,
      requestId,
      canExportSaved: member.canExport
    });
  }
  return {
    enabled: true, requestId, signedIn: !!member,
    canEdit: member?.canEdit ?? false,
    canExport: member?.canExport ?? false,
    saved: member ? await readSheet(event, member.subject) : null
  };
};

export const actions: Actions = {
  save: async (event) => {
    if (!preview(event)) failRequest(event, 404, 'Page unavailable.');
    const member = await sheetMember(event);
    const form = await readEditorForm(event);
    const revision = form.get('revision') ?? '';
    const sheet = parseSheet(form.get('body') ?? '');
    const draft = { sheet, revision, requestId: event.locals.requestId };
    if (!member?.canEdit) {
      // SvelteKit reloads the page after a failed action. Preserve the submitted
      // draft without loading a sheet the member may no longer be able to read.
      event.locals.deniedSave = { signedIn: !!member, canExportSaved: member?.canExport ?? false };
      if (!member) return fail(401, { ...draft, message: 'Sign in again before saving. Keep this tab open to retain your draft.' });
      return fail(403, { ...draft, message: 'You cannot save this sheet. Copy your draft to keep your changes.' });
    }
    const headers = sheetHeaders(event, member.subject);
    if (!sheet) return fail(400, { ...draft, message: 'A sheet can contain up to 10,000 rows, 26 columns, 4,096 characters per cell, and 128 KiB in total.' });
    if (revision && !sheetUuid.test(revision)) {
      return fail(400, { ...draft, message: 'Reopen the saved sheet before editing.' });
    }
    let response: Response;
    try {
      response = await sheetRequest(event, headers, { body: JSON.stringify(sheet), revision });
    } catch {
      return fail(503, { ...draft, message: 'Save could not be confirmed. Try again or reopen the saved sheet.' });
    }
    if (response.status === 403) failRequest(event, 403, unavailableSheet);
    if (response.status === 409) {
      return fail(409, { ...draft, message: 'A newer revision exists. Copy your draft before reopening the saved sheet.' });
    }
    if (!response.ok) return fail(503, { ...draft, message: 'Save could not be confirmed. Try again.' });
    redirect(303, '/');
  }
};
