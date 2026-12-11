import assert from 'node:assert/strict';
import {test} from 'node:test';
import {VolumeLayout} from '../src/wire/source.js';
import {validateDeclaration} from '../src/wire/export.js';

test('a span that crosses a volume boundary names both verified volumes', () => {
  const layout = new VolumeLayout([{number: 1, byteLength: 10}, {number: 2, byteLength: 10}]);
  assert.equal(layout.byteLength, 20);
  assert.deepEqual(layout.volumeAt(0), {volume: 1, offset: 0});
  assert.deepEqual(layout.volumeAt(10), {volume: 2, offset: 0});
  assert.deepEqual(layout.volumeAt(20), {volume: 2, offset: 10});
  assert.equal(layout.volumeAt(21), undefined);
  const span = layout.locate(8, 6);
  assert.ok(span);
  assert.equal(span.volume, 1);
  assert.equal(span.volumeOffset, 8);
  assert.deepEqual(span.segments, [
    {volume: 1, offset: 8, bytes: 2},
    {volume: 2, offset: 0, bytes: 4},
  ]);
});

test('volume numbering chooses the written order, not the arrival order', () => {
  const layout = new VolumeLayout([{number: 3, byteLength: 4}, {number: 1, byteLength: 6}, {number: 2, byteLength: 5}]);
  assert.equal(layout.byteLength, 15);
  assert.deepEqual(layout.volumeAt(0), {volume: 1, offset: 0});
  assert.deepEqual(layout.volumeAt(6), {volume: 2, offset: 0});
  assert.deepEqual(layout.volumeAt(11), {volume: 3, offset: 0});
  assert.deepEqual(layout.locate(7, 1), {
    offset: 7, bytes: 1, volume: 2, volumeOffset: 1,
    segments: [{volume: 2, offset: 1, bytes: 1}],
  });
});

test('an empty layout and zero-length spans stay well defined', () => {
  const empty = new VolumeLayout([]);
  assert.equal(empty.byteLength, 0);
  assert.equal(empty.volumeAt(0), undefined);
  assert.equal(empty.locate(0, 0), undefined);
  const layout = new VolumeLayout([{number: 7, byteLength: 3}]);
  assert.deepEqual(layout.locate(3, 0), {
    offset: 3, bytes: 0, volume: 7, volumeOffset: 3,
    segments: [{volume: 7, offset: 3, bytes: 0}],
  });
  assert.equal(layout.locate(4, 0), undefined);
  assert.equal(layout.locate(2, 2), undefined);
  assert.equal(layout.locate(-1, 1), undefined);
});

test('split declarations keep their printed volume numbers and reject contradictions', () => {
  const core = {batch: 'S-1', byteLength: 100, contentDigest: 'a'.repeat(64), meters: [4], expectedLots: []};
  assert.deepEqual(validateDeclaration({...core, volumeCount: 3}).volumeCount, 3);
  const listed = validateDeclaration({...core, volumes: [
    {number: 2, byteLength: 40}, {number: 1, byteLength: 60},
  ]});
  assert.deepEqual(listed.volumes, [{number: 1, byteLength: 60}, {number: 2, byteLength: 40}]);
  assert.equal(validateDeclaration({...core, volume: 1}).volume, 1);
  assert.throws(() => validateDeclaration({...core, volumes: [{number: 2}, {number: 2}]}), {code: 'declaration'});
  assert.throws(() => validateDeclaration({...core, volumeCount: 2, volumes: [1, 2, 3]}), {code: 'declaration'});
  assert.throws(() => validateDeclaration({...core, volume: 5, volumeCount: 2}), {code: 'declaration'});
  assert.throws(() => validateDeclaration({...core, volumes: [
    {number: 1, byteLength: 60}, {number: 2, byteLength: 30},
  ]}), {code: 'declaration'});
  assert.throws(() => validateDeclaration({...core, volumes: [{number: 1, byteLength: 0}]}), {code: 'declaration'});
  assert.throws(() => validateDeclaration({...core, volumes: [{number: 1, mystery: 1}]}), {code: 'schema'});
  assert.throws(() => validateDeclaration({...core, volumeCount: 0}), {code: 'declaration'});
  assert.throws(() => validateDeclaration({...core, volume: 0}), {code: 'declaration'});
});
