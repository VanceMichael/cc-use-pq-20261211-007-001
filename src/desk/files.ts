import {createReadStream} from 'node:fs';
import {open, readFile, rename, unlink} from 'node:fs/promises';
import {createHash, randomUUID} from 'node:crypto';
import {dirname} from 'node:path';
import {FormatError} from '../wire/bytes.js';
import {type ExportDeclaration, isSplit, validateDeclaration} from '../wire/export.js';
import {Checkpoint} from './checkpoint.js';
import {type IntakeReport, IntakeService} from './service.js';
import {
  clearStaging, markMismatch, resolveVolumeNumber, stageVolume, stagedBatches, storedLayout, volumeContent,
  volumeProgress, type BatchMeta, type StoredVolume, type VolumeProgress, type VolumeSubmission,
} from './volumes.js';

const MAX_JOURNAL_BYTES = 20 * 1024 * 1024;
const MAX_VOLUME_BYTES = 32 * 1024 * 1024;

function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export async function readDesk(file: string): Promise<IntakeService> {
  let input;
  try {
    input = await open(file, 'r');
  } catch (error) {
    if (missing(error)) return new IntakeService();
    throw error;
  }
  try {
    const stat = await input.stat();
    if (!stat.isFile() || stat.size > MAX_JOURNAL_BYTES) {
      throw new FormatError('file-limit', 'ledger is not a regular file within the 20 MiB limit');
    }
    return new IntakeService(await Checkpoint.readFrom(input, stat.size));
  } finally {
    await input.close();
  }
}

async function replaceDesk(file: string, service: IntakeService): Promise<void> {
  const temporary = file + '.' + randomUUID() + '.tmp';
  const output = await open(temporary, 'wx', 0o600);
  try {
    try {
      // The journal is streamed, so a full ledger never has to exist as one
      // string alongside the in-memory copy.
      const written = await service.writeTo(output);
      if (written > MAX_JOURNAL_BYTES) throw new FormatError('file-limit', 'ledger would exceed 20 MiB');
      await output.sync();
    } finally {
      await output.close();
    }
    await rename(temporary, file);
    const directory = await open(dirname(file), 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await unlink(temporary).catch(error => {
      if (!missing(error)) throw error;
    });
  }
}

async function lockLedger(file: string): Promise<{release: () => Promise<void>}> {
  const lockFile = file + '.lock';
  let lock;
  try {
    lock = await open(lockFile, 'wx', 0o600);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      throw new FormatError('busy', 'ledger is reserved by another intake process');
    }
    throw error;
  }
  await lock.writeFile(String(process.pid) + '\n');
  return {
    release: async () => {
      await lock!.close();
      await unlink(lockFile).catch(error => {
        if (!missing(error)) throw error;
      });
    },
  };
}

async function hashFile(path: string): Promise<{byteLength: number; digest: string}> {
  const digest = createHash('sha256');
  let byteLength = 0;
  for await (const chunk of createReadStream(path)) {
    const bytes = chunk as Buffer;
    byteLength += bytes.byteLength;
    if (byteLength > MAX_VOLUME_BYTES) throw new FormatError('input-limit', 'instrument volume exceeds 32 MiB');
    digest.update(bytes);
  }
  return {byteLength, digest: digest.digest('hex')};
}

async function readDeclaration(declarationFile?: string): Promise<ExportDeclaration | undefined> {
  return declarationFile
    ? validateDeclaration(JSON.parse(await readFile(declarationFile, 'utf8')))
    : undefined;
}

function progressView(progress: VolumeProgress) {
  return {
    batch: progress.batch,
    state: progress.state as VolumeProgress['state'] | 'committed',
    expected: progress.expected,
    received: progress.received,
    missing: progress.missing,
    volumes: progress.volumes,
    ...(progress.detail === undefined ? {} : {detail: progress.detail}),
  };
}

/**
 * Admit one instrument export.  A split slip parks the submitted volume until
 * every volume is present; the complete export then lands in a single ledger
 * replacement, so waiting never hides or rolls back another shift.
 */
export interface WholeExportResult {
  report: IntakeReport;
  summary: ReturnType<IntakeService['summary']>;
}

