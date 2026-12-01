import { Address, BigInt, Bytes, ethereum, log } from "@graphprotocol/graph-ts"

import { GrantFund as GrantFundContract } from "../../../generated/GrantFund/GrantFund"
import { DistributionPeriod, DistributionPeriodVote, FundingVote, ScreeningVote } from "../../../generated/schema"

import { HALF_WAD_BI, ONE_WAD_BI, ZERO_BD, ZERO_BI } from "../constants"
import { wadToDecimal } from "../convert"

export function getDistributionPeriodVoteId(distributionPeriodId: Bytes, voter: Bytes): Bytes {
  return voter.concat(Bytes.fromUTF8("|")).concat(distributionPeriodId)
}

export function getScreeningVoteId(proposalId: Bytes, voter: Bytes, distributionPeriodId: Bytes): Bytes {
  return proposalId.concat(Bytes.fromUTF8("screening")).concat(voter).concat(distributionPeriodId)
}

export function getFundingVoteId(proposalId: Bytes, voter: Bytes, distributionPeriodId: Bytes): Bytes {
  return proposalId.concat(Bytes.fromUTF8("funding")).concat(voter).concat(distributionPeriodId)
}

// What a number of funding votes on one proposal costs of a voter's funding voting power: the
// votes squared, rounded as the fund rounds it (Maths.wpow(votes, 2), which is one wmul).
export function fundingVoteCost(votesWad: BigInt): BigInt {
  return votesWad.times(votesWad).plus(HALF_WAD_BI).div(ONE_WAD_BI)
}

function readScreeningVotingPower(vote: DistributionPeriodVote, period: DistributionPeriod, block: ethereum.Block): void {
  if (!period.distributionId.isI32()) return
  const contract = GrantFundContract.bind(Address.fromBytes(period.grantFund))
  const power = contract.try_getVotesScreening(period.distributionId.toI32(), Address.fromBytes(vote.voter))
  if (power.reverted) {
    log.warning("could not read the screening voting power of {} in period {} at block {}; left unknown", [
      vote.voter.toHexString(),
      period.distributionId.toString(),
      block.number.toString()
    ])
    return
  }
  vote.screeningVotingPower = wadToDecimal(power.value)
}

// An account's record in a period, made at its first vote there. Its screening voting power was
// fixed before the period started, so it is read once, and again at a later vote only if that
// read failed. The caller saves the record.
export function loadOrCreateDistributionPeriodVote(
  period: DistributionPeriod,
  voter: Bytes,
  block: ethereum.Block
): DistributionPeriodVote {
  const id = getDistributionPeriodVoteId(period.id, voter)
  let vote = DistributionPeriodVote.load(id)
  if (vote == null) {
    vote = new DistributionPeriodVote(id)
    vote.voter = voter
    vote.distribution = period.id
    vote.screeningVotesCast = ZERO_BD
    vote.fundingVotingPower = ZERO_BD
    vote.fundingRemainingVotingPower = ZERO_BD
    vote.hasClaimedReward = false
    vote.rewardClaimed = ZERO_BD
    vote.updatedAtBlockNumber = ZERO_BI
  }
  if (vote.screeningVotingPower === null) readScreeningVotingPower(vote, period, block)
  return vote
}

// Reads the funding voting power the fund gave the voter at their first funding vote, and what
// is left of it. Read once a block, as the fund stands at the end of that block. The caller
// saves the record.
export function refreshFundingVotingPower(vote: DistributionPeriodVote, period: DistributionPeriod, block: ethereum.Block): void {
  if (vote.updatedAtBlockNumber.equals(block.number)) return
  if (!period.distributionId.isI32()) return

  const contract = GrantFundContract.bind(Address.fromBytes(period.grantFund))
  const info = contract.try_getVoterInfo(period.distributionId.toI32(), Address.fromBytes(vote.voter))
  if (info.reverted) {
    log.warning("could not read the funding voting power of {} in period {} at block {}; keeping it as it is", [
      vote.voter.toHexString(),
      period.distributionId.toString(),
      block.number.toString()
    ])
    return
  }
  vote.fundingVotingPower = wadToDecimal(info.value.value0)
  vote.fundingRemainingVotingPower = wadToDecimal(info.value.value1)
  vote.updatedAtBlockNumber = block.number
}

export function loadOrCreateScreeningVote(
  proposalId: Bytes,
  periodVote: DistributionPeriodVote
): ScreeningVote {
  const id = getScreeningVoteId(proposalId, periodVote.voter, periodVote.distribution)
  let screeningVote = ScreeningVote.load(id)
  if (screeningVote == null) {
    screeningVote = new ScreeningVote(id)
    screeningVote.distribution = periodVote.distribution
    screeningVote.distributionPeriodVote = periodVote.id
    screeningVote.voter = periodVote.voter
    screeningVote.proposal = proposalId
    screeningVote.totalVotesCast = ZERO_BD
  }
  return screeningVote
}

export function loadOrCreateFundingVote(
  proposalId: Bytes,
  periodVote: DistributionPeriodVote
): FundingVote {
  const id = getFundingVoteId(proposalId, periodVote.voter, periodVote.distribution)
  let fundingVote = FundingVote.load(id)
  if (fundingVote == null) {
    fundingVote = new FundingVote(id)
    fundingVote.distribution = periodVote.distribution
    fundingVote.distributionPeriodVote = periodVote.id
    fundingVote.voter = periodVote.voter
    fundingVote.proposal = proposalId
    fundingVote.totalVotesCast = ZERO_BD
    fundingVote.totalVotesCastWad = ZERO_BI
    fundingVote.votingPowerUsed = ZERO_BD
  }
  return fundingVote
}
