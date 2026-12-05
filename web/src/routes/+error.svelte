<script lang="ts">
  import { page } from '$app/state';
  import { reportProblemHref } from '../lib/support';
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
<p><a data-report-problem href={reportProblemHref(page.error?.requestId)}>Report a problem</a></p>
