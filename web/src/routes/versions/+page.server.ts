import { redirect } from '@sveltejs/kit';
import { sheetMember } from '#lib/server/account.ts';
import { sheetRequest, sheetHeaders, sheetUuid } from '#lib/server/sheet.ts';
import { readEditorForm } from '#lib/server/form.ts';
import { failRequest, preview } from '#lib/server/platform.ts';
import { readOnly, readOnlyMessage } from '#lib/server/release-controls.ts';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

const uuid = sheetUuid;

async function memberForHistory(event: RequestEvent) {
  if (!preview(event) || event.locals.env.REVISION_COMPACTION_ENABLED !== 'true') {
    failRequest(event, 404, 'Version history is unavailable.');
  }
  const member = await sheetMember(event);
  if (!member) failRequest(event, 401, 'Sign in to open version history.');
  if (!member.canRead) failRequest(event, 403, 'You do not have access to this sheet.');
  return member;
}

export const load: PageServerLoad = async (event) => {
  const member = await memberForHistory(event);
  const response = await sheetRequest(event, sheetHeaders(event, member.subject), { versions: true });
  if ([404, 403].includes(response.status)) failRequest(event, 403, 'Version history is unavailable.');
  if (!response.ok) failRequest(event, 503, 'Could not open version history. Try again.');
  const history = await response.json() as {
    head: { id: string; revision: string };
    versions: { revision: string; saved_at: number }[];
  };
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
    const response = await sheetRequest(event, sheetHeaders(event, member.subject), { versions: true, restore, revision, checkedAt });
    if (response.status === 404) failRequest(event, 404, 'That version is no longer available.');
    if (response.status === 403) failRequest(event, 403, 'You do not have access to this sheet.');
    if (response.status === 409) failRequest(event, 409, 'A newer revision exists. Reopen version history before restoring.');
    if (!response.ok) failRequest(event, 503, 'Could not confirm the restore. Reopen the editor before retrying.');
    const saved = await response.json() as { id: string };
    if (!uuid.test(saved.id)) failRequest(event, 503, 'Could not confirm the restore. Reopen the editor.');
    redirect(303, `/?sheet=${saved.id}`);
  }
};
