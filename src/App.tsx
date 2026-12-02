import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow, ProgressBarStatus } from "@tauri-apps/api/window";
import * as api from "./api";
import type { Pkg } from "./api";
import { categorize } from "./categories";
import { blank, displayVersion, fraction, noteOf, step, type Progress } from "./progress";
import {
  Activity, ActivityPopover, Bar, CommandPalette, Empty, Head, HomebrewPage, Icon, PackagePage, PermAlert, PkgRow, Seg, Setup, Sidebar,
  openExternal, permIssues, pkgKey, REPO_URL, usePresence, type Action, type Job, type PkgState, type View,
} from "./ui";

const TITLES: Record<View, string> = { discover: "Discover", apps: "Apps", tools: "Command-line tools", updates: "Updates", adopt: "Ready to adopt", homebrew: "Homebrew" };
const narrow = () => window.innerWidth <= 760;
const okey = (o: { name: string; cask: boolean }) => (o.cask ? "c:" : "f:") + o.name;
// Update all: brew downloads everything first, then upgrades one by one ("==> Upgrading <name>")
const batchLabel = (b: Job) => {
  if (b.status === "queued") return "Waiting for the current job";
  const n = b.prog.total, k = b.seen.length;
  const cur = b.seen[k - 1];
  if (cur && !/^Download/.test(b.note ?? "")) return n ? `Updating ${cur}, ${Math.min(k, n)} of ${n}` : `Updating ${cur}`;
  // downloading: every package brew has started so far is finished
  const head = b.note ? "Downloading updates" : "Starting";
  return n ? `${head}, ${Math.min(k, n)} of ${n} done` : head;
};
// per-viewer convenience: has the one-time App Management sheet been shown on this Mac?
const PERM_SEEN = "perm-intro-v1";
const seen = () => { try { return !!localStorage.getItem(PERM_SEEN); } catch { return false; } };
const markSeen = () => { try { localStorage.setItem(PERM_SEEN, "1"); } catch { /* private mode: ask again next launch */ } };

