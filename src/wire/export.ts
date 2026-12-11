import {createHash} from 'node:crypto';
import {FormatError, identifier, uint} from './bytes.js';

export interface DeclaredVolume {
  number: number;
  byteLength?: number;
  contentDigest?: string;
}

export interface ExportDeclaration {
  batch: string;
  byteLength: number;
  contentDigest: string;
  meters: number[];
  expectedLots: string[];
  /** Volume numbers, or per-volume facts, exactly as printed on the slip. */
  volumes?: Array<number | DeclaredVolume>;
  /** Alternative wording for "this export was cut into N volumes". */
  volumeCount?: number;
  /** The volume carried by this particular file, when the slip names it. */
  volume?: number;
}

const REQUIRED = ['batch', 'byteLength', 'contentDigest', 'meters', 'expectedLots'] as const;
const OPTIONAL = ['volumes', 'volumeCount', 'volume'] as const;
const VOLUME_KEYS = ['number', 'byteLength', 'contentDigest'] as const;

function declarationKeys(value: Record<string, unknown>): void {
  const allowed = new Set<string>([...REQUIRED, ...OPTIONAL]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new FormatError('schema', 'export declaration contains an unknown field: ' + key);
    }
  }
  for (const key of REQUIRED) {
    if (!Object.hasOwn(value, key)) {
      throw new FormatError('schema', 'export declaration is missing ' + key);
    }
  }
}

function digest(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    throw new FormatError('declaration', label + ' must be a lowercase SHA-256 digest');
  }
  return value;
}

/**
 * The volume numbers the whole export is made of.  A slip may print the
 * numbers themselves, a volume count, or (for a one-volume slip) only the
 * number of the volume in hand.
 */
export function expectedVolumes(declaration: ExportDeclaration): number[] {
  if (declaration.volumes !== undefined) {
    if (typeof declaration.volumes === 'number') {
      return Array.from({length: declaration.volumes}, (_, index) => index + 1);
    }
    return declaration.volumes.map(volume => typeof volume === 'number' ? volume : volume.number);
  }
  if (declaration.volumeCount !== undefined) {
    return Array.from({length: declaration.volumeCount}, (_, index) => index + 1);
  }
  if (declaration.volume !== undefined) return [declaration.volume];
  return [];
}

export function declaredVolume(declaration: ExportDeclaration, number: number): DeclaredVolume | undefined {
  if (!Array.isArray(declaration.volumes)) return undefined;
  return declaration.volumes.find(volume => typeof volume !== 'number' && volume.number === number) as
    DeclaredVolume | undefined;
}

/** True when the slip describes a split export rather than one whole file. */
export function isSplit(declaration: ExportDeclaration): boolean {
  if (declaration.volumes !== undefined) {
    return typeof declaration.volumes === 'number' ? declaration.volumes > 1 : declaration.volumes.length > 1;
  }
  return declaration.volumeCount !== undefined || declaration.volume !== undefined;
}

function parseVolumes(value: unknown, byteLength: number): Array<number | DeclaredVolume> | number {
  if (typeof value === 'number') {
    const count = uint(value, 'volume count', 4096);
    if (!count) throw new FormatError('declaration', 'an export must have at least one volume');
    if (!byteLength) throw new FormatError('declaration', 'an empty export cannot declare volumes');
    return count;
  }
  if (!Array.isArray(value) || !value.length || value.length > 4096) {
    throw new FormatError('declaration', 'volumes must be a count or an array of 1 to 4096 entries');
  }
  const seen = new Set<number>();
  const parsed: Array<number | DeclaredVolume> = [];
  for (const entry of value) {
    if (typeof entry === 'number') {
      const number = uint(entry, 'volume number', 0xffff_ffff);
      if (!number) throw new FormatError('declaration', 'volume numbers begin at one');
      if (seen.has(number)) throw new FormatError('declaration', 'volume numbers must be unique');
      seen.add(number);
      parsed.push(number);
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new FormatError('declaration', 'each volume entry must be a number or an object');
    }
    const volume = entry as Record<string, unknown>;
    for (const key of Object.keys(volume)) {
      if (!(VOLUME_KEYS as readonly string[]).includes(key)) {
        throw new FormatError('schema', 'volume entry contains an unknown field: ' + key);
      }
    }
    if (typeof volume.number !== 'number') {
      throw new FormatError('declaration', 'every volume entry needs a numeric number');
    }
    const number = uint(volume.number, 'volume number', 0xffff_ffff);
    if (!number) throw new FormatError('declaration', 'volume numbers begin at one');
    if (seen.has(number)) throw new FormatError('declaration', 'volume numbers must be unique');
    seen.add(number);
    const item: DeclaredVolume = {number};
    if (volume.byteLength !== undefined) {
      if (typeof volume.byteLength !== 'number') {
        throw new FormatError('declaration', 'volume byteLength must be a number');
      }
      const length = uint(volume.byteLength, 'volume byte length', byteLength);
      if (!length) throw new FormatError('declaration', 'a volume cannot be empty');
      item.byteLength = length;
    }
    if (volume.contentDigest !== undefined) item.contentDigest = digest(volume.contentDigest, 'volume digest');
    parsed.push(item);
  }
  parsed.sort((left, right) => {
    const a = typeof left === 'number' ? left : left.number;
    const b = typeof right === 'number' ? right : right.number;
    return a - b;
  });
  return parsed;
}

