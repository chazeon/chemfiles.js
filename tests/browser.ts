import fs from 'fs';
import os from 'os';
import path from 'path';

import { Atom, FS, Frame, MemoryReader, MemoryWriter, ready } from 'chemfiles';

import { DATA_ROOT, setupDataFiles } from './data';
import { assert } from './utils';

const IS_NODE =
    typeof process === 'object' &&
    typeof process.versions === 'object' &&
    typeof process.versions.node === 'string';

const TEST_XYZ_DATA = new TextEncoder().encode(`3

C 0 0 0
O 0 0 -1
O 0 0 1
`);

const OTHER_XYZ_DATA = new TextEncoder().encode(`2

C 0 0 0
H 0 0 1
`);

// node only: names of the temporary files and directories created by chemfiles
function chemfilesTemporaries(): string[] {
    return fs
        .readdirSync(os.tmpdir())
        .filter((name) => name.startsWith('chemfiles-'))
        .sort();
}

describe('MemoryReader', () => {
    before((done) => {
        ready(() => done());
    });

    it('works with a format', () => {
        const trajectory = new MemoryReader(TEST_XYZ_DATA, 'XYZ');
        const frame = new Frame();

        trajectory.read(frame);
        assert.equal(frame.size, 3);

        trajectory.remove();
        frame.delete();
    });

    it('works with a path', () => {
        const trajectory = new MemoryReader(TEST_XYZ_DATA, '', 'test.xyz');
        const frame = new Frame();

        trajectory.read(frame);
        assert.equal(frame.size, 3);

        trajectory.remove();
        frame.delete();
    });

    it('works with both', () => {
        const trajectory = new MemoryReader(TEST_XYZ_DATA, 'XYZ', 'test.unknown');
        const frame = new Frame();

        trajectory.read(frame);
        assert.equal(frame.size, 3);

        trajectory.remove();
        frame.delete();
    });

    it('fails without format & path', () => {
        assert.throwWith(
            () => new MemoryReader(new Uint8Array()),
            'Either format or filename is required to create a MemoryReader'
        );
    });

    it('keeps the filename as path, and returns a copy of the data', () => {
        const trajectory = new MemoryReader(TEST_XYZ_DATA, '', 'test.xyz');
        assert.equal(trajectory.path, 'test.xyz');

        const content = trajectory.asUint8Array();
        assert.equal(new TextDecoder().decode(content), new TextDecoder().decode(TEST_XYZ_DATA));

        // changing the copy does not change the data of the reader
        content[0] = 0;
        assert.equal(
            new TextDecoder().decode(trajectory.asUint8Array()),
            new TextDecoder().decode(TEST_XYZ_DATA)
        );

        trajectory.close();
        assert.throwWith(
            () => trajectory.asUint8Array(),
            'MemoryReader is closed, its content is not available anymore'
        );
    });

    it('has an empty path without a filename', () => {
        const trajectory = new MemoryReader(TEST_XYZ_DATA, 'XYZ');
        assert.equal(trajectory.path, '');
        trajectory.remove();
    });

    it('remove() can be called after close(), several times', () => {
        const trajectory = new MemoryReader(TEST_XYZ_DATA, 'XYZ');
        trajectory.close();

        assert.doesNotThrow(() => trajectory.remove());
        assert.doesNotThrow(() => trajectory.remove());
    });

    it('fails with an unknown format', () => {
        assert.throwWith(
            () => new MemoryReader(TEST_XYZ_DATA, 'NOPE'),
            "can not find a format named 'NOPE', did you mean 'MOL2' or 'TPR'?"
        );
    });

    it('readers with the same filename do not share their data', () => {
        const first = new MemoryReader(TEST_XYZ_DATA, '', 'same.xyz');
        const second = new MemoryReader(OTHER_XYZ_DATA, '', 'same.xyz');
        const frame = new Frame();

        // both readers are open at the same time, each reads its own data
        second.read(frame);
        assert.equal(frame.size, 2);

        first.read(frame);
        assert.equal(frame.size, 3);

        frame.delete();
        first.remove();
        second.remove();
    });

    if (IS_NODE) {
        it('does not write the data to a file in the temporary directory', () => {
            const file = path.join(os.tmpdir(), 'leak-check.xyz');
            const temporaries = chemfilesTemporaries();
            assert.isFalse(fs.existsSync(file));

            const trajectory = new MemoryReader(TEST_XYZ_DATA, '', 'leak-check.xyz');
            assert.isFalse(fs.existsSync(file));
            assert.deepEqual(chemfilesTemporaries(), temporaries);

            const frame = new Frame();
            trajectory.read(frame);
            assert.equal(frame.size, 3);
            frame.delete();
            assert.isFalse(fs.existsSync(file));

            trajectory.close();
            assert.isFalse(fs.existsSync(file));
            assert.deepEqual(chemfilesTemporaries(), temporaries);
        });

        it('does not leave a temporary file behind when the format is unknown', () => {
            const temporaries = chemfilesTemporaries();
            assert.throwWith(
                () => new MemoryReader(TEST_XYZ_DATA, 'NOPE'),
                "can not find a format named 'NOPE', did you mean 'MOL2' or 'TPR'?"
            );
            assert.deepEqual(chemfilesTemporaries(), temporaries);
        });
    }
});

