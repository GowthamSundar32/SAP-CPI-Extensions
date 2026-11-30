import { mountEditor } from '../src/ui/editor';
import { LocalFileAdapter } from '../src/extension/adapter';
import { ORDER_XSD } from '../tests/fixtures';

const adapter = new LocalFileAdapter();
const shadow = document.getElementById('mount')!.attachShadow({ mode: 'open' });

async function open(name: string, text: string) {
  adapter.setText(name, text);
  mountEditor(shadow, {
    title: name, text,
    onSave: t => adapter.save({ id: name, label: name }, t).then(() => undefined),
    onClose: () => undefined,
  });
}
document.getElementById('sample')!.addEventListener('click', () => void open('order.xsd', ORDER_XSD));
document.getElementById('file')!.addEventListener('click', async () => {
  const ref = await adapter.pick();
  if (ref) void open(ref.label, (await adapter.load(ref)).text);
});
