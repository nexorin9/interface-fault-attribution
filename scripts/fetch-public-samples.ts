#!/usr/bin/env node
/**
 * 公开样例语料获取脚本（可重跑 · 断网降级）。
 *
 * 为什么要有这条链路：
 *   真实院内网关日志拿不到，但「正式接口的线级契约长什么样」与
 *   「HIS 只读视图里一笔业务单据的字段长什么样」这两件事，
 *   可以用**公开**样例来对照 —— HL7 官方 FHIR 样例报文、HL7 v2 样例报文、
 *   Synthea 合成患者样例。这三样都不是本产品的集成面，
 *   **只用于协议形状与字段形状的验证**，不参与金标准判定，也不用于声称准确率。
 *
 * 三个必须守住的性质：
 *   1. **可重跑**：抓到的每个文件记 sha256，跑两遍结果一致；
 *   2. **断网可降级**：`--offline` 时不联网，直接产出同规模的合成语料，
 *      并在 manifest 里把 `mode` 标成 `synthetic`；
 *   3. **失败说实话**：某个源拿不到（403 / 404 / 超时 / 限流），
 *      就把原因写进 manifest，并写明替代来源；**全部**源都拿不到（断网）才非零退出。
 *
 * 用法：
 *   node scripts/fetch-public-samples.ts              # 联网抓取 + 生成合成语料
 *   node scripts/fetch-public-samples.ts --offline    # 断网降级：只出合成语料
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractTarGz } from './lib/archive.ts';
import { sha256Tree } from './lib/digest.ts';
import { fetchBytes, mapWithConcurrency } from './lib/http.ts';
import { writeCorpus } from './gen-gateway-logs.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HERE, '..');

/** 公开样例条数门槛。达不到时 manifest 里必须写明跳过原因与替代。 */
export const PUBLIC_SAMPLE_THRESHOLD = 100;

/** 单个来源的抓取结果。 */
interface SourceResult {
  id: string;
  title: string;
  purpose: string;
  upstream: string;
  license: string;
  transport: string;
  status: 'ok' | 'partial' | 'skipped';
  files: number;
  bytes: number;
  sha256: string;
  reason: string;
  substitute: string;
}

/** 一个来源抓回来的文件（相对路径 → 字节）。 */
interface FetchedFile {
  /** 相对 `data/public/<source-id>/` 的路径。 */
  path: string;
  bytes: Buffer;
}

/**
 * HL7 官方 FHIR 样例报文（R4B 分支）。
 *
 * 取法：先用 GitHub 的目录接口列出各资源类型目录下的样例文件，
 * 再逐个经 CDN 取回。**为什么不用官方归档**：`hl7.org/fhir/R4/examples-json.zip`
 * 是 20 MB 左右的整包，在受限网络下吞吐极低；这里改用同一个官方仓库的
 * 按文件取回方式，样例内容一致，取回成本可控。官方归档地址记在 manifest 里备查。
 *
 * @param limit 最多取多少个样例文件
 */
