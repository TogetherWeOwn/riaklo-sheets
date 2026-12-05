<script lang="ts">
  import { enhance } from '$app/forms';
  import { onMount, untrack } from 'svelte';
  import { importCsv } from './csv';
  import {
    address, cellText, emptySheet, evaluate, maxCellLength, maxColumns, maxRows,
    maxSheetBytes, type Sheet
  } from './sheet';

  interface Props {
    saved: { sheet: Sheet; revision: string } | null;
    form: { sheet: Sheet | null; revision: string; message: string; requestId: string } | null;
    requestId: string;
    signedIn: boolean;
  }

  let { saved, form, requestId, signedIn }: Props = $props();
  let sheet = $state(untrack(() => form?.sheet ?? saved?.sheet ?? emptySheet()));
  const revision = untrack(() => form?.revision ?? saved?.revision ?? '');
  let active = $state('');
  let file = $state<File>();
  let fileError = $state('');
  let saving = $state(false);
  let importing = $state(false);
  let ready = $state(false);
  const locked = $derived(!ready || saving || importing || !signedIn);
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

  async function replaceFromCsv() {
    if (!file || locked) return;
    importing = true;
    fileError = '';
    try {
      if (file.size > maxSheetBytes) throw new Error('Choose a CSV file up to 128 KiB.');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      sheet = importCsv(text);
    } catch (problem) {
      fileError = problem instanceof TypeError ? 'Choose a UTF-8 CSV file.'
        : problem instanceof Error ? problem.message : 'The CSV file could not be opened.';
    } finally {
      importing = false;
    }
  }
</script>

<form method="POST" action="/?/save" aria-label="Sheet editor" use:enhance={() => {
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
    <button type="submit" disabled={locked || oversized}>
      {saved ? 'Save changes' : 'Create sheet'}
    </button>
    {#if saved && signedIn}<a href="/export" download>Export saved CSV</a>{/if}
    <p role="status">{saving ? 'Saving…' : dirty ? 'Unsaved changes' : saved ? 'Saved' : ''}</p>
  </div>
  {#if form?.message}
    <p role="alert">{form.message} Request ID <code>{form.requestId}</code></p>
    {#if signedIn}<a href="/">Reopen saved sheet</a>{/if}
  {/if}
  {#if oversized}
    <p role="alert">This sheet exceeds 128 KiB. Remove some cell content before saving. Request ID <code>{requestId}</code></p>
  {/if}

  <p id="formula-help">
    Select a cell to edit its value or formula. Try <code>=A1</code> or <code>=SUM(A1:A5)</code>.
    Functions include SUM, AVERAGE, MIN, MAX, and COUNT.
  </p>
  {#if hasFormulaErrors}
    <p role="status">Check cells showing formula errors. Request ID <code>{requestId}</code></p>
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
        {#each Array(sheet.rows) as _, row (row)}
          <tr>
            <th scope="row">{row + 1}</th>
            {#each Array(sheet.columns) as _, column (column)}
              {@const key = address(row, column)}
              {@const value = values.get(key)}
              <td class:invalid={typeof value === 'object'}>
                <textarea rows="1" wrap="off" aria-label={'Cell ' + key} spellcheck="false"
                  maxlength={maxCellLength} readonly={locked}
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
  {#if signedIn}
    <div class="toolbar">
      <button type="button" disabled={locked || sheet.rows >= maxRows} onclick={() => sheet.rows++}>Add row</button>
      <button type="button" disabled={locked || sheet.columns >= maxColumns} onclick={() => sheet.columns++}>Add column</button>
    </div>
    <div class="toolbar import">
      <label for="csv-file">Import CSV</label>
      <input id="csv-file" type="file" accept=".csv,text/csv" disabled={locked}
        onchange={(event) => { file = event.currentTarget.files?.[0]; fileError = ''; }} />
      <button type="button" disabled={locked || !file} onclick={replaceFromCsv}>Replace grid with CSV</button>
    </div>
    {#if fileError}<p role="alert">{fileError} Request ID <code>{requestId}</code></p>{/if}
  {/if}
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
