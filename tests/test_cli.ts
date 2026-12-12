import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { CLI_EXIT, helpText, runCli, SUBCOMMANDS } from '../src/cli.ts';
import { ERROR_CODES_RELATIVE_PATH } from '../src/core/error-codes.ts';
import { replayLogDirectory } from '../src/core/attribution/replay.ts';
import { runDoctor, type DoctorProbes } from '../src/core/ops/doctor.ts';
import { loadErrorCodeDictionary } from '../src/main/error-codes.ts';
import { Ledger, openLedger } from '../src/ledger/repo.ts';

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const SAMPLE_DIR = join(PROJECT_ROOT, 'tests/samples/gateway');

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** 一次 CLI 调用的结果（输出被收进数组，便于断言）。 */
interface CliRun {
  code: number;
  out: string;
  err: string;
}

/**
 * 跑一次 CLI，把输出收进数组。
 *
 * @param argv 参数
 * @param overrides 依赖覆盖
 */
async function cli(argv: string[], overrides: Partial<Parameters<typeof runCli>[1]> = {}): Promise<CliRun> {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const code = await runCli(argv, {
    env: {},
    out: (line) => outLines.push(line),
    err: (line) => errLines.push(line),
    projectRoot: PROJECT_ROOT,
    ...overrides,
  });
  return { code, out: outLines.join('\n'), err: errLines.join('\n') };
}

/** 七个 A 层必填位配齐的环境变量。 */
function fullEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    CF_GW_LOG_DIR: SAMPLE_DIR,
    CF_ITSM_BASE_URL: 'https://itsm.example.internal',
    CF_ITSM_TOKEN: 'test-token-value',
    CF_HIS_DSN: 'readonly://his_reader:secret@10.0.0.12:1521/HIS',
    CF_MODEL_BASE_URL: 'https://model.example.internal',
    CF_MODEL_API_KEY: 'test-model-key',
    CF_MODEL_NAME: 'test-model',
    ...overrides,
  };
}

/** 三个源全部可用的探活替身。 */
const allOkProbes: DoctorProbes = {
  gateway: async () => ({ ok: true, message: '目录可读 · 现有 1 份日志' }),
  his: async () => ({ ok: true, message: '视图可读' }),
  itsm: async () => ({ ok: true, message: '工单历史可读' }),
};

describe('CLI 运维通道 · 子命令与退出码约定', () => {
  it('子命令条数控制在 3–6 条', () => {
    expect(SUBCOMMANDS.length).toBeGreaterThanOrEqual(3);
    expect(SUBCOMMANDS.length).toBeLessThanOrEqual(6);
  });

  it('六条子命令齐活：诊断 / 重放 / 导出 / 基准 / 运行摘要 / 码表', () => {
    expect([...SUBCOMMANDS]).toEqual(['doctor', 'replay', 'export', 'bench', 'logs', 'codes']);
  });

  it('每条子命令都有 --help，且退出码为 0', async () => {
    for (const sub of SUBCOMMANDS) {
      const run = await cli([sub, '--help']);
      expect(run.code).toBe(CLI_EXIT.OK);
      expect(run.out).toContain(sub);
      expect(run.out).toContain('用法');
    }
  });

  it('总览 --help 列出全部子命令与退出码约定', async () => {
    const run = await cli(['--help']);
    expect(run.code).toBe(CLI_EXIT.OK);
    for (const sub of SUBCOMMANDS) expect(run.out).toContain(sub);
    expect(run.out).toContain('退出码');
  });

  it('少了子命令 ⇒ 退出码 1 且给出用法', async () => {
    const run = await cli([]);
    expect(run.code).toBe(CLI_EXIT.USAGE);
    expect(run.err).toContain('用法');
  });

  it('未知子命令 ⇒ 退出码 1 并指名', async () => {
    const run = await cli(['frobnicate']);
    expect(run.code).toBe(CLI_EXIT.USAGE);
    expect(run.err).toContain('frobnicate');
  });

  it('未知参数 ⇒ 退出码 1 并指名那个参数', async () => {
    const run = await cli(['replay', '--bogus']);
    expect(run.code).toBe(CLI_EXIT.USAGE);
    expect(run.err).toContain('--bogus');
  });

  it('参数缺取值 ⇒ 退出码 1 并指名那个参数', async () => {
    const run = await cli(['doctor', '--timeout']);
    expect(run.code).toBe(CLI_EXIT.USAGE);
    expect(run.err).toContain('--timeout');
  });

  it('退出码语义固定：0 成功 / 1 参数错 / 2 配置缺失 / 3 数据源不可用', () => {
    expect(CLI_EXIT.OK).toBe(0);
    expect(CLI_EXIT.USAGE).toBe(1);
    expect(CLI_EXIT.CONFIG_MISSING).toBe(2);
    expect(CLI_EXIT.SOURCE_UNAVAILABLE).toBe(3);
  });
});

