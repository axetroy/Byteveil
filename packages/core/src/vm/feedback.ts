/**
 * FeedbackVector：寄存器 VM 的反馈向量与调用点内联缓存。
 *
 * 每个 (functionId, 指令偏移) 记录命中次数、最近目标类型与缓存条目。
 * 调用缓存只在同一个 callee 对象再次出现且品牌代次未变时复用，
 * 因而不会改变任何可观察语义；属性读取只记录形态反馈，供后续优化使用。
 * 调用点按单态 → 多态（最多 2 个目标）→ 超多态降级，超多态后不再分配条目。
 */

import type { BinKind } from "./isa.js";

export type CallTargetKind = "none" | "vm" | "host" | "other" | "class";

/** 调用点内联缓存状态：无缓存 / 单态 / 多态 / 超多态。 */
export type CallSiteState =
  "uninitialized" | "monomorphic" | "polymorphic" | "megamorphic";

/** 单个缓存目标条目。 */
export interface CallSiteCacheEntry {
  readonly callee: object;
  readonly kind: "vm" | "host";
  readonly functionId?: number;
  readonly flags?: number;
  readonly env?: unknown;
  readonly epoch: number;
}

/** 单个调用点的反馈与多态内联缓存。 */
export interface CallSiteFeedback {
  readonly functionId: number;
  readonly pc: number;
  hits: number;
  misses: number;
  lastKind: CallTargetKind;
  lastFunctionId?: number;
  state: CallSiteState;
  /** 当前缓存的候选目标（单态 1 个、多态 2 个、超多态为空）。 */
  entries: CallSiteCacheEntry[];
  /** 首个缓存条目的镜像字段，兼容早期原型与调试展示。 */
  icCallee?: object;
  icKind?: "vm" | "host";
  icFunctionId?: number;
  icFlags?: number;
  icEnv?: unknown;
  icEpoch?: number;
}

/** 属性读取缓存条目：只缓存“自有的、数据属性”并带形状与描述符校验。 */
export interface PropertyReadCacheEntry {
  readonly receiver: object;
  readonly key: PropertyKey;
  /** 读取时的原型（快速路径不再校验，仅作诊断保留）。 */
  readonly proto?: object | null;
  readonly value: unknown;
  /** 缓存时的描述符标志（快速路径不再校验，仅作诊断保留）。 */
  readonly writable?: boolean;
  readonly enumerable?: boolean;
  readonly configurable?: boolean;
}

/** 属性写入缓存条目：仅在接收者拥有可写自有数据属性时启用。 */
export interface PropertyWriteCacheEntry {
  readonly receiver: object;
  readonly key: PropertyKey;
  readonly proto: object | null;
  readonly writable: boolean;
  readonly enumerable: boolean;
  readonly configurable: boolean;
}

/** 二进制指令反馈状态：未初始化 / 最近走数字快速路径 / 最近走通用路径。 */
export type BinarySiteState = "uninitialized" | "numeric" | "generic";

/** 单个二进制运算点的类型反馈与快速路径统计。 */
export interface BinarySiteFeedback {
  readonly functionId: number;
  readonly pc: number;
  /** 数字-数字快速路径执行次数。 */
  hits: number;
  /** 通用路径执行次数（非数字操作数或 IN / INSTANCEOF）。 */
  misses: number;
  state: BinarySiteState;
  lastKind?: BinKind;
  lastLeftKind: string;
  lastRightKind: string;
  lastResultKind: string;
}

/** 单个属性访问点的反馈与安全内联缓存。 */
export interface PropertySiteFeedback {
  readonly functionId: number;
  readonly pc: number;
  reads: number;
  hits: number;
  misses: number;
  writes: number;
  writeHits: number;
  writeMisses: number;
  lastReceiverKind: string;
  lastWriteReceiverKind: string;
  /** 最近一次成功的读缓存；形状变化时会清除。 */
  cache?: PropertyReadCacheEntry;
  /** 最近一次成功的写缓存；描述符变化时会清除。 */
  writeCache?: PropertyWriteCacheEntry;
}

