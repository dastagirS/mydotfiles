import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { capRows, slicePage, toJsonValue, toJsonObject } from '../values.ts';
import { writeExport } from '../export.ts';

const signal = new AbortController().signal;

test('serializes database values without cycles or padding', () => {
  assert.equal(toJsonValue(10n), '10');
  assert.equal(toJsonValue(Buffer.from('hi')), 'aGk=');
  assert.equal(toJsonValue(new Date('2020-01-01T00:00:00Z')), '2020-01-01T00:00:00.000Z');
  assert.deepEqual(toJsonObject({ a: 1, b: null, c: undefined }), { a: 1, b: null, c: null });
});

test('slices unpaged results and reports truncation', () => {
  assert.deepEqual(slicePage([1, 2, 3, 4, 5], 2, 2), { rows: [3, 4], truncated: true });
  assert.deepEqual(slicePage([1, 2], 1, 2), { rows: [1, 2], truncated: false });
});

test('caps rows by page size and byte budget', () => {
  const rows = Array.from({ length: 5 }, (_value, index) => ({ id: index, name: 'x'.repeat(1000) }));
  const capped = capRows(['id', 'name'], rows, 3);
  assert.equal(capped.rows.length <= 3, true);
  assert.equal(capped.truncated, true);
  assert.equal(capped.bytes <= 256 * 1024, true);
});

test('writes private CSV and JSON exports atomically', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-db-export-'));
  try {
    const csv = join(root, 'rows.csv');
    const rows = [{ id: 1, name: 'a,b' }, { id: 2, name: 'line\nbreak' }];
    const csvBytes = await writeExport(csv, 'csv', ['id', 'name'], rows, false, signal);
    assert.equal(csvBytes > 0, true);
    assert.equal(await readFile(csv, 'utf8'), '"id","name"\r\n1,"a,b"\r\n2,"line\nbreak"\r\n');
    assert.equal((await stat(csv)).mode & 0o777, 0o600);
    await assert.rejects(() => writeExport(csv, 'csv', ['id'], rows, false, signal), /already exists/);

    const json = join(root, 'rows.json');
    await writeExport(json, 'json', ['id'], [{ id: 1 }], false, signal);
    assert.deepEqual(JSON.parse(await readFile(json, 'utf8')), [{ id: 1 }]);

    const target = join(root, 'target.txt');
    const link = join(root, 'link.txt');
    await writeFile(target, 'keep');
    await symlink(target, link);
    await assert.rejects(() => writeExport(link, 'json', ['id'], [{ id: 1 }], true, signal), /symbolic link/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
