import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ImpactDatasetEvidence } from '../src/core/impact-dataset.ts';
import { buildImpactDataset } from '../src/ledger/impact-dataset.ts';
import { Ledger, openLedger } from '../src/ledger/repo.ts';
import {
  buildEvidenceCards,
  describeEncoding,
  EVIDENCE_COLLAPSED_STORAGE_KEY,
  EVIDENCE_FOLD_PREVIEW_LINES,
  parseLocator,
  pickHitValues,
  readPanelCollapsed,
  segmentText,
  splitSnippet,
  visibleEvidenceLines,
  writePanelCollapsed,
  type PanelStorage,
} from '../src/renderer/evidence-view.ts';

/**
 * 桌面工作台核心界面②（证据行展开面板）的行为测试。
 *
 * 这一层测的是**面板怎么摆证据**，不是归因判得对不对 ——
 * 判得对不对由 `tests/test_gold_matrix.ts` 用金标准回答。
 *
 * 面板只干三件事（见 `src/renderer/screens/EvidencePanel.tsx` 文件头）：
 * 原始日志行逐字呈现、关键片段高亮、定位串可复制。
 * 这里逐条把这三件事钉死。
 */

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** 造一条证据行（形态与台账里存的一致）。 */
function evidence(overrides: Partial<ImpactDatasetEvidence> = {}): ImpactDatasetEvidence {
  return {
    source: 'gateway-log',
    locator: 'tests/samples/gateway/gateway-2026-12-09.log:2',
    encoding: 'utf-8',
    snippet:
      '2026-12-09 22:14:07.331 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209001173 code=ORA-12541 biz=JS20261209000042 msg="结算清单上传失败" retry=0\n' +
      '    at com.his.esb.adapter.SettleUpload.invoke(SettleUpload.java:142)\n' +
      'Caused by: java.sql.SQLException: ORA-12541: TNS:no listener currently available',
    ...overrides,
  };
}

/** 假 localStorage。 */
function fakeStorage(initial: Record<string, string> = {}): PanelStorage & { map: Map<string, string> } {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe('定位串：文件:行号 一字不改', () => {
  it('拆出路径、文件名与行号', () => {
    const parsed = parseLocator('tests/samples/gateway/gateway-2026-12-09.log:2');
    expect(parsed.path).toBe('tests/samples/gateway/gateway-2026-12-09.log');
    expect(parsed.fileName).toBe('gateway-2026-12-09.log');
    expect(parsed.lineNo).toBe(2);
  });

  it('路径里带冒号时按最后一个冒号取行号', () => {
    const parsed = parseLocator('C:/logs/gw.log:118');
    expect(parsed.lineNo).toBe(118);
    expect(parsed.fileName).toBe('gw.log');
  });

  it('没有行号时行号为 null（不硬凑一个号）', () => {
    const parsed = parseLocator('v_biz_order:JS20261209000042');
    expect(parsed.lineNo).toBeNull();
    expect(parsed.fileName).toBe('v_biz_order:JS20261209000042');
  });

  it('空定位串不炸', () => {
    const parsed = parseLocator('');
    expect(parsed.lineNo).toBeNull();
    expect(parsed.fileName).toBe('');
  });
});

describe('证据片段：拆行与取命中', () => {
  it('把合并的主行 + 堆栈续行拆回逐行', () => {
    const lines = splitSnippet(evidence().snippet);
    expect(lines).toHaveLength(3);
    expect(lines[0]?.startsWith('2026-12-09 22:14:07.331')).toBe(true);
    expect(lines[2]?.startsWith('Caused by:')).toBe(true);
  });

  it('空片段拆出空数组（界面据此给空态，不给空白页）', () => {
    expect(splitSnippet('')).toEqual([]);
  });

  it('取出行内的关键字段作为命中目标', () => {
    const hits = pickHitValues(evidence().snippet.split('\n')[0] ?? '', {});
    expect(hits).toContain('JS20261209000042');
    expect(hits).toContain('ORA-12541');
    expect(hits).toContain('REQ20261209001173');
    expect(hits).toContain('IF_SETTLE_UPLOAD');
  });

  it('上下文里的业务单号只有在行里真的出现才算命中', () => {
    const line = 'biz=JS20261209000042 msg="上传失败"';
    expect(pickHitValues(line, { businessKeys: ['JS20261209000042'] })).toContain(
      'JS20261209000042',
    );
    // 另一笔单号不在这行里 ⇒ 不高亮（否则会让人以为日志里出现了它）
    expect(pickHitValues(line, { businessKeys: ['JS20261209000099'] })).not.toContain(
      'JS20261209000099',
    );
  });

  it('归一化语义码不在原日志里时不硬凑命中', () => {
    const line = 'code=ORA-12541 biz=JS20261209000042';
    const hits = pickHitValues(line, { errorCode: 'DB-UNREACHABLE' });
    expect(hits).not.toContain('DB-UNREACHABLE');
    expect(hits).toContain('ORA-12541');
  });
});

describe('高亮切段：命中与未命中交替', () => {
  it('命中片段单独成段', () => {
    const segments = segmentText('biz=JS20261209000042 msg="失败"', ['JS20261209000042']);
    expect(segments).toHaveLength(3);
    expect(segments[0]).toEqual({ text: 'biz=', hit: false });
    expect(segments[1]).toEqual({ text: 'JS20261209000042', hit: true });
    expect(segments[2]?.hit).toBe(false);
  });

  it('同一位置命中多个时取最长的那个', () => {
    const segments = segmentText('JS20261209000042', ['JS2026', 'JS20261209000042']);
    const hits = segments.filter((item) => item.hit);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.text).toBe('JS20261209000042');
  });

  it('没有命中目标时整行是一段未命中', () => {
    expect(segmentText('at com.his.esb.Gateway.dispatch', [])).toEqual([
      { text: 'at com.his.esb.Gateway.dispatch', hit: false },
    ]);
  });

  it('空行切出空数组（不产生空片段）', () => {
    expect(segmentText('', ['JS2026'])).toEqual([]);
  });

  it('拼接后各段文字之和等于原文（不丢字、不改字）', () => {
    const text = 'code=ORA-12541 biz=JS20261209000042 msg="目标库连接被拒绝"';
    const segments = segmentText(text, ['ORA-12541', 'JS20261209000042']);
    expect(segments.map((item) => item.text).join('')).toBe(text);
  });
});

