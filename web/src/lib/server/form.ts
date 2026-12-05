import type { RequestEvent } from '@sveltejs/kit';
import { maxSheetBytes } from '#lib/sheet.ts';
import { failRequest } from './platform';

// URL encoding can triple the number of submitted bytes.
const maxFormBytes = 3 * maxSheetBytes + 256;

export async function readEditorForm(event: RequestEvent) {
  if (event.request.headers.get('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded') {
    failRequest(event, 415, 'Submit the sheet from the editor.');
  }
  const reader = event.request.body?.getReader();
  if (!reader) failRequest(event, 400, 'Sheet data is missing.');
  const decoder = new TextDecoder();
  let bytes = 0;
  let form = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) return new URLSearchParams(form + decoder.decode());
    bytes += value.byteLength;
    if (bytes > maxFormBytes) {
      void reader.cancel().catch(() => {});
      failRequest(event, 413, 'The sheet exceeds the size limit.');
    }
    form += decoder.decode(value, { stream: true });
  }
}
