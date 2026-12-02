import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { search, fmtBytes, installHomebrew, type Pkg, type BrewInfo, type Storage } from "./api";
import { displayVersion, fraction, SETUP, setupStep, stepLabel, type Progress } from "./progress";

export type PkgState = "installed" | "outdated" | "available";
export type View = "discover" | "apps" | "tools" | "updates" | "adopt" | "homebrew";
export type Action = "install" | "uninstall" | "upgrade" | "update" | "adopt" | "cleanup";
export type Job = {
  id: number;
  action: Action;
  title: string;
  key: string; // pkg key, or "cache" / "brew" / "batch" / "sel:…"
  pkg?: Pkg;
  args: string[];
  lines: string[];
  status: "queued" | "running" | "success" | "error";
  prog: Progress;
  seen: string[]; // packages `brew upgrade` has started, in order
  note?: string; // what brew is doing right now ("Downloading Flow-v1.6.dmg"), from noteOf
};
export const pkgKey = (p: Pkg) => (p.cask ? "c:" : "f:") + p.name;
export const REPO_URL = "https://github.com/nitishmalpotra/brew-store";

const VERB: Record<Action, [string, string, string]> = {
  install: ["Installing", "Installed", "install"],
  uninstall: ["Uninstalling", "Uninstalled", "uninstall"],
  upgrade: ["Updating", "Updated", "update"],
  update: ["Checking for updates", "Checked for updates", "check for updates"],
  adopt: ["Adopting", "Adopted", "adopt"],
  cleanup: ["Cleaning up", "Cleaned up", "clean up"],
};
const needsPassword = (j: Job) => j.lines.some((l) => /password is required|no password was provided|a terminal is required/.test(l));
export function jobLabel(j: Job): string {
  const [ing, past, base] = VERB[j.action];
  if (j.status === "queued") return "Waiting";
  if (j.status === "success") return past;
  if (j.status === "error") {
    if (needsPassword(j)) return "Needs your admin password";
    const e = [...j.lines].reverse().find((l) => l.startsWith("Error:"));
    return `Couldn’t ${base}${e ? ". " + e.slice(7) : ""}`;
  }
  const verb = j.action === "cleanup" ? "Removing" : j.action === "upgrade" ? "Updating" : "Installing";
  return stepLabel(j.prog, verb) || (j.action === "update" ? "Checking" : ing);
}
export const jobTitle = (j: Job) => `${VERB[j.action][j.status === "success" ? 1 : 0]} ${j.title}`.trim();
const live = (j?: Job) => j?.status === "running" || j?.status === "queued";

// only ever open http(s) links externally
export const openExternal = (url: string) => /^https?:\/\//i.test(url) && openUrl(url).catch(() => {});
const host = (u: string) => {
  try {
    return new URL(u).host;
  } catch {
    return u;
  }
};

/** Keeps a closing overlay mounted long enough to play its exit (CSS reads data-open). */
export function usePresence(open: boolean, exitMs = 140) {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) return setMounted(true);
    const t = setTimeout(() => setMounted(false), exitMs);
    return () => clearTimeout(t);
  }, [open, exitMs]);
  return open || mounted;
}

// Icons only where the icon is the control itself.
const P = {
  side: <><rect x="3.5" y="4.5" width="17" height="15" rx="3" /><path d="M9.5 4.5v15" /></>,
  search: <><circle cx="11" cy="11" r="6.5" /><path d="m20 20-4.2-4.2" /></>,
  back: <path d="M15 5.5 8.5 12l6.5 6.5" />,
  rescan: <><path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" /><path d="M19.5 4.5v4h-4" /></>,
};
export const Icon = ({ k, sw = 1.8 }: { k: keyof typeof P; sw?: number }) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={sw} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {P[k]}
  </svg>
);

/** The app mark: a glass, half full. Flat, two colours. */
export const Logo = ({ size = 20 }: { size?: number }) => (
  <svg className="logo" width={size} height={size} viewBox="0 0 100 100" aria-hidden>
    <rect width="100" height="100" rx="22.5" fill="#2A2118" />
    <clipPath id="logo-glass"><path d="M30 24H70L65 80Q64.6 84 60.6 84H39.4Q35.4 84 35 80Z" /></clipPath>
    <rect y="46" width="100" height="54" fill="#E8A13A" clipPath="url(#logo-glass)" />
    <path d="M30 24H70L65 80Q64.6 84 60.6 84H39.4Q35.4 84 35 80Z" fill="none" stroke="#E8A13A" strokeWidth="5" strokeLinejoin="round" />
  </svg>
);

