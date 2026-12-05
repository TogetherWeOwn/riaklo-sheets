<script lang="ts">
  import { enhance } from '$app/forms';
  import { onMount, untrack } from 'svelte';
  import { exportRows, maxCsvBytes, sheetFromRows } from './csv';
  import {
    address, cellText, emptySheet, evaluate, maxCellLength, maxColumns, maxRows,
    maxSheetBytes, type Sheet
  } from './sheet';

  interface Props {
    saved: { id: string; sheet: Sheet; revision: string } | null;
    form: { sheet: Sheet | null; revision: string; message: string; requestId: string } | null;
    requestId: string;
    signedIn: boolean;
    canEdit: boolean;
    canExport: boolean;
  }

  let { saved, form, requestId, signedIn, canEdit, canExport }: Props = $props();
  let sheet = $state(untrack(() => form?.sheet ?? saved?.sheet ?? emptySheet()));
  const revision = untrack(() => form?.revision ?? saved?.revision ?? '');
  let active = $state('');
  let file = $state<File>();
  let csvError = $state<{ message: string; requestId: string }>();
  let saving = $state(false);
  let converting = $state<'import' | 'export'>();
  let ready = $state(false);
  const busy = $derived(!ready || saving || !!converting);
  const readonly = $derived(busy || !canEdit);
  const target = $derived(saved ? `sheet=${saved.id}` : '');
  const sheetQuery = $derived(target ? '?' + target : '');
  const rowsPerPage = 100;
  let page = $state(0);
  const pageCount = $derived(Math.ceil(sheet.rows / rowsPerPage));
  const firstRow = $derived(page * rowsPerPage);
  const visibleRows = $derived(Math.min(rowsPerPage, sheet.rows - firstRow));
  const body = $derived(JSON.stringify(sheet));
  const oversized = $derived(new TextEncoder().encode(body).length > maxSheetBytes);
  const values = $derived(evaluate(sheet));
  const hasFormulaErrors = $derived([...values.values()].some((value) => typeof value === 'object'));
  const dirty = $derived(body !== JSON.stringify(saved?.sheet ?? emptySheet()));

  onMount(() => { ready = true; });

  function edit(key: string, value: string) {
    if (value) sheet.cells[key] = value;
    else delete sheet.cells[key];
  }

  function addRow() {
    sheet.rows++;
    page = Math.floor((sheet.rows - 1) / rowsPerPage);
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
    if (file.size > maxCsvBytes) {
      csvError = { message: 'Choose a CSV file up to 1 MiB.', requestId };
      return;
    }
    converting = 'import';
    csvError = undefined;
    try {
      const response = await convert('import', file);
      if (response) {
        sheet = sheetFromRows(await response.json());
        page = 0;
      }
    } catch {
      csvError = { message: 'The CSV file could not be opened. Try again.', requestId };
    } finally {
      converting = undefined;
    }
  }

  async function exportGrid() {
    if (busy || !canExport) return;
    converting = 'export';
    csvError = undefined;
    try {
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
      }
    } catch {
      csvError = { message: 'The CSV download could not be prepared. Try again.', requestId };
    } finally {
      converting = undefined;
    }
  }
</script>

