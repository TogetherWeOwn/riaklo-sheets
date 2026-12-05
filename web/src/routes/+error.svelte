<script lang="ts">
  import { page } from '$app/state';

  const title = $derived(page.error?.retry === 'signin' ? 'Sign-in failed'
    : page.error?.retry === 'open' ? 'Could not open the editor' : 'Request failed');
</script>

<svelte:head><title>{title}</title></svelte:head>

<h1>{title}</h1>
<p>{page.error?.message}</p>
<p>Request ID <code data-request-id>{page.error?.requestId}</code></p>
{#if page.error?.canExportSaved}
  <p><a href="/export" download>Export your saved CSV</a></p>
  <p><a href="/export?format=json" download>Export your saved JSON with formulas</a></p>
{/if}
<a href="/">Return to the editor</a>
{#if page.error?.retry === 'signin'}
  <form method="POST" action="/auth/start"><button>Retry sign-in</button></form>
{:else if page.error?.retry === 'open'}
  <a href={page.url.pathname + page.url.search} data-sveltekit-reload>Retry opening the editor</a>
{/if}
<p><a data-report-problem href="/support/report">Report a problem</a></p>
