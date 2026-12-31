# Development-session tracing with Langfuse (retired)

Langfuse tracing of Pi and Claude Code development sessions is retired (FAC-143, decided 2026-12-31). It had mostly stopped delivering, and factory telemetry already records what a session did, locally and without content ([factory telemetry](../runtime/telemetry/README.md)). A pull removes the registration an earlier `pull --langfuse` made ([pull installation](pull-install.md)). Brainfab 10.0.0 deleted the runtime (FAC-145): nothing installs it, and a pull removes the files brainfab installed under `.brainfab/observability/` from a project that still has them, and the folder once it is empty.

Langfuse for the applications a project builds is unaffected: see the `langfuse` skill.
