# XSD Schema Editor for SAP Integration Suite

Browser extension that adds a graphical editor for XSD resources in SAP Integration Suite
(Cloud Integration). Edits: rename, `minOccurs`/`maxOccurs`, add/remove nodes, change data types.
Spec: "XSD Schema Editor for SAP Integration Suite: v1 Specification".

## Quick start

```bash
npm install
npm test            # 76 tests (core engine, SAP adapter against a fake server, UI under jsdom)
npm run build       # -> dist/
```

* **Try the editor now, no SAP tenant:** open `dist/dev/index.html` in Chrome/Edge. Load the sample or any `.xsd`; "Save" downloads the edited file.
* **Load the extension:** `chrome://extensions` → Developer mode → Load unpacked → select the `dist/` folder (a built copy is included, no Node needed). Open an XSD resource in Integration Suite: an **Edit schema visually** button appears bottom right. The toolbar button opens a local `.xsd` in the same editor.

## Status against the spec

| Area | Status |
|---|---|
| Source-range patching, byte-identical no-op round trip (RT-1..4) | Done, tested |
| Rename incl. reference-aware global rename, duplicate/NCName checks (FR-10..16) | Done |
| Occurrence + attribute `use`, default omission, `all` rules (FR-20..24) | Done |
| Add/remove/duplicate/move, ref-aware remove blocking (FR-30..37) | Done (see gaps) |
| Data type change, lexical default/fixed check (FR-40..45) | Done (see gaps) |
| Validation errors/warnings (§8) | Done |
| Undo/redo, revert, dirty guard, filter, keyboard nav, Edit XML escape hatch | Done |
| Read-only display of extension/restriction/group/import/any | Done |
| SAP read/write, CSRF, conflict check, lock check, read-back verify (DA-1..4, 6, 7) | Implemented from spike findings (`docs/appendix-a-sap-api.md`), tested against a fake server; **not yet run on a real tenant** |
| Entry-point detection | Implemented (URL pattern); floating button |
| DA-5 (host editor open at the same time) | Partial: a notice and a reload prompt after saving |

### Known gaps / deviations (please review)

1. **SAP adapter has never run against a real tenant.** Edit mode is inferred from the server lock state (`isLocked` + `isCurrentUserHasLock`); see "Still unverified" in the appendix.
2. **FR-44 (auto-declare missing xmlns prefix) is not implemented.** Choosing a type with an undeclared prefix is rejected with a clear message instead.
3. **Tree is not virtualized** (spec §12 asks for it). Fine for typical schemas; needs work before the 5,000-element target is claimed.
4. **A complex type with no compositor yet** cannot get child elements through the UI (add a `sequence` via Edit XML first).
5. **RT-5 corpus:** only 3 handcrafted fixtures plus seeded random operation sequences. The real-world corpus of 30+ schemas still needs to be collected.
6. UI was verified under jsdom only, **not yet in a real browser**. Expect visual polish fixes on first real run.
7. No icons, store packaging, or Neo support yet.

## Layout

```
src/core/        xml-scan (offsets) · patch (splices) · xsd-model (tree + ops) · validate · builtins
src/ui/          editor (vanilla TS, shadow DOM) · styles
src/extension/   adapter (SAP boundary + local file) · content · background
spike/capture.js DevTools snippet for milestone M0
dev/             harness that runs the editor without SAP or the extension
tests/           core + UI tests
```

## Milestone M0: done

Findings are in `docs/appendix-a-sap-api.md`. `spike/capture.js` stays in the repo for re-checking after SAP updates.

## Security and privacy notes (for testers)

* **No credentials, tokens, tenant names, IDs or personal data are stored in this code.** Tenant, package and flow IDs are looked up at runtime from the page you are on. The CSRF token is fetched per save and kept only in memory.
* **Network:** the extension talks only to the SAP tenant page you are already on (same-origin, using your own signed-in session). No analytics, no third-party servers, no remote code. The built bundles contain no external URLs.
* **Permissions:** no `permissions` and no `host_permissions`. The content script is limited to `*.integrationsuite.cloud.sap` and `*.hana.ondemand.com`, and does nothing unless the hostname contains `integrationsuite`.
* **Storage:** nothing is written to browser storage; the schema text lives in memory while the editor is open.
* **Runtime dependencies:** none. Dev tooling only (`npm audit`: 0 vulnerabilities at packaging time).
* **Untrusted input:** schema text is only ever inserted as text (never as HTML) and is parsed by a small scanner that does not expand XML entities or load external resources.
* **Writes real data.** Saving changes the schema in your tenant immediately. Test on a trial or test tenant first. A tiny race remains between the "has it changed?" check and the save, because SAP offers no version token.
* **This is not a formal security audit or penetration test.**
* `spike/capture.js` is a helper for developers. It redacts auth/CSRF header values, but its *output* can contain schema content, tenant names and user emails: never share that output publicly.


### Images
<img width="1712" height="868" alt="image" src="https://github.com/user-attachments/assets/adcfa9e6-a491-4aa8-8b1e-121d85a20705" />

