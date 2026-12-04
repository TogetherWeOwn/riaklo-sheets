import adapter from '@sveltejs/adapter-cloudflare';

export default {
  kit: { adapter: adapter({ config: 'svelte-build.toml' }), csp: { directives: {
    'base-uri': ['none'],
    'frame-ancestors': ['none'],
    'object-src': ['none'],
    'script-src': ['self', 'https://static.cloudflareinsights.com'],
    'connect-src': ['self', 'https://cloudflareinsights.com']
  } } }
};
