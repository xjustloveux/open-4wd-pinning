import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import {
  ClusterClientError,
  confirmedRecordOf,
  createClusterClient,
  isPinNotInPinsetError,
  unpinIfPinned,
  withSigners,
} from './cluster-client';
import {
  CLUSTER_LIST_IDLE_TIMEOUT_MS,
  CLUSTER_REQUEST_TIMEOUT_MS,
  RequestTimeoutError,
} from './request-timeout';
import { trackedResponse, type TrackedBody } from './response-body.test-support';
import { stalledFetch } from './stalled-fetch.test-support';
import { startStalledServer, type StalledServer } from './stalled-server.test-support';

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

let server: Server | undefined;

/** 起一顆最小假 cluster（port 0＝隨機可用埠），回傳它的 baseUrl。 */
const startFakeCluster = async (handler: Handler): Promise<string> => {
  server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('fake cluster：無法取得監聽位址');
  }
  return `http://127.0.0.1:${address.port}`;
};

afterEach(async () => {
  if (server === undefined) return;
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  server = undefined;
});

describe('createClusterClient', () => {
  it('pin 發出 POST /pins/<cid> 且 query 帶 meta-signer／meta-source', async () => {
    let seenMethod = '';
    let seenPath = '';
    let seenQuery: URLSearchParams | undefined;
    const baseUrl = await startFakeCluster((req, res) => {
      seenMethod = req.method ?? '';
      const parsed = new URL(req.url ?? '', 'http://localhost');
      seenPath = parsed.pathname;
      seenQuery = parsed.searchParams;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ cid: 'bafyCID' }));
    });

    const client = createClusterClient(baseUrl);
    await client.pin('bafyCID', {
      category: 'part',
      signers: ['peerA', 'peerB'],
      logicalSizeBytes: 42,
      source: 'api',
      content: 'bafyContent',
    });

    expect(seenMethod).toBe('POST');
    expect(seenPath).toBe('/pins/bafyCID');
    expect(seenQuery?.get('meta-signers')).toBe('peerA peerB');
    expect(seenQuery?.get('meta-source')).toBe('api');
    expect(seenQuery?.get('meta-category')).toBe('part');
    expect(seenQuery?.get('meta-logicalSizeBytes')).toBe('42');
    expect(seenQuery?.get('meta-content')).toBe('bafyContent');
    expect([...(seenQuery?.keys() ?? [])].sort()).toEqual([
      'meta-category',
      'meta-content',
      'meta-logicalSizeBytes',
      'meta-signers',
      'meta-source',
    ]);
  });

  it('list 解析回應為 PinRecord 串流，只讀 category／signers／source／logicalSizeBytes／content', async () => {
    const baseUrl = await startFakeCluster((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(
        `${JSON.stringify({
          cid: 'cidA',
          metadata: {
            category: 'part',
            signers: 's1 s2 s1',
            logicalSizeBytes: '10',
            physicalSizeBytes: '7',
            source: 'api',
            content: 'bafyContent',
          },
        })}\n`,
      );
      res.write(
        `${JSON.stringify({ cid: 'cidB', metadata: { category: 'checkpoint', source: 'auto' } })}\n`,
      );
      res.end();
    });

    const client = createClusterClient(baseUrl);
    const records = [];
    for await (const rec of client.list()) records.push(rec);

    expect(records).toEqual([
      {
        cid: 'cidA',
        meta: {
          category: 'part',
          signers: ['s1', 's2'],
          logicalSizeBytes: 10,
          source: 'api',
          content: 'bafyContent',
        },
      },
      { cid: 'cidB', meta: { category: 'checkpoint', source: 'auto' } },
    ]);
  });

  it('等待確認的標記寫成 meta-unconfirmed=true／false，讀回時只有 true 算標記；沒有請求者時寫出空的集合', async () => {
    let query: URLSearchParams | undefined;
    const baseUrl = await startFakeCluster((req, res) => {
      const url = new URL(req.url ?? '', 'http://localhost');
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.method === 'POST') {
        query = url.searchParams;
        res.end('{}');
        return;
      }
      const unconfirmed = url.pathname.endsWith('marked') ? 'true' : 'false';
      res.end(JSON.stringify({ cid: 'x', metadata: { source: 'api', unconfirmed } }));
    });
    const client = createClusterClient(baseUrl);
    await client.pin('marked', { category: 'part', source: 'api', unconfirmed: true });
    expect(query?.get('meta-unconfirmed')).toBe('true');
    expect(query?.get('meta-signers')).toBe('');
    await client.pin('plain', { category: 'part', source: 'api', unconfirmed: false });
    expect(query?.get('meta-unconfirmed')).toBe('false');
    expect((await client.get('marked'))?.meta).toEqual({ source: 'api', unconfirmed: true });
    expect((await client.get('plain'))?.meta).toEqual({ source: 'api' });
  });

  it('list 忽略非數字 logical size——parsePinRecord 防線', async () => {
    const baseUrl = await startFakeCluster((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(
        `${JSON.stringify({
          cid: 'cidDirty',
          metadata: {
            category: 'part',
            source: 'api',
            logicalSizeBytes: 'not-a-number',
          },
        })}\n`,
      );
      res.end();
    });

    const client = createClusterClient(baseUrl);
    const records = [];
    for await (const rec of client.list()) records.push(rec);

    expect(records).toEqual([{ cid: 'cidDirty', meta: { category: 'part', source: 'api' } }]);
    expect(records[0]?.meta.logicalSizeBytes).toBeUndefined();
  });

  it('非 2xx 拋錯含狀態碼', async () => {
    const baseUrl = await startFakeCluster((_req, res) => {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('boom');
    });

    const client = createClusterClient(baseUrl);
    await expect(client.pin('cidX', { category: 'part', source: 'api' })).rejects.toThrow(/500/);
    await expect(client.pin('cidX', { category: 'part', source: 'api' })).rejects.toBeInstanceOf(
      ClusterClientError,
    );
  });

  it('非 2xx 的回應本體只留開頭 300 字元進錯誤訊息，並註明本體的總長度；不超過時原樣保留', async () => {
    let body = 'x'.repeat(300);
    const baseUrl = await startFakeCluster((_req, res) => {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end(body);
    });
    const client = createClusterClient(baseUrl);
    const failure = async (): Promise<string> =>
      client.unpin('cidX').then(
        () => '',
        (error: unknown) => (error as Error).message,
      );
    expect(await failure()).toBe(`cluster DELETE /pins/cidX 回應非 2xx：HTTP 503 — ${body}`);

    body = `${'a'.repeat(300)}${'b'.repeat(4_701)}`;
    expect(await failure()).toBe(
      `cluster DELETE /pins/cidX 回應非 2xx：HTTP 503 — ${'a'.repeat(300)}…（回應本體共 5001 字元，已截斷）`,
    );
    // 單筆查詢與列表走同一種錯誤。
    const listing = (async () => {
      for await (const record of client.list()) void record;
    })();
    await expect(listing).rejects.toThrow(
      `cluster GET /pins 回應非 2xx：HTTP 503 — ${'a'.repeat(300)}…（回應本體共 5001 字元，已截斷）`,
    );
    await expect(client.get('cidX')).rejects.toThrow('…（回應本體共 5001 字元，已截斷）');
  });

  it('get 查詢單一 CID：200 回應解析成 PinRecord（GET /pins/<cid>）', async () => {
    let seenMethod = '';
    let seenPath = '';
    const baseUrl = await startFakeCluster((req, res) => {
      seenMethod = req.method ?? '';
      seenPath = new URL(req.url ?? '', 'http://localhost').pathname;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          cid: 'cidSingle',
          metadata: {
            category: 'part',
            signers: 's1',
            logicalSizeBytes: '99',
            source: 'api',
          },
        }),
      );
    });

    const client = createClusterClient(baseUrl);
    const record = await client.get('cidSingle');

    expect(seenMethod).toBe('GET');
    expect(seenPath).toBe('/pins/cidSingle');
    expect(record).toEqual({
      cid: 'cidSingle',
      meta: {
        category: 'part',
        signers: ['s1'],
        logicalSizeBytes: 99,
        source: 'api',
      },
    });
  });

  it('get 對從未 pin 過的 CID：狀態全為 unpinned 的 200 回應視為沒有記錄', async () => {
    // 真 cluster 對未 pin 與已 unpin 的 CID 都回 200 與一份狀態物件；它不是一筆可以加入請求者的記錄。
    const baseUrl = await startFakeCluster((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          cid: 'cidNeverPinned',
          metadata: null,
          peer_map: { peerA: { status: 'unpinned' } },
        }),
      );
    });

    const client = createClusterClient(baseUrl);
    await expect(client.get('cidNeverPinned')).resolves.toBeUndefined();
  });

  it('get 對進行中的 pin（pin_queued／pinning）：視為既有記錄，帶出它的請求者', async () => {
    const baseUrl = await startFakeCluster((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          cid: 'cidPinning',
          metadata: { category: 'part', signers: 's1', source: 'api' },
          peer_map: { peerA: { status: 'unpinned' }, peerB: { status: 'pin_queued' } },
        }),
      );
    });

    const client = createClusterClient(baseUrl);
    await expect(client.get('cidPinning')).resolves.toEqual({
      cid: 'cidPinning',
      meta: { category: 'part', signers: ['s1'], source: 'api' },
    });
  });

  it('get 對 peer_map 為空物件的回應：沒有任何 peer 在管，視為沒有記錄', async () => {
    const baseUrl = await startFakeCluster((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          cid: 'cidNoPeers',
          metadata: { signers: 's2', source: 'api' },
          peer_map: {},
        }),
      );
    });

    const client = createClusterClient(baseUrl);
    await expect(client.get('cidNoPeers')).resolves.toBeUndefined();
  });

  it('get 對沒有 peer_map 的回應：保守視為既有記錄，不放行覆寫', async () => {
    const baseUrl = await startFakeCluster((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ cid: 'cidLegacyShape', metadata: { signers: 's2' } }));
    });

    const client = createClusterClient(baseUrl);
    await expect(client.get('cidLegacyShape')).resolves.toEqual({
      cid: 'cidLegacyShape',
      meta: { signers: ['s2'] },
    });
  });

  it('get 對未被 pin 過的 CID：404 轉譯成 undefined，不拋錯', async () => {
    const baseUrl = await startFakeCluster((_req, res) => {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    });

    const client = createClusterClient(baseUrl);
    await expect(client.get('cidMissing')).resolves.toBeUndefined();
  });

  it('get 對非 404 的非 2xx（例如 500）：拋 ClusterClientError，與其餘操作一致', async () => {
    const baseUrl = await startFakeCluster((_req, res) => {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('boom');
    });

    const client = createClusterClient(baseUrl);
    await expect(client.get('cidX')).rejects.toBeInstanceOf(ClusterClientError);
  });

  it.each<[string, number, unknown, boolean]>([
    ['pinned', 200, { peerA: { status: 'pinned' } }, true],
    ['pin_queued', 200, { peerA: { status: 'pin_queued' } }, false],
    ['pinning', 200, { peerA: { status: 'pinning' } }, false],
    ['pin_error', 200, { peerA: { status: 'pin_error' } }, false],
    ['unpinned', 200, { peerA: { status: 'unpinned' } }, false],
    [
      '其中一個 peer 還在 pin',
      200,
      { peerA: { status: 'pinned' }, peerB: { status: 'pinning' } },
      false,
    ],
    ['空的 peer_map', 200, {}, false],
    ['沒有 peer_map', 200, undefined, false],
    ['404', 404, undefined, false],
  ])('isPinned 查所連 peer 的本機狀態：%s', async (_label, status, peer_map, expected) => {
    let seen = '';
    const baseUrl = await startFakeCluster((req, res) => {
      seen = `${req.method} ${req.url}`;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ cid: 'cidX', peer_map }));
    });
    await expect(createClusterClient(baseUrl).isPinned('cidX')).resolves.toBe(expected);
    expect(seen).toBe('GET /pins/cidX?local=true');
  });

  it('isPinned 對 5xx 拋 ClusterClientError', async () => {
    const baseUrl = await startFakeCluster((_req, res) => {
      res.writeHead(500);
      res.end('boom');
    });
    await expect(createClusterClient(baseUrl).isPinned('cidX')).rejects.toBeInstanceOf(
      ClusterClientError,
    );
  });

  it('unpin 發出 DELETE／peers 數出 NDJSON 行數', async () => {
    let seenMethod = '';
    let seenPath = '';
    const baseUrl = await startFakeCluster((req, res) => {
      const parsed = new URL(req.url ?? '', 'http://localhost');
      if (parsed.pathname === '/peers') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.end(`${JSON.stringify({ id: 'peerA' })}\n${JSON.stringify({ id: 'peerB' })}\n`);
        return;
      }
      seenMethod = req.method ?? '';
      seenPath = parsed.pathname;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ cid: 'cidX' }));
    });

    const client = createClusterClient(baseUrl);
    await client.unpin('cidX');
    expect(seenMethod).toBe('DELETE');
    expect(seenPath).toBe('/pins/cidX');
    expect(await client.peers()).toBe(2);
  });
});

