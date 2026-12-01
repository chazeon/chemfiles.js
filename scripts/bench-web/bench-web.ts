// Benchmark reading a trajectory with BlobReader inside a headless Chrome module
// worker, the way a web app would do it.
//
// usage: npx ts-node scripts/bench-web/bench-web.ts <file> [--format XTC]
//
// Requires `npm run build:dev` first (it serves dist/chemfiles.mjs). The file is
// read in place: the page input is set to it with the DevTools protocol, so the
// worker gets a disk-backed File. The JSON result of worker.js is printed on
// stdout, with some information about the run under `meta`.

import { ChildProcess, spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

const ROOT = path.join(__dirname, '..', '..');
const CHEMFILES_MJS = path.join(ROOT, 'dist', 'chemfiles.mjs');
const CHROME_MAC = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const TIMEOUT_MS = 30000;

interface CdpMessage {
    id?: number;
    sessionId?: string;
    result?: unknown;
    error?: { message: string };
}

interface Evaluation {
    result: { value?: unknown };
    exceptionDetails?: { text: string; exception?: { description?: string } };
}

// Minimal DevTools protocol client, over the WebSocket of the browser endpoint
class Cdp {
    private nextId = 1;
    private readonly pending = new Map<
        number,
        { resolve: (value: unknown) => void; reject: (error: Error) => void }
    >();

    private constructor(private readonly ws: WebSocket) {
        ws.onmessage = (event: MessageEvent) => {
            const message = JSON.parse(String(event.data)) as CdpMessage;
            if (message.id === undefined) {
                return;
            }
            const pending = this.pending.get(message.id);
            if (pending === undefined) {
                return;
            }
            this.pending.delete(message.id);
            if (message.error !== undefined) {
                pending.reject(new Error(message.error.message));
            } else {
                pending.resolve(message.result);
            }
        };
    }

    static connect(url: string): Promise<Cdp> {
        return new Promise((resolve, reject) => {
            const ws = new WebSocket(url);
            ws.onopen = () => resolve(new Cdp(ws));
            ws.onerror = () => reject(new Error(`could not connect to ${url}`));
        });
    }

    send<T>(method: string, params: object = {}, sessionId?: string): Promise<T> {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
            const message =
                sessionId === undefined
                    ? { id, method, params }
                    : { id, method, params, sessionId };
            this.ws.send(JSON.stringify(message));
        });
    }

    close(): void {
        this.ws.close();
    }
}

function usage(): never {
    process.stderr.write('usage: ts-node scripts/bench-web/bench-web.ts <file> [--format XTC]\n');
    process.exit(2);
}

function parseArgs(argv: string[]): { file: string; format: string } {
    let file: string | undefined;
    let format = 'XTC';
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--format') {
            const value = argv[++i];
            if (value === undefined) {
                usage();
            }
            format = value;
        } else if (arg.startsWith('--') || file !== undefined) {
            usage();
        } else {
            file = arg;
        }
    }
    if (file === undefined) {
        usage();
    }
    return { file, format };
}

function findChrome(): string {
    const candidates: string[] = [];
    if (process.env.CHROME_BIN) {
        candidates.push(process.env.CHROME_BIN);
    }
    candidates.push(CHROME_MAC);
    for (const name of ['google-chrome', 'chromium']) {
        for (const dir of (process.env.PATH || '').split(path.delimiter)) {
            candidates.push(path.join(dir, name));
        }
    }
    const found = candidates.find((candidate) => fs.existsSync(candidate));
    if (found === undefined) {
        throw Error('could not find Chrome, set CHROME_BIN to its path');
    }
    return found;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// Retry `check` until it returns a value, for up to TIMEOUT_MS
async function waitFor<T>(
    description: string,
    check: () => T | undefined | Promise<T | undefined>
): Promise<T> {
    const start = Date.now();
    for (;;) {
        try {
            const value = await check();
            if (value !== undefined) {
                return value;
            }
        } catch (error) {
            if (Date.now() - start > TIMEOUT_MS) {
                throw error;
            }
        }
        if (Date.now() - start > TIMEOUT_MS) {
            throw Error(`timeout while waiting for ${description}`);
        }
        await sleep(100);
    }
}

function getJson<T>(url: string): Promise<T> {
    return new Promise((resolve, reject) => {
        http.get(url, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => (body += chunk));
            res.on('end', () => {
                try {
                    resolve(JSON.parse(body) as T);
                } catch (error) {
                    reject(error);
                }
            });
        }).on('error', reject);
    });
}

