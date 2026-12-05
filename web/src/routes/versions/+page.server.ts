import { isHttpError, redirect } from '@sveltejs/kit';
import { sheetMember } from '#lib/server/account.ts';
import { sheetRequest, sheetHeaders, sheetUuid } from '#lib/server/sheet.ts';
import { readEditorForm } from '#lib/server/form.ts';
import { failRequest, preview } from '#lib/server/platform.ts';
import { readOnly, readOnlyMessage } from '#lib/server/release-controls.ts';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

const uuid = sheetUuid;

async function memberForHistory(event: RequestEvent) {
  if (!preview(event)) {
    failRequest(event, 404, 'Version history is unavailable.');
  }
  const member = await sheetMember(event);
  if (!member) failRequest(event, 401, 'Sign in to open version history.');
  if (!member.canRead) failRequest(event, 403, 'You do not have access to this sheet.');
  return member;
}

export const load: PageServerLoad = async (event) => {
  const member = await memberForHistory(event);
  const unavailable = 'Could not open version history. Try again.';
  const response = await sheetRequest(event, sheetHeaders(event, member.subject), { versions: true }).catch(problem => {
    if (isHttpError(problem)) throw problem;
    failRequest(event, 503, unavailable);
  });
  if (response.status === 404) failRequest(event, 404, 'Version history is unavailable.');
  if (response.status === 403) failRequest(event, 403, 'You do not have access to this sheet.');
  if (!response.ok) failRequest(event, 503, unavailable);
  const history = await response.json().catch(() => null) as {
    head: { id: string; revision: string };
    versions: { revision: string; saved_at: number }[];
  } | null;
  if (!history?.head || !uuid.test(history.head.id) || !uuid.test(history.head.revision)
    || !Array.isArray(history.versions)
    || history.versions.some(version => !version || !uuid.test(version.revision)
      || !Number.isSafeInteger(version.saved_at) || !Number.isFinite(new Date(version.saved_at * 1000).getTime()))) {
    failRequest(event, 503, unavailable);
  }
  return { ...history, canRestore: member.canEdit && !readOnly(event) };
};

export const actions: Actions = {
  restore: async (event) => {
    const checkedAt = Math.floor(Date.now() / 1000);
    if (event.request.headers.get('origin') !== event.url.origin) {
      failRequest(event, 403, 'Restore from version history on this site.');
    }
    const member = await memberForHistory(event);
    if (!member.canEdit) failRequest(event, 403, 'You cannot restore this sheet.');
    if (readOnly(event)) failRequest(event, 423, readOnlyMessage);
    const form = await readEditorForm(event);
    const revision = form.get('revision');
    const restore = form.get('restore');
    if (!revision || !restore || !uuid.test(revision) || !uuid.test(restore)) {
      failRequest(event, 400, 'Select a saved version.');
    }
    const unavailable = 'Could not confirm the restore. Reopen the editor before retrying.';
    const response = await sheetRequest(event, sheetHeaders(event, member.subject), { versions: true, restore, revision, checkedAt }).catch(problem => {
      if (isHttpError(problem)) throw problem;
      failRequest(event, 503, unavailable);
    });
    if (response.status === 404) failRequest(event, 404, 'That version is no longer available.');
    if (response.status === 403) failRequest(event, 403, 'You do not have access to this sheet.');
    if (response.status === 409) failRequest(event, 409, 'A newer revision exists. Reopen version history before restoring.');
    if (!response.ok) failRequest(event, 503, unavailable);
    const saved = await response.json().catch(() => null) as { id: string } | null;
    if (!saved || !uuid.test(saved.id)) failRequest(event, 503, unavailable);
    redirect(303, `/?sheet=${saved.id}`);
  }
};