describe('编码标注：非 UTF-8 必须写在脸上', () => {
  it('UTF-8 源文件直接可核对', () => {
    const described = describeEncoding('utf-8');
    expect(described.isUtf8).toBe(true);
    expect(described.label).toBe('UTF-8');
  });

  it('GBK 源文件标明「替换符是解码还原，不是数据被改写」', () => {
    const described = describeEncoding('gbk');
    expect(described.isUtf8).toBe(false);
    expect(described.label).toBe('GBK');
    expect(described.note).toContain('解码还原');
    expect(described.note).toContain('不是业务数据被改写');
  });

  it('GB18030 与 GBK 分开说（含 GBK 之外的生僻字）', () => {
    const described = describeEncoding('gb18030');
    expect(described.label).toBe('GB18030');
    expect(described.note).toContain('生僻字');
  });

  it('编码缺失时给兜底说明，不让界面起不来', () => {
    const described = describeEncoding('');
    expect(described.isUtf8).toBe(false);
    expect(described.label).toBe('编码未标注');
    expect(described.note.length).toBeGreaterThan(0);
  });
});

describe('证据卡片：主行、续行与可复制文本', () => {
  it('主行给绝对行号，续行给相对偏移', () => {
    const cards = buildEvidenceCards([evidence()]);
    const card = cards[0]!;
    expect(card.lines[0]?.lineLabel).toBe('2');
    expect(card.lines[0]?.continuation).toBe(false);
    expect(card.lines[1]?.lineLabel).toBe('+1');
    expect(card.lines[1]?.continuation).toBe(true);
    expect(card.lines[2]?.lineLabel).toBe('+2');
  });

  it('续行条数与行数对得上', () => {
    const card = buildEvidenceCards([evidence()])[0]!;
    expect(card.lines).toHaveLength(3);
    expect(card.continuationCount).toBe(2);
  });

  it('复制文本就是定位串本身（一字不改，可直接贴进工单）', () => {
    const card = buildEvidenceCards([evidence()])[0]!;
    expect(card.copyText).toBe('tests/samples/gateway/gateway-2026-12-09.log:2');
    expect(card.key).toBe(card.copyText);
  });

  it('来源与编码标在卡片上', () => {
    const card = buildEvidenceCards([
      evidence({ encoding: 'gbk', source: 'his-view', locator: 'v_biz_order:JS20261209000042' }),
    ])[0]!;
    expect(card.sourceLabel).toBe('HIS 只读视图');
    expect(card.encodingLabel).toBe('GBK');
    expect(card.encodingIsUtf8).toBe(false);
  });

  it('未知来源不丢卡片（照摆，只是名字兜底）', () => {
    const card = buildEvidenceCards([evidence({ source: 'weird-source' })])[0]!;
    expect(card.sourceLabel).toBe('其他来源');
    expect(card.lines.length).toBeGreaterThan(0);
  });

  it('业务单号在正文里被高亮出来', () => {
    const card = buildEvidenceCards([evidence()], {
      businessKeys: ['JS20261209000042'],
    })[0]!;
    const hits = card.lines[0]?.segments.filter((item) => item.hit) ?? [];
    expect(hits.some((item) => item.text === 'JS20261209000042')).toBe(true);
  });
});

