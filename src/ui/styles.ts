export const STYLES = `
:host { all: initial; }
* { box-sizing: border-box; }
.scrim {
  --ink: #1d2d3e; --muted: #5b6b7b; --line: #d9dee4; --surface: #ffffff; --wash: #f4f6f8;
  --accent: #0a6ed1; --accent-wash: #e3effb; --danger: #bb0000; --warn: #a35200; --ok: #107e3e;
  --lock: #8a97a5;
  position: fixed; inset: 0; z-index: 2147483000; background: rgba(13, 24, 36, .45);
  display: flex; align-items: center; justify-content: center;
  font: 14px/1.4 "72", "72full", Arial, Helvetica, sans-serif; color: var(--ink);
}
@media (prefers-color-scheme: dark) {
  .scrim {
    --ink: #e8edf2; --muted: #9eacba; --line: #3a4856; --surface: #1c2733; --wash: #243140;
    --accent: #6cb4ff; --accent-wash: #1c3550; --danger: #ff8a8a; --warn: #ffb15c; --ok: #5fd08a; --lock: #7d8b99;
  }
}
.win {
  width: min(1280px, 96vw); height: min(860px, 94vh); background: var(--surface);
  border: 1px solid var(--line); border-radius: 6px; display: grid;
  grid-template-rows: auto 1fr auto; overflow: hidden; box-shadow: 0 12px 40px rgba(0,0,0,.35);
}
.bar { display: flex; align-items: center; gap: 6px; padding: 8px 12px; border-bottom: 1px solid var(--line); background: var(--wash); flex-wrap: wrap; }
.bar h1 { font-size: 15px; margin: 0 8px 0 0; font-weight: 600; white-space: nowrap; max-width: 36ch; overflow: hidden; text-overflow: ellipsis; }
.bar .grow { flex: 1; }
.badge { font-size: 12px; color: var(--muted); border: 1px solid var(--line); border-radius: 10px; padding: 1px 8px; }
.badge.dirty { color: var(--warn); border-color: var(--warn); }
button, select, input, textarea { font: inherit; color: inherit; }
button {
  background: var(--surface); border: 1px solid var(--line); border-radius: 4px;
  padding: 4px 10px; cursor: pointer;
}
button:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
button.primary:hover:not(:disabled) { color: #fff; filter: brightness(1.08); }
button.danger:hover:not(:disabled) { border-color: var(--danger); color: var(--danger); }
button:disabled { opacity: .45; cursor: default; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
input[type=text], input[type=search], select, textarea {
  background: var(--surface); border: 1px solid var(--line); border-radius: 4px; padding: 4px 8px; min-width: 0;
}
input:disabled, select:disabled { background: var(--wash); color: var(--muted); }
.main { display: grid; grid-template-columns: minmax(300px, 1fr) 340px; min-height: 0; }
.tree { overflow: auto; padding: 6px 0; border-right: 1px solid var(--line); outline: none; }
.row {
  display: flex; align-items: center; gap: 6px; padding: 2px 10px 2px 0; cursor: default;
  white-space: nowrap; min-height: 26px;
}
.row:hover { background: var(--wash); }
.row[aria-selected=true] { background: var(--accent-wash); box-shadow: inset 3px 0 0 var(--accent); }
.twisty { width: 18px; text-align: center; color: var(--muted); user-select: none; cursor: pointer; flex: none; }
.kind { font-size: 11px; color: var(--muted); border: 1px solid var(--line); border-radius: 3px; padding: 0 4px; min-width: 24px; text-align: center; flex: none; }
.nm { font-weight: 600; }
.nm.ref { font-style: italic; font-weight: 500; }
.ty { color: var(--muted); }
.occ { color: var(--accent); font-variant-numeric: tabular-nums; }
.lock { color: var(--lock); font-size: 12px; }
.row.via .nm, .row.via .ty { opacity: .72; }
.row.bad { text-decoration: underline wavy var(--danger); text-underline-offset: 3px; }
.side { overflow: auto; padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; }
.side h2 { font-size: 14px; margin: 0; }
.field { display: grid; gap: 3px; }
.field label { color: var(--muted); font-size: 12px; }
.field .pair { display: flex; gap: 6px; align-items: center; }
.field .pair input { width: 5.5em; }
.note { font-size: 12px; color: var(--muted); border-left: 3px solid var(--line); padding: 2px 8px; }
.note.warn { border-color: var(--warn); color: var(--warn); }
.actions { display: flex; flex-wrap: wrap; gap: 6px; }
.empty { color: var(--muted); padding: 24px 16px; }
.bottom { border-top: 1px solid var(--line); height: 210px; display: grid; grid-template-rows: auto 1fr; min-height: 0; }
.tabs { display: flex; gap: 2px; padding: 0 8px; background: var(--wash); border-bottom: 1px solid var(--line); align-items: center; }
.tab { border: none; border-bottom: 2px solid transparent; border-radius: 0; background: none; padding: 6px 10px; }
.tab[aria-selected=true] { border-bottom-color: var(--accent); font-weight: 600; }
.pane { overflow: auto; padding: 8px 12px; font-size: 13px; min-height: 0; }
.pane pre { margin: 0; font: 12px/1.45 ui-monospace, "Cascadia Mono", Consolas, monospace; white-space: pre; }
.pane textarea { width: 100%; height: calc(100% - 34px); font: 12px/1.45 ui-monospace, Consolas, monospace; resize: none; white-space: pre; }
.issue { display: flex; gap: 8px; padding: 2px 0; cursor: pointer; }
.issue:hover { background: var(--wash); }
.issue .lv { width: 64px; flex: none; }
.issue.error .lv { color: var(--danger); } .issue.warning .lv { color: var(--warn); }
.ok { color: var(--ok); }
.toast { position: absolute; left: 50%; bottom: 232px; transform: translateX(-50%); max-width: 70ch; padding: 8px 14px; border-radius: 4px; background: var(--ink); color: var(--surface); font-size: 13px; }
.toast.error { background: var(--danger); color: #fff; }
.fatal { padding: 32px; max-width: 70ch; display: grid; gap: 12px; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
.fab {
  position: fixed; right: 92px; bottom: 18px; z-index: 2147482000; padding: 8px 14px; border-radius: 18px;
  background: #0a6ed1; color: #fff; border: none; box-shadow: 0 2px 10px rgba(0,0,0,.3);
  font: 14px "72", Arial, sans-serif; cursor: pointer;
}
@media (max-width: 800px) { .main { grid-template-columns: 1fr; } .side { border-top: 1px solid var(--line); } }
@media (prefers-reduced-motion: no-preference) { .toast { animation: pop .15s ease-out; } }
@keyframes pop { from { opacity: 0; transform: translate(-50%, 6px); } }
`;