async function fetchFhirExamples(limit: number): Promise<{ result: SourceResult; files: FetchedFile[] }> {
  const result: SourceResult = {
    id: 'hl7-fhir-r4-examples',
    title: 'HL7 官方 FHIR 样例报文（R4B 分支）',
    purpose: '正式接口 adapter 的线级契约样例：报文形状与「一个请求带一个主键」的结构对照',
    upstream: 'https://github.com/HL7/fhir （分支 R4B；R4 系列官方维护分支）',
    license: 'HL7 FHIR 版权声明（可引用与改编，需保留声明）',
    transport: 'github-contents-api（列表）+ jsdelivr-cdn（取文件）',
    status: 'ok',
    files: 0,
    bytes: 0,
    sha256: '',
    reason: '',
    substitute: '官方 R4 归档：https://hl7.org/fhir/R4/examples-json.zip（本机吞吐受限，改用同仓库按文件取回）',
  };

  const dirs = [
    'patient',
    'encounter',
    'observation',
    'condition',
    'medicationrequest',
    'procedure',
    'organization',
    'practitioner',
    'coverage',
    'claim',
    'diagnosticreport',
    'immunization',
    'location',
    'device',
  ];

  // 第一步：列目录（每个目录一次调用）
  const listings = await mapWithConcurrency(
    dirs,
    async (dir) => {
      const url = `https://api.github.com/repos/HL7/fhir/contents/source/${dir}?ref=R4B`;
      const response = await fetchBytes(url, { timeout_ms: 25_000, retries: 1 });
      if (!response.ok) return { dir, files: [] as string[], error: response.error };
      try {
        const parsed = JSON.parse(response.bytes.toString('utf8')) as unknown;
        if (!Array.isArray(parsed)) return { dir, files: [], error: `目录接口返回的不是数组（${response.status}）` };
        const names = parsed
          .filter((item): item is { name: string; type: string } => {
            const entry = item as { name?: unknown; type?: unknown };
            return typeof entry.name === 'string' && entry.type === 'file';
          })
          .map((item) => item.name)
          .filter((name) => /-example/i.test(name) && /\.(json|xml)$/i.test(name));
        return { dir, files: names, error: '' };
      } catch (error) {
        return { dir, files: [], error: error instanceof Error ? error.message : String(error) };
      }
    },
    6,
  );

  const targets: { dir: string; name: string }[] = [];
  const listErrors: string[] = [];
  for (const listing of listings) {
    if (listing.error) {
      listErrors.push(`${listing.dir}: ${listing.error}`);
      continue;
    }
    for (const name of listing.files) targets.push({ dir: listing.dir, name });
  }

  if (targets.length === 0) {
    result.status = 'skipped';
    result.reason = `目录列表全部失败（${listErrors.slice(0, 3).join('；') || '未知原因'}）`;
    result.substitute = '改由 HL7 v2 样例报文承担线级契约对照';
    return { result, files: [] };
  }

  const selected = targets.slice(0, limit);

  // 第二步：逐文件取回（并发受限，避免把镜像站点打爆）
  const fetched = await mapWithConcurrency(
    selected,
    async (target) => {
      const url = `https://cdn.jsdelivr.net/gh/HL7/fhir@R4B/source/${target.dir}/${target.name}`;
      const response = await fetchBytes(url, { timeout_ms: 30_000, retries: 2 });
      if (!response.ok) return { ok: false, path: `${target.dir}/${target.name}`, error: response.error };
      return { ok: true, path: `${target.dir}/${target.name}`, bytes: response.bytes };
    },
    8,
  );

  const files: FetchedFile[] = [];
  const failed: string[] = [];
  for (const item of fetched) {
    if (item.ok) files.push({ path: item.path, bytes: item.bytes as Buffer });
    else failed.push(`${item.path}: ${item.error}`);
  }

  result.files = files.length;
  result.bytes = files.reduce((sum, item) => sum + item.bytes.length, 0);
  result.sha256 = sha256Tree(new Map(files.map((item) => [item.path, item.bytes])));
  if (files.length === 0) {
    result.status = 'skipped';
    result.reason = `文件全部取回失败（${failed.slice(0, 3).join('；') || '未知原因'}）`;
    result.substitute = '改由 HL7 v2 样例报文承担线级契约对照';
    return { result, files: [] };
  }
  if (failed.length > 0) {
    result.status = 'partial';
    result.reason = `${failed.length} 个文件取回失败，例如：${failed.slice(0, 2).join('；')}`;
  }
  if (listErrors.length > 0) {
    result.reason = result.reason
      ? `${result.reason}；另有 ${listErrors.length} 个目录列表失败`
      : `${listErrors.length} 个目录列表失败（${listErrors.slice(0, 2).join('；')}）`;
  }
  return { result, files };
}

/**
 * HL7 v2 样例报文。
 *
 * 取法：直接拉仓库归档包（一次请求拿全），本地解开取 `.hl7` 段分隔报文。
 *
 * @returns 抓取结果与文件
 */
