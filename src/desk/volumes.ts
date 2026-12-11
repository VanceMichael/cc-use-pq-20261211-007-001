import {createHash, randomUUID} from 'node:crypto';
import {createReadStream, createWriteStream} from 'node:fs';
import {mkdir, open, readdir, readFile, rename, rm, stat, unlink} from 'node:fs/promises';
import {once} from 'node:events';
import {join} from 'node:path';
import {FormatError, identifier, uint} from '../wire/bytes.js';
import {
  type DeclaredVolume, type ExportDeclaration, declaredVolume, expectedVolumes,
} from '../wire/export.js';
import {VolumeLayout, type VolumeExtent} from '../wire/source.js';

const MAX_BYTES = 32 * 1024 * 1024;

export interface StoredVolume {
  number: number;
  byteLength: number;
  digest: string;
}

export interface VolumeProgress {
  batch: string;
  state: 'waiting' | 'ready' | 'conflict' | 'mismatch';
  expected: number[];
  received: number[];
  missing: number[];
  volumes: StoredVolume[];
  detail?: string;
}

export interface VolumeFacts {
  number: number;
  byteLength?: number;
  digest?: string;
}

interface Sidecar extends StoredVolume {
  receivedAt: string;
}

export interface BatchMeta {
  version: 1;
  declaration: ExportDeclaration;
  facts: Record<string, VolumeFacts>;
}

export function stagingRoot(ledger: string): string {
  return ledger + '.volumes';
}

export function batchDirectory(ledger: string, batch: string): string {
  return join(stagingRoot(ledger), identifier(batch, 'batch'));
}

function metaPath(ledger: string, batch: string): string {
  return join(batchDirectory(ledger, batch), 'declaration.json');
}

function volumePath(ledger: string, batch: string, number: number): string {
  return join(batchDirectory(ledger, batch), 'volume-' + number + '.bin');
}

function sidecarPath(ledger: string, batch: string, number: number): string {
  return join(batchDirectory(ledger, batch), 'volume-' + number + '.json');
}

function markerPath(ledger: string, batch: string, kind: 'conflict' | 'mismatch'): string {
  return join(batchDirectory(ledger, batch), kind + '.json');
}

function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

async function exists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

async function writeAtomic(path: string, content: string): Promise<void> {
  const temporary = path + '.' + randomUUID() + '.tmp';
  const output = await open(temporary, 'wx', 0o600);
  try {
    await output.writeFile(content);
    await output.sync();
  } finally {
    await output.close();
  }
  try {
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(error => {
      if (!missing(error)) throw error;
    });
  }
}

/** The identity fields every slip for the same split export must agree on. */
function declarationCore(declaration: ExportDeclaration): string {
  return JSON.stringify({
    batch: declaration.batch,
    byteLength: declaration.byteLength,
    contentDigest: declaration.contentDigest,
    meters: [...declaration.meters].sort((a, b) => a - b),
    expectedLots: [...declaration.expectedLots].sort(),
    volumes: [...expectedVolumes(declaration)].sort((a, b) => a - b),
  });
}

async function readMeta(ledger: string, batch: string): Promise<BatchMeta | undefined> {
  try {
    const meta = JSON.parse(await readFile(metaPath(ledger, batch), 'utf8')) as BatchMeta;
    if (!meta || meta.version !== 1 || !meta.declaration || typeof meta.facts !== 'object') {
      throw new FormatError('staging', 'staged batch declaration is malformed');
    }
    return meta;
  } catch (error) {
    if (missing(error)) return undefined;
    if (error instanceof SyntaxError) throw new FormatError('staging', 'staged batch declaration is not valid JSON');
    throw error;
  }
}

async function writeMeta(ledger: string, batch: string, meta: BatchMeta): Promise<void> {
  await writeAtomic(metaPath(ledger, batch), JSON.stringify(meta));
}

async function readSidecar(ledger: string, batch: string, number: number): Promise<Sidecar | undefined> {
  try {
    const sidecar = JSON.parse(await readFile(sidecarPath(ledger, batch, number), 'utf8')) as Sidecar;
    if (!sidecar || sidecar.number !== number || typeof sidecar.byteLength !== 'number'
        || typeof sidecar.digest !== 'string') {
      throw new FormatError('staging', 'stored volume description is malformed');
    }
    return sidecar;
  } catch (error) {
    if (missing(error)) return undefined;
    if (error instanceof SyntaxError) throw new FormatError('staging', 'stored volume description is not valid JSON');
    throw error;
  }
}

