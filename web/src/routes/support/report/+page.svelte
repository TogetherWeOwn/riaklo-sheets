<script lang="ts">
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
</script>

<svelte:head><title>Report a problem</title></svelte:head>

<h1>Report a problem</h1>
{#if data.requestId}
  <p>Request ID <code>{data.requestId}</code></p>
{/if}
<p>Reports are currently closed. Save these details to share with support when reporting opens.</p>
<ol>
  <li>Copy the request ID shown with the error.</li>
  <li>Note when it happened, what you were trying to do, and what you saw.</li>
  <li>Leave out passwords, sign-in links, and private content.</li>
</ol>
