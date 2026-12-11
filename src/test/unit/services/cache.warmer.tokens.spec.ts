import { Locker, LockResult } from "@multiversx/sdk-nestjs-common";
import { CacheWarmerService } from "src/crons/cache.warmer/cache.warmer.service";
import { CacheInfo } from "src/utils/cache.info";

describe('CacheWarmerService all tokens invalidations', () => {
  const tokens = [{ identifier: 'MEX-455c57' }];

  let warmer: CacheWarmerService;
  let tokenService: any;
  let cachingService: any;

  beforeEach(() => {
    jest.spyOn(Locker, 'lock').mockImplementation(async (_key: string, func: () => Promise<void>) => {
      await func();
      return LockResult.SUCCESS;
    });

    tokenService = { getAllTokensRaw: jest.fn().mockResolvedValue(tokens) };
    cachingService = { get: jest.fn(), set: jest.fn() };

    warmer = Object.assign(Object.create(CacheWarmerService.prototype), {
      tokenService,
      cachingService,
      clientProxy: { emit: jest.fn() },
    });
  });

  it('should allow partial results when the tokens are not cached', async () => {
    cachingService.get.mockResolvedValue(undefined);

    await warmer.handleEsdtTokenInvalidations();

    expect(tokenService.getAllTokensRaw).toHaveBeenCalledWith(true);
    expect(cachingService.set).toHaveBeenCalledWith(CacheInfo.AllEsdtTokens.key, tokens, CacheInfo.AllEsdtTokens.ttl);
  });

  it('should require complete results when the tokens are cached', async () => {
    cachingService.get.mockResolvedValue(tokens);

    await warmer.handleEsdtTokenInvalidations();

    expect(tokenService.getAllTokensRaw).toHaveBeenCalledWith(false);
    expect(cachingService.set).toHaveBeenCalledWith(CacheInfo.AllEsdtTokens.key, tokens, CacheInfo.AllEsdtTokens.ttl);
  });

  it('should keep the cached tokens when complete results cannot be fetched', async () => {
    cachingService.get.mockResolvedValue(tokens);
    tokenService.getAllTokensRaw.mockRejectedValue(new Error('shard failure'));

    await expect(warmer.handleEsdtTokenInvalidations()).rejects.toThrow('shard failure');

    expect(cachingService.set).not.toHaveBeenCalled();
  });
});
