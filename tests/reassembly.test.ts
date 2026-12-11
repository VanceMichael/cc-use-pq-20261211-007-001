import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawn} from 'node:child_process';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {encode} from '../src/wire/examination.js';

const EIGHT_MIB = 8 * 1024 * 1024;
const RSS_LIMIT_MB = 128;
const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'desk', 'cli.js');

const LOTS = 4096;
const lotName = (index: number) => 'P-' + String(index).padStart(4, '0');

/**
 * A synthetic export just under 8 MiB, cut into four declared volumes.  Every
 * sample is complete, so this is also the frame-densest export the desk can
 * hold: 20 480 frames and 4 096 permanent intake records.
 */
async function exportSet(path: string) {
  const frames: Buffer[] = [];
  let serial = 0;
  for (let index = 0; index < LOTS; index++) {
    const lot = lotName(index);
    frames.push(encode({action: 'open', lot, crop: 'wheat', grams: 600}, 60, ++serial));
    frames.push(encode({action: 'reading', lot, round: 1, metric: 'moisture', basisPoints: 1200}, 60, ++serial));
    frames.push(encode({action: 'reading', lot, round: 1, metric: 'foreignMatter', basisPoints: 90}, 60, ++serial));
    frames.push(encode({action: 'reading', lot, round: 1, metric: 'damaged', basisPoints: 400}, 60, ++serial));
    frames.push(encode({action: 'close', lot, round: 1}, 60, ++serial));
  }
  const body = Buffer.concat(frames);
  const target = 8 * 1024 * 1024 - 64 * 1024;
  const lengths = [100_000, 200_000, target - body.length - 400_000, 100_000];
  const third = Math.ceil(body.length / 3);
  // Volume 1 opens with noise, volume 2 carries a frame across its boundary,
  // and volume 4 is pure noise behind the last frame.
  const parts = [
    Buffer.concat([Buffer.alloc(lengths[0]!, 0x5a), body.subarray(0, third)]),
    Buffer.concat([body.subarray(third, 2 * third), Buffer.alloc(lengths[1]!, 0x5b)]),
    Buffer.concat([Buffer.alloc(lengths[2]!, 0x5c), body.subarray(2 * third)]),
    Buffer.alloc(lengths[3]!, 0x5d),
  ];
  const all = Buffer.concat(parts);
  const volumes = parts.map((part, index) => ({
    number: index + 1, byteLength: part.length, contentDigest: createHash('sha256').update(part).digest('hex'),
  }));
  const declaration = {
    batch: 'PERF-8M',
    byteLength: all.length,
    contentDigest: createHash('sha256').update(all).digest('hex'),
    meters: [60],
    expectedLots: Array.from({length: LOTS}, (_, index) => lotName(index)).sort(),
    volumes,
  };
  for (const [index, part] of parts.entries()) {
    await writeFile(join(path, 'v' + (index + 1) + '.bin'), part);
    await writeFile(join(path, 'v' + (index + 1) + '.json'), JSON.stringify({...declaration, volume: index + 1}));
  }
  return {all, parts, declaration, frames: LOTS * 5, serial};
}

interface Measured {
  peakMb: number;
  status: number;
  stdout: string;
  stderr: string;
}

/** Run one CLI command in a fresh process, sampling its resident set. */
function measure(args: string[]): Promise<Measured> {
  // Plugin hooks and the CLI's own entry guard both look at argv, so the
  // module and its arguments travel through the environment instead.
  const script = [
    'let peak = 0;',
    'const tick = () => { const value = process.memoryUsage().rss; if (value > peak) peak = value; };',
    'const timer = setInterval(tick, 1);',
    'const {run} = await import(process.env.HARNESS_MODULE);',
    'let output = null, failure = null;',
    'try { output = await run(JSON.parse(process.env.HARNESS_ARGS)); }',
    'catch (error) { failure = {message: error instanceof Error ? error.message : String(error)}; }',
    'clearInterval(timer); tick();',
    'process.stdout.write(JSON.stringify({output, failure}));',
    "process.stderr.write('PEAK_RSS_MB=' + (peak / 1048576).toFixed(2));",
  ].join('\n');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {...process.env, HARNESS_MODULE: CLI, HARNESS_ARGS: JSON.stringify(args)},
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => stdout += chunk);
    child.stderr.on('data', chunk => stderr += chunk);
    child.on('error', reject);
    child.on('close', status => {
      const match = /PEAK_RSS_MB=([0-9.]+)/.exec(stderr);
      resolve({peakMb: match ? Number(match[1]) : Number.POSITIVE_INFINITY,
               status: status ?? -1, stdout, stderr});
    });
  });
}

test('an 8 MiB split export stays readable and stays inside the RSS budget', {timeout: 120_000}, async () => {
  const path = await mkdtemp(join(tmpdir(), 'grain-perf-'));
  try {
    await mkdir(join(path, 'data'));
    const {all, parts, frames} = await exportSet(join(path, 'data'));
    assert.ok(all.length <= EIGHT_MIB && all.length > 7 * 1024 * 1024);
    const ledger = join(path, 'state.json');

    // A neighbouring shift is being entered while the split waits.
    const other = join(path, 'other.bin');
    await writeFile(other, encode({action: 'open', lot: 'NEIGHBOR', crop: 'maize', grams: 900}, 61, 1));

    const neighbour = await measure(['ingest', ledger, other]);
    assert.equal(neighbour.status, 0, neighbour.stderr);

    const peaks: number[] = [];
    const order = [3, 1, 2, 4];
    for (const number of order) {
      const result = await measure(['ingest', ledger, join(path, 'data', 'v' + number + '.bin'),
                                    join(path, 'data', 'v' + number + '.json')]);
      assert.equal(result.status, 0, result.stderr);
      peaks.push(result.peakMb);
      const outcome = JSON.parse(result.stdout) as {output: {report: unknown; volume: {missing: number[]}};
                                                    failure: {message: string} | null};
      assert.equal(outcome.failure, null);
      if (outcome.output.report) {
        assert.equal((outcome.output.report as {bytes: number}).bytes, all.length);
      } else {
        assert.ok(outcome.output.volume.missing.length > 0);
      }
      // While volumes are missing, the neighbouring shift is still queryable.
      const listed = await measure(['list', ledger]);
      assert.equal(listed.status, 0, listed.stderr);
      assert.ok(listed.peakMb < RSS_LIMIT_MB, 'list peak ' + listed.peakMb);
      const current = JSON.parse(listed.stdout) as {output: {lots: Array<{id: string}>}};
      const ids = current.output.lots.map(view => view.id);
      assert.ok(ids.includes('NEIGHBOR'));
      const leaked = number === order.at(-1) ? [] : ids.filter(id => id.startsWith('P-'));
      assert.deepEqual(leaked, [], 'staged records leaked before the last volume');
    }
    process.stderr.write('reassembly peaks: ' + peaks.map(value => value.toFixed(1)).join(',') + ' MB\n');
    assert.ok(Math.max(...peaks) < RSS_LIMIT_MB, 'reassembly peak ' + Math.max(...peaks));
    assert.equal(parts.reduce((sum, part) => sum + part.length, 0), all.length);

    const listed = await measure(['list', ledger]);
    const listing = JSON.parse(listed.stdout) as {
      output: {summary: {lots: number; journalEntries: number}}; failure: unknown};
    assert.equal(listing.failure, null);
    assert.equal(listing.output.summary.lots, LOTS + 1);
    assert.equal(listing.output.summary.journalEntries, frames);
  } finally {
    await rm(path, {recursive: true, force: true});
  }
});
