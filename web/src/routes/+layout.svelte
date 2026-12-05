<script lang="ts">
  import Shell from 'suite-web-shell/Shell.svelte';
  import type { LayoutProps } from './$types';

  let { data, children }: LayoutProps = $props();
</script>

<Shell appName={data.appName}>
  {#snippet footer()}
    <nav aria-label="Support">
      <ul>
        <li><a href="/support">Help and FAQs</a></li>
        <li><a href="/support/export">Export help</a></li>
        <li><a href="/support/report">Report a problem</a></li>
      </ul>
    </nav>
  {/snippet}
  {@render children()}
</Shell>

<style>
  ul {
    display: flex;
    flex-wrap: wrap;
    gap: var(--suite-space-1) var(--suite-space-3);
    padding: 0;
    margin: 0;
    list-style: none;
  }

  a { color: inherit; }
</style>