/** Determinate when frac > 0, otherwise an indeterminate sweep while running. */
export function Bar({ frac, running = true, label }: { frac: number; running?: boolean; label: string }) {
  const ind = running && !frac;
  return (
    <span className={`bar ${ind ? "ind" : ""}`} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={ind ? undefined : Math.round(frac * 100)}>
      <i style={ind ? undefined : { transform: `scaleX(${frac})` }} />
    </span>
  );
}
const JobBar = ({ job }: { job: Job }) => <Bar frac={fraction(job.prog)} running={job.status === "running"} label={`${jobTitle(job)}, ${jobLabel(job)}`} />;

const Status = ({ job, text }: { job?: Job; text: ReactNode }) =>
  job ? <span className={`ds ${job.status === "success" ? "ok" : job.status === "error" ? "err" : job.status === "running" ? "run" : ""}`}>{jobLabel(job)}</span> : <span className="ds">{text}</span>;

/** The row's trailing control. Always the same width, so rows never jump when state changes. */
export function PkgAction({ pkg, state, job, ctx, onAct, onPop }: {
  pkg: Pkg;
  state: PkgState;
  job?: Job;
  ctx: "store" | "library" | "updates" | "adopt";
  onAct: (a: Action, p: Pkg) => void;
  onPop: () => void;
}) {
  if (job?.status === "success") return <span className="done">{VERB[job.action][1]}</span>;
  if (job?.status === "error") return <button className="b" onClick={onPop}>Show error</button>;
  if (job) return <button className="mini" onClick={onPop} aria-label={`${jobTitle(job)}: ${jobLabel(job)}`}><JobBar job={job} /></button>;
  if (ctx === "adopt") return <button className="b" onClick={() => onAct("adopt", pkg)}>Adopt</button>;
  if (state === "outdated") return <button className="b p" onClick={() => onAct("upgrade", pkg)}>Update</button>;
  if (ctx === "library") return <button className="b" onClick={() => onAct("uninstall", pkg)}>Uninstall</button>;
  if (state === "installed") return <span className="done">Installed</span>;
  return <button className="b" onClick={() => onAct("install", pkg)}>Get</button>;
}

export type RowCtx = { stateOf: (p: Pkg) => PkgState; jobOf: (p: Pkg) => Job | undefined; onAct: (a: Action, p: Pkg) => void; onOpen: (p: Pkg) => void; onPop: () => void };

/** One table row. `kind` picks the column template; `cells` sit between the name and the action. */
export function PkgRow({ pkg, c, ctx, kind, rank, sub, cells, select }: {
  pkg: Pkg;
  c: RowCtx;
  ctx: "store" | "library" | "updates" | "adopt";
  kind: string;
  rank?: number;
  sub?: ReactNode;
  cells?: ReactNode;
  select?: { on: boolean; toggle: () => void };
}) {
  const job = c.jobOf(pkg);
  return (
    <div className={`tr ${kind} ${select?.on ? "on" : ""} ${live(job) ? "busy" : ""}`} onClick={() => (select ? select.toggle() : c.onOpen(pkg))}>
      {select && <input type="checkbox" className="cb" checked={select.on} onChange={select.toggle} onClick={(e) => e.stopPropagation()} aria-label={`Select ${pkg.name}`} />}
      {rank !== undefined && <span className="rk">{rank}</span>}
      <span className="nmc">
        <button className="nm" onClick={(e) => { e.stopPropagation(); c.onOpen(pkg); }}>{pkg.name}</button>
        <Status job={job} text={sub ?? (pkg.desc || (pkg.cask ? "App" : "Command-line tool"))} />
      </span>
      {cells}
      <span className="act" onClick={(e) => e.stopPropagation()}>
        <PkgAction pkg={pkg} state={c.stateOf(pkg)} job={job} ctx={ctx} onAct={c.onAct} onPop={c.onPop} />
      </span>
    </div>
  );
}
export const Head = ({ kind, children }: { kind: string; children: ReactNode }) => <div className={`tr th ${kind}`} aria-hidden>{children}</div>;

