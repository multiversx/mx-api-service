import { HttpStatus, Injectable } from "@nestjs/common";
import { BinaryUtils } from "@multiversx/sdk-nestjs-common";
import { ElasticQuery, QueryOperator, QueryType, QueryConditionOptions, ElasticSortOrder, ElasticSortProperty, RangeGreaterThanOrEqual, MatchQuery } from "@multiversx/sdk-nestjs-elastic";
import { IndexerInterface } from "../indexer.interface";
import { ApiConfigService } from "src/common/api-config/api.config.service";
import { CollectionFilter } from "src/endpoints/collections/entities/collection.filter";
import { QueryPagination } from "src/common/entities/query.pagination";
import { EsdtType } from "src/endpoints/esdt/entities/esdt.type";
import { BlockFilter } from "src/endpoints/blocks/entities/block.filter";
import { NftFilter } from "src/endpoints/nfts/entities/nft.filter";
import { TransactionFilter } from "src/endpoints/transactions/entities/transaction.filter";
import { SortOrder } from "src/common/entities/sort.order";
import { TokenWithRolesFilter } from "src/endpoints/tokens/entities/token.with.roles.filter";
import { RoundFilter } from "src/endpoints/rounds/entities/round.filter";
import { SmartContractResultFilter } from "src/endpoints/sc-results/entities/smart.contract.result.filter";
import { TokenFilter } from "src/endpoints/tokens/entities/token.filter";
import { Block } from "../entities/block";
import { Tag } from "../entities/tag";
import { ElasticIndexerHelper } from "./elastic.indexer.helper";
import { AccountType, TokenType, StatsCounts } from "../entities";
import { SortCollections } from "src/endpoints/collections/entities/sort.collections";
import { AccountQueryOptions } from "src/endpoints/accounts/entities/account.query.options";
import { AccountSort } from "src/endpoints/accounts/entities/account.sort";
import { MiniBlockFilter } from "src/endpoints/miniblocks/entities/mini.block.filter";
import { AccountHistoryFilter } from "src/endpoints/accounts/entities/account.history.filter";
import { AccountAssets } from "src/common/assets/entities/account.assets";
import { NotWritableError } from "../entities/not.writable.error";
import { ApplicationFilter } from "src/endpoints/applications/entities/application.filter";
import { NftType } from "../entities/nft.type";
import { EventsFilter } from "src/endpoints/events/entities/events.filter";
import { Events } from "../entities/events";
import { EsCircuitBreakerProxy } from "./circuit-breaker/circuit.breaker.proxy.service";
import { TimeUtils } from "src/utils/time.utils";

@Injectable()
export class ElasticIndexerService implements IndexerInterface {
  private nonFungibleEsdtTypes: NftType[] = [NftType.NonFungibleESDT, NftType.NonFungibleESDTv2, NftType.DynamicNonFungibleESDT];
  private semiFungibleEsdtTypes: NftType[] = [NftType.SemiFungibleESDT, NftType.DynamicSemiFungibleESDT];
  private metaEsdtTypes: NftType[] = [NftType.MetaESDT, NftType.DynamicMetaESDT];

  constructor(
    private readonly apiConfigService: ApiConfigService,
    private readonly elasticService: EsCircuitBreakerProxy,
    private readonly indexerHelper: ElasticIndexerHelper,
  ) { }

  async getAccountsCount(filter: AccountQueryOptions): Promise<number> {
    const query = this.indexerHelper.buildAccountFilterQuery(filter);

    return await this.elasticService.getCount('accounts', query);
  }

  async getScResultsCount(filter: SmartContractResultFilter): Promise<number> {
    const query = this.indexerHelper.buildResultsFilterQuery(filter);

    return await this.elasticService.getCount('operations', query);
  }

  async getAccountDeploysCount(address: string): Promise<number> {
    const elasticQuery: ElasticQuery = ElasticQuery.create()
      .withCondition(QueryConditionOptions.must, [QueryType.Match("deployer", address)]);

    return await this.elasticService.getCount('scdeploys', elasticQuery);
  }

  // The stats page needs four counts at once. They live in three different indices, so they go out
  // as a single _msearch instead of four separate round trips.
  async getStatsCounts(): Promise<StatsCounts> {
    const requests: { index: string, query: ElasticQuery }[] = [
      { index: 'blocks', query: ElasticQuery.create().withCondition(QueryConditionOptions.must, await this.indexerHelper.buildElasticBlocksFilter(new BlockFilter())) },
      { index: 'accounts', query: this.indexerHelper.buildAccountFilterQuery(new AccountQueryOptions()) },
      { index: 'operations', query: this.indexerHelper.buildTransactionFilterQuery(new TransactionFilter()) },
      { index: 'operations', query: this.indexerHelper.buildResultsFilterQuery(new SmartContractResultFilter()) },
    ];

    const body = requests
      .map(request => `${JSON.stringify({ index: request.index })}\n${JSON.stringify({ query: request.query.toJson().query, size: 0, track_total_hits: true })}\n`)
      .join('');

    // without this the sub-searches are run with a lower concurrency than four parallel requests would get
    const result = await this.elasticService.postNdjson(`${this.apiConfigService.getElasticUrl()}/_msearch?max_concurrent_searches=${requests.length}`, body);

    const counts = requests.map((request, index) => {
      const response = result?.data?.responses?.[index];
      if (!response || response.error) {
        throw new Error(`Could not read the '${request.index}' count from the stats _msearch response: ${JSON.stringify(response?.error)}`);
      }

      return response.hits.total.value;
    });

    return new StatsCounts({
      blocks: counts[0],
      accounts: counts[1],
      transactions: counts[2],
      scResults: counts[3],
    });
  }

  async getBlocksCount(filter: BlockFilter): Promise<number> {
    const elasticQuery: ElasticQuery = ElasticQuery.create()
      .withCondition(QueryConditionOptions.must, await this.indexerHelper.buildElasticBlocksFilter(filter));

    return await this.elasticService.getCount('blocks', elasticQuery);
  }

  async getBlocks(filter: BlockFilter, queryPagination: QueryPagination): Promise<Block[]> {
    const order = filter.order === SortOrder.asc ? ElasticSortOrder.ascending : ElasticSortOrder.descending;

    let elasticQuery = ElasticQuery.create()
      .withPagination({ from: queryPagination.from, size: queryPagination.size })
      .withCondition(QueryConditionOptions.must, await this.indexerHelper.buildElasticBlocksFilter(filter));

    elasticQuery = elasticQuery.withSort([
      { name: "timestamp", order: order },
      { name: "timestampMs", order: order, missing: 0 },
      { name: "shardId", order: ElasticSortOrder.ascending },
    ]);

    const result = await this.elasticService.getList('blocks', 'hash', elasticQuery, queryPagination.searchAfter);
    return result;
  }

  async getNftCollectionCount(filter: CollectionFilter): Promise<number> {
    const elasticQuery = this.indexerHelper.buildCollectionRolesFilter(filter);
    return await this.elasticService.getCount('tokens', elasticQuery);
  }

  async getNftCountForAddress(address: string, filter: NftFilter): Promise<number> {
    const elasticQuery = this.indexerHelper.buildElasticNftFilter(filter, undefined, address);
    return await this.elasticService.getCount('accountsesdt', elasticQuery);
  }

