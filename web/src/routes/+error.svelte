<script lang="ts">
  import { page } from '$app/state';
</script>

<svelte:head><title>Request failed</title></svelte:head>

<h1>Request failed</h1>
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
  <a href={page.url.pathname + page.url.search} data-sveltekit-reload>Retry opening the saved sheet</a>
{/if}
<p><a data-report-problem href="/support/report">Report a problem</a></p>
