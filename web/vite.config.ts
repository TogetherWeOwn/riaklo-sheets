import adapter from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [sveltekit({
    adapter: adapter({ config: 'svelte-build.toml' }),
    csp: {
      directives: {
        'base-uri': ['none'],
        'frame-ancestors': ['none'],
        'object-src': ['none'],
        'script-src': ['self', 'https://static.cloudflareinsights.com'],
        'connect-src': ['self', 'https://cloudflareinsights.com']
      }
    }
  })]
});
