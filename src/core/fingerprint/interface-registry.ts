import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

/**
 * 接口编码白名单与接口目录（归属索引引擎① · 第三段）。
 *
 * 为什么要有白名单：网关日志里出现的 `iface=` 字段，本院每天在跑的接口是**有限且已登记**的。
 * 目录里没有的编码，要么是厂商新加的接口，要么是**别的系统在同一个日志目录里写的**，
 * 要么是拼错。两种情况都不能默默丢掉 —— 丢掉就等于「漏了一次接口故障」。
 *
 * 所以这里的口径是：
 *
 * - 登记过的接口 ⇒ 查得到业务名、归属系统、责任岗位；
 * - 没登记的接口 ⇒ **标记 `unknown_interface` 并单独计数**，事件照常建指纹、照常进归因队列，
 *   绝不因为「不认识」就丢弃（丢弃 = 漏报，比误报更糟）。
 *
 * 目录本身是本院自建的资产（源产品完全没有：源侧对象是邮件/消息/文档/任务/联系人，
 * 没有「接口失败」这件事），随仓库发布在 `config/interface-registry.json`。
 */

/** 未登记接口编码的标记码。写进台账与运行指标，界面按它单独计数。 */
export const UNKNOWN_INTERFACE_REASON = 'unknown_interface' as const;

/** 一个已登记接口的目录条目。 */
export interface InterfaceEntry {
  /** 接口编码（大写）。事件指纹的第一段材料。 */
  code: string;
  /** 中文业务名。界面与结论单里用它替代裸编码。 */
  name: string;
  /** 归属系统（医保结算平台 / LIS / 自助机等）。 */
  system: string;
  /** 方向：本院作为调用方发出的（outbound），或外部回传进来的（inbound）。 */
  direction: 'inbound' | 'outbound';
  /**
   * 语义范围（本院自建 · 任务 22）。
   *
   * 回答「这条接口大致属于哪一类故障域」：数据接口 / 批量 / 设备 / 打印 / 报文 / 护理。
   * 未知错误码归类时用它**收窄候选类别**（打印接口不会归到「数据库对象缺失」）。
   *
   * **可选**：没登记语义的接口不做范围收窄（候选集合用全集）——
   * 宁可多给几个候选，不可因范围没登记把候选清空。
   */
  scope?: string | undefined;
  /** 责任岗位。结论单要挂责任人，取的就是它。 */
  owner?: string | undefined;
  /** 备注。 */
  note?: string | undefined;
}

/** 查到了。 */
export interface KnownInterface {
  code: string;
  known: true;
  entry: InterfaceEntry;
}

/** 没查到。**不丢弃**，只标记。 */
export interface UnknownInterface {
  code: string;
  known: false;
  /** 恒为 `unknown_interface`。 */
  unknown_reason: typeof UNKNOWN_INTERFACE_REASON;
  /** 给值班工程师看的一句话：为什么标记、接下来怎么办。 */
  hint: string;
}

/** 查表结果。二选一，由 `known` 判别。 */
export type InterfaceLookup = KnownInterface | UnknownInterface;

/** 接口目录加载的来源与加载状况。写进运行指标，值班工程师能看出目录是不是没读到。 */
export interface RegistryLoadInfo {
  /** `builtin` = 只用内置集；`builtin+file` = 内置集与目录文件合并；`file` = 只用文件。 */
  source: 'builtin' | 'file' | 'builtin+file';
  /** 目录文件路径（若加载过）。 */
  path?: string | undefined;
  /** 加载失败时的原因（不影响运行，回落内置集）。 */
  load_error?: string | undefined;
  /** 文件里的条目数。 */
  file_entries: number;
  /** 合并后的总条目数。 */
  total_entries: number;
  /** 文件里与内置集重名的条目数（文件覆盖内置）。 */
  overridden: number;
}

/**
 * 内置接口集（兜底）。
 *
 * 这是本院**主干**接口的最小集合：主路径上的接口故障归因必须永远能查到它们，
 * 即使目录文件读不到（文件被误删、打包漏带、权限不足）也不能让主路径瘫掉。
 * 完整目录在 `config/interface-registry.json`，加载时与内置集合并。
 */