describe('createClusterClient 的回應本體', () => {
  // fetch 只在本體讀完之後把連線放回連線池；每一種回應處理完都不留下未讀的本體。
  const meta = { category: 'track', signers: ['peerA'], source: 'api' } as const;
  const cases: readonly {
    readonly name: string;
    readonly status: number;
    readonly body: string;
    readonly run: (client: ReturnType<typeof createClusterClient>) => Promise<unknown>;
  }[] = [
    { name: 'pin 2xx', status: 200, body: '{"cid":"cidX"}', run: (c) => c.pin('cidX', meta) },
    { name: 'pin 非 2xx', status: 500, body: 'boom', run: (c) => c.pin('cidX', meta) },
    { name: 'unpin 2xx', status: 200, body: '{"cid":"cidX"}', run: (c) => c.unpin('cidX') },
    { name: 'unpin 非 2xx', status: 500, body: 'boom', run: (c) => c.unpin('cidX') },
    { name: 'get 404', status: 404, body: 'not found', run: (c) => c.get('cidMissing') },
    { name: 'get 非 404 的非 2xx', status: 500, body: 'boom', run: (c) => c.get('cidX') },
    {
      name: 'get 2xx',
      status: 200,
      body: JSON.stringify({ cid: 'cidX', peer_map: { peerA: { status: 'pinned' } } }),
      run: (c) => c.get('cidX'),
    },
    { name: 'isPinned 404', status: 404, body: 'not found', run: (c) => c.isPinned('cidX') },
    {
      name: 'isPinned 2xx',
      status: 200,
      body: JSON.stringify({ cid: 'cidX', peer_map: { peerA: { status: 'pinned' } } }),
      run: (c) => c.isPinned('cidX'),
    },
    {
      name: 'list 2xx',
      status: 200,
      body: '{"cid":"cidX"}\n',
      run: async (c) => {
        const records = [];
        for await (const record of c.list()) records.push(record);
        return records;
      },
    },
    { name: 'peers 2xx', status: 200, body: '{"id":"peerA"}\n', run: (c) => c.peers() },
  ];

  it.each(cases)('$name：回應本體讀到結尾、沒有取消', async ({ status, body, run }) => {
    let tracked: TrackedBody | undefined;
    const client = createClusterClient('http://cluster.test', async () => {
      const made = trackedResponse(body, status);
      tracked = made.body;
      return made.response;
    });

    await run(client).catch(() => undefined);

    expect(tracked).toBeDefined();
    expect(tracked as TrackedBody).toEqual({ drained: true, cancelled: false });
  });
});