export function Empty({ title, sub }: { title: string; sub: string }) {
  return (
    <div className="empty">
      <b>{title}</b>
      <span>{sub}</span>
    </div>
  );
}

/** Two-option control with a sliding thumb (snap). */
export function Seg<T extends string>({ value, options, onChange, label }: { value: T; options: [T, string][]; onChange: (v: T) => void; label: string }) {
  const i = Math.max(0, options.findIndex(([k]) => k === value));
  return (
    <div className="seg" role="group" aria-label={label} style={{ ["--n" as string]: options.length, ["--i" as string]: i }}>
      <span className="thumb" aria-hidden />
      {options.map(([k, l]) => <button key={k} aria-pressed={k === value} onClick={() => onChange(k)}>{l}</button>)}
    </div>
  );
}

export function Sidebar({ view, go, query, setQuery, counts, brew, brewLoading, brewMissing, issues, onPalette }: {
  view: View;
  go: (v: View) => void;
  query: string;
  setQuery: (q: string) => void;
  counts: { apps: number; tools: number; updates: number; adopt: number };
  brew: BrewInfo;
  brewLoading: boolean;
  brewMissing: boolean;
  issues: number;
  onPalette: () => void;
}) {
  // one highlight that slides between items instead of each row flashing on and off
  const list = useRef<HTMLDivElement>(null);
  const [ind, setInd] = useState<{ y: number; h: number } | null>(null);
  const cur = query ? null : view;
  useLayoutEffect(() => {
    const el = list.current?.querySelector<HTMLElement>('[aria-current="page"]');
    setInd(el ? { y: el.offsetTop, h: el.offsetHeight } : null);
  }, [cur]);
  const nav = (v: View, label: string, n?: number, strong?: boolean) => (
    <button className="nav" onClick={() => go(v)} aria-current={cur === v ? "page" : undefined}>
      <span>{label}</span>
      {n ? <em className={strong ? "s" : ""}>{n}</em> : null}
    </button>
  );
  const status = brewMissing ? "Not installed" : brewLoading ? "Checking" : issues ? `${issues} permission to review` : brew.updateAvailable ? `${brew.latest} available` : "Up to date";
  return (
    <aside className="sb">
      <div className="sbdrag" data-tauri-drag-region />
      <div className="brand" data-tauri-drag-region><Logo /><span>brew·store</span></div>
      <label className="sfield">
        <Icon k="search" />
        <input id="q" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search" aria-label="Search packages" spellCheck={false} />
        <button className="kbd" onClick={onPalette} aria-label="Quick Open">⌘K</button>
      </label>
      <div className="navs" ref={list}>
        <span className={`navind ${ind ? "" : "off"}`} style={ind ? { transform: `translateY(${ind.y}px)`, height: ind.h } : undefined} aria-hidden />
        {nav("discover", "Discover")}
        <div className="grp">Library</div>
        {nav("apps", "Apps", counts.apps)}
        {nav("tools", "Command-line tools", counts.tools)}
        {nav("updates", "Updates", counts.updates, true)}
        {nav("adopt", "Ready to adopt", counts.adopt)}
      </div>
      <button className="nav gh" onClick={() => openExternal(REPO_URL)}><span>Source on GitHub</span><em>↗</em></button>
      <button className="brewrow" onClick={() => go("homebrew")} aria-current={cur === "homebrew" ? "page" : undefined}>
        <span>{brew.version ? `Homebrew ${brew.version}` : "Homebrew"}</span>
        <span className={`ds ${issues || brewMissing ? "warn" : ""}`}>{status}</span>
      </button>
    </aside>
  );
}