describe('CLI 运维通道 · doctor', () => {
  it('缺 A 层必填位 ⇒ 退出码 2，并逐个指名变量名', async () => {
    const run = await cli(['doctor'], { env: { CF_GW_LOG_DIR: SAMPLE_DIR } });
    expect(run.code).toBe(CLI_EXIT.CONFIG_MISSING);
    for (const name of ['CF_ITSM_BASE_URL', 'CF_ITSM_TOKEN', 'CF_HIS_DSN', 'CF_MODEL_BASE_URL', 'CF_MODEL_API_KEY', 'CF_MODEL_NAME']) {
      expect(run.err).toContain(name);
    }
    expect(run.err).toContain('.env.example');
  });

  it('缺配置时不点名没缺的那个（不误报）', async () => {
    const run = await cli(['doctor'], { env: { CF_GW_LOG_DIR: SAMPLE_DIR } });
    expect(run.err).not.toContain('CF_GW_LOG_DIR /');
  });

  it('配置齐 + 三个源都通 ⇒ 退出码 0', async () => {
    const run = await cli(['doctor'], { env: fullEnv(), probes: allOkProbes });
    expect(run.code).toBe(CLI_EXIT.OK);
    expect(run.out).toContain('凭据位齐');
    expect(run.out).toContain('网关日志投递目录');
    expect(run.out).toContain('HIS 只读视图');
    expect(run.out).toContain('院内 ITSM 工单历史');
  });

  it('某一个源不通 ⇒ 退出码 3 并指名那个源；其余两个照常报出来', async () => {
    const run = await cli(['doctor'], {
      env: fullEnv(),
      probes: {
        ...allOkProbes,
        his: async () => ({ ok: false, error_code: 'CONNECT_FAILED', message: '连不上 HIS 只读视图' }),
      },
    });
    expect(run.code).toBe(CLI_EXIT.SOURCE_UNAVAILABLE);
    expect(run.err).toContain('HIS 只读视图');
    // 互不依赖：HIS 挂了，网关与 ITSM 仍然是「可用」
    expect(run.out).toContain('[可用] 网关日志投递目录');
    expect(run.out).toContain('[可用] 院内 ITSM 工单历史');
  });

  it('探活超时 ⇒ 判「未应答」，不混成「不可用」', async () => {
    const run = await cli(['doctor'], {
      env: fullEnv(),
      timeout_ms: 30,
      probes: {
        ...allOkProbes,
        itsm: async () => new Promise(() => undefined),
      },
    });
    expect(run.code).toBe(CLI_EXIT.SOURCE_UNAVAILABLE);
    expect(run.out).toContain('[未应答]');
    expect(run.out).not.toContain('[不可用]');
  });

  it('探活挂住时有界：超时后立刻给结论，不把工程师晾着', async () => {
    const startedAt = Date.now();
    const run = await cli(['doctor'], {
      env: fullEnv(),
      timeout_ms: 40,
      probes: {
        ...allOkProbes,
        itsm: async () => new Promise(() => undefined),
      },
    });
    expect(Date.now() - startedAt).toBeLessThan(3000);
    expect(run.code).toBe(CLI_EXIT.SOURCE_UNAVAILABLE);
  });

  it('doctor 只读：不建台账、不写归因产物', async () => {
    const dir = tempDir('ifa-doctor-');
    const dbPath = join(dir, 'should-not-exist.sqlite');
    const run = await cli(['doctor'], {
      env: fullEnv({ CF_LEDGER_PATH: dbPath }),
      probes: allOkProbes,
    });
    expect(run.code).toBe(CLI_EXIT.OK);
    expect(existsSync(dbPath)).toBe(false);
  });

  it('doctor 输出里不出现令牌与密钥原文，DSN 口令被掩', async () => {
    const run = await cli(['doctor'], { env: fullEnv(), probes: allOkProbes });
    expect(run.out).not.toContain('test-token-value');
    expect(run.out).not.toContain('test-model-key');
    expect(run.out).not.toContain('secret');
    expect(run.out).toContain('his_reader***@10.0.0.12:1521/HIS');
  });

  it('doctor 重复跑结果一致（只读、幂等）', async () => {
    const first = await cli(['doctor'], { env: fullEnv(), probes: allOkProbes });
    const second = await cli(['doctor'], { env: fullEnv(), probes: allOkProbes });
    expect(first.code).toBe(second.code);
    expect(first.out).toBe(second.out);
  });

  it('体检核心可单独调用（不依赖 CLI 表面）', async () => {
    const result = await runDoctor({ env: fullEnv(), probes: allOkProbes });
    expect(result.ok).toBe(true);
    expect(result.missing_required).toEqual([]);
    expect(result.sources).toHaveLength(3);
  });
});

