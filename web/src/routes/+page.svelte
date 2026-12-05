<script lang="ts">
  import SheetEditor from '#lib/SheetEditor.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
</script>

<svelte:head><title>{data.appName}</title></svelte:head>

<h1>Your sheet</h1>
{#if !data.enabled}
  <p>The editor is currently unavailable. Request ID <code>{data.requestId}</code></p>
{:else}
  {#if !data.signedIn}
    <form method="POST" action="/auth/start"><button>Sign in</button></form>
  {/if}
  {#if data.signedIn || form?.message}
    {#key data.saved?.revision}
      <SheetEditor saved={data.saved ?? null} form={form ?? null} requestId={data.requestId}
        signedIn={data.signedIn ?? false} canEdit={data.canEdit ?? false} canExport={data.canExport ?? false} />
    {/key}
  {/if}
  {#if data.canExportSaved}<a href="/export" download>Export your saved CSV</a>{/if}
  {#if data.deletion === 'requested'}
    <p role="status">Deletion was requested and may take a few minutes.</p>
  {:else if data.deletion === 'complete'}
    <p role="status">Saved sheet deleted.</p>
  {/if}
  {#if data.saved && data.canDelete}
    <details>
      <summary>Delete saved sheet</summary>
      <form method="POST" action={`/?/delete&sheet=${data.saved.id}`} aria-label="Delete saved sheet">
        <input type="hidden" name="revision" value={data.saved.revision} />
        <label><input type="checkbox" name="confirm" value="yes" required /> Permanently delete this sheet and all saved versions.</label>
        <button type="submit">Delete permanently</button>
      </form>
    </details>
  {/if}
  {#if data.signedIn}
    <form method="POST" action="/auth/signout"><button>Sign out</button></form>
  {/if}
{/if}