<form method="POST" action={'/?/save' + (target ? '&' + target : '')} aria-label="Sheet editor" use:enhance={() => {
  saving = true;
  return async ({ update }) => {
    try { await update({ reset: false }); }
    finally { saving = false; }
  };
}}>
  <input type="hidden" name="body" value={body} />
  <input type="hidden" name="revision" value={revision} />

  <noscript><p>Enable JavaScript to edit this sheet.</p></noscript>

  <div class="toolbar">
    {#if canEdit}
      <button type="submit" disabled={readonly || oversized}>{saved ? 'Save changes' : 'Create sheet'}</button>
    {:else if saved}
      <p>Read-only</p>
    {/if}
    {#if canExport}<button type="button" disabled={busy} onclick={exportGrid}>Export grid CSV</button>{/if}
    {#if saved && canExport}
      <a href={'/export' + sheetQuery} download>Export saved CSV</a>
      <a href={`/export?format=json&sheet=${saved.id}`} download>Export saved JSON with formulas</a>
    {/if}
    <p role="status">{saving ? 'Saving…' : converting === 'import' ? 'Importing CSV…' : converting === 'export' ? 'Preparing CSV…' : dirty ? 'Unsaved changes' : saved ? 'Saved' : ''}</p>
  </div>
  {#if form?.message}
    <p role="alert">{form.message} Request ID <code>{form.requestId}</code></p>
    {#if signedIn}<a href="/">Reopen saved sheet</a>{/if}
  {/if}
  {#if oversized && canEdit}
    <p role="alert">This sheet exceeds 128 KiB. {canExport ? 'Export the grid as CSV or remove' : 'Remove'} some cell content before saving. Request ID <code>{requestId}</code></p>
  {/if}

  <p id="formula-help">
    {#if canEdit}Select a cell to edit its value or formula. Try <code>=A1</code> or <code>=SUM(A1:A5)</code>.{/if}
    Functions include SUM, AVERAGE, MIN, MAX, and COUNT.
  </p>
  {#if hasFormulaErrors}
    <p role="status">Check cells showing formula errors. Request ID <code>{requestId}</code></p>
  {/if}

  {#if pageCount > 1}
    <div class="toolbar">
      <label for="sheet-row-page">Visible rows</label>
      <select id="sheet-row-page" bind:value={page} disabled={busy}>
        {#each Array(pageCount) as _, index (index)}
          <option value={index}>{index * rowsPerPage + 1}–{Math.min((index + 1) * rowsPerPage, sheet.rows)}</option>
        {/each}
      </select>
    </div>
  {/if}

  <!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard users can scroll the table region) -->
  <div class="viewport" role="region" aria-label="Sheet cells" tabindex="0">
    <table aria-describedby="formula-help">
      <thead>
        <tr>
          <td></td>
          {#each Array(sheet.columns) as _, column (column)}
            <th scope="col">{address(0, column)[0]}</th>
          {/each}
        </tr>
      </thead>
      <tbody>
        {#each Array(visibleRows) as _, index (firstRow + index)}
          {@const row = firstRow + index}
          <tr>
            <th scope="row">{row + 1}</th>
            {#each Array(sheet.columns) as _, column (column)}
              {@const key = address(row, column)}
              {@const value = values.get(key)}
              <td class:invalid={typeof value === 'object'}>
                <textarea rows="1" wrap="off" aria-label={'Cell ' + key} spellcheck="false"
                  maxlength={maxCellLength} {readonly}
                  value={active === key ? sheet.cells[key] ?? '' : cellText(value)}
                  onfocus={() => active = key} onblur={() => active = ''}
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
      <button type="button" disabled={readonly || sheet.columns >= maxColumns} onclick={() => sheet.columns++}>Add column</button>
    </div>
    <div class="toolbar import">
      <label for="csv-file">Import CSV</label>
      <input id="csv-file" type="file" accept=".csv,text/csv" disabled={readonly}
        aria-describedby="csv-limits"
        onchange={(event) => { file = event.currentTarget.files?.[0]; csvError = undefined; }} />
      <button type="button" disabled={readonly || !file} onclick={replaceFromCsv}>Replace grid with CSV</button>
    </div>
    <p id="csv-limits">UTF-8 CSV, up to 1 MiB, 10,000 rows, and 26 columns.</p>
  {/if}
  {#if csvError}<p role="alert">{csvError.message} Request ID <code>{csvError.requestId}</code></p>{/if}
</form>

<style>
  .toolbar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--suite-space-2);
    margin-block: var(--suite-space-2);
  }

  .toolbar p { margin: 0; }
  button, .toolbar a { font: inherit; min-block-size: 2.75rem; }
  button { padding-inline: var(--suite-space-2); cursor: pointer; }
  button:disabled { cursor: default; }
  .toolbar a { display: inline-flex; align-items: center; }
  .import input { max-inline-size: 100%; }

  .viewport {
    overflow: auto;
    max-block-size: min(60vh, 32rem);
    border: 1px solid currentColor;
  }

  table { border-collapse: separate; border-spacing: 0; }
  td, th { border-inline-end: 1px solid var(--suite-color-border, #a4a4a4); border-block-end: 1px solid var(--suite-color-border, #a4a4a4); }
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

  textarea:focus { outline: 2px solid currentColor; outline-offset: -2px; }
  .invalid textarea { text-decoration: underline wavy; }
</style>