function startServer(): Promise<{ server: http.Server; url: string }> {
    const routes: { [url: string]: { file: string; type: string } } = {
        '/': { file: path.join(__dirname, 'page.html'), type: 'text/html; charset=utf-8' },
        '/worker.js': {
            file: path.join(__dirname, 'worker.js'),
            type: 'text/javascript; charset=utf-8',
        },
        '/chemfiles.mjs': { file: CHEMFILES_MJS, type: 'text/javascript; charset=utf-8' },
    };
    const server = http.createServer((req, res) => {
        const route = routes[req.url || ''];
        if (route === undefined) {
            res.writeHead(404);
            res.end();
            return;
        }
        res.writeHead(200, { 'content-type': route.type });
        fs.createReadStream(route.file)
            .on('error', () => res.destroy())
            .pipe(res);
    });
    return new Promise((resolve, reject) => {
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            if (address === null || typeof address === 'string') {
                reject(Error('unexpected server address'));
                return;
            }
            resolve({ server, url: `http://127.0.0.1:${address.port}/` });
        });
    });
}

// Resources to release when the benchmark ends, also on errors and Ctrl-C
const resources: {
    cdp?: Cdp;
    chrome?: ChildProcess;
    server?: http.Server;
    profile?: string;
} = {};

async function cleanup(): Promise<void> {
    if (resources.cdp !== undefined) {
        resources.cdp.close();
    }
    const chrome = resources.chrome;
    if (chrome !== undefined && chrome.exitCode === null && chrome.signalCode === null) {
        const exited = new Promise<void>((resolve) => chrome.once('exit', () => resolve()));
        chrome.kill('SIGTERM');
        await Promise.race([exited, sleep(5000)]);
        if (chrome.exitCode === null && chrome.signalCode === null) {
            chrome.kill('SIGKILL');
            await exited;
        }
    }
    if (resources.server !== undefined) {
        resources.server.closeAllConnections();
        resources.server.close();
    }
    if (resources.profile !== undefined) {
        fs.rmSync(resources.profile, {
            force: true,
            maxRetries: 5,
            recursive: true,
            retryDelay: 200,
        });
    }
}

async function main(): Promise<void> {
    const { file, format } = parseArgs(process.argv.slice(2));
    const filePath = path.resolve(file);
    if (!fs.statSync(filePath).isFile()) {
        throw Error(`${filePath} is not a file`);
    }
    if (!fs.existsSync(CHEMFILES_MJS)) {
        throw Error(`${CHEMFILES_MJS} does not exist, run 'npm run build:dev' first`);
    }
    const chromePath = findChrome();

    const { server, url } = await startServer();
    resources.server = server;

    // A fresh profile, so that no state of the user's browser is used
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'chemfiles-bench-web-'));
    resources.profile = profile;

    // With port 0, Chrome picks a free port and writes it to DevToolsActivePort
    resources.chrome = spawn(
        chromePath,
        [
            '--headless=new',
            '--remote-debugging-port=0',
            `--user-data-dir=${profile}`,
            '--no-first-run',
            '--no-default-browser-check',
            'about:blank',
        ],
        { stdio: 'ignore' }
    );
    const port = await waitFor('Chrome to start', () => {
        const content = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8');
        return content.split('\n')[0] || undefined;
    });
    const version = await waitFor('the DevTools endpoint', () =>
        getJson<{ Browser: string; webSocketDebuggerUrl: string }>(
            `http://127.0.0.1:${port}/json/version`
        )
    );

    const cdp = await Cdp.connect(version.webSocketDebuggerUrl);
    resources.cdp = cdp;

    const { targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', { url });
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', {
        targetId,
        flatten: true,
    });
    const send = <T>(method: string, params: object = {}) => cdp.send<T>(method, params, sessionId);

    await send('DOM.enable');
    await waitFor('the page to load', async () => {
        const ready = await send<Evaluation>('Runtime.evaluate', {
            expression: 'document.readyState === "complete" && typeof window.run === "function"',
            returnByValue: true,
        });
        return ready.result.value === true ? true : undefined;
    });

    const { root } = await send<{ root: { nodeId: number } }>('DOM.getDocument');
    const { nodeId } = await send<{ nodeId: number }>('DOM.querySelector', {
        nodeId: root.nodeId,
        selector: '#f',
    });
    await send('DOM.setFileInputFiles', { nodeId, files: [filePath] });

    const evaluation = await send<Evaluation>('Runtime.evaluate', {
        expression: `run(${JSON.stringify(format)})`,
        awaitPromise: true,
        returnByValue: true,
    });
    if (evaluation.exceptionDetails !== undefined) {
        const details = evaluation.exceptionDetails;
        throw Error(
            `benchmark failed in the page: ${
                (details.exception && details.exception.description) || details.text
            }`
        );
    }

    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
        version: string;
    };
    const result = {
        ...(evaluation.result.value as object),
        meta: {
            browser: version.Browser,
            bytes: fs.statSync(filePath).size,
            chemfiles: pkg.version,
            file: path.basename(filePath),
            format,
        },
    };
    process.stdout.write(JSON.stringify(result, null, 1) + '\n');
}

async function run(): Promise<void> {
    try {
        await main();
    } catch (error) {
        process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    } finally {
        await cleanup();
    }
}

process.on('SIGINT', () => {
    void cleanup().then(
        () => process.exit(130),
        () => process.exit(130)
    );
});

void run();
