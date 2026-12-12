/**
 * 崩溃模拟子进程（写回与闭环④ · 任务 33）。
 *
 * 这个脚本**故意不优雅地退出**：写完已提交的数据、把在途项丢进待处理队列，
 * 然后 `SIGKILL` 自己 —— 不 `close()`、不 flush、不清 WAL。
 * 父进程随后重开同一个库，检查：
 *
 * - 已提交的事件 / 归属边 / 状态 / 审计流水**还在**；
 * - 在途项**在待处理队列里**，没丢；
 * - 台账完整性 `PRAGMA integrity_check` 是 `ok`。
 *
 * 用法：`node tests/support/crash-writer.ts <db 路径>`
 */
import { writeFileSync } from 'node:fs';
import { Ledger, openLedger } from '../../src/ledger/repo.ts';

const dbPath = process.argv[2];
const markerPath = process.argv[3];
if (dbPath === undefined) {
  console.error('用法：node tests/support/crash-writer.ts <db 路径> [就绪标记文件]');
  process.exit(2);
}

const { driver, driverName } = await openLedger(dbPath);
const ledger = new Ledger(driver, driverName);

// ① 已提交的一笔完整事实（事件 + 证据行 + 归属边 + 判定）—— 重启后必须在。
ledger.transaction(() => {
  ledger.writeEvent(
    {
      event_fp: 'crashcommitted000001',
      interface_code: 'IF_SETTLE_UPLOAD',
      request_serial: 'REQ20261210000001',
      error_code: 'ORA-12541',
      occurred_at: '2026-12-10T02:00:00.000Z',
      business_keys: ['JS20261210000001'],
      evidence_refs: [],
    },
    '2026-12-10T02:00:01.000Z',
  );
  ledger.writeEvidenceRefs('crashcommitted000001', [
    {
      source: 'gateway-log',
      locator: 'gateway-2026-12-10.log:7',
      snippet: 'ORA-12541 TNS:no listener',
      encoding: 'utf-8',
    },
  ]);
  ledger.writeEventState('crashcommitted000001', 'settled', '归属唯一', undefined, '2026-12-10T02:00:02.000Z');
  ledger.writeAttribution('crashcommitted000001', 'JS20261210000001', 'settled', '2026-12-10T02:00:03.000Z');
});

// ② 在途项：还没成为事件的入站记录，先进待处理队列 —— 重启后必须还在队列里。
ledger.enqueuePendingIngest({
  source: 'gateway-log',
  payload: '2026-12-10T02:00:04.000Z|IF_SETTLE_UPLOAD|REQ20261210000002|ORA-12541|半行',
  reason_code: 'BACKPRESSURE_OVERFLOW',
  enqueued_at: '2026-12-10T02:00:04.000Z',
});

// 就绪标记写文件（不是管道）—— 管道是异步写的，紧接着 SIGKILL 可能把消息吃掉。
if (markerPath !== undefined) writeFileSync(markerPath, 'CRASH_WRITER_READY', 'utf8');
console.log('CRASH_WRITER_READY');

// ③ 硬杀：不 close、不 flush。
process.kill(process.pid, 'SIGKILL');
