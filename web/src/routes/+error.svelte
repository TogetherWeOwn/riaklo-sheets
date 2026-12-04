<script lang="ts">
  import { page } from '$app/state';
</script>

<svelte:head><title>Request failed</title></svelte:head>

<h1>Request failed</h1>
<p>{page.error?.message}</p>
<p>Request ID <code data-request-id>{page.error?.requestId}</code></p>
<a href="/">Return to the editor</a>
