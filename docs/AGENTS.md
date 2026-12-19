# Documentation Agent Instructions

## Package Identity
- Mintlify documentation source for docs.x402.org
- MDX/Markdown files with `docs.json` as navigation configuration

## Directory Structure
- `advanced-concepts/` — Advanced topics (lifecycle hooks, etc.)
- `core-concepts/` — Protocol explanations (HTTP 402, client-server, facilitator, wallet)
- `schemes/` — Payment scheme documentation with end-user server/client setup
- `extensions/` — x402 extension documentation (Bazaar discovery, and future extensions)
- `getting-started/` — Quickstart guides for buyers and sellers (MDX files with tabs)
- `guides/` — How-to guides (MCP server, v1→v2 migration)
- `dev-tools/` — Curated third-party SDKs, extensions, and facilitators
- `introduction.md` — Welcome/landing page
- `faq.md` — Frequently asked questions
- `docs.json` — Mintlify navigation and configuration
- `sdk-features.md` - Feature list of SDKs

## Style Guidelines
- Use TypeScript for primary code examples (it's the reference SDK)
- For scheme pages, lead with server setup before client setup
- Keep scheme overviews network-agnostic; put network-specific behavior in the relevant scheme page section and link to specs for protocol details
- Include error handling in all API examples
- Write for developers with 2-5 years experience
- Use MDX components (`<Tabs>`, `<Tab>`, `<Callout>`, `<Card>`) for interactive content
- Show both success and error response examples for API endpoints
- Use real-world parameter values in examples (not foo/bar placeholders)

## Conventions
- DO: Add new pages to `docs.json` navigation
- DO: Include code examples from real SDK files (not made-up snippets)
- DO: Link to relevant specs in `specs/` for protocol details
- DO: Use `<Tabs>` for multi-language code examples
- DO: Add frontmatter (title, description) to all pages
- DO: Link scheme pages to relevant server/client examples
- DON'T: Duplicate protocol details from `specs/` — link instead
- DON'T: Add pages without updating `docs.json`
- **Git: Create PRs for review; NEVER commit directly to main**

## Spec-Only Schemes and Networks

The docs must not state or imply support that the repository does not contain.

- A scheme, network or asset transfer method is **implemented** only if code for it exists under `typescript/packages/mechanisms/`, `go/mechanisms/` or `python/x402/mechanisms/`. A file in `specs/` alone does not make it implemented.
- Anything with a spec and no SDK code is **spec-only**. It stays visible in the docs, so that people building for that network find the spec, but always labelled as having no reference implementation in this repository. Never describe it with "supports", "supported" or "implementation", and never add it to lists or tables of supported networks, tokens or schemes.
- A network with no SDK code for any scheme gets exactly one line, in the "Spec-only networks" section of `core-concepts/network-and-token-support.mdx`: its name, its CAIP-2 identifier form and one link per existing spec, each labelled with its scheme (for example "`exact` spec", "`upto` spec"). When another scheme is specified for that network, add its link to the same line. Add nothing else for it: no setup section, no code example, no `sdk-features.md` row.
- A spec-only scheme or asset transfer method on a network that is otherwise implemented gets no docs change.
- When an SDK implementation merges, move the network out of that section and into the supported lists.
- Which SDK implements a feature is recorded in `sdk-features.md` only. Prose pages describe the feature and link to that page; do not name SDKs in prose to say which ones support something.

## Touch Points / Key Files
- `introduction.md` — Landing page
- `faq.md` — Frequently asked questions
- `docs.json` — Navigation and configuration (MUST update when adding pages)
- `core-concepts/*` — Conceptual documentation
- `schemes/*.mdx` — Payment scheme docs. Keep `overview` network-agnostic; individual scheme pages may include network-specific SDK setup and spec links
- `extensions/*.mdx` — Extension documentation (Bazaar, future extensions)
- `advanced-concepts/*.mdx` — Advanced topics (lifecycle hooks for custom workflows, etc.)
- `getting-started/*.mdx` — Quickstart guides (MDX for tab components)
- `guides/*.mdx` — How-to guides
- `dev-tools/*.md` — Curated third-party SDKs, extensions, and facilitators
- `sdk-features.md` — Update when SDK capabilities change

## File Extensions
- Use `.md` for standard markdown pages
- Use `.mdx` for pages with React components (Tabs, Cards, etc.)

## Common Gotchas
- `docs.json` controls Mintlify navigation; pages not listed won't appear
- Images/diagrams go in project root `static/` directory
- Code examples should reference actual SDK file paths
- Links between pages should omit file extensions (e.g., `../core-concepts/http-402` not `../core-concepts/http-402.md`)

## Pre-PR Checks
- All links work (no broken references)
- New pages added to `docs.json` navigation
- Code examples are from actual SDK files and compile
- Frontmatter present on all pages (title, description)
- MDX syntax is valid (run `mint dev` to verify)

## Agent Behavior Rules (Automated Workflows)

When triggered by GitHub Actions or other automated workflows:

### DO
- ONLY update documentation directly related to the specific code changes
- Focus on the files and commits mentioned in the trigger
- Update `getting-started/quickstart-for-buyers.mdx`, `getting-started/quickstart-for-sellers.mdx`, and `sdk-features.md` if API signatures change
- Update quickstart guides if SDK usage patterns change
- Do not open a second PR for a change that an open `mintlify/docs-update-*` pull request already documents. A different change to the same page still gets its own PR
- Title the pull request with the documented change, never "Pull request for mintlify/docs-update-…"
- Update core-concepts if protocol behavior changes

### DO NOT
- Perform general documentation audits or sync operations
- Add documentation for ecosystem partners not mentioned in the code change
- Add documentation for features unrelated to the trigger
- Create PRs for trivial changes (comment removal, formatting, etc.)
- Sync ecosystem partner data from `typescript/site/app/ecosystem/` unless explicitly changed

### Code-to-Doc Mapping (for automated updates)

| Code Change | Doc Update Required |
|-------------|---------------------|
| `typescript/packages/core/src/*.ts` API changes | `core-concepts/*`, `getting-started/quickstart-for-buyers.mdx`, `getting-started/quickstart-for-sellers.mdx` |
| `typescript/packages/extensions/src/*.ts` Extensions changes | `extensions/*.mdx` |
| `typescript/packages/mechanisms/**/*.ts` API changes | `schemes/*.mdx`, `core-concepts/network-and-token-support.mdx`, `sdk-features.md`. Add a newly implemented network to the identifier list and token table; if it is listed under "Spec-only networks", move it. |
| `typescript/packages/*/src/*.ts` API changes | `getting-started/quickstart-for-buyers.mdx`, `getting-started/quickstart-for-sellers.mdx`, `sdk-features.md` |
| `python/x402/*.py` API changes | `getting-started/quickstart-for-buyers.mdx`, `getting-started/quickstart-for-sellers.mdx`, `sdk-features.md` |
| `python/x402/mechanisms/**/*.py` API changes | `schemes/*.mdx`, `core-concepts/network-and-token-support.mdx`, `sdk-features.md`. Add a newly implemented network to the identifier list and token table; if it is listed under "Spec-only networks", move it. |
| `python/x402/extensions/*.py` Extensions changes | `extensions/*.mdx` |
| `go/*.go` API changes | `getting-started/quickstart-for-buyers.mdx`, `getting-started/quickstart-for-sellers.mdx`, `sdk-features.md` |
| `go/mechanisms/**/*.go` API changes | `schemes/*.mdx`, `core-concepts/network-and-token-support.mdx`, `sdk-features.md`. Add a newly implemented network to the identifier list and token table; if it is listed under "Spec-only networks", move it. |
| `go/extensions/*.go` Extensions changes | `extensions/*.mdx` |
| `specs/schemes/*.md` protocol changes | `schemes/*.mdx` (see "Spec-Only Schemes and Networks") |
| `specs/*.md` protocol changes | `core-concepts/*` |
| `specs/extensions/*.md` Extensions changes | `extensions/*.mdx` (only if SDK implementation exists) |
| Comment removal, formatting | NO update needed |
| Test file changes | NO update needed |
| Build/CI config changes | NO update needed |
| Ecosystem partner metadata only | NO update needed (`partners-data/` is not the docs source of truth; curated listings live in `dev-tools/`) |

### When to Skip (No PR)

If the code changes are limited to:
- Removing or adding code comments
- Formatting/style changes (prettier, linting)
- Test files only (`*.test.ts`, `__tests__/`, etc.)
- CI/build configuration only (`.github/`, `turbo.json`, etc.)
- Dependency updates without API changes (`package.json`, `go.mod`, etc.)
- Ecosystem partner metadata (`typescript/site/app/ecosystem/partners-data/`)
- Legacy packages (`typescript/packages/legacy/*`, `go/legacy`, `python/legacy`)
- Spec-only changes (see "Spec-Only Schemes and Networks")

Then report "No documentation updates needed" and **do not create a PR**.

### SDK Feature Parity Document

When SDK code changes involve:
- New mechanisms in `*/mechanisms/`
- New extensions in `*/extensions/`
- New hooks in client/server/facilitator files

Update `sdk-features.md` to reflect the current state. Check every SDK that has a column in `sdk-features.md` when updating.
