import { INestApplicationContext } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { Server, ServerOptions } from 'socket.io';

export class SubscriptionSocketAdapter extends IoAdapter {
  constructor(
    app: INestApplicationContext,
    private readonly compressionThreshold: number | undefined,
  ) {
    super(app);
  }

  createIOServer(port: number | undefined, options?: ServerOptions): Server {
    if (this.compressionThreshold === undefined) {
      return super.createIOServer(port, options);
    }

    // payloads below the threshold are sent as they are, compressing them costs more than it saves
    return super.createIOServer(port, {
      ...options,
      perMessageDeflate: { threshold: this.compressionThreshold },
    } as ServerOptions);
  }
}
