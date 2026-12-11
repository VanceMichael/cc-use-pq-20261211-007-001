import {FormatError} from '../wire/bytes.js';
import {FrameReader, type FrameItem, HEADER_BYTES, TRAILER_BYTES} from '../wire/frame.js';
import {decode} from '../wire/examination.js';
import {type BatchReceipt, Checkpoint, type FrameSource} from './checkpoint.js';
import {checkReceipt, issueReceipt, type Receipt} from './receipts.js';
import {ExportVerification, type ExportDeclaration} from '../wire/export.js';
import {ExportReconciliation} from '../lab/reconciliation.js';
import {checkHandoff, consignment, type Handoff, makeHandoff} from './handoff.js';
import {inspectDesk} from './inspection.js';
import {lotView} from '../lab/registry.js';
import {VolumeLayout} from '../wire/source.js';

type Outcome = 'accepted' | 'rejected' | 'duplicate' | 'conflict' | 'wire-fault' | 'entry-fault' | 'undeclared-meter';
interface Finding {
  offset: number;
  state: Exclude<Outcome, 'accepted'>;
  code: string;
  lot?: string;
  volume?: number;
  volumeOffset?: number;
  segments?: {volume: number; offset: number; bytes: number}[];
}
export interface IntakeReport {
  bytes: number;
  counts: Record<Outcome, number>;
  findings: Finding[];
  truncatedFindings: number;
  reconciliation?: ReturnType<ExportReconciliation['report']>;
}

export interface BatchIngestOptions {
  /** Map reassembled offsets back to the volumes that carried them. */
  layout?: VolumeLayout;
  /** Record each decided frame's coordinates in the workspace. */
  coordinates?: boolean;
  /**
   * Work directly on this ledger instead of replaying a private copy.  Only
   * for callers that discard the ledger if the export fails.
   */
  inPlace?: boolean;
}

const MAX_FINDINGS = 200;
const MAX_FILE_BYTES = 32 * 1024 * 1024;

export class IntakeService {
  constructor(private checkpoint = new Checkpoint()) {}

  /**
   * Decode one instrument export into a private working copy.  The caller can
   * commit the copy only after every declared check has passed, so a short,
   * damaged or mismatched export never lands partially.
   */
  async stage(chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
              declaration?: ExportDeclaration, options: BatchIngestOptions = {}):
              Promise<{checkpoint: Checkpoint; report: IntakeReport}> {
    const verification = declaration && new ExportVerification(declaration);
    const reconciliation = declaration && new ExportReconciliation(declaration);
    // A fresh ledger needs no replay; everything else works on a private copy.
    const staged = options.inPlace ? this.checkpoint
      : this.checkpoint.size || this.checkpoint.hasEvidence() ? this.checkpoint.clone()
      : new Checkpoint();
    const report: IntakeReport = {
      bytes: 0,
      counts: {accepted: 0, rejected: 0, duplicate: 0, conflict: 0, 'wire-fault': 0, 'entry-fault': 0, 'undeclared-meter': 0},
      findings: [],
      truncatedFindings: 0,
    };
    const place = (offset: number, bytes = 1): Pick<Finding, 'volume' | 'volumeOffset' | 'segments'> => {
      const span = options.layout?.locate(offset, bytes);
      return span
        ? {volume: span.volume, volumeOffset: span.volumeOffset, segments: span.segments}
        : {};
    };
    const finding = (value: Finding) => {
      report.counts[value.state]++;
      if (report.findings.length < MAX_FINDINGS) report.findings.push(value);
      else report.truncatedFindings++;
    };
    const apply = (item: FrameItem) => {
      if ('fault' in item) {
        const fault = item.fault;
        finding({offset: fault.offset, state: 'wire-fault', code: fault.kind,
                 ...(options.layout ? place(fault.offset, fault.bytes) : {})});
        if (options.coordinates) {
          staged.noteSource({
            batch: declaration?.batch ?? '',
            meter: 0,
            serial: 0,
            lot: '',
            kind: 'fault',
            fault: fault.kind,
            state: 'wire-fault',
            offset: fault.offset,
            bytes: fault.bytes,
          });
        }
        return;
      }
      const {frame} = item;
      let record;
      try {
        record = decode(frame);
      } catch (error) {
        if (!(error instanceof FormatError)) throw error;
        finding({offset: frame.offset, state: 'entry-fault', code: error.code,
                 ...(options.layout ? place(frame.offset, 1) : {})});
        if (options.coordinates) {
          staged.noteSource({
            batch: declaration?.batch ?? '',
            meter: frame.meter,
            serial: frame.serial,
            lot: '',
            kind: 'entry-fault',
            fault: error.code,
            state: 'entry-fault',
            offset: frame.offset,
            bytes: 1,
          });
        }
        return;
      }
      const frameBytesCount = HEADER_BYTES + frame.payload.length + TRAILER_BYTES;
      if (verification && !verification.allows(record.meter)) {
        reconciliation!.noteUnlisted(record.meter);
        finding({offset: frame.offset, state: 'undeclared-meter', code: 'undeclared-meter', lot: record.event.lot,
                 ...(options.layout ? place(frame.offset, frameBytesCount) : {})});
        if (options.coordinates) {
          staged.noteSource({
            batch: declaration?.batch ?? '',
            meter: record.meter,
            serial: record.serial,
            lot: record.event.lot,
            kind: record.event.action,
            state: 'undeclared-meter',
            offset: frame.offset,
            bytes: frameBytesCount,
          });
        }
        return;
      }
      const result = staged.append(record);
      reconciliation?.observe(record.meter, record.serial, result, record.event.action === 'open');
      const state = result.state === 'accepted' ? 'accepted' : result.state === 'rejected' ? 'rejected'
        : result.state === 'duplicate' ? 'duplicate' : 'conflict';
      if (options.coordinates) {
        staged.noteSource({
          batch: declaration?.batch ?? '',
          meter: record.meter,
          serial: record.serial,
          lot: record.event.lot,
          kind: record.event.action,
          state,
          offset: frame.offset,
          bytes: frameBytesCount,
        });
      }
      if (result.state === 'accepted') report.counts.accepted++;
      else finding({offset: frame.offset, state: result.state,
                    code: 'code' in result ? result.code : result.original, lot: result.lot,
                    ...(options.layout ? place(frame.offset, frameBytesCount) : {})});
    };
    const reader = new FrameReader();
    for await (const chunk of chunks) {
      report.bytes += chunk.length;
      if (report.bytes > MAX_FILE_BYTES) {
        throw new FormatError('input-limit', 'instrument export exceeds 32 MiB');
      }
      verification?.observe(chunk);
      reader.push(chunk).forEach(apply);
    }
    reader.finish().forEach(apply);
    verification?.finish();
    if (reconciliation) report.reconciliation = reconciliation.report();
    return {checkpoint: staged, report};
  }