describe('createClusterClient 的請求時限', () => {
  const SHORT = { requestMs: 80, listIdleMs: 80 } as const;
  const meta = { category: 'track', signers: ['peerA'], source: 'api' } as const;
  const collect = async (client: ReturnType<typeof createClusterClient>) => {
    const records = [];
    for await (const record of client.list()) records.push(record);
    return records;
  };
  const operations: readonly {
    readonly name: string;
    readonly operation: string;
    readonly run: (client: ReturnType<typeof createClusterClient>) => Promise<unknown>;
  }[] = [
    { name: 'pin', operation: 'POST /pins/cidX', run: (c) => c.pin('cidX', meta) },
    { name: 'unpin', operation: 'DELETE /pins/cidX', run: (c) => c.unpin('cidX') },
    { name: 'get', operation: 'GET /pins/cidX', run: (c) => c.get('cidX') },
    { name: 'isPinned', operation: 'GET /pins/cidX', run: (c) => c.isPinned('cidX') },
    { name: 'list', operation: 'GET /pins', run: collect },
    { name: 'peers', operation: 'GET /peers', run: (c) => c.peers() },
  ];

  it.each(operations)(
    '$name：對方不回應時，於時限後以點名操作與時限的錯誤失敗，並中止送出的請求',
    async ({ name, operation, run }) => {
      const stalled = stalledFetch('no-response');
      const client = createClusterClient('http://cluster.test', stalled.fetch, SHORT);

      const failure = await run(client).then(
        () => null,
        (error: unknown) => error,
      );

      expect(failure).toBeInstanceOf(RequestTimeoutError);
      expect(failure).toMatchObject({ service: 'cluster', operation, timeoutMs: 80 });
      expect((failure as Error).message).toBe(
        name === 'list'
          ? `cluster ${operation} 連續 80 ms 沒有收到回應資料，已中止請求`
          : `cluster ${operation} 在 80 ms 內沒有完成，已中止請求`,
      );
      expect(stalled.calls).toHaveLength(1);
      expect(stalled.calls[0]?.signal?.aborted).toBe(true);
    },
  );

  it.each(operations.filter(({ name }) => name === 'get' || name === 'list' || name === 'peers'))(
    '$name：回應本體送到一半停住時，於時限後以時限錯誤失敗，並中止送出的請求',
    async ({ operation, run }) => {
      const stalled = stalledFetch('partial-body');
      const client = createClusterClient('http://cluster.test', stalled.fetch, SHORT);

      const failure = await run(client).then(
        () => null,
        (error: unknown) => error,
      );

      expect(failure).toBeInstanceOf(RequestTimeoutError);
      expect(failure).toMatchObject({ service: 'cluster', operation, timeoutMs: 80 });
      expect(stalled.calls[0]?.signal?.aborted).toBe(true);
    },
  );

  it.each(operations.filter(({ name }) => name === 'pin' || name === 'unpin'))(
    '$name：狀態碼已到而回應本體停住時，於時限後依狀態碼完成，並中止送出的請求',
    async ({ run }) => {
      const stalled = stalledFetch('partial-body');
      const client = createClusterClient('http://cluster.test', stalled.fetch, SHORT);

      await expect(run(client)).resolves.toBeUndefined();
      expect(stalled.calls[0]?.signal?.aborted).toBe(true);
    },
  );

  it('帶著沒有中止的呼叫端 signal 時，時限照樣觸發，錯誤的 cause 是時限的中止原因', async () => {
    const stalled = stalledFetch('no-response');
    const client = createClusterClient('http://cluster.test', stalled.fetch, SHORT);
    const controller = new AbortController();

    const failure = await client.unpin('cidX', controller.signal).then(
      () => null,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(RequestTimeoutError);
    expect(failure).toMatchObject({ service: 'cluster', operation: 'DELETE /pins/cidX' });
    expect(controller.signal.aborted).toBe(false);
    const sent = stalled.calls[0]?.signal;
    expect(sent?.aborted).toBe(true);
    expect((failure as Error).cause).toBe(sent?.reason);
    expect((failure as Error).cause).toMatchObject({ name: 'TimeoutError' });
  });

  it('具名時限常數：單筆操作全程 30 秒、列出 pinset 連續 120 秒沒有收到資料', () => {
    expect(CLUSTER_REQUEST_TIMEOUT_MS).toBe(30_000);
    expect(CLUSTER_LIST_IDLE_TIMEOUT_MS).toBe(120_000);
  });

  describe('分段送達的回應', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** 立刻回狀態碼，本體每隔 intervalMs 送出一段；signal 中止時本體以它的原因出錯。 */
    const dripFetch =
      (chunks: readonly Uint8Array[], intervalMs: number): typeof globalThis.fetch =>
      async (_input, init) => {
        const signal = init!.signal!;
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              signal.addEventListener('abort', () => controller.error(signal.reason), {
                once: true,
              });
              for (const chunk of chunks) {
                await new Promise((resolve) => setTimeout(resolve, intervalMs));
                if (signal.aborted) return;
                controller.enqueue(chunk);
              }
              controller.close();
            },
          }),
        );
      };

    /** 五筆記錄的 NDJSON，切成各 40 個位元組的區段：切點落在行中與多位元組字元中。 */
    const lines = Array.from({ length: 5 }, (_, index) =>
      JSON.stringify({ cid: `cid${index}`, metadata: { category: '場地零件場地零件' } }),
    );
    const bytes = new TextEncoder().encode(`${lines.join('\n')}\n`);
    const chunks = Array.from({ length: Math.ceil(bytes.length / 40) }, (_, index) =>
      bytes.slice(index * 40, (index + 1) * 40),
    );

    it('list：總耗時超過時限而每段間隔都短於時限時讀完整份，完成後不留計時', async () => {
      expect(chunks.length * 60).toBeGreaterThan(80 * 4);
      const pending = collect(
        createClusterClient('http://cluster.test', dripFetch(chunks, 60), SHORT),
      );
      await vi.advanceTimersByTimeAsync(chunks.length * 60);
      expect(await pending).toEqual(
        lines.map((_, index) => ({ cid: `cid${index}`, meta: { category: '場地零件場地零件' } })),
      );
      expect(vi.getTimerCount()).toBe(0);
    });

    it('list：任一段的間隔達到時限時以時限錯誤失敗', async () => {
      const pending = collect(
        createClusterClient('http://cluster.test', dripFetch(chunks, 90), SHORT),
      );
      const settled = expect(pending).rejects.toMatchObject({
        name: 'RequestTimeoutError',
        scope: 'idle',
      });
      await vi.advanceTimersByTimeAsync(100);
      await settled;
    });
  });

  it('呼叫端的 signal 先中止時，以它的原因失敗，而不是時限錯誤', async () => {
    const stalled = stalledFetch('no-response');
    const client = createClusterClient('http://cluster.test', stalled.fetch, {
      requestMs: 60_000,
    });
    const controller = new AbortController();
    const reason = new Error('caller stopped');

    const pending = client.unpin('cidX', controller.signal);
    await vi.waitUntil(() => stalled.calls.length === 1);
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    expect(stalled.calls[0]?.signal?.aborted).toBe(true);
  });

  describe('連線層：fetch 隨 signal 中止時關閉連線', () => {
    // 以只監聽 127.0.0.1 的停住伺服器確認時限到了時連線確實被關閉；兩種停住各留一筆，其餘行為由上方
    // 的 fetch 替身涵蓋。
    let server: StalledServer | undefined;
    afterEach(async () => {
      await server?.close();
      server = undefined;
    });

    it('pin：對方接受連線但不回應時，於時限後以時限錯誤失敗，伺服器端看到連線關閉', async () => {
      server = await startStalledServer('no-response');
      const client = createClusterClient(server.url, globalThis.fetch, SHORT);

      await expect(client.pin('cidX', meta)).rejects.toBeInstanceOf(RequestTimeoutError);
      expect(server.requests()).toBe(1);
      await server.connectionClosed();
    });

    it('list：回應本體送到一半停住時，於時限後以時限錯誤失敗，伺服器端看到連線關閉', async () => {
      server = await startStalledServer('partial-body');
      const client = createClusterClient(server.url, globalThis.fetch, SHORT);

      await expect(collect(client)).rejects.toBeInstanceOf(RequestTimeoutError);
      await server.connectionClosed();
    });
  });

  it('未指定時限時，各操作採用對應的具名常數，並把 signal 交給 fetch', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const idle = vi.spyOn(globalThis, 'setTimeout');
    const signals: (AbortSignal | null | undefined)[] = [];
    try {
      const client = createClusterClient('http://cluster.test', async (_input, init) => {
        signals.push(init?.signal);
        return new Response('{"cid":"cidX","peer_map":{"peerA":{"status":"pinned"}}}\n');
      });
      await client.pin('cidX', meta);
      await client.unpin('cidX');
      await client.get('cidX');
      await client.peers();
      expect(timeout.mock.calls.map(([ms]) => ms)).toEqual(
        Array(4).fill(CLUSTER_REQUEST_TIMEOUT_MS),
      );
      expect(idle).not.toHaveBeenCalled();
      await collect(client);
      expect(timeout).toHaveBeenCalledTimes(4);
      expect(idle.mock.calls.map(([, ms]) => ms)).toEqual([CLUSTER_LIST_IDLE_TIMEOUT_MS]);
      expect(signals).toHaveLength(5);
      expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);
    } finally {
      timeout.mockRestore();
      idle.mockRestore();
    }
  });
});

