import {readFile, writeFile} from 'node:fs/promises';
import {encodeFixture} from '../wire/fixture.js';
import {pathToFileURL} from 'node:url';
import {IntakeService} from './service.js';
import {encode, type Examination} from '../wire/examination.js';
import {inspectVolume, pendingVolumes, readDesk, readReceiptFile, receiveExport} from './files.js';
import {type Receipt} from './receipts.js';

const EXAMPLE_LOT = 'LOT-2026-01';
const DEMO_EVENTS: Examination[] = [
  {action: 'open', lot: EXAMPLE_LOT, crop: 'wheat', grams: 900},
  {action: 'reading', lot: EXAMPLE_LOT, round: 1, metric: 'moisture', basisPoints: 1380},
  {action: 'reading', lot: EXAMPLE_LOT, round: 1, metric: 'foreignMatter', basisPoints: 80},
  {action: 'reading', lot: EXAMPLE_LOT, round: 1, metric: 'damaged', basisPoints: 400},
  {action: 'close', lot: EXAMPLE_LOT, round: 1},
  {action: 'retest', lot: EXAMPLE_LOT, round: 1, reason: '重新取样'},
  {action: 'reading', lot: EXAMPLE_LOT, round: 2, metric: 'moisture', basisPoints: 1220},
  {action: 'reading', lot: EXAMPLE_LOT, round: 2, metric: 'foreignMatter', basisPoints: 50},
  {action: 'reading', lot: EXAMPLE_LOT, round: 2, metric: 'damaged', basisPoints: 300},
  {action: 'close', lot: EXAMPLE_LOT, round: 2},
];

export async function demonstration() {
  const service = new IntakeService();
  const frames = DEMO_EVENTS.map((event, index) => encode(event, 17, index + 1));
  const duplicate = frames[2]!;
  const endOfFile = Buffer.concat([Buffer.from([0x09]), ...frames, duplicate]);
  const chunks: Buffer[] = [];
  for (let i = 0; i < endOfFile.length; i += 23) chunks.push(endOfFile.subarray(i, i + 23));
  const report = await service.ingest(chunks);
  const receipt = service.receipt(EXAMPLE_LOT);
  return {report, summary: service.summary(), lot: service.status(EXAMPLE_LOT), receipt,
          verification: service.verify(receipt)};
}

const USAGE = 'usage: demo | fixture JSONL EXPORT BATCH | inspect LEDGER ACTION | '
  + 'ingest LEDGER EXPORT [DECLARATION [VOLUME]] | pending LEDGER [BATCH] | list LEDGER | '
  + 'volume LEDGER BATCH [NUMBER] | status/receipt/evidence/coordinates LEDGER LOT | verify LEDGER JSON';

export async function run(argv: readonly string[]): Promise<unknown> {
  const [action, ledger, identifier, declaration, volume] = argv;
  if (action === 'demo' && argv.length === 1) return demonstration();
  if (action === 'fixture' && ledger && identifier && declaration && argv.length === 4) {
    const {buffer, declaration: header} = encodeFixture(await readFile(ledger,'utf8'), declaration);
    await writeFile(identifier, buffer, {flag:'wx'});
    return header;
  }
  if (action === 'inspect' && ledger && argv.length <= 5) {
    return (await readDesk(ledger)).inspect(argv.slice(2));
  }
  if (action === 'volume' && ledger && identifier && argv.length >= 3 && argv.length <= 4) {
    const number = declaration === undefined
      ? undefined
      : /^\d+$/.test(declaration) && Number(declaration) ? Number(declaration) : undefined;
    if (declaration !== undefined && number === undefined) throw new Error('volume number must be a positive integer');
    return inspectVolume(ledger, identifier, number);
  }
  if (action === 'pending' && ledger && argv.length <= 3) {
    const batches = await pendingVolumes(ledger);
    return identifier === undefined ? {volumes: batches}
      : {volumes: batches.filter(volume => volume.batch === identifier)};
  }
  const limit = action === 'ingest' ? 5 : action === 'handoff' ? 4 : 3;
  if (!ledger || argv.length > limit) throw new Error(USAGE);
  if (action === 'ingest' && identifier) {
    // Accept either `DECLARATION VOLUME` or `VOLUME DECLARATION`; a bare
    // integer can only be a volume number.
    let declarationPath = declaration;
    let volumeWord = volume;
    if (declarationPath !== undefined && /^\d+$/.test(declarationPath) && volumeWord !== undefined) {
      [declarationPath, volumeWord] = [volumeWord, declarationPath];
    }
    if (declarationPath === undefined && volumeWord !== undefined) {
      throw new Error('a volume number requires a declaration');
    }
    let requested: number | undefined;
    if (volumeWord !== undefined) {
      if (!/^\d+$/.test(volumeWord) || !Number(volumeWord)) throw new Error('volume number must be a positive integer');
      requested = Number(volumeWord);
    }
    return receiveExport(ledger, identifier, declarationPath as string, requested);
  }
  const service = await readDesk(ledger);
  if (action === 'handoff' && identifier) {
    return service.handoff(await readReceiptFile(identifier), declaration ? await readReceiptFile(declaration) : undefined);
  }
  if (action === 'list'  && !identifier) return {summary: service.summary(), lots: service.lots()};
  if (!identifier) throw new Error('this command requires a lot ID or receipt path');
  switch (action) {
    case 'status': return service.status(identifier);
    case 'receipt': return service.receipt(identifier);
    case 'evidence': return service.evidence(identifier);
    case 'coordinates': return service.coordinates(identifier);
    case 'verify': {
      const raw = await readReceiptFile(identifier);
      if (!raw || typeof raw !== 'object') return {state: 'invalid'};
      return {state: service.verify(raw as Receipt)};
    }
    default: throw new Error('unknown desk command');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2)).then(value => {
    process.stdout.write(JSON.stringify(value, null, 2) + '\n');
  }).catch((error: unknown) => {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
    process.exitCode = 1;
  });
}