describe('CLI 运维通道 · replay', () => {
  it('重放产出归因产物：≥1 行，每行带「文件名:行号」证据锚点', async () => {
    const dir = tempDir('ifa-replay-');
    const outFile = join(dir, 'attribution.jsonl');
    const run = await cli(['replay', '--log-dir', SAMPLE_DIR, '--out', outFile, '--no-db']);
    expect(run.code).toBe(CLI_EXIT.OK);
    expect(existsSync(outFile)).toBe(true);
    const lines = readFileSync(outFile, 'utf8').trim().split('\n').filter((line) => line !== '');
    expect(lines.length).toBeGreaterThanOrEqual(1);
    const first = JSON.parse(lines[0]!) as { evidence_refs: { locator: string }[]; event_fp: string };
    expect(first.event_fp).toMatch(/^[0-9a-f]{16}$/);
    expect(first.evidence_refs[0]!.locator).toMatch(/\.log:\d+$/);
  });

  it('重放输出归因结论（已定位 / 歧义 / 孤儿三类都有数）', async () => {
    const dir = tempDir('ifa-replay-out-');
    const run = await cli(['replay', '--log-dir', SAMPLE_DIR, '--out', join(dir, 'a.jsonl'), '--no-db']);
    expect(run.out).toContain('首条归因');
    expect(run.out).toContain('[归因] 事件');
    expect(run.out).toMatch(/已定位 \d+/);
  });

  it('与竖切命令共用同一核心代码路径：归因产物逐字节相同', () => {
    const dir = tempDir('ifa-replay-same-');
    const replayOut = join(dir, 'replay.jsonl');
    const sliceOut = join(dir, 'slice.jsonl');

    const replayRun = spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        join(PROJECT_ROOT, 'src/cli.ts'),
        'replay',
        '--log-dir',
        SAMPLE_DIR,
        '--out',
        replayOut,
        '--report',
        join(dir, 'replay.md'),
        '--db',
        join(dir, 'replay.sqlite'),
      ],
      { encoding: 'utf8' },
    );
    expect(replayRun.status).toBe(0);

    const sliceRun = spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        join(PROJECT_ROOT, 'src/cli/slice.ts'),
        '--log-dir',
        SAMPLE_DIR,
        '--out',
        sliceOut,
        '--report',
        join(dir, 'slice.md'),
        '--db',
        join(dir, 'slice.sqlite'),
      ],
      { encoding: 'utf8' },
    );
    expect(sliceRun.status).toBe(0);

    // 同一段核心代码 ⇒ 同一份结论，逐字节相同。
    expect(readFileSync(replayOut, 'utf8')).toBe(readFileSync(sliceOut, 'utf8'));
  });

  it('重放与核心重放函数给出同一份结论（CLI 只是表面）', async () => {
    const dir = tempDir('ifa-replay-core-');
    const cliOut = join(dir, 'cli.jsonl');
    const coreOut = join(dir, 'core.jsonl');
    const run = await cli(['replay', '--log-dir', SAMPLE_DIR, '--out', cliOut, '--no-db']);
    expect(run.code).toBe(CLI_EXIT.OK);
    await replayLogDirectory({ logDir: SAMPLE_DIR, outFile: coreOut, projectRoot: PROJECT_ROOT });
    expect(readFileSync(cliOut, 'utf8')).toBe(readFileSync(coreOut, 'utf8'));
  });

  it('重放是幂等的：连跑两次归属边数不变，不重复建边', async () => {
    const dir = tempDir('ifa-replay-idem-');
    const dbFile = join(dir, 'ledger.sqlite');
    await cli(['replay', '--log-dir', SAMPLE_DIR, '--out', join(dir, 'a.jsonl'), '--db', dbFile]);
    const opened = await openLedger(dbFile);
    const ledger = new Ledger(opened.driver, opened.driverName);
    const afterFirst = ledger.countAttributions();
    ledger.close();

    await cli(['replay', '--log-dir', SAMPLE_DIR, '--out', join(dir, 'b.jsonl'), '--db', dbFile]);
    const reopened = await openLedger(dbFile);
    const ledger2 = new Ledger(reopened.driver, reopened.driverName);
    expect(ledger2.countAttributions()).toBe(afterFirst);
    ledger2.close();
  });

  it('投递目录不可用 ⇒ 退出码 3 并说清是哪个目录', async () => {
    const dir = tempDir('ifa-replay-bad-');
    const run = await cli(['replay', '--log-dir', join(dir, 'no-such-dir'), '--no-db']);
    expect(run.code).toBe(CLI_EXIT.SOURCE_UNAVAILABLE);
    expect(run.err).toContain('no-such-dir');
  });

  it('投递目录里没有日志 ⇒ 退出码 3', async () => {
    const dir = tempDir('ifa-replay-empty-');
    const run = await cli(['replay', '--log-dir', dir, '--no-db']);
    expect(run.code).toBe(CLI_EXIT.SOURCE_UNAVAILABLE);
    expect(run.err).toContain('.log');
  });
});

