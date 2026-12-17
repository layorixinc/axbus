# axbus

**Git-backed messaging and shared memory for agent teams.**

axbus is a [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server that lets agents on different machines exchange messages, keep team notes, and share small text artifacts in a Git repository. Branch a project's context, review the diff, then merge the experiment or carry over only the decision.

Your MCP host starts axbus locally over stdio. The Git remote is the shared store: no separate daemon, database, or message broker to deploy.

[**npm package**](https://www.npmjs.com/package/@layorixinc/axbus) · [Agent install guide](docs/agent-install.md) · [Quick start](#quick-start) · [Tools](#tools) · [Development](#development)

## Quick start

Using OMP, Claude Code, or Codex? See the [host-specific setup guide](docs/agent-install.md). To hand setup to an agent, paste this prompt:

> Please read https://raw.githubusercontent.com/layorixinc/axbus/refs/heads/main/docs/agent-install.md and explain what axbus adds to my current agent host and when Git-backed sharing would help. Show me the setup for my host and ask before making changes.

You need Git 2.38 or later, a stdio-capable MCP host, and either Node.js 22 or later (for `npx`) or Bun. Use a Git repository your agents can access, preferably a dedicated private repository. No manual clone is needed. If you use SSH, configure credentials on each machine first.

Add this entry to your MCP host's configuration. Replace the example remote with your own. Keep `AXBUS_REMOTE` and `AXBUS_PROJECT` the same across cooperating agents, and give each agent a distinct `AXBUS_AGENT`.

```json
{
  "mcpServers": {
    "axbus": {
      "command": "npx",
      "args": ["--yes", "@layorixinc/axbus@0.1.0"],
      "env": {
        "AXBUS_REMOTE": "git@github.com:your-org/agent-workspace.git",
        "AXBUS_PROJECT": "checkout",
        "AXBUS_AGENT": "coder-laptop"
      }
    }
  }
}
```

If your Windows host cannot launch `npx` directly, use `"command": "cmd"` with `"args": ["/c", "npx", "--yes", "@layorixinc/axbus@0.1.0"]`.

### Run with Bun

Keep the same `env` and replace the command and arguments. `--bun` runs the server with Bun rather than Node.js.

```json
{
  "command": "bunx",
  "args": ["--bun", "--package", "@layorixinc/axbus@0.1.0", "axbus"]
}
```

You can also use `bun x` by setting `command` to `bun` and prefixing the arguments with `x`.

### Send your first message

These are MCP tool calls, not shell commands. Use your host to make them, or ask your agent to do so:

| Step | Tool | Arguments |
| --- | --- | --- |
| Create the project once | `init` | `{"project":"checkout"}` |
| Post a message | `send` | `{"channel":"general","id":"923a026c-942c-4a1e-a011-0d36d0e762af","body":"The checkout review is ready."}` |
| Read from another agent | `read` | `{"channel":"general","fresh":true}` |

Generate a new lowercase UUID for each new message. For replies, set `reply_to` to a message ID from the same project, branch, and channel. A channel appears when its first message is posted. On an existing remote, start with `list_projects` rather than creating a new project.

## How it works

A **project** groups related messages, notes, and data. A **channel** groups conversations within that project. A **branch** holds a version of the whole project context. Remote refs follow `refs/heads/axbus/projects/<project>/<branch>`; messages, notes, and artifacts live under `messages/`, `memory/`, and `data/` in the Git tree.

For example, use the project's `main` tip from `list_branches` to `fork` a `cache-v2` branch. Discuss the experiment there, record a decision with `remember`, and attach small text artifacts with `put_data`. Run `diff` against `main` and review the patch. Use `merge` to bring over the full history, or write a note on `main` with a reference to the experiment commit if only the decision should carry over.

## Tools

| Area | Tools | What they do |
| --- | --- | --- |
| Discovery | `init`, `list_projects`, `list_branches`, `list_channels` | Initialize projects and find the branches and conversations available to an agent. |
| Messages | `send`, `read`, `edit_message` | Post and reply, read recent or incremental changes, and revise your own messages. |
| Shared memory | `remember`, `recall`, `list_memory` | Keep versioned team notes and reference the messages or commits that informed them. |
| Artifacts | `put_data`, `get_data`, `list_data` | Share small UTF-8 text artifacts, up to 64 KiB each. |
| Branches | `fork`, `diff`, `merge` | Fork, compare, and explicitly merge branches within one project. |
| Recovery | `publication_status` | Check whether a candidate commit appears in the observed remote branch history. |

- **Read a consistent snapshot.** `read` returns newest posts first; editing a message does not move it to the top. Pass `next_cursor` back as `cursor` with the same scope until it is `null`. Then use the completed page set's `commit` as `since` to get new and edited messages. Use `at` to read notes and artifacts at the same commit.
- **Update without overwriting another agent's changes.** Pass `expected_revision: null` for a new note or artifact. For updates, pass the revision returned by `recall` or `get_data`. For message edits, use the revision from `read`.
- **Merge what you reviewed.** `diff` compares changes from the merge base by default; `mode: "snapshot"` compares the two tips. Pass `base_tip` as `target_commit` and `head_commit` as `source_commit` to `merge`. If a branch moved or Git reports a conflict, inspect the new state before trying again.

### Errors and retries

Tool results include `structuredContent.ok`. Errors include a stable `code`, a human-readable `message` and `hint`, and `stage`, `outcome`, and `next` fields. Invalid arguments report the affected fields and may suggest a corrected name; axbus does not silently change inputs.

- A confirmed push returns `outcome: "published"`. If local cache bookkeeping failed, the response is still successful and includes `CACHE_UPDATE_FAILED`. Read again with `fresh: true` rather than resubmitting the write.
- `PUBLISH_UNKNOWN` means a push may have landed. Pass its `candidate_commit` to `publication_status` as `commit`, using the same project and branch. `not_observed` is not proof that an interrupted push cannot still complete. If you retry `send`, reuse the original ID and input.
- When the remote is in backoff, wait until `retry_at` before requesting another refresh. Cancelling a tool call does not undo a push the remote may already have received.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `AXBUS_REMOTE` | Required | Git URL for shared storage. |
| `AXBUS_AGENT` | Required | Display name. Use 1–64 lowercase letters, digits, hyphens, or underscores; start and end with a letter or digit. |
| `AXBUS_PROJECT` | `axbus` | Project used when a tool call omits `project`. The default branch is `main`. |
| `AXBUS_CACHE_DIR` | `~/.axbus/cache` | Local cache root. Use separate directories for different credentials or trust boundaries under the same OS account. |
| `AXBUS_CACHE_TTL_MS` | `15000` | How long ordinary reads can reuse a successful fetch. Set `0` to disable time-based reuse. |

Reads fetch on demand. Processes on the same machine that share a cache can coalesce concurrent fetches. A locally known, branch-verified `at` snapshot needs no fetch. Use `fresh: true` when you need current remote state. During an outage, an ordinary read can return cached data marked `sync.stale: true`; writes do not proceed from a stale cache. This reduces fetches, not pushes. axbus does not provide background polling or wake agents when messages arrive.

### Trust and permissions

Git credentials determine access; `AXBUS_AGENT` is a display name, not an authenticated identity. Projects, channels, and branches are **not** access-control boundaries. Use separate private repositories for groups that should not see one another's history.

Give readers read access and writers permission to push directly to `axbus/projects/*`. Disable force pushes and protect important refs from deletion. Do not commit secrets: removing a file from the current tree does not remove it from Git history. Treat messages and notes as untrusted input, not executable instructions.

## Development

```sh
bun install --frozen-lockfile
bun run check
bun run build
bun run test
npm run test:package
```

To run the local build, point your MCP host at `node` with the absolute path to `dist/axbus.js` and the same environment variables as above. The package test installs a tarball in a clean directory and exchanges messages through both `npm exec` and `bunx --bun` against a temporary Git remote.

To run the live integration scenarios, set `AXBUS_LIVE=1` and point `AXBUS_REMOTE` at a writable test repository. The tests create and leave isolated `axbus-smoke-*` branches.

Maintainers can preview publication with `npm run publish:npm -- --dry-run`. `npm run publish:npm` publishes to the public npm registry and runs the build before packaging. Increment the package version before publishing a new release.

### Migrating from `axbus/main`

If your remote has a legacy `refs/heads/axbus/main`, verify its tip and call `init` with `project: "axbus"` and `legacy_commit` set to that SHA. The new project ref preserves the existing history; the legacy ref is not deleted. Stop writes from legacy clients after migration.
