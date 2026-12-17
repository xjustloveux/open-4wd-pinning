/**
 * Circuit Relay v2 slot 保留 — 不可直達（嚴格 NAT）的 client 只對 relayAddrs 中
 * 明示受信的位址逐一建立 reservation；首個成功即止。直接連線全失時以退避與亂數間隔重撥選定的
 * bootstrap 並重試 relay，直到連線持續一段時間。libp2p 面注入。
 */
import { multiaddr, type Multiaddr } from '@multiformats/multiaddr';

/** 明示建立 Circuit Relay v2 reservation 並回報目前連線的最小節點面。 */
export interface RelayRecoveryNode {
  /** 建立 explicit `<relay>/p2p-circuit` listener；完成代表 v2 reservation 已成立。 */
  reserveRelay(address: Multiaddr): Promise<void>;
  /** 目前所有直連／relay 連線快照。 */
  getConnections(): readonly unknown[];
}

/** 可重用的 libp2p transport listener 最小面。 */
export interface ExplicitRelayListener {
  /** 對指定 relay 建立／更新 Circuit Relay v2 reservation。 */
  listen(address: Multiaddr): Promise<void>;
}

/** 最小 transport-manager surface，用來建立明示 relay reservation。 */
export interface ExplicitRelayTransportNode {
  /** 目前所有直連／relay 連線快照。 */
  getConnections(): readonly unknown[];
  /** libp2p transport manager；listen 完成才代表 reservation 已成立。 */
  readonly components: {
    readonly transportManager: {
      listen(addresses: readonly Multiaddr[]): Promise<void>;
      getListeners(): readonly ExplicitRelayListener[];
    };
  };
}

/**
 * 將 libp2p node 收斂成只允許明示 relay 位址的 reservation adapter。
 *
 * @param node - 具 transport manager 的 libp2p node。
 * @returns 不會啟動全域 relay discovery 的 recovery node。
 */
export function makeExplicitRelayReservationNode(
  node: ExplicitRelayTransportNode,
): RelayRecoveryNode {
  const manager = node.components.transportManager;
  let ownedListener: ExplicitRelayListener | null = null;
  let reservationTail = Promise.resolve();

  const reserve = async (address: Multiaddr): Promise<void> => {
    const circuitAddress = address.encapsulate('/p2p-circuit');
    if (ownedListener !== null) {
      await ownedListener.listen(circuitAddress);
      return;
    }

    const before = new Set(manager.getListeners());
    let failed = false;
    let failure: unknown;
    try {
      await manager.listen([circuitAddress]);
    } catch (cause) {
      failed = true;
      failure = cause;
    } finally {
      ownedListener = manager.getListeners().find((listener) => !before.has(listener)) ?? null;
    }

    if (failed) throw failure;
    if (ownedListener === null)
      throw new Error('Explicit relay transport listener was not registered');
  };

  return {
    getConnections: () => node.getConnections(),
    reserveRelay: (address) => {
      const pending = reservationTail.then(
        () => reserve(address),
        () => reserve(address),
      );
      reservationTail = pending.then(
        () => undefined,
        () => undefined,
      );
      return pending;
    },
  };
}

/**
 * 直接連線全失後重撥的第一次間隔上限（毫秒）。第 k 次（從 0 起算）重撥前的等候取
 * min(DIRECT_LOSS_REDIAL_MAX_MS, DIRECT_LOSS_REDIAL_BASE_MS × 2^k) 的一半到全額之間的均勻亂數，
 * 多個分頁或玩家同時斷線時重撥時間錯開。
 */
export const DIRECT_LOSS_REDIAL_BASE_MS = 1_000;

/**
 * 重撥間隔的上限（毫秒）。間隔依 1、2、4、8、16 秒倍增後停在 16 秒：bootstrap 重新啟動後，最晚在
 * 16 秒內的下一次重撥接回。
 */
export const DIRECT_LOSS_REDIAL_MAX_MS = 16_000;

/**
 * 直接連線全失、一直連不上時回報無法使用的時間（毫秒，自這段中斷開始起算）。撥號立即失敗時，第 1 到
 * 第 7 輪撥號的開始時間上限依序為 0、1、3、7、15、31、47 秒，60 秒內至少撥 7 輪；每個位址的撥號受
 * libp2p 單一位址逾時（6 秒）限制，對端沒有回應時輪數較少。
 */
export const DIRECT_LOSS_UNAVAILABLE_AFTER_MS = 60_000;

/**
 * 中斷後接上的連線要持續多久才算恢復（毫秒）。未滿這段時間又斷線時，重撥沿用同一段中斷的退避次數，
 * 回報時間也從同一段中斷開始起算，撥號間隔依退避拉長到 8 至 16 秒。取重撥間隔上限
 * DIRECT_LOSS_REDIAL_MAX_MS：連線撐過這段時間才斷時，相鄰兩段中斷的開始時間至少相隔 16 秒，每段中斷
 * 立即撥出的第一次撥號不比退避到上限後的間隔更密；畫面上的中斷狀態每次至少維持 16 秒。
 */
