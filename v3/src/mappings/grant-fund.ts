import { Address, BigInt, Bytes, log } from "@graphprotocol/graph-ts"

import {
  DelegateRewardClaimed as DelegateRewardClaimedEvent,
  DistributionPeriodStarted as DistributionPeriodStartedEvent,
  FundTreasury as FundTreasuryEvent,
  FundedSlateUpdated as FundedSlateUpdatedEvent,
  GrantFund as GrantFundContract,
  ProposalCreated as ProposalCreatedEvent,
  ProposalExecuted as ProposalExecutedEvent,
  VoteCast as VoteCastEvent
} from "../../generated/GrantFund/GrantFund"
import {
  DelegateRewardClaimed,
  DistributionPeriod,
  DistributionPeriodStarted,
  DistributionPeriodVote,
  FundTreasury,
  FundedSlate,
  FundedSlateUpdated,
  Proposal,
  ProposalCreated,
  ProposalExecuted,
  ProposalParams,
  VoteCast
} from "../../generated/schema"

import { ensureAccount, loadOrCreateAccount } from "../utils/account"
import { ZERO_BD, ZERO_BI } from "../utils/constants"
import { eventId, wadToDecimal } from "../utils/convert"
import {
  createDistributionPeriod,
  getDistributionPeriodId,
  loadOrCreateGrantFund,
  refreshDistributionPeriod
} from "../utils/grants/distribution"
import { decodeProposalTransfer, getProposalId, getProposalParamsId } from "../utils/grants/proposal"
import {
  fundingVoteCost,
  getDistributionPeriodVoteId,
  loadOrCreateDistributionPeriodVote,
  loadOrCreateFundingVote,
  loadOrCreateScreeningVote,
  refreshFundingVotingPower
} from "../utils/grants/vote"

// Every handler here records its event whatever state it finds. The fund's own rules make the
// "should not happen" branches unreachable, and each of them logs and leaves the totals alone:
// a handler that aborts would stop the subgraph for every pool.

export function handleFundTreasury(event: FundTreasuryEvent): void {
  const fundTreasury = new FundTreasury(eventId(event))
  fundTreasury.amount = wadToDecimal(event.params.amount)
  fundTreasury.treasuryBalance = wadToDecimal(event.params.treasuryBalance)
  fundTreasury.blockNumber = event.block.number
  fundTreasury.blockTimestamp = event.block.timestamp
  fundTreasury.transactionHash = event.transaction.hash
  fundTreasury.save()

  // The event carries the treasury as the funding left it. A period started later in the same
  // block changes it again, and that handler reads it as it stands at the end of the block.
  const grantFund = loadOrCreateGrantFund(event.address)
  grantFund.treasury = fundTreasury.treasuryBalance
  grantFund.save()
}

export function handleDistributionPeriodStarted(event: DistributionPeriodStartedEvent): void {
  const grantFund = loadOrCreateGrantFund(event.address)

  const period = createDistributionPeriod(
    grantFund,
    event.params.distributionId,
    event.params.startBlock,
    event.params.endBlock
  )
  refreshDistributionPeriod(period, event.block)
  period.save()

  // Starting a period returns what the last one left over to the treasury and takes this one's
  // funds out of it, and no event says what that leaves.
  const treasury = GrantFundContract.bind(event.address).try_treasury()
  if (treasury.reverted) {
    log.warning("could not read the treasury of grant fund {} at block {}; keeping it as it is", [
      event.address.toHexString(),
      event.block.number.toString()
    ])
  } else {
    grantFund.treasury = wadToDecimal(treasury.value)
  }
  grantFund.distributionPeriod = period.id
  grantFund.save()

  const started = new DistributionPeriodStarted(eventId(event))
  started.distribution = period.id
  started.startBlock = event.params.startBlock
  started.endBlock = event.params.endBlock
  started.blockNumber = event.block.number
  started.blockTimestamp = event.block.timestamp
  started.transactionHash = event.transaction.hash
  started.save()
}