  async getCollectionCountForAddress(address: string, filter: CollectionFilter): Promise<number> {
    const elasticQuery = this.indexerHelper.buildCollectionRolesFilter(filter, address);
    return await this.elasticService.getCount('tokens', elasticQuery);
  }

  async getNftCount(filter: NftFilter): Promise<number> {
    const elasticQuery = this.indexerHelper.buildElasticNftFilter(filter);
    return await this.elasticService.getCount('tokens', elasticQuery);
  }

  async getNftOwnersCount(identifier: string): Promise<number> {
    const elasticQuery = ElasticQuery.create()
      .withCondition(QueryConditionOptions.mustNot, [QueryType.Match('address', 'pending')])
      .withCondition(QueryConditionOptions.must, [QueryType.Match('identifier', identifier, QueryOperator.AND)]);

    return await this.elasticService.getCount('accountsesdt', elasticQuery);
  }

  async getTransfersCount(filter: TransactionFilter): Promise<number> {
    const elasticQuery = this.indexerHelper.buildTransferFilterQuery(filter);

    return await this.elasticService.getCount('operations', elasticQuery);
  }

  async getTokenCountForAddress(address: string, filter: TokenFilter): Promise<number> {
    let query = ElasticQuery.create()
      .withMustCondition(QueryType.Match('address', address));

    query = this.buildTokenFilter(query, filter);

    return await this.elasticService.getCount('accountsesdt', query);
  }

  async getTokensForAddress(address: string, queryPagination: QueryPagination, filter: TokenFilter): Promise<any[]> {
    let query = ElasticQuery.create()
      .withMustCondition(QueryType.Match('address', address))
      .withPagination({ from: queryPagination.from, size: queryPagination.size })
      .withSort([
        { name: 'timestamp', order: ElasticSortOrder.descending },
        { name: 'timestampMs', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'token', order: ElasticSortOrder.descending },
        { name: 'tokenNonce', order: ElasticSortOrder.ascending, missing: 0 },
        { name: 'address', order: ElasticSortOrder.descending },
      ]);

    query = this.buildTokenFilter(query, filter);

    return await this.elasticService.getList('accountsesdt', 'token', query, queryPagination.searchAfter);
  }

  async getTokenAccountsCount(identifier: string, accountType?: AccountType): Promise<number | undefined> {
    let elasticQuery: ElasticQuery = ElasticQuery.create()
      .withCondition(QueryConditionOptions.must, [QueryType.Match("token", identifier, QueryOperator.AND)]);

    if (accountType) {
      elasticQuery = this.indexerHelper.buildAccountTypeFilter(elasticQuery, accountType);
    }

    const count = await this.elasticService.getCount("accountsesdt", elasticQuery);
    return count;
  }

  async getTokenAccounts(pagination: QueryPagination, identifier: string, accountType?: AccountType): Promise<any[]> {
    let elasticQuery: ElasticQuery = ElasticQuery.create()
      .withPagination({ from: pagination.from, size: pagination.size })
      .withSort([
        { name: "balanceNum", order: ElasticSortOrder.descending },
        { name: 'timestamp', order: ElasticSortOrder.descending },
        { name: 'timestampMs', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'token', order: ElasticSortOrder.descending },
        { name: 'tokenNonce', order: ElasticSortOrder.ascending, missing: 0 },
        { name: 'address', order: ElasticSortOrder.descending },
      ])
      .withCondition(QueryConditionOptions.must, [QueryType.Match("token", identifier, QueryOperator.AND)])
      .withCondition(QueryConditionOptions.mustNot, [QueryType.Match('address', 'pending')]);

    if (accountType) {
      elasticQuery = this.indexerHelper.buildAccountTypeFilter(elasticQuery, accountType);
    }

    return await this.elasticService.getList("accountsesdt", identifier, elasticQuery, pagination.searchAfter);
  }

  async getTokensWithRolesForAddressCount(address: string, filter: TokenWithRolesFilter): Promise<number> {
    const elasticQuery = this.indexerHelper.buildTokensWithRolesForAddressQuery(address, filter);
    return await this.elasticService.getCount('tokens', elasticQuery);
  }

  async getNftTagCount(search?: string): Promise<number> {
    const query = ElasticQuery.create()
      .withSearchWildcardCondition(search, ['tag']);

    return await this.elasticService.getCount('tags', query);
  }

  async getRoundCount(filter: RoundFilter): Promise<number> {
    const elasticQuery: ElasticQuery = ElasticQuery.create()
      .withCondition(QueryConditionOptions.must, await this.indexerHelper.buildElasticRoundsFilter(filter));

    return await this.elasticService.getCount('rounds', elasticQuery);
  }

  async getAccountScResultsCount(address: string): Promise<number> {
    const query = this.indexerHelper.buildSmartContractResultFilterQuery(address);

    return await this.elasticService.getCount('operations', query);
  }

  async getTransactionCountForAddress(address: string): Promise<number> {
    const queries = [
      QueryType.Match('sender', address),
      QueryType.Match('receiver', address),
    ];
    const elasticQuery: ElasticQuery = ElasticQuery.create()
      .withMustMatchCondition('type', 'normal')
      .withCondition(QueryConditionOptions.should, queries);

    return await this.elasticService.getCount('operations', elasticQuery);
  }

  async getTransactionCount(filter: TransactionFilter, address?: string): Promise<number> {
    const elasticQuery = this.indexerHelper.buildTransactionFilterQuery(filter, address);
    return await this.elasticService.getCount('operations', elasticQuery);
  }

  async getRound(shard: number, round: number): Promise<any> {
    return await this.elasticService.getItem('rounds', 'round', `${shard}_${round}`);
  }

  async getToken(identifier: string): Promise<any> {
    return await this.elasticService.getItem('tokens', 'identifier', identifier);
  }

  async getCollection(identifier: string): Promise<any> {
    return await this.elasticService.getItem('tokens', '_id', identifier);
  }

  async getVersion(): Promise<string | undefined> {
    const query = ElasticQuery.create()
      .withMustMatchCondition('key', 'indexer-version');

    const result = await this.elasticService.getList('values', '_search', query);

    if (result && result.length > 0) {
      return result[0].value;
    } else {
      return undefined;
    }
  }

  async getTransaction(txHash: string): Promise<any> {
    const transaction = await this.elasticService.getItem('operations', 'txHash', txHash);

    this.processTransaction(transaction);

    return transaction;
  }

  async getScDeploy(address: string): Promise<any> {
    return await this.elasticService.getItem('scdeploys', '_id', address);
  }

  async getScResult(scHash: string): Promise<any> {
    const result = await this.elasticService.getItem('operations', 'hash', scHash);
    if (result?.type !== 'unsigned') {
      return undefined;
    }

    this.processTransaction(result);
    this.bulkProcessScResults([result]);

    return result;
  }

  async getBlock(hash: string): Promise<Block> {
    return await this.elasticService.getItem('blocks', 'hash', hash);
  }

  async getExecutionResults(hash: string): Promise<Block> {
    return await this.elasticService.getItem('executionresults', 'hash', hash);
  }

  async getExecutionResultsForHashes(hashes: string[]): Promise<Block[]> {
    if (!hashes || hashes.length === 0) {
      return [];
    }

    const elasticQuery = ElasticQuery.create()
      .withPagination({ from: 0, size: hashes.length + 1 })
      .withShouldCondition(hashes.map(h => QueryType.Match('_id', h)));

    return await this.elasticService.getList('executionresults', 'hash', elasticQuery);
  }

