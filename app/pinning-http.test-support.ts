/**
 * 本機的 Cluster／Kubo HTTP 替身——只聽 127.0.0.1 的隨機埠，回應服務實際使用的端點：Cluster 的
 * `/pins`、`/pins/<cid>`、`/peers`，以及 Kubo 的 `block/put`、`block/stat`、`block/get`、
 * `repo/stat`。Cluster 的部分可以切換成尚未就緒（一律回 503），pin 列表可以暫不回應，Kubo 的部分
 * 隨時可用。服務行程以它的網址作為 `CLUSTER_API_URL` 與 `KUBO_API_URL`。僅供 *.spec.ts 使用。
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';

const CODEC: Record<string, number> = { 'dag-cbor': 0x71, raw: 0x55, 'dag-pb': 0x70 };

/** 執行中的 HTTP 替身。 */
export interface PinningHttpStub {
  /** 同時作為 Cluster 與 Kubo API 的網址。 */
  readonly url: string;
  /** false 時 Cluster 的每一個端點都回 503。 */
  clusterReady: boolean;
  /** Cluster 尚未就緒時被呼叫的次數。 */
  refused: number;
  /** Cluster 成功回應 pin 列表的次數。 */
  listed: number;
  /** true 時 Cluster 的 pin 列表請求暫不回應，直到呼叫 {@link releasePinList}。 */
  readonly pinListHeld: boolean;
  /** 回應所有暫不回應的 pin 列表請求，之後的 pin 列表請求立即回應。 */
  releasePinList(): void;
  /** 最近收到的請求與回應的狀態碼（至多 200 筆），供測試失敗時的訊息使用。 */
  readonly requests: string[];
  /** Cluster 目前 pin 著的 CID，依字串排序。 */
  pinnedCids(): string[];
  close(): Promise<void>;
}

/** multipart 表單裡唯一一個檔案欄位的內容。 */
function filePart(body: Buffer, contentType: string): Buffer {
  const boundary = `--${/boundary=(.*)$/u.exec(contentType)?.[1] ?? ''}`;
  const start = body.indexOf('\r\n\r\n') + 4;
  const end = body.lastIndexOf(`\r\n${boundary}`);
  return body.subarray(start, end);
}

/**
 * 啟動一個 HTTP 替身。
 *
 * @param options clusterReady 為 false 時 Cluster 一開始沒有就緒；holdPinList 為 true 時 pin 列表
 *   請求暫不回應，直到呼叫 `releasePinList()`。
 * @returns 聽在本機隨機埠的替身。
 */
export async function startPinningHttpStub(options: {
  clusterReady: boolean;
  holdPinList?: boolean;
}): Promise<PinningHttpStub> {
  const pins = new Map<string, Record<string, string>>();
  const blocks = new Map<string, Buffer>();
  let openPinListGate: (() => void) | undefined;
  const pinListGate = new Promise<void>((resolve) => {
    openPinListGate = resolve;
  });
  let pinListHeld = options.holdPinList === true;

  const kubo = async (url: URL, body: Buffer, contentType: string) => {
    const arg = url.searchParams.get('arg') ?? '';
    switch (url.pathname) {
      case '/api/v0/block/put': {
        const bytes = filePart(body, contentType);
        const codec = CODEC[url.searchParams.get('cid-codec') ?? 'raw'] ?? CODEC['raw']!;
        const cid = CID.createV1(codec, await sha256.digest(bytes)).toString();
        blocks.set(cid, Buffer.from(bytes));
        return { status: 200, body: JSON.stringify({ Key: cid, Size: bytes.length }) };
      }
      case '/api/v0/block/stat':
        return blocks.has(arg) ? { status: 200, body: '{}' } : { status: 500, body: 'not found' };
      case '/api/v0/block/get': {
        const bytes = blocks.get(arg);
        return bytes === undefined
          ? { status: 500, body: 'not found' }
          : { status: 200, body: bytes };
      }
      case '/api/v0/repo/stat':
        return { status: 200, body: JSON.stringify({ RepoSize: 1000, StorageMax: 10 ** 12 }) };
      default:
        return { status: 404, body: '' };
    }
  };

  const cluster = async (method: string, url: URL) => {
    if (!stub.clusterReady) {
      stub.refused += 1;
      return { status: 503, body: 'cluster is not ready' };
    }
    if (url.pathname === '/pins' && method === 'GET') {
      if (pinListHeld) await pinListGate;
      stub.listed += 1;
      return {
        status: 200,
        body: [...pins].map(([cid, metadata]) => JSON.stringify({ cid, metadata })).join('\n'),
      };
    }
    if (url.pathname === '/peers') return { status: 200, body: `${JSON.stringify({ id: 'x' })}\n` };
    if (url.pathname.startsWith('/pins/')) {
      const cid = decodeURIComponent(url.pathname.slice('/pins/'.length));
      if (method === 'POST') {
        const metadata: Record<string, string> = {};
        for (const [key, value] of url.searchParams)
          if (key.startsWith('meta-')) metadata[key.slice('meta-'.length)] = value;
        pins.set(cid, metadata);
        return { status: 200, body: '{}' };
      }
      if (method === 'GET' && pins.has(cid)) {
        const peer_map = { x: { status: 'pinned' } };
        return { status: 200, body: JSON.stringify({ cid, metadata: pins.get(cid), peer_map }) };
      }
      if (method === 'DELETE') {
        pins.delete(cid);
        return { status: 200, body: '{}' };
      }
    }
    return { status: 404, body: '' };
  };

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      void (async () => {
        const url = new URL(req.url ?? '/', 'http://stub');
        let reply: { status: number; body: string | Buffer };
        try {
          reply = url.pathname.startsWith('/api/v0/')
            ? await kubo(url, Buffer.concat(chunks), req.headers['content-type'] ?? '')
            : await cluster(req.method ?? 'GET', url);
        } catch (error) {
          reply = { status: 500, body: `stub failure: ${String(error)}` };
        }
        stub.requests.push(
          `${new Date().toISOString()} ${req.method} ${url.pathname}${url.search.slice(0, 80)} -> ${reply.status}`,
        );
        if (stub.requests.length > 200) stub.requests.shift();
        res.statusCode = reply.status;
        res.end(reply.body);
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  const stub: PinningHttpStub = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    clusterReady: options.clusterReady,
    refused: 0,
    listed: 0,
    get pinListHeld() {
      return pinListHeld;
    },
    releasePinList: () => {
      pinListHeld = false;
      openPinListGate?.();
    },
    requests: [],
    pinnedCids: () => [...pins.keys()].sort(),
    close: () =>
      new Promise((resolve) => {
        stub.releasePinList();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  return stub;
}
