const key = 'editor-pending-save';
const lifetime = 15 * 60 * 1000;

interface PendingSave {
  id: string;
  revision: string;
  body: string;
}

export function forgetPendingSave() {
  try {
    sessionStorage.removeItem(key);
  } catch {
    // Browsers can disable storage. The open editor still keeps the draft.
  }
}

export function rememberPendingSave(scope: string | undefined, draft: PendingSave) {
  if (!scope) return;
  forgetPendingSave();
  try {
    sessionStorage.setItem(key, JSON.stringify({ ...draft, scope, expires: Date.now() + lifetime }));
  } catch {
    // A denied or full store does not block the save.
  }
}

export function readPendingSave(scope: string | undefined): PendingSave | undefined {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (!value) return;
    if (scope && value.scope === scope && value.expires > Date.now()
      && typeof value.id === 'string' && typeof value.revision === 'string' && typeof value.body === 'string') {
      return value;
    }
  } catch {
    // Fall through and discard an unreadable draft.
  }
  forgetPendingSave();
}