export const BUILTIN_INTERFACES: readonly InterfaceEntry[] = [
  {
    code: 'IF_SETTLE_UPLOAD',
    name: '医保结算清单上传',
    system: '医保结算平台',
    direction: 'outbound',
    scope: '数据接口',
    owner: '信息科接口集成岗',
  },
  {
    code: 'IF_SETTLE_BATCH_UPLOAD',
    name: '医保结算清单批量上传',
    system: '医保结算平台',
    direction: 'outbound',
    scope: '批量',
    owner: '信息科接口集成岗',
  },
  {
    code: 'IF_INSURANCE_UPLOAD',
    name: '医保参保与费用上传',
    system: '医保结算平台',
    direction: 'outbound',
    scope: '数据接口',
    owner: '信息科接口集成岗',
  },
  {
    code: 'IF_BATCH_SETTLE',
    name: '夜间批量结算',
    system: 'HIS 结算批处理',
    direction: 'outbound',
    scope: '批量',
    owner: '信息科值班工程师',
  },
  {
    code: 'IF_PATIENT_BILL_SYNC',
    name: '患者账单同步',
    system: 'HIS 费用中心',
    direction: 'outbound',
    scope: '数据接口',
    owner: '信息科接口集成岗',
  },
  {
    code: 'IF_LIS_RESULT_CALLBACK',
    name: '检验结果回传',
    system: 'LIS',
    direction: 'inbound',
    scope: '数据接口',
    owner: '信息科接口集成岗',
  },
  {
    code: 'IF_EXAM_ORDER_PUSH',
    name: '检查申请下推',
    system: 'PACS / RIS',
    direction: 'outbound',
    scope: '数据接口',
    owner: '信息科接口集成岗',
  },
  {
    code: 'IF_EXAM_CALLBACK',
    name: '检查结果回传',
    system: 'PACS / RIS',
    direction: 'inbound',
    scope: '数据接口',
    owner: '信息科接口集成岗',
  },
  {
    code: 'IF_PHARMACY_DISPENSE',
    name: '药房发药回写',
    system: 'HIS 药房',
    direction: 'outbound',
    scope: '数据接口',
    owner: '信息科接口集成岗',
  },
  {
    code: 'IF_CONSUME_APPLY',
    name: '耗材申请下推',
    system: 'SPD 耗材',
    direction: 'outbound',
    scope: '数据接口',
    owner: '信息科接口集成岗',
  },
  {
    code: 'IF_CONSUME_ISSUE',
    name: '耗材发放回写',
    system: 'SPD 耗材',
    direction: 'inbound',
    scope: '数据接口',
    owner: '信息科接口集成岗',
  },
  {
    code: 'IF_MIS_PRINT',
    name: '自助机票据打印',
    system: '自助机（MIS）',
    direction: 'inbound',
    scope: '打印',
    owner: '信息科值班工程师',
  },
  {
    code: 'IF_REPORT_PRINT',
    name: '报告单打印',
    system: 'PACS / RIS',
    direction: 'inbound',
    scope: '打印',
    owner: '信息科值班工程师',
  },
  {
    code: 'IF_HIS_SYNTAX',
    name: 'HIS 报文语法校验',
    system: 'ESB 报文网关',
    direction: 'outbound',
    scope: '报文',
    owner: '信息科接口集成岗',
  },
  {
    code: 'IF_INFUSION_ACK',
    name: '输液叫号确认',
    system: '护理呼叫系统',
    direction: 'inbound',
    scope: '护理',
    owner: '信息科值班工程师',
  },
] as const;

/**
 * 接口编码归一：查表前统一大写并去空白。
 *
 * 日志里出现过 `IF_SETTLE_Upload` 这种大小写混写的编码（厂商导出工具不统一），
 * 查表前不归一会把它判成未知接口，制造假告警。
 */
export function normalizeInterfaceCode(code: string | undefined | null): string {
  if (code === undefined || code === null) return '';
  return String(code).trim().toUpperCase();
}