async function readMarker(ledger: string, batch: string, kind: 'conflict' | 'mismatch'): Promise<string | undefined> {
  try {
    return await readFile(markerPath(ledger, batch, kind), 'utf8');
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

async function mark(ledger: string, batch: string, kind: 'conflict' | 'mismatch', detail: string): Promise<void> {
  await writeAtomic(markerPath(ledger, batch, kind), JSON.stringify({batch, detail}) + '\n');
}

/** Volumes stored for one batch, ordered by the printed volume number. */
export async function storedVolumes(ledger: string, batch: string): Promise<StoredVolume[]> {
  const directory = batchDirectory(ledger, batch);
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
  const numbers = names.flatMap(name => {
    const found = /^volume-(\d+)\.json$/u.exec(name);
    return found ? [Number(found[1])] : [];
  }).sort((a, b) => a - b);
  const volumes: StoredVolume[] = [];
  for (const number of numbers) {
    const sidecar = await readSidecar(ledger, batch, number);
    if (!sidecar) continue;
    if (!(await exists(volumePath(ledger, batch, number)))) {
      // A sidecar without bytes is not evidence that a volume arrived.
      await unlink(sidecarPath(ledger, batch, number)).catch(error => {
        if (!missing(error)) throw error;
      });
      continue;
    }
    volumes.push({number, byteLength: sidecar.byteLength, digest: sidecar.digest});
  }
  return volumes;
}

export async function volumeProgress(ledger: string, batch: string,
                                     declaration?: ExportDeclaration): Promise<VolumeProgress | undefined> {
  const meta = await readMeta(ledger, batch);
  const source = declaration ?? meta?.declaration;
  if (!source) return undefined;
  const expected = expectedVolumes(source).sort((a, b) => a - b);
  const volumes = await storedVolumes(ledger, batch);
  const received = volumes.map(volume => volume.number);
  const missing = expected.filter(number => !received.includes(number));
  const conflict = await readMarker(ledger, batch, 'conflict');
  const mismatch = await readMarker(ledger, batch, 'mismatch');
  let state: VolumeProgress['state'] = 'waiting';
  if (conflict) state = 'conflict';
  else if (mismatch) state = 'mismatch';
  else if (!missing.length) state = 'ready';
  const detail = conflict ?? mismatch;
  return {batch, state, expected, received, missing, volumes,
          ...(detail === undefined ? {} : {detail})};
}

/** Layout for stored volumes, ordered as the instrument wrote them. */
export function storedLayout(volumes: readonly StoredVolume[]): VolumeLayout {
  return new VolumeLayout(layoutExtents(volumes));
}

export function layoutExtents(volumes: readonly StoredVolume[]): VolumeExtent[] {
  return [...volumes].sort((a, b) => a.number - b.number)
    .map(volume => ({number: volume.number, byteLength: volume.byteLength}));
}

/** Resolve which printed volume the submitted file is. */
export function resolveVolumeNumber(declaration: ExportDeclaration, requested?: number): number {
  const expected = expectedVolumes(declaration);
  if (!expected.length) throw new FormatError('volume', 'the declaration does not describe a split export');
  if (requested !== undefined) {
    const number = uint(requested, 'volume number', 0xffff_ffff);
    if (!number) throw new FormatError('volume', 'volume numbers begin at one');
    if (!expected.includes(number)) {
      throw new FormatError('volume', 'volume ' + number + ' is not part of the declared export');
    }
    return number;
  }
  const printed = declaration.volume;
  if (printed !== undefined) {
    if (!expected.includes(printed)) {
      throw new FormatError('volume', 'the printed volume is not part of the declared export');
    }
    return printed;
  }
  if (expected.length === 1) return expected[0]!;
  throw new FormatError('volume', 'the declaration names ' + expected.length
    + ' volumes; identify the one submitted');
}

/** Merge per-volume facts printed on a slip into the batch's saved facts. */
function mergeFacts(meta: BatchMeta, declaration: ExportDeclaration): boolean {
  let changed = false;
  const entries: DeclaredVolume[] = [];
  for (const entry of declaration.volumes ?? []) {
    if (typeof entry !== 'number') entries.push(entry);
  }
  if (declaration.volume !== undefined && !entries.some(entry => entry.number === declaration.volume)) {
    entries.push({number: declaration.volume});
  }
  for (const entry of entries) {
    const before = meta.facts[String(entry.number)] ?? {number: entry.number};
    const after: VolumeFacts = {...before};
    if (entry.byteLength !== undefined) after.byteLength = entry.byteLength;
    if (entry.contentDigest !== undefined) after.digest = entry.contentDigest;
    if (JSON.stringify(after) !== JSON.stringify(before)) {
      meta.facts[String(entry.number)] = after;
      changed = true;
    }
  }
  return changed;
}

function declaredFacts(declaration: ExportDeclaration, number: number, meta?: BatchMeta): VolumeFacts {
  const facts: VolumeFacts = {...(meta?.facts[String(number)] ?? {number})};
  const detailed = declaredVolume(declaration, number);
  if (detailed?.byteLength !== undefined) facts.byteLength = detailed.byteLength;
  if (detailed?.contentDigest !== undefined) facts.digest = detailed.contentDigest;
  return facts;
}

export interface VolumeSubmission {
  number: number;
  state: 'stored' | 'duplicate' | 'conflict';
  byteLength: number;
  digest: string;
  existingDigest?: string;
}

async function streamToFile(source: string, destination: string): Promise<{byteLength: number; digest: string}> {
  const digest = createHash('sha256');
  let byteLength = 0;
  const output = createWriteStream(destination, {flags: 'wx', mode: 0o600});
  try {
    for await (const chunk of createReadStream(source)) {
      const bytes = chunk as Buffer;
      byteLength += bytes.byteLength;
      if (byteLength > MAX_BYTES) throw new FormatError('input-limit', 'instrument volume exceeds 32 MiB');
      digest.update(bytes);
      if (!output.write(bytes)) await once(output, 'drain');
    }
    output.end();
    await once(output, 'finish');
  } catch (error) {
    output.destroy();
    throw error;
  }
  return {byteLength, digest: digest.digest('hex')};
}

/**
 * Persist one submitted volume.  An identical resubmission is confirmed
 * without touching the stored bytes; a different body under the same number
 * is retained as a conflict and permanently blocks the batch.
 */
export async function stageVolume(ledger: string, declaration: ExportDeclaration, number: number,
                                  source: string): Promise<{submission: VolumeSubmission;
                                    progress: VolumeProgress; meta: BatchMeta}> {
  const batch = declaration.batch;
  await mkdir(batchDirectory(ledger, batch), {recursive: true, mode: 0o700});
  const incoming = join(batchDirectory(ledger, batch), '.incoming-' + randomUUID());
  try {
    const {byteLength, digest: actual} = await streamToFile(source, incoming);

    let meta = await readMeta(ledger, batch);
    if (meta && declarationCore(meta.declaration) !== declarationCore(declaration)) {
      throw new FormatError('batch-conflict', 'the slip describes a different export for batch ' + batch);
    }
    const facts = declaredFacts(declaration, number, meta);
    if (facts.byteLength !== undefined && facts.byteLength !== byteLength) {
      throw new FormatError('volume-size', 'volume ' + number + ' has ' + byteLength
        + ' bytes but the slip declares ' + facts.byteLength);
    }
    if (facts.digest !== undefined && facts.digest !== actual) {
      throw new FormatError('volume-digest', 'volume ' + number + ' does not match its declared digest');
    }

    if (!meta) {
      meta = {version: 1, declaration, facts: {}};
      mergeFacts(meta, declaration);
      await writeMeta(ledger, batch, meta);
    } else if (mergeFacts(meta, declaration)) {
      await writeMeta(ledger, batch, meta);
    }

    const previous = await readSidecar(ledger, batch, number);
    let state: VolumeSubmission['state'] = 'stored';
    let existingDigest: string | undefined;
    if (previous) {
      existingDigest = previous.digest;
      const intact = await exists(volumePath(ledger, batch, number));
      if (intact && previous.digest === actual && previous.byteLength === byteLength) {
        state = 'duplicate';
      } else {
        state = 'conflict';
        await mark(ledger, batch, 'conflict',
          'volume ' + number + ' was already received with digest ' + previous.digest
          + '; a different body with the same number arrived');
      }
    }
    if (state === 'stored') {
      await rename(incoming, volumePath(ledger, batch, number));
      await writeAtomic(sidecarPath(ledger, batch, number), JSON.stringify({
        number, byteLength, digest: actual, receivedAt: new Date().toISOString(),
      }));
    }
    const progress = (await volumeProgress(ledger, batch, meta.declaration))!;
    return {
      submission: {
        number, state, byteLength, digest: actual,
        ...(existingDigest === undefined ? {} : {existingDigest}),
      },
      progress,
      meta,
    };
  } finally {
    await unlink(incoming).catch(error => {
      if (!missing(error)) throw error;
    });
  }
}

/**
 * Stream every stored volume in written order.  Each volume's bytes are
 * re-checked against its receipt, so a damaged disk cannot silently change
 * the reassembled export.
 */
export async function* volumeContent(ledger: string, batch: string,
                                     volumes: readonly StoredVolume[]): AsyncGenerator<Buffer> {
  for (const volume of [...volumes].sort((a, b) => a.number - b.number)) {
    const digest = createHash('sha256');
    let byteLength = 0;
    for await (const chunk of createReadStream(volumePath(ledger, batch, volume.number))) {
      const bytes = chunk as Buffer;
      byteLength += bytes.byteLength;
      if (byteLength > volume.byteLength) {
        throw new FormatError('volume-damaged', 'volume ' + volume.number + ' grew after it was received');
      }
      digest.update(bytes);
      yield bytes;
    }
    if (byteLength !== volume.byteLength || digest.digest('hex') !== volume.digest) {
      throw new FormatError('volume-damaged', 'volume ' + volume.number + ' no longer matches its receipt');
    }
  }
}

export async function markMismatch(ledger: string, batch: string, detail: string): Promise<void> {
  await mark(ledger, batch, 'mismatch', detail);
}

export async function clearStaging(ledger: string, batch: string): Promise<void> {
  await rm(batchDirectory(ledger, batch), {recursive: true, force: true});
}

/** Split batches that still have staging state. */
export async function stagedBatches(ledger: string): Promise<string[]> {
  try {
    const entries = await readdir(stagingRoot(ledger), {withFileTypes: true});
    return entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}
