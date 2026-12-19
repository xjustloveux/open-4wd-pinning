import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createKuboClient,
  isKuboBlockNotFoundError,
  KUBO_BLOCK_NOT_FOUND_LOCALLY_PREFIX,
  KuboClientError,
} from './kubo-client';
import {
  KUBO_BLOCK_STAT_TIMEOUT_MS,
  KUBO_BLOCK_TRANSFER_TIMEOUT_MS,
  KUBO_REPO_STAT_TIMEOUT_MS,
  RequestTimeoutError,
} from './request-timeout';
import { trackedResponse, type TrackedBody } from './response-body.test-support';
import { stalledFetch } from './stalled-fetch.test-support';
import { startStalledServer, type StalledServer } from './stalled-server.test-support';

describe('createKuboClient blockGet', () => {
  it('以 POST /api/v0/block/get 讀回原始 block bytes', async () => {
    let method = '';
    let path = '';
    let cid = '';
    let offline = '';
    const client = createKuboClient('http://kubo.test', async (input, init) => {
      const url = new URL(String(input));
      method = init?.method ?? '';
      path = url.pathname;
      cid = url.searchParams.get('arg') ?? '';
      offline = url.searchParams.get('offline') ?? '';
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    });

    const bytes = await client.blockGet('bafyBlock');

    expect(method).toBe('POST');
    expect(path).toBe('/api/v0/block/get');
    expect(cid).toBe('bafyBlock');
    expect(bytes).toEqual(new Uint8Array([1, 2, 3]));
    expect(offline).toBe('true');
  });

  // 少了離線旗標時 kubo 會先送出 200、只在 trailer 報缺塊，`res.ok` 因而看不出失敗，呼叫端會
  // 把串流到的空 bytes 當成有效內容；帶旗標才是本檔既有錯誤處理所預期的非 2xx。
  it('本地缺塊時以非 2xx 失敗，而不是回空 bytes', async () => {
    const client = createKuboClient('http://kubo.test', async () =>
      Promise.resolve(
        new Response(JSON.stringify({ Message: 'block was not found locally (offline)' }), {
          status: 500,
        }),
      ),
    );

    await expect(client.blockGet('bafyMissing')).rejects.toThrow('/api/v0/block/get');
  });
});

describe('Kubo 回報本機沒有這一塊的判定', () => {
  const NOT_FOUND_BODY = JSON.stringify({
    Message: `${KUBO_BLOCK_NOT_FOUND_LOCALLY_PREFIX} (offline): ipld: could not find bafySample`,
    Code: 0,
    Type: 'error',
  });

  /** 以指定的狀態碼與本體回應 blockGet，回傳它拋出的錯誤。 */
  const blockGetError = async (status: number, body: string): Promise<unknown> => {
    const client = createKuboClient('http://kubo.test', async () =>
      Promise.resolve(new Response(body, { status })),
    );
    return client.blockGet('bafySample').then(
      () => {
        throw new Error('blockGet 應該失敗');
      },
      (error: unknown) => error,
    );
  };

  it('前綴常數與 Kubo v0.42.0 的訊息開頭相同', () => {
    expect(KUBO_BLOCK_NOT_FOUND_LOCALLY_PREFIX).toBe('block was not found locally');
  });

  it('HTTP 500 且本體 JSON 的 Message 以前綴開頭：本機沒有這一塊，Message 保留在錯誤上', async () => {
    const error = await blockGetError(500, NOT_FOUND_BODY);
    expect(error).toBeInstanceOf(KuboClientError);
    expect((error as KuboClientError).kuboMessage).toBe(
      `${KUBO_BLOCK_NOT_FOUND_LOCALLY_PREFIX} (offline): ipld: could not find bafySample`,
    );
    expect(isKuboBlockNotFoundError(error)).toBe(true);
  });

  it.each([
    [
      '其他 500 訊息',
      500,
      JSON.stringify({ Message: 'invalid path "bafySample": sample', Code: 0 }),
    ],
    [
      '前綴出現在 Message 中段',
      500,
      JSON.stringify({ Message: `error: ${KUBO_BLOCK_NOT_FOUND_LOCALLY_PREFIX}` }),
    ],
    ['本體不是 JSON', 500, `${KUBO_BLOCK_NOT_FOUND_LOCALLY_PREFIX} (offline)`],
    ['本體是 JSON 陣列', 500, JSON.stringify([`${KUBO_BLOCK_NOT_FOUND_LOCALLY_PREFIX}`])],
    ['Message 欄位缺失', 500, JSON.stringify({ Code: 0, Type: 'error' })],
    ['Message 不是字串', 500, JSON.stringify({ Message: 42 })],
    ['本體為空', 500, ''],
    ['其他狀態碼', 404, NOT_FOUND_BODY],
    ['其他狀態碼', 502, NOT_FOUND_BODY],
  ])('%s（HTTP %i）：不是本機沒有這一塊', async (_label, status, body) => {
    const error = await blockGetError(status, body);
    expect(error).toBeInstanceOf(KuboClientError);
    expect(isKuboBlockNotFoundError(error)).toBe(false);
  });

  it('逾時、網路錯誤、中止與其他例外：不是本機沒有這一塊', () => {
    expect(
      isKuboBlockNotFoundError(new RequestTimeoutError('kubo', 'POST /api/v0/block/get', 1)),
    ).toBe(false);
    expect(isKuboBlockNotFoundError(new TypeError('fetch failed'))).toBe(false);
    expect(isKuboBlockNotFoundError(new DOMException('aborted', 'AbortError'))).toBe(false);
    expect(
      isKuboBlockNotFoundError(new Error(`${KUBO_BLOCK_NOT_FOUND_LOCALLY_PREFIX} (offline)`)),
    ).toBe(false);
    expect(isKuboBlockNotFoundError(undefined)).toBe(false);
  });
});