export const DIRECT_LOSS_STABLE_MS = DIRECT_LOSS_REDIAL_MAX_MS;

/**
 * 第 attempt 次重撥前的等候時間。
 *
 * @param attempt 從 0 起算的重撥序號。
 * @param random 回傳 [0, 1) 的亂數來源。
 * @returns 間隔上限的一半到全額之間的毫秒數。
 */
export function directLossRedialDelayMs(attempt: number, random: () => number): number {
  const ceiling = Math.min(DIRECT_LOSS_REDIAL_MAX_MS, DIRECT_LOSS_REDIAL_BASE_MS * 2 ** attempt);
  return Math.round(ceiling / 2 + (random() * ceiling) / 2);
}

/** 直接連線全失後重撥 bootstrap 與建立 relay reservation 的節點面。 */
export interface DirectLossRecoveryNode extends RelayRecoveryNode {
  /** 撥號到指定位址；signal 中止時結束撥號。 */
  dial(address: Multiaddr, options: { readonly signal: AbortSignal }): Promise<unknown>;
}

/** 直接連線全失後的重撥與 relay recovery 依賴。 */
export interface DirectLossRecoveryOptions {
  /** 提供撥號、可驗證 reservation 與連線快照的目前節點。 */
  readonly node: DirectLossRecoveryNode;
  /** 這個線上世代選定的 bootstrap 位址；重撥只用這份清單。 */
  readonly bootstrapAddrs: readonly string[];
  /** 僅接受已由本機部署／玩家設定明示授權的 relay，不能傳入社群 bootstrap 清單。 */
  readonly relayAddrs: readonly string[];
  /** 回呼屬於目前的線上世代時為 true。 */
  readonly isCurrent: () => boolean;
  /** 一段中斷開始（true）與結束（連線持續 DIRECT_LOSS_STABLE_MS，false）時各呼叫一次。 */
  readonly onInterruptedChange: (interrupted: boolean) => void;
  /**
   * 一段中斷持續 DIRECT_LOSS_UNAVAILABLE_AFTER_MS 時呼叫一次；那一刻有未滿恢復時間的連線時，等這條
   * 連線斷線才呼叫，撐滿恢復時間則不呼叫。呼叫後照常重撥，恢復時 onInterruptedChange(false)。
   */
  readonly onUnavailable: () => void;
  /** 重撥間隔的亂數來源；省略時為 Math.random。 */
  readonly random?: () => number;
  /** 計時器；省略時為全域 setTimeout／clearTimeout。 */
  readonly timers?: {
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
  };
}

/** 直接連線全失後的重撥協調器。 */
export interface DirectLossRecovery {
  /**
   * 連線開啟、關閉與冷啟動檢查時呼叫：連線數歸零時開始或接續重撥，有連線時停止重撥並等連線持續
   * DIRECT_LOSS_STABLE_MS。
   */
  onConnectionChange(): void;
  /** 停止重撥、中止進行中的撥號，等進行中的一輪結束。 */
  close(): Promise<void>;
}

/**
 * 建立直接連線全失後的重撥協調器。一段中斷從連線數歸零開始，到連線持續 DIRECT_LOSS_STABLE_MS 為止；
 * 期間短暫接上又斷線時，退避次數、回報計時與中斷狀態延續。每一輪依序撥號到每個選定的 bootstrap，撥完
 * 連線數為零時再向明示 relay 建立 reservation；之後依 directLossRedialDelayMs 的間隔重複，直到中斷
 * 結束、世代結束或 close。同一時間最多一輪；每段中斷各只有一個重撥、回報與恢復計時器。
 *
 * @param options 節點、選定的 bootstrap 與 relay、世代判斷與狀態回呼。
 * @returns 重撥協調器。
 */