export function validateDeclaration(input: unknown): ExportDeclaration {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new FormatError('declaration', 'export declaration must be a JSON object');
  }
  const value = input as Record<string, unknown>;
  declarationKeys(value);
  if (typeof value.batch !== 'string') throw new FormatError('declaration', 'batch must be a string');
  const batch = identifier(value.batch, 'batch');
  if (typeof value.byteLength !== 'number') throw new FormatError('declaration', 'byteLength must be a number');
  const byteLength = uint(value.byteLength, 'export byte length', 32 * 1024 * 1024);
  const contentDigest = digest(value.contentDigest, 'contentDigest');
  if (!Array.isArray(value.meters) || !value.meters.length || value.meters.length > 256) {
    throw new FormatError('declaration', 'a declaration must identify between 1 and 256 meters');
  }
  if (!Array.isArray(value.expectedLots) || value.expectedLots.length > 4096) {
    throw new FormatError('declaration', 'expectedLots must be an array of at most 4096 IDs');
  }
  const meters = value.meters.map((meter: unknown) => {
    if (typeof meter !== 'number' || !meter) throw new FormatError('declaration', 'invalid meter in declaration');
    return uint(meter, 'meter');
  });
  const expectedLots = value.expectedLots.map((lot: unknown) => {
    if (typeof lot !== 'string') throw new FormatError('declaration', 'invalid lot in declaration');
    return identifier(lot, 'lot');
  });
  if (new Set(meters).size !== meters.length || new Set(expectedLots).size !== expectedLots.length) {
    throw new FormatError('declaration', 'declared meters and lots must not contain duplicates');
  }
  if (!byteLength && expectedLots.length) {
    throw new FormatError('declaration', 'an empty export cannot declare samples');
  }

  const declaration: ExportDeclaration = {
    batch,
    byteLength,
    contentDigest,
    meters: meters.sort((a, b) => a - b),
    expectedLots: expectedLots.sort(),
  };

  let volumeNumbers: number[] | undefined;
  if (value.volumes !== undefined) {
    const volumes = parseVolumes(value.volumes, byteLength);
    if (typeof volumes === 'number') declaration.volumeCount = volumes;
    else declaration.volumes = volumes;
    volumeNumbers = typeof volumes === 'number'
      ? Array.from({length: volumes}, (_, index) => index + 1)
      : volumes.map(entry => typeof entry === 'number' ? entry : entry.number);
  }
  if (value.volumeCount !== undefined) {
    if (typeof value.volumeCount !== 'number') {
      throw new FormatError('declaration', 'volumeCount must be a number');
    }
    const count = uint(value.volumeCount, 'volume count', 4096);
    if (!count) throw new FormatError('declaration', 'an export must have at least one volume');
    if (!byteLength) throw new FormatError('declaration', 'an empty export cannot declare volumes');
    if (declaration.volumeCount !== undefined && declaration.volumeCount !== count) {
      throw new FormatError('declaration', 'volumeCount disagrees with the listed volumes');
    }
    if (volumeNumbers !== undefined && volumeNumbers.length !== count) {
      throw new FormatError('declaration', 'volumeCount disagrees with the listed volume numbers');
    }
    declaration.volumeCount = count;
    volumeNumbers ??= Array.from({length: count}, (_, index) => index + 1);
  }
  if (value.volume !== undefined) {
    if (typeof value.volume !== 'number') throw new FormatError('declaration', 'volume must be a number');
    const volume = uint(value.volume, 'volume number');
    if (!volume) throw new FormatError('declaration', 'volume numbers begin at one');
    if (volumeNumbers !== undefined && !volumeNumbers.includes(volume)) {
      throw new FormatError('declaration', 'the submitted volume is not part of the declared export');
    }
    if (volumeNumbers === undefined) volumeNumbers = [volume];
    declaration.volume = volume;
  }
  if (declaration.volumeCount === undefined && declaration.volumes === undefined
      && declaration.volume !== undefined) {
    declaration.volumeCount = 1;
  }

  if (declaration.volumes !== undefined) {
    const entries = declaration.volumes;
    if (entries.every(entry => typeof entry !== 'number' && entry.byteLength !== undefined)) {
      const total = (entries as DeclaredVolume[])
        .reduce((sum, entry) => sum + entry.byteLength!, 0);
      if (total !== byteLength) {
        throw new FormatError('declaration', 'declared volume lengths do not add up to the export length');
      }
    }
  }
  return declaration;
}

export class ExportVerification {
  private readonly digest = createHash('sha256');
  private bytes = 0;
  constructor(readonly declaration: ExportDeclaration) {}

  observe(chunk: Uint8Array): void {
    this.bytes += chunk.byteLength;
    if (this.bytes > this.declaration.byteLength) {
      throw new FormatError('export-size', 'export contains more bytes than declared');
    }
    this.digest.update(chunk);
  }

  finish(): void {
    if (this.bytes !== this.declaration.byteLength) {
      throw new FormatError('export-size', 'export ended before the declared length');
    }
    if (this.digest.digest('hex') !== this.declaration.contentDigest) {
      throw new FormatError('export-digest', 'export does not match the declared digest');
    }
  }

  allows(meter: number): boolean {
    return this.declaration.meters.includes(meter);
  }
}
