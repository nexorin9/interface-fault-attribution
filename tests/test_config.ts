import { describe, expect, it } from 'vitest';
import {
  CONFIG_ENV_VARS,
  CONFIG_MISSING_EXIT_CODE,
  ConfigError,
  NUMERIC_PARAM_SPECS,
  REQUIRED_ENV_VARS,
  assertStartupConfig,
  formatConfigSummary,
  missingRequiredVars,
  redactDsn,
  resolveConfig,
  type RuntimeConfig,
  type StartupHooks,
} from '../src/main/config.ts';

/**
 * 配置层的测试（任务 40）。
 *
 * ── 测什么 ──────────────────────────────────────────────────────────────
 *
 * 1. **凭据位缺任一 ⇒ 启动即退出，并指名变量名**（源产品同构：
 *    `services/lexical-service/src/server.ts` L30-40 的 `requiredVars` + `process.exit(1)`）；
 * 2. **可选项有默认值**，且默认值要**写进日志**（`default_used` 告警）；
 * 3. **非法值回退默认并告警**（`invalid_fallback` 告警，不拦停）；
 * 4. **秘密不进日志**：令牌 / 密钥 / DSN 口令不得出现在摘要与错误信息里。
 *
 * ── 替身边界 ────────────────────────────────────────────────────────────
 *
 * 这里没有任何网络调用与真实凭据：全部用一份**假的环境变量表**驱动解析，
 * 退出用注入的钩子接住（不真的结束测试进程）。
 */

/** 一份配齐的环境变量（值全是假的，不含任何真实凭据）。 */
const FULL_ENV: NodeJS.ProcessEnv = {
  CF_GW_LOG_DIR: '/data/his/gateway-drop',
  CF_ITSM_BASE_URL: 'https://itsm.hospital.example',
  CF_ITSM_TOKEN: 'test-token-not-a-real-credential',
  CF_HIS_DSN: 'readonly://his_reader:test-password@10.0.0.12:1521/HIS',
  CF_MODEL_BASE_URL: 'https://model-gateway.hospital.example/v1',
  CF_MODEL_API_KEY: 'test-key-not-a-real-credential',
  CF_MODEL_NAME: 'inhouse-attribution',
  CF_MODEL_TIMEOUT_MS: '30000',
};

/** 复制一份环境变量表并删掉某个变量。 */
function envWithout(name: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...FULL_ENV };
  delete env[name];
  return env;
}

/** 复制一份环境变量表并覆盖某个变量。 */
function envWith(name: string, value: string): NodeJS.ProcessEnv {
  return { ...FULL_ENV, [name]: value };
}

/** 接住「写错误输出」与「退出」两个副作用。 */
function captureStartup(): {
  hooks: StartupHooks;
  lines: string[];
  exitCode: () => number | undefined;
} {
  const lines: string[] = [];
  let code: number | undefined;
  return {
    hooks: {
      write_error: (line: string) => {
        lines.push(line);
      },
      exit: (c: number) => {
        code = c;
      },
    },
    lines,
    exitCode: () => code,
  };
}

