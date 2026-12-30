import { promisify } from 'node:util';
import type { Server } from 'node:http';

import { getLoggerFor } from 'global-logger-factory';
import { Initializer, isHttpsServer, type Finalizable, type HttpServerFactory } from '@solid/community-server';

import { INTERNAL_SERVICE_HOST } from '../runtime/service-url';

/**
 * Drop-in replacement for CSS `ServerInitializer` that listens on the loopback interface only.
 *
 * CSS is an internal service reached by the Xpod Gateway on the same machine; CSS itself has no
 * bind-address option and listens on every interface. Socket-path mode is unchanged.
 */
export class LoopbackServerInitializer extends Initializer implements Finalizable {
  protected readonly logger = getLoggerFor(this);
  private server?: Server;

  public constructor(
    private readonly serverFactory: HttpServerFactory,
    private readonly port?: number,
    private readonly socketPath?: string,
  ) {
    super();
    if (!port && !socketPath) {
      throw new Error('Either Port or Socket arguments must be set');
    }
  }

  public override async handle(): Promise<void> {
    const server = await this.serverFactory.createServer() as Server;
    this.server = server;
    if (this.socketPath) {
      this.logger.info(`Listening to server at ${String(server.address())}`);
      server.listen(this.socketPath);
    } else {
      const scheme = isHttpsServer(server as never) ? 'https' : 'http';
      this.logger.info(`Listening to server at ${scheme}://${INTERNAL_SERVICE_HOST}:${this.port}/`);
      server.listen(this.port, INTERNAL_SERVICE_HOST);
    }
  }

  public async finalize(): Promise<void> {
    if (this.server) {
      await promisify(this.server.close.bind(this.server))();
    }
  }
}