/** 接口目录。不可变：查表线程安全，不需要加锁。 */
export class InterfaceRegistry {
  private readonly byCode: Map<string, InterfaceEntry>;
  private readonly info: RegistryLoadInfo;

  private constructor(entries: readonly InterfaceEntry[], info: RegistryLoadInfo) {
    this.info = info;
    this.byCode = new Map();
    for (const entry of entries) {
      const code = normalizeInterfaceCode(entry.code);
      if (code === '') continue;
      this.byCode.set(code, { ...entry, code });
    }
  }

  /** 只含内置集。文件读不到时用它兜底，主路径不瘫。 */
  static builtin(): InterfaceRegistry {
    return new InterfaceRegistry(BUILTIN_INTERFACES, {
      source: 'builtin',
      file_entries: 0,
      total_entries: BUILTIN_INTERFACES.length,
      overridden: 0,
    });
  }

  /**
   * 加载接口目录。
   *
   * 查找顺序（先到先得）：
   *   1. `options.path` 显式路径 —— **显式路径只试这一个**，读不到就是读不到，
   *      不会偷偷换成别的文件（否则「我指定了 A 目录却加载了 B 目录」这种错位很难查）；
   *   2. 环境变量 `CF_INTERFACE_REGISTRY`；
   *   3. 运行目录下的 `config/interface-registry.json`；
   *   4. 源码同级的 `config/interface-registry.json`（开发态）。
   *
   * 读不到 / 解析失败 / 结构不对 ⇒ **不报错退出**，回落内置集并把原因记进 `info.load_error`。
   * 理由：接口目录读不到不该让整个程序起不来，但必须让值班工程师知道目录没读到
   * （否则所有未登记接口都会被标成 `unknown_interface`，告警失真）。
   */
  static async load(options: { path?: string | undefined } = {}): Promise<InterfaceRegistry> {
    const candidates = resolveRegistryPaths(options.path);
    const fileEntries: InterfaceEntry[] = [];
    let usedPath: string | undefined;
    let loadError: string | undefined;

    for (const candidate of candidates) {
      try {
        const text = await readFile(candidate, 'utf8');
        const parsed: unknown = JSON.parse(text);
        const entries = extractEntries(parsed);
        if (entries.length === 0) {
          loadError = `接口目录文件为空或结构不符：${candidate}`;
          continue;
        }
        fileEntries.push(...entries);
        usedPath = candidate;
        break;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        loadError = `接口目录读取失败：${candidate}（${reason}）`;
      }
    }

    const merged = mergeEntries(BUILTIN_INTERFACES, fileEntries);
    const overridden = countOverridden(BUILTIN_INTERFACES, fileEntries);
    const source: RegistryLoadInfo['source'] =
      fileEntries.length === 0 ? 'builtin' : usedPath ? 'builtin+file' : 'file';

    return new InterfaceRegistry(merged, {
      source,
      path: usedPath,
      load_error: loadError,
      file_entries: fileEntries.length,
      total_entries: merged.length,
      overridden,
    });
  }

  /**
   * 查一个接口编码。
   *
   * 查不到**不抛错、不丢弃**，返回带 `unknown_reason` 的结果，由调用方单独计数。
   */
  lookup(code: string | undefined | null): InterfaceLookup {
    const normalized = normalizeInterfaceCode(code);
    if (normalized === '') {
      return {
        code: '',
        known: false,
        unknown_reason: UNKNOWN_INTERFACE_REASON,
        hint: '日志行里没有接口编码字段，先补齐 iface= 才能定位到具体调用',
      };
    }
    const entry = this.byCode.get(normalized);
    if (entry) {
      return { code: normalized, known: true, entry };
    }
    return {
      code: normalized,
      known: false,
      unknown_reason: UNKNOWN_INTERFACE_REASON,
      hint: `接口编码 ${normalized} 未登记在接口目录中：可能是厂商新接口，也可能不是本院接口。事件已保留并单独计数，请人工确认后补进接口目录`,
    };
  }

