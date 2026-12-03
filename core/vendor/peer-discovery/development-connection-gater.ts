/**
 * development 部署階段專用的 libp2p 撥號閘：讓瀏覽器能連上本機開發服務（例如 `pnpm start:signer` 的
 * `/ip4/127.0.0.1/tcp/4012/ws`）。
 *
 * libp2p 的瀏覽器預設閘一律拒絕不加密的 `/ws` 與私有位址。這裡只多放行一種位址：IP 恰為
 * `127.0.0.1` 或 `::1`、經 TCP 的不加密 WebSocket（可帶 `/p2p/`）。其他位址照預設判斷拒絕不加密
 * WebSocket 與私有位址；私有位址的判斷刻意從寬（保留、鏈結本機、CGNAT、多播、IPv4 對映 IPv6 一律
 * 視為私有），寧可多拒。private-playtest 與 public 不使用本閘，完全沿用 libp2p 預設。
 */
import type { Multiaddr } from '@multiformats/multiaddr';

interface Component {
  readonly name: string;
  readonly value?: string;
}

const LOOPBACK_HOSTS: Readonly<Record<string, string>> = Object.freeze({
  ip4: '127.0.0.1',
  ip6: '::1',
});

function componentsOf(address: Multiaddr): readonly Component[] {
  return address.getComponents() as readonly Component[];
}

/**
 * 是否為放行的本機迴路 WebSocket：`/ip4/127.0.0.1|/ip6/::1` → `/tcp/<port>` → `/ws`，之後只能接 `/p2p/<id>`。
 *
 * @param address 撥號目標。
 * @returns 符合時為 true。
 */
export function isLoopbackWebSocket(address: Multiaddr): boolean {
  const [host, transport, websocket, ...rest] = componentsOf(address);
  return (
    host !== undefined &&
    LOOPBACK_HOSTS[host.name] !== undefined &&
    host.value === LOOPBACK_HOSTS[host.name] &&
    transport?.name === 'tcp' &&
    websocket?.name === 'ws' &&
    rest.length <= 1 &&
    rest.every((component) => component.name === 'p2p')
  );
}

/** 不加密的 WebSocket：含 `ws` 而沒有 `tls`（`wss` 視為加密）。 */
function isInsecureWebSocket(components: readonly Component[]): boolean {
  const names = components.map((component) => component.name);
  return names.includes('ws') && !names.includes('tls');
}

function ip4Octets(value: string): number[] | null {
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => (/^\d{1,3}$/u.test(part) ? Number(part) : NaN));
  return octets.every((octet) => Number.isInteger(octet) && octet <= 255) ? octets : null;
}

function isPrivateIp4(value: string): boolean {
  const octets = ip4Octets(value);
  if (octets === null) return true;
  const [a, b] = octets as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function isPrivateIp6(value: string): boolean {
  const lower = value.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  if (lower.includes('.') || lower.startsWith('::ffff:')) return true;
  const first = Number.parseInt(lower.split(':')[0] || '0', 16);
  if (!Number.isFinite(first)) return true;
  return (
    (first & 0xfe00) === 0xfc00 || // fc00::/7 唯一本地位址
    (first & 0xffc0) === 0xfe80 || // fe80::/10 鏈結本機
    (first & 0xff00) === 0xff00 // ff00::/8 多播
  );
}

/** 位址開頭的主機是否為私有（從寬判斷）。 */
function isPrivateHost(components: readonly Component[]): boolean {
  const host = components[0];
  if (host === undefined) return false;
  const value = host.value ?? '';
  switch (host.name) {
    case 'ip4':
      return isPrivateIp4(value);
    case 'ip6':
      return isPrivateIp6(value);
    case 'dns':
    case 'dns4':
    case 'dns6':
    case 'dnsaddr':
      return value === 'localhost' || value.endsWith('.localhost');
    default:
      return false;
  }
}

/**
 * development 的撥號拒絕判斷：放行本機迴路 WebSocket，其餘拒絕不加密 WebSocket 與私有位址。
 *
 * @param address 撥號目標。
 * @returns 拒絕時為 true。
 */
export function denyDevelopmentDial(address: Multiaddr): boolean {
  if (isLoopbackWebSocket(address)) return false;
  const components = componentsOf(address);
  return isInsecureWebSocket(components) || isPrivateHost(components);
}