/** Toolbar status: what brew is doing now. Hidden when there is nothing to say. */
export function Activity({ jobs, syncing, open, onClick }: { jobs: Job[]; syncing: boolean; open: boolean; onClick: () => void }) {
  const run = jobs.find((j) => j.status === "running");
  const queued = jobs.filter((j) => j.status === "queued").length;
  const last = jobs.find((j) => j.status === "error") ?? jobs.find((j) => j.status === "success");
  let body: ReactNode = null;
  if (run) {
    body = (
      <>
        <span className="t">{jobTitle(run)}</span>
        <JobBar job={run} />
        {queued > 0 && <span className="ds">{queued} queued</span>}
      </>
    );
  } else if (last) {
    body = <span className={`t ${last.status === "error" ? "err" : ""}`}>{last.status === "error" ? `Couldn’t ${VERB[last.action][2]} ${last.title}`.trim() : jobTitle(last)}</span>;
  } else if (syncing) {
    body = (
      <>
        <span className="t ds">Loading the catalog</span>
        <Bar frac={0} label="Loading the catalog" />
      </>
    );
  }
  if (!body) return null;
  return (
    <button className="actv" onClick={onClick} aria-expanded={open} aria-label="Activity">
      {body}
    </button>
  );
}

export function Log({ lines }: { lines: string[] }) {
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => {
    ref.current?.scrollTo({ top: ref.current.scrollHeight });
  }, [lines.length]);
  return <pre className="log" ref={ref}>{lines.join("\n") || "Starting"}</pre>;
}

export function ActivityPopover({ open, jobs, onRemove, onDismiss }: { open: boolean; jobs: Job[]; onRemove: (id: number) => void; onDismiss: (id: number) => void }) {
  return (
    <div className="pop" data-open={open} role="dialog" aria-label="Activity" onClick={(e) => e.stopPropagation()}>
      {jobs.length === 0 ? (
        <Empty title="Nothing running" sub="Installs, updates and cleanups show here." />
      ) : (
        jobs.map((j) => (
          <div className="job" key={j.id}>
            <div className="jt">
              <span className="nmc"><b>{jobTitle(j)}</b><Status job={j} text="" /></span>
              {j.status === "queued" && <button className="b sm" onClick={() => onRemove(j.id)}>Remove</button>}
              {j.status === "error" && <button className="b sm" onClick={() => onDismiss(j.id)}>Dismiss</button>}
            </div>
            {j.status === "running" && <JobBar job={j} />}
            {j.status === "running" && j.note && <span className="ds">{j.note}</span>}
            {j.status !== "queued" && (
              <details open={j.status === "error"}>
                <summary>Output</summary>
                <Log lines={j.lines} />
              </details>
            )}
          </div>
        ))
      )}
    </div>
  );
}