  /** 是否已登记。 */
  has(code: string | undefined | null): boolean {
    return this.lookup(code).known;
  }

  /** 全部已登记编码（排序后）。 */
  codes(): string[] {
    return [...this.byCode.keys()].sort();
  }

  /** 全部条目（按编码排序）。 */
  entries(): InterfaceEntry[] {
    return this.codes().map((code) => this.byCode.get(code) as InterfaceEntry);
  }

  /** 条目数。 */
  get size(): number {
    return this.byCode.size;
  }

  /** 加载来源与状况。 */
  get loadInfo(): RegistryLoadInfo {
    return this.info;
  }

  /** 加载来源简写：`builtin` / `file` / `builtin+file`。 */
  get source(): RegistryLoadInfo['source'] {
    return this.info.source;
  }
}

/**
 * 目录文件候选路径（按优先级）。
 *
 * 给了显式路径就**只**用显式路径：显式路径读不到时回落内置集并记下原因，
 * 而不是悄悄去读另一个文件 —— 目录读错位置这种错位很难事后查。
 */
function resolveRegistryPaths(explicit?: string | undefined): string[] {
  if (explicit) {
    return [isAbsolute(explicit) ? explicit : resolve(process.cwd(), explicit)];
  }
  const candidates: string[] = [];
  const fromEnv = process.env['CF_INTERFACE_REGISTRY'];
  if (fromEnv) {
    candidates.push(isAbsolute(fromEnv) ? fromEnv : resolve(process.cwd(), fromEnv));
  }
  candidates.push(resolve(process.cwd(), 'config/interface-registry.json'));
  // 开发态：从源码位置反推项目根（打包后此路径不存在，会自动回落）。
  try {
    const here = new URL('.', import.meta.url);
    candidates.push(new URL('../../../config/interface-registry.json', here).pathname);
  } catch {
    /* 打包环境拿不到 import.meta.url，忽略 */
  }
  return [...new Set(candidates)];
}

/** 从解析后的 JSON 里取出条目数组。兼容 `{interfaces:[...]}` 与裸数组两种形状。 */
function extractEntries(parsed: unknown): InterfaceEntry[] {
  const list = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { interfaces?: unknown }).interfaces)
      ? ((parsed as { interfaces: unknown[] }).interfaces)
      : null;
  if (!list) return [];
  const entries: InterfaceEntry[] = [];
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    const code = normalizeInterfaceCode(typeof record['code'] === 'string' ? record['code'] : '');
    if (code === '') continue;
    const direction = record['direction'] === 'inbound' ? 'inbound' : 'outbound';
    entries.push({
      code,
      name: typeof record['name'] === 'string' && record['name'] !== '' ? record['name'] : code,
      system: typeof record['system'] === 'string' ? record['system'] : '未标注系统',
      direction,
      scope: typeof record['scope'] === 'string' && record['scope'] !== '' ? record['scope'] : undefined,
      owner: typeof record['owner'] === 'string' ? record['owner'] : undefined,
      note: typeof record['note'] === 'string' ? record['note'] : undefined,
    });
  }
  return entries;
}

/** 合并内置集与文件条目：文件覆盖内置（同名以文件为准）。 */
function mergeEntries(
  builtin: readonly InterfaceEntry[],
  fileEntries: readonly InterfaceEntry[],
): InterfaceEntry[] {
  const byCode = new Map<string, InterfaceEntry>();
  for (const entry of builtin) byCode.set(normalizeInterfaceCode(entry.code), entry);
  for (const entry of fileEntries) byCode.set(normalizeInterfaceCode(entry.code), entry);
  return [...byCode.values()];
}

/** 文件覆盖内置的条目数。 */
function countOverridden(
  builtin: readonly InterfaceEntry[],
  fileEntries: readonly InterfaceEntry[],
): number {
  const builtinCodes = new Set(builtin.map((entry) => normalizeInterfaceCode(entry.code)));
  let count = 0;
  for (const entry of fileEntries) {
    if (builtinCodes.has(normalizeInterfaceCode(entry.code))) count += 1;
  }
  return count;
}