  async getBlockByMiniBlockHash(miniBlockHash: string): Promise<Block | undefined> {
    const elasticQuery = ElasticQuery.create()
      .withCondition(QueryConditionOptions.must, [QueryType.Match('miniBlocksHashes', miniBlockHash)])
      .withSort([
        { name: 'timestamp', order: ElasticSortOrder.descending },
        { name: 'timestampMs', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'shardId', order: ElasticSortOrder.descending },
      ]);

    const result = await this.elasticService.getList('blocks', '_search', elasticQuery);
    return result.length > 0 ? result[0] : undefined;
  }

  async getBlocksByMiniBlockHashes(miniBlockHashes: string[]): Promise<Block[]> {
    return await this.getExecutionOrderSourcesByMiniBlockHashes('blocks', miniBlockHashes);
  }

  async getExecutionResultsByMiniBlockHashes(miniBlockHashes: string[]): Promise<Block[]> {
    return await this.getExecutionOrderSourcesByMiniBlockHashes('executionresults', miniBlockHashes);
  }

  private async getExecutionOrderSourcesByMiniBlockHashes(index: string, miniBlockHashes: string[]): Promise<Block[]> {
    if (miniBlockHashes.length === 0) {
      return [];
    }

    const elasticQuery = ElasticQuery.create()
      .withPagination({ from: 0, size: 1000 })
      .withFields(['shardId', 'timestamp', 'timestampMs', 'miniBlocksDetails'])
      .withShouldCondition(miniBlockHashes.map(hash => QueryType.Match('miniBlocksHashes', hash)));

    return await this.elasticService.getList(index, 'hash', elasticQuery);
  }

  async getMiniBlock(miniBlockHash: string): Promise<any> {
    return await this.elasticService.getItem('miniblocks', 'miniBlockHash', miniBlockHash);
  }

  async getTag(tag: string): Promise<Tag> {
    return await this.elasticService.getItem('tags', 'tag', BinaryUtils.base64Encode(tag));
  }

  async getTransfers(filter: TransactionFilter, pagination: QueryPagination): Promise<any[]> {
    const sortOrder: ElasticSortOrder = !filter.order || filter.order === SortOrder.desc ? ElasticSortOrder.descending : ElasticSortOrder.ascending;

    const timestamp: ElasticSortProperty = { name: 'timestamp', order: sortOrder };
    const timestampMs: ElasticSortProperty = { name: 'timestampMs', order: sortOrder, missing: 0 };
    const nonce: ElasticSortProperty = { name: 'nonce', order: sortOrder };
    const uuid: ElasticSortProperty = { name: 'uuid.keyword', order: sortOrder };

    const elasticQuery = this.indexerHelper.buildTransferFilterQuery(filter)
      .withPagination({ from: pagination.from, size: pagination.size })
      .withSort([timestamp, timestampMs, nonce, uuid]);

    const elasticOperations = await this.elasticService.getList('operations', 'txHash', elasticQuery, pagination.searchAfter);

    this.bulkProcessTransactions(elasticOperations);

    return elasticOperations;
  }

  async getTokensWithRolesForAddress(address: string, filter: TokenWithRolesFilter, pagination: QueryPagination): Promise<any[]> {
    const elasticQuery = this.indexerHelper.buildTokensWithRolesForAddressQuery(address, filter, pagination);
    const tokenList = await this.elasticService.getList('tokens', 'identifier', elasticQuery);
    return tokenList;
  }

  async getRounds(filter: RoundFilter): Promise<any[]> {
    const { from, size } = filter;
    const { searchAfter } = filter;

    const elasticQuery = ElasticQuery.create()
      .withPagination({ from, size })
      .withSort([
        { name: 'timestamp', order: ElasticSortOrder.descending },
        { name: 'timestampMs', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'shardId', order: ElasticSortOrder.descending },
      ])
      .withCondition(filter.condition ?? QueryConditionOptions.must, await this.indexerHelper.buildElasticRoundsFilter(filter));

    return await this.elasticService.getList('rounds', 'round', elasticQuery, searchAfter);
  }

  async getNftCollections(pagination: QueryPagination, filter: CollectionFilter, address?: string): Promise<any[]> {
    let elasticQuery = this.indexerHelper.buildCollectionRolesFilter(filter, address)
      .withPagination({ from: pagination.from, size: pagination.size });

    const sort = filter.sort ?? SortCollections.timestamp;
    const order = filter.order === SortOrder.asc ? ElasticSortOrder.ascending : ElasticSortOrder.descending;

    if (sort === SortCollections.verifiedAndHolderCount) {
      elasticQuery = elasticQuery.withSort([
        { name: 'api_isVerified', order, missing: 0 },
        { name: 'api_holderCount', order, missing: 0 },
        { name: 'token', order },
        { name: 'nonce', order, missing: 0 },
        { name: 'timestamp', order },
        { name: 'timestampMs', order, missing: 0 },
      ]);
    } else {
      elasticQuery = elasticQuery.withSort([
        { name: 'timestamp', order },
        { name: 'timestampMs', order, missing: 0 },
        { name: 'token', order },
        { name: 'nonce', order, missing: 0 },
      ]);
    }

    return await this.elasticService.getList('tokens', 'identifier', elasticQuery, pagination.searchAfter);
  }

  async getNftCollectionsByIds(identifiers: string[]): Promise<any[]> {
    const elasticQuery = ElasticQuery.create()
      .withPagination({ from: 0, size: identifiers.length + 1 })
      .withMustNotExistCondition('identifier')
      .withMustMultiShouldCondition(identifiers, identifier => QueryType.Match('token', identifier, QueryOperator.AND));

    return await this.elasticService.getList('tokens', 'identifier', elasticQuery);
  }

  async getSmartContractResults(transactionHashes: string[]): Promise<any[]> {
    const elasticQuery = ElasticQuery.create()
      .withMustMatchCondition('type', 'unsigned')
      .withPagination({ from: 0, size: transactionHashes.length + 1 })
      .withSort([
        { name: 'timestamp', order: ElasticSortOrder.ascending },
        { name: 'timestampMs', order: ElasticSortOrder.ascending, missing: 0 },
        { name: 'nonce', order: ElasticSortOrder.ascending },
        { name: 'uuid.keyword', order: ElasticSortOrder.ascending },
      ])
      .withMustMultiShouldCondition(transactionHashes, hash => QueryType.Match('originalTxHash', hash));

    const results = await this.elasticService.getList('operations', 'scHash', elasticQuery);

    this.bulkProcessScResults(results);

    return results;
  }

  async getAccountsForAddresses(addresses: string[]): Promise<any[]> {
    const elasticQuery: ElasticQuery = ElasticQuery.create()
      .withPagination({ from: 0, size: addresses.length + 1 })
      .withMustMultiShouldCondition(addresses, address => QueryType.Match('address', address));

    return await this.elasticService.getList('accounts', 'address', elasticQuery);
  }

  async getAccountEsdtByAddressesAndIdentifier(identifier: string, addresses: string[]): Promise<any[]> {
    const queries = [];

    for (const address of addresses) {
      queries.push(QueryType.Match('address', address));
    }

    const elasticQuery = ElasticQuery.create()
      .withPagination({ from: 0, size: addresses.length })
      .withCondition(QueryConditionOptions.mustNot, [QueryType.Match("address", "pending")])
      .withCondition(QueryConditionOptions.must, [QueryType.Match('token', identifier, QueryOperator.AND)])
      .withRangeFilter("balanceNum", new RangeGreaterThanOrEqual(0))
      .withCondition(QueryConditionOptions.should, queries);

    return await this.elasticService.getList('accountsesdt', 'identifier', elasticQuery);
  }

