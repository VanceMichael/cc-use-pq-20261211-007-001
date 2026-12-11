import {createHash} from 'node:crypto';
import {type FileHandle} from 'node:fs/promises';
import {FormatError} from '../wire/bytes.js';

const PREFIX = Buffer.from('{"body":');
const DIGEST_SUFFIX = Buffer.from(',"digest":"');
const ENVELOPE_END = Buffer.from('"}');
const DIGEST_BYTES = 64;
const CHUNK = 64 * 1024;

/**
 * A minimal forward-only scanner over a JSON document delivered in chunks.
 * It only understands the structure the ledger writes: an object whose first
 * two members are `version` and an array of entries, followed by optional
 * evidence arrays.  Values are handed back as raw text and parsed one at a
 * time, so a full ledger never becomes a single parse tree.
 */
class Scanner {
  private buffer = Buffer.alloc(0);
  private cursor = 0;
  private base = 0;
  private eof = false;
  /** Absolute position below which buffered bytes must be retained. */
  private pin = 0;

  constructor(private readonly input: FileHandle) {}

  private get remaining(): number {
    return this.buffer.length - (this.cursor - this.base);
  }

  private async fill(): Promise<void> {
    if (this.eof) return;
    // Rebasing to the cursor keeps the window small; `pin` protects the start
    // of a value that is still being read across a refill.
    const floor = Math.min(this.cursor, this.pin);
    if (floor > this.base) {
      this.buffer = this.buffer.subarray(floor - this.base);
      this.base = floor;
    }
    const chunk = Buffer.allocUnsafe(CHUNK);
    const {bytesRead} = await this.input.read(chunk, 0, CHUNK, null);
    if (!bytesRead) {
      this.eof = true;
      return;
    }
    this.buffer = this.buffer.length
      ? Buffer.concat([this.buffer, chunk.subarray(0, bytesRead)])
      : chunk.subarray(0, bytesRead);
  }

  private async ensure(count: number): Promise<void> {
    while (this.remaining < count && !this.eof) await this.fill();
    if (this.remaining < count) throw new FormatError('journal-json', 'the intake ledger ended unexpectedly');
  }

  async peek(): Promise<number> {
    await this.ensure(1);
    return this.buffer[this.cursor - this.base]!;
  }

  async take(count: number): Promise<Buffer> {
    await this.ensure(count);
    const value = Buffer.from(this.buffer.subarray(this.cursor - this.base,
                                                    this.cursor - this.base + count));
    this.cursor += count;
    return value;
  }

  async expect(literal: Buffer | string): Promise<void> {
    const bytes = typeof literal === 'string' ? Buffer.from(literal) : literal;
    const value = await this.take(bytes.length);
    if (!value.equals(bytes)) throw new FormatError('journal-json', 'the intake ledger has an unsupported layout');
  }

  /** Read one complete JSON value as raw text. */
  async value(): Promise<Buffer> {
    const first = await this.peek();
    if (first === 0x7b || first === 0x5b) return this.composite();
    return this.primitive();
  }

  private async primitive(): Promise<Buffer> {
    const first = await this.peek();
    const start = this.cursor;
    this.pin = start;
    try {
      return await this.primitiveFrom(first, start);
    } finally {
      this.pin = Math.max(this.pin, this.cursor);
    }
  }

  private async primitiveFrom(first: number, start: number): Promise<Buffer> {
    if (first === 0x22) {
      this.cursor += 1;
      let escaped = false;
      for (;;) {
        await this.ensure(1);
        const value = this.buffer[this.cursor - this.base]!;
        this.cursor += 1;
        if (escaped) escaped = false;
        else if (value === 0x5c) escaped = true;
        else if (value === 0x22) break;
      }
      return this.slice(start);
    }
    for (;;) {
      await this.ensure(1);
      const value = this.buffer[this.cursor - this.base]!;
      if (value === 0x2c || value === 0x5d || value === 0x7d) break;
      this.cursor += 1;
    }
    if (this.cursor === start) {
      throw new FormatError('journal-json', 'the intake ledger has a malformed value');
    }
    return this.slice(start);
  }

  /** Copy the bytes from absolute position `start` up to the cursor. */
  private slice(start: number): Buffer {
    if (start < this.base) {
      throw new FormatError('journal-json', 'the intake ledger value was released too early');
    }
    return Buffer.from(this.buffer.subarray(start - this.base, this.cursor - this.base));
  }

  private async composite(): Promise<Buffer> {
    await this.ensure(1);
    const start = this.cursor;
    this.pin = start;
    try {
      return await this.compositeFrom(start);
    } finally {
      this.pin = Math.max(this.pin, this.cursor);
    }
  }

  private async compositeFrom(start: number): Promise<Buffer> {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (;;) {
      await this.ensure(1);
      const value = this.buffer[this.cursor - this.base]!;
      this.cursor += 1;
      if (inString) {
        if (escaped) escaped = false;
        else if (value === 0x5c) escaped = true;
        else if (value === 0x22) inString = false;
      } else if (value === 0x22) inString = true;
      else if (value === 0x7b || value === 0x5b) depth += 1;
      else if (value === 0x7d || value === 0x5d) {
        depth -= 1;
        if (!depth) break;
      }
    }
    return this.slice(start);
  }

  async atEnd(): Promise<boolean> {
    if (this.remaining) return false;
    await this.fill();
    return !this.remaining;
  }
}

function parseValue(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString('utf8')) as unknown;
  } catch {
    throw new FormatError('journal-json', 'the intake ledger has malformed JSON: '
      + JSON.stringify(bytes.subarray(0, 40).toString('utf8')) + ' ... '
      + JSON.stringify(bytes.subarray(-20).toString('utf8')));
  }
}

