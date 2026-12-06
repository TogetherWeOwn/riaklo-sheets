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

The source code in this repository is licensed under the [Proprietary License](./LICENSE).

## Trademarks and forks

The Proprietary license applies **only to the source code**. It does not grant any rights to TWO Gaming LLC's trademarks, branding, or trade dress, including the **Riaklo Sheets** name, wordmark, logos, and application icons.

If you fork, redistribute, or build on Riaklo Sheets's source code:

- **Use your own branding.** Replace the Riaklo Sheets name, wordmark, logos, and application icons in any public fork, redistributed build, website, package, or app store listing.
- **Be explicitly clear that your project is unofficial.** Do not use the Riaklo Sheets name, wordmark, logo, or branding in your own projects without making it unmistakably clear that your project is unofficial and not affiliated with or endorsed by TWO Gaming LLC

Using our name, wordmark, logo, or branding in a way that suggests official status or affiliation is trademark infringement and unlawful. **Any project indicating or implying that it is an official version of Riaklo Sheets when it is not will be pursued to the full extent of the law.**

See [TRADEMARK.md](./TRADEMARK.md) for the full trademark and branding policy.