export function makeDirectLossRecovery(options: DirectLossRecoveryOptions): DirectLossRecovery {
  const timers = options.timers ?? {
    setTimeout: (callback: () => void, ms: number): unknown => setTimeout(callback, ms),
    clearTimeout: (handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  const random = options.random ?? Math.random;
  const bootstrapAddrs = options.bootstrapAddrs.map((address) => multiaddr(address));
  interface Outage {
    /** 下一次重撥的退避序號。 */
    attempt: number;
    /** 這段中斷的第一輪已開始。 */
    started: boolean;
    redialTimer: unknown;
    /** 有連線時等它持續 DIRECT_LOSS_STABLE_MS 的計時器。 */
    stableTimer: unknown;
    unavailableTimer: unknown;
    /** 回報時刻有未滿恢復時間的連線：這條連線斷線時回報。 */
    unavailableDue: boolean;
    reported: boolean;
    readonly controller: AbortController;
  }
  let outage: Outage | null = null;
  let closed = false;
  /** 進行中的一輪（同一時間最多一輪，可能屬於已結束的中斷）。 */
  let round: Promise<void> | null = null;
  const connected = (): boolean => options.node.getConnections().length > 0;
  const active = (current: Outage): boolean => outage === current && !closed && options.isCurrent();
  const clearTimer = (handle: unknown): void => {
    if (handle !== null) timers.clearTimeout(handle);
  };

  const endOutage = (current: Outage, notify: boolean): void => {
    if (outage !== current) return;
    outage = null;
    clearTimer(current.redialTimer);
    clearTimer(current.stableTimer);
    clearTimer(current.unavailableTimer);
    current.controller.abort();
    if (notify) options.onInterruptedChange(false);
  };

  const reportUnavailable = (current: Outage): void => {
    if (current.reported) return;
    current.reported = true;
    options.onUnavailable();
  };

  const awaitStable = (current: Outage): void => {
    if (current.stableTimer !== null) return;
    current.stableTimer = timers.setTimeout(() => {
      current.stableTimer = null;
      if (active(current) && connected()) endOutage(current, true);
      else check();
    }, DIRECT_LOSS_STABLE_MS);
  };

  const runRound = async (current: Outage): Promise<void> => {
    for (const address of bootstrapAddrs) {
      if (!active(current) || connected()) return;
      try {
        await options.node.dial(address, { signal: current.controller.signal });
      } catch {
        // 撥號失敗：試下一個位址，全數失敗時等下一輪。
      }
    }
    if (active(current) && !connected() && options.relayAddrs.length > 0)
      await reserveRelaySlot(options.node, options.relayAddrs);
  };

  const startRound = (): void => {
    const current = outage;
    if (current === null || round !== null) return;
    current.started = true;
    const pending = runRound(current).finally(() => {
      round = null;
      settle();
    });
    round = pending;
  };

  const scheduleRedial = (current: Outage): void => {
    if (current.redialTimer !== null || round !== null) return;
    const delay = directLossRedialDelayMs(current.attempt, random);
    current.attempt += 1;
    // 中斷結束（endOutage）與接上連線（check）都會撤除這個計時器：觸發時 current 是目前的中斷。
    current.redialTimer = timers.setTimeout(() => {
      current.redialTimer = null;
      startRound();
    }, delay);
  };

  /**
   * 一輪結束後：有連線時等它持續；這段中斷在前一段中斷的一輪進行中開始時，立即開始它的第一輪；其餘
   * 情形排下一輪。
   */
  const settle = (): void => {
    const current = outage;
    if (closed || current === null) return;
    if (!options.isCurrent()) {
      endOutage(current, false);
      return;
    }
    if (connected()) awaitStable(current);
    else if (!current.started) startRound();
    else scheduleRedial(current);
  };

  const check = (): void => {
    if (closed) return;
    const current = outage;
    if (!options.isCurrent()) {
      if (current !== null) endOutage(current, false);
      return;
    }
    if (connected()) {
      if (current === null) return;
      clearTimer(current.redialTimer);
      current.redialTimer = null;
      awaitStable(current);
      return;
    }
    if (current !== null) {
      clearTimer(current.stableTimer);
      current.stableTimer = null;
      if (current.unavailableDue) reportUnavailable(current);
      if (round === null) scheduleRedial(current);
      return;
    }
    const next: Outage = {
      attempt: 0,
      started: false,
      redialTimer: null,
      stableTimer: null,
      unavailableTimer: null,
      unavailableDue: false,
      reported: false,
      controller: new AbortController(),
    };
    next.unavailableTimer = timers.setTimeout(() => {
      next.unavailableTimer = null;
      if (!active(next)) return;
      if (connected()) next.unavailableDue = true;
      else reportUnavailable(next);
    }, DIRECT_LOSS_UNAVAILABLE_AFTER_MS);
    outage = next;
    options.onInterruptedChange(true);
    startRound();
  };

  return {
    // libp2p 先由內部的連線管理更新連線清單，再派送給節點上的監聽者：事件當下讀到的連線數已更新。
    onConnectionChange: check,
    close: async () => {
      closed = true;
      if (outage !== null) endOutage(outage, false);
      await round?.catch(() => undefined);
    },
  };
}

/**
 * 逐一對受信 relay 建立 explicit circuit listener，並等待 v2 reservation 完成。
 *
 * @param node - 目前 libp2p node。
 * @param relayAddrs - 明示的 relay multiaddr，依序嘗試。
 * @returns 是否至少連上一個 relay。
 */
export async function reserveRelaySlot(
  node: Pick<RelayRecoveryNode, 'reserveRelay'>,
  relayAddrs: readonly string[],
): Promise<boolean> {
  for (const addr of relayAddrs) {
    try {
      await node.reserveRelay(multiaddr(addr));
      return true;
    } catch {
      continue; // 此 relay 不可達＝試下一個
    }
  }
  return false;
}