  async getNftTags(pagination: QueryPagination, search?: string): Promise<any[]> {
    const elasticQuery = ElasticQuery.create()
      .withPagination({ from: pagination.from, size: pagination.size })
      .withSearchWildcardCondition(search, ['tag'])
      .withSort([{ name: 'count', order: ElasticSortOrder.descending }]);

    return await this.elasticService.getList('tags', 'tag', elasticQuery);
  }

  async getScResults(pagination: QueryPagination, filter: SmartContractResultFilter): Promise<any[]> {
    const elasticQuery: ElasticQuery = this.indexerHelper.buildResultsFilterQuery(filter)
      .withPagination({ from: pagination.from, size: pagination.size })
      .withSort([
        { name: 'timestamp', order: ElasticSortOrder.descending },
        { name: 'timestampMs', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'nonce', order: ElasticSortOrder.descending },
        { name: 'uuid.keyword', order: ElasticSortOrder.descending },
      ]);

    const results = await this.elasticService.getList('operations', 'hash', elasticQuery, pagination.searchAfter);

    this.bulkProcessTransactions(results);
    this.bulkProcessScResults(results);

    return results;
  }

  async getMiniBlocks(pagination: QueryPagination, filter: MiniBlockFilter): Promise<any[]> {
    let query = ElasticQuery.create()
      .withPagination({ from: pagination.from, size: pagination.size })
      .withSort([
        { name: 'timestamp', order: ElasticSortOrder.descending },
        { name: 'timestampMs', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'senderShard', order: ElasticSortOrder.descending },
        { name: 'receiverShard', order: ElasticSortOrder.descending },
      ]);

    if (filter.hashes) {
      query = query.withShouldCondition(filter.hashes.map(hash => QueryType.Match('_id', hash)));
    }

    if (filter.type) {
      query = query.withCondition(QueryConditionOptions.must, [QueryType.Match("type", filter.type)]);
    }

    return await this.elasticService.getList('miniblocks', 'miniBlockHash', query, pagination.searchAfter);
  }

  async getAccountScResults(address: string, pagination: QueryPagination): Promise<any[]> {
    const elasticQuery: ElasticQuery = this.indexerHelper.buildSmartContractResultFilterQuery(address)
      .withPagination({ from: pagination.from, size: pagination.size })
      .withSort([
        { name: 'timestamp', order: ElasticSortOrder.descending },
        { name: 'timestampMs', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'nonce', order: ElasticSortOrder.descending },
        { name: 'uuid.keyword', order: ElasticSortOrder.descending },
      ]);

    const results = await this.elasticService.getList('operations', 'hash', elasticQuery, pagination.searchAfter);

    this.bulkProcessScResults(results);

    return results;
  }

  async getAccounts(queryPagination: QueryPagination, filter: AccountQueryOptions, fields?: string[]): Promise<any[]> {
    let elasticQuery = this.indexerHelper.buildAccountFilterQuery(filter);
    const sortOrder: ElasticSortOrder = !filter.order || filter.order === SortOrder.desc ? ElasticSortOrder.descending : ElasticSortOrder.ascending;
    const sort: AccountSort = filter.sort ?? AccountSort.balance;

    switch (sort) {
      case AccountSort.balance:
        elasticQuery = elasticQuery.withSort([
          { name: 'balanceNum', order: sortOrder },
          { name: 'address', order: sortOrder },
          { name: 'timestamp', order: sortOrder },
          { name: 'timestampMs', order: sortOrder, missing: 0 },
        ]);
        break;
      case AccountSort.transfersLast24h:
        if (this.apiConfigService.getAccountExtraDetailsTransfersLast24hUrl()) {
          elasticQuery = elasticQuery.withSort([
            { name: 'api_transfersLast24h', order: sortOrder },
            { name: 'address', order: sortOrder },
          ]);
        } else {
          elasticQuery = elasticQuery
            .withSort([
              { name: 'timestamp', order: sortOrder },
              { name: 'timestampMs', order: sortOrder, missing: 0 },
              { name: 'address', order: sortOrder },
            ])
            .withMustExistCondition('currentOwner');
        }
        break;
      default:
        // case timestamp
        elasticQuery = elasticQuery.withSort([
          { name: 'timestamp', order: sortOrder },
          { name: 'timestampMs', order: sortOrder, missing: 0 },
          { name: 'address', order: sortOrder },
        ]);
        break;
    }

    elasticQuery = elasticQuery.withPagination({ from: queryPagination.from, size: queryPagination.size });

    if (fields && fields.length > 0) {
      elasticQuery = elasticQuery.withFields(fields);
    }

    return await this.elasticService.getList('accounts', 'address', elasticQuery, queryPagination.searchAfter);
  }

  async getAccount(address: string): Promise<any> {
    return await this.elasticService.getItem(
      'accounts',
      'address',
      address
    );
  }

  async getAccountDeploys(pagination: QueryPagination, address: string): Promise<any[]> {
    const elasticQuery: ElasticQuery = ElasticQuery.create()
      .withPagination({ from: pagination.from, size: pagination.size })
      .withCondition(QueryConditionOptions.must, [QueryType.Match("deployer", address)])
      .withSort([
        { name: 'timestamp', order: ElasticSortOrder.descending },
        { name: 'timestampMs', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'deployTxHash', order: ElasticSortOrder.descending },
      ]);

    return await this.elasticService.getList('scdeploys', "contract", elasticQuery, pagination.searchAfter);
  }

  async getAccountContracts(pagination: QueryPagination, address: string): Promise<any[]> {
    const elasticQuery: ElasticQuery = ElasticQuery.create()
      .withPagination({ from: pagination.from, size: pagination.size })
      .withCondition(QueryConditionOptions.must, [QueryType.Match("currentOwner", address)])
      .withSort([
        { name: 'timestamp', order: ElasticSortOrder.descending },
        { name: 'timestampMs', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'deployTxHash', order: ElasticSortOrder.descending },
      ]);


    return await this.elasticService.getList('scdeploys', "contract", elasticQuery, pagination.searchAfter);
  }

  async getAccountContractsCount(address: string): Promise<number> {
    const elasticQuery: ElasticQuery = ElasticQuery.create()
      .withCondition(QueryConditionOptions.must, [QueryType.Match("currentOwner", address)]);

    return await this.elasticService.getCount('scdeploys', elasticQuery);
  }

  async getProviderDelegators(address: string, pagination: QueryPagination): Promise<any[]> {
    const elasticQuery: ElasticQuery = ElasticQuery.create()
      .withPagination({ from: pagination.from, size: pagination.size })
      .withCondition(QueryConditionOptions.must, [QueryType.Match("contract", address)])
      .withSort([
        { name: 'activeStake', order: ElasticSortOrder.descending },
        { name: 'timestamp', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'timestampMs', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'address', order: ElasticSortOrder.descending },
      ]);

    return await this.elasticService.getList("delegators", "contract", elasticQuery, pagination.searchAfter);
  }

