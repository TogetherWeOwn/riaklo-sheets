<script lang="ts">
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
</script>

<svelte:head><title>Report a problem</title></svelte:head>

<h1>Report a problem</h1>
{#if data.intakeHref}
  <p><a href={data.intakeHref} rel="noreferrer">Open the support report form</a></p>
{:else}
  <p>Reports are currently closed. Save these details to share with support when reporting opens.</p>
{/if}
<ol>
  <li>Copy the request ID shown with the error.</li>
  <li>Note when it happened, what you were trying to do, and what you saw.</li>
  <li>Leave out passwords, sign-in links, and private content.</li>
</ol>
