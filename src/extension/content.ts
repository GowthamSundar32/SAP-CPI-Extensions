import { Adapter, SapIntegrationSuiteAdapter, LocalFileAdapter, ConflictError, NotEditableError, ResourceRef } from './adapter';
import { mountEditor } from '../ui/editor';
import { STYLES } from '../ui/styles';

/**
 * Content script: injects the entry point into the Integration Suite UI and opens the editor.
 * Everything is mounted inside one shadow root so the host page's CSS cannot affect us and
 * ours cannot affect the host (spec 11.3). If anything here throws, the host page keeps working.
 */

const HOST_ID = 'xsd-schema-editor-host';
const sap: Adapter = new SapIntegrationSuiteAdapter();
const local = new LocalFileAdapter();

let shadow: ShadowRoot | null = null;
let editorOpen = false;

function getShadow(): ShadowRoot {
  if (shadow) return shadow;
  let host = document.getElementById(HOST_ID);
  if (!host) {
    host = document.createElement('div');
    host.id = HOST_ID;
    document.documentElement.append(host);
  }
  shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
  return shadow;
}

async function openEditor(adapter: Adapter, ref: ResourceRef) {
  if (editorOpen) return;
  const root = getShadow();
  try {
    const res = await adapter.load(ref);
    editorOpen = true;
    mountEditor(root, {
      title: ref.label,
      text: res.text,
      readOnlyReason: res.readOnlyReason,
      notice: adapter === sap
        ? 'Saving writes to the integration flow immediately.'
        : undefined,
      afterSave: adapter === sap ? {
        message: 'Saved to Integration Suite. Close this window and click OK in SAP\'s editor to return to the flow, as usual. Do not type in SAP\'s own text editor first: it still shows the old text.',
        actionLabel: 'Reload page (optional)',
        action: () => { if (confirm('Reloading discards any unsaved changes to the integration flow itself. Continue?')) location.reload(); },
      } : undefined,
      onSave: async text => {
        try {
          const out = await adapter.save(ref, text, res.version);
          res.version = out.version;
        } catch (e) {
          if (e instanceof ConflictError) {
            throw new Error('The resource changed on the server after you opened it. Nothing was overwritten. Copy your XML from the Edit XML tab, reload, and re-apply your changes.');
          }
          if (e instanceof NotEditableError) throw e;
          throw e;
        }
      },
      onClose: () => { editorOpen = false; refreshEntryPoint(); },
    });
    removeFab();
  } catch (e) {
    editorOpen = false;
    console.warn('[xsd-editor] could not open:', e);
    alert(`Schema editor: ${(e as Error).message}`);
  }
}

// ---- entry point (floating button) -------------------------------------------------------

function removeFab() { getShadow().querySelector('.fab')?.remove(); }

function refreshEntryPoint() {
  try {
    const root = getShadow();
    const ref = editorOpen ? null : sap.detect();
    const fab = root.querySelector('.fab');
    if (!ref) { fab?.remove(); return; }
    if (fab) return;
    if (!root.querySelector('style[data-fab]')) {
      const st = document.createElement('style');
      st.dataset.fab = '1';
      st.textContent = STYLES;
      root.append(st);
    }
    const b = document.createElement('button');
    b.className = 'fab';
    b.textContent = 'Edit schema visually';
    b.addEventListener('click', () => void openEditor(sap, ref));
    root.append(b);
  } catch (e) {
    console.warn('[xsd-editor] entry point failed:', e); // fail safe: host stays untouched
  }
}

// Only act on Integration Suite hosts. The manifest has to match all of *.hana.ondemand.com (tenant
// hostnames vary by region), so other SAP apps on that domain are ignored here.
const ACTIVE = /integrationsuite/i.test(location.hostname);

if (ACTIVE) {
  // SPA navigation: re-check on DOM changes (debounced) and history events.
  let timer: number | undefined;
  const schedule = () => { window.clearTimeout(timer); timer = window.setTimeout(refreshEntryPoint, 300); };
  new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
  window.addEventListener('popstate', schedule);
  window.addEventListener('hashchange', schedule);
  refreshEntryPoint();

  // Toolbar-button path: open a local XSD file. Only messages from this extension are accepted.
  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (sender.id !== chrome.runtime.id) return;
    if (msg?.type === 'open-local-file') {
      void local.pick().then(ref => ref && openEditor(local, ref));
    }
  });
}