  async getProviderDelegatorsCount(address: string): Promise<number> {
    const elasticQuery: ElasticQuery = ElasticQuery.create()
      .withCondition(QueryConditionOptions.must, [QueryType.Match("contract", address)]);

    return await this.elasticService.getCount('delegators', elasticQuery);
  }
  async getAccountHistory(address: string, pagination: QueryPagination, filter?: AccountHistoryFilter): Promise<any[]> {
    const elasticQuery: ElasticQuery = this.indexerHelper.buildAccountHistoryFilterQuery(address, undefined, filter)
      .withPagination({ from: pagination.from, size: pagination.size })
      .withSort([
        { name: 'timestamp', order: ElasticSortOrder.descending },
        { name: 'timestampMs', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'address', order: ElasticSortOrder.descending },
      ]);

    return await this.elasticService.getList('accountshistory', 'address', elasticQuery, pagination.searchAfter);
  }

  async getAccountTokenHistory(address: string, tokenIdentifier: string, pagination: QueryPagination, filter: AccountHistoryFilter): Promise<any[]> {
    const elasticQuery: ElasticQuery = this.indexerHelper.buildAccountHistoryFilterQuery(address, tokenIdentifier, filter)
      .withPagination({ from: pagination.from, size: pagination.size })
      .withSort([
        { name: 'timestamp', order: ElasticSortOrder.descending },
        { name: 'timestampMs', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'address', order: ElasticSortOrder.descending },
        { name: 'token', order: ElasticSortOrder.descending }
      ]);

    return await this.elasticService.getList('accountsesdthistory', 'address', elasticQuery, pagination.searchAfter);
  }

  async getAccountHistoryCount(address: string, filter?: AccountHistoryFilter): Promise<number> {
    const elasticQuery: ElasticQuery = this.indexerHelper.buildAccountHistoryFilterQuery(address, undefined, filter);

    return await this.elasticService.getCount('accountshistory', elasticQuery);
  }

  async getAccountTokenHistoryCount(address: string, tokenIdentifier: string, filter?: AccountHistoryFilter): Promise<number> {
    const elasticQuery: ElasticQuery = this.indexerHelper.buildAccountHistoryFilterQuery(address, tokenIdentifier, filter);

    return await this.elasticService.getCount('accountsesdthistory', elasticQuery);
  }

  async getAccountEsdtHistory(address: string, pagination: QueryPagination, filter: AccountHistoryFilter): Promise<any[]> {
    const elasticQuery: ElasticQuery = this.indexerHelper.buildAccountHistoryFilterQuery(address, undefined, filter)
      .withPagination({ from: pagination.from, size: pagination.size })
      .withSort([
        { name: 'timestamp', order: ElasticSortOrder.descending },
        { name: 'timestampMs', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'address', order: ElasticSortOrder.descending },
        { name: 'token', order: ElasticSortOrder.descending }
      ]);

    return await this.elasticService.getList('accountsesdthistory', 'address', elasticQuery, pagination.searchAfter);
  }

  async getAccountEsdtHistoryCount(address: string, filter?: AccountHistoryFilter): Promise<number> {
    const elasticQuery: ElasticQuery = this.indexerHelper.buildAccountHistoryFilterQuery(address, undefined, filter);

    return await this.elasticService.getCount('accountsesdthistory', elasticQuery);
  }

  async getTransactions(filter: TransactionFilter, pagination: QueryPagination, address?: string): Promise<any[]> {
    const sortOrder: ElasticSortOrder = !filter.order || filter.order === SortOrder.desc ? ElasticSortOrder.descending : ElasticSortOrder.ascending;

    const timestamp: ElasticSortProperty = { name: 'timestamp', order: sortOrder };
    const timestampMs: ElasticSortProperty = { name: 'timestampMs', order: sortOrder, missing: 0 };
    const nonce: ElasticSortProperty = { name: 'nonce', order: sortOrder };
    const uuid: ElasticSortProperty = { name: 'uuid.keyword', order: sortOrder };

    const elasticQuery = this.indexerHelper.buildTransactionFilterQuery(filter, address)
      .withPagination({ from: pagination.from, size: pagination.size })
      .withSort([timestamp, timestampMs, nonce, uuid]);

    const transactions = await this.elasticService.getList('operations', 'txHash', elasticQuery, pagination.searchAfter);

    this.bulkProcessTransactions(transactions);

    return transactions;
  }

  private processTransaction(transaction: any) {
    if (transaction && !transaction.function) {
      transaction.function = transaction.operation;
    }
  }

  private bulkProcessScResults(scResults: any[]) {
    for (const scResult of scResults) {
      if (scResult && !scResult.timestampMs && scResult.timestamp) {
        scResult.timestampMs = scResult.timestamp * 1000;
      }
    }
  }

  private bulkProcessTransactions(transactions: any[]) {
    if (!transactions || transactions.length === 0) {
      return;
    }

    for (let i = 0; i < transactions.length; i++) {
      const transaction = transactions[i];
      if (transaction && !transaction.function) {
        transaction.function = transaction.operation;
      }
    }
  }

  private buildTokenFilter(query: ElasticQuery, filter: TokenFilter): ElasticQuery {
    if (filter.includeMetaESDT === true) {
      query = query.withMustMultiShouldCondition([TokenType.FungibleESDT, TokenType.MetaESDT, TokenType.DynamicMetaESDT], type => QueryType.Match('type', type));
    } else {
      query = query.withMustNotCondition(QueryType.Exists('identifier'));
    }

    if (filter.type) {
      query = query.withMustMatchCondition('type', filter.type);
    }

    if (filter.identifier) {
      query = query.withMustCondition(QueryType.Match('token', filter.identifier));
    }

    if (filter.identifiers) {
      query = query.withShouldCondition(filter.identifiers.map(identifier => QueryType.Match('token', identifier)));
    }

    if (filter.name) {
      query = query.withMustCondition(QueryType.Nested('data.name', [new MatchQuery('data.name', filter.name)]));
    }

    if (filter.search) {
      query = query.withMustCondition(QueryType.Nested('data.name', [new MatchQuery('data.name', filter.name)]));
    }

    return query;
  }

  async getTransactionLogs(hashes: string[]): Promise<any[]> {
    const queries = [];
    for (const hash of hashes) {
      queries.push(QueryType.Match('txHash', hash));
    }

    const elasticQueryLogs = ElasticQuery.create()
      .withPagination({ from: 0, size: 10000 })
      .withSort([
        { name: 'timestamp', order: ElasticSortOrder.ascending },
        { name: 'timestampMs', order: ElasticSortOrder.ascending, missing: 0 },
        { name: 'order', order: ElasticSortOrder.ascending },
      ])
      .withCondition(QueryConditionOptions.should, queries);

    return await this.elasticService.getList('events', 'id', elasticQueryLogs);
  }

  async getTransactionScResults(txHash: string): Promise<any[]> {
    const originalTxHashQuery = QueryType.Match('originalTxHash', txHash);
    const timestamp: ElasticSortProperty = { name: 'timestamp', order: ElasticSortOrder.ascending };
    const timestampMs: ElasticSortProperty = { name: 'timestampMs', order: ElasticSortOrder.ascending, missing: 0 };
    const nonce: ElasticSortProperty = { name: 'nonce', order: ElasticSortOrder.ascending };
    const uuid: ElasticSortProperty = { name: 'uuid.keyword', order: ElasticSortOrder.ascending };

    const elasticQuerySc = ElasticQuery.create()
      .withMustMatchCondition('type', 'unsigned')
      .withPagination({ from: 0, size: 100 })
      .withSort([timestamp, timestampMs, nonce, uuid])
      .withCondition(QueryConditionOptions.must, [originalTxHashQuery]);

    const results = await this.elasticService.getList('operations', 'hash', elasticQuerySc);

    this.bulkProcessTransactions(results);
    this.bulkProcessScResults(results);

    return results;
  }

