import { XsdDocument, XsdError, TreeNode, OpResult } from '../core/xsd-model';
import { XmlSyntaxError } from '../core/xml-scan';
import { validate, hasErrors, Issue } from '../core/validate';
import { BUILTIN_TYPE_GROUPS } from '../core/builtins';
import { STYLES } from './styles';

export interface EditorOptions {
  title: string;
  text: string;
  /** when set the editor opens read-only and shows this reason (DA-4) */
  readOnlyReason?: string;
  /** shown as a note in the properties pane (e.g. warnings about the host editor) */
  notice?: string;
  /** shown (with an optional button) once a save has succeeded */
  afterSave?: { message: string; actionLabel?: string; action?: () => void };
  /** omit to hide the Save button */
  onSave?: (text: string) => Promise<void>;
  onClose: () => void;
}

const MAX_EDITABLE_BYTES = 5 * 1024 * 1024;

type Child = Node | string | null | false | undefined;
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K, props?: Record<string, any> | null, ...kids: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k in el && k !== 'list') (el as any)[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of kids) if (c) el.append(c);
  return el;
}

const KIND_LABEL: Record<string, string> = {
  schema: 'xsd', element: 'el', attribute: 'at', complexType: 'ct', simpleType: 'st', sequence: 'seq',
  choice: 'alt', all: 'all', group: 'grp', attributeGroup: 'ag', import: 'imp', include: 'inc',
  redefine: 'red', any: 'any', anyAttribute: 'any@', complexContent: 'cc', simpleContent: 'sc', other: '?',
};

const occLabel = (n: TreeNode) =>
  n.min !== undefined && n.max !== undefined ? `[${n.min}..${n.max === 'unbounded' ? '*' : n.max}]` : '';