export function PackagePage({ pkg, state, job, installs, outdated, onAct }: {
  pkg: Pkg;
  state: PkgState;
  job?: Job;
  installs?: number;
  outdated?: { installed: string; current: string };
  onAct: (a: Action, p: Pkg) => void;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => setCopied(false), [pkg]);
  const cmd = `brew install${pkg.cask ? " --cask" : ""} ${pkg.name}`;
  const rows: [string, ReactNode][] = [
    ["Version", outdated ? `${displayVersion(outdated.installed)} installed, ${displayVersion(outdated.current)} available` : displayVersion(pkg.version) || "Unknown"],
    ["Type", pkg.cask ? "App" : "Command-line tool"],
  ];
  if (installs) rows.push(["Installs, 30 days", installs.toLocaleString("en")]);
  if (!pkg.cask && pkg.deps !== undefined) rows.push(["Dependencies", String(pkg.deps)]);
  if (pkg.homepage) rows.push(["Homepage", <button className="lnk" onClick={() => openExternal(pkg.homepage!)}>{host(pkg.homepage)} ↗</button>]);
  rows.push(["Homebrew page", <button className="lnk" onClick={() => openExternal(`https://formulae.brew.sh/${pkg.cask ? "cask" : "formula"}/${encodeURIComponent(pkg.name)}`)}>formulae.brew.sh ↗</button>]);
  rows.push([
    "Install command",
    <span className="cmdrow">
      <code>{cmd}</code>
      <button className="b sm" onClick={() => navigator.clipboard?.writeText(cmd).then(() => setCopied(true)).catch(() => {})}>{copied ? "Copied" : "Copy"}</button>
    </span>,
  ]);
  return (
    <>
      <h1 className="lt sel">{pkg.name}</h1>
      {pkg.desc && <p className="lede sel">{pkg.desc}</p>}
      <div className="pact">
        {job && live(job) ? (
          <div className="prog"><JobBar job={job} /><span className="ds">{jobLabel(job)}</span>{job.status === "running" && job.note && <span className="ds">{job.note}</span>}</div>
        ) : (
          <>
            {job && <Status job={job} text="" />}
            {state === "available" && <button className="b p" onClick={() => onAct("install", pkg)}>Get</button>}
            {state === "outdated" && <button className="b p" onClick={() => onAct("upgrade", pkg)}>Update</button>}
            {state !== "available" && <button className="b" onClick={() => onAct("uninstall", pkg)}>Uninstall</button>}
          </>
        )}
      </div>
      {job && job.status !== "queued" && (
        <details className="out" open={job.status === "error"}>
          <summary>Output</summary>
          <Log lines={job.lines} />
        </details>
      )}
      <section>
        <h2 className="h2">Details</h2>
        <dl className="dl">
          {rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
        </dl>
      </section>
    </>
  );
}

export type Perms = { brew: boolean; appMgmt: boolean | null };
export const permIssues = (p: Perms) => Number(!p.brew) + Number(p.appMgmt === false);

export function HomebrewPage({ brew, brewLoading, store, scanning, cleaning, perms, onCheck, onScan, onClean, onOpenSettings, onRecheck, onInstallBrew }: {
  brew: BrewInfo;
  brewLoading: boolean;
  store: Storage | null;
  scanning: boolean;
  onScan: () => void;
  cleaning?: Job;
  perms: Perms;
  onCheck: () => void;
  onClean: () => void;
  onOpenSettings: () => void;
  onRecheck: () => void;
  onInstallBrew: () => void;
}) {
  const total = store ? store.downloads + store.old + store.logs : 0;
  const parts = ([["Downloads", store?.downloads ?? 0, "a"], ["Old versions", store?.old ?? 0, "b"], ["Logs", store?.logs ?? 0, "c"]] as const).filter(([, v]) => v > 0);
  const busy = live(cleaning);
  const status = !perms.brew ? "Homebrew is not installed on this Mac." : brewLoading ? "Checking." : brew.updateAvailable ? `Homebrew ${brew.latest} is available.` : "Up to date.";
  return (
    <>
      <div className="hrow">
        <h1 className="lt">{brew.version ? `Homebrew ${brew.version}` : "Homebrew"}</h1>
        {perms.brew && <button className="b" onClick={onCheck}>{brew.updateAvailable ? "Update Homebrew" : "Check for updates"}</button>}
      </div>
      <p className="lede">{status}{brew.prefix ? ` Installed in ${brew.prefix}.` : ""}</p>

      <section>
        <h2 className="h2">Storage</h2>
        <div className="hrow">
          <p className="big">
            {!store ? "Scanning the cache" : total ? <><b>{fmtBytes(total)}</b> can be removed. Installed packages stay.</> : "Nothing to clean up."}
          </p>
          <span className="btns">
            {/* read-only: re-runs the dry run, removes nothing */}
            <button className={`ib bd ${scanning ? "spin" : ""}`} onClick={onScan} disabled={scanning || busy} aria-label={scanning ? "Scanning the Homebrew cache" : "Scan the Homebrew cache again"} title="Scan again"><Icon k="rescan" /></button>
            {busy && cleaning ? <div className="prog sm"><JobBar job={cleaning} /><span className="ds">{jobLabel(cleaning)}</span></div>
              : <button className="b p" onClick={onClean} disabled={!total || scanning}>Clean up</button>}
          </span>
        </div>
        {total > 0 && (
          <>
            <div className="stack" aria-hidden>{parts.map(([n, v, k]) => <i key={n} className={k} style={{ flexGrow: v }} />)}</div>
            <div className="stacklbl">{parts.map(([n, v]) => <span key={n} style={{ flexGrow: v }}>{n} {fmtBytes(v)}</span>)}</div>
          </>
        )}
        <p className="foot">Runs <code>brew cleanup --prune=all</code></p>
      </section>

      <section>
        <h2 className="h2">Permissions</h2>
        <div className="perm">
          <span className="pn">Homebrew</span>
          <span className="ds">{perms.brew ? `Installed in ${brew.prefix || "/opt/homebrew"}` : "BrewStore installs and updates everything through Homebrew."}</span>
          {perms.brew ? <span className="ds">Ready</span> : <button className="b" onClick={onInstallBrew}>Install Homebrew</button>}
        </div>
        <div className="perm">
          <span className="pn">App management</span>
          <span className="ds">Needed to update and adopt apps in Applications. Turn it on in Privacy and Security.</span>
          {perms.appMgmt ? <span className="ds">Allowed</span> : (
            <span className="btns">
              {perms.appMgmt === false && <button className="b" onClick={onRecheck}>Check again</button>}
              <button className="b" onClick={onOpenSettings}>Open System Settings</button>
            </span>
          )}
        </div>
        <div className="perm">
          <span className="pn">Administrator password</span>
          <span className="ds">macOS asks for it when an installer needs it. BrewStore never sees or stores it.</span>
          <span />
        </div>
      </section>
      <p className="foot"><button className="lnk" onClick={() => openExternal(REPO_URL)}>Source code on GitHub ↗</button></p>
    </>
  );
}

type Cmd = { label: string; run: () => void; hint?: string };
export function CommandPalette({ open, onClose, catalog, onPick, commands }: { open: boolean; onClose: () => void; catalog: Pkg[]; onPick: (p: Pkg) => void; commands: Cmd[] }) {
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const shown = usePresence(open);
  // reset when it opens; the input takes focus on mount (autoFocus) so no keystroke is lost
  useEffect(() => {
    if (!open) return;
    setQ("");
    setActive(0);
    input.current?.focus();
  }, [open]);
  const { pkgs, cmds } = useMemo(() => {
    const ql = q.trim().toLowerCase();
    return { pkgs: ql ? search(catalog, q, 6) : [], cmds: commands.filter((c) => !ql || c.label.toLowerCase().includes(ql)) };
  }, [q, catalog, commands]);
  if (!shown) return null;
  const flat = [...pkgs.map((p) => () => onPick(p)), ...cmds.map((c) => c.run)];
  const pick = (i: number) => {
    flat[i]?.();
    onClose();
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(0, Math.min(flat.length - 1, a + (e.key === "ArrowDown" ? 1 : -1))));
    } else if (e.key === "Enter") {
      e.preventDefault();
      pick(active);
    }
  };
  const item = (i: number, key: string, main: ReactNode, side?: ReactNode) => (
    <button key={key} className={`it ${active === i ? "a" : ""}`} onMouseMove={() => setActive(i)} onClick={() => pick(i)}>
      <span className="nmc">{main}</span>
      {side}
    </button>
  );
  return (
    <>
      <div className="scrim" data-open={open} onClick={onClose} />
      <div className="pal" data-open={open} role="dialog" aria-label="Quick Open">
        <label className="in">
          <Icon k="search" />
          <input ref={input} autoFocus value={q} onChange={(e) => { setQ(e.target.value); setActive(0); }} onKeyDown={onKey} placeholder="Search packages and commands" aria-label="Quick Open" spellCheck={false} />
        </label>
        <div className="res">
          {pkgs.length > 0 && <div className="h">Packages</div>}
          {pkgs.map((p, i) => item(i, pkgKey(p), <><b>{p.name}</b><span className="ds">{p.desc}</span></>, <span className="ds">{p.cask ? "App" : "Tool"}</span>))}
          {cmds.length > 0 && <div className="h">Commands</div>}
          {cmds.map((c, j) => item(pkgs.length + j, c.label, <b>{c.label}</b>, c.hint && <kbd>{c.hint}</kbd>))}
          {flat.length === 0 && <Empty title="No matches" sub="Try a package name or a command." />}
        </div>
        <div className="keys"><span><kbd>↵</kbd> Open</span><span><kbd>↑</kbd><kbd>↓</kbd> Move</span><span><kbd>esc</kbd> Close</span></div>
      </div>
    </>
  );
}