  async getScResultsForTransactions(elasticTransactions: any[]): Promise<any[]> {
    const hashes = elasticTransactions
      .filter(x => x.hasOperations === true || x.hasScResults === true)
      .map(x => x.txHash);

    if (hashes.length === 0) {
      return [];
    }

    const maxSize = Math.min(hashes.length * 100, 10000);

    const elasticQuery = ElasticQuery.create()
      .withMustMatchCondition('type', 'unsigned')
      .withPagination({ from: 0, size: maxSize })
      .withSort([
        { name: 'timestamp', order: ElasticSortOrder.ascending },
        { name: 'timestampMs', order: ElasticSortOrder.ascending, missing: 0 },
        { name: 'nonce', order: ElasticSortOrder.ascending },
        { name: 'uuid.keyword', order: ElasticSortOrder.ascending }
      ])
      .withMustMultiShouldCondition(hashes, hash => QueryType.Match('originalTxHash', hash));

    const results = await this.elasticService.getList('operations', 'scHash', elasticQuery);

    this.bulkProcessScResults(results);

    return results;
  }

  async getAccountEsdtByIdentifiers(identifiers: string[], pagination?: QueryPagination) {
    if (identifiers.length === 0) {
      return [];
    }

    let elasticQuery = ElasticQuery.create();

    if (pagination) {
      elasticQuery = elasticQuery.withPagination({ from: pagination.from, size: pagination.size });
    }

    elasticQuery = elasticQuery
      .withSort([
        { name: "balanceNum", order: ElasticSortOrder.descending },
        { name: 'timestamp', order: ElasticSortOrder.descending },
        { name: 'timestampMs', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'token', order: ElasticSortOrder.descending },
        { name: 'tokenNonce', order: ElasticSortOrder.ascending, missing: 0 },
        { name: 'address', order: ElasticSortOrder.descending },
      ])
      .withCondition(QueryConditionOptions.mustNot, [QueryType.Match('address', 'pending')])
      .withMustMultiShouldCondition(identifiers, identifier => QueryType.Match('identifier', identifier, QueryOperator.AND));

    return await this.elasticService.getList('accountsesdt', 'identifier', elasticQuery, pagination?.searchAfter);
  }

  async getAccountsEsdtByCollection(identifiers: string[], pagination?: QueryPagination) {
    if (identifiers.length === 0) {
      return [];
    }

    let elasticQuery = ElasticQuery.create();

    if (pagination) {
      elasticQuery = elasticQuery.withPagination({ from: pagination.from, size: pagination.size });
    }

    elasticQuery = elasticQuery
      .withSort([
        { name: "balanceNum", order: ElasticSortOrder.descending },
        { name: 'timestamp', order: ElasticSortOrder.descending },
        { name: 'timestampMs', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'token', order: ElasticSortOrder.descending },
        { name: 'tokenNonce', order: ElasticSortOrder.ascending, missing: 0 },
        { name: 'address', order: ElasticSortOrder.descending },
      ])
      .withCondition(QueryConditionOptions.mustNot, [QueryType.Match('address', 'pending')])
      .withMustMultiShouldCondition(identifiers, identifier => QueryType.Match('collection', identifier, QueryOperator.AND));

    return await this.elasticService.getList('accountsesdt', 'identifier', elasticQuery, pagination?.searchAfter);
  }

  async getNftsForAddress(address: string, filter: NftFilter, pagination: QueryPagination): Promise<any[]> {
    const elasticQuery = this.indexerHelper.buildElasticNftFilter(filter, undefined, address)
      .withPagination({ from: pagination.from, size: pagination.size })
      .withSort([
        { name: 'timestamp', order: ElasticSortOrder.descending },
        { name: 'timestampMs', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'token', order: ElasticSortOrder.descending },
        { name: 'tokenNonce', order: ElasticSortOrder.descending, missing: 0 },
      ]);

    return await this.elasticService.getList('accountsesdt', 'identifier', elasticQuery, pagination.searchAfter);
  }

  async getNfts(pagination: QueryPagination, filter: NftFilter, identifier?: string): Promise<any[]> {
    let elasticQuery = this.indexerHelper.buildElasticNftFilter(filter, identifier)
      .withPagination({ from: pagination.from, size: pagination.size });

    if (filter.sort) {
      elasticQuery = elasticQuery.withSort([
        { name: filter.sort, order: filter.order === SortOrder.desc ? ElasticSortOrder.descending : ElasticSortOrder.ascending },
      ]);
      if (filter.sort === 'timestamp') {
        elasticQuery.sort.push({ name: 'timestampMs', order: filter.order === SortOrder.desc ? ElasticSortOrder.descending : ElasticSortOrder.ascending, missing: 0 });
      }
      elasticQuery.sort.push(
        { name: 'token', order: filter.order === SortOrder.desc ? ElasticSortOrder.descending : ElasticSortOrder.ascending },
        { name: 'nonce', order: filter.order === SortOrder.desc ? ElasticSortOrder.descending : ElasticSortOrder.ascending },
      );
    } else {
      elasticQuery = elasticQuery.withSort([
        { name: 'timestamp', order: ElasticSortOrder.descending },
        { name: 'timestampMs', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'token', order: ElasticSortOrder.descending },
        { name: 'nonce', order: ElasticSortOrder.descending, missing: 0 },
      ]);
    }

    if (identifier !== undefined) {
      const [tokensResult, accountsResult] = await Promise.all([
        this.elasticService.getList('tokens', 'identifier', elasticQuery, pagination.searchAfter).catch(() => []),
        this.elasticService.getList('accountsesdt', 'identifier',
          ElasticQuery.create()
            .withMustMatchCondition('identifier', identifier, QueryOperator.AND)
            .withPagination({ from: pagination.from, size: pagination.size })
        ).catch(() => []),
      ]);

      const elasticNfts = tokensResult.length > 0 ? tokensResult : accountsResult;
      return elasticNfts;
    } else {
      const elasticNfts = await this.elasticService.getList('tokens', 'identifier', elasticQuery, pagination.searchAfter);
      return elasticNfts;
    }
  }

  async getTransactionBySenderAndNonce(sender: string, nonce: number): Promise<any[]> {
    const queries = [
      QueryType.Match('sender', sender),
      QueryType.Match('nonce', nonce),
    ];

    const elasticQuery = ElasticQuery.create()
      .withMustMatchCondition('type', 'normal')
      .withPagination({ from: 0, size: 1 })
      .withCondition(QueryConditionOptions.must, queries);

    return await this.elasticService.getList('operations', 'txHash', elasticQuery);
  }

  async getTransactionReceipts(txHash: string): Promise<any[]> {
    const receiptHashQuery = QueryType.Match('txHash', txHash);
    const elasticQueryReceipts = ElasticQuery.create()
      .withPagination({ from: 0, size: 1 })
      .withCondition(QueryConditionOptions.must, [receiptHashQuery]);

    return await this.elasticService.getList('receipts', 'receiptHash', elasticQueryReceipts);
  }

