<script lang="ts">
  import { enhance, type SubmitFunction } from '$app/forms';
  import { onMount, tick, untrack } from 'svelte';
  import { forgetPendingSave, readPendingSave, rememberPendingSave } from './pending-save';
  import {
    address, cellText, emptySheet, evaluate, maxCellLength, maxColumns, maxRows,
    maxSheetBytes, parseSheet, type Sheet
  } from './sheet';

  interface Props {
    saved: { id: string; sheet: Sheet; revision: string } | null;
    form: { sheet: Sheet | null; revision: string; message: string; requestId: string; retrySave?: boolean } | null;
    requestId: string;
    draftScope?: string;
    signedIn: boolean;
    canEdit: boolean;
    canExport: boolean;
    canViewVersions: boolean;
    onConfirmed: (saved: NonNullable<Props['saved']>) => void;
  }

  let { saved, form, requestId, draftScope, signedIn, canEdit, canExport, canViewVersions, onConfirmed }: Props = $props();
  let sheet = $state(untrack(() => form?.sheet ?? saved?.sheet ?? emptySheet()));
  let recoveredRevision = $state<string>();
  const revision = $derived(recoveredRevision ?? form?.revision ?? saved?.revision ?? '');
  let grid: HTMLTableElement;
  let selected = $state('A1');
  let active = $state('');
  let beforeEdit = '';
  let file = $state<File>();
  let csvError = $state<{ message: string; requestId: string }>();
  let gridStatus = $state('');
  let saving = $state(false);
  let saveRequestError = $state<{ message: string; requestId?: string; retry: boolean }>();
  const saveErrorId = $derived(saveRequestError ? saveRequestError.requestId ?? requestId : form?.requestId);
  const saveError = $derived(saveRequestError?.message ?? form?.message);
  const retrySave = $derived(saveRequestError?.retry ?? form?.retrySave);
  let converting = $state<'import' | 'export'>();
  let ready = $state(false);
  const busy = $derived(!ready || saving || !!converting);
  const readonly = $derived(busy || !canEdit);
  const target = $derived(saved ? `sheet=${saved.id}` : '');
  const sheetQuery = $derived(target ? '?' + target : '');
  const rowsPerPage = 25;
  let page = $state(0);
  const pageCount = $derived(Math.ceil(sheet.rows / rowsPerPage));
  const firstRow = $derived(page * rowsPerPage);
  const visibleRows = $derived(Math.min(rowsPerPage, sheet.rows - firstRow));
  const body = $derived(JSON.stringify(sheet));
  const oversized = $derived(new TextEncoder().encode(body).length > maxSheetBytes);
  const values = $derived(evaluate(sheet));
  const hasFormulaErrors = $derived([...values.values()].some((value) => typeof value === 'object'));
  const dirty = $derived(body !== JSON.stringify(saved?.sheet ?? emptySheet()));
  const saveStatus = $derived(saving ? 'Saving…' : saveError ? '' : dirty ? 'Unsaved changes' : saved ? 'Saved' : '');

  onMount(() => {
    ready = true;
    const pending = readPendingSave(canEdit ? draftScope : undefined);
    if (!pending) return;
    const recovered = parseSheet(pending.body);
    const sameSheet = pending.id === (saved?.id ?? '');
    if (!recovered || ((sameSheet || !pending.id) && saved && JSON.stringify(saved.sheet) === pending.body)) {
      forgetPendingSave();
      return;
    }
    sheet = recovered;
    recoveredRevision = pending.revision;
    const retry = sameSheet && pending.revision === (saved?.revision ?? '');
    saveRequestError = {
      retry,
      message: retry ? 'Your previous save was interrupted. Retry to save your draft.'
        : 'A newer revision exists. Copy your draft, then reopen the saved sheet and retry.'
    };
  });

  const save: SubmitFunction = ({ formData, cancel }) => {
    if (readonly || oversized) return cancel();
    const submitted = $state.snapshot(sheet);
    const confirm = onConfirmed;
    formData.set('confirmation', 'inline');
    if (retrySave) formData.set('replay', 'yes');
    rememberPendingSave(draftScope, { id: saved?.id ?? '', revision, body });
    saveRequestError = undefined;
    saving = true;
    return async ({ result, update }) => {
      try {
        if (result.type === 'error') {
          const requestId = result.error?.requestId;
          const retry = result.status === undefined ? !requestId : result.status >= 500;
          saveRequestError = {
            requestId,
            retry,
            message: retry ? 'The save could not be confirmed. Try again or reopen the saved sheet.'
              : result.error?.message ?? 'The save request was rejected.'
          };
          if (!retry) forgetPendingSave();
          return;
        }
        if (result.type === 'success' && result.data?.savedHead) {
          const head = result.data.savedHead as Pick<NonNullable<Props['saved']>, 'id' | 'revision'>;
          confirm({ ...head, sheet: submitted });
          recoveredRevision = undefined;
          forgetPendingSave();
        }
        const focused = document.activeElement;
        await update({ refreshAll: false, reset: false, navigate: false });
        if (result.type === 'success' && focused instanceof HTMLElement && focused.isConnected
          && document.activeElement === document.body) focused.focus({ preventScroll: true });
      } finally {
        saving = false;
      }
    };
  };

  function edit(key: string, value: string) {
    if (value) sheet.cells[key] = value;
    else delete sheet.cells[key];
  }

  function startEditing(key: string) {
    selected = active = key;
    beforeEdit = sheet.cells[key] ?? '';
  }

  function showRows(row: number, column = 0) {
    page = Math.floor(row / rowsPerPage);
    selected = address(row, column);
  }

  async function moveTo(row: number, column: number) {
    showRows(row, column);
    const key = selected;
    await tick();
    if (selected !== key) return;
    const cell = grid.querySelector<HTMLElement>(`[data-cell="${key}"]`);
    cell?.focus({ preventScroll: true });
    cell?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function navigate(event: KeyboardEvent) {
    if (!ready || event.isComposing || event.altKey || event.metaKey || event.shiftKey) return;
    const target = event.target as HTMLElement;
    const cell = target.closest<HTMLElement>('td[data-cell]');
    if (!cell) return;
    const key = cell.dataset.cell!;

    if (target !== cell) {
      if (event.ctrlKey || !['Escape', 'Enter', 'F2'].includes(event.key)) return;
      event.preventDefault();
      if (event.key === 'Escape' && !readonly) edit(key, beforeEdit);
      cell.focus();
      return;
    }

    let row = Number(key.slice(1)) - 1;
    let column = key.charCodeAt(0) - 65;
    if (event.ctrlKey && event.key !== 'Home' && event.key !== 'End') return;
    switch (event.key) {
      case 'ArrowUp': row--; break;
      case 'ArrowDown': row++; break;
      case 'ArrowLeft': column--; break;
      case 'ArrowRight': column++; break;
      case 'Home':
        column = 0;
        if (event.ctrlKey) row = 0;
        break;
      case 'End':
        column = sheet.columns - 1;
        if (event.ctrlKey) row = sheet.rows - 1;
        break;
      case 'Enter':
      case 'F2':
        if (busy) return;
        event.preventDefault();
        cell.querySelector('textarea')?.focus();
        return;
      default: return;
    }
    event.preventDefault();
    void moveTo(Math.max(0, Math.min(row, sheet.rows - 1)), Math.max(0, Math.min(column, sheet.columns - 1)));
  }

  function addRow() {
    sheet.rows++;
    showRows(sheet.rows - 1);
    gridStatus = `Row ${sheet.rows} added.`;
  }

  function addColumn() {
    sheet.columns++;
    gridStatus = `Column ${address(0, sheet.columns - 1)[0]} added.`;
  }

  async function convert(operation: 'import' | 'export', input: BodyInit) {
    const response = await fetch('/' + operation + sheetQuery, {
      method: 'POST', headers: { accept: 'application/json' }, body: input
    });
    if (response.ok) return response;
    const problem = await response.json().catch(() => null);
    const problemId = problem && typeof problem === 'object' && 'requestId' in problem
      && typeof problem.requestId === 'string' ? problem.requestId : requestId;
    csvError = {
      message: problem && typeof problem === 'object' && 'message' in problem
        && typeof problem.message === 'string' ? problem.message : 'CSV conversion failed. Try again.',
      requestId: response.headers.get('x-request-id') ?? problemId
    };
  }

  async function replaceFromCsv() {
    if (!file || readonly) return;
    const selectedFile = file;
    converting = 'import';
    csvError = undefined;
    gridStatus = 'Importing CSV…';
    try {
      const { maxCsvBytes, sheetFromRows } = await import('./csv');
      if (selectedFile.size > maxCsvBytes) {
        csvError = { message: 'Choose a CSV file up to 1 MiB.', requestId };
        return;
      }
      const response = await convert('import', selectedFile);
      if (response) {
        sheet = sheetFromRows(await response.json());
        showRows(0);
        gridStatus = 'CSV imported.';
      }
    } catch {
      csvError = { message: 'The CSV file could not be opened. Try again.', requestId };
    } finally {
      if (csvError) gridStatus = '';
      converting = undefined;
    }
  }

  async function exportGrid() {
    if (busy || !canExport) return;
    converting = 'export';
    csvError = undefined;
    gridStatus = 'Preparing CSV…';
    try {
      const { exportRows } = await import('./csv');
      const response = await convert('export', JSON.stringify(exportRows(sheet)));
      if (response) {
        const url = URL.createObjectURL(await response.blob());
        const link = document.createElement('a');
        link.href = url;
        link.download = 'sheet.csv';
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
        gridStatus = 'CSV download started.';
      }
    } catch {
      csvError = { message: 'The CSV download could not be prepared. Try again.', requestId };
    } finally {
      if (csvError) gridStatus = '';
      converting = undefined;
    }
  }
</script>

<form method="POST" action={'/?/save' + (target ? '&' + target : '')} aria-label="Sheet editor" use:enhance={save}>
  <input type="hidden" name="body" value={body} />
  <input type="hidden" name="revision" value={revision} />

  <noscript><p>Enable JavaScript to edit this sheet.</p></noscript>

  <div class="toolbar">
    {#if canEdit}
      <button type="submit" disabled={!ready || oversized} aria-disabled={readonly || oversized}>
        {retrySave ? (revision ? 'Retry save' : 'Retry creating sheet') : saved ? 'Save changes' : 'Create sheet'}
      </button>
    {:else if saved}
      <p>Read-only</p>
    {/if}
    {#if canExport}<button type="button" disabled={!ready} aria-disabled={busy} onclick={exportGrid}>Export grid CSV</button>{/if}
    {#if saved && canViewVersions && !dirty && !saving && !saveError}
      <a href={`/versions?sheet=${saved.id}`}>Version history</a>
    {/if}
    {#if saved && canExport}
      <a href={'/export' + sheetQuery} download="sheet.csv">Export saved CSV</a>
      <a href={`/export?format=json&sheet=${saved.id}`} download="sheet.json">Export saved JSON with formulas</a>
    {/if}
  </div>
  <p class="feedback" role="status">{saveStatus}</p>
  <p class="feedback" role="alert">{#if saveError}{revision ? 'Save failed.' : 'Create sheet failed.'} {saveError} {saveRequestError && !saveRequestError.requestId ? 'Editor request ID' : 'Request ID'} <code>{saveErrorId}</code>{/if}</p>
  {#if saveError}
    {#if signedIn}<a href="/" data-sveltekit-reload onclick={forgetPendingSave}>Reopen saved sheet</a>{/if}
  {/if}
  {#if oversized && canEdit}
    <p role="alert">This sheet exceeds 128 KiB. {canExport ? 'Export the grid as CSV or remove' : 'Remove'} some cell content before saving. Request ID <code>{requestId}</code></p>
  {/if}

  <p id="grid-help">
    Use arrow keys to move between cells and Tab to leave the grid.
    {#if canEdit}
      Press Enter or F2 to edit. Press Enter to keep changes, Shift+Enter for a new line, or Escape to cancel.
      Try <code>=A1</code> or <code>=SUM(A1:A5)</code>.
    {:else}
      Press Enter or F2 to read the cell text, then Escape to return to the grid.
    {/if}
  </p>
  <p class="feedback" id="formula-errors" role="status">{#if hasFormulaErrors}Check cells showing formula errors. Request ID <code>{requestId}</code>{/if}</p>

  {#if pageCount > 1}
    <div class="toolbar">
      <label for="sheet-row-page">Visible rows</label>
      <select id="sheet-row-page" value={page} disabled={busy}
        onchange={(event) => showRows(event.currentTarget.selectedIndex * rowsPerPage)}>
        {#each Array(pageCount) as _, index (index)}
          <option value={index}>{index * rowsPerPage + 1}–{Math.min((index + 1) * rowsPerPage, sheet.rows)}</option>
        {/each}
      </select>
    </div>
  {/if}

  <div class="viewport">
    <table bind:this={grid} role="grid" aria-label="Sheet cells" aria-describedby="grid-help"
      aria-rowcount={sheet.rows + 1} onkeydown={navigate}>
      <thead>
        <tr aria-rowindex="1">
          <td></td>
          {#each Array(sheet.columns) as _, column (column)}
            <th scope="col">{address(0, column)[0]}</th>
          {/each}
        </tr>
      </thead>
      <tbody>
        {#each Array(visibleRows) as _, index (firstRow + index)}
          {@const row = firstRow + index}
          <tr aria-rowindex={row + 2}>
            <th scope="row">{row + 1}</th>
            {#each Array(sheet.columns) as _, column (column)}
              {@const key = address(row, column)}
              {@const value = values.get(key)}
              <td role="gridcell" data-cell={key} tabindex={ready && selected === key && !active ? 0 : -1}
                aria-label={key + ', ' + (cellText(value) || 'blank')} class:invalid={typeof value === 'object'}>
                <textarea rows="1" wrap="off" aria-label={'Cell ' + key} spellcheck="false"
                  tabindex={!ready || active === key ? 0 : -1}
                  aria-invalid={typeof value === 'object'}
                  aria-describedby={typeof value === 'object' ? 'formula-errors' : undefined}
                  maxlength={maxCellLength} {readonly}
                  value={active === key ? sheet.cells[key] ?? '' : cellText(value)}
                  onfocus={() => startEditing(key)} onblur={() => active = ''}
                  oninput={(event) => edit(key, event.currentTarget.value)}></textarea>
              </td>
            {/each}
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
  {#if canEdit}
    <div class="toolbar">
      <button type="button" disabled={readonly || sheet.rows >= maxRows} onclick={addRow}>Add row</button>
      <button type="button" disabled={readonly || sheet.columns >= maxColumns} onclick={addColumn}>Add column</button>
    </div>
    <div class="toolbar import">
      <label for="csv-file">Import CSV</label>
      <input id="csv-file" type="file" accept=".csv,text/csv" disabled={readonly}
        aria-describedby="csv-limits"
        onchange={(event) => { file = event.currentTarget.files?.[0]; csvError = undefined; }} />
      <button type="button" disabled={!ready || !file} aria-disabled={readonly || !file} onclick={replaceFromCsv}>Replace grid with CSV</button>
    </div>
    <p id="csv-limits">UTF-8 CSV, up to 1 MiB, 10,000 rows, and 26 columns.</p>
  {/if}
  <p class="feedback" role="status">{gridStatus}</p>
  <p class="feedback" role="alert">{#if csvError}{csvError.message} Request ID <code>{csvError.requestId}</code>{/if}</p>
</form>

<style>
  .toolbar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--suite-space-2);
    margin-block: var(--suite-space-2);
  }

  .toolbar p, .feedback:empty { margin: 0; }
  button, select, .toolbar a { font: inherit; min-block-size: 2.75rem; }
  button { padding-inline: var(--suite-space-2); cursor: pointer; }
  button:disabled { cursor: default; }
  button[aria-disabled='true']:not(:disabled) { cursor: progress; }
  .toolbar a { display: inline-flex; align-items: center; }
  .import input { max-inline-size: 100%; }

  .viewport {
    overflow: auto;
    max-inline-size: 100%;
    max-block-size: min(60vh, 32rem);
    scroll-padding-block-start: 2rem;
    scroll-padding-inline-start: 3.125rem;
    border: 1px solid currentColor;
  }

  table { border-collapse: separate; border-spacing: 0; }
  td, th {
    border-inline-end: 1px solid var(--suite-color-control-border);
    border-block-end: 1px solid var(--suite-color-control-border);
  }
  th, thead td { background: var(--suite-color-surface); }
  thead th, thead td { position: sticky; inset-block-start: 0; z-index: 1; }
  tbody th, thead td { position: sticky; inset-inline-start: 0; min-inline-size: 3rem; }
  thead td { z-index: 2; }

  textarea {
    display: block;
    box-sizing: border-box;
    inline-size: 7.5rem;
    min-block-size: 2.75rem;
    padding: 0.6rem;
    resize: none;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
  }

  .viewport :is(td, textarea):focus {
    outline: 2px solid var(--suite-color-accent);
    outline-offset: -2px;
  }
  .invalid textarea { text-decoration: underline wavy; }
</style>
