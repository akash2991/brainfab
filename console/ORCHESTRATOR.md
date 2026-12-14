# Orchestrator (local, opt-in)

S1 integration: mount a primary navigation item **Orchestrator** at `/orchestrator.html`. The view, its JS and its collector are independent of the shared snapshot. Keep this view and API off public deployments, reverse proxies and shared tunnels. The normal server has no conversation selected.

Start the loopback console with `FACTORY_PRIVATE_PARENT` set to an absolute path to the project’s reviewed local manifest (owner-only file, outside Git and outside the static tree). Capture is a read-through projection: loading the view backfills from its pinned first handoff; the open view refreshes every 30s. Reloading does not append rows. Pi’s parent transcript is the ongoing log, not the routing decisions. Nothing fetches from Linear, GitHub, Herdr or worker transcripts. The view is not a durable backup of the source log.

Manifest fields:
- `root`, `parent`, `first`: canonical project root, exact Pi owner session UUID, first handoff entry ID. The database must name that project and that parent under its own Pi session directory. An owner change does not switch conversations.
- `turns`: by public message ID, `{digest,text,topics}`. Digest is SHA-256 of UTF-8 text parts joined with newline, before redaction. Text is a locally reviewed, redacted copy; never paste terminal dumps, command arguments, secrets, thinking, attachments or worker conversations. Do not store the manifest in a PR or ticket.
- `topics`: local topic key to `[label, decisionIds, nextAction]`. Use the same key for extensions. Split compound asks and keep unrouted topics with an empty decision list. `routes` maps verified decision ID to SHA-256 of its request. Check the decision and public conversation before associating them; timing alone is not evidence. Session state is a routing record, not a verified provider state.
- `summaries`: SHA-256 of the latest session summary to reviewed, redacted status text. Unreviewed new summaries are visibly withheld.

To extend coverage, review only public parent text and relevant routing records locally, update the projections atomically and retain `0600` permissions. Newly observed message IDs and timestamps appear immediately; their text and routing remain a visible review gap until approved. If the pinned parent or project cannot be verified, the response contains only a coverage gap. Do not auto-select a different session.
