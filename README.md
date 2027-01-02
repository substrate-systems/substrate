# Substrate

Public homepage for Substrate — a foundational systems company.

## Development

```bash
npm install
npm run dev
```

### Windows Development

On Windows, `npm run dev` automatically handles stale lock files and process cleanup. The dev server will:

- Detect and kill any existing Next.js dev processes for this repo
- Remove stale `.next/dev/lock` files
- Start cleanly on port 3000 every time

This prevents "unable to acquire lock" errors and port hopping after crashes or forced terminal closes.

## Type check

`npm run typecheck:fast` checks the types of the whole repository with TypeScript 7. CI decides with the project's own compiler, `npx tsc --noEmit`.

## Build

```bash
npm run build
npm start
```

## Stack

- Next.js 16 (App Router)
- TypeScript
- Tailwind CSS v4

This single codebase serves the marketing site, the blog, the Hosted Backup API (publicly: **Endstate Cloud**), and the account surface. There is no separate backend service.

## Content discipline

Public copy on this site must match the canonical product facts. The source of truth for product positioning lives in the owner's private product notes. Check those before adding or editing any product description.

### Endstate

- **Scope.** Endstate sets up and restores machines. The Go engine runs on **Windows, Linux and macOS**; Endstate's `docs/COMPATIBILITY.md` names the package backends on each. The desktop app runs on **Windows** only. Moving a machine's state from one operating system to another, such as Windows to Linux, is forward work: never describe it as shipped.
- **Stack.** Go end-to-end engine (CLI). The desktop GUI is **shipped** — Tauri shell in Rust + TypeScript with shadcn/ui (`github.com/substrate-systems/endstate-gui`). Don't describe the GUI as planned or coming.
- **Endstate Cloud.** The managed backup service is called **Endstate Cloud** in all current public copy. "Hosted Backup" survives only as internal identifiers — env vars, route paths, module names, TypeScript symbols, the `hostedBackup` capabilities key, and DB columns — plus narrowly qualified instructions for older desktop versions. Those retentions are deliberate and enumerated in [`docs/naming.md`](./docs/naming.md); do not rename them, and do not write "Hosted Backup" in new public copy. The Endstate _product_ is not renamed — only the managed service.
- **Hosted Backup API.** The API is part of this Next.js codebase — see the "Hosted Backup" section below. There is no separate "Substrate backend" service and no Elixir backend anywhere. If copy implies a separate service, fix it.
- **Support Endstate.** Voluntary one-time contributions, never "Supporter License". Supporting unlocks nothing: no licence key, no entitlement, no feature flag, no recurring obligation. If copy implies otherwise, fix it.
- **Roadmap framing.** Linux and macOS support comes from the Go engine's Nix realizer, with an opt-in Homebrew lane on macOS; never call it "additional platform drivers". Moving state between operating systems is the forward work.

### Q

- When a count is needed, write "around 500 testers" — without "active". Don't write "active testers" or "active users". `useq.ai` is not controlled from this repo; if it states something different, surface the conflict rather than silently editing it from here.

### Hugo's personal stack

If the site references languages he writes day-to-day, the defendable list is **Elixir, PHP, Python, TypeScript**. Go, Rust, and PowerShell appear in product context (Endstate engine, GUI shell, etc.) and may be described that way, but should not be claimed as personal language depth.

## SEO / link previews

Every page emits Open Graph and Twitter Card meta tags so previews render on LinkedIn, X, Slack, Discord, and iMessage.

**Where the tags come from**

- Site-wide defaults: `src/app/layout.tsx` exports a `metadata` object with `metadataBase`, a title template (`%s · Substrate`), `openGraph`, and `twitter` defaults. Relative URLs (e.g. `/api/og`) are resolved against `metadataBase` at render time.
- Per-route overrides: a route segment can export `metadata` from `layout.tsx` (e.g. `src/app/work/layout.tsx`) or `generateMetadata` from `page.tsx`. The closest definition wins.
- Per-post: `src/app/blog/[slug]/page.tsx` pulls `title` / `description` / `published` from the post frontmatter and passes the title into the OG image URL.

**Dynamic OG images**

`src/app/api/og/route.tsx` renders a 1200×630 PNG with `next/og` (Satori). It reads a `?title=...` query param; missing or empty title falls back to the site default.

Example URLs:

- `https://substratesystems.io/api/og` — default
- `https://substratesystems.io/api/og?title=Proof%20of%20work` — per-page

**Adding metadata to a new page**

For a static page, export `metadata` from the route's `page.tsx` (or `layout.tsx` if you also want the children to inherit). Set at minimum a `title` and `description`; add `openGraph.images` and `twitter.images` pointing to `/api/og?title=<urlencoded title>` so the link preview renders the right card:

```ts
import type { Metadata } from "next";

const TITLE = "Example";
const DESCRIPTION = "One-line summary.";
const OG_IMAGE = `/api/og?title=${encodeURIComponent(TITLE)}`;

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  openGraph: {
    title: `${TITLE} · Substrate`,
    description: DESCRIPTION,
    url: "/example",
    images: [{ url: OG_IMAGE, width: 1200, height: 630, alt: TITLE }],
  },
  twitter: {
    card: "summary_large_image",
    title: TITLE,
    description: DESCRIPTION,
    images: [OG_IMAGE],
  },
};
```