  async getAllTokensMetadata(action: (items: any[]) => Promise<void>): Promise<void> {
    const query = ElasticQuery.create()
      .withFields([
        'api_isWhitelistedStorage',
        'api_media',
        'api_metadata',
        'data.uris',
      ])
      .withMustExistCondition('identifier')
      .withMustMultiShouldCondition([EsdtType.NonFungibleESDT, EsdtType.SemiFungibleESDT, EsdtType.MetaESDT], type => QueryType.Match('type', type))
      .withPagination({ from: 0, size: 10000 })
      .withSort([
        { name: 'timestamp', order: ElasticSortOrder.descending },
        { name: 'timestampMs', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'token', order: ElasticSortOrder.descending },
        { name: 'nonce', order: ElasticSortOrder.descending, missing: 0 },
      ]);

    return await this.getAllWithSearchAfter('tokens', 'identifier', query, action);
  }

  async getEsdtAccountsCount(identifier: string): Promise<number> {
    const elasticQuery: ElasticQuery = ElasticQuery.create()
      .withCondition(QueryConditionOptions.must, [QueryType.Match("token", identifier, QueryOperator.AND)]);

    const count = await this.elasticService.getCount("accountsesdt", elasticQuery);
    return count;
  }

  async getAllAccountsWithToken(identifier: string, action: (items: any[]) => Promise<void>): Promise<void> {
    const query = ElasticQuery.create()
      .withPagination({ from: 0, size: 10000 })
      .withSort([
        { name: 'timestamp', order: ElasticSortOrder.descending },
        { name: 'timestampMs', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'token', order: ElasticSortOrder.descending },
        { name: 'tokenNonce', order: ElasticSortOrder.ascending, missing: 0 },
        { name: 'address', order: ElasticSortOrder.descending },
      ])
      .withMustMatchCondition('token', identifier, QueryOperator.AND);

    return await this.getAllWithSearchAfter('accountsesdt', 'id', query, action);
  }

  private async getAllWithSearchAfter(collection: string, key: string, query: ElasticQuery, action: (items: any[]) => Promise<void>): Promise<void> {
    let items = await this.elasticService.getList(collection, key, query);

    while (items.length > 0) {
      await action(items);
      items = await this.elasticService.getList(collection, key, query, items[items.length - 1].searchAfter);
    }
  }

  async getPublicKeys(shard: number, epoch: number): Promise<string[] | undefined> {
    const key = `${shard}_${epoch}`;

    const url = `${this.apiConfigService.getElasticUrl()}/validators/_search?q=_id:${key}`;

    const result = await this.elasticService.get(url);

    const hits = result.data?.hits?.hits;
    if (hits && hits.length > 0) {
      const publicKeys = hits[0]._source.publicKeys;
      return publicKeys;
    }

    return undefined;
  }

  async getCollectionsForAddress(
    address: string,
    filter: CollectionFilter,
    pagination: QueryPagination
  ): Promise<{ collection: string, count: number, balance: number }[]> {
    let filterTypes = [...this.nonFungibleEsdtTypes, ...this.semiFungibleEsdtTypes];

    if (!filter.excludeMetaESDT) {
      filterTypes.push(...this.metaEsdtTypes);
    }

    if (filter.type && filter.type.length > 0) {
      filterTypes = [];

      for (const type of filter.type) {
        switch (type) {
          case NftType.NonFungibleESDT:
            filterTypes.push(...this.nonFungibleEsdtTypes);
            break;
          case NftType.SemiFungibleESDT:
            filterTypes.push(...this.semiFungibleEsdtTypes);
            break;
          case NftType.MetaESDT:
            filterTypes.push(...this.metaEsdtTypes);
            break;
          default:
            filterTypes.push(type);
        }
      }
    }

    const data: { collection: string, count: number, balance: number }[] = [];
    let afterKey: any = null;
    let remainingToSkip = pagination.from;
    let remainingToCollect = pagination.size;

    while (data.length < pagination.size) {
      const batchSize = Math.min(1000, remainingToSkip + remainingToCollect);

      const compositeAgg: any = {
        size: batchSize,
        sources: [
          {
            collection: {
              terms: {
                field: 'token',
                order: 'asc',
              },
            },
          },
        ],
      };

      if (afterKey) {
        compositeAgg.after = afterKey;
      }

      const elasticQuery = ElasticQuery.create()
        .withMustExistCondition('identifier')
        .withMustMatchCondition('address', address)
        .withPagination({ from: 0, size: 0 })
        .withMustMatchCondition('token', filter.collection, QueryOperator.AND)
        .withMustMultiShouldCondition(filter.identifiers, identifier => QueryType.Match('token', identifier, QueryOperator.AND))
        .withSearchWildcardCondition(filter.search, ['token', 'name'])
        .withMustMultiShouldCondition(filterTypes, type => QueryType.Match('type', type))
        .withMustMultiShouldCondition(filter.subType, subType => QueryType.Match('type', subType))
        .withExtra({
          aggs: {
            collections: {
              composite: compositeAgg,
              aggs: {
                balance: {
                  sum: {
                    field: 'balanceNum',
                  },
                },
              },
            },
          },
        });

      const result = await this.elasticService.post(`${this.apiConfigService.getElasticUrl()}/accountsesdt/_search`, elasticQuery.toJson());
      const buckets = result?.data?.aggregations?.collections?.buckets || [];

      if (buckets.length === 0) {
        break;
      }

      const batchData: { collection: string, count: number, balance: number }[] = buckets.map((bucket: any) => ({
        collection: bucket.key.collection,
        count: bucket.doc_count,
        balance: bucket.balance.value,
      }));

      if (remainingToSkip > 0) {
        const skipFromBatch = Math.min(remainingToSkip, batchData.length);
        remainingToSkip -= skipFromBatch;

        if (remainingToSkip === 0) {
          const collectFromBatch = Math.min(remainingToCollect, batchData.length - skipFromBatch);
          data.push(...batchData.slice(skipFromBatch, skipFromBatch + collectFromBatch));
          remainingToCollect -= collectFromBatch;
        }
      } else {
        const collectFromBatch = Math.min(remainingToCollect, batchData.length);
        data.push(...batchData.slice(0, collectFromBatch));
        remainingToCollect -= collectFromBatch;
      }

      if (remainingToCollect === 0) {
        break;
      }

      const aggregations = result?.data?.aggregations?.collections;
      if (aggregations?.after_key) {
        afterKey = aggregations.after_key;
      } else {
        break;
      }

      if (buckets.length < batchSize) {
        break;
      }
    }

    return data;
  }


  async getAssetsForToken(identifier: string): Promise<any> {
    return await this.elasticService.getCustomValue('tokens', identifier, 'assets');
  }

  async setAssetsForToken(identifier: string, value: any): Promise<void> {
    return await this.elasticService.setCustomValue('tokens', identifier, 'assets', value);
  }

  async setIsWhitelistedStorageForToken(identifier: string, value: boolean): Promise<void> {
    return await this.elasticService.setCustomValue('tokens', identifier, 'isWhitelistedStorage', value);
  }

  async setMediaForToken(identifier: string, value: any[]): Promise<void> {
    return await this.elasticService.setCustomValue('tokens', identifier, 'media', value);
  }

  async setMetadataForToken(identifier: string, value: any): Promise<void> {
    return await this.elasticService.setCustomValue('tokens', identifier, 'metadata', value);
  }