export function mountEditor(host: ShadowRoot | HTMLElement, opts: EditorOptions): { destroy(): void } {
  const style = h('style');
  style.textContent = STYLES;
  const scrim = h('div', { class: 'scrim', role: 'dialog', 'aria-modal': 'true', 'aria-label': `Schema editor: ${opts.title}` });
  host.append(style, scrim);
  const destroy = () => { window.removeEventListener('beforeunload', onBeforeUnload); scrim.remove(); style.remove(); };

  // ---- load
  let readOnlyReason = opts.readOnlyReason;
  if (!readOnlyReason && new Blob([opts.text]).size > MAX_EDITABLE_BYTES) {
    readOnlyReason = 'This file is larger than 5 MB, so it opens read-only.';
  }
  let original: XsdDocument;
  try {
    original = XsdDocument.parse(opts.text);
  } catch (e) {
    const msg = e instanceof XmlSyntaxError || e instanceof XsdError ? e.message : String(e);
    scrim.append(h('div', { class: 'win' },
      h('div', { class: 'fatal' },
        h('h1', null, 'This schema cannot be opened'),
        h('div', null, msg),
        h('div', { class: 'note' }, 'The file was not changed.'),
        h('div', null, h('button', { onClick: () => { destroy(); opts.onClose(); } }, 'Close')))));
    return { destroy };
  }

  // ---- state
  interface Snap { doc: XsdDocument; selected: string; message: string }
  let baseline = original;
  let history: Snap[] = [{ doc: original, selected: 'r', message: 'Opened' }];
  let pos = 0;
  let selected = 'r';
  let query = '';
  let tab: 'problems' | 'xml' | 'changes' | 'raw' = 'problems';
  let issues: Issue[] = validate(original);
  let toast: { text: string; error: boolean } | null = null;
  let toastTimer: number | undefined;
  let saving = false;
  let savedOnce = false;
  const expanded = new Map<string, boolean>();

  const cur = () => history[pos].doc;
  const dirty = () => cur().source !== baseline.source;
  const readOnly = () => !!readOnlyReason;
  const onBeforeUnload = (e: BeforeUnloadEvent) => { if (dirty()) { e.preventDefault(); e.returnValue = ''; } };
  window.addEventListener('beforeunload', onBeforeUnload);

  const say = (text: string, error = false) => {
    toast = { text, error };
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => { toast = null; render(); }, error ? 7000 : 3500);
  };

  function push(doc: XsdDocument, message: string, sel?: string) {
    history = history.slice(0, pos + 1);
    const nextSel = sel ?? selected;
    selected = doc.byId.has(nextSel) ? nextSel : 'r';
    history.push({ doc, selected, message });
    pos = history.length - 1;
    issues = validate(doc);
  }

  function run(fn: (d: XsdDocument) => OpResult) {
    if (readOnly()) return say(readOnlyReason!, true);
    try {
      const r = fn(cur());
      if (r.doc !== cur()) {
        push(r.doc, r.message, r.newId);
        say([r.message, ...r.warnings].join(' — '));
      }
    } catch (e) {
      if (e instanceof XsdError || e instanceof XmlSyntaxError) say(e.message, true);
      else throw e;
    }
    render();
  }

  const undo = () => { if (pos > 0) { pos--; selected = history[pos].selected; issues = validate(cur()); render(); } };
  const redo = () => { if (pos < history.length - 1) { pos++; selected = history[pos].selected; issues = validate(cur()); render(); } };
  const revert = () => {
    if (dirty() && !confirm('Discard all unsaved changes?')) return;
    history = [{ doc: baseline, selected: 'r', message: 'Opened' }]; pos = 0; selected = 'r'; issues = validate(baseline); render();
  };
  const close = () => {
    if (dirty() && !confirm('You have unsaved changes. Close without saving?')) return;
    destroy(); opts.onClose();
  };

  async function save() {
    if (!opts.onSave || readOnly() || saving) return;
    issues = validate(cur());
    if (hasErrors(issues)) { tab = 'problems'; say('Fix the errors in the Problems tab before saving.', true); return render(); }
    saving = true; render();
    try {
      await opts.onSave(cur().source);
      baseline = cur();
      savedOnce = true;
      say('Saved.');
    } catch (e) {
      say(`Save failed: ${(e as Error).message}`, true);
    }
    saving = false; render();
  }

  // ---- tree helpers
  const flat = new Map<string, TreeNode>();
  function indexTree(n: TreeNode) { if (!flat.has(n.id)) flat.set(n.id, n); n.children.forEach(indexTree); }

  const matches = (n: TreeNode) => {
    const q = query.toLowerCase();
    return !q || [n.name, n.ref, n.type].some(s => s?.toLowerCase().includes(q));
  };
  const visible = (n: TreeNode): boolean => matches(n) || n.children.some(visible);

  const isExpanded = (key: string, n: TreeNode) =>
    query ? true : expanded.get(key) ?? !n.children[0]?.viaRef;

  const issueNodes = () => new Set(issues.filter(i => i.level === 'error' && i.nodeId).map(i => i.nodeId!));

  function rows(n: TreeNode, level: number, key: string, out: HTMLElement[], bad: Set<string>, keys: Array<{ key: string; n: TreeNode }>) {
    if (query && !visible(n)) return;
    const k = `${key}/${n.id}`;
    keys.push({ key: k, n });
    const open = isExpanded(k, n);
    const label = n.name ?? n.ref ?? (n.kind === 'sequence' || n.kind === 'choice' || n.kind === 'all' ? `<${n.kind}>` : `<${n.kind}>`);
    const row = h('div', {
      class: `row${n.viaRef ? ' via' : ''}${bad.has(n.id) ? ' bad' : ''}`,
      role: 'treeitem', 'aria-level': String(level + 1), 'aria-selected': String(n.id === selected),
      'aria-expanded': n.children.length ? String(open) : null, 'data-key': k,
      style: `padding-left:${6 + level * 18}px`,
      tabIndex: n.id === selected ? 0 : -1,
      onClick: () => { selected = n.id; render(); },
    },
      h('span', { class: 'twisty', onClick: (e: Event) => { e.stopPropagation(); if (n.children.length) { expanded.set(k, !open); render(); } } },
        n.children.length ? (open ? '▾' : '▸') : ''),
      h('span', { class: 'kind', title: n.kind }, KIND_LABEL[n.kind] ?? '?'),
      h('span', { class: `nm${n.ref && !n.name ? ' ref' : ''}` }, label),
      n.type && h('span', { class: 'ty' }, n.kind === 'complexContent' || n.kind === 'simpleContent' ? `base ${n.type}` : `: ${n.type}`),
      n.kind === 'attribute' && n.use === 'required' && h('span', { class: 'occ' }, '[required]'),
      occLabel(n) && h('span', { class: 'occ' }, occLabel(n)),
      n.readOnlyReason && h('span', { class: 'lock', title: n.readOnlyReason }, '🔒 read-only'),
    );
    out.push(row);
    if (open) n.children.forEach(c => rows(c, level + 1, k, out, bad, keys));
  }

  // ---- properties
  function typeOptions(doc: XsdDocument): HTMLElement {
    const dl = h('datalist', { id: 'types' });
    for (const group of Object.values(BUILTIN_TYPE_GROUPS)) for (const t of group) dl.append(h('option', { value: doc.builtinQName(t) }));
    const prefixes = [...doc.root.scope.entries()].filter(([, uri]) => uri === doc.targetNs && doc.targetNs !== '');
    const tp = prefixes[0]?.[0];
    for (const c of doc.root.children) {
      if (doc.isXsd(c) && (c.local === 'complexType' || c.local === 'simpleType')) {
        const nm = doc.attr(c, 'name');
        if (nm) dl.append(h('option', { value: tp ? `${tp}:${nm}` : nm }));
      }
    }
    return dl;
  }

  function sideContent(doc: XsdDocument): HTMLElement {
    const n = flat.get(selected);
    if (!n) return h('div', { class: 'empty' }, 'Select a node to see its properties.');
    const dis = readOnly();
    const el = doc.get(n.id);
    const box = h('div', { class: 'side' });
    box.append(h('h2', null, `${n.name ?? n.ref ?? n.kind} `, h('span', { class: 'ty' }, `(${n.kind})`)));

    if (savedOnce && opts.afterSave) {
      box.append(h('div', { class: 'note warn' }, opts.afterSave.message,
        opts.afterSave.action && h('div', { style: 'margin-top:6px' },
          h('button', { onClick: opts.afterSave.action }, opts.afterSave.actionLabel ?? 'Reload page'))));
    }
    if (readOnly()) box.append(h('div', { class: 'note warn' }, readOnlyReason!));
    else if (opts.notice) box.append(h('div', { class: 'note' }, opts.notice));
    if (n.readOnlyReason) box.append(h('div', { class: 'note' }, n.readOnlyReason));

    if (n.viaRef) {
      let g: typeof el | null = el;
      while (g && g.parent !== doc.root) g = g.parent;
      const uses = g ? doc.findReferences(g.id).length : 0;
      box.append(h('div', { class: 'note warn' },
        `Shown from type "${g ? doc.nameOf(g) : '?'}". Changes here edit the type and affect ${uses} use${uses === 1 ? '' : 's'}.`));
    }

    const nameIn = h('input', { type: 'text', id: 'f-name', value: n.name ?? '', disabled: dis || !n.caps.rename, spellcheck: false,
      onChange: (e: Event) => {
        const val = (e.target as HTMLInputElement).value;
        const pv = cur().renamePreview(n.id);
        if (pv.isGlobal && pv.references > 0 &&
          !confirm(`Renaming "${n.name}" updates ${pv.references} reference${pv.references === 1 ? '' : 's'} in this file.\nReferences in other schemas, mappings or flow steps are NOT updated.\n\nContinue?`)) { render(); return; }
        run(d => d.rename(n.id, val));
      } });
    box.append(h('div', { class: 'field' }, h('label', { for: 'f-name' }, 'Name'), nameIn));

    if (n.kind === 'element' || n.kind === 'attribute') {
      const tIn = h('input', { type: 'text', id: 'f-type', value: n.type ?? '', list: 'types', disabled: dis || !n.caps.type, spellcheck: false,
        placeholder: n.anonymousType ? `(inline ${n.anonymousType} type)` : '',
        onChange: (e: Event) => run(d => d.setType(n.id, (e.target as HTMLInputElement).value)) });
      box.append(h('div', { class: 'field' }, h('label', { for: 'f-type' }, 'Type'), tIn, typeOptions(doc)));
      if (n.hasDefault && n.caps.type) box.append(h('div', { class: 'note' }, 'This node has a default or fixed value. Check it still fits after a type change.'));
      if (n.typeTargetId) {
        box.append(h('div', null, h('button', { onClick: () => { selected = n.typeTargetId!; render(); } }, 'Go to type definition')));
      }
    }

    if (n.kind === 'element' || n.kind === 'sequence' || n.kind === 'choice') {
      const mn = h('input', { type: 'text', id: 'f-min', value: n.min ?? '1', disabled: dis || !n.caps.occurs, 'aria-label': 'Minimum occurrences' });
      const mx = h('input', { type: 'text', id: 'f-max', value: n.max ?? '1', disabled: dis || !n.caps.occurs, 'aria-label': 'Maximum occurrences' });
      const apply = () => run(d => d.setOccurs(n.id, mn.value, mx.value));
      mn.addEventListener('change', apply); mx.addEventListener('change', apply);
      const preset = h('select', { disabled: dis || !n.caps.occurs, 'aria-label': 'Occurrence preset',
        onChange: (e: Event) => { const v = (e.target as HTMLSelectElement).value; if (v) { const [a, b] = v.split('|'); run(d => d.setOccurs(n.id, a, b)); } } },
        h('option', { value: '' }, 'Preset…'),
        h('option', { value: '1|1' }, '1..1  required'), h('option', { value: '0|1' }, '0..1  optional'),
        h('option', { value: '1|unbounded' }, '1..*  at least one'), h('option', { value: '0|unbounded' }, '0..*  any number'));
      box.append(h('div', { class: 'field' }, h('label', { for: 'f-min' }, 'Occurrence (min .. max, "unbounded" for no limit)'),
        h('div', { class: 'pair' }, mn, '..', mx, preset)));
      if (!n.caps.occurs) box.append(h('div', { class: 'note' }, n.isGlobal ? 'Global elements have no occurrence.' : 'Occurrence cannot be changed here.'));
    }

    if (n.kind === 'attribute') {
      const useSel = h('select', { id: 'f-use', disabled: dis || !n.caps.remove, onChange: (e: Event) => run(d => d.setUse(n.id, (e.target as HTMLSelectElement).value as any)) },
        ...['optional', 'required', 'prohibited'].map(u => h('option', { value: u, selected: u === n.use }, u)));
      box.append(h('div', { class: 'field' }, h('label', { for: 'f-use' }, 'Use'), useSel));
    }

    if (n.isGlobal && n.kind !== 'schema') {
      const refs = doc.findReferences(n.id);
      if (refs.length) box.append(h('div', { class: 'note' }, `Used ${refs.length} time${refs.length === 1 ? '' : 's'} in this file (line${refs.length === 1 ? '' : 's'} ${refs.slice(0, 6).map(r => r.line).join(', ')}${refs.length > 6 ? '…' : ''}).`));
    }

    // structure actions
    const parent = el.parent;
    const idx = parent ? parent.children.indexOf(el) : -1;
    const acts = h('div', { class: 'actions' },
      h('button', { disabled: dis || !n.caps.addChild, onClick: () => run(d => d.addElement(n.id)) }, n.kind === 'schema' ? 'Add global element' : 'Add child element'),
      h('button', { disabled: dis || !(parent && n.kind === 'element' && n.caps.remove), onClick: () => run(d => d.addElement(parent!.id, idx + 1)) }, 'Add sibling'),
      h('button', { disabled: dis || !n.caps.addAttribute, onClick: () => run(d => d.addAttribute(n.id)) }, 'Add attribute'),
      h('button', { disabled: dis || !n.caps.duplicate, onClick: () => run(d => d.duplicateNode(n.id)) }, 'Duplicate'),
      h('button', { disabled: dis || !n.caps.move, onClick: () => run(d => d.moveNode(n.id, -1)) }, 'Move up'),
      h('button', { disabled: dis || !n.caps.move, onClick: () => run(d => d.moveNode(n.id, 1)) }, 'Move down'),
      h('button', { class: 'danger', disabled: dis || !n.caps.remove, onClick: () => removeSelected() }, 'Remove'),
    );
    box.append(acts);
    return box;
  }

  function removeSelected() {
    const n = flat.get(selected);
    if (!n || !n.caps.remove || readOnly()) return;
    if (!confirm(`Remove "${n.name ?? n.ref ?? n.kind}" and everything inside it?`)) return;
    const parentId = cur().get(n.id).parent?.id;
    run(d => d.removeNode(n.id));
    if (!cur().byId.has(selected) && parentId) selected = parentId;
  }

  // ---- bottom panes
  function bottomPane(doc: XsdDocument): HTMLElement {
    if (tab === 'problems') {
      if (!issues.length) return h('div', { class: 'pane' }, h('span', { class: 'ok' }, 'No problems found.'),
        h('div', { class: 'note' }, 'This is a structural check, not a full XSD validation.'));
      return h('div', { class: 'pane' }, ...issues.map(i =>
        h('div', { class: `issue ${i.level}`, onClick: () => { if (i.nodeId && doc.byId.has(i.nodeId)) { selected = i.nodeId; render(); } } },
          h('span', { class: 'lv' }, i.level), h('span', null, `${i.line ? `Line ${i.line}: ` : ''}${i.message}`))));
    }
    if (tab === 'xml') {
      const n = selected && doc.byId.has(selected) ? doc.sourceOf(selected) : null;
      return h('div', { class: 'pane' }, h('pre', null, n ? n.text : doc.source));
    }
    if (tab === 'changes') {
      const items = history.slice(1, pos + 1).map(s => s.message);
      return h('div', { class: 'pane' }, items.length ? h('ol', null, ...items.map(m => h('li', null, m))) : h('span', { class: 'ty' }, 'No changes yet.'));
    }
    // raw XML escape hatch (11.5)
    const ta = h('textarea', { spellcheck: false, readOnly: readOnly(), 'aria-label': 'Schema XML' });
    ta.value = doc.source;
    return h('div', { class: 'pane' }, ta,
      h('div', { class: 'actions', style: 'margin-top:6px' },
        h('button', { disabled: readOnly(), onClick: () => {
          try {
            const next = XsdDocument.fromText(ta.value);
            if (next.source !== doc.source) { push(next, 'Edited XML directly'); say('XML applied.'); }
          } catch (e) { say((e as Error).message, true); }
          render();
        } }, 'Apply XML'),
        h('span', { class: 'ty' }, 'For constructs the visual editor shows as read-only.')));
  }

  // ---- render
  const win = h('div', { class: 'win' });
  scrim.append(win);

  function render() {
    const doc = cur();
    flat.clear();
    const root = doc.tree();
    indexTree(root);
    if (!flat.has(selected)) selected = 'r';

    const active = (scrim.getRootNode() as ShadowRoot | Document).activeElement as HTMLElement | null;
    const focusKey = active?.closest?.('.tree') ? active.getAttribute('data-key') : null;
    const treeScroll = win.querySelector('.tree')?.scrollTop ?? 0;

    const treeRows: HTMLElement[] = [];
    const keys: Array<{ key: string; n: TreeNode }> = [];
    rows(root, 0, '', treeRows, issueNodes(), keys);

    const errCount = issues.filter(i => i.level === 'error').length;
    const warnCount = issues.length - errCount;

    const toolbar = h('div', { class: 'bar' },
      h('h1', { title: opts.title }, opts.title),
      dirty() ? h('span', { class: 'badge dirty' }, 'Unsaved changes') : h('span', { class: 'badge' }, readOnly() ? 'Read-only' : 'Saved'),
      h('span', { class: 'grow' }),
      h('input', { type: 'search', placeholder: 'Filter by name or type', 'aria-label': 'Filter nodes', value: query,
        onInput: (e: Event) => { query = (e.target as HTMLInputElement).value; render(); const i = win.querySelector('input[type=search]') as HTMLInputElement; i.focus(); i.setSelectionRange(query.length, query.length); } }),
      h('button', { disabled: pos === 0, onClick: undo, title: 'Undo (Ctrl+Z)' }, 'Undo'),
      h('button', { disabled: pos >= history.length - 1, onClick: redo, title: 'Redo (Ctrl+Y)' }, 'Redo'),
      h('button', { disabled: !dirty(), onClick: revert }, 'Revert all'),
      h('button', { onClick: () => { issues = validate(cur()); tab = 'problems'; render(); } }, `Validate${issues.length ? ` (${errCount} errors, ${warnCount} warnings)` : ''}`),
      opts.onSave && h('button', { class: 'primary', disabled: readOnly() || !dirty() || saving || errCount > 0, onClick: save, title: errCount ? 'Fix errors before saving' : 'Save (Ctrl+S)' }, saving ? 'Saving…' : 'Save'),
      h('button', { onClick: close }, 'Close'),
    );

    const tree = h('div', { class: 'tree', role: 'tree', 'aria-label': 'Schema structure', tabIndex: -1,
      onKeydown: (e: KeyboardEvent) => treeKey(e, keys) }, ...treeRows);
    if (!treeRows.length) tree.append(h('div', { class: 'empty' }, 'Nothing matches this filter.'));

    const tabBtn = (id: typeof tab, label: string) =>
      h('button', { class: 'tab', role: 'tab', 'aria-selected': String(tab === id), onClick: () => { tab = id; render(); } }, label);

    win.replaceChildren(
      toolbar,
      h('div', { class: 'main' }, tree, sideContent(doc)),
      h('div', { class: 'bottom' },
        h('div', { class: 'tabs', role: 'tablist' },
          tabBtn('problems', `Problems${issues.length ? ` (${issues.length})` : ''}`), tabBtn('xml', 'XML'),
          tabBtn('changes', `Changes${pos ? ` (${pos})` : ''}`), tabBtn('raw', 'Edit XML')),
        bottomPane(doc)),
      ...(toast ? [h('div', { class: `toast${toast.error ? ' error' : ''}`, role: 'status' }, toast.text)] : []),
    );

    const t = win.querySelector('.tree') as HTMLElement | null;
    if (t) t.scrollTop = treeScroll;
    if (focusKey) (win.querySelector(`[data-key="${CSS.escape(focusKey)}"]`) as HTMLElement | null)?.focus();
  }

  function treeKey(e: KeyboardEvent, keys: Array<{ key: string; n: TreeNode }>) {
    const i = keys.findIndex(k => k.n.id === selected);
    const n = flat.get(selected);
    const go = (j: number) => { if (keys[j]) { selected = keys[j].n.id; render(); (win.querySelector(`[data-key="${CSS.escape(keys[j].key)}"]`) as HTMLElement | null)?.focus(); } };
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); go(Math.min(keys.length - 1, i + 1)); break;
      case 'ArrowUp': e.preventDefault(); go(Math.max(0, i - 1)); break;
      case 'ArrowRight': if (n?.children.length) { expanded.set(keys[i].key, true); render(); } break;
      case 'ArrowLeft': if (n?.children.length) { expanded.set(keys[i].key, false); render(); } break;
      case 'Delete': e.preventDefault(); removeSelected(); break;
      case 'F2': e.preventDefault(); (win.querySelector('#f-name') as HTMLInputElement | null)?.focus(); break;
    }
  }

  scrim.addEventListener('keydown', e => {
    const k = e as KeyboardEvent;
    const t = k.target as HTMLElement;
    const typing = t.tagName === 'TEXTAREA' || (t.tagName === 'INPUT' && (t as HTMLInputElement).type === 'text');
    if (k.key === 'Escape') { close(); return; }
    if ((k.ctrlKey || k.metaKey) && k.key.toLowerCase() === 's') { k.preventDefault(); void save(); }
    else if ((k.ctrlKey || k.metaKey) && !typing && k.key.toLowerCase() === 'z') { k.preventDefault(); k.shiftKey ? redo() : undo(); }
    else if ((k.ctrlKey || k.metaKey) && !typing && k.key.toLowerCase() === 'y') { k.preventDefault(); redo(); }
  });
  // Keep host-page shortcuts from firing while the editor is open.
  for (const type of ['keydown', 'keyup', 'keypress'] as const) scrim.addEventListener(type, e => e.stopPropagation());

  render();
  return { destroy };
}
