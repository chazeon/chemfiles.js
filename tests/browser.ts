import fs from 'fs';
import os from 'os';
import path from 'path';

import { Atom, FS, Frame, MemoryReader, MemoryWriter, Trajectory, lib, ready } from 'chemfiles';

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

// node only: names of the entries of the temporary directory
function tmpEntries(): string[] {
    return fs.readdirSync(os.tmpdir());
}

// node only: entries of the temporary directory which were not in `before`. Other
// processes may create entries in the same directory, so this is never compared
// to an exact listing.
function newTmpEntries(before: string[]): string[] {
    return tmpEntries().filter((name) => before.indexOf(name) === -1);
}

// node only: the directories created by chemfiles since `before`, which hold a
// file of `size` bytes
function ownedDirectories(before: string[], size: number): string[] {
    const tmp = os.tmpdir();
    return newTmpEntries(before).filter((name) => {
        if (name.indexOf('chemfiles-') !== 0) {
            return false;
        }
        const dir = path.join(tmp, name);
        return fs.readdirSync(dir).some((file) => fs.statSync(path.join(dir, file)).size === size);
    });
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
        assert.throws(
            () => new MemoryReader(TEST_XYZ_DATA, 'NOPE'),
            "can not find a format named 'NOPE'"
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
            const before = tmpEntries();
            assert.isFalse(fs.existsSync(file));

            const trajectory = new MemoryReader(TEST_XYZ_DATA, '', 'leak-check.xyz');
            assert.isFalse(fs.existsSync(file));
            assert.lengthOf(
                newTmpEntries(before).filter((name) => name.indexOf('leak-check') !== -1),
                0
            );

            const frame = new Frame();
            trajectory.read(frame);
            assert.equal(frame.size, 3);
            frame.delete();
            assert.isFalse(fs.existsSync(file));

            trajectory.close();
            assert.isFalse(fs.existsSync(file));
        });

        it('does not leave a temporary file behind when the format is unknown', () => {
            const before = tmpEntries();
            assert.throws(
                () => new MemoryReader(TEST_XYZ_DATA, 'NOPE'),
                "can not find a format named 'NOPE'"
            );
            assert.lengthOf(
                newTmpEntries(before).filter((name) => name.indexOf('chemfiles-') === 0),
                0
            );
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
        const before = IS_NODE ? tmpEntries() : [];

        const trajectory = new MemoryReader(content, 'TRR', 'water.trr');
        assert.equal(trajectory.path, 'water.trr');

        let directory = '';
        if (IS_NODE) {
            // the private file is in a new directory of its own, while the reader is open
            const owned = ownedDirectories(before, content.length);
            assert.lengthOf(owned, 1);
            directory = path.join(os.tmpdir(), owned[0]);
        }

        assert.equal(trajectory.size, 100);
        const frame = new Frame();
        trajectory.read(frame);
        assert.equal(frame.size, 297);

        frame.delete();
        trajectory.close();
        if (IS_NODE) {
            assert.isFalse(fs.existsSync(directory));
        }

        assert.doesNotThrow(() => trajectory.remove());
        assert.doesNotThrow(() => trajectory.remove());
    });
});

describe('MemoryReader edge cases', () => {
    before((done) => {
        ready(() => {
            setupDataFiles()
                .then(() => done())
                .catch((error) => done(error));
        });
    });

    it('fails to read data which is not in the format, and keeps working', () => {
        const garbage = new TextEncoder().encode('abc\n');
        assert.throws(() => {
            const trajectory = new MemoryReader(garbage, 'XYZ');
            const frame = new Frame();
            try {
                trajectory.read(frame);
            } finally {
                frame.delete();
                trajectory.close();
            }
        }, 'could not read the number of atoms for XYZ format');

        // the next readers work normally
        const reader = new MemoryReader(TEST_XYZ_DATA, 'XYZ');
        const frame = new Frame();
        reader.read(frame);
        assert.equal(frame.size, 3);
        frame.delete();
        reader.close();

        const trajectory = new Trajectory(path.join(DATA_ROOT, 'water.xyz'));
        assert.equal(trajectory.size, 100);
        trajectory.close();
    });

    it('reads empty data with a format: no frames, and reading fails', () => {
        const trajectory = new MemoryReader(new Uint8Array(0), 'XYZ');
        assert.equal(trajectory.size, 0);

        const frame = new Frame();
        assert.throws(() => trajectory.read(frame), 'it does not contain any frames');
        frame.delete();
        trajectory.close();
    });

    it('fails to read after close()', () => {
        const trajectory = new MemoryReader(TEST_XYZ_DATA, 'XYZ');
        const frame = new Frame();
        trajectory.close();

        assert.throwWith(
            () => trajectory.read(frame),
            'trying to access an object after calling delete()'
        );
        frame.delete();
    });

    it('reads data larger than the WASM heap', () => {
        // the data does not fit in the current heap, so the memory must grow
        const natoms = Math.ceil(lib.HEAPU8.length / 20) + 1000;
        const lines = [String(natoms), ''];
        for (let i = 0; i < natoms; i++) {
            lines.push(`C ${i}.5 0.25 0.125`);
        }
        const data = new TextEncoder().encode(lines.join('\n'));
        assert.isAbove(data.length, lib.HEAPU8.length);

        const trajectory = new MemoryReader(data, 'XYZ');
        const frame = new Frame();
        trajectory.read(frame);
        assert.equal(frame.size, natoms);
        assert.arrayEqual(frame.positions[natoms - 1], [natoms - 0.5, 0.25, 0.125], 1e-6);

        frame.delete();
        trajectory.close();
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
