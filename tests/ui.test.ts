// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mountEditor } from '../src/ui/editor';
import { ORDER_XSD } from './fixtures';

const q = <T extends Element>(root: ParentNode, sel: string) => root.querySelector(sel) as T;
const qa = (root: ParentNode, sel: string) => [...root.querySelectorAll(sel)] as HTMLElement[];
const rowByName = (root: ParentNode, name: string) =>
  qa(root, '.row').find(r => r.querySelector('.nm')?.textContent === name)!;
const btn = (root: ParentNode, label: string) => qa(root, 'button').find(b => b.textContent === label)! as HTMLButtonElement;

function setup(over: Partial<Parameters<typeof mountEditor>[1]> = {}) {
  const host = document.createElement('div');
  document.body.append(host);
  const shadow = host.attachShadow({ mode: 'open' });
  const onSave = vi.fn(async (_t: string) => {});
  const onClose = vi.fn();
  const ed = mountEditor(shadow, { title: 'order.xsd', text: ORDER_XSD, onSave, onClose, ...over });
  return { shadow, onSave, onClose, ed };
}

beforeEach(() => { document.body.innerHTML = ''; vi.stubGlobal('confirm', () => true); });

describe('editor UI', () => {
  it('renders the schema tree with occurrence labels', () => {
    const { shadow } = setup();
    expect(rowByName(shadow, 'Order')).toBeTruthy();
    expect(rowByName(shadow, 'CustomerType')).toBeTruthy();
    const customer = qa(shadow, '.row').find(r => r.textContent!.includes('Customer') && r.textContent!.includes('[0..1]'));
    expect(customer).toBeTruthy();
  });

  it('renames through the properties form, then saves the patched text', async () => {
    const { shadow, onSave } = setup();
    rowByName(shadow, 'Email').click();
    const name = q<HTMLInputElement>(shadow, '#f-name');
    expect(name.value).toBe('Email');
    name.value = 'EmailAddress';
    name.dispatchEvent(new Event('change'));
    expect(q(shadow, '.badge.dirty')).toBeTruthy();
    btn(shadow, 'Save').click();
    await vi.waitFor(() => expect(onSave).toHaveBeenCalled());
    const saved = onSave.mock.calls[0][0] as string;
    expect(saved).toBe(ORDER_XSD.replace('name="Email"', 'name="EmailAddress"'));
  });

  it('changes occurrence via preset and shows it in the tree', () => {
    const { shadow } = setup();
    rowByName(shadow, 'Email').click();
    const preset = q<HTMLSelectElement>(shadow, 'select[aria-label="Occurrence preset"]');
    preset.value = '1|unbounded';
    preset.dispatchEvent(new Event('change'));
    expect(rowByName(shadow, 'Email').textContent).toContain('[1..*]');
  });

  it('undo and redo move through history; revert restores the original', () => {
    const { shadow } = setup();
    rowByName(shadow, 'Email').click();
    const n = q<HTMLInputElement>(shadow, '#f-name'); n.value = 'Mail'; n.dispatchEvent(new Event('change'));
    expect(rowByName(shadow, 'Mail')).toBeTruthy();
    btn(shadow, 'Undo').click();
    expect(rowByName(shadow, 'Email')).toBeTruthy();
    btn(shadow, 'Redo').click();
    expect(rowByName(shadow, 'Mail')).toBeTruthy();
    btn(shadow, 'Revert all').click();
    expect(rowByName(shadow, 'Email')).toBeTruthy();
    expect(q(shadow, '.badge.dirty')).toBeNull();
  });

  it('adds and removes a node', () => {
    const { shadow } = setup();
    rowByName(shadow, 'Email').click();
    btn(shadow, 'Add sibling').click();
    expect(rowByName(shadow, 'NewElement')).toBeTruthy();
    // new node is selected
    expect(q<HTMLInputElement>(shadow, '#f-name').value).toBe('NewElement');
    btn(shadow, 'Remove').click();
    expect(qa(shadow, '.row').some(r => r.querySelector('.nm')?.textContent === 'NewElement')).toBe(false);
  });

  it('after a save, keeps a visible reminder with a reload button', async () => {
    const action = vi.fn();
    const { shadow, onSave } = setup({ afterSave: { message: 'Reload before using SAP\'s editor.', action } });
    rowByName(shadow, 'Email').click();
    expect(shadow.textContent).not.toContain('Reload before using');
    const n = q<HTMLInputElement>(shadow, '#f-name'); n.value = 'Mail'; n.dispatchEvent(new Event('change'));
    btn(shadow, 'Save').click();
    await vi.waitFor(() => expect(onSave).toHaveBeenCalled());
    await vi.waitFor(() => expect(shadow.textContent).toContain('Reload before using'));
    btn(shadow, 'Reload page').click();
    expect(action).toHaveBeenCalled();
  });

  it('shows a refusal message instead of changing anything', () => {
    const { shadow } = setup();
    rowByName(shadow, 'Email').click();
    const n = q<HTMLInputElement>(shadow, '#f-name'); n.value = 'Name'; n.dispatchEvent(new Event('change'));
    expect(q(shadow, '.toast.error')!.textContent).toMatch(/already exists/);
    expect(q(shadow, '.badge.dirty')).toBeNull();
  });

  it('asks before a global rename and keeps the schema valid', () => {
    const confirmSpy = vi.fn(() => true); vi.stubGlobal('confirm', confirmSpy);
    const { shadow } = setup();
    rowByName(shadow, 'CustomerType').click();
    const n = q<HTMLInputElement>(shadow, '#f-name'); n.value = 'Party'; n.dispatchEvent(new Event('change'));
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('2 references'));
    expect(q(shadow, '[role=tabpanel], .pane')!.textContent).toMatch(/No problems/);
  });

  it('cancelling the global-rename confirmation changes nothing', () => {
    vi.stubGlobal('confirm', () => false);
    const { shadow } = setup();
    rowByName(shadow, 'CustomerType').click();
    const n = q<HTMLInputElement>(shadow, '#f-name'); n.value = 'Party'; n.dispatchEvent(new Event('change'));
    expect(q(shadow, '.badge.dirty')).toBeNull();
  });

  it('opens read-only and blocks edits when the resource is not editable', () => {
    const { shadow } = setup({ readOnlyReason: 'Artifact is not in edit mode.' });
    expect(shadow.textContent).toContain('Artifact is not in edit mode.');
    rowByName(shadow, 'Email').click();
    expect(q<HTMLInputElement>(shadow, '#f-name').disabled).toBe(true);
    expect(btn(shadow, 'Save').disabled).toBe(true);
  });

  it('refuses to open malformed XML and says why', () => {
    const { shadow } = setup({ text: '<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"><xs:element></xs:schema>' });
    expect(shadow.textContent).toContain('cannot be opened');
    expect(shadow.textContent).toMatch(/line 1/);
  });

  it('applies direct XML edits from the escape hatch', () => {
    const { shadow } = setup();
    btn(shadow, 'Edit XML').click();
    const ta = q<HTMLTextAreaElement>(shadow, 'textarea');
    ta.value = ORDER_XSD.replace('Sku', 'SKU');
    btn(shadow, 'Apply XML').click();
    expect(rowByName(shadow, 'SKU')).toBeTruthy();
    ta.value = '<broken';
  });

  it('filters the tree', () => {
    const { shadow } = setup();
    const f = q<HTMLInputElement>(shadow, 'input[type=search]');
    f.value = 'sku'; f.dispatchEvent(new Event('input'));
    const names = qa(shadow, '.row .nm').map(n => n.textContent);
    expect(names).toContain('Sku');
    expect(names).not.toContain('Ack');
  });
});
