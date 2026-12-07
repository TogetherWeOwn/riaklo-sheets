# Riaklo Sheets

Riaklo Sheets is the spreadsheet app of the Riaklo suite at sheets.riaklo.com: a SvelteKit web Worker in `web/` in front of a private Rust sheet API Worker in `workers/api/`, with sheet bodies in Kofra storage and the shared suite account, billing and web shell from TogetherWeOwn/riaklo.

## Documentation

- [Release runbook](./docs/operations/03_release.md)
- [Isolated test site](./docs/operations/test-site.md)
- [Reliability watch](./docs/operations/reliability.md)

[All docs](./docs/README.md) has the full list.

## Contributing

We have limited review capacity. Small, focused fixes are the most likely to be merged. Features need an approved discussion first.

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) before you report a bug or open a pull request.
- Put feature requests in [Ideas](https://github.com/TogetherWeOwn/riaklo-sheets/discussions/categories/ideas).
- Build from source with the [development runbook](./docs/operations/00_development.md#first-checkout). The [architecture overview](./docs/internals/01_architecture.md) explains how it works.

## License

Copyright (c) 2026 TWO Gaming LLC. All rights reserved. No licence is granted to use, copy, modify, or distribute the source code; see [LICENSE](./LICENSE).

## Trademarks

The **Riaklo Sheets** name, wordmark, logos, and application icons belong to TWO Gaming LLC. Do not use them in a way that suggests official status, sponsorship, or affiliation. For permission requests or to report impersonation, contact [legal@two.gg](mailto:legal@two.gg).