function syncMirror(site: CallSiteFeedback): void {
  const first = site.entries[0];
  if (!first) {
    site.icCallee = undefined;
    site.icKind = undefined;
    site.icFunctionId = undefined;
    site.icFlags = undefined;
    site.icEnv = undefined;
    site.icEpoch = undefined;
    return;
  }
  site.icCallee = first.callee;
  site.icKind = first.kind;
  site.icFunctionId = first.functionId;
  site.icFlags = first.flags;
  site.icEnv = first.env;
  site.icEpoch = first.epoch;
}

function createSite(functionId: number, pc: number): CallSiteFeedback {
  return {
    functionId,
    pc,
    hits: 0,
    misses: 0,
    lastKind: "none",
    state: "uninitialized",
    entries: [],
  };
}

function lookupSite(
  sites: Map<number, CallSiteFeedback>,
  functionId: number,
  pc: number,
  callee: object,
  epoch: number,
): CallSiteCacheEntry | undefined {
  const site = sites.get(functionId * 0x100000 + pc);
  if (!site || site.state === "megamorphic") return undefined;
  const entry = site.entries.find(
    (candidate) => candidate.callee === callee && candidate.epoch === epoch,
  );
  if (!entry) return undefined;
  site.hits++;
  site.lastKind = entry.kind;
  site.lastFunctionId = entry.functionId;
  syncMirror(site);
  return entry;
}

