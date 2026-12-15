# pi-lockfile

A [pi](https://pi.dev) extension that keeps your installed pi packages pinned to allowlists ("lists") of exact git commits, and installs them without running lifecycle scripts.

The extension only enforces lists. Deciding what goes in a list (auditing, review) is a separate process and does not depend on this extension.

> Status: 0.1, early. Tested against pi 1.10.0 on Linux.

## What it does

On every pi startup it syncs in the background:

1. It fetches the lists you subscribe to and merges them. A list that cannot be fetched falls back to its last good copy. A list that is invalid, or two lists that disagree about the same repository, stop the sync and change nothing.
2. For each allowed package, it checks that pi's checkout (`~/.pi/agent/git/<host>/<owner>/<repo>`) is at the pinned commit, has the right origin, and has no modified tracked files. If not, it builds a fresh checkout in a staging directory, installs dependencies without lifecycle scripts, and swaps it in.
3. It rewrites the `packages` array in pi's `settings.json` (under pi's own lock, touching no other field):
   - entries from the lists
   - pi-lockfile's own entry, which is kept even if no list mentions it
   - local-path entries, kept as they are
   - every other npm or git entry is removed, and its files are deleted
4. If anything changed, it tells you to run `/lockfile reload`.

A package that fails to update keeps its previous entry and checkout. The rest of the sync still applies, removals included.

## Why scripts matter

pi installs a git package with `git clone` and then `npm install --omit=dev --legacy-peer-deps --no-audit --no-fund` in the checkout. It passes no `--ignore-scripts`, so the package's own `install`/`postinstall`/`prepare` scripts and every dependency's install scripts run, before any audit or extension can step in. (pi uses `--ignore-scripts` only when it updates itself.)

pi-lockfile:

- installs dependencies with `--ignore-scripts`, using `npm ci` when the package ships a lockfile
- runs install scripts only for the dependencies a list names in `allowBuilds` (via `npm rebuild <name>`, like pnpm's `onlyBuiltDependencies`); the package's own root scripts never run
- with `guardNativeInstalls` (on by default), appends `--ignore-scripts` to pi's `npmCommand` setting, so `pi install`, `pi update` and pi's auto-install of missing packages at startup also skip scripts

## Setup

1. Install it once through pi, pinned to a commit:

   ```sh
   pi install git:github.com/TargetLocked/pi-lockfile@<commit>
   ```

   pi-lockfile has no runtime dependencies, so this bootstrap runs no third-party scripts.

2. Create `~/.pi/agent/pi-lockfile.json`:

   ```json
   {
     "lists": ["https://example.org/pi/base.json", "./lists/laptop.json"],
     "guardNativeInstalls": true
   }
   ```

   `lists` takes `https://` URLs or file paths (relative paths resolve from this file's directory). Without this file the extension enforces nothing.

3. Add pi-lockfile itself to a list, pinned like everything else, so it updates through the same path.

4. Restart pi, or run `/lockfile sync`.

## List format

```json
{
  "lockfileVersion": 1,
  "packages": [
    { "source": "git:github.com/acme/pi-tools@<40-hex commit>" },
    {
      "source": "git:github.com/acme/other@<commit>",
      "skills": [],
      "allowBuilds": ["esbuild"],
      "note": "extensions only"
    },
    { "source": "git:github.com/me/dev-ext@main", "unpinned": true }
  ]
}
```

| Field | Meaning |
|---|---|
| `source` | `git:<host>/<owner>/<repo>@<ref>`. Only this canonical form is accepted, so identities and paths match pi's. npm sources are rejected. |
| ref | A full commit SHA (40 or 64 hex). Anything else requires `unpinned`. |
| `unpinned` | `true` explicitly allows a branch (or no ref, meaning the default branch). Each sync moves it to the current tip. |
| `extensions`, `skills`, `prompts`, `themes`, `autoload` | Copied into pi's settings entry as resource filters. |
| `allowBuilds` | Dependency names whose install scripts may run. |
| `note` | Free text, ignored. Also allowed at the top level. |

A client can subscribe to several lists, for example a shared base list plus one per machine. They are merged as a union. An entry may appear in more than one list only if it is identical in each.

## Commands

- `/lockfile` or `/lockfile status`: what a sync would change (dry run)
- `/lockfile sync`: sync now, then reload if anything changed
- `/lockfile reload`: reload pi's resources

The same core runs from a shell, which is also the basis for an optional launch shim:

```sh
node ~/.pi/agent/git/github.com/TargetLocked/pi-lockfile/src/cli.ts status   # exit 3 if changes are pending
node ~/.pi/agent/git/github.com/TargetLocked/pi-lockfile/src/cli.ts sync --quiet
```

## Projects

pi loads a project's `.pi/settings.json` packages and `.pi/extensions` only after you trust the project, and pi-lockfile does not rewrite them. Instead it warns, when a project asks for trust and at startup in a trusted project, about any project package that is not in your lists (or is pinned to a different commit), npm sources, local paths, and project-local extensions. It never decides trust for you.

## Known gaps

- **First load after a revocation.** pi resolves and imports packages before any extension runs, so a package revoked since the last start still loads once. The sync removes it immediately, and it is gone after `/lockfile reload`. A launch shim that runs `cli.ts sync` before pi starts would close this gap; it is not shipped yet.
- **Lists are not signed.** Trust rests on HTTPS and on who can write to wherever the list is hosted.
- **pi's own commands still work.** `pi install` or `pi update` can add or move packages between syncs (with scripts blocked by `guardNativeInstalls`). The next sync undoes it.
- **Transitive dependencies are not pinned** unless the package ships a lockfile, in which case `npm ci` installs exactly that.
- `allowBuilds` works with npm and pnpm, not bun. With `npmCommand` set to something other than npm or pnpm, `guardNativeInstalls` only warns.

## Development

```sh
npm install --ignore-scripts
npm run check   # tsc + node:test (unit tests, plus end-to-end syncs against local git repos)
```

TypeScript is limited to erasable syntax, so pi loads `src/extension.ts` directly and Node runs the tests and CLI without a build step.
