// Benchmark for reading XTC files through chemfiles.js.
//
// For each run, this measures:
//  - openCountMs: `new Trajectory(file)` plus `trajectory.size`, which reads the
//    XTC frame index (the first pass over the file);
//  - decodeMs: a loop over every frame with `trajectory.readAt(i, frame)` into a
//    single reused Frame, plus access to `frame.positions`. One value is summed
//    into a sink so the reads cannot be optimized away.
//
// Each run opens the file again, so the open cost is not amortized. The output
// is one JSON line per run, then one JSON line with the median of each timing.
//
// usage: ts-node scripts/bench-xtc.ts <file> [--repeat N]

import path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const chemfiles = require(path.join(
    __dirname,
    '..',
    'dist',
    'chemfiles.js'
)) as typeof import('../dist/chemfiles');

interface RunResult {
    openCountMs: number;
    decodeMs: number;
    decodePerFrameMs: number;
    frames: number;
    atoms: number;
}

function usage(): never {
    // eslint-disable-next-line no-console
    console.error('usage: ts-node scripts/bench-xtc.ts <file> [--repeat N]');
    process.exit(1);
}

function parseArgs(argv: string[]): { file: string; repeat: number } {
    let file: string | undefined;
    let repeat = 3;
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--repeat') {
            const value = Number(argv[i + 1]);
            if (argv[i + 1] === undefined || !Number.isInteger(value) || value <= 0) {
                usage();
            }
            repeat = value;
            i++;
        } else if (file === undefined && !argv[i].startsWith('--')) {
            file = argv[i];
        } else {
            usage();
        }
    }
    if (file === undefined) {
        usage();
    }
    return { file, repeat };
}

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function runOnce(file: string): RunResult {
    let sink = 0;

    const openStart = performance.now();
    const trajectory = new chemfiles.Trajectory(file);
    const frames = trajectory.size;
    const openCountMs = performance.now() - openStart;

    const frame = new chemfiles.Frame();
    const decodeStart = performance.now();
    for (let i = 0; i < frames; i++) {
        trajectory.readAt(i, frame);
        const positions = frame.positions;
        sink += positions[0][0];
    }
    const decodeMs = performance.now() - decodeStart;
    const atoms = frame.size;

    frame.delete();
    trajectory.close();

    if (!Number.isFinite(sink)) {
        throw new Error('non-finite position sum, the reads are broken');
    }

    return {
        atoms,
        decodeMs,
        decodePerFrameMs: decodeMs / frames,
        frames,
        openCountMs,
    };
}

async function main(): Promise<void> {
    const { file, repeat } = parseArgs(process.argv.slice(2));
    await chemfiles.ready();

    const runs: RunResult[] = [];
    for (let r = 0; r < repeat; r++) {
        const result = runOnce(file);
        runs.push(result);
        // eslint-disable-next-line no-console
        console.log(JSON.stringify({ file, ...result }));
    }

    const summary = {
        atoms: runs[0].atoms,
        decodeMs: median(runs.map((r) => r.decodeMs)),
        decodePerFrameMs: median(runs.map((r) => r.decodePerFrameMs)),
        file,
        frames: runs[0].frames,
        openCountMs: median(runs.map((r) => r.openCountMs)),
    };
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ median: true, repeat, ...summary }));
}

main().catch((error: unknown) => {
    // eslint-disable-next-line no-console
    console.error(error);
    process.exit(1);
});
