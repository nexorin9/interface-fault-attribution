/**
 * 接口 ↔ 业务单号种类的绑定表（归属索引引擎② · 报文只取一键完成归属的**种类校验**）。
 *
 * ── 为什么需要这张表 ────────────────────────────────────────────────────
 *
 * R7 说「报文只取一键完成归属」：抽到一个业务单号键就完成归属。
 * 但**抽到键**不等于**键挂对了接口**——检查报告回传接口上出现一个结算单号，
 * 说明网关把两件事混在了一起，或者写错了字段名。这种情况若照样 settle，
 * 结论单就会把「一次检查报告回传失败」挂到「一张结算单」上，
 * 值班工程师照着结论单去找人，找错了科室。
 *
 * 所以在 settle 之前加一道**种类校验**：键的种类必须与接口语义相符。
 *
 * ── 这张表的口径（宁放过，不误拒）────────────────────────────────────
 *
 * 1. **只有「接口与单据种类一一对应」时才登记**：例如检查结果回传只可能挂检查申请单。
 * 2. **可能同时在途多类单据的接口不登记**：结算清单上传在途时可能同时带检验申请单
 *    （结算与检验同批落库），发药回写也可能带结算单号。这类接口**不做种类校验**，
 *    宁可放过，也不把一次真实故障误拒成「待人工」。
 * 3. **表里没有的接口一律不校验**：新接口上线还没登记种类时，走默认放行。
 *
 * 也就是说：这张表只用来**减少错挂**，不用来**卡流程**。
 * 卡流程的事由 R1（三元组齐备）、R6（无主拒判）负责。
 *
 * 本院资产（源产品完全没有：源侧对象是邮件/消息/文档/任务/联系人，
 * 没有「接口失败」这件事，也没有单据种类这层语义）。
 */

/** 单号种类 → 院内叫法。结论单正文里用中文，不写英文 kind。 */
export const KEY_KIND_LABELS: Readonly<Record<string, string>> = {
  settlement: '结算单号',
  lis_order: '检验申请单号',
  exam_order: '检查申请单号',
  dispense: '发药单号',
  print: '打印任务号',
  consume: '耗材领用单号',
};

/**
 * 接口编码 → 允许出现的业务单号种类。
 *
 * 空缺 = 该接口可能同时在途多类单据，或尚未登记种类 ⇒ 不做种类校验。
 */
export const INTERFACE_KEY_KINDS: Readonly<Record<string, readonly string[]>> = {
  // 检验 / 检查：一一对应，严格校验
  IF_LIS_RESULT_CALLBACK: ['lis_order'],
  IF_LIS_ORDER: ['lis_order'],
  IF_EXAM_CALLBACK: ['exam_order'],
  IF_EXAM_CALLBACK_V2: ['exam_order'],
  IF_EXAM_ORDER_PUSH: ['exam_order'],
  // 打印：自助机与报告打印都只挂打印任务号
  IF_MIS_PRINT: ['print'],
  IF_REPORT_PRINT: ['print'],
  // 耗材：申请与发放都挂耗材单号
  IF_CONSUME_APPLY: ['consume'],
  IF_CONSUME_ISSUE: ['consume'],
  // 输液叫号确认：挂的是发药单（与药房的口径一致）
  IF_INFUSION_ACK: ['dispense'],
  // 结算类、药房类**刻意不登记**：结算上传在途时可能同时带检验申请单，
  // 发药回写可能带结算单号 —— 登记了就会把一次真实故障误拒成「待人工」。
};

/**
 * 查某个接口允许的单号种类。
 *
 * @param interface_code 接口编码
 * @returns 允许的种类列表；空数组表示**不校验**（该接口未登记种类）
 */
export function allowedKeyKinds(interface_code: string): readonly string[] {
  const code = (interface_code ?? '').trim().toUpperCase();
  return INTERFACE_KEY_KINDS[code] ?? [];
}

/** 种类校验结果。 */
export interface KeyKindCheck {
  /** 是否通过。未登记接口一律通过。 */
  ok: boolean;
  /** 该接口允许的种类（空数组 = 未登记 = 不校验）。 */
  allowed: readonly string[];
  /** 不通过时的中文说明。 */
  message?: string;
}

/**
 * 校验「单号种类」与「接口语义」是否相符。
 *
 * @param interface_code 接口编码
 * @param kind 抽到的业务单号种类
 */
export function checkKeyKind(interface_code: string, kind: string): KeyKindCheck {
  const allowed = allowedKeyKinds(interface_code);
  if (allowed.length === 0) return { ok: true, allowed };
  if (allowed.includes(kind)) return { ok: true, allowed };
  const expected = allowed.map((item) => KEY_KIND_LABELS[item] ?? item).join(' / ');
  const actual = KEY_KIND_LABELS[kind] ?? kind;
  return {
    ok: false,
    allowed,
    message: `接口 ${interface_code.trim().toUpperCase()} 只应出现${expected}，实际抽到${actual}：单号种类与接口语义不符，转人工判读`,
  };
}