export default function App() {
  const [catalog, setCatalog] = useState<Pkg[]>([]);
  const [syncing, setSyncing] = useState(true);
  const [trend, setTrend] = useState<{ formulae: api.Trend[]; casks: api.Trend[] } | null>(null);
  const [view, setView] = useState<View>("discover");
  const [dseg, setDseg] = useState<"cask" | "formula">("cask");
  const [query, setQuery] = useState("");
  const [inst, setInst] = useState<{ formulae: Set<string>; casks: Set<string> }>({ formulae: new Set(), casks: new Set() });
  const [outdated, setOutdated] = useState<api.Outdated[]>([]);
  const [apps, setApps] = useState<string[]>([]);
  const [brew, setBrew] = useState<api.BrewInfo>({ version: "", prefix: "", latest: "", updateAvailable: false });
  const [brewLoading, setBrewLoading] = useState(true);
  const [store, setStore] = useState<api.Storage | null>(null);
  const [brewMissing, setBrewMissing] = useState(false);
  const [skipBrew, setSkipBrew] = useState(false);
  const [appMgmt, setAppMgmt] = useState<boolean | null>(null);
  const [askPerm, setAskPerm] = useState(false);
  const awaitingGrant = useRef(false); // re-probe on focus only after we sent the user to Settings
  const [selected, setSelected] = useState<Pkg | null>(null);
  const [dir, setDir] = useState<"in" | "fwd" | "back">("in"); // which way the next page enters
  const [jobs, setJobs] = useState<Job[]>([]);
  const [palette, setPalette] = useState(false);
  const [pop, setPop] = useState(false);
  const [toast, setToast] = useState("");
  const lastToast = useRef("");
  const [selecting, setSelecting] = useState(false);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [flip, setFlip] = useState(false); // wide: hide sidebar; narrow: show it as an overlay

  const refreshLocal = useCallback(async () => {
    const [i, o, b] = await Promise.all([api.installed(), api.outdated(), api.brewInfo()]);
    setInst(i);
    setOutdated(o);
    setBrew(b);
    setBrewLoading(false);
  }, []);
  const refreshStore = useCallback(() => api.storage().then(setStore), []);
  const [scanning, setScanning] = useState(false);
  const rescan = useCallback(() => {
    setScanning(true);
    refreshStore().finally(() => setScanning(false));
  }, [refreshStore]);

  // App Management can't be requested or read, only probed (see app_management in brew.rs)
  const checkAppMgmt = useCallback(async (firstLaunch = false) => {
    const ok = await api.appManagement();
    setAppMgmt(ok);
    if (ok) awaitingGrant.current = false;
    if (firstLaunch && ok === false && !seen()) setAskPerm(true);
  }, []);

  useEffect(() => {
    api.loadCatalog().then((cat) => {
      setCatalog(cat);
      setSyncing(false);
      api.trending(cat).then(setTrend).catch(() => {});
    }).catch(() => setSyncing(false));
    api.brewExists().then((ok) => {
      setBrewMissing(!ok);
      if (ok) checkAppMgmt(true);
    });
    api.listApps().then(setApps);
    refreshLocal().then(refreshStore);
  }, [refreshLocal, refreshStore, checkAppMgmt]);

  useEffect(() => {
    const f = () => awaitingGrant.current && checkAppMgmt();
    window.addEventListener("focus", f);
    return () => window.removeEventListener("focus", f);
  }, [checkAppMgmt]);
  const openSettings = useCallback(() => {
    awaitingGrant.current = true;
    markSeen();
    setAskPerm(false);
    api.openAppManagement();
  }, []);

  const onBrewReady = useCallback(async () => {
    const ok = await api.brewExists();
    setBrewMissing(!ok);
    if (!ok) return;
    await refreshLocal();
    refreshStore();
    checkAppMgmt(true);
  }, [refreshLocal, refreshStore, checkAppMgmt]);

  const go = useCallback((v: View) => {
    setDir("in");
    setView(v);
    setQuery("");
    setSelected(null);
    setSelecting(false);
    setSel(new Set());
    if (narrow()) setFlip(false);
    if (v === "adopt") api.listApps().then(setApps); // rescan on entry so the list stays fresh
  }, []);
  const open = useCallback((p: Pkg) => { setDir("fwd"); setSelected(p); }, []);
  const back = useCallback(() => { setDir("back"); setSelected(null); }, []);

  // ---------- job queue: brew holds a global lock, so jobs run one at a time ----------
  const nextId = useRef(1);
  const patch = (id: number, f: (j: Job) => Job) => setJobs((js) => js.map((j) => (j.id === id ? f(j) : j)));
  const enqueue = useCallback((action: Action, key: string, title: string, args: string[], pkg?: Pkg, prog: Progress = blank()) => {
    setJobs((js) =>
      js.some((j) => j.key === key && (j.status === "queued" || j.status === "running"))
        ? js
        : [...js.filter((j) => j.key !== key), { id: nextId.current++, action, key, title, pkg, args, lines: [], status: "queued", prog, seen: [] }],
    );
  }, []);
  const starting = useRef(false);
  useEffect(() => {
    if (starting.current || jobs.some((j) => j.status === "running")) return;
    const j = jobs.find((x) => x.status === "queued");
    if (!j) return;
    starting.current = true;
    patch(j.id, (x) => ({ ...x, status: "running" }));
    (async () => {
      // the dry run gives the step total; if brew can't say, the bar stays indeterminate
      if (j.pkg && (j.action === "install" || j.action === "adopt")) {
        const total = await api.installPlan(j.pkg);
        patch(j.id, (x) => ({ ...x, prog: { ...x.prog, total } }));
      }
      starting.current = false;
      const out: string[] = [];
      const done = async (success: boolean) => {
        patch(j.id, (x) => ({ ...x, status: success ? "success" : "error" }));
        if (success) setTimeout(() => setJobs((js) => js.filter((x) => x.id !== j.id)), 2500);
        if (j.action === "cleanup" && success) {
          const freed = out.map((t) => t.match(/has freed approximately (\S+)/)?.[1]).find(Boolean);
          setToast(freed ? `Removed ${freed}` : "Cleaned up");
        }
        await refreshLocal();
        refreshStore();
      };
      await api.runStream(
        j.args,
        (l) => {
          out.push(l.text);
          patch(j.id, (x) => {
            const up = l.text.match(/^==> Upgrading (\S+)$/);
            return { ...x, lines: [...x.lines.slice(-400), l.text], prog: step(x.prog, l.text), seen: up ? [...x.seen, up[1]] : x.seen, note: up ? undefined : noteOf(l.text) ?? x.note };
          });
        },
        (d) => done(d.success),
      ).catch((e) => {
        patch(j.id, (x) => ({ ...x, lines: [...x.lines, `Error: ${e}`] }));
        done(false);
      });
    })();
  }, [jobs, refreshLocal, refreshStore]);
  useEffect(() => {
    if (!toast) return;
    lastToast.current = toast;
    const t = setTimeout(() => setToast(""), 2500);
    return () => clearTimeout(t);
  }, [toast]);

  // Dock: progress bar while a job runs, badge for pending updates
  const running = jobs.find((j) => j.status === "running");
  const dockFrac = running ? fraction(running.prog) : -1;
  useEffect(() => {
    getCurrentWindow()
      .setProgressBar(dockFrac < 0 ? { status: ProgressBarStatus.None } : dockFrac ? { status: ProgressBarStatus.Normal, progress: Math.round(dockFrac * 100) } : { status: ProgressBarStatus.Indeterminate })
      .catch(() => {});
  }, [dockFrac]);
  useEffect(() => {
    getCurrentWindow().setBadgeCount(outdated.length || undefined).catch(() => {});
  }, [outdated.length]);

  // ---------- derived ----------
  const byKey = useMemo(() => new Map(catalog.map((p) => [pkgKey(p), p])), [catalog]);
  // keyed by formula/cask + name: a formula and a cask can share a name (docker, ollama, podman)
  const outdatedByKey = useMemo(() => new Map(outdated.map((o) => [okey(o), o])), [outdated]);
  const stateOf = useCallback(
    (p: Pkg): PkgState => (outdatedByKey.has(pkgKey(p)) ? "outdated" : (p.cask ? inst.casks : inst.formulae).has(p.name) ? "installed" : "available"),
    [inst, outdatedByKey],
  );
  const batch = jobs.find((j) => j.key === "batch" && (j.status === "running" || j.status === "queued"));
  const jobOf = useCallback(
    (p: Pkg): Job | undefined => {
      const own = jobs.find((j) => j.key === pkgKey(p));
      if (own || !batch || !outdatedByKey.has(pkgKey(p))) return own;
      // rows during Update all: brew prints "==> Upgrading <name>" as it reaches each one
      const i = batch.seen.indexOf(p.name), last = batch.seen.length - 1;
      return { ...batch, key: pkgKey(p), pkg: p, prog: blank(), status: i < 0 ? "queued" : i === last && batch.status === "running" ? "running" : "success" };
    },
    [jobs, batch, outdatedByKey],
  );
  const installedPkgs = useMemo(() => {
    const out: Pkg[] = [];
    for (const n of inst.formulae) out.push(byKey.get("f:" + n) ?? { name: n, desc: "", version: "", cask: false });
    for (const n of inst.casks) out.push(byKey.get("c:" + n) ?? { name: n, desc: "", version: "", cask: true });
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }, [inst, byKey]);
  const updatePkgs = useMemo(() => outdated.map((o) => byKey.get(okey(o)) ?? { name: o.name, desc: "", version: o.current, cask: o.cask }), [outdated, byKey]);
  const adoptables = useMemo(() => api.adoptable(apps, catalog, inst.casks), [apps, catalog, inst.casks]);
  const adoptTokens = useMemo(() => new Set(adoptables.map((x) => x.pkg.name)), [adoptables]);
  const installs = useMemo(() => new Map([...(trend?.casks ?? []), ...(trend?.formulae ?? [])].map((t) => [pkgKey(t.pkg), t.count])), [trend]);
  const results = useMemo(() => api.search(catalog, query), [catalog, query]);
  const counts = { apps: inst.casks.size, tools: inst.formulae.size, updates: outdated.length, adopt: adoptables.length };
  const perms = { brew: !brewMissing, appMgmt };

  // ---------- actions ----------
  const act = useCallback(
    (action: Action, p: Pkg) => {
      // a cask whose app is already in /Applications must be adopted, or brew errors out;
      // --force reinstalls over that copy (--adopt fails on any version mismatch)
      if ((action === "install" && p.cask && adoptTokens.has(p.name)) || action === "adopt")
        return enqueue("adopt", pkgKey(p), p.name, ["install", "--cask", "--force", p.name], p);
      // cask upgrades get --force: self-updated apps leave a stale Caskroom copy plain upgrade refuses to overwrite
      const flags = p.cask ? (action === "upgrade" ? ["--cask", "--force"] : ["--cask"]) : action === "uninstall" ? ["--formula"] : [];
      enqueue(action, pkgKey(p), p.name, [action, ...flags, p.name], p, blank(action === "upgrade" ? 1 : 0));
    },
    [adoptTokens, enqueue],
  );
  const checkUpdates = useCallback(() => enqueue("update", "brew", "", ["update"]), [enqueue]);
  const updateAll = () => enqueue("upgrade", "batch", "all packages", ["upgrade"]);
  const cleanUp = useCallback(() => enqueue("cleanup", "cache", "Homebrew cache", ["cleanup", "--prune=all"], undefined, blank(store?.files ?? 0, 1)), [enqueue, store]);
  const uninstallSelected = () => {
    const cask = view === "apps";
    const names = installedPkgs.filter((p) => p.cask === cask && sel.has(pkgKey(p))).map((p) => p.name);
    const noun = cask ? (names.length > 1 ? "apps" : "app") : names.length > 1 ? "tools" : "tool";
    // --cask / --formula: a selected name that is both a formula and a cask must remove the one shown
    if (names.length) enqueue("uninstall", "sel:" + names.join(","), `${names.length} ${noun}`, ["uninstall", cask ? "--cask" : "--formula", ...names]);
    setSel(new Set());
    setSelecting(false);
  };
  const c = { stateOf, jobOf, onAct: act, onOpen: open, onPop: () => setPop(true) };

  const commands = useMemo(
    () => [
      ...(Object.keys(TITLES) as View[]).map((v) => ({ label: `Go to ${TITLES[v]}`, run: () => go(v) })),
      { label: "Check for updates", run: checkUpdates },
      { label: "Clean up Homebrew cache", run: () => { go("homebrew"); cleanUp(); } },
      { label: "Review permissions", run: () => go("homebrew") },
      { label: "Source code on GitHub", run: () => openExternal(REPO_URL) },
    ],
    [go, checkUpdates, cleanUp],
  );

  // ---------- keyboard ----------
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      if ((e.metaKey || e.ctrlKey) && (k === "k" || k === "f")) {
        e.preventDefault();
        const q = document.getElementById("q");
        if (k === "f" && q && !narrow() && !flip) q.focus();
        else setPalette((v) => !v);
      } else if (e.key === "Escape") {
        if (palette) return setPalette(false);
        if (pop) return setPop(false);
        if (selected) return back();
        if (narrow()) setFlip(false);
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [flip, palette, pop, selected, back]);

  const popShown = usePresence(pop);
  const selOpen = selecting && sel.size > 0 && (view === "apps" || view === "tools") && !selected;
  const selShown = usePresence(selOpen);
  const toastShown = usePresence(!!toast, 160);

  if (brewMissing && !skipBrew) return <Setup onReady={onBrewReady} onSkip={() => setSkipBrew(true)} />;

  // ---------- views ----------
  const searchView = query.trim() !== "" && view !== "apps" && view !== "tools";
  let body: React.ReactNode;
  if (selected) {
    body = <PackagePage pkg={selected} state={stateOf(selected)} job={jobOf(selected)} installs={installs.get(pkgKey(selected))} outdated={outdatedByKey.get(pkgKey(selected))} onAct={act} />;
  } else if (searchView) {
    body = (
      <>
        <h1 className="lt">Results for “{query}”</h1>
        {results.length ? (
          <div className="tbl">
            <Head kind="t-search"><span>Name</span><span>Type</span><span /></Head>
            {results.map((p) => <PkgRow key={pkgKey(p)} pkg={p} c={c} ctx="store" kind="t-search" cells={<span className="ds">{p.cask ? "App" : "Tool"}</span>} />)}
          </div>
        ) : <Empty title="No results" sub="Try a shorter name, or search by what it does, like “json” or “video”." />}
      </>
    );
  } else if (view === "homebrew") {
    body = (
      <HomebrewPage brew={brew} brewLoading={brewLoading} store={store} scanning={scanning} onScan={rescan} cleaning={jobs.find((j) => j.key === "cache")} perms={perms}
        onCheck={checkUpdates} onClean={cleanUp} onOpenSettings={openSettings} onRecheck={() => checkAppMgmt()} onInstallBrew={() => setSkipBrew(false)} />
    );
  } else if (view === "discover") {
    const list = trend ? (dseg === "cask" ? trend.casks : trend.formulae) : [];
    body = (
      <>
        <div className="hrow">
          <h1 className="lt">Discover</h1>
          <Seg label="Package type" value={dseg} onChange={setDseg} options={[["cask", "Apps"], ["formula", "Command-line tools"]]} />
        </div>
        <p className="lede">Ranked by installs in the last 30 days.</p>
        {trend ? (
          <div className="tbl" key={dseg}>
            <Head kind="t-disc"><span className="rk">#</span><span>Name</span><span>Category</span><span className="r">Installs</span><span /></Head>
            {list.map((t, i) => (
              <PkgRow key={pkgKey(t.pkg)} pkg={t.pkg} c={c} ctx="store" kind="t-disc" rank={i + 1}
                cells={<><span className="ds">{categorize(t.pkg)}</span><span className="num r">{t.count.toLocaleString("en")}</span></>} />
            ))}
          </div>
        ) : <Empty title="Loading" sub="Getting the most installed packages from Homebrew." />}
      </>
    );
  } else if (view === "apps" || view === "tools") {
    const cask = view === "apps";
    const q = query.trim().toLowerCase();
    const all = installedPkgs.filter((p) => p.cask === cask);
    const shown = all.filter((p) => !q || p.name.toLowerCase().includes(q) || p.desc.toLowerCase().includes(q));
    const kind = selecting ? "t-lib selm" : "t-lib";
    body = (
      <>
        <div className="hrow">
          <h1 className="lt">{TITLES[view]}</h1>
          {all.length > 0 && <button className="b" onClick={() => { setSelecting((v) => !v); setSel(new Set()); }}>{selecting ? "Done" : "Select"}</button>}
        </div>
        {all.length === 0 ? <Empty title={cask ? "No apps yet" : "No tools yet"} sub={`${cask ? "Apps" : "Command-line tools"} you install with BrewStore or Homebrew show up here.`} />
          : shown.length === 0 ? <Empty title="No matches" sub={`Nothing here matches “${query}”.`} />
          : (
            <div className="tbl">
              <Head kind={kind}>{selecting && <span />}<span>Name</span><span /></Head>
              {shown.map((p) => (
                <PkgRow key={pkgKey(p)} pkg={p} c={c} ctx="library" kind={kind}
                  select={selecting ? { on: sel.has(pkgKey(p)), toggle: () => setSel((s) => { const n = new Set(s); n.has(pkgKey(p)) ? n.delete(pkgKey(p)) : n.add(pkgKey(p)); return n; }) } : undefined} />
              ))}
            </div>
          )}
      </>
    );
  } else if (view === "updates") {
    const bf = batch ? fraction(batch.prog) : 0;
    body = (
      <>
        <div className="hrow">
          <h1 className="lt">Updates</h1>
          {updatePkgs.length > 0 && !batch && <button className="b p" onClick={updateAll}>Update all</button>}
        </div>
        {batch && (
          <div className="prog wide">
            <Bar frac={bf} running={batch.status === "running"} label="Updating all packages" />
            <span className="ds">{batchLabel(batch)}</span>
            {batch.status === "running" && batch.note && <span className="ds">{batch.note}</span>}
          </div>
        )}
        {updatePkgs.length ? (
          <div className="tbl">
            <Head kind="t-upd"><span>Name</span><span>Installed</span><span>New</span><span /></Head>
            {updatePkgs.map((p) => {
              const o = outdatedByKey.get(pkgKey(p));
              return <PkgRow key={pkgKey(p)} pkg={p} c={c} ctx="updates" kind="t-upd"
                cells={<><span className="num cell" title={o?.installed}>{displayVersion(o?.installed)}</span><span className="num cell" title={o?.current}>{displayVersion(o?.current)}</span></>} />;
            })}
          </div>
        ) : <Empty title="Everything is up to date" sub="BrewStore checks again each time it opens." />}
      </>
    );
  } else {
    body = (
      <>
        <h1 className="lt">Ready to adopt</h1>
        <p className="lede">These apps are on this Mac but weren’t installed with Homebrew. Adopting reinstalls them through Homebrew so you can update them here.</p>
        {adoptables.length ? (
          <div className="tbl">
            <Head kind="t-adopt"><span>Name</span><span /></Head>
            {adoptables.map(({ app, pkg }) => <PkgRow key={pkg.name} pkg={pkg} c={c} ctx="adopt" kind="t-adopt" sub={`${app}.app is in Applications`} />)}
          </div>
        ) : <Empty title="Nothing to adopt" sub="Every app with a Homebrew cask is already managed by Homebrew." />}
      </>
    );
  }
  const pageKey = selected ? "pkg:" + pkgKey(selected) : searchView ? "search" : view;

  return (
    <div className="shell" onClick={(e) => {
      const t = e.target as HTMLElement;
      if (pop && !t.closest(".pop, .actv")) setPop(false);
      if (flip && narrow() && !t.closest(".sb, [data-flip]")) setFlip(false);
    }}>
      <div className={`app ${flip ? "flip" : ""}`}>
        <Sidebar view={view} go={go} query={query} setQuery={(q) => { setQuery(q); setSelected(null); }} counts={counts}
          brew={brew} brewLoading={brewLoading} brewMissing={brewMissing} issues={permIssues(perms)} onPalette={() => setPalette(true)} />
        <main className="main">
          <div className="tb" data-tauri-drag-region>
            <button className="ib" data-flip onClick={() => setFlip((v) => !v)} aria-label="Show or hide sidebar"><Icon k="side" /></button>
            {selected && <button className="back" onClick={back}><Icon k="back" sw={2} />{searchView ? "Search" : TITLES[view]}</button>}
            <span className="sp" data-tauri-drag-region />
            <Activity jobs={jobs} syncing={syncing} open={pop} onClick={() => setPop((v) => !v)} />
          </div>
          <div className="scroll">
            <div className="inner page-in" data-dir={dir} key={pageKey}>{body}</div>
          </div>
          {toastShown ? <div className="toast" data-open={!!toast} role="status">{toast || lastToast.current}</div>
            : selShown && (
              <div className="selbar" data-open={selOpen} role="toolbar" aria-label="Selection">
                <span>{sel.size} selected</span>
                <button className="b" onClick={() => { setSel(new Set()); setSelecting(false); }}>Cancel</button>
                <button className="b danger" onClick={uninstallSelected}>Uninstall {sel.size} {view === "apps" ? (sel.size > 1 ? "apps" : "app") : sel.size > 1 ? "tools" : "tool"}</button>
              </div>
            )}
        </main>
      </div>
      {popShown && <ActivityPopover open={pop} jobs={jobs} onRemove={(id) => setJobs((js) => js.filter((j) => j.id !== id || j.status !== "queued"))} onDismiss={(id) => setJobs((js) => js.filter((j) => j.id !== id))} />}
      <PermAlert open={askPerm} onLater={() => { markSeen(); setAskPerm(false); }} onOpen={openSettings} />
      <CommandPalette open={palette} onClose={() => setPalette(false)} catalog={catalog} onPick={open} commands={commands} />
    </div>
  );
}