export function handleProposalCreated(event: ProposalCreatedEvent): void {
  const proposalId = getProposalId(event.params.proposalId)

  const created = new ProposalCreated(eventId(event))
  created.proposal = proposalId
  created.proposer = event.params.proposer
  created.startBlock = event.params.startBlock
  created.endBlock = event.params.endBlock
  created.blockNumber = event.block.number
  created.blockTimestamp = event.block.timestamp
  created.transactionHash = event.transaction.hash
  created.save()

  // A proposal belongs to the period that was current when it was made. The fund accepts one
  // only during a period's screening stage, so that is the latest period started.
  const grantFund = loadOrCreateGrantFund(event.address)
  const periodId = grantFund.distributionPeriod
  if (periodId === null) {
    log.warning("proposal {} of grant fund {} was made before any distribution period; not stored", [
      event.params.proposalId.toString(),
      event.address.toHexString()
    ])
    grantFund.save()
    return
  }

  const targets = event.params.targets
  const values = event.params.values
  const calldatas = event.params.calldatas
  let totalTokensRequested = ZERO_BI
  for (let i = 0; i < targets.length && i < values.length && i < calldatas.length; i++) {
    const params = new ProposalParams(getProposalParamsId(proposalId, i))
    params.proposal = proposalId
    params.index = i
    params.target = targets[i]
    params.value = values[i]
    params.calldata = calldatas[i]

    const transfer = decodeProposalTransfer(calldatas[i])
    if (transfer == null) {
      log.warning("call {} of proposal {} is not a transfer; stored as a transfer of nothing to nobody", [
        i.toString(),
        event.params.proposalId.toString()
      ])
      params.recipient = Address.zero()
      params.tokensRequested = ZERO_BD
    } else {
      params.recipient = transfer.recipient
      params.tokensRequested = wadToDecimal(transfer.tokensRequested)
      totalTokensRequested = totalTokensRequested.plus(transfer.tokensRequested)
    }
    params.save()
  }

  ensureAccount(event.params.proposer)
  const proposal = new Proposal(proposalId)
  proposal.proposalId = event.params.proposalId
  proposal.proposer = event.params.proposer
  proposal.description = event.params.description
  proposal.distribution = periodId
  proposal.executed = false
  proposal.screeningVotesReceived = ZERO_BD
  proposal.fundingVotesReceived = ZERO_BD
  proposal.fundingVotesPositive = ZERO_BD
  proposal.fundingVotesNegative = ZERO_BD
  proposal.totalTokensRequested = wadToDecimal(totalTokensRequested)
  proposal.save()
}

export function handleVoteCast(event: VoteCastEvent): void {
  const proposalId = getProposalId(event.params.proposalId)
  const weight = wadToDecimal(event.params.weight)

  const voteCast = new VoteCast(eventId(event))
  voteCast.voter = event.params.voter
  voteCast.proposal = proposalId
  voteCast.proposalId = event.params.proposalId
  voteCast.support = event.params.support
  voteCast.weight = weight
  voteCast.reason = event.params.reason
  voteCast.blockNumber = event.block.number
  voteCast.blockTimestamp = event.block.timestamp
  voteCast.transactionHash = event.transaction.hash
  // The event does not say which stage it was cast in: that is worked out below, from the
  // proposal's period. A vote on a proposal there is no record of is put down as a screening vote.
  voteCast.stage = "Screening"

  const proposal = Proposal.load(proposalId)
  if (proposal == null) {
    log.warning("vote on proposal {}, which grant fund {} has no record of; only the event is stored", [
      event.params.proposalId.toString(),
      event.address.toHexString()
    ])
    voteCast.save()
    return
  }
  const period = DistributionPeriod.load(proposal.distribution)
  if (period == null) {
    log.warning("vote on proposal {}, whose distribution period grant fund {} has no record of; only the event is stored", [
      event.params.proposalId.toString(),
      event.address.toHexString()
    ])
    voteCast.save()
    return
  }

  ensureAccount(event.params.voter)
  const periodVote = loadOrCreateDistributionPeriodVote(period, event.params.voter, event.block)

  // The fund takes screening votes up to and including the last block of the screening stage and
  // funding votes after it, and emits the same event for both.
  if (event.block.number.le(period.screeningStageEndBlock)) {
    const screeningVote = loadOrCreateScreeningVote(proposalId, periodVote)
    screeningVote.totalVotesCast = screeningVote.totalVotesCast.plus(weight)
    screeningVote.save()
    voteCast.screeningVote = screeningVote.id

    periodVote.screeningVotesCast = periodVote.screeningVotesCast.plus(weight)
    proposal.screeningVotesReceived = proposal.screeningVotesReceived.plus(weight)
    period.screeningVotesCast = period.screeningVotesCast.plus(weight)
  } else {
    voteCast.stage = "Funding"
    const against = event.params.support == 0
    const signedWeightWad = against ? event.params.weight.neg() : event.params.weight

    // a voter's votes on one proposal cost the square of their total, so more votes on the same
    // proposal cost the difference between two squares
    const fundingVote = loadOrCreateFundingVote(proposalId, periodVote)
    const costBefore = fundingVoteCost(fundingVote.totalVotesCastWad)
    fundingVote.totalVotesCastWad = fundingVote.totalVotesCastWad.plus(signedWeightWad)
    fundingVote.totalVotesCast = wadToDecimal(fundingVote.totalVotesCastWad)
    const cost = fundingVoteCost(fundingVote.totalVotesCastWad)
    fundingVote.votingPowerUsed = wadToDecimal(cost)
    fundingVote.save()
    voteCast.fundingVote = fundingVote.id

    if (against) {
      proposal.fundingVotesNegative = proposal.fundingVotesNegative.minus(weight)
      proposal.fundingVotesReceived = proposal.fundingVotesReceived.minus(weight)
    } else {
      proposal.fundingVotesPositive = proposal.fundingVotesPositive.plus(weight)
      proposal.fundingVotesReceived = proposal.fundingVotesReceived.plus(weight)
    }

    period.fundingVotePowerUsedWad = period.fundingVotePowerUsedWad.plus(cost).minus(costBefore)
    period.fundingVotePowerUsed = wadToDecimal(period.fundingVotePowerUsedWad)
    refreshFundingVotingPower(periodVote, period, event.block)
    refreshDistributionPeriod(period, event.block)
  }

  voteCast.save()
  periodVote.save()
  proposal.save()
  period.save()
}