  async getEsdtProperties(identifier: string): Promise<any> {
    return await this.elasticService.getItem(
      'tokens',
      'identifier',
      identifier
    );
  }

  async getAllFungibleTokens(): Promise<any[]> {
    const query = ElasticQuery.create()
      .withMustMatchCondition('type', TokenType.FungibleESDT)
      .withFields(["name", "type", "currentOwner", "numDecimals", "properties", "timestamp", "ownersHistory", "paused"])
      .withMustNotExistCondition('identifier')
      .withPagination({ from: 0, size: 1000 })
      .withSort([
        { name: 'timestamp', order: ElasticSortOrder.descending },
        { name: 'timestampMs', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'token', order: ElasticSortOrder.descending },
      ]);

    const allTokens: any[] = [];

    await this.getAllWithSearchAfter(
      'tokens',
      'identifier',
      query,
      // @ts-ignore
      // eslint-disable-next-line require-await
      async tokens => allTokens.push(...tokens),
    );

    return allTokens;
  }

  async setExtraCollectionFields(identifier: string, isVerified: boolean, holderCount: number, nftCount: number): Promise<void> {
    return await this.elasticService.setCustomValues('tokens', identifier, {
      isVerified,
      holderCount,
      nftCount,
    });
  }

  async setAccountAssetsFields(address: string, assets: AccountAssets): Promise<void> {
    return await this.elasticService.setCustomValues('accounts', address, { assets });
  }

  async ensureAccountsWritable(): Promise<void> {
    await this.ensureCollectionWritable('accounts');
  }

  async ensureTokensWritable(): Promise<void> {
    await this.ensureCollectionWritable('tokens');
  }

  private async ensureCollectionWritable(collection: string) {
    const query = new ElasticQuery().withPagination({ from: 0, size: 1 });
    const items = await this.elasticService.getList(collection, 'id', query);

    if (items.length === 0) {
      throw new Error(`No entries available in the '${collection}' collection`);
    }

    const item = items[0];

    try {
      await this.elasticService.setCustomValue(collection, item.id, 'ensureWritable', undefined);
    } catch (error) {
      // @ts-ignore
      if (error.status === HttpStatus.FORBIDDEN) {
        throw new NotWritableError(collection);
      }
    }
  }

  async setAccountTransfersLast24h(address: string, transfersLast24h: number): Promise<void> {
    return await this.elasticService.setCustomValues('accounts', address, {
      transfersLast24h,
    });
  }

  async getBlockByTimestampAndShardId(timestamp: number, shardId: number): Promise<Block | undefined> {
    const timestampInSeconds = TimeUtils.isTimestampInSeconds(timestamp) ? timestamp : Math.floor(timestamp / 1000);
    const timestampInMilliseconds = TimeUtils.isTimestampInSeconds(timestamp) ? timestamp * 1000 : timestamp;

    const timestampQuery = QueryType.Should([
      QueryType.Must([
        QueryType.Exists('timestampMs'),
        QueryType.Range('timestampMs', new RangeGreaterThanOrEqual(timestampInMilliseconds)),
      ]),
      QueryType.Must([
        QueryType.Range('timestamp', new RangeGreaterThanOrEqual(timestampInSeconds)),
      ], [QueryType.Exists('timestampMs')]),
    ]);

    const elasticQuery = ElasticQuery.create()
      .withMustCondition(timestampQuery)
      .withCondition(QueryConditionOptions.must, [QueryType.Match('shardId', shardId, QueryOperator.AND)])
      .withSort([
        { name: 'timestamp', order: ElasticSortOrder.ascending },
        { name: 'timestampMs', order: ElasticSortOrder.ascending, missing: 0 },
      ]);

    const blocks: Block[] = await this.elasticService.getList('blocks', '_search', elasticQuery);

    return blocks.at(0);
  }

  async getApplications(filter: ApplicationFilter, pagination: QueryPagination): Promise<any[]> {
    const elasticQuery = this.indexerHelper.buildApplicationFilter(filter)
      .withPagination({ from: pagination.from, size: pagination.size })
      .withFields(['address', 'deployer', 'currentOwner', 'initialCodeHash', 'timestamp'])
      .withSort([
        { name: 'timestamp', order: ElasticSortOrder.descending },
        { name: 'timestampMs', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'deployTxHash', order: ElasticSortOrder.descending },
      ]);

    return await this.elasticService.getList('scdeploys', 'address', elasticQuery, pagination.searchAfter);
  }

  async getApplication(address: string): Promise<any> {
    return await this.elasticService.getItem('scdeploys', 'address', address);
  }

  async getApplicationCount(filter: ApplicationFilter): Promise<number> {
    const elasticQuery = this.indexerHelper.buildApplicationFilter(filter);

    return await this.elasticService.getCount('scdeploys', elasticQuery);
  }

  async getAddressesWithTransfersLast24h(): Promise<string[]> {
    const elasticQuery = ElasticQuery.create()
      .withFields(['address'])
      .withPagination({ from: 0, size: 10000 })
      .withMustExistCondition('api_transfersLast24h');

    const result = await this.elasticService.getList('accounts', 'address', elasticQuery);
    return result.map(x => x.address);
  }

  async getEvents(pagination: QueryPagination, filter: EventsFilter): Promise<Events[]> {
    const elasticQuery = this.indexerHelper.buildEventsFilter(filter)
      .withPagination({ from: pagination.from, size: pagination.size })
      .withSort([
        { name: 'timestamp', order: ElasticSortOrder.descending },
        { name: 'timestampMs', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'txOrder', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'order', order: ElasticSortOrder.descending, missing: 0 },
        { name: 'uuid.keyword', order: ElasticSortOrder.descending },
      ]);

    return await this.elasticService.getList('events', '_id', elasticQuery, pagination.searchAfter);
  }

  async getEvent(txHash: string): Promise<Events> {
    return await this.elasticService.getItem('events', '_id', txHash);
  }

  async getEventsCount(filter: EventsFilter): Promise<number> {
    const elasticQuery = this.indexerHelper.buildEventsFilter(filter);

    return await this.elasticService.getCount('events', elasticQuery);
  }

  async getAccountNftReceivedTimestamps(address: string, identifiers: string[]): Promise<Record<string, number>> {
    if (!identifiers || identifiers.length === 0) {
      return {};
    }

    const identifierToTimestamp: Record<string, number> = {};

    const elasticQuery = ElasticQuery.create()
      .withMustMatchCondition('address', address)
      .withMustMultiShouldCondition(identifiers, identifier => QueryType.Match('identifier', identifier, QueryOperator.AND))
      .withSort([
        { name: 'timestamp', order: ElasticSortOrder.ascending },
        { name: 'timestampMs', order: ElasticSortOrder.ascending, missing: 0 },
        { name: 'address', order: ElasticSortOrder.ascending },
        { name: 'token', order: ElasticSortOrder.ascending },
        { name: 'tokenNonce', order: ElasticSortOrder.ascending, missing: 0 },
      ])
      .withPagination({ from: 0, size: 10000 });

    const history = await this.elasticService.getList('accountsesdthistory', 'address', elasticQuery);

    for (const entry of history) {
      if (entry.identifier) {
        if (!identifierToTimestamp[entry.identifier] || entry.timestamp < identifierToTimestamp[entry.identifier]) {
          identifierToTimestamp[entry.identifier] = entry.timestamp;
        }
      }
    }

    return identifierToTimestamp;
  }
}