describe('配置层 · 凭据位缺失即退出并指名变量名', () => {
  it('必填位清单就是那七个凭据位（不多不少）', () => {
    expect([...REQUIRED_ENV_VARS]).toEqual([
      'CF_GW_LOG_DIR',
      'CF_ITSM_BASE_URL',
      'CF_ITSM_TOKEN',
      'CF_HIS_DSN',
      'CF_MODEL_BASE_URL',
      'CF_MODEL_API_KEY',
      'CF_MODEL_NAME',
    ]);
  });

  it('缺哪一个都指名哪一个（逐个删、逐个查）', () => {
    for (const name of REQUIRED_ENV_VARS) {
      const missing = missingRequiredVars(envWithout(name), 'strict');
      expect(missing).toContain(name);
      expect(() => resolveConfig(envWithout(name), { profile: 'strict' })).toThrowError(ConfigError);
      try {
        resolveConfig(envWithout(name), { profile: 'strict' });
        throw new Error('本该抛错');
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        const configError = error as ConfigError;
        expect(configError.code).toBe('CONFIG_MISSING');
        expect(configError.missing).toContain(name);
        // 错误信息里必须**指名变量名**：人要知道去补哪一个。
        expect(configError.message).toContain(name);
      }
    }
  });

  it('一次缺多个 ⇒ 一次把缺的都列出来（不用一个一个试）', () => {
    const missing = missingRequiredVars(envWithout('CF_ITSM_TOKEN'), 'relaxed');
    expect(missing).toEqual(['CF_ITSM_TOKEN']);
    const env = envWithout('CF_ITSM_TOKEN');
    delete env.CF_GW_LOG_DIR;
    delete env.CF_HIS_DSN;
    expect(missingRequiredVars(env, 'relaxed')).toEqual([
      'CF_GW_LOG_DIR',
      'CF_ITSM_TOKEN',
      'CF_HIS_DSN',
    ]);
  });

  it('只有空白的值等同于没配（不是「配了」）', () => {
    expect(missingRequiredVars(envWith('CF_ITSM_TOKEN', '   '), 'relaxed')).toContain('CF_ITSM_TOKEN');
    expect(() => resolveConfig(envWith('CF_ITSM_TOKEN', ''), { profile: 'relaxed' })).toThrowError(
      ConfigError,
    );
  });

  it('启动即校验：缺失 ⇒ 写明变量名并以退出码 2 退出，不带病启动', () => {
    const capture = captureStartup();
    expect(() =>
      assertStartupConfig(envWithout('CF_ITSM_TOKEN'), {
        profile: 'strict',
        hooks: capture.hooks,
      }),
    ).toThrowError(ConfigError);
    expect(capture.exitCode()).toBe(CONFIG_MISSING_EXIT_CODE);
    const output = capture.lines.join('');
    expect(output).toContain('CF_ITSM_TOKEN');
    expect(output).toContain('启动中止');
  });

  it('启动即校验：配置齐了 ⇒ 不退出，并把运行期参数写进日志', () => {
    const capture = captureStartup();
    const config = assertStartupConfig(FULL_ENV, { profile: 'strict', hooks: capture.hooks });
    expect(capture.exitCode()).toBeUndefined();
    expect(config.gateway_log_dir).toBe('/data/his/gateway-drop');
    const output = capture.lines.join('');
    expect(output).toContain('/data/his/gateway-drop');
    expect(output).toContain('模型超时 30000 毫秒');
  });

  it('严格档把超时也当必填位（常驻程序不带猜测值跑一夜）', () => {
    expect(missingRequiredVars(envWithout('CF_MODEL_TIMEOUT_MS'), 'strict')).toContain(
      'CF_MODEL_TIMEOUT_MS',
    );
    // 宽松档（CLI 运维通道）则给它默认值。
    expect(missingRequiredVars(envWithout('CF_MODEL_TIMEOUT_MS'), 'relaxed')).not.toContain(
      'CF_MODEL_TIMEOUT_MS',
    );
  });

  it('地址类取值不合法 ⇒ 同样是启动中止，且指名变量名', () => {
    for (const name of ['CF_ITSM_BASE_URL', 'CF_MODEL_BASE_URL']) {
      const capture = captureStartup();
      expect(() =>
        assertStartupConfig(envWith(name, 'itsm.hospital.example'), {
          profile: 'strict',
          hooks: capture.hooks,
        }),
      ).toThrowError(ConfigError);
      expect(capture.exitCode()).toBe(CONFIG_MISSING_EXIT_CODE);
      expect(capture.lines.join('')).toContain(name);
    }
  });

  it('非 http/https 的地址不放过（只支持 http/https）', () => {
    try {
      resolveConfig(envWith('CF_ITSM_BASE_URL', 'ftp://itsm.hospital.example'), {
        profile: 'strict',
      });
      throw new Error('本该抛错');
    } catch (error) {
      const configError = error as ConfigError;
      expect(configError.code).toBe('CONFIG_INVALID');
      expect(configError.invalid[0]?.env).toBe('CF_ITSM_BASE_URL');
    }
  });
});

