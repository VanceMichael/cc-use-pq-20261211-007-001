/**
 * Coordinates for bytes that were delivered in more than one volume.
 *
 * A span always refers to the reassembled export.  `segments` maps the span
 * back to the volume files that supplied it, so a reviewer can walk the
 * original media one verified volume at a time.
 */
export interface VolumeExtent {
  number: number;
  byteLength: number;
}

export interface VolumeSegment {
  volume: number;
  offset: number;
  bytes: number;
}

export interface SourceSpan {
  offset: number;
  bytes: number;
  volume: number;
  volumeOffset: number;
  segments: VolumeSegment[];
}

interface PlacedExtent extends VolumeExtent {
  start: number;
}

/**
 * Immutable offset map for a set of volumes in delivery order (ascending
 * volume number).  The layout is only constructed after the individual
 * volumes have been checked against the declaration.
 */
export class VolumeLayout {
  private readonly placed: PlacedExtent[];
  readonly byteLength: number;

  constructor(volumes: readonly VolumeExtent[]) {
    const sorted = [...volumes].sort((a, b) => a.number - b.number);
    let start = 0;
    this.placed = sorted.map(volume => {
      const placed = {...volume, start};
      start += volume.byteLength;
      return placed;
    });
    this.byteLength = start;
  }

  /** The volume containing `offset`, with the offset local to that volume. */
  volumeAt(offset: number): {volume: number; offset: number} | undefined {
    if (!Number.isInteger(offset) || offset < 0 || offset > this.byteLength) return undefined;
    if (!this.placed.length) return undefined;
    if (offset === this.byteLength) {
      const last = this.placed.at(-1)!;
      return {volume: last.number, offset: last.byteLength};
    }
    let low = 0;
    let high = this.placed.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >>> 1;
      if (this.placed[middle]!.start <= offset) low = middle;
      else high = middle - 1;
    }
    const extent = this.placed[low]!;
    return {volume: extent.number, offset: offset - extent.start};
  }

  /** Map a byte range to one segment per volume it touches. */
  locate(offset: number, bytes = 1): SourceSpan | undefined {
    if (!Number.isSafeInteger(offset) || offset < 0
        || !Number.isSafeInteger(bytes) || bytes < 0
        || offset + bytes > this.byteLength) {
      return undefined;
    }
    const first = this.volumeAt(offset);
    if (!first) return undefined;
    const segments: VolumeSegment[] = [];
    if (!bytes) {
      segments.push({volume: first.volume, offset: first.offset, bytes: 0});
    } else {
      let remaining = bytes;
      let cursor = offset;
      for (const extent of this.placed) {
        if (remaining <= 0) break;
        const end = extent.start + extent.byteLength;
        if (cursor >= end) continue;
        const begin = Math.max(cursor, extent.start);
        const take = Math.min(end, cursor + remaining) - begin;
        if (take <= 0) continue;
        segments.push({volume: extent.number, offset: begin - extent.start, bytes: take});
        cursor += take;
        remaining -= take;
      }
    }
    return {
      offset,
      bytes,
      volume: first.volume,
      volumeOffset: first.offset,
      segments,
    };
  }
}