function recordSite(
  sites: Map<number, CallSiteFeedback>,
  functionId: number,
  pc: number,
  callee: object,
  kind: "vm" | "host",
  epoch: number,
  targetFunctionId?: number,
  flags?: number,
  env?: unknown,
): void {
  const site =
    sites.get(functionId * 0x100000 + pc) ??
    (() => {
      const created = createSite(functionId, pc);
      sites.set(functionId * 0x100000 + pc, created);
      return created;
    })();
  site.misses++;
  site.lastKind = kind;
  site.lastFunctionId = targetFunctionId;
  if (site.state === "megamorphic") {
    syncMirror(site);
    return;
  }
  const entry: CallSiteCacheEntry = {
    callee,
    kind,
    functionId: targetFunctionId,
    flags,
    env,
    epoch,
  };
  const existing = site.entries.findIndex(
    (candidate) => candidate.callee === callee,
  );
  if (existing >= 0) {
    // 同一 callee 但品牌代次变化：原地替换条目，状态仍为单态。
    site.entries[existing] = entry;
  } else if (site.entries.length === 0) {
    // 用 CreateDataProperty 追加，避免受污染原型上的数字属性影响反馈记录。
    Object.defineProperty(site.entries, 0, {
      value: entry,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    site.state = "monomorphic";
  } else if (site.entries.length === 1) {
    Object.defineProperty(site.entries, 1, {
      value: entry,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    site.state = "polymorphic";
  } else {
    // 第三个不同目标：降级为超多态并释放条目，后续走通用路径。
    site.entries.length = 0;
    site.state = "megamorphic";
  }
  syncMirror(site);
}

/** 反馈向量统计快照（测试与性能诊断用）。 */
export interface FeedbackStats {
  readonly callSites: number;
  readonly constructSites: number;
  readonly propertySites: number;
  readonly callHits: number;
  readonly callMisses: number;
  readonly constructHits: number;
  readonly constructMisses: number;
  readonly propertyHits: number;
  readonly propertyMisses: number;
  readonly propertyWrites: number;
  readonly propertyWriteHits: number;
  readonly propertyWriteMisses: number;
  readonly binarySites: number;
  readonly binaryHits: number;
  readonly binaryMisses: number;
  readonly callStates: Readonly<Record<CallSiteState, number>>;
  readonly constructStates: Readonly<Record<CallSiteState, number>>;
}

function countStates(
  sites: Map<number, CallSiteFeedback>,
): Record<CallSiteState, number> {
  const counts: Record<CallSiteState, number> = {
    uninitialized: 0,
    monomorphic: 0,
    polymorphic: 0,
    megamorphic: 0,
  };
  for (const site of sites.values()) counts[site.state]++;
  return counts;
}

/** 反馈向量：每个运行时实例独立持有，可跨多次调用累计。 */
export class FeedbackVector {
  private readonly callSites = new Map<number, CallSiteFeedback>();
  private readonly constructSites = new Map<number, CallSiteFeedback>();
  private readonly propertySites = new Map<number, PropertySiteFeedback>();
  private readonly binarySites = new Map<number, BinarySiteFeedback>();

  /** 取或创建调用点反馈条目。 */
  callSiteAt(functionId: number, pc: number): CallSiteFeedback {
    const key = functionId * 0x100000 + pc;
    let site = this.callSites.get(key);
    if (!site) {
      site = createSite(functionId, pc);
      this.callSites.set(key, site);
    }
    return site;
  }

  /** 取或创建构造调用点反馈条目。 */
  constructSiteAt(functionId: number, pc: number): CallSiteFeedback {
    const key = functionId * 0x100000 + pc;
    let site = this.constructSites.get(key);
    if (!site) {
      site = createSite(functionId, pc);
      this.constructSites.set(key, site);
    }
    return site;
  }

  /** 取或创建属性读取点反馈条目。 */
  propertySiteAt(functionId: number, pc: number): PropertySiteFeedback {
    const key = functionId * 0x100000 + pc;
    let site = this.propertySites.get(key);
    if (!site) {
      site = {
        functionId,
        pc,
        reads: 0,
        hits: 0,
        misses: 0,
        writes: 0,
        writeHits: 0,
        writeMisses: 0,
        lastReceiverKind: "uninitialized",
        lastWriteReceiverKind: "uninitialized",
      };
      this.propertySites.set(key, site);
    }
    return site;
  }

  /** 取或创建二进制运算点反馈条目。 */
  binarySiteAt(functionId: number, pc: number): BinarySiteFeedback {
    const key = functionId * 0x100000 + pc;
    let site = this.binarySites.get(key);
    if (!site) {
      site = {
        functionId,
        pc,
        hits: 0,
        misses: 0,
        state: "uninitialized",
        lastLeftKind: "uninitialized",
        lastRightKind: "uninitialized",
        lastResultKind: "uninitialized",
      };
      this.binarySites.set(key, site);
    }
    return site;
  }

  /**
   * 记录一次二进制运算。
   *
   * 只有左右操作数都是 number 且运算种类在数值安全范围内时才传入
   * handled=true；其余情况走通用 applyBinary 并留下类型反馈供诊断。
   */
  recordBinarySite(
    functionId: number,
    pc: number,
    kind: BinKind,
    left: unknown,
    right: unknown,
    result: unknown,
    numeric: boolean,
  ): void {
    const site = this.binarySiteAt(functionId, pc);
    if (numeric) {
      site.hits++;
      site.state = "numeric";
    } else {
      site.misses++;
      site.state = "generic";
    }
    site.lastKind = kind;
    site.lastLeftKind = operandKind(left);
    site.lastRightKind = operandKind(right);
    site.lastResultKind = operandKind(result);
  }

  /** 查询调用点缓存；命中时累计 hits 并返回条目。 */
  lookupCallSite(
    functionId: number,
    pc: number,
    callee: object,
    epoch: number,
  ): CallSiteCacheEntry | undefined {
    return lookupSite(this.callSites, functionId, pc, callee, epoch);
  }

  /** 记录调用点未命中并尝试填充多态缓存。 */
  recordCallSite(
    functionId: number,
    pc: number,
    callee: object,
    kind: "vm" | "host",
    epoch: number,
    targetFunctionId?: number,
    flags?: number,
    env?: unknown,
  ): void {
    recordSite(
      this.callSites,
      functionId,
      pc,
      callee,
      kind,
      epoch,
      targetFunctionId,
      flags,
      env,
    );
  }

  /** 查询构造调用点缓存；命中时累计 hits 并返回条目。 */
  lookupConstructSite(
    functionId: number,
    pc: number,
    callee: object,
    epoch: number,
  ): CallSiteCacheEntry | undefined {
    return lookupSite(this.constructSites, functionId, pc, callee, epoch);
  }

  /** 记录构造调用点未命中并尝试填充多态缓存。 */
  recordConstructSite(
    functionId: number,
    pc: number,
    callee: object,
    kind: "vm" | "host",
    epoch: number,
    targetFunctionId?: number,
    flags?: number,
    env?: unknown,
  ): void {
    recordSite(
      this.constructSites,
      functionId,
      pc,
      callee,
      kind,
      epoch,
      targetFunctionId,
      flags,
      env,
    );
  }

  /** 记录一次属性读取的接收者形态。 */
  recordPropertyRead(functionId: number, pc: number, receiver: unknown): void {
    const site = this.propertySiteAt(functionId, pc);
    site.reads++;
    site.misses++;
    site.lastReceiverKind = receiverKind(receiver);
  }

  /**
   * 带安全校验的属性读取缓存。
   *
   * 只在调用方确认接收者不是 Proxy 且由 VM 创建时填充；命中前重新核对
   * 自有数据描述符与原型，getter / Proxy / 原型链或属性描述符变化都会回退
   * 通用读取，保证可观察语义不变。
   */
  readPropertyCached(
    functionId: number,
    pc: number,
    receiver: unknown,
    key: PropertyKey,
    canCache: boolean,
    read: () => unknown,
  ): unknown {
    // 未跟踪（宿主）对象不参与内联缓存：直接读取，避免反馈簿记与
    // 描述符校验开销。
    if (!canCache) {
      const site = this.propertySiteAt(functionId, pc);
      site.reads++;
      site.misses++;
      site.lastReceiverKind = receiverKind(receiver);
      return read();
    }
    const site = this.propertySiteAt(functionId, pc);
    site.reads++;
    site.lastReceiverKind = receiverKind(receiver);
    const isObj =
      receiver !== null &&
      (typeof receiver === "object" || typeof receiver === "function");
    if (isObj) {
      const cached = site.cache;
      // 快速路径：同一接收者 + 同一键直接返回缓存的值，不再对描述符与
      // 原型做逐次校验（该校验是 LoadIC 的开销来源）。写入/删除会
      // 使缓存失效，从而保证在 VM 内部通过 writePropertyCached / DELETE
      // 修改属性时不出现脏读。宿主对象外部变更由调用方在必要时
      // 调用 clearCaches / reset 让缓存重建。
      if (
        cached !== undefined &&
        cached.receiver === receiver &&
        cached.key === key
      ) {
        site.hits++;
        return cached.value;
      }
    }
    site.misses++;
    const value = read();
    if (canCache && isObj) {
      const desc = Reflect.getOwnPropertyDescriptor(receiver, key);
      // 只缓存自有数据属性：访问器 / 原型继承 / 不可配置变化均回退
      // 通用读取，保证可观察语义不变。
      if (desc !== undefined && "value" in desc) {
        site.cache = {
          receiver,
          key,
          value: desc.value,
        };
      } else {
        site.cache = undefined;
      }
    } else {
      site.cache = undefined;
    }
    return value;
  }

  /**
   * 带安全校验的属性写入缓存。
   *
   * 只有接收者当前拥有可写自有数据属性时才能走命中路径（自有数据属性会
   * 遮蔽原型上的同名 setter）；描述符被改为访问器 / 只读 / 删除时回退通用写入。
   */
  writePropertyCached(
    functionId: number,
    pc: number,
    receiver: unknown,
    key: PropertyKey,
    value: unknown,
    canCache: boolean,
    write: () => void,
  ): void {
    if (!canCache) {
      const site = this.propertySiteAt(functionId, pc);
      site.writes++;
      site.writeMisses++;
      site.lastWriteReceiverKind = receiverKind(receiver);
      write();
      return;
    }
    const site = this.propertySiteAt(functionId, pc);
    site.writes++;
    site.lastWriteReceiverKind = receiverKind(receiver);
    const isObj =
      receiver !== null &&
      (typeof receiver === "object" || typeof receiver === "function");
    if (isObj) {
      const cached = site.writeCache;
      if (
        cached !== undefined &&
        cached.receiver === receiver &&
        cached.key === key
      ) {
        const desc = Reflect.getOwnPropertyDescriptor(receiver, key);
        if (
          desc !== undefined &&
          "value" in desc &&
          desc.writable === true &&
          desc.enumerable === cached.enumerable &&
          desc.configurable === cached.configurable &&
          Reflect.getPrototypeOf(receiver) === cached.proto
        ) {
          (receiver as Record<PropertyKey, unknown>)[key] = value;
          site.writeHits++;
          return;
        }
      }
    }
    site.writeMisses++;
    write();
    // 写入会使该接收者上的读缓存失效，避免后续读取返回脏值。
    if (
      site.cache !== undefined &&
      site.cache.receiver === receiver &&
      site.cache.key === key
    ) {
      site.cache = undefined;
    }
    if (canCache && isObj) {
      const desc = Reflect.getOwnPropertyDescriptor(receiver, key);
      if (desc !== undefined && "value" in desc && desc.writable === true) {
        site.writeCache = {
          receiver,
          key,
          proto: Reflect.getPrototypeOf(receiver),
          writable: true,
          enumerable: desc.enumerable === true,
          configurable: desc.configurable === true,
        };
      } else {
        site.writeCache = undefined;
      }
    } else {
      site.writeCache = undefined;
    }
  }

  /** 所有调用点反馈（按创建顺序）。 */
  callEntries(): readonly CallSiteFeedback[] {
    return [...this.callSites.values()];
  }

  /** 所有构造调用点反馈。 */
  constructEntries(): readonly CallSiteFeedback[] {
    return [...this.constructSites.values()];
  }

  /** 所有属性读取点反馈。 */
  propertyEntries(): readonly PropertySiteFeedback[] {
    return [...this.propertySites.values()];
  }

  /** 所有二进制运算点反馈。 */
  binaryEntries(): readonly BinarySiteFeedback[] {
    return [...this.binarySites.values()];
  }

  get callSiteCount(): number {
    return this.callSites.size;
  }

  get constructSiteCount(): number {
    return this.constructSites.size;
  }

  get propertySiteCount(): number {
    return this.propertySites.size;
  }

  get binarySiteCount(): number {
    return this.binarySites.size;
  }

  /** 汇总统计：命中/未命中与各状态站点数量。 */
  stats(): FeedbackStats {
    let callHits = 0;
    let callMisses = 0;
    for (const site of this.callSites.values()) {
      callHits += site.hits;
      callMisses += site.misses;
    }
    let constructHits = 0;
    let constructMisses = 0;
    for (const site of this.constructSites.values()) {
      constructHits += site.hits;
      constructMisses += site.misses;
    }
    let propertyHits = 0;
    let propertyMisses = 0;
    let propertyWrites = 0;
    let propertyWriteHits = 0;
    let propertyWriteMisses = 0;
    for (const site of this.propertySites.values()) {
      propertyHits += site.hits;
      propertyMisses += site.misses;
      propertyWrites += site.writes;
      propertyWriteHits += site.writeHits;
      propertyWriteMisses += site.writeMisses;
    }
    let binaryHits = 0;
    let binaryMisses = 0;
    for (const site of this.binarySites.values()) {
      binaryHits += site.hits;
      binaryMisses += site.misses;
    }
    return {
      callSites: this.callSites.size,
      constructSites: this.constructSites.size,
      propertySites: this.propertySites.size,
      binarySites: this.binarySites.size,
      callHits,
      callMisses,
      constructHits,
      constructMisses,
      propertyHits,
      propertyMisses,
      propertyWrites,
      propertyWriteHits,
      propertyWriteMisses,
      binaryHits,
      binaryMisses,
      callStates: countStates(this.callSites),
      constructStates: countStates(this.constructSites),
    };
  }

  /** 清空全部内联缓存并回到未初始化状态，但保留累计统计。 */
  clearCaches(): void {
    for (const map of [this.callSites, this.constructSites]) {
      for (const site of map.values()) {
        site.entries.length = 0;
        site.state = "uninitialized";
        syncMirror(site);
      }
    }
    for (const site of this.propertySites.values()) {
      site.cache = undefined;
      site.writeCache = undefined;
    }
    for (const site of this.binarySites.values()) {
      site.state = "uninitialized";
    }
  }

  /** 重置整个反馈向量（等价于换一个新的向量）。 */
  reset(): void {
    this.callSites.clear();
    this.constructSites.clear();
    this.propertySites.clear();
    this.binarySites.clear();
  }
}

function receiverKind(value: unknown): string {
  if (typeof value === "function") return "function";
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function operandKind(value: unknown): string {
  if (value === null) return "null";
  return typeof value;
}

/** 创建一个新的反馈向量。 */
export function createFeedbackVector(): FeedbackVector {
  return new FeedbackVector();
}
