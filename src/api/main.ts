#!/usr/bin/env node
/**
 * API Service Entry Point
 *
 * 使用 Awilix 依赖注入，根据 XPOD_EDITION 环境变量切换 cloud/local 模式
 *
 * - cloud: 持有 DNS/Tunnel 密钥，直接操作子域名，提供身份服务
 * - local: 连接 Cloud 获取身份服务和 DDNS，或独立运行
 *
 * Authentication:
 * - Solid DPoP Token: for browser/frontend users
 * - Client Credentials (Basic Auth with client_id:client_secret): for edge nodes and third-party backends
 */

import '../runtime/configure-drizzle-solid';
import { getLoggerFor } from 'global-logger-factory';
import { startApiService } from './runtime';
import { runAgentWorkerCommand } from './runs/AgentWorkerCommand';
import { runNativeAcpLoginCommand } from './runs/NativeAcpLoginCommand';

async function main(): Promise<void> {
  if (process.argv[2] === 'agent-login') {
    await runNativeAcpLoginCommand(process.argv.slice(3));
    return;
  }
  if (process.argv[2] === 'agent-worker') {
    await runAgentWorkerCommand(process.argv.slice(3));
    return;
  }
  const logger = getLoggerFor('Main');
  const service = await startApiService();

  const shutdown = async (signal: string): Promise<void> => {
    logger.info(`Stopping API Service (${signal})...`);
    await service.stop();
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

const FAILURE_PREFIXES: Record<string, string> = {
  'agent-login': 'Native ACP login failed',
  'agent-worker': 'xpod worker stopped',
};

main().catch((error) => {
  console.error(`${FAILURE_PREFIXES[process.argv[2]] ?? 'Failed to start API Service'}: ${error}`);
  process.exit(1);
});