async function fetchHl7V2Samples(): Promise<{ result: SourceResult; files: FetchedFile[] }> {
  const files: FetchedFile[] = [];
  const result: SourceResult = {
    id: 'hl7-v2-sample-messages',
    title: 'HL7 v2 样例报文（段分隔格式）',
    purpose: '正式接口 adapter 的线级契约样例：段分隔符、字段序号与必填段结构的对照',
    upstream: 'https://github.com/AckHarbor/hl7-v2-samples （HL7 v2 样例报文的公开镜像）',
    license: 'Apache-2.0 / MIT（以该仓库 LICENSE 为准）',
    transport: 'codeload-tar.gz',
    status: 'ok',
    files: 0,
    bytes: 0,
    sha256: '',
    reason: '',
    substitute: '',
  };

  const response = await fetchBytes('https://codeload.github.com/AckHarbor/hl7-v2-samples/tar.gz/refs/heads/main', {
    timeout_ms: 60_000,
    retries: 2,
  });
  if (!response.ok) {
    result.status = 'skipped';
    result.reason = `归档包取回失败：${response.error}`;
    result.substitute = '改由 HL7 官方 FHIR 样例报文承担线级契约对照';
    return { result, files };
  }

  try {
    const entries = extractTarGz(response.bytes);
    for (const [name, bytes] of entries) {
      if (!name.endsWith('.hl7')) continue;
      const shortName = name.split('/').slice(-2).join('/');
      files.push({ path: shortName, bytes });
    }
  } catch (error) {
    result.status = 'skipped';
    result.reason = `归档包解包失败：${error instanceof Error ? error.message : String(error)}`;
    result.substitute = '改由 HL7 官方 FHIR 样例报文承担线级契约对照';
    return { result, files };
  }

  result.files = files.length;
  result.bytes = files.reduce((sum, item) => sum + item.bytes.length, 0);
  result.sha256 = sha256Tree(new Map(files.map((item) => [item.path, item.bytes])));
  if (files.length === 0) {
    result.status = 'skipped';
    result.reason = '归档包里没有 .hl7 报文文件';
    result.substitute = '改由 HL7 官方 FHIR 样例报文承担线级契约对照';
  }
  return { result, files };
}

/**
 * Synthea 合成患者样例。
 *
 * 取法：Synthea 官方仓库里的 `sample_complete_patient.json`（一份完整的合成患者
 * FHIR 记录）与 `cabg_test_cases.csv`（结构化业务样例）。这两份用于对照
 * HIS 只读视图里「一笔业务单据」的字段形状（encounter / observation / 主键与时间戳）。
 *
 * @returns 抓取结果与文件
 */
async function fetchSyntheaSamples(): Promise<{ result: SourceResult; files: FetchedFile[] }> {
  const files: FetchedFile[] = [];
  const result: SourceResult = {
    id: 'synthea-sample-patient',
    title: 'Synthea 合成患者样例',
    purpose: 'HIS 只读视图内部结构与业务单号字段的形状对照（encounter / observation / 时间戳）',
    upstream: 'https://github.com/synthetichealth/synthea （官方仓库内的样例文件）',
    license: 'Apache-2.0（以该仓库 LICENSE 为准）',
    transport: 'jsdelivr-cdn',
    status: 'ok',
    files: 0,
    bytes: 0,
    sha256: '',
    reason: '',
    substitute: '',
  };

  const targets = [
    'src/test/resources/flexporter/sample_complete_patient.json',
    'src/test/resources/cabg_test_cases.csv',
  ];

  const fetched = await mapWithConcurrency(
    targets,
    async (path) => {
      const url = `https://cdn.jsdelivr.net/gh/synthetichealth/synthea@master/${path}`;
      const response = await fetchBytes(url, { timeout_ms: 45_000, retries: 2 });
      return { path, ok: response.ok, bytes: response.bytes, error: response.error };
    },
    4,
  );

  const failed: string[] = [];
  for (const item of fetched) {
    if (item.ok) files.push({ path: item.path.split('/').slice(-2).join('/'), bytes: item.bytes });
    else failed.push(`${item.path}: ${item.error}`);
  }

  result.files = files.length;
  result.bytes = files.reduce((sum, item) => sum + item.bytes.length, 0);
  result.sha256 = sha256Tree(new Map(files.map((item) => [item.path, item.bytes])));
  if (files.length === 0) {
    result.status = 'skipped';
    result.reason = `样例文件取回失败：${failed.join('；')}`;
    result.substitute = '改由 HL7 官方 FHIR 样例报文承担字段形状对照';
  } else if (failed.length > 0) {
    result.status = 'partial';
    result.reason = `部分文件取回失败：${failed.join('；')}`;
  }
  return { result, files };
}

/**
 * MIMIC-IV 公开子集（PhysioNet demo）。
 *
 * 取法：`physionet.org/files/mimic-iv-demo/2.2/` 下的公开 demo 文件（**不需要账号**，
 * 与需 PhysioNet 账号 + 数据使用协议的 MIMIC-IV 全量不同）。
 * 用途：对照「住院号 ↔ 时间窗 ↔ 金额」这一组字段的形状与边界值。
 *
 * @returns 抓取结果与文件
 */
