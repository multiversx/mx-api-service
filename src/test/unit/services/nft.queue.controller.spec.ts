import { NftQueueController } from "src/queue.worker/nft.worker/queue/nft.queue.controller";
import { ProcessNftSettings } from "src/endpoints/process-nfts/entities/process.nft.settings";

describe('NftQueueController', () => {
  const identifier = 'CITEM-bdf5f1-1498ff';
  const message = { properties: { headers: {} } };

  let controller: NftQueueController;
  let nftService: any;
  let channel: any;
  let context: any;

  beforeEach(() => {
    nftService = {
      getSingleNft: jest.fn().mockResolvedValue(undefined),
      isNftRemoved: jest.fn(),
    };
    channel = { ack: jest.fn(), reject: jest.fn() };
    context = { getChannelRef: () => channel, getMessage: () => message };

    controller = Object.assign(Object.create(NftQueueController.prototype), {
      nftService,
      logger: { log: jest.fn(), error: jest.fn() },
      RETRY_LIMIT: 3,
    });
  });

  it('should acknowledge the message when the nft was burned or wiped', async () => {
    nftService.isNftRemoved.mockResolvedValue(true);

    await controller.onNftCreated({ identifier, settings: new ProcessNftSettings({ uploadAsset: true }) }, context);

    expect(nftService.isNftRemoved).toHaveBeenCalledWith(identifier);
    expect(channel.ack).toHaveBeenCalledWith(message);
    expect(channel.reject).not.toHaveBeenCalled();
  });

  it('should reject the message when the nft is missing but not burned or wiped', async () => {
    nftService.isNftRemoved.mockResolvedValue(false);

    await controller.onNftCreated({ identifier, settings: new ProcessNftSettings({ uploadAsset: true }) }, context);

    expect(channel.reject).toHaveBeenCalledWith(message, false);
    expect(channel.ack).not.toHaveBeenCalled();
  });

  it('should reject the message when the removal check fails', async () => {
    nftService.isNftRemoved.mockRejectedValue(new Error('elastic unavailable'));

    await controller.onNftCreated({ identifier, settings: new ProcessNftSettings({ uploadAsset: true }) }, context);

    expect(channel.reject).toHaveBeenCalledWith(message, false);
    expect(channel.ack).not.toHaveBeenCalled();
  });
});
