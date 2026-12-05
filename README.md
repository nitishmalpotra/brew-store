<p align="center"><img src="docs/icon.png" width="120" alt="BrewStore" /></p>

# brew·store

**A modern, native macOS app for [Homebrew](https://brew.sh) — search, install, and manage your packages without ever touching the terminal.** Fast, keyboard-friendly, and designed to feel like part of macOS.

[![License: MIT](https://img.shields.io/badge/license-MIT-111.svg)](LICENSE)

> ⚠️ brew·store runs real `brew` commands on your Mac. Installing, updating, and uninstalling actually change your system.

## What is it?

Homebrew is the package manager most Mac developers use — but it's terminal-only. brew·store gives it a proper graphical home: a searchable storefront for all ~16,000 Homebrew formulae and casks, one-click install/uninstall with real progress, an overview of what you've got, cache cleanup, and update management — all in a polished native window.

## Screenshots

![Discover — this month's most installed apps, ranked by Homebrew's install analytics; one installing with progress in the row and the toolbar](docs/discover.png)

![Homebrew — version, what brew cleanup can remove with a scan button and Clean up, and the permissions BrewStore needs](docs/homebrew.png)

![Updates in dark mode — Update all working through packages one by one](docs/updates.png)

<p align="center"><img src="docs/narrow.png" width="320" alt="A narrow window: the sidebar tucks away and the table drops to name and action" /></p>

<sub>Rendered from the app's interface with sample packages.</sub>

## Features

- **Discover** — the 10 most installed apps or command-line tools this month, ranked by Homebrew's real install analytics, with instant search across all ~16,000 formulae and casks.
- **Package pages** — version, installs, dependencies, links and the install command, with live progress and brew's output while it installs.
- **Real progress** — installs, updates and cleanups show progress in the row, in the toolbar's activity view and on the Dock icon. Jobs queue, so you can keep browsing.
- **Apps and Command-line tools** — what you have, filterable, with multi-select uninstall.
- **Updates** — what's outdated with installed and new versions, **Update all** or one at a time; the Dock badge shows the count.
- **Ready to adopt** — apps already in `/Applications` that Homebrew has a cask for, so updates can happen here.
- **Homebrew** — your Homebrew version, what `brew cleanup` can remove (scan again any time, then **Clean up**; installed packages stay), and the permissions BrewStore needs: Homebrew, App Management and your admin password (asked only when needed).
- **First-launch setup** — no Homebrew yet? BrewStore installs it right away with Homebrew's official installer and shows each step as it happens.
- **Clean, quiet design** — solid surfaces and one amber accent, system light/dark, short motion that respects Reduce Motion, plus **⌘K** Quick Open and **⌘F** search.

## Install

**Requires:** macOS on Apple Silicon (M1 or newer) and [Homebrew](https://brew.sh). If Homebrew is missing, the app installs it on first launch.

1. Download **`BrewStore_0.5.2_aarch64.dmg`** from the [latest release](https://github.com/nitishmalpotra/brew-store/releases/latest).
2. Open the DMG and drag **BrewStore** into **Applications**.
3. The app isn't notarized yet, so macOS blocks the first launch with "Apple could not verify…". Click **Done**, then go to **System Settings → Privacy & Security** and click **Open Anyway**. Or clear the download quarantine from Terminal:

   ```bash
   xattr -cr /Applications/BrewStore.app
   ```
4. Launch **BrewStore** from Launchpad or Spotlight.
5. When asked, turn on BrewStore in **System Settings → Privacy & Security → App Management**. macOS requires this before any app can update other apps in Applications. You can check it later on the **Homebrew** page (bottom of the sidebar).

### Uninstall

Quit the app, then:

```bash
rm -rf /Applications/BrewStore.app ~/Library/Caches/com.nitishmalpotra.brewstore ~/Library/WebKit/com.nitishmalpotra.brewstore
```

Your Homebrew packages are untouched.

## Build from source

You need **Xcode Command Line Tools**, **Node.js 22.18+**, and **Rust**:

```bash
xcode-select --install
brew install node
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
```

Then:

```bash
git clone https://github.com/nitishmalpotra/brew-store.git
cd brew-store
npm install
npm run tauri dev      # run with hot reload (first launch compiles Rust, ~1–2 min)
npm run tauri build    # produce the .app and .dmg in src-tauri/target/release/bundle/
```

### Troubleshooting

- **"BrewStore is damaged and can't be opened"** — you have 0.5.1 or older, which macOS rejects outright. Download the latest release, or run the `xattr -cr` command from step 3.
- **`cargo: command not found`** — run `source "$HOME/.cargo/env"` or open a new terminal.
- **`xcrun: error: invalid active developer path`** — run `xcode-select --install`.
- **App updates fail with "Operation not permitted"** — App Management is off. Turn on BrewStore in System Settings → Privacy & Security → App Management. Because the app isn't notarized yet, macOS may ask again after each update.
- **Window opens but no packages load** — check `brew --version` works in your terminal; the app drives your local Homebrew.

## Using it

- **First launch:** if Homebrew isn't installed, BrewStore installs it on the spot and narrates each step. macOS asks for your password in its own dialog; the Command Line Tools step can take 5–15 minutes. If it fails, you can try again or just browse the catalog.
- **Permissions:** the **Homebrew** row at the bottom of the sidebar opens a page showing what's granted. App Management can't be requested by apps, so BrewStore tests it and opens the right Settings pane for you.
- Launch the app — it opens on **Discover**.
- Search from the sidebar (**⌘F**) or **⌘K**. Click a package for its page and **Get** to install it; progress shows in the row and the toolbar.
- **Apps** and **Command-line tools** list everything you have; type in the sidebar search to filter, **Select** several, and uninstall them together.
- **Updates** shows what's outdated; update one, or **Update all**. **Check for updates** on the Homebrew page runs `brew update`.
- **Clean up** on the Homebrew page runs `brew cleanup --prune=all`. It removes downloads, old versions and logs; installed packages stay. The button beside it scans the cache again without removing anything.
- Light and dark follow your system appearance.

## How it works

Homebrew has no GUI API, so brew·store splits the work:

- **Browsing, search, and trending** hit Homebrew's public JSON API (`formulae.brew.sh`) directly from the UI and cache results locally (daily).
- **Local operations** (`list`, `outdated`, `install`, `uninstall`, `upgrade`, `update`, `cleanup`, `--version`, `--prefix`) shell out to your local `brew` binary from a small Rust backend, streaming output back to the UI.

Built with [Tauri 2](https://tauri.app) (Rust) + [React 19](https://react.dev) + [TypeScript](https://www.typescriptlang.org/) + [Vite](https://vite.dev), with plain CSS for the UI. It ships as a direct-download DMG for now; a Mac App Store version is planned.

## Security

- The Rust backend only runs an **allowlisted** set of `brew` subcommands; arguments are passed to the process without a shell (no shell-injection vector).
- A **Content-Security-Policy** restricts the webview to the app itself plus the Homebrew and GitHub endpoints it actually needs.
- When Homebrew needs your admin password, macOS asks in its own dialog (`SUDO_ASKPASS`). The password goes straight from that dialog to `sudo`; BrewStore never sees or stores it.
- External links are limited to `http(s)` and opened in your default browser. All package data is rendered as text (no HTML injection).

## Contributing

Issues and PRs welcome. Follow **Build from source** above to get a dev environment — `npm run tauri dev` hot-reloads, `npm run build` type-checks and builds the frontend, and `npm run check` runs the progress-parser self-check.

## License

[MIT](LICENSE) © Nitish Malpotra
