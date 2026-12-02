// ponytail: brew 7 prints no percentages when piped, so progress = steps seen / steps announced.
// The total comes from a read-only dry run; each finished download (✔︎) and each pour / app move /
// cleanup removal is one step. Unknown output leaves total at 0 → the UI shows an indeterminate ring.
// `sums` counts brew's "Upgrading N …" summaries: `brew upgrade` prints one for formulae, one for casks
// and one for dependents, so after the first they add up instead of replacing each other.
export type Progress = { total: number; phases: 1 | 2; got: number; put: number; sums?: number };

export const blank = (total = 0, phases: 1 | 2 = 2): Progress => ({ total, phases, got: 0, put: 0 });

/** `brew install --dry-run x` → "==> Would install 1 formula:" + "==> Would install 6 dependencies for x:" = 7 */
export const planned = (dryRun: string) =>
  [...dryRun.matchAll(/^==> Would install (\d+) /gm)].reduce((n, m) => n + Number(m[1]), 0);

/** `brew cleanup --prune=all -n` → one "Would remove:" line per file or folder. */
export const removable = (dryRun: string) => (dryRun.match(/^Would remove: /gm) ?? []).length;

export function step(p: Progress, line: string): Progress {
  const m = line.match(/^==> Upgrading (\d+) (outdated package|dependent)/);
  if (m) return { ...p, total: (p.sums ? p.total : 0) + Number(m[1]), sums: (p.sums ?? 0) + 1 };
  if (/^✔/.test(line) && !/Manifest|JSON API/.test(line)) return { ...p, got: p.got + 1 };
  if (/^(==> (Pouring|Moving App)|Removing: )/.test(line)) return { ...p, put: p.put + 1 };
  return p;
}

export const fraction = (p: Progress) =>
  p.total ? Math.min(1, (p.phases === 2 ? p.got + p.put : p.put) / (p.total * p.phases)) : 0;

/** "Downloading 3 of 7", "Installing 2 of 7", "Removing 5 of 37" — or "" when brew gave no total. */
export function stepLabel(p: Progress, verb: string): string {
  if (!p.total) return "";
  return p.phases === 1 || p.put > 0 || p.got >= p.total
    ? `${verb} ${Math.min(p.total, p.put + 1)} of ${p.total}`
    : `Downloading ${Math.min(p.total, p.got + 1)} of ${p.total}`;
}

/** Size strings brew prints, e.g. "64B", "81.4MB", "1.2GB" → bytes. */
export function bytes(s: string): number {
  const m = s.match(/([\d.]+)\s?(B|KB|MB|GB|TB)/);
  return m ? Number(m[1]) * 1000 ** ["B", "KB", "MB", "GB", "TB"].indexOf(m[2]) : 0;
}

/** `brew cleanup --prune=all -n` → bytes per bucket. The buckets come from the "Would remove:" lines;
 *  brew's own "would free approximately X" total also counts caches it prunes by file count
 *  ("Would prune N files from: <cache dir>", no size), so that gap goes to downloads. */
export function cleanupSizes(dryRun: string) {
  const s = { downloads: 0, old: 0, logs: 0, files: removable(dryRun) };
  for (const l of dryRun.split("\n")) {
    if (!l.startsWith("Would remove: ")) continue;
    const b = bytes(l.slice(l.lastIndexOf("(")));
    if (l.includes("/Library/Logs/Homebrew")) s.logs += b;
    else if (l.includes("/Library/Caches/Homebrew")) s.downloads += b;
    else s.old += b;
  }
  const total = dryRun.match(/would free approximately (\S+) of disk space/);
  if (total) s.downloads += Math.max(0, bytes(total[1]) - s.downloads - s.old - s.logs);
  return s;
}

/** What brew is doing right now, in a few words, from one output line; null for lines that say nothing new.
 *  Brew prints no percentages when piped, so this is what tells a long download apart from a stall. */
export function noteOf(line: string): string | null {
  const file = (u: string) => decodeURIComponent(u.split(/[?#]/)[0].split("/").pop() || u);
  let m: RegExpMatchArray | null;
  if ((m = line.match(/^==> Downloading (\S+)/))) return `Downloading ${file(m[1])}`;
  if ((m = line.match(/^==> Fetching downloads for: (.+)/))) return `Downloading ${m[1]}`;
  if ((m = line.match(/^✔︎? ?(?:Bottle|Cask|Formula)?\s*(\S+)/)) && !/Manifest|JSON API/.test(line)) return `Downloaded ${m[1]}`;
  if ((m = line.match(/^==> Pouring (.+?)--/))) return `Pouring ${m[1]}`;
  if ((m = line.match(/^==> Upgrading (\S+)$/))) return `Upgrading ${m[1]}`;
  if ((m = line.match(/^==> Installing Cask (\S+)/))) return `Installing ${m[1]}`;
  if ((m = line.match(/^==> Moving App '([^']+)'/))) return `Moving ${m[1]} to Applications`;
  if ((m = line.match(/^==> Removing App '([^']+)'/))) return `Removing the old ${m[1]}`;
  return null;
}

/** Cask versions carry build ids after a comma ("7.37095.0,bc368c81…"); show the version part.
 *  Keeps the ", " brew uses between several installed versions. Full value goes in a tooltip. */
export const displayVersion = (v = "") => v.replace(/,[^\s,]\S*/g, "");

/** First-launch Homebrew setup, keyed to the official installer's own "==> …" lines, in order. */
export const SETUP: { title: string; sub: string; at?: RegExp }[] = [
  { title: "Checking this Mac", sub: "Making sure this Mac can run Homebrew." },
  { title: "Asking for your password", sub: "macOS asks for your Mac password in its own window. Homebrew needs it to create its folder. BrewStore never sees it.", at: /^==> Checking for `sudo` access/ },
  { title: "Creating /opt/homebrew", sub: "Making the folder Homebrew lives in and handing it to your user account.", at: /^==> This script will install:/ },
  { title: "Installing Command Line Tools", sub: "Apple’s developer tools that Homebrew builds on. This is the slow part and can take 5–15 minutes.", at: /^==> (Searching online for the Command Line Tools|Installing .*Command Line Tools)/ },
  { title: "Downloading Homebrew", sub: "Fetching Homebrew and its package catalog.", at: /^==> Downloading and installing Homebrew/ },
];

/** The furthest setup step this output line announces (steps only move forward). */
export const setupStep = (cur: number, line: string) => SETUP.reduce((s, x, i) => (i > s && x.at?.test(line) ? i : s), cur);
