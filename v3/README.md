# Ajna v3 Subgraph

Subgraph for the Ajna v3 contracts ([ajna-finance/ajna-v3](https://github.com/ajna-finance/ajna-v3)). It is a separate package from the v2 subgraph in the repository root: it has its own manifest, schema, ABIs, mappings and tests, and shares no code with it.

If you query the v2 subgraph today, [MIGRATING.md](./MIGRATING.md) says what changes.

## Status

The subgraph indexes:

- pool factories, pools and their tokens
- buckets and lenders' positions in them (`AddQuoteToken`, `MoveQuoteToken`, `RemoveQuoteToken`, `AddCollateral`, `RemoveCollateral`)
- LP transfers, allowances and approved transferors
- loans (`DrawDebt`, `RepayDebt`, `MoveLoan`, `ImproveLoan`, `LoanClosed`, `LoanCalled`) and borrower delegates
- the lender exit queue (`MarkQuoteForWithdrawal`, `ExitQueueFunded`, and claims from escrow)
- surplus auctions of quote and of collateral (`KickQuoteSurplusAuction`, `TakeQuoteSurplus`, `KickCollateralSurplusAuction`, `TakeCollateralSurplus`)
- flashloans, interest rate changes and interest update failures
- PositionManager positions and the LP they hold in each bucket (`Mint`, `MemorializePosition`, `MoveLiquidity`, `RedeemPosition`, `Burn`), with the NFT's transfers and approvals
- on a network that has them, the grant fund (distribution periods, proposals, screening and funding votes, slates, executions and delegate rewards), the delegation of AJNA votes, and wraps in the burn wrapper: see [Grant fund](#grant-fund)

Every event of the pool factory, the pool, the PositionManager and the grant fund is handled. graph-node v0.45.0 has indexed the subgraph three times, and each time what it served matched the chain:

- over a local chain that drives the contracts through every event, and then attacks the indexer with hostile tokens and arguments: see [Integration](#integration)
- over the Sepolia deployment in `config/sepolia.json`, which by then had three deposits and two loans: see [Deploying](#deploying)
- over the grant fund, the AJNA token and the burn wrapper on mainnet, from the token's deployment in 2022: see [The grant fund on mainnet](#the-grant-fund-on-mainnet)

All three ran on a graph-node on a development machine. The subgraph is not hosted anywhere yet.

## Setup

Needs Node 20.18.1 or later, which graph-cli requires, and yarn.

```
yarn install
yarn configure sepolia
yarn codegen
yarn build
yarn test
```

`yarn configure <network>` reads `config/<network>.json` and writes `subgraph.yaml` and `src/config/deployments.ts`. Neither file is committed, so run it after cloning and whenever you switch networks. Run `yarn codegen` again afterwards.

The tests run against whichever config was rendered last and cover every deployment in it. CI runs them with `tests/fixtures/two-factories.json`, and so should you:

```
yarn configure tests/fixtures/two-factories.json
yarn codegen
yarn test
```

- The recorded chain in `tests/recorded/` needs that fixture's two deployments, and skips itself under any other config. A skipped test passes, so CI also requires the line the recording logs once it has run.
- The grant fund's suites need a config that has a grant fund, as the fixture has. Under one that has none, such as `config/sepolia.json`, the fund's types are not generated and those suites do not compile.
- Under `config/mainnet.json`, which has a grant fund and no deployment, it is the pool suites that do not compile.

## Deployments

Ajna v3 has one pool factory per loan term, and each factory has its own PositionManager. A network can therefore hold several deployments, and `config/<network>.json` lists them:

```json
{
  "network": "sepolia",
  "deployments": [
    {
      "description": "30-day loan term",
      "factory": { "address": "0x...", "startBlock": 12197818 },
      "positionManager": { "address": "0x...", "startBlock": 12197821 },
      "poolInfoUtils": "0x...",
      "poolInfoUtilsMulticall": "0x..."
    }
  ]
}
```

- To support another loan term, add an entry to `deployments`.
- To support another network, add a config file.
- `description` is for readers only.
- Deploy the two reader contracts before the factory. A pool event indexed in a block where a reader has no code yet does not stop the subgraph, but what it would have read is missing until a later event: see [When a reader cannot be read](#when-a-reader-cannot-be-read). `yarn configure` does not check the order.

Mappings must not assume a network has one factory, PositionManager or reader contract. `src/utils/deployments.ts` finds the deployment for the address that emitted an event, or for a pool through the pool's factory.

### Grant fund contracts

The grant fund, the AJNA token and the burn wrapper are not part of Ajna v3: they live on mainnet, and v3 changes none of them. A config names them under `grants`, and a network without them leaves the key out:

```json
{
  "network": "mainnet",
  "deployments": [],
  "grants": {
    "grantFund": { "address": "0x...", "startBlock": 18964103 },
    "ajnaToken": { "address": "0x...", "startBlock": 15478977 },
    "burnWrappedAjna": { "address": "0x...", "startBlock": 17913208 }
  }
}
```

- `grantFund` and `ajnaToken` go together: the fund's voting power is the token's delegated votes. `burnWrappedAjna` is optional.
- Each start block is the block the contract was deployed in. The token's delegation is indexed from the start, because an account's delegate and votes are the result of every delegation since.
- `ajnaToken` is the token votes are delegated in. On a network where AJNA is a bridged token with no votes, leave `grants` out.
- `deployments` may be empty when `grants` is there. `config/mainnet.json` is such a config: the v3 pools are not deployed on mainnet, and the subgraph it renders indexes the grant fund alone. When they are deployed, add them to it.

## Design

### Where state comes from

`Pool`, `Bucket`, `Lend`, `Loan` and `PositionLend` are set from contract reads, not from event amounts. A read made while handling an event returns state as of the end of that event's block, so:

- these entities always hold end-of-block state, and events in the same block write the same values
- the pool, each bucket, each loan and each position's LP in a bucket are read at most once per block
- a loan that is repaid, moved or called later in the block it opens in already reads as closed when its `DrawDebt` is handled
- `updatedAtBlockNumber` says which block an entity was last read at. Interest accrues between events, so a value can be older than the block you query.

The entity that records an event (`AddQuoteToken`, `DrawDebt` and so on) keeps that event's own amounts.

Some values are added up from events instead, because the contract changes them by exactly an event's amount and nowhere else:

- on the pool: `txCount`, the flashloan totals, `interestUpdateFailures`, `pledgedCollateral`, `lenderCollateral` and `totalAjnaBurned`. `loansCount` follows the loans' status. The two collateral totals are tested against the contracts: see [Event totals](#event-totals).
- surplus auctions: every `SurplusAuction`.
- the exit queue: a bucket's `queueHead`, `queueTail`, `escrowQuote` and `escrowCollateral`, and every `ExitQueuePlace`. These are right after each event, not only at the end of the block.
- LP allowances.
- positions: a `Position`'s pool and owner, and a `PositionManager`'s `positionCount`.

### Precision

`BigDecimal` keeps 34 significant digits, which is exact for any amount below 1e16 whole units. Where the subgraph itself must tell when an amount reaches zero, it also stores the contract's exact integer (1e18 per unit) in a field ending in `Wad` and does its arithmetic on that: `ExitQueuePlace.lpbWad` and `queueStartWad`, and `LPAllowance.amountWad`. Totals added up from events in `BigDecimal`, such as a bucket's escrow, can be off in the last digit only when amounts exceed that size.

### When a reader cannot be read

Pools, buckets and lends are read through the `PoolInfoUtils` contracts. A read can fail in two cases: after the pool emits `InterestUpdateFailure`, when the readers' interest projection can revert for that pool, and in a block before the reader was deployed. The event is always recorded, and no handler stops, because the subgraph could not get past that block.

- **Pool.** Keeps its last state, and its `updatedAtBlockNumber` does not advance. Two things still move: `t0debt`, which is read from the pool itself, and the borrow and lend rates when an `UpdateInterestRate` arrives.
- **Bucket.** Keeps its last state apart from `t0debt`, which is also read from the pool itself. A bucket that did not exist yet is created with a zero price, deposit, collateral, LP and exchange rate, and an `updatedAtBlockNumber` of 0, because the event's entity points at it.
- **Lend.** Still follows the pool. Its LP and deposit time are stored values of the pool itself, and where the reader cannot say how much of the LP the exit queue has funded and what the rest is worth, the pool's own getters do. A lender whose only event came before the reader was deployed therefore has a `Lend`. The one difference is in `lpbValueInQuote`, which then values live LP at the exchange rate the pool reports and can be above the reader's figure in its last digits.

A pool and a bucket catch up at the next event that names them. Loans and positions are read from the pool and the PositionManager themselves, and are not affected.

### Tokens

Anyone can deploy a pool for any token, so a token is a contract that may answer anything. A handler that aborts on an answer stops the subgraph, for every pool. So a `Token` holds:

- **`decimals`**: those the token reported to the factory, worked out from the scale its first pool keeps for it. Always 0 to 18. The token itself is not asked: asked again, it can say something else, including a number too large to convert, which aborts the handler.
- **`name` and `symbol`**: what the token answered in the block its first pool was created in, as a string or as a bytes32, cut to 128 characters. A token can return megabytes, which would be stored and served with every pool that names it. `unknown` if it gave neither.

A token can also make the reader contracts revert for its own pool, by reverting on `balanceOf` for example. That pool is then one whose readers cannot be read, as above. No other pool is affected.

### Debt

Debts are stored in t0 terms (`Pool.t0debt`, `Bucket.t0debt`, `Loan.t0debt`), which do not change as interest accrues. Multiply by the pool's current inflator for the debt owed. `Pool.debt` and `Pool.inflator` are the values at `updatedAtBlockNumber`.

### Loans

A borrower can hold any number of loans in a pool. Each has its own id, bucket, collateral, debt and expiry, and its entity id is the pool address, `|`, and the pool's loan id. A loan never takes on more debt and never changes bucket: `moveLoan` and `improveLoan` open a new loan, which points back with `movedFrom`.

`Loan.status` is `Active` while the loan has debt, `DebtFree` when it has none but still holds collateral, and `Closed` once the pool has deleted it.

A loan with debt can be called once the block timestamp is past `expiry`, or while its collateral at the bucket price is worth less than 1.05 times its debt. Work that out from `t0debt`, `collateralPledged`, `bucket.bucketPrice`, `expiry` and the pool's current inflator. `thresholdPrice` rounds differently from the pool's check, so do not compare it with the bucket price to decide.

### Exit queue

A lender who calls `markQuoteForWithdrawal` puts all of their LP in a bucket on that bucket's exit queue. Until their claims have redeemed all of it, they cannot add, move or transfer LP there.

- **Places.** An `ExitQueuePlace` is the lender's place on the queue, from `queueStart` to `queueStart + lpb`, measured in LP. It has the same id as the lender's `Lend`, and is removed when its last LP is claimed.
- **Funding.** Quote or collateral that reaches the bucket funds the front of the queue. Each `ExitQueueFunded` moves the bucket's `queueHead` forward and adds what paid for the LP to `escrowQuote` or `escrowCollateral`. The funded LP leaves the bucket's `lpb`, but the lender still holds it until they claim. An event with `isGiveUp` set escrowed nothing: LP worth less than one quote token unit was dropped from the queue for no payment.
- **How much of a place is funded.** `ExitQueueFunded` does not name the lenders it funds, so a `Lend` is not refreshed by it and its `liveLpb` and `fundedValueInQuote` can be out of date. The part of a place below the bucket's `queueHead` is funded: `min(lpb, max(0, queueHead - queueStart))`.
- **Claims.** A marked lender's `RemoveQuoteToken` or `RemoveCollateral` is a claim from escrow and has `isExitClaim` set. It redeems LP from the front of the place and can pay either token. `amount` can be zero, when the claim only clears funded LP too small to pay out.

`isExitClaim` is decided by whether the lender had a place when the event was handled, not by a contract read, because a lender can mark and claim everything within one block.

Deposit maturity is not indexed. `PoolInfoUtils.bucketLendable` gives how much of a bucket's deposit can fund loans now.

### Surplus auctions

A pool sells its surplus quote and its surplus collateral in two separate auctions, each for AJNA that is burned. A `SurplusAuction` has a `kind` of `Quote` or `Collateral`, and the two kinds run independently.

- **Kick.** Anyone can kick an auction of a kind once five days have passed since that kind's last kick. The kick fixes the `lot`: the surplus claimable at that moment plus `rolledOver`, what the previous auction of the kind left unsold.
- **Price.** The whole lot starts at 1,000,000,000 AJNA, so `startingPrice` is that divided by the lot, and the price halves every hour.
- **Takes.** Takes are accepted for 72 hours after the kick. Each one lowers `lotRemaining` and adds to `ajnaBurned`. Whether an auction is still open depends on the time, so it is not stored: compare `kickTime` with the block timestamp.
- **Identity.** An auction's id is the pool address, its kind and its kick time. `Pool.quoteSurplusAuction` and `Pool.collateralSurplusAuction` point at the latest of each kind, and every take belongs to the latest kick of its kind.

`Pool.quoteSurplus`, `quoteSurplusClaimable` and `quoteSurplusLotRemaining`, and the three collateral fields, are the pool's own reading of its surplus when it was last refreshed.

The kick and take events of the two kinds have the same shape and are stored as `SurplusAuctionKick` and `SurplusAuctionTake`, with a `kind`.

### Positions

A PositionManager issues NFTs that hold LP for their owners. Each pool factory has its own manager, and each manager numbers its tokens from 1, so a `Position`'s id is the manager's address, `|`, and the token id. A position holds LP in one pool only: the pool named when it was minted.

- **Whose LP it is.** In the pool, the LP belongs to the manager. The manager's address has a `Lend` in every bucket where its positions hold LP, for all of them together. A `PositionLend` is one position's part of it.
- **Memorialize, redeem, move.** `MemorializePosition` moves all of the owner's LP in the buckets named into the position. `RedeemPosition` returns all of the position's LP in the buckets named to the owner. `MoveLiquidity` moves the position's quote from one bucket to another.
  - A memorialize lists every bucket passed to the call. A bucket where the owner held no LP is listed too, and changes nothing.
  - A move takes only quote that is not lent out, so it can leave LP in the bucket it moves from.
- **How LP is read.** None of these events says how much LP the position holds afterwards. Each `PositionLend` an event names is read from the manager, at most once per block, and removed when the position has no LP left in the bucket.
- **Value.** `lpbValueInQuote` is `lpb` times the bucket's `exchangeRate` when the `PositionLend` was last refreshed, rounded down, and zero if the bucket held neither quote nor collateral. The bucket is refreshed more often than the `PositionLend`, so multiply `lpb` by `bucket.exchangeRate` for a newer value.
- **Owner.** `Position.owner` follows the NFT's transfers. A mint and a burn emit an ERC721 `Transfer` as well; they are recorded as `Mint` and `Burn`, and a `Transfer` entity is always a transfer from one holder to another.
- **Burn.** A burned position is removed. The events about it stay, and name it by `positionManager` and `tokenId`. `Burn.lender` is the address that burned it, which can be an address approved for it, and `Burn.owner` is its owner.
- **Approvals.** `Approval` and `ApprovalForAll` are recorded as events only. Who may manage a position now is not stored, because a transfer or a burn clears a position's approved address without an event: read `getApproved` and `isApprovedForAll` from the manager.
- **Token URI.** Not stored. The manager builds it on chain from the owner and the pool's token symbols: read `tokenURI` from the manager.

The pool emits its own events in the same calls, with the manager as the lender (`TransferLP`, `MoveQuoteToken`, `IncreaseLPAllowance`). `Pool.txCount` counts those, and `Mint`, `MemorializePosition`, `MoveLiquidity`, `RedeemPosition` and `Burn` count for the owner's `Account.txCount`. A transfer or an approval of the token changes who holds or may use it and is not counted.

### Grant fund

The grant fund pays AJNA out of its treasury in distribution periods. A period sets aside 3% of the treasury and has three stages: screening, in which proposals are made and voted on and the ten with most votes go through; funding, in which those ten are voted for or against, a vote of n costing n squared of the voter's funding voting power; and challenge, in which anyone may submit a slate of proposals to fund. After the period, the proposals of the winning slate can be executed, and whoever voted in both stages can claim a share of a tenth of the period's funds.

- **What is added up from events.** The fund changes these by exactly an event's amount: the votes on a proposal and by a voter, in each stage (`VoteCast`), the delegate rewards claimed, and the AJNA requested by executed proposals. A funding vote costs the square of the voter's total on that proposal, so the cost of more votes is the difference of two squares, rounded as the fund rounds it.
- **What is read from the fund.** No event carries these, and each is read as it stands at the end of the event's block, at most once a block:
  - the treasury, when a period starts. Starting one returns what the last period did not spend and takes out the new period's funds. `FundTreasury` carries the treasury itself.
  - a period's stage boundaries and the funds set aside for it, when it starts
  - a voter's screening voting power, at their first vote in a period. It was fixed before the period began.
  - a voter's funding voting power and what is left of it, and the period's `fundingVotePowerCast`, at a funding vote
  - the proposals of a slate, when it is submitted. The event carries only the slate's hash.
- **Which stage a vote is in.** The fund emits the same `VoteCast` in both stages. A vote up to the last block of the screening stage is a screening vote, and a later one a funding vote, which is the fund's own rule. Where the stages end is asked of the fund and stored as `screeningStageEndBlock` and `fundingStageEndBlock`: a test deployment can have other lengths than mainnet's.
- **Which period a proposal is in.** `ProposalCreated` does not say. The fund accepts a proposal only in the screening stage of the latest period, so that is the one.
- **A proposal's transfers.** A proposal is a list of AJNA transfers. The recipient and the amount of each are cut out of its 68 bytes of calldata, not ABI-decoded: the fund reads the recipient the same way and accepts anything in the 12 bytes above it, which a strict decoder refuses.
- **Rewards.** A reward is counted in the period its event names, which is usually not the current one. It is paid out of the funds that period set aside, so it does not change the treasury. Nor does an execution.
- **Delegation.** `Account.delegatedTo` follows `DelegateChanged`, and is null after an account takes its delegation back. `Account.delegatedFrom` is derived from it: an account can be the delegate of any number of others, and a list of them would be stored again in full each time one changed. `Account.tokensDelegated` is the balance the token's last `DelegateVotesChanged` reported for the account. The token's transfers and approvals are not indexed.
- **Wraps.** The burn wrapper mints its token only when it burns the same amount of an account's AJNA, so a mint is recorded as a `BurnWrap` by the account that received it. Other transfers of the wrapped token are not indexed.
- **Precision.** Votes are counted in AJNA: one AJNA delegated is one vote. Funding voting power is a number of votes squared, and above 100 million votes it has more than the 34 digits a `BigDecimal` keeps: the last digits are rounded. `DistributionPeriod.fundingVotePowerUsedWad` and `FundingVote.totalVotesCastWad` hold the exact integers, and the subgraph adds up on those.
- **When the fund cannot be read.** A read that reverts does not stop the subgraph. The event is recorded, what is added up from events is still added up, and what could not be read keeps its last value, or stays null where it never had one (`DistributionPeriod.fundsAvailable`, `DistributionPeriodVote.screeningVotingPower`), until the next event that reads it. A slate that could not be read is stored without proposals.
- **Ids.** A `DistributionPeriod`'s id is its number in four bytes, lowest first (`0x01000000` for period 1), as in v2. A `Proposal`'s id is its proposal id as 32 bytes, highest first, which is how the id appears in calldata.

Grant fund events, delegations and wraps do not add to `Account.txCount`, which counts pool actions.

### Retention

A `Lend` is removed when the lender has no LP left in the bucket, and an `ExitQueuePlace` when its last LP is claimed. A `BorrowerDelegate`, `LPAllowance` or `LPTransferor` is removed when it is revoked or used up. A `PositionLend` is removed when the position has no LP left in the bucket, and a `Position` when its NFT is burned. Pools, buckets, loans and surplus auctions are kept: a closed loan stays, with the bucket and expiry it had. Nothing of the grant fund is removed.

### Differences from the v2 schema

The grant fund, AJNA delegation and burn wrapper entities are at the end of the table. [MIGRATING.md](./MIGRATING.md) says which of their values differ from v2's.

| Entity | Change |
| ------ | ------ |
| `PoolFactory` | Adds `loanTerm` and the derived `positionManagers`. `pools` is derived. `poolType` and `txCount` are gone. |
| `Pool` | Adds `factory`, `loanTerm`, `debt`, `rateAtTarget`, `utilization`, `escrowedQuote`, `availableQuote`, `lenderCollateral`, the six surplus fields, `interestUpdateFailures` and `updatedAt*`. `t0debt` now holds t0 debt (v2 stored the debt there). `loansCount` counts loans with debt. `reserveAuctions` is replaced by `surplusAuctions`, `quoteSurplusAuction` and `collateralSurplusAuction`. Prices (`hpb`, `htp`, `lup`), fees, reserves, burn epoch, bonds, liquidations, `totalInterestEarned`, `maxBorrower`, `minDebtAmount`, `actualUtilization`, `targetUtilization`, `poolType` and the ERC721 fields are gone. |
| `Pool.txCount`, `Token.txCount`, `Account.txCount` | Count actions. `UpdateInterestRate`, `InterestUpdateFailure`, `LoanClosed`, `ImproveLoan` and `ExitQueueFunded` are emitted as part of another action and are not counted. An account's count covers its actions as a lender, kicker or taker, and every action on its loans and positions, including a call, a move or a burn by someone else, but not a position's transfers and approvals. A lender's actions include setting LP allowances and transferors. `TransferLP` counts for the pool but for no account: the event names the two lenders, not the caller. Position events do not add to a pool's or a token's count: the pool's own events in the same call do. |
| `Token` | `pools` is split into the derived `poolsAsCollateral` and `poolsAsQuote`. `tokenType` and `totalSupply` are gone. `decimals` comes from the pool and is always 0 to 18; `name` and `symbol` are cut to 128 characters: see [Tokens](#tokens). |
| `Bucket` | `lends` and `positionLends` are derived. Adds `t0debt`, `loans`, `queueHead`, `queueTail`, `escrowQuote`, `escrowCollateral`, `exitQueuePlaces` and `updatedAt*`. `deposit`, `collateral` and `lpb` exclude what the exit queue has moved to escrow. |
| `Lend` | Adds `account`, `marked`, `liveLpb`, `fundedValueInQuote` and `updatedAt*`. `lpbValueInQuote` includes LP the exit queue has funded. |
| `ExitQueuePlace` | New. |
| `Loan` | One per loan id, no longer one per borrower, and kept after it closes. The id is the pool address, `|`, and the loan id. Adds `loanId`, `counter`, `account`, `bucket`, `bucketIndex`, `status`, `t0Tp`, `inflatorAtDraw`, `expiry`, `movedFrom`, `movedTo`, `call` and the created, closed and updated blocks. `inLiquidation`, `liquidationAuction`, `t0Np` and `tokenIdsPledged` are gone. |
| `Account` | `lends`, `loans`, `exitQueuePlaces` and `positions` are derived. `pools` and the liquidation and reserve auction fields are gone. Of the grant fields, `delegatedFrom`, `proposalsCreated` and `distributionPeriodVotes` are derived, `delegatedTo` is null after a delegation is taken back, and `proposalsExecuted` is gone. |
| `BorrowerDelegate` | New. |
| `LPAllowanceList` | `allowances` is derived, and an empty list is kept. Ids are built from the raw address bytes. |
| `LPAllowance` | Adds `allowanceList` and `amountWad`. An allowance for an index that is not a bucket, which the pool accepts, is not stored. |
| `LPTransferor` | Replaces `LPTransferorList`: one entity for each transferor a lender has approved, with `pool`, `lender` and `transferor`, in place of one list for each lender. A pool does not limit how many a lender approves, and a list is stored again in full each time it changes. |
| `PoolCreated` | Adds `collateralToken` and `quoteToken`. `poolType` is gone. |
| `AddQuoteToken`, `MoveQuoteToken`, `RemoveQuoteToken` | `lup` is gone. |
| `RemoveQuoteToken`, `RemoveCollateral` | Add `isExitClaim`. `amount` can be zero. |
| `MarkQuoteForWithdrawal`, `ExitQueueFunded` | New. |
| `DrawDebt`, `RepayDebt` | Add `loan` and `bucket`. `lup` is gone. |
| `MoveLoan`, `ImproveLoan`, `LoanClosed`, `LoanCalled`, `SetBorrowerDelegates` | New. They replace `Kick`, `Take`, `BucketTake`, `BucketTakeLPAwarded`, `Settle`, `AuctionSettle`, `BondWithdrawn`, `LoanStamped`, `BucketBankruptcy` and `LiquidationAuction`. |
| `TransferLP` | Adds `pool`. |
| `Flashloan` | Adds `token` and the block and transaction fields. |
| `UpdateInterestRate` | Keeps the old and new borrow rate only. |
| `InterestUpdateFailure` | New. |
| `SurplusAuction` | Replaces `ReserveAuction`. One per kick, of either kind, identified by its kick time instead of a burn epoch. Has `kind`, `token`, `kicker`, `kickTime`, `lot`, `rolledOver`, `startingPrice`, `lotRemaining`, `lastTakePrice` and `ajnaBurned`; `takes` is derived. |
| `SurplusAuctionKick`, `SurplusAuctionTake` | Replace `ReserveAuctionKick` and `ReserveAuctionTake`. Their ids are the transaction hash and log index, so several in one transaction no longer collide. The kicker and taker come from the event, not from the transaction's sender. |
| `PositionManager` | New, one per manager, with its `factory` and `positionCount`. v2 kept a `Token` for its single manager. |
| `Position` | The id is the manager's address, `|`, and the token id; v2 used the token id alone. Adds `positionManager`, `account` and the created block. `lends` is derived and replaces the `indexes` array. `token` and `tokenURI` are gone. |
| `PositionLend` | The id is the position's id, `|`, and the bucket index. Adds `position`, `pool` and `updatedAt*`. `tokenId` is gone: use `position`. `lpbValueInQuote` is worked out from the bucket's exchange rate, not read from the pool. |
| `Mint`, `Burn`, `MemorializePosition`, `RedeemPosition`, `MoveLiquidity`, `Approval`, `ApprovalForAll` | Add `positionManager`. `Burn` and `Approval` add `pool`, and `Burn` adds `owner`. `MoveLiquidity` adds `from`, `to`, `lpRedeemedFrom` and `lpAwardedTo`. `MemorializePosition.indexes` includes buckets where nothing was memorialized. |
| `Transfer` | Adds `positionManager`. `token` is gone. Only transfers between holders are stored: v2 also stored the transfer of a mint and of a burn. |
| `GrantFund` | Adds `distributionPeriod`, the latest period. `distributionPeriods` is derived. `treasury` is the fund's own figure. |
| `DistributionPeriod` | Adds `grantFund`, `screeningStageEndBlock`, `fundingStageEndBlock`, `fundingVotePowerCast`, `fundingVotePowerUsedWad` and `updatedAtBlockNumber`. `slatesSubmitted`, `proposals` and `votes` are derived. `fundsAvailable` is read from the fund and can be null. `screeningVotesCast` is in whole votes. |
| `Proposal` | The id is the proposal id as 32 bytes, highest first. Adds `proposer`. `params` is derived, and `distribution` is never null. |
| `ProposalParams` | Adds `proposal` and `index`. |
| `DistributionPeriodVote` | The voting power fields are `screeningVotingPower`, `fundingVotingPower` and `fundingRemainingVotingPower`, read from the fund. Adds `screeningVotesCast`, `hasClaimedReward`, `rewardClaimed` and `updatedAtBlockNumber`. `screeningVotes` and `fundingVotes` are derived. |
| `ScreeningVote`, `FundingVote` | Add `distributionPeriodVote`. `votesCast` is derived. `FundingVote` adds `totalVotesCastWad`, and its `votingPowerUsed` is the square of its total. |
| `FundedSlate` | Unchanged. |
| `DistributionPeriodStarted`, `FundTreasury`, `ProposalCreated`, `VoteCast`, `FundedSlateUpdated`, `ProposalExecuted`, `DelegateRewardClaimed` | Amounts are `BigDecimal`, and the trailing underscores are gone from field names. `ProposalCreated` keeps `proposal`, `proposer`, `startBlock` and `endBlock`: the calls and the description are on `Proposal` and `ProposalParams`. `VoteCast` adds `proposal`, `stage`, `screeningVote` and `fundingVote`. `FundedSlateUpdated` has `distribution` and `fundedSlate`. `ProposalExecuted` adds `proposal`. `DelegateRewardClaimed` has `delegatee`, `distribution` and `rewardClaimed`. |
| `DelegateChanged`, `DelegateVotesChanged` | Unchanged. |
| `BurnWrap` | `account` is the account that wrapped. `wrapper` is gone. |

## Deploying

To a graph-node that indexes the network, with its admin and IPFS endpoints:

```
yarn configure <network>
yarn codegen
yarn build
yarn graph create --node <admin URL> ajna-v3
yarn graph deploy --node <admin URL> --ipfs <IPFS URL> ajna-v3
```

- **The graph-node's network name** must be the `network` in `config/<network>.json`.
- **The endpoint must be an archive node.** Every handler reads the contracts at the block of its event. An endpoint that has pruned that block's state answers with an error, not a revert, and graph-node retries the read for ever: the subgraph stays healthy and never advances. A public Sepolia endpoint that keeps about 10,000 blocks of state did exactly that at the pool's first event.
- **Check the result against the chain:**

  ```
  RPC_URL=<archive endpoint> node integration/reconcile.js <subgraph query URL> config/<network>.json
  ```

  This makes the checks described under [A graph-node](#a-graph-node), at the last block the subgraph has indexed. On Sepolia, after three deposits and two loans, 120 final-state checks and 61 refreshed fields agreed.

To try a network on a local graph-node first, start the one in `integration/docker-compose.yml` pointed at it, then deploy as above with `http://localhost:8020` and `http://localhost:5001`:

```
CHAIN_NETWORK=<network> CHAIN_RPC=<archive endpoint> ./scripts/local-graph-node.sh up
```

### Contract reads

Indexing costs one `eth_call` for each contract read, and reads decide how fast the subgraph syncs. Over the local chain's 177 events graph-node made 424, about 2.4 an event:

| Reads | Share | Made |
| --- | --- | --- |
| A pool's totals, rates, balances and surplus | 37% | three reads, once a block for each pool with an event |
| A bucket | 29% | two reads, once a block for each bucket an event names |
| A lender's position in a bucket | 22% | one or two reads, once a block for each lender an event names, and up to three more where the reader cannot be read |
| A loan | 6% | one read, once a block for each loan an event names |
| A position's LP in a bucket | 3% | one read for each bucket a position event names |
| Tokens, their scales in the pool, and loan terms | 3% | once each |

The grant fund costs little. Over its whole history on mainnet, 763 events up to block 26531000, the handlers make 337 reads, less than one for every two events: four at each period's start, one at a voter's first vote in a period, two in a block with a funding vote, and one for each slate. Delegations and wraps read nothing.

Nothing is read twice in a block, and a `TransferLP` that moved no LP reads nothing. The next step, if syncing a busy network proves slow, is to declare these reads in the manifest so that graph-node makes them in parallel before the handler runs. That needs `specVersion` 1.2.0 or later, where this manifest declares 0.0.5, and a pool template for each factory, because a declared read's contract address is fixed in the manifest and each factory has its own readers.

## ABIs

`abis/` holds the ABIs of the five Ajna contracts the subgraph reads. `abis/ajna-v3.lock.json` records the ajna-v3 commit they were built from. `abis/tokens/` holds two small hand-written ABIs for reading a token's name, symbol and decimals. To move the Ajna ABIs to another commit:

```
./scripts/copy-abis.sh <path to an ajna-v3 checkout at that commit>
yarn configure <network>
```

The script runs `forge build` in the checkout, so it needs Foundry and `jq`. `yarn configure` then fails if an ABI has an event without a handler in the manifest, or the manifest names an event the ABI no longer has. An event whose signature changed stops matching without any error at indexing time, so fix every mismatch it reports before deploying.

`abis/grants/` holds the ABIs of the grant fund, the AJNA token and the burn wrapper, as [ajna-grants](https://github.com/ajna-finance/ajna-grants) builds them at the commit in `abis/grants/ajna-grants.lock.json`. Those contracts are deployed and do not change, so the script does not copy them: `yarn abis:check` verifies they are still the files the lock records. Three of their events are left without a handler on purpose, the token's `Transfer` and `Approval` and the wrapper's `Approval`, and `scripts/configure.js` lists them (`NOT_INDEXED`).

## Event totals

`Pool.pledgedCollateral` and `Pool.lenderCollateral` are added up from five events and never read from chain:

| Event | `pledgedCollateral` | `lenderCollateral` |
| --- | --- | --- |
| `DrawDebt` | plus `collateralPledged` | |
| `RepayDebt` | minus `collateralPulled` | |
| `LoanCalled` | minus `lenderCollateral`, `callerCollateral` and `surplusCollateral` | plus `lenderCollateral` |
| `AddCollateral` | | plus `amount` |
| `RemoveCollateral` | | minus `amount` |

That is right only if the pool changes its own two totals by exactly those amounts and nowhere else. `contract-checks/SubgraphReplayInvariants.t.sol` tests it in the contracts' Foundry suite. It drives a pool through every call that touches collateral, including loan calls, loan moves, claims from exit escrow and collateral surplus auctions, with random arguments. After each call it replays the call's events with the rules above and requires both totals to equal the pool's `pledgedCollateral()` and `lenderCollateral()`.

```
./scripts/check-event-totals.sh <path to an ajna-v3 checkout at the commit in abis/ajna-v3.lock.json>
```

The script needs Foundry and `jq`, and runs the test for several quote and collateral token precisions. CI does not run it. Run it:

- after moving the ABIs to another commit
- after changing how the mappings compute either total. The test holds its own copy of the rules, so change both.

## Integration

The unit tests mock every contract read with values written by hand. Three things check the pools' side of the subgraph against the contracts themselves: a local chain, a recording of it that runs with the unit tests, and a graph-node indexing it. The grant fund is checked against the one on mainnet: a recording of its whole history, and a graph-node indexing it.

### A local chain

`./scripts/local-chain.sh start <ajna-v3 checkout>` starts an anvil node, deploys the contracts from the checkout's build output and runs `integration/scenario.js`, which drives them through every event the subgraph handles. The checkout must be at the commit in `abis/ajna-v3.lock.json`. The scenario includes the cases the mappings were designed around:

- two factories with different loan terms, each with its own PositionManager, and the same token pair under both
- tokens of 6, 8 and 18 decimals
- deposits made before their factory's reader contracts are deployed, one of them by a lender who never comes back to the pool
- an exit queue place funded by a mark, a repayment, a loan move and a loan call, and claimed in collateral and in quote
- loans repaid, redrawn on a debt-free loan's collateral, moved, improved, and called both with and without collateral to spare
- a deposit and its withdrawal, a loan's whole life, and a position's whole life, each inside one transaction
- both surplus auctions kicked in one transaction, a partial take, and a later kick that rolls the rest over
- an LP allowance at an index that is not a bucket, and LP transfers that move nothing
- a pool whose interest can no longer be accrued, which emits `InterestUpdateFailure`

The node starts at a fixed time and the scenario fixes the time between blocks, so every run builds the same chain. The scenario fails if any event the subgraph has a handler for was not emitted.

`start` then runs `integration/hostile.js`, which does what a stranger could do to stop an indexer, for the price of a transaction each:

- a token that answers `decimals()` with 2^255 once its pool exists, and one whose name, symbol and decimals cannot be read at all
- a megabyte of name, and a symbol with a two-unit character where a careless cut would fall
- a name and a symbol that are not text
- a quote token whose `balanceOf` reverts from its pool's first deposit on
- LP allowances at indexes far past the last bucket
- four hundred LP transferors approved in one call, approved again, and half of them revoked

Then it turns to the grant fund. The real fund checks what it is given, so a stranger controls little there: a proposal's description, which can be any bytes of any length, the 12 bytes above each recipient in its calldata, and how many transfers it lists. The local chain has no grant fund, so `integration/hostile/src/HostileGrantFund.sol` stands in for the fund, the AJNA token and the burn wrapper, and `hostile.js` adds the three to `integration/.out/local.json`. The stand-in goes further than a stranger could. It emits any event with any arguments, and reverts every read it was not told the answer to, as a fund does whose node cannot serve the block:

- a period started on a fund that cannot be read at all
- a description of half a megabyte, and one that is not text
- a proposal of three hundred transfers, one with a recipient the fund accepts and an ABI decoder refuses, and a proposal whose calls are not transfers
- a vote on a proposal nobody made, a vote with a reason that is not text, a slate that cannot be read, a claim for a period that never was, and a proposal executed twice
- a second period on a fund that does answer, with stages three blocks long: screening votes up to the stage's last block, funding votes for and against, a slate that names a proposal nobody made, and a reward claimed for the first period
- three hundred accounts delegating to one, a delegation to nobody, and the wrapped token minted, moved and burned

The token is `integration/hostile/src/HostileToken.sol`. These transactions come after the scenario's last block, so they are not in the recording; the unit tests cover the same cases with mocks. One attack is left out: a token whose calls burn all their gas. graph-node takes a node's out-of-gas error for a revert when it comes from geth, reth or nethermind, but it does not know anvil's wording, and would wait on this chain for ever.

### The recorded chain

`./scripts/local-chain.sh record <ajna-v3 checkout>` builds that chain and writes `tests/recorded/local-chain.test.ts`, a Matchstick test that needs no chain to run:

- every event, in order, with its real block, timestamp, transaction hash and log index
- every contract read a handler can make, mocked with what the chain returned at the end of the event's block, which is what a handler's read sees on a graph-node. A read that reverted, or whose contract had no code yet, reverts.
- checks of the entities against the chain's final state, worked out by `integration/expected.js` from the chain's logs and the contracts' own getters, not from the mappings

The checks cover what does not depend on when an entity was last refreshed: which entities exist, how many events were recorded, and the fields that change only through events naming the entity. That includes every value the subgraph adds up from events: the two collateral totals, the exit queue and its places, LP allowances and transferors, borrower delegates, surplus auctions and the AJNA they burned, loan status and the count of loans with debt, and positions with the LP they hold.

The recording is committed and runs with the other tests. Record it again after changing the contracts' commit or the scenario; an unchanged chain produces the same file.

### The recorded grant fund

`tests/recorded/mainnet-grants.test.ts` is the grant fund's whole history on mainnet up to block 26531000, as a Matchstick test: 763 events over 11 distribution periods, with 53 proposals, 601 votes, 10 slates, 31 executions and 55 reward claims.

```
RPC_URL=<mainnet archive endpoint> node integration/record-grants.js config/mainnet.json 26531000
```

- every event of the fund, in order, with its real block, timestamp, transaction hash and log index
- every read the handlers make, 337 in all, mocked with what the fund returned at the end of the event's block
- 4,550 checks of the entities against the chain at the last block, worked out by `integration/grants.js`

The checks take every figure the fund keeps from the fund's own getters, not from the events: a proposal's votes and tokens (`getProposalInfo`), a period's funds, slate and `fundingVotePowerCast` (`getDistributionPeriodInfo`), each voter's power, screening votes, funding votes and reward (`getVoterInfo`, `getScreeningVotesCast`, `getFundingVotesCast`, `getDelegateReward`, `getHasClaimedRewards`), each slate's proposals, and the treasury. A mapping that counts differently from the contract disagrees with it here. The script also requires the fund's books to add up: what each voter spent must be the cost of their funding votes.

The AJNA token's delegation and the burn wrapper are not in the recording. Their events outnumber the fund's two to one (1,501 delegation events and 175 transfers of the wrapped token, 79 of them wraps), and their handlers copy an event's values into an entity: the unit tests cover them, and a graph-node checks them against the token itself, below.

History does not change, so recording again at the same block produces the same file. Record a later block to take in periods that have happened since. The file is written in the calls of `tests/utils/grant-replay.ts`, with accounts and proposal ids in tables: written out in full it is two megabytes, which the AssemblyScript compiler does not survive.

### A graph-node

Matchstick does not check everything a graph-node does: that each data source lists the ABIs its handlers call, that the schema loads, or how entities are stored and queried. `scripts/local-graph-node.sh` runs graph-node v0.45.0 with the IPFS node and the Postgres it needs in Docker (`integration/docker-compose.yml`), deploys the subgraph, and compares what it serves with the chain:

```
./scripts/local-chain.sh start <ajna-v3 checkout>
./scripts/local-graph-node.sh up
./scripts/local-graph-node.sh deploy
./scripts/local-graph-node.sh reconcile
./scripts/local-graph-node.sh down
./scripts/local-chain.sh stop
```

`deploy` renders the subgraph for the local chain, builds it, deploys it and waits until it has indexed every block and is healthy. It fails, with graph-node's reason, if indexing does. `reconcile` (`integration/reconcile.js`) then makes three kinds of check:

- the recorded test's checks of the chain's final state, against the entities the graph-node serves
- for every `Pool`, `Bucket`, `Lend`, `Loan` and `PositionLend`, the fields read from the contracts, against the chain at the block the entity says it was refreshed in. These drift between events, so the recorded test cannot check them. Where the contracts offer another way to a value than the reader the mappings use, that way is taken: a token's `balanceOf` for a pool's balances, the pool's own `bucketInfo` for a bucket. A `Lend` refreshed in a block its reader could not be read in is checked against the pool's own getters.
- what the subgraph must hold after the hostile transactions: each hostile token's name, symbol and decimals, the pool whose readers its token broke, the allowances and the transferors, and the grant fund entities the stand-in's events lead to

`deploy` leaves the package configured for the local chain. Run `yarn configure <network>` and `yarn codegen` again before building for a real network or running the tests.

The IPFS node runs offline. By default it would join the public IPFS network and offer the files of every subgraph deployed to it. The containers' ports are published on this machine only: graph-node's admin port deploys subgraphs for whoever can reach it.

The graph-node container must be able to reach the chain. The default address suits Docker Desktop, and a Lima VM is described below. With Docker Engine on Linux the container reaches the host at the Docker bridge's address, where anvil does not listen unless the chain is started with `ANVIL_IP_ADDR=0.0.0.0`. That has not been run, and it opens the chain to everything that can reach the machine.

CI does not run this: it needs Docker, Foundry and the contract repository.

#### Docker in a Lima VM

On a Mac without Docker Desktop, [Lima](https://lima-vm.io) can run the Docker engine in a VM:

```
limactl start --name=ajna-graph --mount-none --rosetta template://docker
export DOCKER_HOST=unix://$HOME/.lima/ajna-graph/sock/docker.sock
export CHAIN_RPC=http://192.168.5.2:8545
```

- `--rosetta` is needed on Apple silicon: the graph-node image is published for amd64 only.
- `--mount-none` keeps the VM from seeing the Mac's files. Nothing here needs them.
- `192.168.5.2` is the Mac as a Lima VM sees it, where the local chain listens.

`limactl stop ajna-graph` stops the VM, and `limactl delete ajna-graph` removes it.

### The grant fund on mainnet

The local chain has only a stand-in for the grant fund. The real one, with the token and the wrapper, has years of history on mainnet, and `config/mainnet.json` renders a subgraph of those three alone. The same graph-node indexes it:

```
CHAIN_NETWORK=mainnet CHAIN_RPC=<mainnet archive endpoint> ./scripts/local-graph-node.sh up
yarn configure mainnet && yarn codegen && yarn build
yarn graph create --node http://localhost:8020 ajna-v3
yarn graph deploy --node http://localhost:8020 --ipfs http://localhost:5001 ajna-v3
RPC_URL=<mainnet archive endpoint> node integration/reconcile.js http://localhost:8000/subgraphs/name/ajna-v3 config/mainnet.json
```

graph-node v0.45.0 indexed it from the token's deployment at block 15478977 to the head of the chain, in good health. `reconcile.js` then made the checks of `integration/grants.js` at the last block indexed, 26531592: 5,098 checks, and every one agreed. They are the recorded test's checks of the fund, and for each of the 204 accounts the three contracts' events name, whom the token says its votes are delegated to (`delegates`) and the votes it holds (`getVotes`).

- The three contracts emit about 2,400 events the subgraph handles in 11 million blocks, so syncing is nearly all looking for logs, and how many blocks graph-node asks an endpoint for at a time decides how long it takes. With `GRAPH_ETHEREUM_MAX_BLOCK_RANGE_SIZE=200000` in the graph-node service's environment, which the compose file does not set, it asked for logs 67 times and the sync took six minutes.
- A public endpoint that limits how fast it is called makes `reconcile.js` slow: it reads the fund several thousand times at one block. It waits and asks again, so it finishes.

## Known issues

- A token can slow indexing down, though not stop it. Every event of its pool has the readers call it, and a call can be made to use all the gas graph-node allows a read. A node that gives up on such a call with a timeout, where geth reports it out of gas, would stall the subgraph: graph-node takes a timeout for a failure to reach the node, and asks again.
- A `TransferLP` that names thousands of buckets and moves LP costs several reads for each bucket. A call that names thousands of LP transferors, borrower delegates or allowance indexes costs a store lookup for each. Each is bounded by the gas its transaction pays for.
- A proposal's description is stored whole. The fund takes a description of any length, bounded only by the gas its proposer pays, and a query that lists proposals with their descriptions returns all of it. The longest on mainnet so far is 266 characters.
- The AJNA token's transfers are not indexed, so the subgraph does not know an account's balance, only the votes delegated to it. Indexing them would add an event for every transfer of AJNA since 2022.
- The grant fund's test suites need a config that names a grant fund: see [Setup](#setup).
- On Linux, `yarn test` runs on x64 Ubuntu 22 and 24 only. graph-cli downloads the Matchstick binary built for Ubuntu 22 on both, and has none for other distributions or for arm64. CI runs it on Ubuntu 22.04; Ubuntu 24 has not been tried.
