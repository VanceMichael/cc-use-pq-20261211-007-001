import {FormatError, identifier, uint} from '../wire/bytes.js';
import {Checkpoint} from './checkpoint.js';
import {compareRounds, inspectBoundary, roundHistory} from '../lab/inspection.js';

function origin(first: string, second: string): {meter: number; serial: number} {
  if (!/^\d+$/.test(first) || !/^\d+$/.test(second)) {
    throw new FormatError('command', 'meter and serial must be decimal numbers');
  }
  const meter = uint(Number(first), 'meter');
  const serial = uint(Number(second), 'serial');
  if (!meter || !serial) throw new FormatError('origin', 'meter and serial must be nonzero');
  return {meter, serial};
}

function coordinates(checkpoint: Checkpoint, lot: string) {
  checkpoint.lot(lot);
  const sources = checkpoint.sourcesForLot(lot);
  const batches = [...new Set(sources.map(source => source.batch))].sort();
  return {
    lot,
    sources,
    batches: batches.map(batch => ({
      batch,
      receipt: checkpoint.batch(batch),
      sources: sources.filter(source => source.batch === batch),
    })),
  };
}

export function inspectDesk(checkpoint: Checkpoint, words: readonly string[]): unknown {
  const [action, first, second] = words;
  if (action === 'history' && first && !second) {
    return roundHistory(checkpoint.lot(identifier(first,'lot')));
  }
  if (action === 'compare' && first && second) {
    return compareRounds(checkpoint.lot(identifier(first,'first lot')), checkpoint.lot(identifier(second,'second lot')));
  }
  if (action === 'boundary' && first && second && /^\d+$/.test(second)) {
    return inspectBoundary(checkpoint.lot(identifier(first,'lot')), uint(Number(second),'margin',10000));
  }
  if (action === 'coordinates' && first && !second) {
    return coordinates(checkpoint, identifier(first,'lot'));
  }
  if (action === 'source' && first && second) {
    const {meter, serial} = origin(first, second);
    const stored = checkpoint.serial(meter, serial);
    return {
      meter,
      serial,
      state: stored ? stored.outcome.state : 'not-seen',
      ...(stored ? {digest: stored.digest, outcome: stored.outcome} : {}),
      sources: checkpoint.sourcesForFrame(meter, serial),
    };
  }
  if (action === 'serial' && first && second) {
    const {meter, serial} = origin(first, second);
    const stored = checkpoint.serial(meter,serial);
    return stored ? {meter,serial,...stored} : {meter,serial,state:'not-seen'};
  }
  throw new FormatError('command',
    'expected history LOT, compare LOT LOT, boundary LOT MARGIN, coordinates LOT, '
    + 'serial METER SERIAL or source METER SERIAL');
}
