# pi-lockfile

A [pi](https://pi.dev) extension that keeps your installed pi packages pinned to lockfiles of exact git commits, and installs them without running lifecycle scripts.

The extension only enforces lockfiles. Deciding what goes into a lockfile (auditing, review) is a separate process and does not depend on this extension.

> Status: 0.5, early. Tested against pi 1.10.0 on Linux.

"Lockfile" in this README means a pi-lockfile lockfile (format below). npm's `package-lock.json` is always called by that name.

## What it does

On every pi startup it syncs in the background:

1. It fetches the lockfiles you subscribe to and merges them. A lockfile that cannot be fetched falls back to its last good copy. A lockfile that is invalid, or two lockfiles that disagree about the same repository, stop the sync and change nothing.
2. For each locked repository, it checks that the checkout is at the pinned commit, has the right origin, and has no modified tracked files. If not, it builds a fresh checkout in a staging directory, installs dependencies without lifecycle scripts, and swaps it in. A whole repository is checked out where pi keeps git packages (`~/.pi/agent/git/<host>/<owner>/<repo>`); a monorepo whose packages are locked by `path` is cloned once, bare, into pi-lockfile's own directory (`~/.pi/agent/pi-lockfile/repos/<host>/<owner>/<repo>.git`), with one worktree per pinned commit (`~/.pi/agent/pi-lockfile/git/<host>/<owner>/<repo>@<commit12>`).
3. It rewrites the `packages` array in pi's `settings.json` (under pi's own lock, touching no other field):
   - entries from the lockfiles; a `path` entry becomes a local path into the worktree of its commit (`./pi-lockfile/git/<host>/<owner>/<repo>@<commit12>/<path>`), which pi loads in place
   - pi-lockfile's own entry, which is kept even if no lockfile mentions it
   - your own local-path entries, kept as they are
   - every other npm or git entry is removed, and its files are deleted; so is every monorepo worktree no entry points into any more, and every bare clone left with no worktree