  async ingest(chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
               declaration?: ExportDeclaration, options: BatchIngestOptions = {}): Promise<IntakeReport> {
    const {checkpoint, report} = await this.stage(chunks, declaration, options);
    this.checkpoint = checkpoint;
    return report;
  }

  /** Replace this service's ledger with a caller-prepared working copy. */
  adopt(checkpoint: Checkpoint): void {
    this.checkpoint = checkpoint;
  }

  /** Record the verified receipt of a committed batch. */
  noteBatch(receipt: BatchReceipt): void {
    this.checkpoint.noteBatch(receipt);
  }

  batchReceipt(batch: string): BatchReceipt | undefined {
    return this.checkpoint.batch(batch);
  }

  serialize(): string {
    return this.checkpoint.serialize();
  }

  writeTo(output: Parameters<Checkpoint['writeTo']>[0]): Promise<number> {
    return this.checkpoint.writeTo(output);
  }

  verify(receipt: Receipt) {
    if (!receipt || typeof receipt.lot !== 'string') return 'invalid';
    let lot;
    try {
      lot = this.checkpoint.lot(receipt.lot);
    } catch (error) {
      if (!(error instanceof FormatError) || error.code !== 'not-found') throw error;
    }
    return checkReceipt(receipt, lot);
  }

  receipt(lot: string) {
    return issueReceipt(this.checkpoint.lot(lot));
  }

  status(lot: string) {
    return lotView(this.checkpoint.lot(lot));
  }

  evidence(lot: string) {
    this.checkpoint.lot(lot);
    return this.checkpoint.evidenceFor(lot);
  }

  /** Original frame coordinates for a sample, grouped by batch. */
  coordinates(lot: string) {
    this.checkpoint.lot(lot);
    const sources = this.checkpoint.sourcesForLot(lot);
    const batches = [...new Set(sources.map(source => source.batch))].sort();
    return {
      lot,
      sources,
      batches: batches.map(batch => ({
        batch,
        receipt: this.checkpoint.batch(batch),
        sources: sources.filter(source => source.batch === batch),
      })),
    };
  }

  /** Evidence for one instrument frame, including every delivery of it. */
  frame(meter: number, serial: number) {
    const sources = this.checkpoint.sourcesForFrame(meter, serial);
    const stored = this.checkpoint.serial(meter, serial);
    return {meter, serial, state: stored ? stored.outcome.state : 'not-seen',
            ...(stored ? {digest: stored.digest, outcome: stored.outcome} : {}), sources};
  }

  lots() {
    return this.checkpoint.lots();
  }

  handoff(manifest: unknown, prior?: unknown) {
    const selected = consignment(manifest);
    if (prior === undefined) return makeHandoff(this.checkpoint, selected);
    if (!prior || typeof prior !== 'object') throw new FormatError('handoff', 'prior report must be a JSON object');
    return checkHandoff(this.checkpoint, selected, prior as Handoff);
  }

  inspect(words: readonly string[]) {
    return inspectDesk(this.checkpoint, words);
  }

  summary() {
    return {...this.checkpoint.totals(), journalEntries: this.checkpoint.size};
  }
}