describe('MemoryReader for formats without in-memory I/O', () => {
    before((done) => {
        ready(() => {
            setupDataFiles()
                .then(() => done())
                .catch((error) => done(error));
        });
    });

    it('reads TRR files from a private file, removed on close', () => {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
        const content = FS.readFile(path.join(DATA_ROOT, 'water.trr'), { encoding: 'binary' });
        const temporaries = IS_NODE ? chemfilesTemporaries() : [];

        const trajectory = new MemoryReader(content, 'TRR', 'water.trr');
        assert.equal(trajectory.path, 'water.trr');
        if (IS_NODE) {
            // the file is in a new directory of its own while the reader is open
            assert.equal(chemfilesTemporaries().length, temporaries.length + 1);
        }

        assert.equal(trajectory.size, 100);
        const frame = new Frame();
        trajectory.read(frame);
        assert.equal(frame.size, 297);

        frame.delete();
        trajectory.close();
        if (IS_NODE) {
            assert.deepEqual(chemfilesTemporaries(), temporaries);
        }

        assert.doesNotThrow(() => trajectory.remove());
        assert.doesNotThrow(() => trajectory.remove());
    });
});

let EXAMPLE_FRAME: Frame;
const EXPECTED_XYZ = `2
Properties=species:S:1:pos:R:3
C 1 2 3
C 5 6 7
`;

describe('MemoryWriter', () => {
    before((done) => {
        ready(() => {
            EXAMPLE_FRAME = new Frame();
            const atom = new Atom('C');
            EXAMPLE_FRAME.addAtom(atom, [1, 2, 3]);
            EXAMPLE_FRAME.addAtom(atom, [5, 6, 7]);
            atom.delete();

            done();
        });
    });

    after(() => EXAMPLE_FRAME.delete());

    it('works with a format', () => {
        const trajectory = new MemoryWriter('XYZ');

        trajectory.write(EXAMPLE_FRAME);
        trajectory.close();

        const data = new TextDecoder().decode(trajectory.asUint8Array());
        assert.equal(data, EXPECTED_XYZ);

        trajectory.remove();
    });

    it('works with a path', () => {
        const trajectory = new MemoryWriter('', 'test.xyz');
        const path = trajectory.path;

        trajectory.write(EXAMPLE_FRAME);
        trajectory.close();

        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
        const content = FS.readFile(path, { encoding: 'binary' });
        const data = new TextDecoder().decode(content);
        assert.equal(data, EXPECTED_XYZ);

        trajectory.remove();
    });

    it('works with both', () => {
        const trajectory = new MemoryWriter('XYZ', 'test.unknown');
        const path = trajectory.path;

        trajectory.write(EXAMPLE_FRAME);
        trajectory.close();

        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
        const content = FS.readFile(path, { encoding: 'binary' });
        const data = new TextDecoder().decode(content);
        assert.equal(data, EXPECTED_XYZ);

        trajectory.remove();
    });

    it('fails without format & path', () => {
        assert.throwWith(
            () => new MemoryWriter(''),
            'Either format or filename is required to create a MemoryWriter'
        );
    });
});
