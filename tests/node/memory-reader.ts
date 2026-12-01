import zlib from 'zlib';

import { Frame, MemoryReader, ready } from 'chemfiles';

import { assert } from '../utils';

// kept in its own file: it needs `zlib`, which the browser tests can not bundle
describe('MemoryReader with compressed data', () => {
    before((done) => {
        ready(() => done());
    });

    it('guesses the compression from the filename, and reads from memory', () => {
        const xyz = new TextEncoder().encode(`3

C 0 0 0
O 0 0 -1
O 0 0 1
`);
        const compressed = zlib.gzipSync(xyz);

        const trajectory = new MemoryReader(compressed, '', 'x.xyz.gz');
        assert.equal(trajectory.path, 'x.xyz.gz');

        const frame = new Frame();
        trajectory.read(frame);
        assert.equal(frame.size, 3);

        frame.delete();
        trajectory.close();
    });
});
