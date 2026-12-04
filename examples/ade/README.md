# Mailroom

Mailroom is a local-first issue triage board that uses the dn SDK. It turns
GitHub issues into an inbox for writing deliberate work requests, then runs
research, planning, or kickstart against the selected issue.

The request form uses an email shape: a destination issue, a subject, and a
message with the desired outcome and relevant constraints. It does not use a
chat transcript as the work specification.

## Run it

From a checkout with GitHub access and a supported local agent configured:

```bash
cd examples/ade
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
