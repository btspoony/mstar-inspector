# ADR: One standalone task-page shell for operation flows

Status: implemented — retrospective: shipped in PR #463 (merge `68dd9eef`); filed after the fact
Spec: docs/specs/feature/bot-scope-and-claiming.md § Standalone task pages
Superseded-by: ../feature/2026-12-10-install-claim-separation.md — the repository-claim faces and receipt only; the standalone task-page shell stands

## Problem

The setup and claim faces lived outside the console and outside its design
system. `setupDocument` (`src/dashboard/index.ts`) emitted a doctype, a title and
a body with no stylesheet, so `/setup/:appId` and `/setup/:appId/result`
rendered in browser defaults; the result and notice faces each composed their
own page. Every new state — fully claimed, no admin, credentials incomplete,
too large, refusal — added another copy of the same markup, and the visual
prototype `src/design-system/prototypes/claim-flow.html` could not act as a
contract because no shared slot structure existed to conform to.

The flow also carried two claim models behind one page. A secret-less App still
claims an installation whole, first binder wins, so its copy promises
exclusivity and a conflict. An App with a stored OAuth client secret claims
repositories instead: one installation serves several workspaces, and the
confirmation page lists what the caller will actually take. Rendering the
installation-wide sentences on the repository face promised a boundary the
claim does not have, and rendering repository eligibility on the legacy face
promised a split that claim does not make.

Two reads were stale for the same reason. A repository claim writes
`installation_repo_claims` and never `bound_workspace_id`, so both pending
reads kept offering an installation the workspace had already claimed from, and
that offer could only answer 409. The App detail had no receipt either: the
claim's outcome lived on a one-time result page, and the detail could not say
which repositories this workspace holds.

## Decision

### One shell owns every standalone task page

`taskPage` (`src/dashboard/views.ts`) is the only page frame for operation
faces: a page plane, a masthead carrying the brand and the signed-in identity, a
single card, a heading and lede, optional facts, pre-rendered content, one
notice, one action row with at most one primary action, and an optional footer
note. `refusal` drops the masthead and the identity line and places the brand
inside the card, for faces that must not look like a signed-in console.
`setupDocument` is deleted. `setupConfirmPage`, `claimResultPage` and
`claimNoticePage` (`src/dashboard/index.ts`) all render through `taskPage`, and
so do the SSR refusal faces `errorPage`,
`forbiddenPage`, `notFoundPage`, `noticePage`, `removedPage` and
`maintenancePage` (`src/dashboard/views.ts`).

The shell escapes `heading`, `lede` and each fact's label and value.
`notice.text`, `content`, `actions` and `meta` arrive pre-rendered because
callers compose links, lists and forms, and every current caller escapes its
interpolations. The shell owns the
page-level concerns — title, theme bootstrap, the one `<style>` block — so a
caller cannot reintroduce a second stylesheet or a second doctype.

### Zero-build, and tokens from the generated table

The shell is TypeScript template HTML, like the rest of the SSR face: no build
step, no client bundle, no new dependency. It reads the generated SSR token
table in `ssr-tokens.generated.ts` and never imports the SPA token bundle, so
the palette exists once and the SSR face cannot drift from the design system's
token source. Dark is the deterministic default; the pre-paint bootstrap in
`page()` honors the stored `mstar.dashboard.theme` choice before first paint,
and an unreadable value stays unset rather than guessing a theme.

The static prototype `src/design-system/prototypes/claim-flow.html` is the
visual contract: layout, slot order and action placement are read from it, not
invented per page. Product copy stays in `src/i18n/*`; the prototype names the
shipped strings, it does not become their source.

### Claim mode is explicit

`claim_mode` (`PendingBindRow` in `src/spa/pages/data.ts`) states which model an
installation's claim follows, and both pending store reads produce it:
`listPendingInstallations` and `listWorkspacePendingInstallationsNamed`
(`src/dashboard/apps-store.ts`) derive it from whether the App stores a client
secret. The SPA pending surfaces read that field and choose their copy from it.
The SSR confirmation page does not read the row: `setupConfirmPage` branches on
its own `repoFace` input, derived from the same App credential fact (a stored
client secret), so both surfaces split on one stored fact without sharing a
payload. Neither mixes the two vocabularies:

