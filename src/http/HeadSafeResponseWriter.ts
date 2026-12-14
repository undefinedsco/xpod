import {
  BasicResponseWriter,
  type HttpResponse,
  type MetadataWriter,
  type ResponseDescription,
} from '@solid/community-server';

/** Writes CSS responses without sending a body for HEAD requests. */
export class HeadSafeResponseWriter extends BasicResponseWriter {
  public constructor(metadataWriter: MetadataWriter) {
    super(metadataWriter);
  }

  public override async handle(input: { response: HttpResponse; result: ResponseDescription }): Promise<void> {
    // Error handlers can generate a body even when the request was HEAD.
    // Bun's Node HTTP writer streams it, corrupting the proxy's next HTTP frame.
    if (input.response.req.method === 'HEAD' && input.result.data) {
      input.result.data.destroy();
      await super.handle({ ...input, result: { ...input.result, data: undefined } });
      return;
    }
    // pump cannot observe a close that preceded pipe setup.
    const { response, result: { data } } = input;
    if (!data) return super.handle(input);
    if (response.req.aborted || response.destroyed || response.closed) {
      data.destroy();
      return;
    }
    const discard = (): void => { data.destroy(); };
    // Bun may signal only request abortion, even after pipe setup.
    const detach = (): void => { response.req.off?.('aborted', discard); };
    response.req.once?.('aborted', discard);
    data.once('close', detach);
    data.once('end', detach);
    response.once('close', discard);
    try {
      await super.handle(input);
    } catch (error: unknown) {
      // A failed metadata/header write leaves no pipe to close the body.
      // Storage holds the hierarchy read locks until that stream settles.
      discard();
      throw error;
    } finally {
      response.off('close', discard);
      if (response.destroyed || response.closed) discard();
    }
  }
}
