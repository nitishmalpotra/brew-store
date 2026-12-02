// Run: node src/progress.check.ts — lines below are real Homebrew 7.0.16 output.
import assert from "node:assert/strict";
import { blank, bytes, cleanupSizes, displayVersion, fraction, planned, removable, setupStep, step, stepLabel } from "./progress.ts";

const dry = "==> Would install 1 formula:\nimagemagick 7.1.2-36 (11.2MB)\n==> Would install 6 dependencies for imagemagick:\nfreetype  2.15.0";
assert.equal(planned(dry), 7);

let p = blank(planned(dry));
for (const l of ["==> Fetching downloads for: imagemagick", "✔︎ JSON API packages.arm64.jws.json", "✔︎ Bottle Manifest imagemagick (7.1.2-36)", "✔︎ Bottle freetype (2.15.0)"]) p = step(p, l);
assert.equal(p.got, 1, "manifests and API files are not downloads");
assert.equal(stepLabel(p, "Installing"), "Downloading 2 of 7");
p = step(p, "==> Pouring freetype--2.15.0.arm64.bottle.tar.gz");
assert.equal(stepLabel(p, "Installing"), "Installing 2 of 7");
assert.equal(fraction(p), 2 / 14);

let u = step(blank(), "==> Upgrading 4 outdated packages:");
assert.equal(u.total, 4);

const clean = "Would remove: /Users/x/Library/Logs/Homebrew/node (64B)\nWould remove: /opt/homebrew/Cellar/node/25.0.0 (2,412 files, 81.4MB)";
let c = blank(removable(clean), 1);
c = step(c, "Removing: /Users/x/Library/Logs/Homebrew/node... (64B)");
assert.equal(fraction(c), 0.5);
assert.equal(stepLabel(c, "Removing"), "Removing 2 of 2");

assert.equal(bytes("(2,412 files, 81.4MB)"), 81.4e6);
assert.equal(bytes("(64B)"), 64);
assert.equal(fraction(blank()), 0, "no total → indeterminate");

// storage: buckets from "Would remove:", headline = brew's own total (pruned caches have no per-line size)
const sizes = cleanupSizes(`${clean}
Would remove: /Users/x/Library/Caches/Homebrew/downloads/abc--node.bottle.tar.gz (20MB)
Would prune 3,410 files from: /Users/x/Library/Caches/Homebrew/uv
==> This operation would free approximately 200MB of disk space.`);
assert.deepEqual(sizes, { downloads: 200e6 - 64 - 81.4e6, old: 81.4e6, logs: 64, files: 3 });
assert.equal(sizes.downloads + sizes.old + sizes.logs, 200e6, "total matches what brew says it frees");
assert.deepEqual(cleanupSizes(""), { downloads: 0, old: 0, logs: 0, files: 0 }, "nothing to clean");

// versions: cask build ids are dropped, lists of installed versions are kept
assert.equal(displayVersion("7.37095.0,bc368c81a9f2e18216834157a5e99"), "7.37095.0");
assert.equal(displayVersion("1.2.4, 1.3.0"), "1.2.4, 1.3.0");
assert.equal(displayVersion("26.1,25B78"), "26.1");
assert.equal(displayVersion("4.1.1"), "4.1.1");
console.log("progress: ok");

// first-launch setup steps, from real install.sh output (NONINTERACTIVE, no tty → no colours)
let s = 0;
for (const l of ["==> Checking for `sudo` access...", "==> This script will install:", "==> The Xcode Command Line Tools will be installed."]) s = setupStep(s, l);
assert.equal(s, 2, "the install summary mentioning CLT is not the CLT step");
s = setupStep(s, "==> Downloading and installing Homebrew...");
assert.equal(s, 4, "CLT already present → straight to download");
assert.equal(setupStep(s, "==> Checking for `sudo` access..."), 4, "steps never go backwards");
console.log("setup: ok");