describe('折叠与展开：折叠只折叠展示，不丢数据', () => {
  it('折叠时只显示前几行', () => {
    const card = buildEvidenceCards([evidence()])[0]!;
    expect(visibleEvidenceLines(card, false)).toHaveLength(EVIDENCE_FOLD_PREVIEW_LINES);
  });

  it('展开时给全部行，且与卡片原始行逐字相等', () => {
    const card = buildEvidenceCards([evidence()])[0]!;
    expect(visibleEvidenceLines(card, true)).toEqual(card.lines);
  });

  it('没有续行的证据折叠与展开结果一致', () => {
    const card = buildEvidenceCards([evidence({ snippet: '只有一行' })])[0]!;
    expect(visibleEvidenceLines(card, false)).toEqual(visibleEvidenceLines(card, true));
  });
});

describe('面板折叠状态：切事件保持、重开程序也在', () => {
  it('写进去再读出来是折叠态', () => {
    const storage = fakeStorage();
    writePanelCollapsed(storage, true);
    expect(storage.map.get(EVIDENCE_COLLAPSED_STORAGE_KEY)).toBe('1');
    expect(readPanelCollapsed(storage)).toBe(true);
  });

  it('默认不折叠', () => {
    expect(readPanelCollapsed(fakeStorage())).toBe(false);
    expect(readPanelCollapsed(undefined)).toBe(false);
  });

  it('存储不可用时退回不折叠，界面照常起得来', () => {
    const broken: PanelStorage = {
      getItem: () => {
        throw new Error('storage disabled');
      },
      setItem: () => {
        throw new Error('storage disabled');
      },
    };
    expect(readPanelCollapsed(broken)).toBe(false);
    expect(() => writePanelCollapsed(broken, true)).not.toThrow();
  });
});

describe('与真实台账对齐：面板显示的就是台账里那几行', () => {
  it('台账里的 GBK 证据行在面板上标成 GBK 并带解码说明', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ifa-evidence-ledger-'));
    tempDirs.push(dir);
    const dbFile = join(dir, 'ledger.sqlite');
    const { driver, driverName } = await openLedger(dbFile);
    const ledger = new Ledger(driver, driverName);
    ledger.writeEvent(
      {
        event_fp: 'fp-gbk-1',
        interface_code: 'IF_MIS_PRINT',
        request_serial: 'REQ20261209001302',
        error_code: 'PRINT_DEVICE_OFFLINE',
        occurred_at: '2026-12-09 22:19:40',
        business_keys: ['DY20261209000012'],
        evidence_refs: [
          {
            source: 'gateway-log',
            locator: 'tests/samples/gateway/gateway-2026-12-09.log:19',
            encoding: 'gbk',
            snippet:
              '2026-12-09 22:19:40.512 [ERROR] gw=esb-gw-01 iface=IF_MIS_PRINT serial=REQ20261209001302 code=PRINT_DEVICE_OFFLINE biz=DY20261209000012 msg="自助機打印失敗" retry=0\n' +
              '    at com.his.esb.adapter.PrintDispatch.send(PrintDispatch.java:57)',
          },
        ],
        orphan_reason: undefined,
      },
      '2026-12-10T09:00:00.000Z',
    );
    // 证据行单独写：writeEvent 只写事件本体，证据行走 writeEvidenceRefs
    ledger.writeEvidenceRefs(
      'fp-gbk-1',
      [
        {
          source: 'gateway-log',
          locator: 'tests/samples/gateway/gateway-2026-12-09.log:19',
          encoding: 'gbk',
          snippet:
            '2026-12-09 22:19:40.512 [ERROR] gw=esb-gw-01 iface=IF_MIS_PRINT serial=REQ20261209001302 code=PRINT_DEVICE_OFFLINE biz=DY20261209000012 msg="自助機打印失敗" retry=0\n' +
            '    at com.his.esb.adapter.PrintDispatch.send(PrintDispatch.java:57)',
        },
      ],
      '2026-12-10T09:00:00.000Z',
    );
    driver.close();

    const reopened = await openLedger(dbFile);
    const reopenedLedger = new Ledger(reopened.driver, reopened.driverName);
    const refs = reopenedLedger.listEvidenceRows().filter((item) => item.event_fp === 'fp-gbk-1');
    reopened.driver.close();

    const cards = buildEvidenceCards(
      refs.map((item) => ({
        source: item.source as ImpactDatasetEvidence['source'],
        locator: item.locator,
        encoding: item.encoding as ImpactDatasetEvidence['encoding'],
        snippet: item.snippet,
      })),
      { businessKeys: ['DY20261209000012'] },
    );
    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    expect(card.encodingLabel).toBe('GBK');
    expect(card.encodingIsUtf8).toBe(false);
    expect(card.encodingNote).toContain('解码还原');
    expect(card.lines[0]?.lineLabel).toBe('19');
    expect(card.lines[1]?.lineLabel).toBe('+1');
    expect(card.copyText).toBe('tests/samples/gateway/gateway-2026-12-09.log:19');
    // 业务单号确实在那行里 ⇒ 会被高亮
    expect(
      card.lines[0]?.segments.some(
        (item) => item.hit && item.text === 'DY20261209000012',
      ),
    ).toBe(true);
  });
});