describe('withSigners', () => {
  const base = { category: 'part', signers: ['a'], source: 'auto' as const, logicalSizeBytes: 1 };

  it('依先後保留、同一位只留一次，其餘欄位不變', () => {
    expect(withSigners(base, ['b', 'a', 'b'])).toEqual({ ...base, signers: ['b', 'a'] });
  });

  it('集合是空的時省略 signers', () => {
    expect(withSigners(base, [])).not.toHaveProperty('signers');
  });
});

describe('confirmedRecordOf', () => {
  it('帶等待確認標記的記錄與沒有記錄相同，其餘原樣回傳', () => {
    const record = { cid: 'a', meta: { category: 'part' } };
    expect(confirmedRecordOf(record)).toBe(record);
    expect(confirmedRecordOf({ cid: 'a', meta: { unconfirmed: true } })).toBeUndefined();
    expect(confirmedRecordOf(undefined)).toBeUndefined();
  });
});

describe('unpinIfPinned', () => {
  const clientAnswering = (status: number, body: string) =>
    createClusterClient('http://cluster.invalid', async () => new Response(body, { status }));

  it('CID 不在 pinset（DELETE 回 404）時視為已取消', async () => {
    const client = clientAnswering(404, '{"code":404,"message":"pin is not part of the pinset"}');
    const failure = await client.unpin('cidX').catch((error: unknown) => error);
    expect(isPinNotInPinsetError(failure)).toBe(true);
    await expect(unpinIfPinned(client, 'cidX')).resolves.toBeUndefined();
  });

  it('404 以外的非 2xx 照常拋出', async () => {
    const client = clientAnswering(500, 'internal');
    await expect(unpinIfPinned(client, 'cidX')).rejects.toBeInstanceOf(ClusterClientError);
    expect(isPinNotInPinsetError(new Error('HTTP 404'))).toBe(false);
  });

  it.each([400, 403, 405, 409, 410])('404 以外的 4xx（%i）照常拋出', async (status) => {
    const client = clientAnswering(status, `{"code":${status},"message":"request failed"}`);
    await expect(unpinIfPinned(client, 'cidX')).rejects.toMatchObject({ status });
  });

  it('判定只看狀態碼：404 配其他本體也算已取消', async () => {
    const client = clientAnswering(404, 'not found');
    await expect(unpinIfPinned(client, 'cidX')).resolves.toBeUndefined();
  });

  it('判定只看狀態碼：非 404 而本體提到不在 pinset 時照常拋出', async () => {
    const body = '{"code":500,"message":"pin is not part of the pinset"}';
    const client = clientAnswering(500, body);
    const failure = await client.unpin('cidX').catch((error: unknown) => error);
    expect(isPinNotInPinsetError(failure)).toBe(false);
    await expect(unpinIfPinned(client, 'cidX')).rejects.toMatchObject({ status: 500 });
  });
});
