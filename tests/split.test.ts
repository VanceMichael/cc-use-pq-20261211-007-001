import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {encode, type Examination} from '../src/wire/examination.js';
import {sha256} from '../src/wire/bytes.js';
import {inspectVolume, pendingVolumes, readDesk, receiveExport} from '../src/desk/files.js';
import {VolumeLayout} from '../src/wire/source.js';
import {type ExportDeclaration} from '../src/wire/export.js';

const lot = 'SPLIT-01';
const other = 'OTHER-01';
const BATCH = 'SHIFT-SPLIT';

function readings(sample: string, round: number, moisture: number): Examination[] {
  return [
    {action: 'reading', lot: sample, round, metric: 'moisture', basisPoints: moisture},
    {action: 'reading', lot: sample, round, metric: 'foreignMatter', basisPoints: 100},
    {action: 'reading', lot: sample, round, metric: 'damaged', basisPoints: 400},
    {action: 'close', lot: sample, round},
  ];
}

const events: Examination[] = [
  {action: 'open', lot, crop: 'rice', grams: 700},
  ...readings(lot, 1, 1300),
  {action: 'open', lot: other, crop: 'wheat', grams: 600},
  ...readings(other, 1, 1200),
];

function frames(values: Examination[], start: number, meter = 30) {
  return values.map((event, index) => encode(event, meter, start + index));
}

function pieces(values: Examination[], cuts: number[]) {
  const all = Buffer.concat(frames(values, 1));
  const parts: Buffer[] = [];
  let previous = 0;
  for (const cut of [...cuts, all.length]) {
    parts.push(all.subarray(previous, cut));
    previous = cut;
  }
  return {all, parts};
}

function declaration(all: Buffer, parts: Buffer[], lots: string[] = [lot, other]): ExportDeclaration {
  let offset = 0;
  const volumes = parts.map((part, index) => {
    const entry = {number: index + 1, byteLength: part.length, contentDigest: sha256(part)};
    offset += part.length;
    return entry;
  });
  assert.equal(offset, all.length);
  return {
    batch: BATCH,
    byteLength: all.length,
    contentDigest: sha256(all),
    meters: [30],
    expectedLots: lots,
    volumes,
  };
}

async function slip(path: string, name: string, body: unknown): Promise<string> {
  await writeFile(path, JSON.stringify(body));
  return path;
}

async function workspace<T>(body: (path: string) => Promise<T>) {
  const path = await mkdtemp(join(tmpdir(), 'grain-split-'));
  try {
    return await body(path);
  } finally {
    await rm(path, {recursive: true, force: true});
  }
}

test('split volumes admit exactly the same ledger as one complete export', async () => {
  const {all, parts} = pieces(events, [17, 100, 151]);
  const declared = declaration(all, parts);

  const wholePath = await mkdtemp(join(tmpdir(), 'grain-whole-'));
  try {
    const wholeLedger = join(wholePath, 'whole.json');
    const wholeExport = join(wholePath, 'whole.bin');
    await writeFile(wholeExport, all);
    const paper = await slip(join(wholePath, 'decl.json'), '', {
      batch: declared.batch, byteLength: declared.byteLength, contentDigest: declared.contentDigest,
      meters: declared.meters, expectedLots: declared.expectedLots,
    });
    await receiveExport(wholeLedger, wholeExport, paper);

    await workspace(async path => {
      const ledger = join(path, 'split.json');
      // Out of order, with the first volume repeated before the rest arrive.
      for (const index of [2, 0, 0, 3, 1]) {
        const file = join(path, 'volume-' + (index + 1) + '.bin');
        await writeFile(file, parts[index]!);
        await receiveExport(ledger, file,
          await slip(file + '.json', '', {...declared, volume: index + 1}));
      }
      const whole = await readDesk(wholeLedger);
      const split = await readDesk(ledger);
      assert.deepEqual(split.lots(), whole.lots());
      assert.equal(split.status(lot).phase, 'qualified');
      assert.equal(split.status(other).phase, 'qualified');
      assert.deepEqual(split.receipt(lot), whole.receipt(lot));
      assert.equal(split.verify(split.receipt(lot)), 'current');
      assert.equal(await stat(join(ledger + '.volumes', BATCH)).then(() => true, () => false), false);
    });
  } finally {
    await rm(wholePath, {recursive: true, force: true});
  }
});