describe('面板与导出清单同源：贴进工单的定位串就是清单里那一列', () => {
  it('面板上的卡片定位串与清单「证据定位」列逐条相等', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ifa-evidence-dataset-'));
    tempDirs.push(dir);
    const dbFile = join(dir, 'ledger.sqlite');
    const { driver } = await openLedger(dbFile);
    const ledger = new Ledger(driver, 'better-sqlite3');
    ledger.writeEvent(
      {
        event_fp: 'fp-same-1',
        interface_code: 'IF_SETTLE_UPLOAD',
        request_serial: 'REQ20261209001173',
        error_code: 'ORA-12541',
        occurred_at: '2026-12-09 22:14:07',
        business_keys: ['JS20261209000042'],
        evidence_refs: [],
        orphan_reason: undefined,
      },
      '2026-12-10T09:00:00.000Z',
    );
    ledger.writeEvidenceRefs(
      'fp-same-1',
      [
        {
          source: 'gateway-log',
          locator: 'tests/samples/gateway/gateway-2026-12-09.log:2',
          encoding: 'utf-8',
          snippet:
            '2026-12-09 22:14:07.331 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209001173 code=ORA-12541 biz=JS20261209000042 msg="结算清单上传失败" retry=0',
        },
        {
          source: 'gateway-log',
          locator: 'tests/samples/gateway/gateway-2026-12-09.log:8',
          encoding: 'utf-8',
          snippet:
            '2026-12-09 22:14:19.004 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209001173 code=ORA-12541 biz=JS20261209000042 msg="结算清单上传重试失败" retry=1',
        },
      ],
      '2026-12-10T09:00:00.000Z',
    );

    const dataset = buildImpactDataset(ledger, {
      now: '2026-12-10T09:00:00.000Z',
      ledgerPath: dbFile,
    });
    driver.close();

    const row = dataset.rows.find((item) => item.event_fp === 'fp-same-1');
    expect(row).toBeDefined();
    const index = dataset.rows.findIndex((item) => item.event_fp === 'fp-same-1');
    const cards = buildEvidenceCards(dataset.details[index]?.evidence ?? []);

    // 清单列（导出 CSV 的「证据定位」列）与面板卡片的定位串逐条相等
    const columnLocators = (row?.evidence_locators ?? '')
      .split('；')
      .map((item) => item.trim())
      .filter((item) => item !== '');
    expect(cards.map((card) => card.locator)).toEqual(columnLocators);
    // 复制到工单的文本 = 定位串本身（不是路径、不是片段）
    expect(cards.map((card) => card.copyText)).toEqual(columnLocators);
  });

  it('没有证据行时不产生卡片（界面据此给空态，不给一张空白页）', () => {
    expect(buildEvidenceCards([])).toEqual([]);
  });
});
