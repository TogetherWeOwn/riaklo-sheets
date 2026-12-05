<script lang="ts">
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  const back = $derived(`/?sheet=${data.head.id}`);
  const restore = $derived(`/versions?/restore&sheet=${data.head.id}`);
</script>

<svelte:head><title>Version history · {data.appName}</title></svelte:head>

<h1>Version history</h1>
<p><a href={back}>Back to your sheet</a></p>
{#if data.versions.length > 0}
  <p id="version-timestamp">Older versions may show the time they were replaced.</p>
{/if}
{#if data.versions.length === 0}
  <p>No earlier versions are available.</p>
{:else if data.canRestore}
  <form method="POST" action={restore}>
    <input type="hidden" name="revision" value={data.head.revision} />
    <label for="version">Version (UTC)</label>
    <select id="version" name="restore" aria-describedby="version-timestamp" required>
      <option value="" selected disabled>Choose a version</option>
      {#each data.versions as version (version.revision)}
        <option value={version.revision}>
          {new Date(version.saved_at * 1000).toISOString().slice(0, 19).replace('T', ' ')} · {version.revision.slice(0, 8)}
        </option>
      {/each}
    </select>
    <button type="submit">Restore as a new save</button>
  </form>
{:else}
  <ul>
    {#each data.versions as version (version.revision)}
      {@const date = new Date(version.saved_at * 1000).toISOString()}
      <li><time datetime={date}>{date.slice(0, 19).replace('T', ' ')} UTC</time></li>
    {/each}
  </ul>
{/if}

<style>
  form {
    display: grid;
    justify-items: start;
    gap: var(--suite-space-2);
  }

  select {
    max-inline-size: 100%;
    font: inherit;
    min-block-size: 3rem;
  }
</style>