test('an incomplete batch stays out of queries while another shift keeps working', async () => {
  await workspace(async path => {
    const ledger = join(path, 'state.json');
    const {all, parts} = pieces(events, [60, 130]);
    const declared = declaration(all, parts);
    const first = join(path, 'v1.bin');
    await writeFile(first, parts[0]!);
    const pending = await receiveExport(ledger, first, await slip(first + '.json', '', {...declared, volume: 1}));
    assert.equal(pending.report, null);
    assert.deepEqual(pending.volume?.missing, [2, 3]);
    assert.deepEqual(pending.volume?.received, [1]);
    await assert.rejects(readDesk(ledger).then(service => service.status(lot)), {code: 'not-found'});
    await assert.rejects(readDesk(ledger).then(service => service.receipt(lot)), {code: 'not-found'});

    // A different complete shift arrives while the split waits.
    const shift = Buffer.concat(frames([
      {action: 'open', lot: 'LATE-02', crop: 'maize', grams: 900},
      {action: 'reading', lot: 'LATE-02', round: 1, metric: 'moisture', basisPoints: 1200},
    ], 1, 44));
    const shiftFile = join(path, 'shift.bin');
    await writeFile(shiftFile, shift);
    await receiveExport(ledger, shiftFile);
    const service = await readDesk(ledger);
    assert.equal(service.status('LATE-02').phase, 'collecting');
    assert.deepEqual(service.lots().map(view => view.id), ['LATE-02']);
    assert.throws(() => service.status(lot), {code: 'not-found'});
    assert.throws(() => service.receipt(lot), {code: 'not-found'});

    // Finishing the split keeps that other shift exactly as it was.
    for (const index of [1, 2]) {
      const file = join(path, 'v' + (index + 1) + '.bin');
      await writeFile(file, parts[index]!);
      await receiveExport(ledger, file, await slip(file + '.json', '', {...declared, volume: index + 1}));
    }
    const done = await readDesk(ledger);
    assert.equal(done.status('LATE-02').phase, 'collecting');
    assert.equal(done.status('LATE-02').readings[0]!.basisPoints, 1200);
    assert.equal(done.status(lot).phase, 'qualified');
  });
});

test('the same volume back again is confirmed; a different body under one number is refused', async () => {
  await workspace(async path => {
    const ledger = join(path, 'state.json');
    const {all, parts} = pieces(events, [80, 200]);
    const declared = {...declaration(all, parts), volumes: [1, 2, 3]};
    const one = join(path, 'v1.bin');
    await writeFile(one, parts[0]!);
    const paper = await slip(one + '.json', '', {...declared, volume: 1});
    const first = await receiveExport(ledger, one, paper);
    assert.equal(first.submission?.state, 'stored');
    const again = await receiveExport(ledger, one, paper);
    assert.equal(again.submission?.state, 'duplicate');
    assert.equal(again.submission?.digest, first.submission?.digest);
    assert.deepEqual(again.volume?.missing, [2, 3]);

    const tampered = Buffer.from(parts[0]!);
    tampered[0] = tampered[0]! ^ 0xff;
    const clash = join(path, 'v1-altered.bin');
    await writeFile(clash, tampered);
    const clashResult = await receiveExport(ledger, clash,
      await slip(clash + '.json', '', {...declared, volume: 1}));
    assert.equal(clashResult.submission?.state, 'conflict');
    assert.equal(clashResult.volume?.state, 'conflict');
    assert.deepEqual(clashResult.volume?.received, [1]);

    // The rest may arrive, but a conflicted batch never enters the ledger.
    for (const index of [1, 2]) {
      const file = join(path, 'v' + (index + 1) + '.bin');
      await writeFile(file, parts[index]!);
      await receiveExport(ledger, file, await slip(file + '.json', '', {...declared, volume: index + 1}));
    }
    const service = await readDesk(ledger);
    assert.throws(() => service.status(lot), {code: 'not-found'});
    assert.equal(service.summary().journalEntries, 0);
  });
});

