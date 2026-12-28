import fs from 'node:fs';
import { preview } from '../viewer/template.mjs';
import { pathToFileURL } from 'node:url';

export const previews = {
  'trace.json': 'preview.html',
  'trace-ArrayDemo.json': 'preview-array.html',
  'trace-SizeDemo.json': 'preview-size.html',
  'trace-SizeDemo-nooops.json': 'preview-size-nooops.html',
  'trace-RecursionDemo.json': 'preview-recursion.html',
  'trace-TraverseDemo.json': 'preview-traverse.html',
  'trace-py-traverse.json': 'preview-py-traverse.html',
  'trace-py-recursion.json': 'preview-py-recursion.html',
  'trace-py-reference.json': 'preview-py-reference.html',
  'trace-py-closure.json': 'preview-py-closure.html',
  'trace-py-class.json': 'preview-py-class.html',
  'trace-c-traverse.json': 'preview-c-traverse.html',
  'trace-c-reference.json': 'preview-c-reference.html',
  'trace-js-traverse.json': 'preview-js-traverse.html',
  'trace-js-reference.json': 'preview-js-reference.html',
};

// Compare the player's JS and CSS too. Use the checked-in trace so that
// regenerated timestamps and runtime object IDs cannot introduce noise.
export function checkPreview(filename, trace, html) {
  if (html.replace(/\r\n?/g,'\n') !== preview(trace)) {
    throw new Error(filename+' is stale. Rebuild with node scripts/previews.mjs');
  }
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const out = new URL('../out/',import.meta.url);
  for (const [source,target] of Object.entries(previews)) {
    const trace = JSON.parse(fs.readFileSync(new URL(source,out),'utf8'));
    fs.writeFileSync(new URL(target,out),preview(trace));
  }
  console.log('Rebuilt',Object.keys(previews).length,'standalone previews');
}
