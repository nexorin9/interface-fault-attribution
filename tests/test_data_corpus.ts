/**
 * 数据底座（合成语料 + 公开样例清单）的自检。
 *
 * 为什么要有这个测试：
 *   合成语料是「脏数据形态」的覆盖面来源，它自己也会骗人 ——
 *   一份条数达标、却解析不出东西的语料，等于没有语料。所以这里不只数条数，
 *   而是把四件事钉死：
 *
 *   1. **规模**：行数 ≥ 5000、失败事件 ≥ 1200（门槛写在 plan.md 与 scripts/README.md）；
 *   2. **可重跑**：重新生成的每一份文件 sha256 与磁盘上的产物逐个相等；
 *   3. **真的能解析**：用产品自己的解析器 + 归属路由跑一遍，统计数与 manifest 一致；
 *   4. **脏形态覆盖到**：GBK / GB18030 混编、堆栈续行、半行截断、空行、
 *      同一流水号重试、孤儿事件、歧义样本，一样都不能少；
 *
 * 另外守住物理隔离：合成语料不得出现在 `tests/gold/`，
 * 也不得复用金标准源日志（准确率只认人工标注的金标准）。
 */
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateCorpus, measureCorpus } from '../scripts/gen-gateway-logs.ts';
import { runDataPrepare } from '../scripts/fetch-public-samples.ts';
import { sha256 } from '../scripts/lib/digest.ts';

const PROJECT_ROOT = join(import.meta.dirname, '..');
const STRESS_DIR = join(PROJECT_ROOT, 'tests', 'stress');
const STRESS_GATEWAY_DIR = join(STRESS_DIR, 'gateway');
const STRESS_MANIFEST_PATH = join(STRESS_DIR, 'MANIFEST.json');
const GOLD_DIR = join(PROJECT_ROOT, 'tests', 'gold');
const PUBLIC_MANIFEST_PATH = join(PROJECT_ROOT, 'data', 'public', 'MANIFEST.json');

/** 规模门槛。 */
const MIN_LINES = 5000;
const MIN_EVENTS = 1200;

/** manifest 的形状。 */
interface StressManifest {
  seed: number;
  files: { name: string; bytes: number; sha256: string }[];
  tree_sha256: string;
  stats: {
    lines: number;
    failure_records: number;
    events: number;
    settled: number;
    orphan: number;
    ambiguous: number;
    blank_lines: number;
    continuation_lines: number;
    truncated_lines: number;
    missing_field_lines: number;
    gbk_lines: number;
    gb18030_lines: number;
    utf8_lines: number;
  };
}

describe('数据底座 · 合成语料规模', () => {
  it('语料目录与 manifest 已落盘', () => {
    expect(existsSync(STRESS_MANIFEST_PATH), '缺少 tests/stress/MANIFEST.json').toBe(true);
    expect(existsSync(STRESS_GATEWAY_DIR), '缺少 tests/stress/gateway/').toBe(true);
    const files = readdirSync(STRESS_GATEWAY_DIR).filter((name) => name.endsWith('.log'));
    expect(files.length, '合成语料文件数过少').toBeGreaterThanOrEqual(10);
  });

  it('行数 ≥ 5000 且失败事件 ≥ 1200（数字取自 manifest 的实测值）', () => {
    const manifest = JSON.parse(readFileSync(STRESS_MANIFEST_PATH, 'utf8')) as StressManifest;
    expect(manifest.stats.lines, `语料行数 ${manifest.stats.lines} 未达门槛 ${MIN_LINES}`).toBeGreaterThanOrEqual(
      MIN_LINES,
    );
    expect(manifest.stats.events, `失败事件数 ${manifest.stats.events} 未达门槛 ${MIN_EVENTS}`).toBeGreaterThanOrEqual(
      MIN_EVENTS,
    );
  });

  it('磁盘上的语料与 manifest 记录的 sha256 逐个一致', () => {
    const manifest = JSON.parse(readFileSync(STRESS_MANIFEST_PATH, 'utf8')) as StressManifest;
    expect(manifest.files.length).toBeGreaterThan(0);
    for (const entry of manifest.files) {
      const path = join(STRESS_GATEWAY_DIR, entry.name);
      expect(existsSync(path), `缺少语料文件 ${entry.name}`).toBe(true);
      const bytes = readFileSync(path);
      expect(sha256(bytes), `${entry.name} 的 sha256 与 manifest 不一致`).toBe(entry.sha256);
      expect(bytes.length).toBe(entry.bytes);
    }
  });
});