test('a reassembly that disagrees with the printed export never lands', async () => {
  await workspace(async path => {
    const ledger = join(path, 'state.json');
    const {all, parts} = pieces(events, [90, 190]);
    const declared = declaration(all, parts);
    const files: string[] = [];
    for (const [index, part] of parts.entries()) {
      const file = join(path, 'v' + (index + 1) + '.bin');
      await writeFile(file, part);
      files.push(file);
    }
    await receiveExport(ledger, files[0]!, await slip(files[0]! + '.json', '', {...declared, volume: 1}));
    await receiveExport(ledger, files[1]!, await slip(files[1]! + '.json', '', {...declared, volume: 2}));

    // The last slip claims a different whole-export digest for the same batch.
    const forged = {...declared, contentDigest: 'b'.repeat(64)};
    await writeFile(files[2]! + '.json', JSON.stringify({...forged, volume: 3}));
    await assert.rejects(receiveExport(ledger, files[2]!, files[2]! + '.json'), {code: 'batch-conflict'});
    const service = await readDesk(ledger);
    assert.equal(service.summary().journalEntries, 0);
    assert.throws(() => service.status(lot), {code: 'not-found'});

    // A volume whose own bytes do not match its printed digest is not stored.
    const fresh = join(path, 'fresh.json');
    const bad = await slip(join(path, 'baddecl.json'), '', {
      ...declared, volumes: [...parts.map((part, index) => ({
        number: index + 1, byteLength: part.length,
        contentDigest: index ? sha256(part) : 'c'.repeat(64),
      }))],
      volume: 1,
    });
    const rejected = await receiveExport(fresh, files[0]!, bad).then(() => null, error => error);
    assert.equal(rejected?.code, 'volume-digest');
    assert.equal((await readDesk(fresh)).summary().journalEntries, 0);
  });
});

test('verified coordinates reach the volume and byte that carried each frame', async () => {
  await workspace(async path => {
    const ledger = join(path, 'state.json');
    const {all, parts} = pieces(events, [71, 173]);
    const declared = declaration(all, parts);
    for (const [index, part] of parts.entries()) {
      const file = join(path, 'v' + (index + 1) + '.bin');
      await writeFile(file, part);
      await writeFile(file + '.json', JSON.stringify({...declared, volume: index + 1}));
    }
    // Out of order delivery, so offsets cannot simply be arrival order.
    for (const name of ['v3.bin', 'v1.bin', 'v2.bin']) {
      await receiveExport(ledger, join(path, name), join(path, name + '.json'));
    }
    const service = await readDesk(ledger);
    const coordinates = service.coordinates(lot);
    assert.equal(coordinates.batches.length, 1);
    assert.equal(coordinates.batches[0]!.batch, BATCH);
    assert.deepEqual(coordinates.batches[0]!.receipt, {
      batch: BATCH, byteLength: all.length, contentDigest: sha256(all),
      volumes: parts.map((part, index) => ({
        number: index + 1, byteLength: part.length, digest: sha256(part),
      })),
    });

    const layout = new VolumeLayout(parts.map((part, index) => ({number: index + 1, byteLength: part.length})));
    const volumeStarts = parts.map((_, index) =>
      parts.slice(0, index).reduce((sum, part) => sum + part.length, 0));
    let previous = -1;
    let crossedBoundary = false;
    for (const source of coordinates.sources) {
      assert.ok(source.offset >= previous);
      previous = source.offset;
      const expected = layout.locate(source.offset, source.bytes)!;
      assert.deepEqual(source.segments, expected.segments);
      assert.equal(source.volume, expected.volume);
      assert.equal(source.volumeOffset, source.offset - volumeStarts[source.volume - 1]!);
      assert.equal(source.segments[0]!.volume, source.volume);
      if (source.segments.length > 1) crossedBoundary = true;
    }
    assert.equal(crossedBoundary, true, 'a frame must straddle the cut at byte 71');
    const opening = coordinates.sources.find(source => source.serial === 1)!;
    assert.equal(opening.lot, lot);
    assert.equal(opening.state, 'accepted');
    const viaInspect = service.inspect(['source', '30', '1']) as {sources: Array<{offset: number}>};
    assert.equal(viaInspect.sources.length, 1);
    assert.equal(viaInspect.sources[0]!.offset, opening.offset);
  });
});

test('an interrupted volume read leaves the staged set untouched', async () => {
  await workspace(async path => {
    const ledger = join(path, 'state.json');
    const {all, parts} = pieces(events, [100]);
    const declared = declaration(all, parts);
    const file = join(path, 'v1.bin');
    await writeFile(file, parts[0]!);
    await receiveExport(ledger, file, await slip(file + '.json', '', {...declared, volume: 1}));
    const kept = await readFile(join(ledger + '.volumes', BATCH, 'volume-1.json'), 'utf8');
    await assert.rejects(receiveExport(ledger, join(path, 'absent.bin'), await slip(
      join(path, 'absent.json'), '', {...declared, volume: 2})), {code: 'ENOENT'});
    assert.equal(await readFile(join(ledger + '.volumes', BATCH, 'volume-1.json'), 'utf8'), kept);
  });
});