- **`repo`** — repository-scoped. The page lists the repositories the caller
  administers, leads with repository eligibility and closes with the note that
  only those repositories are taken and one another workspace already claims
  stays with it.
- **`installation`** — the secret-less legacy whole-installation claim. The page
  keeps the exclusivity statement and the first-binder conflict notice.

The irreversibility line is shared by both, because neither claim is undone from
this page.

### A repository claim leaves a receipt and clears its pending row

A repository claim writes `installation_repo_claims` and no binding, so the App
detail payload carries `workspace_claims`: this workspace's repository claims,
one `installation_id` / `repo_owner` / `repo_name` row each, with other
workspaces' rows filtered out at the read. That list is the persistent receipt
the detail shows after the one-time result page is gone.

Both pending reads exclude an installation this workspace already claimed a
repository from (`notRepoClaimedSql`, `src/dashboard/apps-store.ts`), in
addition to excluding installations bound to a live workspace. The exclusion is
scoped to the addressed workspace: the installation stays pending for every
other workspace, and the physical row is untouched.

## Alternatives considered

- **Style only `setupDocument`.** Rejected: it leaves each state composing its
  own body, so the result and notice faces keep their copies and the next state
  copies them again. Styling also gives the prototype nothing to be a contract
  of — there is still no slot structure to conform to.
- **Reuse the former `authFace` for every state.** Rejected: that frame was the
  sign-in and identity frame — brand over a narrow card — and it has no facts,
  content, notice or action slots. A successful claim result would render in
  the shape of a failed sign-in, and the refusal faces would keep their separate
  composition.
- **Load the SPA bundle or its CSS into the SSR face.** Rejected: these pages
  are zero client runtime, and importing the SPA token bundle would add a build
  chain and a second palette source to a face that must stay a template string.
- **Give each page its own shell.** Rejected: that is the problem being fixed.
  Per-page shells cannot share the theme bootstrap, the token table or the
  action-row rule, so every page drifts independently.
- **Replace the legacy copy globally with repository copy.** Rejected: the
  secret-less path still claims the whole installation, first binder wins.
  Repository copy there would promise that one installation can serve several
  workspaces, which that claim path does not allow; exclusivity and conflict are
  its real contract.
- **Keep the result page as the only claim receipt.** Rejected: it is reachable
  once, from a signed cookie, and disappears with the visit. The App detail is
  where a manager returns to check what the workspace holds, so the receipt
  belongs on its payload.

## Consequences

- **One frame, one stylesheet.** A new standalone state renders through
  `taskPage`; a caller that emits its own doctype or copies the `<style>` block
  reintroduces the drift this record removes, and the token table's coverage no
  longer describes that page.
- **Mode is a decision, not a sentence.** `claim_mode` is the only switch
  between the two copy sets. A new claim state must declare which mode it
  belongs to; defaulting to the legacy sentences would state exclusivity over a
  repository claim.
- **Receipt and pending list move together.** `workspace_claims` on the detail
  and the pending reads' `notRepoClaimedSql` exclusion describe the same fact
  from two sides. Dropping one leaves the detail silent or the pending list
  offering an installation whose claim can only be refused.
- **The prototype and the implementation change together.** The static
  prototype is the layout contract, so a new slot or a moved primary action is
  edited in both, and the prototype's copy references are refreshed with the
  shipped i18n strings rather than becoming a second copy source.
- **Spec freshness.** `docs/specs/feature/bot-scope-and-claiming.md` §
  Standalone task pages, § Pending installations and binding, the confirmation
  paragraph and the App-detail payload paragraph state this behaviour and were
  updated in the same change; they are the current-state authority this record
  explains.