export interface JournalSink {
  version(value: unknown): void;
  entry(value: unknown): void;
  batch(value: unknown): void;
  source(value: unknown): void;
}

/** Hash the stored body after checking the envelope's shape. */
async function bodyDigest(input: FileHandle, size: number): Promise<string> {
  const head = Buffer.alloc(PREFIX.length);
  await input.read(head, 0, head.length, 0);
  if (!head.equals(PREFIX)) throw new FormatError('journal-json', 'the intake ledger has an unsupported layout');
  const envelopeTail = DIGEST_SUFFIX.length + DIGEST_BYTES + ENVELOPE_END.length;
  const bodyLength = size - PREFIX.length - envelopeTail;
  if (bodyLength < 2) throw new FormatError('journal-json', 'the intake ledger is too short');
  const digest = createHash('sha256');
  let position = PREFIX.length;
  const end = PREFIX.length + bodyLength;
  while (position < end) {
    const length = Math.min(CHUNK, end - position);
    const chunk = Buffer.allocUnsafe(length);
    const {bytesRead} = await input.read(chunk, 0, length, position);
    if (!bytesRead) throw new FormatError('journal-json', 'the intake ledger ended unexpectedly');
    digest.update(chunk.subarray(0, bytesRead));
    position += bytesRead;
  }
  return digest.digest('hex');
}

/**
 * Stream the stored journal into `sink`.  The body is hashed in one quick
 * pass, then entries are parsed individually so peak memory is proportional
 * to the largest single entry rather than to the whole file.
 */
export async function readJournal(input: FileHandle, size: number, sink: JournalSink): Promise<void> {
  const storedDigest = await bodyDigest(input, size);
  const scanner = new Scanner(input);
  await scanner.expect(PREFIX);
  await scanner.expect('{');
  const firstKey = parseValue(await scanner.value());
  if (firstKey !== 'version') throw new FormatError('journal-version', 'the intake ledger has an unsupported format');
  await scanner.expect(':');
  sink.version(parseValue(await scanner.value()));
  await scanner.expect(',');
  const secondKey = parseValue(await scanner.value());
  if (secondKey !== 'entries') throw new FormatError('journal-version', 'the intake ledger has an unsupported format');
  await scanner.expect(':[');
  if (await scanner.peek() !== 0x5d) {
    for (;;) {
      sink.entry(parseValue(await scanner.value()));
      const separator = await scanner.peek();
      if (separator === 0x5d) break;
      if (separator !== 0x2c) throw new FormatError('journal-version', 'the intake ledger has malformed entries');
      await scanner.expect(',');
    }
  }
  await scanner.expect(']');
  for (;;) {
    const separator = await scanner.peek();
    if (separator === 0x7d) break;
    if (separator !== 0x2c) throw new FormatError('journal-version', 'the intake ledger has malformed evidence');
    await scanner.expect(',');
    const key = parseValue(await scanner.value());
    if (key !== 'batches' && key !== 'sources') {
      throw new FormatError('journal-version', 'the intake ledger has unknown evidence');
    }
    await scanner.expect(':[');
    if (await scanner.peek() !== 0x5d) {
      for (;;) {
        const value = parseValue(await scanner.value());
        if (key === 'batches') sink.batch(value);
        else sink.source(value);
        const next = await scanner.peek();
        if (next === 0x5d) break;
        if (next !== 0x2c) throw new FormatError('journal-version', 'the intake ledger has malformed evidence');
        await scanner.expect(',');
      }
    }
    await scanner.expect(']');
  }
  await scanner.expect('}');
  await scanner.expect(DIGEST_SUFFIX);
  const written = (await scanner.take(DIGEST_BYTES)).toString('ascii');
  await scanner.expect(ENVELOPE_END);
  if (!(await scanner.atEnd())) throw new FormatError('journal-json', 'the intake ledger has trailing data');
  if (written !== storedDigest) {
    throw new FormatError('journal-digest', 'the intake ledger does not match its stored digest');
  }
}

export interface JournalSource {
  version: unknown;
  entries: Iterable<unknown>;
  batches?: Iterable<unknown>;
  sources?: Iterable<unknown>;
}

/** Serialise a journal to a file handle in bounded chunks. */
export async function writeJournal(output: FileHandle, source: JournalSource): Promise<number> {
  const digest = createHash('sha256');
  let written = 0;
  const parts: string[] = [];
  const flush = async () => {
    if (!parts.length) return;
    const bytes = Buffer.from(parts.splice(0).join(''), 'utf8');
    digest.update(bytes);
    written += bytes.length;
    await output.write(bytes);
  };
  const push = async (text: string) => {
    parts.push(text);
    if (parts.length >= 128) await flush();
  };
  // The stored digest covers the body object only, not the envelope prefix.
  await output.write(PREFIX);
  written += PREFIX.length;
  await push('{"version":');
  await push(JSON.stringify(source.version));
  await push(',"entries":[');
  let lead = '';
  for (const entry of source.entries) {
    await push(lead);
    await push(JSON.stringify(entry));
    lead = ',';
  }
  await push(']');
  for (const [key, values] of [['batches', source.batches], ['sources', source.sources]] as const) {
    if (!values) continue;
    await push(',"' + key + '":[');
    lead = '';
    for (const value of values) {
      await push(lead);
      await push(JSON.stringify(value));
      lead = ',';
    }
    await push(']');
  }
  await push('}');
  await flush();
  const bodyDigest = digest.digest('hex');
  const tail = Buffer.from(',"digest":"' + bodyDigest + '"}', 'utf8');
  await output.write(tail);
  return written + tail.length;
}
