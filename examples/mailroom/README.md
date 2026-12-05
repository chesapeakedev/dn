# Mailroom

Mailroom is a local-first issue triage board that uses the dn SDK. It turns
GitHub issues into an inbox for writing deliberate work requests, then runs
research, planning, or kickstart against the selected issue.

The request form uses an email shape: a destination issue, a subject, and a
message with the desired outcome and relevant constraints. It does not use a
chat transcript as the work specification.

## Run with Deno

From a checkout with GitHub access and a supported local agent configured:

```bash
cd examples/mailroom
deno task start
```

Open <http://127.0.0.1:8765>. Mailroom reads open issues from the current
checkout's GitHub remote and stores requests and research notes under
`.dn/mailroom/`. Plans and kickstart changes use the current checkout as their
workspace.

The server binds to localhost and runs the automation SDK in unattended mode.
Use the explicit **Research**, **Plan**, **Implement plan**, and **Kickstart**
actions to choose what dn should do for a saved request. A plan can be opened
from its card and implemented after review. Kickstart uses `publish: "none"`.

## Run with Node or Bun

Install workspace dependencies from the repository root, then run one of the
servers from the Mailroom directory:

```bash
npm install # or: bun install, from the repository root
cd examples/mailroom
npm run start:node
npm run start:bun
```

Node.js 22.18 or newer is required for direct TypeScript imports in the example.
Node and Bun use the same `@chesapeake/dn` package entry points as the Deno
server. The repository root package maps those entry points to the SDK source
and installs its npm dependencies; Deno resolves the SDK through `deno.json`.

## Browser tests

Install the Chromium browser once, then run the same browser checks against all
three server runtimes from `examples/mailroom`:

```bash
npm install # from the repository root, if you have not installed yet
cd examples/mailroom
npx playwright install chromium
npm run test:e2e
```

The Playwright suite lives in `tests/`. It uses a fixture issue and isolated
request storage, so it does not need GitHub authentication or an agent harness.
