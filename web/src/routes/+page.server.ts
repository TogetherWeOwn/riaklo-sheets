import { error, fail, isHttpError, redirect } from '@sveltejs/kit';
import { parseSheet } from '#lib/sheet.ts';
import { readEditorForm } from '#lib/server/form.ts';
import { draftScope, sheetMember } from '#lib/server/account.ts';
import { readSheet, sheetHeaders, sheetRequest, sheetUuid, unavailableSheet } from '#lib/server/sheet.ts';
import { failRequest, preview } from '#lib/server/platform.ts';
import { readOnly, readOnlyMessage } from '#lib/server/release-controls.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
  const requestId = event.locals.requestId;
  if (!preview(event)) return { enabled: false, requestId };
  switch (event.url.searchParams.get('signin')) {
    case 'paused':
      failRequest(event, 403, 'Sign-in stopped because new sign-ups are paused. Returning members can try again with their existing account.', 'signin');
    case 'start':
      failRequest(event, 503, 'Sign-in is temporarily unavailable. Try signing in again.', 'signin');
    case 'failed':
      failRequest(event, 400, 'Sign-in could not be completed. Try signing in again.', 'signin');
  }
  if (event.locals.deniedSave) {
    return { enabled: true, requestId, ...event.locals.deniedSave, canEdit: false, canExport: false, saved: null };
  }
  const member = await sheetMember(event).catch((problem: unknown) => {
    if (!isHttpError(problem) || problem.status < 500) throw problem;
    failRequest(event, 503, 'Could not open the editor. Try again.', 'open');
  });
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
  const frozen = !!member && readOnly(event);
  const canEdit = !!member?.canEdit && !frozen;
  const saved = member && !event.locals.retrySave ? await readSheet(event, member.subject) : null;
  return {
    readOnlyMessage: frozen ? readOnlyMessage : undefined,
    enabled: true, requestId, signedIn: !!member,
    signinIssuer: member ? undefined : event.locals.env.CORE_ISSUER,
    canViewVersions: saved?.canViewVersions ?? false,
    canDelete: canEdit && event.locals.env.DATA_LIFECYCLE_ENABLED === 'true',
    deletion: member ? event.url.searchParams.get('deletion') : null,
    canEdit,
    draftScope: canEdit ? await draftScope(event) : undefined,
    canExport: member?.canExport ?? false,
    saved
  };
};

export const actions: Actions = {
  delete: async (event) => {
    const checkedAt = Math.floor(Date.now() / 1000);
    if (!preview(event)) failRequest(event, 404, 'Page unavailable.');
    if (event.request.headers.get('origin') !== event.url.origin) {
      failRequest(event, 403, 'Delete from the editor on this site.');
    }
    const member = await sheetMember(event);
    if (!member) failRequest(event, 401, 'Sign in before deleting.');
    if (event.locals.env.DATA_LIFECYCLE_ENABLED !== 'true') failRequest(event, 404, 'Deletion is unavailable.');
    if (!member.canEdit) failRequest(event, 403, 'You cannot delete this sheet.');
    if (readOnly(event)) failRequest(event, 423, readOnlyMessage);
    const form = await readEditorForm(event);
    const revision = form.get('revision');
    if (!revision || !sheetUuid.test(revision) || form.get('confirm') !== 'yes') {
      failRequest(event, 400, 'Confirm permanent deletion of the saved sheet.');
    }
    const response = await sheetRequest(event, sheetHeaders(event, member.subject), { remove: revision, checkedAt });
    if (response.status === 403) failRequest(event, 403, 'Saved sheet unavailable.');
    if (response.status === 409) failRequest(event, 409, 'Reopen the saved sheet before deleting.');
    if (response.status === 202) redirect(303, '/?deletion=requested');
    if (response.status !== 204) failRequest(event, 503, 'Deletion could not be confirmed. Reopen the editor to check.');
    redirect(303, '/?deletion=complete');
  },
  save: async (event) => {
    const checkedAt = Math.floor(Date.now() / 1000);
    if (!preview(event)) failRequest(event, 404, 'Page unavailable.');
    const member = await sheetMember(event);
    const form = await readEditorForm(event);
    const revision = form.get('revision') ?? '';
    const sheet = parseSheet(form.get('body') ?? '');
    const draft = {
      sheet, revision, requestId: event.locals.requestId, retrySave: false,
      deniedSave: undefined as typeof event.locals.deniedSave
    };
    if (!member?.canEdit) {
      // SvelteKit reloads the page after a failed action. Preserve the submitted
      // draft without loading a sheet the member may no longer be able to read.
      event.locals.deniedSave = { signedIn: !!member, canExportSaved: member?.canExport ?? false };
      const denied = { ...draft, deniedSave: event.locals.deniedSave };
      if (!member) return fail(401, { ...denied, message: 'Sign in again before saving. Keep this tab open to retain your draft.' });
      return fail(403, { ...denied, message: 'You cannot save this sheet. Copy your draft to keep your changes.' });
    }
    if (readOnly(event)) return fail(423, { ...draft, message: readOnlyMessage });
    const headers = sheetHeaders(event, member.subject);
    if (!sheet) return fail(400, { ...draft, message: 'A sheet can contain up to 10,000 rows, 26 columns, 4,096 characters per cell, and 128 KiB in total.' });
    if (revision && !sheetUuid.test(revision)) {
      return fail(400, { ...draft, message: 'Reopen the saved sheet before editing.' });
    }
    const body = JSON.stringify(sheet);
    let response: Response;
    try {
      response = await sheetRequest(event, headers, { body, revision, checkedAt });
    } catch {
      event.locals.retrySave = true;
      return fail(503, { ...draft, retrySave: true, message: 'Save could not be confirmed. Try again or reopen the saved sheet.' });
    }
    if (response.status === 403) failRequest(event, 403, unavailableSheet);
    if (response.status === 409) {
      if (form.get('replay') === 'yes') {
        // A dropped reply can leave the exact submitted grid at the head.
        const current = await readSheet(event, member.subject).catch(() => null);
        if (current && JSON.stringify(current.sheet) === body) {
          if (form.get('confirmation') === 'inline') return { savedHead: { id: current.id, revision: current.revision } };
          redirect(303, '/');
        }
      }
      return fail(409, { ...draft, message: 'A newer revision exists. Copy your draft, then reopen the saved sheet and retry.' });
    }
    if (!response.ok) {
      event.locals.retrySave = true;
      return fail(503, { ...draft, retrySave: true, message: 'Save could not be confirmed. Try again.' });
    }
    if (form.get('confirmation') === 'inline') {
      const saved = await response.json().catch(() => null) as { id?: unknown; revision?: unknown } | null;
      if (typeof saved?.id === 'string' && sheetUuid.test(saved.id)
        && typeof saved.revision === 'string' && sheetUuid.test(saved.revision)) {
        return { savedHead: { id: saved.id, revision: saved.revision } };
      }
      return fail(503, { ...draft, retrySave: true, message: 'Save could not be confirmed. Try again or reopen the saved sheet.' });
    }
    redirect(303, '/');
  }
};
