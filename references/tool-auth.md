# Tool Authentication for Linear and GitHub

Every persona reaches Linear and GitHub through an MCP server or a CLI. Credentials are never in the repository: they come from a CLI login, an OAuth store, or environment variables on the machine running the agent. The server entries are below. For Claude Code and Pi, copy them as they are. Other tools understand neither command-based key, so build `Authorization: Bearer <token>` from `GITHUB_PAT` in that tool's own variable syntax (the per-tool table). Tools that only have a global config get the snippets below.

## Servers and credentials

| Server | URL | Auth |
|---|---|---|
| Linear | `https://mcp.linear.app/mcp` | OAuth on first use (browser prompt); no variable needed. Headless fallback: `LINEAR_API_KEY` against the GraphQL API |
| GitHub | `https://api.githubcopilot.com/mcp/` | `Authorization: Bearer <token>`. Default: the `gh` CLI login, read when the server connects (`gh auth token`), so no token is stored in a file or the environment. The MCP server then has the scopes and the account of that login: check them with `gh auth status`. `gh auth switch` changes the account the server uses. Fallback, for tools that cannot run a command or when narrower access or a fixed identity is needed: `$GITHUB_PAT`, a fine-grained token with `contents`, `pull_requests`, `metadata`, `actions:read` (add `issues` if used) |

Set once per machine: `gh auth login` for GitHub. Only the fallbacks need variables, for example in the shell profile:

```bash
export GITHUB_PAT=github_pat_...    # only for tools without a command-based header
export LINEAR_API_KEY=lin_api_...   # only for CLI/API fallbacks
```

An empty variable is not a missing one: `Bearer ${GITHUB_PAT}` with `GITHUB_PAT` unset sends `Bearer ` and the server answers 400 "Authorization header is badly formatted".

### GitHub entry for Claude Code and Pi

One entry serves both. Claude Code runs `headersHelper` and ignores `auth` and `bearerToken`. Pi (`pi-mcp-adapter`) runs the `!` command in `bearerToken` when it connects and ignores `headersHelper`. Neither stores the token.

```json
{
  "mcpServers": {
    "github": {
      "type": "http",
      "url": "https://api.githubcopilot.com/mcp/",
      "headersHelper": "t=$(gh auth token --hostname github.com) && [ -n \"$t\" ] && printf '{\"Authorization\":\"Bearer %s\"}' \"$t\"",
      "auth": "bearer",
      "bearerToken": "!gh auth token --hostname github.com"
    }
  }
}
```

Both commands ask for the github.com token explicitly, so a `GH_HOST` pointing at another host is never sent here. If `gh` is missing or logged out, the server does not connect. Pi reports that the command failed. Claude Code shows "Incompatible auth server: does not support dynamic client registration", and `claude --debug` logs that the `headersHelper` returned no valid value. Run `gh auth login`, or use the `GITHUB_PAT` form for that tool.

If a project gitignores `.mcp.json`, a worktree does not have it. An agent that works in worktrees then also needs the servers in its tool's user-level config: in Pi, the `mcpServers` entries above in `~/.pi/agent/mcp.json`; in Claude Code, pass the Claude Code keys of the `github` object (without Pi's `auth` and `bearerToken`, whose `!` an interactive shell would expand) to `claude mcp add-json` through a quoted heredoc, because the entry contains single quotes (`claude mcp add` takes only static headers):

```sh
claude mcp add-json --scope user github "$(cat <<'EOF'
{"type":"http","url":"https://api.githubcopilot.com/mcp/","headersHelper":"t=$(gh auth token --hostname github.com) && [ -n \"$t\" ] && printf '{\"Authorization\":\"Bearer %s\"}' \"$t\""}
EOF
)"
```

## Per tool

| Tool | Repo-level file | Variable syntax | Notes |
|---|---|---|---|
| Claude Code | `.mcp.json` | `headersHelper` (gh token), or `${GITHUB_PAT}` | The GitHub entry above works as it is |
| Pi (`pi-mcp-adapter`) | `.mcp.json`, read from the project | `"bearerToken": "!gh auth token --hostname github.com"`, or `${GITHUB_PAT}` | The GitHub entry above works as it is. Linear needs `"auth": "oauth"` or the adapter does not start the OAuth flow; the build writes it, and Claude Code accepts the key |
| Cursor | `.cursor/mcp.json` | `${env:GITHUB_PAT}` | Enable the servers in Settings → MCP after opening the repo |
| Gemini CLI | `.gemini/settings.json` | `$GITHUB_PAT` | `httpUrl` form; or `gemini mcp add --transport http github <url> --header ...` |
| OpenCode | `opencode.json` | `{env:GITHUB_PAT}` | `type: remote` servers |
| GitHub Copilot (VS Code) | `.vscode/mcp.json` | `${env:GITHUB_PAT}` | VS Code may prompt to trust the servers |
| Codex | none (global) | `${GITHUB_PAT}` in `~/.codex/config.toml` | see snippet below |
| Kimi and other MCP clients | tool-specific global config | tool-specific | same URL and header; see snippet below |

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.linear]
url = "https://mcp.linear.app/mcp"

[mcp_servers.github]
url = "https://api.githubcopilot.com/mcp/"
http_headers = { Authorization = "Bearer ${GITHUB_PAT}" }
```

### Kimi and any other MCP-capable client

Register two remote HTTP servers with the same values; the config file and its variable syntax are the client's. If the client cannot expand variables, use its secret store or the CLI fallbacks below rather than pasting a token into a file.

```json
{
  "linear": { "url": "https://mcp.linear.app/mcp" },
  "github": { "url": "https://api.githubcopilot.com/mcp/", "headers": { "Authorization": "Bearer <token from secret store>" } }
}
```

## CLI and API fallbacks (any tool with a shell)

- GitHub: `gh auth login` once, then `gh pr create|view|review|checks|merge`, `gh release create`. The `github` skill maps every operation to `gh`.
- Linear: no official CLI. Use the GraphQL API with `LINEAR_API_KEY`:

```bash
curl -s https://api.linear.app/graphql -H "Authorization: $LINEAR_API_KEY" -H "Content-Type: application/json" \
  -d '{"query":"{ viewer { id name } }"}'
```

The `linear` skill's concept mapping applies unchanged; only the transport differs.

## Rules

- Never commit a token, paste one into a config file, or echo one into a log or ticket.
- Verify with a read-only call (list teams, list open PRs) before any write.
- A tool that cannot authenticate is a blocker: escalate with blocker type `missing access`; do not fabricate tracker or PR state.