describe('createKuboClient 的錯誤訊息', () => {
  it('非 2xx 的回應本體只留開頭 300 字元進錯誤訊息，並註明本體的總長度；不超過時原樣保留', async () => {
    let body = 'x'.repeat(300);
    const client = createKuboClient('http://kubo.test', async () =>
      Promise.resolve(new Response(body, { status: 500 })),
    );
    const messageOf = async (run: () => Promise<unknown>): Promise<string> =>
      run().then(
        () => '',
        (error: unknown) => (error as Error).message,
      );
    expect(await messageOf(() => client.blockGet('bafyMissing'))).toBe(
      `kubo /api/v0/block/get 回應非 2xx：HTTP 500 — ${body}`,
    );

    body = `${'a'.repeat(300)}${'b'.repeat(700)}`;
    const excerpt = `${'a'.repeat(300)}…（回應本體共 1000 字元，已截斷）`;
    expect(await messageOf(() => client.blockGet('bafyMissing'))).toBe(
      `kubo /api/v0/block/get 回應非 2xx：HTTP 500 — ${excerpt}`,
    );
    expect(await messageOf(() => client.blockPut(new Uint8Array([1]), 'raw'))).toBe(
      `kubo /api/v0/block/put 回應非 2xx：HTTP 500 — ${excerpt}`,
    );
    expect(await messageOf(() => client.stats())).toBe(
      `kubo /api/v0/repo/stat 回應非 2xx：HTTP 500 — ${excerpt}`,
    );
  });
});

describe('createKuboClient hasBlock', () => {
  // 這個查詢只問「本地有沒有」。不帶離線旗標時，kubo 會為本地沒有的 block 轉向網路抓取；公版
  // 預設關閉 public routing 且沒有 peer，該請求不會結束，DAG 搬遷會停在第一個缺塊。
  it('以離線語意查詢本地是否已有該 block', async () => {
    let path = '';
    let cid = '';
    let offline = '';
    const client = createKuboClient('http://kubo.test', async (input) => {
      const url = new URL(String(input));
      path = url.pathname;
      cid = url.searchParams.get('arg') ?? '';
      offline = url.searchParams.get('offline') ?? '';
      return new Response(JSON.stringify({ Size: 3 }), { status: 200 });
    });

    await expect(client.hasBlock('bafyBlock')).resolves.toBe(true);
    expect(path).toBe('/api/v0/block/stat');
    expect(cid).toBe('bafyBlock');
    expect(offline).toBe('true');
  });

  it('本地沒有該 block 時回 false（非 2xx 一律視為缺塊）', async () => {
    const client = createKuboClient('http://kubo.test', async () =>
      Promise.resolve(new Response('not found', { status: 500 })),
    );

    await expect(client.hasBlock('bafyMissing')).resolves.toBe(false);
  });
});

