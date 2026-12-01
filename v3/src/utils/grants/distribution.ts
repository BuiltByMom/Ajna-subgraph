import { Address, BigInt, Bytes, ethereum, log } from "@graphprotocol/graph-ts"

import { GrantFund as GrantFundContract } from "../../../generated/GrantFund/GrantFund"
import { DistributionPeriod, GrantFund } from "../../../generated/schema"

import { FUNDING_PERIOD_LENGTH_BI, SCREENING_PERIOD_LENGTH_BI, ZERO_BD, ZERO_BI } from "../constants"
import { wadToDecimal } from "../convert"

export function loadOrCreateGrantFund(grantFundAddress: Address): GrantFund {
  let grantFund = GrantFund.load(grantFundAddress)
  if (grantFund == null) {
    grantFund = new GrantFund(grantFundAddress)
    grantFund.treasury = ZERO_BD
    grantFund.totalDelegationRewardsClaimed = ZERO_BD
  }
  return grantFund
}

// The distribution id in 4 little-endian bytes, which is what Bytes.fromI32 gives and what the v2
// subgraph used: 0x01000000 for period 1. The contract counts periods in a uint24.
export function getDistributionPeriodId(distributionId: BigInt): Bytes {
  const littleEndian = changetype<Uint8Array>(distributionId)
  const id = new Bytes(4)
  for (let i = 0; i < 4 && i < littleEndian.length; i++) {
    id[i] = littleEndian[i]
  }
  return id
}

// A period as its DistributionPeriodStarted event describes it. The stage boundaries are asked
// of the fund, which computes them from constants a test deployment may have changed.
export function createDistributionPeriod(
  grantFund: GrantFund,
  distributionId: BigInt,
  startBlock: BigInt,
  endBlock: BigInt
): DistributionPeriod {
  const period = new DistributionPeriod(getDistributionPeriodId(distributionId))
  period.grantFund = grantFund.id
  period.distributionId = distributionId
  period.startBlock = startBlock
  period.endBlock = endBlock

  const contract = GrantFundContract.bind(Address.fromBytes(grantFund.id))
  const screeningEnd = contract.try_getScreeningStageEndBlock(startBlock)
  period.screeningStageEndBlock = screeningEnd.reverted ? startBlock.plus(SCREENING_PERIOD_LENGTH_BI) : screeningEnd.value
  const fundingEnd = contract.try_getFundingStageEndBlock(startBlock)
  period.fundingStageEndBlock = fundingEnd.reverted
    ? period.screeningStageEndBlock.plus(FUNDING_PERIOD_LENGTH_BI)
    : fundingEnd.value

  period.screeningVotesCast = ZERO_BD
  period.fundingVotePowerUsed = ZERO_BD
  period.fundingVotePowerUsedWad = ZERO_BI
  period.fundingVotePowerCast = ZERO_BD
  period.delegationRewardsClaimed = ZERO_BD
  period.totalTokensDistributed = ZERO_BD
  period.updatedAtBlockNumber = ZERO_BI
  return period
}

// Reads what the fund keeps for a period and no event carries: the funds set aside for it, which
// never change, and the total its delegate rewards are divided by, which funding votes change.
// Read once a block, as the fund stands at the end of that block. The caller saves the period.
export function refreshDistributionPeriod(period: DistributionPeriod, block: ethereum.Block): void {
  if (period.updatedAtBlockNumber.equals(block.number)) return
  // the contract counts periods in a uint24, which the call takes as an i32
  if (!period.distributionId.isI32()) return

  const contract = GrantFundContract.bind(Address.fromBytes(period.grantFund))
  const info = contract.try_getDistributionPeriodInfo(period.distributionId.toI32())
  if (info.reverted) {
    log.warning("refreshDistributionPeriod: could not read period {} of grant fund {} at block {}; keeping it as it is", [
      period.distributionId.toString(),
      period.grantFund.toHexString(),
      block.number.toString()
    ])
    return
  }
  period.fundsAvailable = wadToDecimal(info.value.value3)
  period.fundingVotePowerCast = wadToDecimal(info.value.value4)
  period.updatedAtBlockNumber = block.number
}