describe('CLI 运维通道 · export / bench / logs', () => {
  it('export 导出影响面清单，行数与台账对账一致', async () => {
    const dir = tempDir('ifa-cli-export-');
    const dbFile = join(dir, 'ledger.sqlite');
    await cli(['replay', '--log-dir', SAMPLE_DIR, '--out', join(dir, 'a.jsonl'), '--db', dbFile]);

    const run = await cli(['export', '--db', dbFile, '--out-dir', join(dir, 'out')]);
    expect(run.code).toBe(CLI_EXIT.OK);
    expect(run.out).toContain('影响面清单');
    expect(run.out).toContain('一致');
  });

  it('export 过滤条件写进文件名', async () => {
    const dir = tempDir('ifa-cli-export-filter-');
    const dbFile = join(dir, 'ledger.sqlite');
    await cli(['replay', '--log-dir', SAMPLE_DIR, '--out', join(dir, 'a.jsonl'), '--db', dbFile]);

    const run = await cli([
      'export',
      '--db',
      dbFile,
      '--out-dir',
      join(dir, 'out'),
      '--interface',
      'IF_SETTLE_UPLOAD',
    ]);
    expect(run.code).toBe(CLI_EXIT.OK);
    expect(run.out).toContain('IF_SETTLE_UPLOAD');
  });

  it('export 非法状态码 ⇒ 退出码 1 并列出可选值', async () => {
    const run = await cli(['export', '--status', '不存在的状态']);
    expect(run.code).toBe(CLI_EXIT.USAGE);
    expect(run.err).toContain('可选');
  });

  it('bench 跑出基准数字（解析条数 / 事件数 / 吞吐）', async () => {
    const run = await cli(['bench', '--log-dir', SAMPLE_DIR, '--iterations', '3']);
    expect(run.code).toBe(CLI_EXIT.OK);
    expect(run.out).toContain('[基准]');
    expect(run.out).toMatch(/条\/秒/);
  });

  it('bench 非法迭代次数 ⇒ 退出码 1', async () => {
    const run = await cli(['bench', '--iterations', 'abc']);
    expect(run.code).toBe(CLI_EXIT.USAGE);
    expect(run.err).toContain('--iterations');
  });

  it('bench 投递目录不可用 ⇒ 退出码 3', async () => {
    const dir = tempDir('ifa-cli-bench-bad-');
    const run = await cli(['bench', '--log-dir', dir]);
    expect(run.code).toBe(CLI_EXIT.SOURCE_UNAVAILABLE);
  });

  it('logs 打出最近运行摘要：事件数 / 判定分布 / 最近时刻 / 指标', async () => {
    const dir = tempDir('ifa-cli-logs-');
    const dbFile = join(dir, 'ledger.sqlite');
    await cli(['replay', '--log-dir', SAMPLE_DIR, '--out', join(dir, 'a.jsonl'), '--db', dbFile]);

    const run = await cli(['logs', '--db', dbFile]);
    expect(run.code).toBe(CLI_EXIT.OK);
    expect(run.out).toContain('[摘要]');
    expect(run.out).toContain('事件');
    expect(run.out).toContain('[判定]');
    expect(run.out).toContain('[最近]');
    expect(run.out).toContain('[指标]');
  });

  it('logs 指标默认按指标键聚合，可 --all-metrics 看全量', async () => {
    const dir = tempDir('ifa-cli-logs-metrics-');
    const dbFile = join(dir, 'ledger.sqlite');
    await cli(['replay', '--log-dir', SAMPLE_DIR, '--out', join(dir, 'a.jsonl'), '--db', dbFile]);

    const summary = await cli(['logs', '--db', dbFile]);
    expect(summary.out).toContain('按指标键聚合');

    const full = await cli(['logs', '--db', dbFile, '--all-metrics']);
    expect(full.out).toContain('（全量）');
  });

  it('logs 非法 limit ⇒ 退出码 1', async () => {
    const run = await cli(['logs', '--limit', 'abc']);
    expect(run.code).toBe(CLI_EXIT.USAGE);
    expect(run.err).toContain('--limit');
  });
});

