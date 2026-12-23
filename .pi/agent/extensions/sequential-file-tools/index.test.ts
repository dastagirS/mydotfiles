import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const packageRoot = process.env.PI_PACKAGE_ROOT ?? join(homedir(), '.local/lib/node_modules/@earendil-works/pi-coding-agent');
const dependencyPath = relative => [join(packageRoot, 'node_modules', relative), join(packageRoot, '../../', relative)].find(existsSync);
const jitiPath = dependencyPath('jiti/lib/jiti.mjs');
assert.ok(jitiPath, 'Pi jiti dependency is unavailable');
const { createJiti } = await import(pathToFileURL(jitiPath).href);
const jiti = createJiti(import.meta.url, { alias: {
  '@earendil-works/pi-coding-agent': join(packageRoot, 'dist/index.js'),
  typebox: dependencyPath('typebox/build/index.mjs'),
} });
const { default: extension } = await jiti.import(new URL('./index.ts', import.meta.url).pathname);
const piModule = await import(pathToFileURL(join(packageRoot, 'dist/index.js')).href);

function registered() {
  const tools = new Map();
  extension({ registerTool: tool => tools.set(tool.name, tool), on() {}, registerCommand() {} });
  return tools;
}

test('overrides built-in read, edit, and write with sequential execution and original behavior', async () => {
  const tools = registered();
  assert.deepEqual([...tools.keys()].sort(), ['edit', 'read', 'write']);
  const builtins = {
    read: piModule.createReadToolDefinition(process.cwd()),
    edit: piModule.createEditToolDefinition(process.cwd()),
    write: piModule.createWriteToolDefinition(process.cwd()),
  };
  for (const [name, tool] of tools) {
    assert.equal(tool.name, name);
    assert.equal(tool.executionMode, 'sequential');
    assert.equal(tool.description, builtins[name].description);
    assert.equal(tool.parameters, builtins[name].parameters);
    assert.equal(tool.promptSnippet, builtins[name].promptSnippet);
    assert.deepEqual(tool.promptGuidelines, builtins[name].promptGuidelines);
    assert.equal(tool.renderCall, builtins[name].renderCall);
    assert.equal(tool.renderResult, builtins[name].renderResult);
    assert.equal(typeof tool.execute, 'function');
  }
  const directory = await mkdtemp(join(tmpdir(), 'pi-sequential-tools-'));
  try {
    const context = { cwd: directory };
    await tools.get('write').execute('write-one', { path: 'sample.txt', content: 'first line\nsecond line\n' }, undefined, undefined, context);
    const before = await tools.get('read').execute('read-one', { path: 'sample.txt' }, undefined, undefined, context);
    assert.match(before.content[0].text, /first line/);
    const edited = await tools.get('edit').execute('edit-one', { path: 'sample.txt', edits: [{ oldText: 'second line', newText: 'changed line' }] }, undefined, undefined, context);
    assert.match(edited.content[0].text, /Successfully replaced 1 block/);
    assert.equal(await readFile(join(directory, 'sample.txt'), 'utf8'), 'first line\nchanged line\n');
  } finally { await rm(directory, { recursive: true, force: true }); }
});