async function fetchMimicDemo(): Promise<{ result: SourceResult; files: FetchedFile[] }> {
  const files: FetchedFile[] = [];
  const result: SourceResult = {
    id: 'mimic-iv-demo',
    title: 'MIMIC-IV 公开 demo 子集（PhysioNet）',
    purpose: '「住院号 ↔ 时间窗 ↔ 金额」字段形状与边界值对照',
    upstream: 'https://physionet.org/content/mimic-iv-demo/2.2/',
    license: 'PhysioNet 开放数据使用协议（demo 子集公开可下）',
    transport: 'http-get',
    status: 'ok',
    files: 0,
    bytes: 0,
    sha256: '',
    reason: '',
    substitute: '',
  };

  const targets = [
    'hosp/patients.csv.gz',
    'hosp/admissions.csv.gz',
    'hosp/diagnoses_icd.csv.gz',
    'hosp/services.csv.gz',
  ];

  const failed: string[] = [];
  for (const target of targets) {
    const url = `https://physionet.org/files/mimic-iv-demo/2.2/${target}`;
    const response = await fetchBytes(url, { timeout_ms: 60_000, retries: 1 });
    if (!response.ok) {
      failed.push(`${target}: ${response.error}`);
      continue;
    }
    files.push({ path: target, bytes: response.bytes });
  }

  result.files = files.length;
  result.bytes = files.reduce((sum, item) => sum + item.bytes.length, 0);
  result.sha256 = sha256Tree(new Map(files.map((item) => [item.path, item.bytes])));
  if (files.length === 0) {
    result.status = 'skipped';
    result.reason = `取回失败（${failed.join('；')}）；MIMIC-IV 全量需 PhysioNet 账号 + 数据使用协议，demo 子集在当前网络下不可达`;
    result.substitute = '由 Synthea 合成患者样例 + HL7 官方 FHIR 样例报文承担同样的字段形状对照';
  } else if (failed.length > 0) {
    result.status = 'partial';
    result.reason = `部分文件取回失败：${failed.join('；')}`;
  }
  return { result, files };
}

/** 命令行参数取值。 */
function argValue(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  if (index >= 0 && process.argv[index + 1] !== undefined) return process.argv[index + 1] as string;
  return fallback;
}

/**
 * 把文件写到目标目录。
 *
 * @param outRoot 根目录
 * @param sourceId 来源 id（作为一级子目录）
 * @param files 文件列表
 */
function writeFiles(outRoot: string, sourceId: string, files: readonly FetchedFile[]): void {
  const root = join(outRoot, sourceId);
  for (const item of files) {
    const target = join(root, item.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, item.bytes);
  }
}

/** 数据准备的可调参数。 */
export interface PrepareOptions {
  /** 是否断网降级。 */
  offline: boolean;
  /** 公开样例落盘目录。 */
  out_root: string;
  /** 合成语料落盘目录。 */
  stress_dir: string;
  /** 单个来源最多取多少个样例文件。 */
  limit: number;
}

/**
 * 跑一遍数据准备。
 *
 * 抽成独立函数是为了让「断网时必须非零退出并提示 --offline」这条行为**可被测试**：
 * 测试把 `globalThis.fetch` 换成永远失败的桩，断言返回值是 1。
 *
 * @param options 运行参数
 * @returns 进程退出码：0 成功；1 全部公开来源都取不回来（断网）
 */
