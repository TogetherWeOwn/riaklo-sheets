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
  {#if data.signedIn}
    <form method="POST" action="/auth/signout"><button>Sign out</button></form>
  {/if}
{/if}
