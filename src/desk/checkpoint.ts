import {type FileHandle} from 'node:fs/promises';
import {FormatError, sha256} from '../wire/bytes.js';
import {readJournal, writeJournal} from './journal.js';
import {type InstrumentRecord} from '../wire/examination.js';
import {type SourceSpan, VolumeLayout} from '../wire/source.js';
import {Registry, type RegisterResult} from '../lab/registry.js';

const MAX_ENTRIES = 25_000;

interface JournalEntry {
  record: InstrumentRecord;
  result: RegisterResult;
}

export interface VolumeReceipt {
  number: number;
  byteLength: number;
  digest: string;
}

/** What the desk checked before admitting a split export. */
export interface BatchReceipt {
  batch: string;
  byteLength: number;
  contentDigest: string;
  volumes: VolumeReceipt[];
}

/**
 * A decided frame and where it sat in the reassembled export.  The volume
 * coordinate is not stored twice: it is derived from the batch receipt, which
 * holds the checked length of every volume, so it always reflects the media
 * that were actually verified.
 */
export interface FrameSource {
  batch: string;
  /** Offset in the reassembled export. */
  offset: number;
  bytes: number;
  /** Zero for bytes that never formed a frame. */
  meter: number;
  serial: number;
  lot: string;
  kind: string;
  /** Set when the bytes could not be decoded into an instrument record. */
  fault?: string;
  state: 'accepted' | 'rejected' | 'duplicate' | 'conflict' | 'undeclared-meter'
    | 'entry-fault' | 'wire-fault';
}

export interface ResolvedSource extends FrameSource {
  volume: number;
  volumeOffset: number;
  segments: SourceSpan['segments'];
}

export interface JournalBody {
  version: 1;
  entries: JournalEntry[];
  batches?: BatchReceipt[];
  sources?: FrameSource[];
}

function validRecord(value: InstrumentRecord): boolean {
  return Boolean(value) && Number.isInteger(value.meter) && value.meter > 0
    && Number.isInteger(value.serial) && value.serial > 0
    && typeof value.digest === 'string' && /^[a-f0-9]{64}$/.test(value.digest)
    && typeof value.event === 'object' && value.event !== null;
}

export class Checkpoint {
  private readonly registry = new Registry();
  private readonly entries: JournalEntry[] = [];
  private readonly sourceRows = new Map<string, JournalEntry[]>();
  private readonly batches: BatchReceipt[] = [];
  private readonly sources: FrameSource[] = [];

  /** A private working copy; appending here never touches this ledger. */
  clone(): Checkpoint {
    const copy = new Checkpoint();
    for (const entry of this.entries) {
      const result = copy.registry.admit(entry.record);
      if (JSON.stringify(result) !== JSON.stringify(entry.result)) {
        throw new FormatError('journal-replay', 'stored outcome differs from replay');
      }
      copy.record(entry.record, result);
    }
    // Receipts and sources are plain JSON shapes; a shallow copy of each record
    // gives the working copy its own array without duplicating nested strings.
    copy.batches.push(...this.batches.map(batch => ({...batch})));
    copy.sources.push(...this.sources.map(source => ({...source})));
    return copy;
  }

  append(record: InstrumentRecord): RegisterResult {
    if (!validRecord(record)) throw new FormatError('checkpoint-record', 'invalid evidence record');
    if (this.entries.length >= MAX_ENTRIES) {
      throw new FormatError('journal-limit', 'intake ledger reached its evidence capacity');
    }
    const result = this.registry.admit(record);
    this.record(record, result);
    return result;
  }

  private record(record: InstrumentRecord, result: RegisterResult): void {
    // Both callers hand over freshly decoded objects that nothing else holds,
    // so the entry can retain them directly.
    const entry: JournalEntry = {record, result};
    this.entries.push(entry);
    const rows = this.sourceRows.get(record.event.lot) ?? [];
    rows.push(entry);
    this.sourceRows.set(record.event.lot, rows);
  }

  noteBatch(receipt: BatchReceipt): void {
    const index = this.batches.findIndex(batch => batch.batch === receipt.batch);
    if (index >= 0) this.batches[index] = receipt;
    else this.batches.push(receipt);
  }

  noteSource(source: FrameSource): void {
    this.sources.push(source);
  }

  batch(name: string): BatchReceipt | undefined {
    const found = this.batches.find(batch => batch.batch === name);
    return found && structuredClone(found);
  }

  /** Every recorded frame for one sample, with resolved volume coordinates. */
  sourcesForLot(lot: string): ResolvedSource[] {
    return this.sources.filter(source => source.lot === lot).map(source => this.resolve(source));
  }

  /** Every delivery of one instrument frame, with resolved coordinates. */
  sourcesForFrame(meter: number, serial: number): ResolvedSource[] {
    return this.sources
      .filter(source => source.meter === meter && source.serial === serial)
      .map(source => this.resolve(source));
  }