describe('配置层 · 可选项默认值生效并写进日志', () => {
  it('宽松档：可选项缺省 ⇒ 用默认值，并逐条记一条「用了默认值」的告警', () => {
    const resolution = resolveConfig(envWithout('CF_MODEL_TIMEOUT_MS'), { profile: 'relaxed' });
    expect(resolution.config.model_timeout_ms).toBe(30_000);
    expect(resolution.config.batch_size).toBe(500);
    expect(resolution.config.time_bucket_seconds).toBe(60);
    expect(resolution.config.his_view).toBe('v_biz_order');
    expect(resolution.config.ledger_path).toBe('data/attribution.sqlite');

    const defaulted = resolution.warnings.filter((w) => w.kind === 'default_used');
    expect(defaulted.map((w) => w.env)).toContain('CF_MODEL_TIMEOUT_MS');
    expect(resolution.defaults_applied).toContain('CF_MODEL_TIMEOUT_MS');
    expect(defaulted[0]?.message).toContain('默认值');
  });

  it('默认值会写进启动日志（让人知道现在跑的是哪套参数）', () => {
    const capture = captureStartup();
    assertStartupConfig(envWithout('CF_MODEL_TIMEOUT_MS'), {
      profile: 'relaxed',
      hooks: capture.hooks,
    });
    const output = capture.lines.join('');
    expect(output).toContain('CF_MODEL_TIMEOUT_MS');
    expect(output).toContain('30000');
  });

  it('可选项配了就用配的值（不被默认值盖掉）', () => {
    const resolution = resolveConfig(
      {
        ...envWithout('CF_MODEL_TIMEOUT_MS'),
        CF_MODEL_TIMEOUT_MS: '45000',
        CF_BATCH_SIZE: '2000',
        CF_TIME_BUCKET_SECONDS: '300',
        CF_HIS_VIEW: 'v_biz_order_ext',
        CF_LEDGER_PATH: 'data/other.sqlite',
      },
      { profile: 'relaxed' },
    );
    expect(resolution.config.model_timeout_ms).toBe(45_000);
    expect(resolution.config.batch_size).toBe(2_000);
    expect(resolution.config.time_bucket_seconds).toBe(300);
    expect(resolution.config.his_view).toBe('v_biz_order_ext');
    expect(resolution.config.ledger_path).toBe('data/other.sqlite');
    expect(resolution.warnings.filter((w) => w.kind === 'default_used')).toHaveLength(0);
  });

  it('数值参数的默认与边界（规格表本身是单一真源）', () => {
    for (const spec of NUMERIC_PARAM_SPECS) {
      expect(spec.fallback).toBeGreaterThanOrEqual(spec.min);
      expect(spec.fallback).toBeLessThanOrEqual(spec.max);
    }
  });
});

describe('配置层 · 非法值回退默认并告警', () => {
  it('超时写错 ⇒ 回退默认并告警，不拦停', () => {
    for (const raw of ['abc', '0', '-1', '30 秒', '1.5', '600001', '']) {
      const resolution = resolveConfig(envWith('CF_MODEL_TIMEOUT_MS', raw), { profile: 'relaxed' });
      expect(resolution.config.model_timeout_ms).toBe(30_000);
      if (raw === '') {
        expect(resolution.warnings[0]?.kind).toBe('default_used');
      } else {
        const warning = resolution.warnings.find((w) => w.env === 'CF_MODEL_TIMEOUT_MS');
        expect(warning?.kind).toBe('invalid_fallback');
        expect(warning?.raw).toBe(raw);
        expect(warning?.fallback).toBe(30_000);
      }
    }
  });

  it('批量条数越界 ⇒ 回退默认并告警', () => {
    const resolution = resolveConfig(envWith('CF_BATCH_SIZE', '0'), { profile: 'relaxed' });
    expect(resolution.config.batch_size).toBe(500);
    const warning = resolution.warnings.find((w) => w.env === 'CF_BATCH_SIZE');
    expect(warning?.kind).toBe('invalid_fallback');
    expect(warning?.message).toContain('CF_BATCH_SIZE');
  });

  it('时间窗桶宽非法 ⇒ 回退默认并告警', () => {
    const resolution = resolveConfig(envWith('CF_TIME_BUCKET_SECONDS', 'abc'), {
      profile: 'relaxed',
    });
    expect(resolution.config.time_bucket_seconds).toBe(60);
    expect(resolution.warnings.find((w) => w.env === 'CF_TIME_BUCKET_SECONDS')?.kind).toBe(
      'invalid_fallback',
    );
  });

  it('边界值本身是合法的（1 与上界都收）', () => {
    const resolution = resolveConfig(
      {
        ...FULL_ENV,
        CF_MODEL_TIMEOUT_MS: '1000',
        CF_BATCH_SIZE: '1',
        CF_TIME_BUCKET_SECONDS: '3600',
      },
      { profile: 'strict' },
    );
    expect(resolution.config.model_timeout_ms).toBe(1_000);
    expect(resolution.config.batch_size).toBe(1);
    expect(resolution.config.time_bucket_seconds).toBe(3_600);
    expect(resolution.warnings.filter((w) => w.kind === 'invalid_fallback')).toHaveLength(0);
  });

  it('非法值回退的告警会写进启动日志（不静默）', () => {
    const capture = captureStartup();
    assertStartupConfig(envWith('CF_BATCH_SIZE', 'abc'), {
      profile: 'relaxed',
      hooks: capture.hooks,
    });
    expect(capture.exitCode()).toBeUndefined();
    expect(capture.lines.join('')).toContain('CF_BATCH_SIZE');
    expect(capture.lines.join('')).toContain('回退默认值');
  });

  it('`parseInt` 会把「30 秒」当成 30 —— 这一层不许那样（配置错了要让人知道）', () => {
    const resolution = resolveConfig(envWith('CF_MODEL_TIMEOUT_MS', '30 秒'), {
      profile: 'relaxed',
    });
    expect(resolution.config.model_timeout_ms).toBe(30_000);
  });
});