describe('createKuboClient blockPut', () => {
  it('把呼叫端選定的 raw codec 原樣送進 Kubo query', async () => {
    let codec = '';
    const client = createKuboClient('http://kubo.test', async (input) => {
      const url = new URL(String(input));
      codec = url.searchParams.get('cid-codec') ?? '';
      return new Response(JSON.stringify({ Key: 'bafkRaw' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    await expect(client.blockPut(new Uint8Array([1, 2, 3]), 'raw')).resolves.toBe('bafkRaw');
    expect(codec).toBe('raw');
  });
});

describe('createKuboClient stats', () => {
  it('保留真實 StorageMax，即使 RepoSize 已超過上限也不以 repo+clamped available 冒充', async () => {
    const client = createKuboClient('http://kubo.test', async () =>
      Promise.resolve(
        new Response(JSON.stringify({ RepoSize: 120, StorageMax: 100 }), { status: 200 }),
      ),
    );

    await expect(client.stats()).resolves.toEqual({
      repoSizeBytes: 120,
      availableBytes: 0,
      storageMaxBytes: 100,
    });
  });
});

describe('createKuboClient 的回應本體', () => {
  // fetch 只在本體讀完之後把連線放回連線池；每一種回應處理完都不留下未讀的本體。
  const cases: readonly {
    readonly name: string;
    readonly status: number;
    readonly body: string;
    readonly run: (client: ReturnType<typeof createKuboClient>) => Promise<unknown>;
  }[] = [
    {
      name: 'hasBlock 2xx',
      status: 200,
      body: '{"Key":"bafyBlock","Size":3}',
      run: (c) => c.hasBlock('bafyBlock'),
    },
    {
      name: 'hasBlock 非 2xx',
      status: 500,
      body: '{"Message":"not found"}',
      run: (c) => c.hasBlock('bafyMissing'),
    },
    { name: 'blockGet 2xx', status: 200, body: 'raw-bytes', run: (c) => c.blockGet('bafyBlock') },
    {
      name: 'blockGet 非 2xx',
      status: 500,
      body: 'missing',
      run: (c) => c.blockGet('bafyMissing'),
    },
    {
      name: 'blockPut 2xx',
      status: 200,
      body: '{"Key":"bafyBlock"}',
      run: (c) => c.blockPut(new Uint8Array([1]), 'raw'),
    },
    {
      name: 'blockPut 非 2xx',
      status: 500,
      body: 'rejected',
      run: (c) => c.blockPut(new Uint8Array([1]), 'raw'),
    },
    {
      name: 'stats 2xx',
      status: 200,
      body: '{"RepoSize":1,"StorageMax":2}',
      run: (c) => c.stats(),
    },
    { name: 'stats 非 2xx', status: 500, body: 'unavailable', run: (c) => c.stats() },
  ];

  it.each(cases)('$name：回應本體讀到結尾、沒有取消', async ({ status, body, run }) => {
    let tracked: TrackedBody | undefined;
    const client = createKuboClient('http://kubo.test', async () => {
      const made = trackedResponse(body, status);
      tracked = made.body;
      return made.response;
    });

    await run(client).catch(() => undefined);

    expect(tracked).toBeDefined();
    expect(tracked as TrackedBody).toEqual({ drained: true, cancelled: false });
  });
});

describe('createKuboClient 的請求時限', () => {
  const SHORT = { blockStatMs: 80, blockTransferMs: 80, repoStatMs: 80 } as const;
  const operations: readonly {
    readonly name: string;
    readonly path: string;
    readonly run: (
      client: ReturnType<typeof createKuboClient>,
      signal?: AbortSignal,
    ) => Promise<unknown>;
  }[] = [
    {
      name: 'blockPut',
      path: '/api/v0/block/put',
      run: (c, signal) => c.blockPut(new Uint8Array([1]), 'raw', signal),
    },
    {
      name: 'hasBlock',
      path: '/api/v0/block/stat',
      run: (c, signal) => c.hasBlock('bafyBlock', signal),
    },
    {
      name: 'blockGet',
      path: '/api/v0/block/get',
      run: (c, signal) => c.blockGet('bafyBlock', signal),
    },
    { name: 'stats', path: '/api/v0/repo/stat', run: (c, signal) => c.stats(signal) },
  ];

  it('具名時限常數：block/stat 10 秒、block/put 與 block/get 30 秒、repo/stat 60 秒', () => {
    expect(KUBO_BLOCK_STAT_TIMEOUT_MS).toBe(10_000);
    expect(KUBO_BLOCK_TRANSFER_TIMEOUT_MS).toBe(30_000);
    expect(KUBO_REPO_STAT_TIMEOUT_MS).toBe(60_000);
  });

  it.each(operations)(
    '$name：帶著沒有中止的呼叫端 signal 時，時限照樣觸發，錯誤的 cause 是時限的中止原因',
    async ({ path, run }) => {
      const stalled = stalledFetch('no-response');
      const client = createKuboClient('http://kubo.test', stalled.fetch, SHORT);
      const controller = new AbortController();

      const failure = await run(client, controller.signal).then(
        () => null,
        (error: unknown) => error,
      );

      expect(failure).toBeInstanceOf(RequestTimeoutError);
      expect(failure).toMatchObject({ service: 'kubo', operation: `POST ${path}`, timeoutMs: 80 });
      expect(controller.signal.aborted).toBe(false);
      const sent = stalled.calls[0]?.signal;
      expect(sent?.aborted).toBe(true);
      expect((failure as Error).cause).toBe(sent?.reason);
      expect((failure as Error).cause).toMatchObject({ name: 'TimeoutError' });
    },
  );

  it.each(operations)(
    '$name：呼叫端的 signal 先中止時，以它的原因失敗，並中止送出的請求',
    async ({ run }) => {
      const stalled = stalledFetch('no-response');
      const client = createKuboClient('http://kubo.test', stalled.fetch);
      const controller = new AbortController();
      const reason = new Error('caller stopped');

      const pending = run(client, controller.signal);
      await vi.waitUntil(() => stalled.calls.length === 1);
      controller.abort(reason);

      await expect(pending).rejects.toBe(reason);
      expect(stalled.calls[0]?.signal?.aborted).toBe(true);
    },
  );

  it.each(operations)(
    '$name：對方不回應時，於時限後以點名操作與時限的錯誤失敗，並中止送出的請求',
    async ({ path, run }) => {
      const stalled = stalledFetch('no-response');
      const client = createKuboClient('http://kubo.test', stalled.fetch, SHORT);

      const failure = await run(client).then(
        () => null,
        (error: unknown) => error,
      );

      expect(failure).toBeInstanceOf(RequestTimeoutError);
      expect(failure).toMatchObject({ service: 'kubo', operation: `POST ${path}`, timeoutMs: 80 });
      expect((failure as Error).message).toBe(`kubo POST ${path} 在 80 ms 內沒有完成，已中止請求`);
      expect(stalled.calls).toHaveLength(1);
      expect(new URL(stalled.calls[0]?.url ?? '').pathname).toBe(path);
      expect(stalled.calls[0]?.signal?.aborted).toBe(true);
    },
  );

  it.each(operations.filter(({ name }) => name !== 'hasBlock'))(
    '$name：回應本體送到一半停住時，於時限後以時限錯誤失敗，並中止送出的請求',
    async ({ path, run }) => {
      const stalled = stalledFetch('partial-body');
      const client = createKuboClient('http://kubo.test', stalled.fetch, SHORT);

      const failure = await run(client).then(
        () => null,
        (error: unknown) => error,
      );

      expect(failure).toBeInstanceOf(RequestTimeoutError);
      expect(failure).toMatchObject({ service: 'kubo', operation: `POST ${path}`, timeoutMs: 80 });
      expect(stalled.calls[0]?.signal?.aborted).toBe(true);
    },
  );

  it('hasBlock：狀態碼已到而回應本體停住時，於時限後依狀態碼回答，並中止送出的請求', async () => {
    const stalled = stalledFetch('partial-body');
    const client = createKuboClient('http://kubo.test', stalled.fetch, SHORT);

    await expect(client.hasBlock('bafyBlock')).resolves.toBe(true);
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

    it('stats：對方接受連線但不回應時，於時限後以時限錯誤失敗，伺服器端看到連線關閉', async () => {
      server = await startStalledServer('no-response');
      const client = createKuboClient(server.url, globalThis.fetch, SHORT);

      await expect(client.stats()).rejects.toBeInstanceOf(RequestTimeoutError);
      expect(server.requests()).toBe(1);
      await server.connectionClosed();
    });

    it('blockGet：回應本體送到一半停住時，於時限後以時限錯誤失敗，伺服器端看到連線關閉', async () => {
      server = await startStalledServer('partial-body');
      const client = createKuboClient(server.url, globalThis.fetch, SHORT);

      await expect(client.blockGet('bafyBlock')).rejects.toBeInstanceOf(RequestTimeoutError);
      await server.connectionClosed();
    });
  });

  it('未指定時限時，各操作採用對應的具名常數，並把 signal 交給 fetch', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const signals: (AbortSignal | null | undefined)[] = [];
    try {
      const client = createKuboClient('http://kubo.test', async (input, init) => {
        signals.push(init?.signal);
        const path = new URL(String(input)).pathname;
        if (path === '/api/v0/block/put') return new Response('{"Key":"bafyBlock"}');
        if (path === '/api/v0/repo/stat') return new Response('{"RepoSize":1,"StorageMax":2}');
        return new Response('x');
      });
      await client.hasBlock('bafyBlock');
      await client.blockPut(new Uint8Array([1]), 'raw');
      await client.blockGet('bafyBlock');
      await client.stats();
      expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([
        KUBO_BLOCK_STAT_TIMEOUT_MS,
        KUBO_BLOCK_TRANSFER_TIMEOUT_MS,
        KUBO_BLOCK_TRANSFER_TIMEOUT_MS,
        KUBO_REPO_STAT_TIMEOUT_MS,
      ]);
      expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);
    } finally {
      timeout.mockRestore();
    }
  });
});