  /**
   * Map a stored offset back to the verified volumes of its batch.  Receipts
   * are the only source of volume lengths, so coordinates cannot drift from
   * the media that were actually checked.
   */
  private resolve(source: FrameSource): ResolvedSource {
    const receipt = this.batches.find(batch => batch.batch === source.batch);
    if (!receipt || !receipt.volumes.length) {
      return {...source, volume: 0, volumeOffset: source.offset, segments: []};
    }
    const layout = new VolumeLayout(receipt.volumes);
    const span = layout.locate(source.offset, source.bytes);
    return span
      ? {...source, ...span}
      : {...source, volume: 0, volumeOffset: source.offset, segments: []};
  }

  lot(id: string) {
    return this.registry.lot(id);
  }

  serial(meter: number, serial: number) {
    return this.registry.serial(meter, serial);
  }

  lots() {
    return this.registry.summaries();
  }

  totals() {
    return this.registry.totals();
  }

  evidenceFor(lot: string) {
    return structuredClone(this.sourceRows.get(lot) || []);
  }

  get size(): number {
    return this.entries.length;
  }

  hasEvidence(): boolean {
    return this.batches.length > 0 || this.sources.length > 0;
  }

  serialize(): string {
    const body: JournalBody = {
      version: 1,
      entries: this.entries,
      ...(this.batches.length ? {batches: this.batches} : {}),
      ...(this.sources.length ? {sources: this.sources} : {}),
    };
    // Build the envelope by hand so a full journal is not stringified twice.
    const text = JSON.stringify(body);
    return '{"body":' + text + ',"digest":"' + sha256(text) + '"}';
  }

  /** Write the journal to an open handle without materialising it as a string. */
  async writeTo(output: FileHandle): Promise<number> {
    return writeJournal(output, {
      version: 1,
      entries: this.entries,
      ...(this.batches.length ? {batches: this.batches} : {}),
      ...(this.sources.length ? {sources: this.sources} : {}),
    });
  }

  /** Read a stored journal from an open handle, replaying it as it streams. */
  static async readFrom(input: FileHandle, size: number): Promise<Checkpoint> {
    const checkpoint = new Checkpoint();
    let entries = 0;
    let version: unknown;
    const batches: unknown[] = [];
    const sources: unknown[] = [];
    await readJournal(input, size, {
      version(value) { version = value; },
      entry(value) {
        const entry = value as {record?: InstrumentRecord; result?: RegisterResult} | null;
        if (!entry || typeof entry !== 'object') {
          throw new FormatError('journal-version', 'the intake ledger has malformed entries');
        }
        entries += 1;
        if (entries > MAX_ENTRIES) {
          throw new FormatError('journal-limit', 'the stored intake ledger is over capacity');
        }
        if (JSON.stringify(checkpoint.append(entry.record!)) !== JSON.stringify(entry.result)) {
          throw new FormatError('journal-replay', 'stored outcome differs from replay');
        }
      },
      batch(value) { batches.push(value); },
      source(value) { sources.push(value); },
    });
    if (version !== 1) throw new FormatError('journal-version', 'the intake ledger has an unsupported format');
    for (const batch of batches) checkpoint.noteBatch(batch as BatchReceipt);
    for (const source of sources) checkpoint.noteSource(source as FrameSource);
    return checkpoint;
  }

  static parse(raw: string): Checkpoint {
    let journal;
    try {
      journal = JSON.parse(raw) as {body: JournalBody; digest: string};
    } catch {
      throw new FormatError('journal-json', 'the intake ledger is not valid JSON');
    }
    if (journal?.body?.version !== 1 || !Array.isArray(journal.body.entries)) {
      throw new FormatError('journal-version', 'the intake ledger has an unsupported format');
    }
    if (journal.body.entries.length > MAX_ENTRIES) {
      throw new FormatError('journal-limit', 'the stored intake ledger is over capacity');
    }
    if (sha256(JSON.stringify(journal.body)) !== journal.digest) {
      throw new FormatError('journal-digest', 'the intake ledger does not match its stored digest');
    }
    if (journal.body.batches !== undefined && !Array.isArray(journal.body.batches)) {
      throw new FormatError('journal-version', 'the intake ledger has malformed batch evidence');
    }
    if (journal.body.sources !== undefined && !Array.isArray(journal.body.sources)) {
      throw new FormatError('journal-version', 'the intake ledger has malformed source evidence');
    }
    const checkpoint = new Checkpoint();
    for (const entry of journal.body.entries) {
      if (!entry || JSON.stringify(checkpoint.append(entry.record)) !== JSON.stringify(entry.result)) {
        throw new FormatError('journal-replay', 'stored outcome differs from replay');
      }
    }
    for (const batch of journal.body.batches ?? []) checkpoint.noteBatch(batch);
    for (const source of journal.body.sources ?? []) checkpoint.noteSource(source);
    return checkpoint;
  }
}
