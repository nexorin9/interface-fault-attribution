/**
 * OpenAI-compatible 协议替身（**只在测试 / 验证数据层**）。
 *
 * ── 这不是产品的一部分 ──────────────────────────────────────────────────
 *
 * 它替身的是「院内模型端点」，用来说明：
 * `src/core/model/gateway.ts` 的协议实现（请求体形状、Bearer 头、结构化输出解析、
 * 错误语义、审计元数据）在真实 HTTP 往返下是对的。
 *
 * **院内端点本轮未实连**（没有凭据，也不许直连生产服务），
 * 因此这个替身**不能**用来宣称「院内模型跑通了」——
 * 它验证的是**协议实现**，不是院内端点的实际行为。
 *
 * 用法：`node tests/support/model-stub.ts <端口> [业务单号]`
 * 打印 `MODEL_STUB_READY <端口>` 后即可接受请求。
 */
import { createServer } from 'node:http';

const port = Number(process.argv[2] ?? 0);
const businessKey = process.argv[3] ?? 'JS20261209000042';

const server = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => {
    body += String(chunk);
  });
  req.on('end', () => {
    const content = JSON.stringify({
      verdicts: [
        {
          business_key: businessKey,
          verdict: 'queued',
          basis: ['R1 接口传输失败必须可定位到具体调用并留证'],
          evidence_ref: 'E1',
          confidence: 0.82,
          reason: '结算清单上传失败，HIS 侧单据仍在途',
          failed_step: '发送',
        },
      ],
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'stub-completion-0001',
        object: 'chat.completion',
        model: 'stub-model',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
      }),
    );
  });
});

server.listen(port, '127.0.0.1', () => {
  const address = server.address();
  const actual = typeof address === 'object' && address !== null ? address.port : port;
  console.log(`MODEL_STUB_READY ${actual}`);
});