4. It links every package it loads into `~/.pi/agent/node_modules` under its package name, so locked packages can import each other (see [Locked packages importing each other](#locked-packages-importing-each-other)), and removes the links of packages that are gone.
5. If anything changed, it tells you to run `/lockfile reload`.

A package that fails to update keeps its previous entry and checkout. The rest of the sync still applies, removals included.

## Why scripts matter

pi installs a git package with `git clone` and then `npm install --omit=dev --legacy-peer-deps --no-audit --no-fund` in the checkout. It passes no `--ignore-scripts`, so the package's own `install`/`postinstall`/`prepare` scripts and every dependency's install scripts run, before any audit or extension can step in. (pi uses `--ignore-scripts` only when it updates itself.)

pi-lockfile:

- installs dependencies with `--ignore-scripts`, using `npm ci` when the package ships a `package-lock.json`
- runs install scripts only for the dependencies a lockfile names in `allowBuilds` (via `npm rebuild <name>`, like pnpm's `onlyBuiltDependencies`); the package's own root scripts never run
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
     "lockfiles": ["https://example.org/pi/base.json", "./lockfiles/laptop.json"],
     "guardNativeInstalls": true
   }
   ```

   `lockfiles` takes `https://` URLs or file paths (relative paths resolve from this file's directory). URLs are fetched without credentials, so a lockfile in a private repository has to be read from a local clone. Without this file the extension enforces nothing.

3. Add pi-lockfile itself to a lockfile, pinned like everything else, so it updates through the same path.

4. Restart pi, or run `/lockfile sync`.

## Lockfile format

```json
{
  "lockfileVersion": 1,
  "packages": [
    { "source": "git:github.com/acme/pi-tools@<full commit>" },
    {
      "source": "git:github.com/acme/other@<full commit>",
      "skills": [],
      "allowBuilds": ["esbuild"],
      "note": "extensions only"
    },
    { "source": "git:github.com/me/dev-ext@main", "unpinned": true },
    { "source": "git:github.com/acme/pi-mono@<full commit>", "path": "packages/pi-statusline" },
    { "source": "git:github.com/acme/pi-mono@<full commit>", "path": "packages/pi-notes", "skills": [] }
  ]
}
```

| Field | Meaning |
|---|---|
| `source` | `git:<host>/<owner>/<repo>@<ref>`. Only this canonical form is accepted, so identities and paths match pi's. npm sources are rejected. |
| ref | A full commit ID (40 hex, or 64 for SHA-256 repositories). Anything else requires `unpinned`. |
| `unpinned` | `true` explicitly lets the entry follow a branch (or, with no ref, the default branch). Each sync moves it to the current tip. |
| `path` | One package inside a monorepo: the directory holding its `package.json` and `pi` manifest, relative to the repository root (`packages/pi-foo`). See below. |
| `extensions`, `skills`, `prompts`, `themes`, `autoload` | Copied into pi's settings entry as resource filters (relative to `path`, when set). |
| `allowBuilds` | Dependency names whose install scripts may run. |
| `note` | Free text, ignored. Also accepted at the top level. |

A client can subscribe to several lockfiles, for example a shared base plus one per machine. They are merged as a union. An entry may appear in more than one lockfile only if it is identical in each.

### Packages inside a monorepo

pi's own git sources always install a whole repository. Many pi package repositories are monorepos with one package per directory and no `pi` manifest at the root, so pi installs nothing from them; others have a root manifest that loads every package. A `path` entry installs just one package:

- Each `path` entry pins its own commit. Entries of a repository that pin the same commit share one worktree; different commits get separate worktrees of the same bare clone, so the repository is fetched once and each commit's files are checked out once. A repository is locked either whole or by `path`, not both. The same `path` must pin the same commit in every lockfile.
- Dependencies, still without lifecycle scripts:
  - If the root's npm `workspaces` include the package: `npm ci --workspace <path>` at the root (`npm install` without a root `package-lock.json`). Transitive versions come from the root `package-lock.json`, and sibling packages it depends on are linked from the same checkout, i.e. the commit that was audited. A sibling that is only a peer dependency is found if it is locked too, at whatever commit it is pinned, through the shared links (see [Locked packages importing each other](#locked-packages-importing-each-other)). This needs `npmCommand` to be npm.
  - Otherwise (for example a pnpm monorepo): only the package's `dependencies` and `optionalDependencies` are installed, into its own `node_modules`. The package's `package.json` is not handed to npm as is, because devDependencies there often use pnpm-only specifiers (`catalog:`, `workspace:`) that npm rejects even with `--omit=dev`. Where the versions come from:
    - the package's own `package-lock.json`, if it has one: `npm ci` in the package;
    - else the root's `pnpm-lock.yaml` (lockfile 9.x, pnpm 9 and later): pi-lockfile takes the package's part of it, its runtime dependencies and theirs with exact versions and checksums, writes that as a `package-lock.json` and runs `npm ci`, so the install matches the audited commit's lockfile and npm rejects any tarball whose checksum differs. pnpm itself is not run, because it reads settings and hooks from the repository. Resolved peers are left out, as with npm's `--legacy-peer-deps`. If the lockfile cannot be reproduced this way, the install fails rather than float: the package's entry is out of date with its `package.json`, or a runtime dependency is a sibling (`workspace:`), a local path, a git repository or a tarball URL, or is patched by pnpm (`patchedDependencies`). This needs `npmCommand` to be npm;
    - else nothing: npm resolves the newest versions the ranges allow, so transitive versions are not pinned.
- `allowBuilds` on any `path` entry applies to the install of that entry's worktree, i.e. to every entry of the repository pinned at the same commit.
- Disk: each pinned commit is a full checkout with its own `node_modules`, much as installing each package from npm would be.

## Locked packages importing each other

Some packages import another pi package at runtime without installing it: a companion extension lists the package it plugs into as a peer dependency (an authorizer for `@gotgenes/pi-permission-system`, say), and a monorepo package may import a sibling pinned at another commit. pi maps only its own packages for extensions; every other import is resolved the way Node does, from the importing file's real path upwards through each `node_modules`. pi's own installs put npm packages side by side in one `node_modules`, so peers between them resolve, but every git package and every worktree is a separate tree, so a peer in another one is never found ("Cannot find module").

Every checkout pi-lockfile manages is below the agent directory, so that upward walk always passes `~/.pi/agent/node_modules`. On each sync pi-lockfile makes that directory hold one symlink per package it loads, named by the `name` in its `package.json`, pointing at the checkout (or the package's directory in its worktree) that pi loads it from:

```
~/.pi/agent/node_modules/@gotgenes/pi-permission-system -> ../../pi-lockfile/git/github.com/gotgenes/pi-packages@97a359751e3f/packages/pi-permission-system
```

- A locked package imports another at exactly its pinned commit; nothing is fetched from npm.
- The links only fill gaps: a package's own `node_modules` is searched first, so its installed dependencies always win.
- Every locked package can import every other one, whether it declares it or not. They are all pinned and audited.
- pi-lockfile owns only the symlinks in that directory that point into its checkouts. Files, directories and other links are left alone, and a package whose name one of them takes is not linked (with a warning). Two locked packages with the same name are not linked at all, rather than one being picked.
- Links follow the packages: a new pin repoints the link, and a package that leaves the lockfiles loses its link, as does any link whose checkout is gone. The directory is removed once empty. Run `/lockfile reload` after a sync that changed links, so a package that failed to load can import its peer.
- Project-local packages and extensions are not under the agent directory, so they do not see the links.

## Commands

- `/lockfile` or `/lockfile status`: what a sync would change (dry run)
- `/lockfile sync`: sync now, then reload if anything changed
- `/lockfile reload`: reload pi's resources

The same core runs from a shell, which is also the basis for an optional launch shim:

```sh
node ~/.pi/agent/git/github.com/TargetLocked/pi-lockfile/src/cli.ts status   # exit 3 if changes are pending
node ~/.pi/agent/git/github.com/TargetLocked/pi-lockfile/src/cli.ts sync --quiet
```

`cli.ts validate base.json laptop.json` checks lockfiles with the same parser and merge as a client subscribed to all of them, for use before committing a change to a lockfile.

## Projects

pi loads a project's `.pi/settings.json` packages and `.pi/extensions` only after you trust the project, and pi-lockfile does not rewrite them. Instead it warns, when a project asks for trust and at startup in a trusted project, about any project package that no lockfile pins (or that is pinned to a different commit), npm sources, local paths, and project-local extensions. It never decides trust for you.

## Known gaps

- **First load after a revocation.** pi resolves and imports packages before any extension runs, so a package revoked since the last start still loads once. The sync removes it immediately, and it is gone after `/lockfile reload`. A launch shim that runs `cli.ts sync` before pi starts would close this gap; it is not shipped yet.
- **Lockfiles are not signed.** Trust rests on HTTPS and on who can write to wherever a lockfile is hosted.
- **pi's own commands still work.** `pi install` or `pi update` can add or move packages between syncs (with scripts blocked by `guardNativeInstalls`). The next sync undoes it.
- **Transitive dependencies are not pinned** unless the package ships a `package-lock.json` (or, for a `path` entry, its npm workspace root does, or its pnpm monorepo has a `pnpm-lock.yaml`), in which case `npm ci` installs exactly that.
- **Peers that are not locked.** A peer dependency is found only if it is itself a locked package (through the shared links) or installed in the package's own `node_modules`. pi-lockfile never installs peers from npm.
- **Code outside a `path`.** pi loads only the package directory, but its code can still import files elsewhere in the repository by relative path. Those files are at the pinned commit like everything else; an audit has to cover them.
- `allowBuilds` works with npm and pnpm, not bun. With `npmCommand` set to something other than npm or pnpm, `guardNativeInstalls` only warns.

## Development

```sh
npm install --ignore-scripts
npm run check   # tsc + node:test (unit tests, plus end-to-end syncs against local git repos)
PI_LOCKFILE_NETWORK_TESTS=1 npm test   # also: npm ci from a converted pnpm-lock.yaml, and a pnpm import round trip (needs the registry, and pnpm)
```

TypeScript is limited to erasable syntax, so pi loads `src/extension.ts` directly and Node runs the tests and CLI without a build step.