describe('CLI 运维通道 · codes（错误码字典 · 任务 42）', () => {
  it('查一个错误码 ⇒ 打出什么意思与怎么修', async () => {
    const run = await cli(['codes', '--code', 'MODEL_TIMEOUT']);
    expect(run.code).toBe(CLI_EXIT.OK);
    expect(run.out).toContain('MODEL_TIMEOUT');
    expect(run.out).toContain('什么意思');
    expect(run.out).toContain('怎么修');
  });

  it('--json 输出可被别的程序读', async () => {
    const run = await cli(['codes', '--code', 'MODEL_TIMEOUT', '--json']);
    expect(run.code).toBe(CLI_EXIT.OK);
    const parsed = JSON.parse(run.out) as { code: string; meaning: string; remedy: string };
    expect(parsed.code).toBe('MODEL_TIMEOUT');
    expect(parsed.meaning).not.toBe('');
    expect(parsed.remedy).not.toBe('');
  });

  it('字典里没有的码 ⇒ 退出码 1 并指名那个码，不发明新码', async () => {
    const run = await cli(['codes', '--code', 'NOT_A_REAL_CODE']);
    expect(run.code).toBe(CLI_EXIT.USAGE);
    expect(run.err).toContain('NOT_A_REAL_CODE');
  });

  it('按分类过滤，空分类 ⇒ 退出码 1 并列出现有分类', async () => {
    const run = await cli(['codes', '--category', 'no-such-category']);
    expect(run.code).toBe(CLI_EXIT.USAGE);
    expect(run.err).toContain('no-such-category');
  });

  it('码表与界面读的是同一份 data/error-codes.json', async () => {
    const run = await cli(['codes', '--json']);
    expect(run.code).toBe(CLI_EXIT.OK);
    const parsed = JSON.parse(run.out) as { codes: { code: string }[] };
    const dictionary = loadErrorCodeDictionary({ path: join(PROJECT_ROOT, ERROR_CODES_RELATIVE_PATH) });
    expect(parsed.codes.length).toBe(dictionary.codes.length);
    expect(parsed.codes.map((entry) => entry.code)).toEqual(dictionary.codes.map((entry) => entry.code));
  });
});

describe('CLI 运维通道 · 源产品同构证据留痕', () => {
  it('探活诊断与归因结论分属两个通道：doctor 不写归因产物', async () => {
    // 参考实现的连接级探活：探活应答单独成一路，绝不混进业务流量。
    const dir = tempDir('ifa-cli-probe-split-');
    const outFile = join(dir, 'attribution.jsonl');
    await cli(['doctor'], { env: fullEnv(), probes: allOkProbes });
    expect(existsSync(outFile)).toBe(false);

    await cli(['replay', '--log-dir', SAMPLE_DIR, '--out', outFile, '--no-db']);
    expect(existsSync(outFile)).toBe(true);
    expect(statSync(outFile).size).toBeGreaterThan(0);
  });

  it('帮助文本里没有源项目名，只讲技术', () => {
    const text = helpText();
    expect(text).not.toMatch(/macro|agent_session|github/i);
    expect(text).toContain('运维通道');
  });
});
