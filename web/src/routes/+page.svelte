<script lang="ts">
  import { forgetPendingSave } from '#lib/pending-save.ts';
  import SheetEditor from '#lib/SheetEditor.svelte';
  import type { Sheet } from '#lib/sheet.ts';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  let confirmed = $state.raw<{ data: PageProps['data']; saved: { id: string; revision: string; sheet: Sheet } }>();
  const deniedSave = $derived(form?.deniedSave);
  const signedIn = $derived(deniedSave?.signedIn ?? data.signedIn);
  const saved = $derived(deniedSave ? null : confirmed?.data === data ? confirmed.saved : data.saved);
  const onConfirmed = $derived.by(() => {
    const submittedData = data;
    return (saved: NonNullable<typeof confirmed>['saved']) => confirmed = { data: submittedData, saved };
  });
</script>

<svelte:head>
  <title>{data.appName}</title>
  {#if !signedIn && data.signinIssuer}
    <link rel="preconnect" href={data.signinIssuer} />
  {/if}
</svelte:head>

<h1>Your sheet</h1>
{#if !data.enabled}
  <p>The editor is currently unavailable. Request ID <code>{data.requestId}</code></p>
{:else}
  {#if !signedIn}
    <form method="POST" action="/auth/start"><button>Sign in</button></form>
  {/if}
  {#if data.readOnlyMessage}<p>{data.readOnlyMessage}</p>{/if}
  {#if signedIn || form?.message}
    {#key data.saved?.revision}
      <SheetEditor saved={saved ?? null} form={form?.message ? form : null} requestId={data.requestId}
        {onConfirmed} draftScope={data.draftScope} signedIn={signedIn ?? false}
        canViewVersions={!deniedSave && !!data.canViewVersions}
        canEdit={!deniedSave && !!data.canEdit} canExport={!deniedSave && !!data.canExport} />
    {/key}
  {/if}
  {#if deniedSave?.canExportSaved ?? data.canExportSaved}<a href="/export" download>Export your saved CSV</a>{/if}
  {#if data.deletion === 'requested'}
    <p role="status">Deletion was requested and may take a few minutes.</p>
  {:else if data.deletion === 'complete'}
    <p role="status">Saved sheet deleted.</p>
  {/if}
  {#if saved && data.canDelete}
    <details>
      <summary>Delete saved sheet</summary>
      <form method="POST" action={`/?/delete&sheet=${saved.id}`} aria-label="Delete saved sheet">
        <input type="hidden" name="revision" value={saved.revision} />
        <label><input type="checkbox" name="confirm" value="yes" required /> Permanently delete this sheet and all saved versions.</label>
        <button type="submit">Delete permanently</button>
      </form>
    </details>
  {/if}
  {#if signedIn}
    <form method="POST" action="/auth/signout" onsubmit={forgetPendingSave}><button>Sign out</button></form>
  {/if}
{/if}
