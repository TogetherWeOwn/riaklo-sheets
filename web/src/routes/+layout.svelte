<script lang="ts">
  import Shell from 'suite-web-shell/Shell.svelte';
  import type { LayoutProps } from './$types';

  let { data, children }: LayoutProps = $props();
</script>

<Shell appName={data.appName}>
  {@render children()}
</Shell>