test('a submitted volume can be identified and confirmed without admitting it', async () => {
  await workspace(async path => {
    const ledger = join(path, 'state.json');
    const {all, parts} = pieces(events, [40, 120]);
    const declared = declaration(all, parts);
    const file = join(path, 'v2.bin');
    await writeFile(file, parts[1]!);
    const receipt = await receiveExport(ledger, file, await slip(file + '.json', '', {...declared, volume: 2}));
    assert.equal(receipt.submission?.state, 'stored');

    const pending = await pendingVolumes(ledger);
    assert.deepEqual(pending.map(entry => entry.batch), [BATCH]);
    assert.deepEqual(pending[0]!.received, [2]);

    const seen = await inspectVolume(ledger, BATCH, 2);
    assert.equal(seen.state, 'waiting');
    assert.equal(seen.digest, sha256(parts[1]!));
    assert.equal(seen.byteLength, parts[1]!.length);
    assert.deepEqual(seen.missing, [1, 3]);
    assert.deepEqual(seen.volumes.map(volume => volume.number), [2]);

    // The same body delivered again is confirmed as the very same volume.
    const again = await receiveExport(ledger, file, await slip(file + '.json', '', {...declared, volume: 2}));
    assert.equal(again.submission?.state, 'duplicate');
    assert.equal(again.submission?.digest, seen.digest);
    assert.deepEqual((await inspectVolume(ledger, BATCH, 2)).received, [2]);
    await assert.rejects(inspectVolume(ledger, BATCH, 1), {code: 'volume'});
    await assert.rejects(inspectVolume(ledger, 'NO-SUCH', 1), {code: 'volume'});

    // Once committed, the receipt answers even after staging is gone.
    for (const index of [0, 2]) {
      const next = join(path, 'x' + index + '.bin');
      await writeFile(next, parts[index]!);
      await receiveExport(ledger, next, await slip(next + '.json', '', {...declared, volume: index + 1}));
    }
    const committed = await inspectVolume(ledger, BATCH, 1);
    assert.equal(committed.state, 'committed');
    assert.deepEqual(committed.missing, []);
    assert.equal(committed.digest, sha256(parts[0]!));
    assert.deepEqual(committed.volumes.map(volume => volume.digest), parts.map(part => sha256(part)));
  });
});

test('a complete set whose reassembly does not match the slip stays blocked', async () => {
  await workspace(async path => {
    const ledger = join(path, 'state.json');
    const {all, parts} = pieces(events, [55, 165]);
    const declared = declaration(all, parts);
    // The whole-export digest is wrong, but every volume's own digest and
    // length are the real ones, so nothing is rejected until reassembly.
    const bad = {...declared, contentDigest: 'd'.repeat(64)};
    const results = [];
    for (const [index, part] of parts.entries()) {
      const file = join(path, 'v' + (index + 1) + '.bin');
      await writeFile(file, part);
      const slipFile = await slip(file + '.json', '', {...bad, volume: index + 1});
      results.push(await receiveExport(ledger, file, slipFile));
    }
    assert.equal(results[0]!.report, null);
    assert.equal(results.at(-1)!.report, null);
    assert.equal(results.at(-1)!.volume?.state, 'mismatch');
    assert.match(results.at(-1)!.volume?.detail ?? '', /digest/i);

    const service = await readDesk(ledger);
    assert.equal(service.summary().journalEntries, 0);
    assert.throws(() => service.status(lot), {code: 'not-found'});
    assert.throws(() => service.receipt(lot), {code: 'not-found'});
    assert.deepEqual((await pendingVolumes(ledger)).map(entry => entry.state), ['mismatch']);

    // Even a slip carrying the true digest cannot reopen this batch: the
    // staged submitter already described a different export under its name.
    const trueSlip = await slip(join(path, 'v1-again.json'), '', {...declared, volume: 1});
    await assert.rejects(receiveExport(ledger, join(path, 'v1.bin'), trueSlip), {code: 'batch-conflict'});
    assert.equal((await readDesk(ledger)).summary().journalEntries, 0);
  });
});