export interface SplitExportResult {
  report: IntakeReport | null;
  summary?: WholeExportResult['summary'];
  volume?: ReturnType<typeof progressView>;
  submission?: VolumeSubmission;
}

export function receiveExport(file: string, exportFile: string): Promise<WholeExportResult>;
export function receiveExport(file: string, exportFile: string, declarationFile: string,
                              volumeNumber?: number): Promise<SplitExportResult>;
export async function receiveExport(file: string, exportFile: string, declarationFile?: string,
                                    volumeNumber?: number): Promise<WholeExportResult | SplitExportResult> {
  const declaration = await readDeclaration(declarationFile);
  if (volumeNumber !== undefined && !declaration) {
    throw new FormatError('volume', 'a volume number requires a declaration that names the export');
  }
  const lock = await lockLedger(file);
  try {
    if (declaration && isSplit(declaration)) {
      return await receiveVolume(file, exportFile, declaration, volumeNumber);
    }
    if (volumeNumber !== undefined) {
      throw new FormatError('volume', 'the declaration describes a single whole export');
    }
    const service = await readDesk(file);
    const report = await service.ingest(createReadStream(exportFile), declaration);
    if (declaration) {
      service.noteBatch({
        batch: declaration.batch,
        byteLength: declaration.byteLength,
        contentDigest: declaration.contentDigest,
        volumes: [],
      });
    }
    await replaceDesk(file, service);
    return {report, summary: service.summary()};
  } finally {
    await lock.release();
  }
}

async function commitReassembled(file: string, service: IntakeService, meta: BatchMeta,
                                 volumes: readonly StoredVolume[], layout: ReturnType<typeof storedLayout>,
                                 submission: VolumeSubmission, progress: VolumeProgress) {
  // The ledger is only replaced after the whole export passes both digest
  // checks, so a wait cannot expose or discard the adjacent shift's records.
  // Nothing else holds this just-read ledger, so a failed verification simply
  // discards it; no second copy of every retained frame is required.
  const {checkpoint, report} = await service.stage(
    volumeContent(file, meta.declaration.batch, volumes), meta.declaration,
    {layout, coordinates: true, inPlace: true});
  checkpoint.noteBatch({
    batch: meta.declaration.batch,
    byteLength: meta.declaration.byteLength,
    contentDigest: meta.declaration.contentDigest,
    volumes: volumes.map(volume => ({
      number: volume.number, byteLength: volume.byteLength, digest: volume.digest,
    })),
  });
  service.adopt(checkpoint);
  await replaceDesk(file, service);
  // Only after the ledger is durable is it safe to forget the staged bytes.
  await clearStaging(file, meta.declaration.batch);
  return {report, summary: service.summary(),
          volume: progressView({...progress, state: 'ready'}), submission};
}

