/**
 * 客戶端測試用的本機 HTTP 伺服器：接受連線與請求之後保持連線、不送完回應，供測試確認 Cluster／Kubo 客戶端在
 * 請求時限到了時失敗並關閉連線。只監聽 127.0.0.1。
 */
import { createServer, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';

/** 伺服器收到請求之後的行為。 */
export type StallMode =
  /** 不送出任何回應。 */
  | 'no-response'
  /** 送出 200 與回應本體的開頭，之後保持連線、停在這裡。 */
  | 'partial-body';

/** 執行中的伺服器。 */
export interface StalledServer {
  /** 伺服器的網址，例如 `http://127.0.0.1:12345`。 */
  readonly url: string;
  /** 已收到的請求數。 */
  readonly requests: () => number;
  /** 等到伺服器端看到某一個請求的連線被關閉。 */
  readonly connectionClosed: () => Promise<void>;
  /** 關閉伺服器與所有連線。 */
  readonly close: () => Promise<void>;
}

/**
 * 啟動一個收到請求後停住回應的伺服器。
 *
 * @param mode 收到請求之後的行為。
 * @returns 執行中的伺服器。
 */
export async function startStalledServer(mode: StallMode): Promise<StalledServer> {
  let requests = 0;
  const pending: ServerResponse[] = [];
  let resolveClosed: (() => void) | undefined;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const server: Server = createServer((req, res) => {
    requests += 1;
    pending.push(res);
    req.socket.once('close', () => resolveClosed?.());
    // 讀完請求本體，讓伺服器端只停在「不回應」這一步。
    req.resume();
    if (mode === 'partial-body') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"partial":');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('stalled server：無法取得監聽位址');
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests: () => requests,
    connectionClosed: () => closed,
    close: async () => {
      for (const res of pending) res.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
