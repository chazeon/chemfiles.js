/* eslint-disable */
// Measurement worker, loaded as a module worker by page.html. It opens the File
// with BlobReader, counts the frames, then decodes all of them. The measurements
// are the same as the ones of the gemmy harness (see bench-web.ts for usage).
// Like the other browser workers of tests/worker, it is not type-checked.

// Count the calls and bytes of FileReaderSync.readAsArrayBuffer, which is what
// BlobReader uses to read the File
const frs = { calls: 0, bytes: 0, ms: 0 };
const origFR = FileReaderSync.prototype.readAsArrayBuffer;
FileReaderSync.prototype.readAsArrayBuffer = function (b) {
    const t = performance.now();
    const r = origFR.call(this, b);
    frs.calls++;
    frs.bytes += r.byteLength;
    frs.ms += performance.now() - t;
    return r;
};

onmessage = async ({ data: { file, format, chemUrl } }) => {
    const out = {};
    let t = performance.now();
    const chem = await import(chemUrl);
    await chem.ready();
    out.loadModuleMs = performance.now() - t;

    // Count the read calls of the WORKERFS stream operations, with a histogram
    // of the sizes of the reads
    const ops = chem.lib.WORKERFS.stream_ops;
    const orig = ops.read;
    const st = { calls: 0, bytes: 0, ms: 0, hist: {} };
    ops.read = function (stream, buffer, offset, length, position) {
        const t0 = performance.now();
        const n = orig.call(this, stream, buffer, offset, length, position);
        st.ms += performance.now() - t0;
        st.calls++;
        st.bytes += n;
        const k =
            n <= 4 ? '<=4' : n <= 64 ? '<=64' : n <= 1024 ? '<=1K' : n <= 65536 ? '<=64K' : '>64K';
        st.hist[k] = (st.hist[k] || 0) + 1;
        return n;
    };
    chem.setWarningCallback(() => {});

    t = performance.now();
    const traj = new chem.BlobReader(file, format);
    out.openAndCountMs = performance.now() - t;
    out.frames = traj.size;
    out.count = {
        fsReadCalls: st.calls,
        fsReadBytes: st.bytes,
        fsReadMs: st.ms,
        hist: { ...st.hist },
        fileReaderSyncCalls: frs.calls,
        fileReaderSyncBytes: frs.bytes,
        fileReaderSyncMs: frs.ms,
    };

    // Decode all the frames, measuring the time of each one
    st.calls = 0;
    st.bytes = 0;
    st.ms = 0;
    st.hist = {};
    frs.calls = 0;
    frs.bytes = 0;
    frs.ms = 0;
    const frame = new chem.Frame();
    const per = [];
    let sink = 0;
    t = performance.now();
    for (let i = 0; i < traj.size; i++) {
        const a = performance.now();
        traj.readAt(i, frame);
        const cell = frame.cell();
        const m = cell.matrix;
        sink += m[0][0];
        cell.delete();
        const p = frame.positions.asFloat64Array();
        sink += p[0];
        per.push(performance.now() - a);
    }
    out.decodeMs = performance.now() - t;
    out.decodePerFrameMean = out.decodeMs / traj.size;
    per.sort((x, y) => x - y);
    out.decodeP50 = per[per.length >> 1];
    out.decodeP99 = per[Math.floor(per.length * 0.99)];
    out.decodeIo = {
        fsReadCalls: st.calls,
        fsReadBytes: st.bytes,
        fsReadMs: st.ms,
        hist: { ...st.hist },
        fileReaderSyncCalls: frs.calls,
        fileReaderSyncMs: frs.ms,
    };

    // Second pass with only readAt, without copying the positions and the cell
    t = performance.now();
    for (let i = 0; i < traj.size; i++) {
        traj.readAt(i, frame);
    }
    out.decodeReadOnlyMs = performance.now() - t;
    out.natoms = frame.size;
    out.sink = sink;

    frame.delete();
    // delete() also releases the File, which close() does not do
    traj.delete();
    postMessage(out);
};