describe('数据底座 · 可重跑性', () => {
  it('同一种子重新生成，产物逐字节一致', () => {
    const manifest = JSON.parse(readFileSync(STRESS_MANIFEST_PATH, 'utf8')) as StressManifest;
    const regenerated = generateCorpus({ seed: manifest.seed });
    expect(regenerated.files.size).toBe(manifest.files.length);
    for (const entry of manifest.files) {
      const bytes = regenerated.files.get(entry.name);
      expect(bytes, `重新生成时缺少 ${entry.name}`).toBeDefined();
      expect(sha256(bytes as Buffer), `${entry.name} 重新生成后 sha256 变了`).toBe(entry.sha256);
    }
  });

  it('重新生成后的实测统计与 manifest 一致', () => {
    const manifest = JSON.parse(readFileSync(STRESS_MANIFEST_PATH, 'utf8')) as StressManifest;
    const regenerated = generateCorpus({ seed: manifest.seed });
    const stats = measureCorpus(regenerated.files);
    expect(stats.lines).toBe(manifest.stats.lines);
    expect(stats.failure_records).toBe(manifest.stats.failure_records);
    expect(stats.events).toBe(manifest.stats.events);
  });
});

describe('数据底座 · 脏形态确实被覆盖到', () => {
  it('GBK / GB18030 / UTF-8 三种编码的行都存在', () => {
    const manifest = JSON.parse(readFileSync(STRESS_MANIFEST_PATH, 'utf8')) as StressManifest;
    expect(manifest.stats.gbk_lines, '没有 GBK 行').toBeGreaterThan(0);
    expect(manifest.stats.gb18030_lines, '没有 GB18030 行').toBeGreaterThan(0);
    expect(manifest.stats.utf8_lines, '没有 UTF-8 行').toBeGreaterThan(0);
  });

  it('空行 / 堆栈续行 / 半行截断 / 缺字段行都存在', () => {
    const manifest = JSON.parse(readFileSync(STRESS_MANIFEST_PATH, 'utf8')) as StressManifest;
    expect(manifest.stats.blank_lines, '没有空行').toBeGreaterThan(0);
    expect(manifest.stats.continuation_lines, '没有堆栈续行').toBeGreaterThan(0);
    expect(manifest.stats.truncated_lines, '没有半行截断行').toBeGreaterThan(0);
    expect(manifest.stats.missing_field_lines, '没有缺字段行').toBeGreaterThan(0);
  });

  it('孤儿事件与歧义样本都存在', () => {
    const manifest = JSON.parse(readFileSync(STRESS_MANIFEST_PATH, 'utf8')) as StressManifest;
    expect(manifest.stats.orphan, '没有孤儿事件').toBeGreaterThan(0);
    expect(manifest.stats.ambiguous, '没有歧义样本').toBeGreaterThan(0);
    expect(manifest.stats.settled, '没有已定位事件').toBeGreaterThan(0);
  });

  it('最后一个文件以半行截断结尾（末行无行尾换行且缺关键字段）', () => {
    const manifest = JSON.parse(readFileSync(STRESS_MANIFEST_PATH, 'utf8')) as StressManifest;
    const lastName = manifest.files[manifest.files.length - 1]?.name as string;
    const bytes = readFileSync(join(STRESS_GATEWAY_DIR, lastName));
    expect(bytes[bytes.length - 1], '末行补了行尾换行，就不算截断了').not.toBe(0x0a);
    const tail = bytes.toString('utf8').split('\n').pop() ?? '';
    expect(tail, '截断行应当缺错误码字段').not.toContain(' code=');
  });
});

describe('数据底座 · 与金标准的物理隔离', () => {
  it('tests/stress/ 下没有金标准样例文件或源日志', () => {
    const goldCases = new Set(readdirSync(join(GOLD_DIR, 'cases')));
    const goldSources = new Set(readdirSync(join(GOLD_DIR, 'sources')).filter((name) => name.endsWith('.log')));
    for (const name of readdirSync(STRESS_DIR)) {
      expect(goldCases.has(name), `tests/stress/ 里出现了金标准样例 ${name}`).toBe(false);
      expect(goldSources.has(name), `tests/stress/ 里出现了金标准源日志 ${name}`).toBe(false);
    }
    for (const name of readdirSync(STRESS_GATEWAY_DIR)) {
      expect(goldCases.has(name), `合成语料里出现了金标准样例 ${name}`).toBe(false);
      expect(goldSources.has(name), `合成语料里出现了金标准源日志 ${name}`).toBe(false);
    }
  });

  it('合成语料不是金标准源日志的拷贝', () => {
    const goldSources = readdirSync(join(GOLD_DIR, 'sources')).filter((name) => name.endsWith('.log'));
    for (const name of goldSources) {
      const goldBytes = readFileSync(join(GOLD_DIR, 'sources', name));
      const goldSha = sha256(goldBytes);
      for (const stressName of readdirSync(STRESS_GATEWAY_DIR)) {
        expect(sha256(readFileSync(join(STRESS_GATEWAY_DIR, stressName)))).not.toBe(goldSha);
      }
    }
  });
});