For a new blog post, do nothing extra — drop a `.md` file in `content/blog/` with `title` / `description` / `published` frontmatter and the OG image is generated automatically.

**Verifying previews post-deploy**

- LinkedIn Post Inspector: <https://www.linkedin.com/post-inspector/> — paste the URL; LinkedIn caches aggressively, so use this to force a re-scrape after any metadata change.
- X / Twitter Card Validator: <https://cards-dev.twitter.com/validator>
- Slack: paste the link into any channel; if the preview is stale, edit the message and re-paste, or use `/remind` to unfurl.
- Quick local check:

  ```bash
  npm run build && npx next start
  curl -s http://localhost:3000/blog/<slug> | grep -E 'og:|twitter:'
  open http://localhost:3000/api/og?title=Test+Title
  ```

## Hosted Backup

> Internal name. The public name of this service is **Endstate Cloud** — see [`docs/naming.md`](./docs/naming.md). Everything below is wire protocol and configuration, where the original identifiers are load-bearing and stay.

The substrate also serves as the auth issuer + metadata store + presigned-URL minter for **Endstate Hosted Backup v2**. Protocol locked in [`hosted-backup-contract.md`](./hosted-backup-contract.md) (OIDC discovery, EdDSA JWTs, Argon2id-derived `serverPassword + masterKey` split, R2 storage with 5-version retention).

**Local migrations.** Set `LOCAL_DATABASE_URL` to a disposable database before running these commands.

```bash
env -u DATABASE_MIGRATION_URL DATABASE_URL="${LOCAL_DATABASE_URL:?}" npm run migrate:dry
env -u DATABASE_MIGRATION_URL DATABASE_URL="${LOCAL_DATABASE_URL:?}" npm run migrate
```

The runner prefers `DATABASE_MIGRATION_URL` when both variables are set. The local commands clear it for each invocation. Applying migrations creates the tracking table if needed. The dry run only lists pending migrations.

In production, a protected GitHub job (`.github/workflows/migrate-database.yml`) applies the migrations and the grants script for each commit that lands on `main`.
It then records the commit's schema release. The production build reads its schema release and never migrates. [`docs/runbooks/production-keys-and-storage.md`](./docs/runbooks/production-keys-and-storage.md) describes the job and the manual run.

**JWT signing key.** Generate the active EdDSA keypair (and optionally insert the public-key row into `signing_keys`):

```bash
tsx scripts/generate-jwt-keypair.ts            # print env vars only
tsx scripts/generate-jwt-keypair.ts --commit   # also INSERT the public key row
```

Then set `ENDSTATE_JWT_PRIVATE_KEY_HEX` and `ENDSTATE_JWT_ACTIVE_KID` in your environment.

**Env vars (Hosted Backup-specific).**

| Variable                       | Purpose                                                                                    |
| ------------------------------ | ------------------------------------------------------------------------------------------ |
| `DATABASE_URL`                 | Postgres connection string for the production database on the control server               |
| `ENDSTATE_OIDC_ISSUER_URL`     | OIDC issuer URL (`iss` claim, JWKS URL prefix). Defaults to `https://substratesystems.io`. |
| `ENDSTATE_JWT_PRIVATE_KEY_HEX` | 32-byte seed (hex) for the active JWT signing key                                          |
| `ENDSTATE_JWT_ACTIVE_KID`      | `kid` for the active signing key (matches a row in `signing_keys`)                         |

**R2 (object storage).** Hosted Backup uses Cloudflare R2 for encrypted blob storage. Create a bucket; mint an R2 token scoped to that bucket; set:

| Variable                        | Purpose                                         |
| ------------------------------- | ----------------------------------------------- |
| `ENDSTATE_R2_ACCESS_KEY_ID`     | R2 token's access key                           |
| `ENDSTATE_R2_SECRET_ACCESS_KEY` | R2 token's secret                               |
| `ENDSTATE_R2_BUCKET`            | Bucket name (e.g. `endstate-backups`)           |
| `ENDSTATE_R2_ENDPOINT`          | `https://<account-id>.r2.cloudflarestorage.com` |
| `HOSTED_BACKUP_QUOTA_BYTES`     | Optional override of the 1 GiB per-user quota   |

The server only mints presigned PUT/GET URLs (5-minute TTL); chunks transit directly between client and R2.

**Paddle webhook.** Hosted Backup adds a second webhook receiver at `/api/webhooks/paddle` for subscription events. It reuses the existing `PADDLE_WEBHOOK_SECRET` and `PADDLE_API_KEY`. Configure Paddle to deliver subscription events to this URL in addition to the existing license webhook.

See the configured env vars in your hosting environment for the full list.

## License

Copyright © 2026 Substrate Systems OÜ.

The source code is licensed under AGPL-3.0-or-later. See [LICENSE](LICENSE). The license covers:

- the code under `src/`, `scripts/`, `e2e/` and `migrations/`;
- the configuration under `ops/` and `contracts/`;
- the build and tool configuration files at the repository root.

Everything else is not covered, and all rights to it are reserved unless [ATTRIBUTIONS.md](ATTRIBUTIONS.md) names a different license for an item. This includes the files under `public/` (photography, images, video, downloads and site text), the written content under `content/`, and the documentation under `docs/` and `openspec/`. The Substrate, Exomem and Endstate names are not licensed for use.