export async function runDataPrepare(options: PrepareOptions): Promise<number> {
  const { offline, out_root: outRoot, stress_dir: stressDir, limit } = options;

  const sources: SourceResult[] = [];
  const written: { sourceId: string; files: FetchedFile[] }[] = [];
  let networkAvailable = true;

  if (offline) {
    console.log('断网降级模式：不联网，只产出合成语料');
    for (const id of ['hl7-fhir-r4-examples', 'hl7-v2-sample-messages', 'synthea-sample-patient', 'mimic-iv-demo']) {
      sources.push({
        id,
        title: id,
        purpose: '',
        upstream: '',
        license: '',
        transport: 'offline',
        status: 'skipped',
        files: 0,
        bytes: 0,
        sha256: '',
        reason: '断网降级模式（--offline）：未发起网络请求',
        substitute: '由合成语料（tests/stress/）承担同规模的协议形状与鲁棒性验证',
      });
    }
  } else {
    const fhir = await fetchFhirExamples(limit);
    sources.push(fhir.result);
    written.push({ sourceId: fhir.result.id, files: fhir.files });

    const v2 = await fetchHl7V2Samples();
    sources.push(v2.result);
    written.push({ sourceId: v2.result.id, files: v2.files });

    const synthea = await fetchSyntheaSamples();
    sources.push(synthea.result);
    written.push({ sourceId: synthea.result.id, files: synthea.files });

    const mimic = await fetchMimicDemo();
    sources.push(mimic.result);
    written.push({ sourceId: mimic.result.id, files: mimic.files });

    networkAvailable = sources.some((item) => item.status !== 'skipped');
  }

  // 写盘
  for (const item of written) {
    if (item.files.length > 0) writeFiles(outRoot, item.sourceId, item.files);
  }

  // 合成语料（两种模式都要产出：它是压力与鲁棒性测量的输入）
  const { corpus, manifestPath: stressManifestPath } = writeCorpus(stressDir);
  const stressManifest = JSON.parse(readFileSync(stressManifestPath, 'utf8')) as {
    tree_sha256: string;
    stats: unknown;
  };

  const publicTotal = sources.reduce((sum, item) => sum + item.files, 0);
  const manifest = {
    // mode 说的是「公开样例从哪来」：断网降级、或一个都没抓到 ⇒ synthetic
    mode: offline || publicTotal === 0 ? 'synthetic' : 'online',
    boundary:
      '公开与合成语料只用于协议形状验证与吞吐、鲁棒性测量，不参与通过判定；' +
      'tests/samples/ 的 fixture 仅作单测边界样例；准确率只认 tests/gold/ 的人工标注金标准。',
    public_samples: {
      total: publicTotal,
      threshold: PUBLIC_SAMPLE_THRESHOLD,
      target_dir: outRoot.replace(`${PROJECT_ROOT}/`, ''),
      note: offline
        ? '断网降级模式（--offline）：本次未抓取任何公开样例'
        : publicTotal === 0
          ? '全部公开来源都取不回来：本次未抓到公开样例，逐源原因见 sources[].reason'
          : publicTotal >= PUBLIC_SAMPLE_THRESHOLD
            ? '已达标'
            : `未达门槛 ${PUBLIC_SAMPLE_THRESHOLD}，逐源跳过原因见 sources[].reason`,
    },
    sources: sources.map((item) => ({
      id: item.id,
      title: item.title,
      purpose: item.purpose,
      upstream: item.upstream,
      license: item.license,
      transport: item.transport,
      status: item.status,
      files: item.files,
      bytes: item.bytes,
      sha256: item.sha256,
      reason: item.reason,
      substitute: item.substitute,
    })),
    synthetic: {
      target_dir: stressDir.replace(`${PROJECT_ROOT}/`, ''),
      seed: corpus.seed,
      files: corpus.files.size,
      tree_sha256: stressManifest.tree_sha256,
      stats: stressManifest.stats,
      manifest: stressManifestPath.replace(`${PROJECT_ROOT}/`, ''),
    },
  };

  mkdirSync(outRoot, { recursive: true });
  const manifestPath = join(outRoot, 'MANIFEST.json');
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  console.log('数据底座准备完成');
  console.log('='.repeat(56));
  console.log(`模式            : ${manifest.mode}`);
  console.log(`公开样例        : ${publicTotal} 条（门槛 ≥ ${PUBLIC_SAMPLE_THRESHOLD}）`);
  for (const item of sources) {
    const detail = item.status === 'skipped' ? `— 跳过：${item.reason}` : `${item.files} 个文件`;
    console.log(`  · ${item.id.padEnd(26)} ${item.status.padEnd(8)} ${detail}`);
  }
  console.log(`合成语料        : ${corpus.files.size} 个文件 / ${corpus.stats.lines} 行 / ${corpus.stats.events} 个事件`);
  console.log(`manifest        : ${manifestPath}`);

  if (!offline && !networkAvailable) {
    console.error('');
    console.error('全部公开来源都取回失败：这台机器当前拿不到外部数据。');
    console.error('改用断网降级模式重跑：npm run data:prepare -- --offline');
    return 1;
  }
  return 0;
}

/**
 * 命令行入口。
 */
async function main(): Promise<void> {
  const exitCode = await runDataPrepare({
    offline: process.argv.includes('--offline'),
    out_root: resolve(PROJECT_ROOT, argValue('--out-dir', 'data/public')),
    stress_dir: resolve(PROJECT_ROOT, argValue('--stress-dir', 'tests/stress/gateway')),
    limit: Number.parseInt(argValue('--limit', '140'), 10),
  });
  if (exitCode !== 0) process.exit(exitCode);
}

/** 判断是否作为命令行入口被调用。 */
const invokedDirectly = process.argv[1] !== undefined && import.meta.url === `file://${resolve(process.argv[1])}`;
if (invokedDirectly) {
  main().catch((error: unknown) => {
    console.error(`数据准备失败：${error instanceof Error ? error.message : String(error)}`);
    console.error('若这台机器当前不能联网，请改用：npm run data:prepare -- --offline');
    process.exit(1);
  });
}