/** First launch without Homebrew: runs the official installer right away and shows each step. */
export function Setup({ onReady, onSkip }: { onReady: () => void; onSkip: () => void }) {
  const [attempt, setAttempt] = useState(0);
  const [step, setStep] = useState(0);
  const [seen, setSeen] = useState(new Set([0]));
  const [lines, setLines] = useState<string[]>([]);
  const [status, setStatus] = useState<"running" | "done" | "error">("running");
  const started = useRef(-1); // StrictMode runs effects twice; never start two installers
  useEffect(() => {
    if (started.current === attempt) return;
    started.current = attempt;
    setStep(0); setSeen(new Set([0])); setLines([]); setStatus("running");
    installHomebrew(
      (l) => {
        setLines((ls) => [...ls.slice(-400), l.text]);
        setStep((s) => {
          const n = setupStep(s, l.text);
          if (n !== s) setSeen((x) => new Set(x).add(n));
          return n;
        });
      },
      (d) => {
        setStatus(d.success ? "done" : "error");
        if (d.success) setTimeout(onReady, 1200);
      },
    ).catch((e) => { setLines((ls) => [...ls, `Error: ${e}`]); setStatus("error"); });
  }, [attempt, onReady]);
  const noPassword = lines.some((l) => /no password was provided|password is required|Need sudo access/.test(l));
  const reason = noPassword
    ? "Homebrew needs your Mac password and an administrator account to install."
    : `Setup stopped at “${SETUP[step].title}”. The output below says why.`;
  return (
    <div className="onb" data-tauri-drag-region>
      <div className="setup page-in">
        <Logo size={56} />
        <h1 className="lt">{status === "done" ? "Homebrew is ready" : status === "error" ? "Homebrew couldn’t be installed" : "Install Homebrew"}</h1>
        <p className="lede">
          {status === "error" ? reason : status === "done" ? "Opening BrewStore." : "BrewStore installs packages with Homebrew. Setup takes about 5 minutes and runs once."}
        </p>
        <ol className="steps">
          {SETUP.map((s, i) => {
            const passed = status === "done" || i < step;
            const cur = i === step && status !== "done";
            return (
              <li key={s.title} className={cur ? "cur" : passed ? "" : "later"}>
                <span className="i">{i + 1}</span>
                <span className="nmc">
                  <b>{s.title}</b>
                  {cur && status === "running" && <span className="ds wrap">{s.sub}</span>}
                  {cur && status === "running" && <Bar frac={0} label={s.title} />}
                </span>
                <span className={`ds ${cur && status === "error" ? "err" : ""}`}>{passed ? (seen.has(i) ? "Done" : "Already on this Mac") : cur ? (status === "error" ? "Stopped" : "") : "Waiting"}</span>
              </li>
            );
          })}
        </ol>
        <div className="hrow">
          <button className="lnk" onClick={() => openExternal("https://brew.sh")}>brew.sh ↗</button>
          <span className="btns">
            {status === "error" && <button className="b" onClick={onSkip}>Browse without Homebrew</button>}
            {status === "error" && <button className="b p" onClick={() => setAttempt((a) => a + 1)}>Try again</button>}
          </span>
        </div>
        <details className="out" open={status === "error"}>
          <summary>Output</summary>
          <Log lines={lines} />
        </details>
      </div>
    </div>
  );
}

/** Shown once, on the first launch where App Management isn't on yet. */
export function PermAlert({ open, onLater, onOpen }: { open: boolean; onLater: () => void; onOpen: () => void }) {
  const ok = useRef<HTMLButtonElement>(null);
  const shown = usePresence(open);
  useEffect(() => { if (open) ok.current?.focus(); }, [open]);
  if (!shown) return null;
  return (
    <>
      <div className="scrim" data-open={open} onClick={onLater} />
      <div className="alert" data-open={open} role="alertdialog" aria-labelledby="perm-t" aria-describedby="perm-d">
        <b id="perm-t">Let BrewStore update your apps</b>
        <p id="perm-d">macOS protects apps in Applications. To update or adopt them, turn on BrewStore in Privacy and Security, App Management.</p>
        <div className="btns">
          <button className="b" onClick={onLater}>Not now</button>
          <button className="b p" ref={ok} onClick={onOpen}>Open System Settings</button>
        </div>
      </div>
    </>
  );
}