async function receiveVolume(file: string, exportFile: string, declaration: ExportDeclaration,
                             requested?: number) {
  const number = resolveVolumeNumber(declaration, requested);

  // A committed batch answers from its ledger receipt, so a later delivery of
  // the same volume never re-enters staging or disturbs the admitted records.
  const committed = (await readDesk(file)).batchReceipt(declaration.batch);
  if (committed) {
    if (committed.contentDigest !== declaration.contentDigest
        || committed.byteLength !== declaration.byteLength) {
      throw new FormatError('batch-conflict', 'batch ' + declaration.batch + ' was already admitted from a different export');
    }
    const observed = await hashFile(exportFile);
    const known = committed.volumes.find(volume => volume.number === number);
    if (!known) throw new FormatError('volume', 'batch ' + declaration.batch + ' has no volume ' + number);
    const same = known.byteLength === observed.byteLength && known.digest === observed.digest;
    return {
      report: null,
      volume: {
        batch: declaration.batch, state: 'committed' as const,
        expected: committed.volumes.map(volume => volume.number),
        received: committed.volumes.map(volume => volume.number),
        missing: [],
        volumes: committed.volumes,
        ...(same ? {} : {detail: 'volume ' + number + ' differs from the admitted bytes'}),
      },
      submission: {
        number, state: same ? 'duplicate' as const : 'conflict' as const,
        byteLength: observed.byteLength, digest: observed.digest, existingDigest: known.digest,
      },
    };
  }

  const {submission, progress, meta} = await stageVolume(file, declaration, number, exportFile);
  if (progress.missing.length || progress.state !== 'ready') {
    return {report: null, volume: progressView(progress), submission};
  }

  // Every declared volume is present.  Reassemble, verify and admit as one unit.
  const volumes = progress.volumes;
  const layout = storedLayout(volumes);
  if (layout.byteLength !== meta.declaration.byteLength) {
    throw new FormatError('volume-size', 'stored volumes cover ' + layout.byteLength
      + ' bytes but the export declares ' + meta.declaration.byteLength);
  }
  const service = await readDesk(file);
  try {
    return await commitReassembled(file, service, meta, volumes, layout, submission, progress);
  } catch (error) {
    // A complete set of volumes that does not reproduce the printed export is
    // never admitted.  The malformed set is kept for the operator to inspect
    // and the batch stays blocked, even if the volume numbers all arrived.
    if (error instanceof FormatError && (error.code === 'export-digest' || error.code === 'export-size')) {
      const blocked = {...progress, state: 'mismatch' as const, detail: error.message};
      await markMismatch(file, meta.declaration.batch, error.message);
      return {report: null, volume: progressView(blocked), submission};
    }
    throw error;
  }
}

export async function readReceiptFile(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8')) as unknown;
}

/** Split batches whose volumes are still incomplete, conflicts or mismatches. */
export async function pendingVolumes(file: string) {
  const rows = [];
  for (const batch of await stagedBatches(file)) {
    const progress = await volumeProgress(file, batch);
    if (progress) rows.push(progressView(progress));
  }
  return rows;
}

export interface VolumeStatus {
  batch: string;
  number: number;
  state: 'waiting' | 'ready' | 'conflict' | 'mismatch' | 'committed';
  digest?: string;
  byteLength?: number;
  expected: number[];
  received: number[];
  missing: number[];
  volumes: ReturnType<typeof clearProgress>;
}

function clearProgress(progress: VolumeProgress) {
  return progress.volumes.map(volume => ({
    number: volume.number, byteLength: volume.byteLength, digest: volume.digest,
  }));
}

/**
 * Confirm what happened to a submitted volume without admitting anything.
 * Committed batches answer from the ledger receipt, so a later resubmission
 * is still confirmed against the media that were checked.
 */
export async function inspectVolume(file: string, batch: string, number?: number): Promise<VolumeStatus> {
  const service = await readDesk(file);
  const committed = service.batchReceipt(batch);
  if (committed) {
    if (number !== undefined && !committed.volumes.some(volume => volume.number === number)) {
      throw new FormatError('volume', 'batch ' + batch + ' has no volume ' + number);
    }
    const volumes = committed.volumes.map(volume => ({
      number: volume.number, byteLength: volume.byteLength, digest: volume.digest,
    }));
    const picked = number === undefined ? volumes : volumes.filter(volume => volume.number === number);
    return {
      batch,
      number: number ?? 0,
      state: 'committed',
      ...(picked.length === 1 ? {digest: picked[0]!.digest, byteLength: picked[0]!.byteLength} : {}),
      expected: volumes.map(volume => volume.number),
      received: volumes.map(volume => volume.number),
      missing: [],
      volumes,
    };
  }
  const progress = await volumeProgress(file, batch);
  if (!progress) throw new FormatError('volume', 'no volumes are staged for batch ' + batch);
  if (number !== undefined && !progress.received.includes(number)) {
    throw new FormatError('volume', 'volume ' + number + ' has not been received for batch ' + batch);
  }
  const picked = number === undefined ? progress.volumes : progress.volumes.filter(volume => volume.number === number);
  return {
    batch,
    number: number ?? 0,
    state: progress.state,
    ...(picked.length === 1 ? {digest: picked[0]!.digest, byteLength: picked[0]!.byteLength} : {}),
    expected: progress.expected,
    received: progress.received,
    missing: progress.missing,
    volumes: clearProgress(progress),
  };
}