describe('配置层 · 秘密不进日志', () => {
  it('摘要里有令牌、密钥的位置只说「已配置」，不含原文', () => {
    const config: RuntimeConfig = resolveConfig(FULL_ENV, { profile: 'strict' }).config;
    const summary = formatConfigSummary(config).join('\n');
    expect(summary).not.toContain('test-token-not-a-real-credential');
    expect(summary).not.toContain('test-key-not-a-real-credential');
    expect(summary).toContain('令牌已配置');
    expect(summary).toContain('密钥已配置');
  });

  it('DSN 里的口令被掩掉，用户名 / 主机 / 端口保留', () => {
    expect(redactDsn('readonly://his_reader:test-password@10.0.0.12:1521/HIS')).toBe(
      'readonly://his_reader***@10.0.0.12:1521/HIS',
    );
    expect(redactDsn('his_reader/test-password@10.0.0.12:1521/HIS')).toBe(
      'his_reader***@10.0.0.12:1521/HIS',
    );
    const summary = formatConfigSummary(
      resolveConfig(FULL_ENV, { profile: 'strict' }).config,
    ).join('\n');
    expect(summary).not.toContain('test-password');
    expect(summary).toContain('10.0.0.12:1521');
  });

  it('缺凭据时的错误信息里不含任何已配变量的值', () => {
    try {
      resolveConfig(envWithout('CF_ITSM_TOKEN'), { profile: 'strict' });
      throw new Error('本该抛错');
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain('CF_ITSM_TOKEN');
      expect(message).not.toContain('test-key-not-a-real-credential');
      expect(message).not.toContain('test-password');
    }
  });
});

describe('配置层 · 变量名唯一定义处', () => {
  it('配置层与各适配器用的是同一批变量名', () => {
    expect(CONFIG_ENV_VARS.GATEWAY_LOG_DIR).toBe('CF_GW_LOG_DIR');
    expect(CONFIG_ENV_VARS.ITSM_BASE_URL).toBe('CF_ITSM_BASE_URL');
    expect(CONFIG_ENV_VARS.ITSM_TOKEN).toBe('CF_ITSM_TOKEN');
    expect(CONFIG_ENV_VARS.HIS_DSN).toBe('CF_HIS_DSN');
    expect(CONFIG_ENV_VARS.MODEL_BASE_URL).toBe('CF_MODEL_BASE_URL');
    expect(CONFIG_ENV_VARS.MODEL_API_KEY).toBe('CF_MODEL_API_KEY');
    expect(CONFIG_ENV_VARS.MODEL_NAME).toBe('CF_MODEL_NAME');
    expect(CONFIG_ENV_VARS.MODEL_TIMEOUT_MS).toBe('CF_MODEL_TIMEOUT_MS');
  });

  it('必填位全部落在配置层的变量表里（没有拼错的第二个名字）', () => {
    const known = new Set<string>(Object.values(CONFIG_ENV_VARS));
    for (const name of REQUIRED_ENV_VARS) {
      expect(known.has(name)).toBe(true);
    }
  });
});