describe('数据底座 · 公开样例清单', () => {
  it('公开样例清单存在时，字段齐全且逐源写明状态', () => {
    if (!existsSync(PUBLIC_MANIFEST_PATH)) {
      // data/ 是 gitignore 的运行目录；没跑过 npm run data:prepare 就没有它，跳过而非失败
      expect(true).toBe(true);
      return;
    }
    const manifest = JSON.parse(readFileSync(PUBLIC_MANIFEST_PATH, 'utf8')) as {
      mode: string;
      boundary: string;
      public_samples: { total: number; threshold: number };
      sources: { id: string; status: string; files: number; reason: string; substitute: string; upstream: string }[];
      synthetic: { tree_sha256: string };
    };
    expect(['online', 'synthetic']).toContain(manifest.mode);
    expect(manifest.boundary).toContain('不参与通过判定');
    expect(manifest.public_samples.threshold).toBe(100);
    expect(manifest.sources.length).toBeGreaterThanOrEqual(3);
    for (const source of manifest.sources) {
      expect(source.id.length).toBeGreaterThan(0);
      expect(['ok', 'partial', 'skipped']).toContain(source.status);
      if (source.status === 'skipped') {
        // 跳过的源必须写明原因与替代，不能默默消失
        expect(source.reason.length, `${source.id} 跳过了但没写原因`).toBeGreaterThan(0);
        expect(source.substitute.length, `${source.id} 跳过了但没写替代来源`).toBeGreaterThan(0);
      }
    }
    expect(manifest.synthetic.tree_sha256).toHaveLength(64);
  });

  it('data/ 下的公开样例不进版本库（避免把外部语料提交进仓库）', () => {
    const gitignore = readFileSync(join(PROJECT_ROOT, '.gitignore'), 'utf8');
    // data/ 下默认全部排除（下载来的公开语料 data/public/ 与本机台账都在内），
    // 只把「错误码字典」这一份**程序启动必需**的静态数据显式放行
    // （目录级 `data/` 规则会把子文件一并带走，git 无法再 include 回来 —— 见 discoveries.md D-009）。
    expect(gitignore).toMatch(/^data\/\*$/m);
    expect(gitignore).toMatch(/^!data\/error-codes\.json$/m);
    // 公开语料绝不能被放行
    expect(gitignore).not.toMatch(/^!data\/public/m);
    expect(statSync(STRESS_MANIFEST_PATH).isFile()).toBe(true);
  });
});

describe('数据底座 · 断网时的失败语义', () => {
  it('全部公开来源都取不回来时，非零退出并提示改用 --offline', async () => {
    const originalFetch = globalThis.fetch;
    const originalError = console.error;
    const originalLog = console.log;
    const messages: string[] = [];
    console.error = (...args: unknown[]) => {
      messages.push(args.map(String).join(' '));
    };
    console.log = () => undefined;
    // 断网桩：所有网络请求都失败
    globalThis.fetch = (async () => {
      throw new Error('ECONNREFUSED（测试断网桩）');
    }) as typeof globalThis.fetch;

    try {
      const tmpRoot = join(tmpdir(), `ifa-offline-${process.pid}`);
      const exitCode = await runDataPrepare({
        offline: false,
        out_root: join(tmpRoot, 'public'),
        stress_dir: join(tmpRoot, 'stress', 'gateway'),
        limit: 5,
      });
      expect(exitCode, '断网时应当非零退出').toBe(1);
      expect(messages.join('\n'), '断网时应当提示改用 --offline').toContain('--offline');

      // 断网时合成语料仍然要产出（同规模降级），manifest 标记 mode=synthetic
      const manifest = JSON.parse(readFileSync(join(tmpRoot, 'public', 'MANIFEST.json'), 'utf8')) as {
        mode: string;
        sources: { status: string; reason: string; substitute: string }[];
      };
      expect(manifest.mode).toBe('synthetic');
      for (const source of manifest.sources) {
        expect(source.status).toBe('skipped');
        expect(source.reason.length).toBeGreaterThan(0);
        expect(source.substitute.length).toBeGreaterThan(0);
      }
      rmSync(tmpRoot, { recursive: true, force: true });
    } finally {
      globalThis.fetch = originalFetch;
      console.error = originalError;
      console.log = originalLog;
    }
  }, 60_000);
});