export function handleFundedSlateUpdated(event: FundedSlateUpdatedEvent): void {
  const periodId = getDistributionPeriodId(event.params.distributionId)
  const slateHash = event.params.fundedSlateHash

  const updated = new FundedSlateUpdated(eventId(event))
  updated.distribution = periodId
  updated.fundedSlate = slateHash
  updated.blockNumber = event.block.number
  updated.blockTimestamp = event.block.timestamp
  updated.transactionHash = event.transaction.hash
  updated.save()

  // the event names the slate by its hash, and only the fund can say which proposals are in it
  const proposals: Bytes[] = []
  let totalTokensRequested = ZERO_BD
  let totalFundingVotesReceived = ZERO_BD
  const slate = GrantFundContract.bind(event.address).try_getFundedProposalSlate(slateHash)
  if (slate.reverted) {
    log.warning("could not read slate {} of grant fund {} at block {}; stored without its proposals", [
      slateHash.toHexString(),
      event.address.toHexString(),
      event.block.number.toString()
    ])
  } else {
    for (let i = 0; i < slate.value.length; i++) {
      const proposal = Proposal.load(getProposalId(slate.value[i]))
      if (proposal == null) continue
      proposals.push(proposal.id)
      totalTokensRequested = totalTokensRequested.plus(proposal.totalTokensRequested)
      totalFundingVotesReceived = totalFundingVotesReceived.plus(proposal.fundingVotesReceived)
    }
  }

  const fundedSlate = new FundedSlate(slateHash)
  fundedSlate.distribution = periodId
  fundedSlate.proposals = proposals
  fundedSlate.totalTokensRequested = totalTokensRequested
  fundedSlate.totalFundingVotesReceived = totalFundingVotesReceived
  fundedSlate.updateBlock = event.block.number
  fundedSlate.save()

  const period = DistributionPeriod.load(periodId)
  if (period == null) {
    log.warning("slate for period {}, which grant fund {} has no record of", [
      event.params.distributionId.toString(),
      event.address.toHexString()
    ])
    return
  }
  period.topSlate = fundedSlate.id
  period.save()
}

export function handleProposalExecuted(event: ProposalExecutedEvent): void {
  const proposalId = getProposalId(event.params.proposalId)

  const executed = new ProposalExecuted(eventId(event))
  executed.proposal = proposalId
  executed.proposalId = event.params.proposalId
  executed.blockNumber = event.block.number
  executed.blockTimestamp = event.block.timestamp
  executed.transactionHash = event.transaction.hash
  executed.save()

  const proposal = Proposal.load(proposalId)
  if (proposal == null) {
    log.warning("proposal {} was executed, and grant fund {} has no record of it", [
      event.params.proposalId.toString(),
      event.address.toHexString()
    ])
    return
  }
  // the fund executes a proposal once
  if (proposal.executed) return
  proposal.executed = true
  proposal.save()

  const period = DistributionPeriod.load(proposal.distribution)
  if (period == null) return
  period.totalTokensDistributed = period.totalTokensDistributed.plus(proposal.totalTokensRequested)
  period.save()
}

export function handleDelegateRewardClaimed(event: DelegateRewardClaimedEvent): void {
  const periodId = getDistributionPeriodId(event.params.distributionId)
  const reward = wadToDecimal(event.params.rewardClaimed)

  const claimed = new DelegateRewardClaimed(eventId(event))
  claimed.delegatee = event.params.delegateeAddress
  claimed.distribution = periodId
  claimed.rewardClaimed = reward
  claimed.blockNumber = event.block.number
  claimed.blockTimestamp = event.block.timestamp
  claimed.transactionHash = event.transaction.hash
  claimed.save()

  // The reward is paid out of the funds the period set aside, which left the treasury when the
  // period started: a claim does not change the treasury.
  const grantFund = loadOrCreateGrantFund(event.address)
  grantFund.totalDelegationRewardsClaimed = grantFund.totalDelegationRewardsClaimed.plus(reward)
  grantFund.save()

  const account = loadOrCreateAccount(event.params.delegateeAddress)
  account.rewardsClaimed = account.rewardsClaimed.plus(reward)
  account.save()

  // a reward is claimed for a period the claimer voted in, which need not be the current one
  const period = DistributionPeriod.load(periodId)
  if (period != null) {
    period.delegationRewardsClaimed = period.delegationRewardsClaimed.plus(reward)
    period.save()
  }
  const periodVote = DistributionPeriodVote.load(getDistributionPeriodVoteId(periodId, event.params.delegateeAddress))
  if (periodVote != null) {
    periodVote.hasClaimedReward = true
    periodVote.rewardClaimed = reward
    periodVote.save()
  }
}
